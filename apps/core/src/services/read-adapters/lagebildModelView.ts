export const LAGEBILD_REUSE_POLICY = [
  'TODAY FIRST: answer today before the next days and give each appointment of today with its time as printed, including "in X Std. Y Min.". Name its mail and its open points if they are listed. Read no other mail to prepare it.',
  'Repeat printed times unchanged. They are local. Never compute an end or convert a zone.',
  'This overview alone answers a daily or weekly overview, availability and follow-ups in that scope, with the same stored times and counts. Read live only when the user asks for fresh data or originals, or when a needed part is not available or outside the stored days.',
  'An empty part inside the stored days is covered. An out-of-date part is still the answer, with its stored time. Parts the user switched off or limited are a choice, not a gap. Read them live only on request.',
  'All open work on a person, project, company or topic needs tasks, mail and reply evidence, calendar and CRM as well. A weekly overview is no list of all open tasks.',
  'Count appointments, holidays and entries of unknown kind separately. A mail time is no appointment time. Nobody has confirmed that an important mail still needs a reply.',
].join('\n')

/** Explicit model projection. Complete payloads remain available on /briefing. */
export function lagebildModelView(snapshot: Record<string, any>, now: Date): Record<string, any> {
  const sourceRefIndex: string[] = []
  const sections = snapshot.sections ?? []
  const calendar = sections.find((section: any) => section.section === 'calendar')?.data
  const zone = calendar?.time_zone ?? sections.find((section: any) => section.data?.time_zone)?.data.time_zone ?? 'Europe/Vienna'
  const label = (value: any, timeOnly = false): string | null => {
    if (!value) return null
    const date = new Date(value)
    if (!Number.isFinite(date.getTime())) return null
    return new Intl.DateTimeFormat(timeOnly ? 'de-AT' : 'sv-SE', {timeZone: zone,
      ...(timeOnly ? {} : {year: 'numeric', month: '2-digit', day: '2-digit'} as const),
      hour: '2-digit', minute: '2-digit', hourCycle: 'h23'}).format(date)
  }
  const references = (item: any) => [...new Set<string>([
    ...(Array.isArray(item.source_refs) ? item.source_refs : []),
    ...(typeof item.ref === 'string' ? [item.ref] : []),
  ])].map(ref => {
    let index = sourceRefIndex.indexOf(ref)
    if (index < 0) { index = sourceRefIndex.length; sourceRefIndex.push(ref) }
    return index
  })
  const statuses: Record<string,string> = {open:'offen',todo:'offen',in_progress:'in Arbeit',done:'erledigt',
    completed:'erledigt',cancelled:'abgesagt',blocked:'blockiert',draft:'Entwurf',waiting:'wartend',review:'in Prüfung',backlog:'vorgemerkt'}
  const status = (value: any) => statuses[String(value)] ?? 'unbekannt'
  const priorities: Record<string,string> = {urgent:'dringend',high:'hoch',normal:'normal',medium:'mittel',low:'niedrig'}
  const priority = (value: any) => priorities[String(value)] ?? null
  const names = (values: any[], limit: number) => {
    const all = [...new Set(values.map(value => typeof value === 'string' ? value :
      value?.emailAddress?.name ?? value?.display_name ?? value?.name).filter((name: any) => typeof name === 'string' && name.trim() && !name.includes('@')))]
    return [...all.slice(0,limit), ...(all.length > limit ? [`+${all.length-limit}`] : [])]
  }
  const range = (item: any) => {
    if (item.time_range_local) return item.time_range_local
    const start = item.start_at_local ?? label(item.start_at)
    const end = item.end_at_local ?? label(item.end_at)
    return start && end ? `${start}–${start.slice(0,10) === end.slice(0,10) ? end.slice(11) : end}` : start
  }
  const project = (kind: string, item: any): Record<string, any> => {
    const source_refs = references(item)
    if (kind === 'hints') return {type:item.type, text:item.sentence ?? item.text ?? item.title, day:item.day, source_refs}
    if (kind === 'calendar') return {title:item.title, days:item.days, time_range_local:range(item),
      is_all_day:item.is_all_day, hint_meaning:item.hint_meaning,
      participants:names(item.participants ?? [],5), calendar_names:item.calendar_names ?? [item.calendar_name].filter(Boolean), source_refs}
    if (kind === 'important_mail') {
      const sender = item.from_display_name ?? item.sender_name ?? item.from_name ?? item.person_name
      const assessment = item.assessment
      return {sender_name:typeof sender === 'string' && !sender.includes('@') ? sender : 'Unbekannter Absender',
      subject:item.subject, received_at_local:item.received_at_local ?? label(item.received_at),
      mail_labels:item.mail_labels,
      gate_importance:item.classification?.band ?? null,
      gate_urgency:item.urgency?.band ?? null,
      mail_assessment:assessment ? {
        status:assessment.status, important:assessment.important, urgent:assessment.urgent,
        reason:assessment.reason, needs_decision:assessment.needs_decision,
        due_at_local:label(assessment.due_at),
      } : null,
      message_count:item.message_count ?? 1, reply_status:'noch nicht bewertet',
      preview:item.preview ?? null, preview_of:item.preview_of ?? null,
      preview_chars:item.preview_chars ?? null, preview_src:item.preview_src ?? 'none',
      preview_reason:item.preview_reason ?? (item.preview_src ? null : 'not_in_stored_overview'),
      preview_input_coverage:item.preview_input_coverage ?? null, source_detail:item.source_detail ?? null,
      display_group_kind:item.display_group_kind,
      source_variants:Array.isArray(item.source_variants)
        ? item.source_variants.map((variant: any) => project(kind,variant)) : undefined,
      source_refs}
    }
    if (kind === 'tasks') return {title:item.title, due_date_local:item.due_date_local ?? label(item.due_date) ?? item.due_day ?? null,
      due_dates_local:Array.isArray(item.due_dates) ? item.due_dates.map((value: any) => label(value)) : undefined,
      status:status(item.status), priority:priority(item.priority), board_name:item.board_name, project_name:item.project_name, source_refs}
    return {title:item.title, status:status(item.status), source_refs}
  }
  const table = (items: any[]) => {
    const columns = [...new Set(items.flatMap(item => Object.keys(item).filter(key => item[key] !== undefined)))]
    return {columns,rows:items.map(item => columns.map(key => item[key] ?? null))}
  }
  const calendarSection = sections.find((section: any) => section.section === 'calendar')
  const mailSection = sections.find((section: any) => section.section === 'important_mail' && section.state === 'ready')
  const todayPart = () => {
    if (calendarSection?.state !== 'ready' || !calendar || !calendar.from_day) return null
    const events = (calendar.items ?? []).filter((item: any) => item.days?.includes(calendar.from_day) && !item.is_test && !['holiday','information','calendar_marker'].includes(item.hint_meaning))
    const todayEvents = events.slice(0,12).map((item: any) => {
      const refs = new Set([item.ref, ...(item.source_refs ?? [])].filter(Boolean))
      const mail = (mailSection?.data?.items ?? []).filter((entry: any) =>
        Array.isArray(entry.related_event_refs) && entry.related_event_refs.some((ref: string) => refs.has(ref)))
        .sort((a: any,b: any) => (Date.parse(b.received_at) || 0) - (Date.parse(a.received_at) || 0))[0]
      const start = item.start_at ? new Date(item.start_at).getTime() : NaN
      const minutes = item.is_all_day || !Number.isFinite(start) ? null : Math.round((start - now.getTime()) / 60000)
      const duration = (n: number) => [Math.floor(n / 60) ? `${Math.floor(n / 60)} Std.` : '', n % 60 || n === 0 ? `${n % 60} Min.` : ''].filter(Boolean).join(' ')
      const points = Array.isArray(item.open_points) ? item.open_points : []
      const sender = mail?.from_display_name ?? mail?.sender_name ?? mail?.from_name ?? mail?.person_name
      const timeRange = range(item)
      const startsIn = minutes === null ? (item.is_all_day ? 'ganztägig' : null) : minutes < 0 ? `läuft seit ${duration(-minutes)}` : `in ${duration(minutes)}`
      return {title:item.title,time_range_local:timeRange,starts_in_minutes:minutes,
        starts_in:startsIn,
        time_line:item.is_all_day ? 'ganztägig' : startsIn === null || timeRange === null ? timeRange : `${timeRange} (${startsIn})`,
        participants:names(item.participants ?? [],5),
        mail:mail ? {subject:mail.subject,sender_name:typeof sender === 'string' && !sender.includes('@') ? sender : 'Unbekannter Absender',
          received_at_local:mail.received_at_local ?? label(mail.received_at),reply_state:mail.reply_state,
          mail_labels:mail.mail_labels,source_refs:references(mail)} : null,
        open_points:points.slice(0,2),open_points_more:Math.max(0,points.length-2),source_refs:references(item)}
    })
    return {day:calendar.from_day,events:todayEvents,omitted_events:Math.max(0,events.length-12),
      sources:['calendar',...(mailSection?.data ? ['important_mail'] : [])]}
  }
  const today = todayPart()
  const payload = (kind: string, data: any) => data ? {
    items:table((data.items ?? []).filter((item: any) => kind !== 'calendar' || !today || item.days?.some((day: string) => day > calendar.from_day)).map((item: any) => project(kind,item))),
    collapsed_test_count:data.collapsed_test_count ?? 0,
    ...(kind === 'calendar' ? {from_day:data.from_day,through_day:data.through_day,fringe_day:data.fringe_day,next_days_note:'nächste Tage'} : {}),
    limitations:data.limitations ?? [],
  } : null
  const calendarDays = [...new Set<string>((calendar?.items ?? []).flatMap((item: any) => item.days ?? []))]
    .filter(day => (!calendar?.from_day || day >= calendar.from_day) && (!calendar?.through_day || day <= calendar.through_day)).sort()
  return {format:'sara.lagebild.model-view.v1', today,
    limitations:today ? [] : ['Today is unavailable because the calendar section is not ready.'],
    encoding:"Today contains the detailed current day, including today.events[].time_line; sections.calendar contains next days. Zip items.columns with each rows array; source_refs index source_ref_index. Copy *_local verbatim in local_time_zone. Test data appear only as collapsed counts; complete entries remain at /briefing. Important mail is probably open, not confirmed reply obligation.",
    local_time_zone:zone, from_day:calendar?.from_day, through_day:calendar?.through_day,
    fringe_day:calendar?.fringe_day ?? snapshot.fringe_day, horizon_days:snapshot.horizon_days,
    scope:snapshot.scope, requested_days:snapshot.requested_days,
    configuration:snapshot.configuration ? {horizon_days:snapshot.configuration.horizon_days,
      disabled_sections:Object.entries(snapshot.configuration.sections ?? {}).filter(([,enabled]) => enabled === false).map(([section]) => section),
      sources:snapshot.configuration.sources} : undefined,
    counts:Object.fromEntries(sections.map((section: any) => [section.section,{
      visible_entries:section.data?.items?.length ?? null,collapsed_test_count:section.data?.collapsed_test_count ?? null,
    }])),
    calendar_counts_by_day:calendarDays.map(day => {
      const entries = calendar.items.filter((item: any) => item.days?.includes(day))
      return {day,listed_entries:entries.length,by_meaning:Object.fromEntries(
        [...new Set(entries.map((item: any) => String(item.hint_meaning ?? 'unknown')))]
          .map(meaning => [String(meaning),entries.filter((item: any) => String(item.hint_meaning ?? 'unknown') === meaning).length]))}
    }),
    hints:snapshot.hints ? {...payload('hints',snapshot.hints),as_of:label(snapshot.hints.as_of,true),
      state:snapshot.hints.state,stale:snapshot.hints.state === 'stale'} : null,
    sections:sections.map((section: any) => ({section:section.section,enabled:section.enabled,
      as_of:label(section.as_of,true),state:section.state,stale:!!section.stale_since || section.state === 'stale',
      data:payload(section.section,section.data)})),
    source_ref_index:sourceRefIndex,
  }
}
