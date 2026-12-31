import { collapseTests, deduplicateCalendar, localDay } from './semantics'
import {projectBriefingSection} from './BriefingProjection'
import type { LagebildPayload } from './types'

type Item = Record<string, any>

// This is a Google Calendar resource ID suffix, with the calendar name and provider namespace.
export const GOOGLE_HOLIDAY_CALENDAR_SUFFIX = ['#holiday', 'group.v.calendar.google.com'].join('@')

export const LAGEBILD_HINT_TYPES = [
  {id:'holiday', description:'Feiertag mit Terminen: Ganztagseintrag aus einem Feiertagskalender und Termine am selben Tag.'},
  {id:'overlap', description:'Überschneidung: belegte, nicht abgesagte Termine überschneiden sich; vorläufige Termine sind gekennzeichnet.'},
  {id:'mail', description:'Mail zum Termin: gespeicherte Bedeutungsprüfung oder explizite Anbieter-Verknüpfung; Antworten im lesbaren Thread werden geprüft, fehlende vollständige Evidenz wird benannt.'},
  {id:'calendar_change', description:'Verlegt oder gelöscht: bestätigte Änderung gegenüber dem vorigen Lagebild, für 48 Stunden; Zurückverschieben entfernt den Hinweis.'},
] as const
export interface LagebildHintPreferences {
  hint_types?: Partial<Record<typeof LAGEBILD_HINT_TYPES[number]['id'], boolean>>
  /** Explicit user selection, scoped to account and provider calendar ID. */
  holiday_calendar_selection_complete?: string[]
  holiday_calendars?: Array<{source_account_id:string;provider_calendar_id:string}>
}
/** The canonical preferences JSON permits arbitrary keys; ignore malformed values safely. */
export function hintPreferences(value:unknown):LagebildHintPreferences {
  const input = value && typeof value==='object' ? value as Record<string,any> : {}
  return {
    hint_types: Object.fromEntries(LAGEBILD_HINT_TYPES.filter(type=>typeof input.hint_types?.[type.id]==='boolean').map(type=>[type.id,input.hint_types[type.id]])),
    holiday_calendars: Array.isArray(input.holiday_calendars) ? input.holiday_calendars.filter((entry:any)=>entry && typeof entry.source_account_id==='string' && typeof entry.provider_calendar_id==='string') : [],
    holiday_calendar_selection_complete: Array.isArray(input.holiday_calendar_selection_complete) ? input.holiday_calendar_selection_complete.filter((entry:any)=>typeof entry==='string') : [],
  }
}
export const allItems = (payload?: LagebildPayload | null): Item[] => [...(payload?.items ?? []),...(payload?.test_items ?? [])]
const refs = (item:Item):string[] => item.source_refs ?? [item.ref]
const time = (item:Item) => String(item.start_date ?? item.start_at ?? '')
/** Date-only values are calendar dates, never UTC instants. */
const displayTime = (item:Item,timeZone:string) => item.is_all_day && item.start_date
  ? hintDay(item.start_date)
  : `${hintDay(localDay(item.start_at,timeZone))} ${new Intl.DateTimeFormat('de-AT',{timeZone,hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).format(new Date(item.start_at))}`
export const hintDay = (day:string) => {
  const date=new Date(`${day}T12:00:00Z`)
  return `${new Intl.DateTimeFormat('de-AT',{weekday:'short',timeZone:'UTC'}).format(date).replace('.','')} ${new Intl.DateTimeFormat('de-AT',{day:'2-digit',month:'2-digit',timeZone:'UTC'}).format(date)}`
}
const end = (item:Item) => String(item.end_date ?? item.end_at ?? item.start_date ?? item.start_at ?? '')
const sameTime = (a:Item,b:Item) => (a.is_all_day ? time(a)===time(b) && end(a)===end(b) : Date.parse(time(a))===Date.parse(time(b)) && Date.parse(end(a))===Date.parse(end(b))) && a.is_all_day===b.is_all_day
const stamp = (value:any) => value instanceof Date ? value.toISOString() : value
const dateOnly = (value:any) => value instanceof Date ? `${value.getFullYear()}-${String(value.getMonth()+1).padStart(2,'0')}-${String(value.getDate()).padStart(2,'0')}` : value
export function normalizeCalendarItem(item:Item):Item {
  return {...item,start_at:stamp(item.start_at),end_at:stamp(item.end_at),start_date:dateOnly(item.start_date),end_date:dateOnly(item.end_date),original_start_at:stamp(item.original_start_at)}
}
export interface CalendarChange { baseline:Item; current:Item|null; detected_at:string; kind:'moved'|'deleted' }
/** Source state is re-read under the exact owner scope, including outside the rolling horizon.
 * Missing/inaccessible rows are never evidence of deletion. */
export function calendarChanges(previous:LagebildPayload|null,sources:Item[],now:Date,current:Item[]=[]) {
  const retained = (Array.isArray(previous?.change_history) ? previous.change_history : []) as CalendarChange[]
  const byRef = new Map(sources.map(item=>[item.ref,normalizeCalendarItem(item)]))
  const previousByRef = new Map(allItems(previous).map(item=>[item.ref,normalizeCalendarItem(item)]))
  for (const change of retained) if (now.getTime()-Date.parse(change.detected_at)<48*3600000) {
    const aliases = new Set([...refs(change.baseline),...(change.current ? refs(change.current) : [])])
    for (const [key,item] of previousByRef) if (refs(item).some(ref=>aliases.has(ref))) previousByRef.delete(key)
    previousByRef.set(change.baseline.ref,change.baseline)
  }
  const changes:CalendarChange[]=[]
  const limitations:string[]=[]
  for (const baseline of previousByRef.values()) {
    const scoped = byRef.get(baseline.ref)
    const source = scoped && (current.find(item=>refs(item).some(ref=>refs(baseline).includes(ref))) ?? scoped)
    if (!source) { limitations.push('Kalenderänderung nicht bestimmbar: Quelle fehlt oder ist nicht mehr freigegeben.'); continue }
    const old = retained.find(change=>change.baseline.ref===baseline.ref && now.getTime()-Date.parse(change.detected_at)<48*3600000)
    const normalizedSource = normalizeCalendarItem(source)
    if ((normalizedSource.calendar_weight ?? 2) < 2) continue
    const deleted = normalizedSource.deleted === true
    if (!deleted && sameTime(baseline,normalizedSource)) continue
    // A rolling window dropping a row never counts as a deletion. Only source tombstones do.
    const kind = deleted ? 'deleted' : 'moved'
    const detected_at = old?.detected_at ?? now.toISOString()
    const effectiveBaseline = normalizedSource.calendar_weight === undefined ? baseline
      : {...baseline,calendar_weight:normalizedSource.calendar_weight}
    changes.push({baseline:effectiveBaseline,current:deleted?null:{...baseline,...normalizedSource},detected_at,kind})
  }
  return {change_history:changes,limitations:[...new Set(limitations)]}
}

export function buildHints(calendar:LagebildPayload|null,mail:LagebildPayload|null,prefs:LagebildHintPreferences={},now=new Date()):LagebildPayload {
  const hints:Item[]=[]
  const limitations:string[]=[]
  const enabled=(id:typeof LAGEBILD_HINT_TYPES[number]['id'])=>prefs.hint_types?.[id]!==false
  const events=deduplicateCalendar(allItems(calendar)).map(normalizeCalendarItem).map(item=>({...item,days:(item.days??[]).filter((day:string)=>!calendar?.through_day || day<=String(calendar.through_day))})).filter(item=>!item.fringe && item.status!=='cancelled' && item.days.length)
  const holiday=(item:Item)=>item.hint_meaning==='holiday' || (item.is_all_day && ((item.provider==='google' && String(item.provider_calendar_id??'').endsWith(GOOGLE_HOLIDAY_CALENDAR_SUFFIX)) ||
    (prefs.holiday_calendars??[]).some(value=>value.source_account_id===item.source_account_id && value.provider_calendar_id===item.provider_calendar_id)))
  const holidays=events.filter(holiday)
  const busy=events.filter(item=>item.hint_meaning==='appointment' && !item.identity_uncertain && !holiday(item) && item.blocks_time!==false && item.availability!=='free' && item.show_as!=='free' && item.show_as!=='transparent')
  const seen=new Set<string>()
  const push=(type:string,key:string,sentence:string,items:Item[],link_ref?:string)=>{
    const fact=`${type}:${key}`
    if(seen.has(fact)) return
    seen.add(fact)
    hints.push({link_ref,ref:`lagebild_hint:${type}:${key}`,type,sentence,source_refs:[...new Set(items.flatMap(refs))],is_test:items.some(item=>item.is_test===true)})
  }
  if (!calendar) limitations.push('Kalenderabschnitt nicht verfügbar; Kalenderhinweise sind unvollständig.')
  if (events.some(item=>!['appointment','holiday','information'].includes(item.hint_meaning))) limitations.push('Bedeutung einzelner Kalendereinträge noch nicht bestimmt; Terminanzahlen und Überschneidungen sind unvollständig.')
  if (enabled('holiday')) {
    // Count the exact visible rows, including uncertain identity groups. The label counts
    // list entries, not distinct proven meetings; overlap detection keeps its stricter busy set.
    const listed=projectBriefingSection('calendar',calendar)?.items ?? []
    if (events.some(item=>item.provider==='microsoft' && !(prefs.holiday_calendar_selection_complete??[]).includes(item.source_account_id) && !(prefs.holiday_calendars??[]).some(value=>value.source_account_id===item.source_account_id))) limitations.push('Microsoft-Feiertagskalender noch nicht ausgewählt; Feiertagshinweise sind unvollständig. Bitte einmal die Feiertagskalender auswählen (auch eine leere Auswahl ist möglich).')
    for (const day of [...new Set(holidays.flatMap(item=>item.days as string[]))]) {
      const hs=holidays.filter(item=>item.days.includes(day)), appointments=listed.filter(item=>!item.fringe && item.status!=='cancelled' && Array.isArray(item.days) && item.days.includes(day))
      if (appointments.length) push('holiday',day,`${hintDay(day)}: ${[...new Set(hs.map(item=>item.title))].join(', ')}; trotzdem ${appointments.length} ${appointments.length===1?'Eintrag':'Einträge'} in der Terminliste.`,[...hs,...appointments])
    }
  }
  if (enabled('overlap')) for (let i=0;i<busy.length;i++) for (let j=i+1;j<busy.length;j++) {
    const a=busy[i],b=busy[j]
    if ((a.calendar_weight ?? 2) < 2 || (b.calendar_weight ?? 2) < 2) continue
    const overlapping = a.is_all_day || b.is_all_day ? a.days.some((day:string)=>b.days.includes(day)) : Date.parse(a.start_at)<Date.parse(b.end_at) && Date.parse(b.start_at)<Date.parse(a.end_at)
    if (overlapping) push('overlap',`${a.ref}:${b.ref}`,`${hintDay(a.days.find((day:string)=>b.days.includes(day))??a.days[0])}: ${a.title} und ${b.title}: zwei Termine gleichzeitig${a.status==='tentative'||b.status==='tentative'||a.show_as==='tentative'||b.show_as==='tentative'?' (vorläufig)':''}.`,[a,b])
  }
  if (enabled('mail')) {
    if (!mail) limitations.push('Mailabschnitt nicht verfügbar; Hinweise zu Mails sind unvollständig.')
    if(allItems(mail).some(message=>!Array.isArray(message.related_event_refs))) limitations.push('Zuordnung der gespeicherten Mails zu Terminen noch nicht geprüft; Mailhinweise sind unvollständig.')
    const messages=allItems(mail).filter(message=>(message.label==='wahrscheinlich offen' || message.label==='Antwortstatus noch nicht geprüft') && !message.waiting_exclusion_reasons?.length
      && message.reply_state!=='replied_after_confirmed' && !message.latest_owner_reply_at)
    for (const event of busy) {
      const matches=messages.filter(message=>Array.isArray(message.related_event_refs)
        && message.related_event_refs.some((ref:string)=>refs(event).includes(ref)))
      if (!matches.length) continue
      // One source message is one fact, even when the reader exposes multiple aliases.
      const unique=[...new Map(matches.map(message=>[message.ref,message])).values()]
        .sort((a,b)=>Date.parse(b.received_at??'')-Date.parse(a.received_at??''))
      const people=new Map<string,{name:string;count:number}>()
      for (const message of unique) {
        const key=message.person_ref || String(message.from??'').toLowerCase()
        const person=people.get(key)??{name:message.from_display_name||message.from,count:0}
        person.count++;people.set(key,person)
      }
      // Currently the reader cannot exclude unsynced/out-of-thread replies. No unqualified
      // negative is inferred from the absence of a stored later reply.
      const status=unique.every(message=>message.reply_evidence==='verified_unanswered')?'unbeantwortet':'Antwortstatus nicht vollständig prüfbar'
      push('mail',event.ref,`${event.title} (${hintDay(event.days[0])}): ${[...people.values()].sort((a,b)=>b.count-a.count||a.name.localeCompare(b.name,'de')).map(person=>`${person.count} Mail${person.count===1?'':'s'} von ${person.name}`).join(', ')}; ${status}.`,[event,...unique],unique[0].ref)
    }
    if (mail) limitations.push('Mailhinweise betreffen die wichtigen Mails des gespeicherten Abschnitts. Bereits im lesbaren Thread beantwortete Mails sind ausgeschlossen; vollständige Antwortfreiheit ist ohne vollständige Postfachabdeckung nicht belegt.')
  }
  if (enabled('calendar_change')) for (const change of (calendar?.change_history??[]) as CalendarChange[]) {
    if (now.getTime()-Date.parse(change.detected_at)>=48*3600000) continue
    if ((change.current?.calendar_weight ?? change.baseline.calendar_weight ?? 2) < 2) continue
    push('calendar_change',[...(change.current?.source_refs??change.baseline.source_refs??[change.baseline.ref])].sort().join('|'),change.kind==='deleted'?`${change.baseline.title}: Termin gelöscht.`:`${change.baseline.title}: verlegt von ${displayTime(change.baseline,String(calendar?.time_zone ?? 'Europe/Vienna'))} auf ${displayTime(change.current!,String(calendar?.time_zone ?? 'Europe/Vienna'))}.`,[change.baseline,...(change.current?[change.current]:[])])
  }
  limitations.push(...(calendar?.limitations??[]),...(mail?.limitations??[]))
  return collapseTests(hints,[...new Set(limitations)])
}
