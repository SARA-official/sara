import {franc} from 'franc'
import {todayOrganizerClarification} from './TodayDisplayText'
import {isValidTimeZone, todayDecisionOptionsSchema, todayEditorialEffectsSchema, todayEditorialSchema, type TodayDecisionOption, type TodayEditorial, type TodayEditorialMatter, type TodayEditorialSection} from '@sara/contracts'
import {addDay, localDay} from '../lagebild/semantics'
import {routineLocalTimeToDate} from '../workflow/routineSchedule'
import {systemCOperationTarget,type SystemCInput,type SystemCSource} from './SystemCInput'
import {sameDeclinedSlot,type CalendarSeriesEvidence} from '../calendarSeriesInvestigation'

export interface SystemCGuardEvent {gate:string;reason:string;matter_key?:string;handle?:number;reasons?:string[];rejected_text?:string;rejected_intro?:string}
export interface SystemCGuardResult {
  ok:boolean; editorial:TodayEditorial|null; events:SystemCGuardEvent[]; discarded_refs:number; discarded_matters:number
  invalid_sections:TodayEditorialSection[]; greeting_valid:boolean
}
export const SYSTEM_C_SECTIONS:TodayEditorialSection[]=['decision','important','good_to_know','prepared','communication','calendar','tasks']
const nonempty=(s:unknown):s is string=>typeof s==='string'&&!!s.trim()
const machine=/\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b|\b[0-9a-f]{40,64}\b|\bart_[a-z0-9]{10,}|\b\d{4}-\d\d-\d\d(?:T[\d:.+Z-]+)?|\b(?:B|INFO|T|CAL)-\d+\b|\b(?:atomic_unit|chat_thread|chat_message|artifact_revision|calendar_event|source_refs|INFO-|CAL-)\b/i
const testMarker=/\bTEST\b|\bQA\b/
const testWords=/fixture|synthetisch|synthetic|Please ignore|SARA-Test/i
const inline=/wird geladen|wird verarbeitet|läuft gerade|loading|placeholder|Platzhalter|Stand der Prüfung/i
const emoji=/[\u{1F000}-\u{1FFFF}\u2600-\u27BF\u2B00-\u2BFF\u2300-\u23FF\uFE0F\u200d]/gu
export const stripSystemCEmoji=(text:string)=>text.replace(emoji,'').replace(/\s+/g,' ').trim()
/** Port of sentence-split.mjs: ICU plus German abbreviations and written-month dates. */
export function systemCSentences(text:string):string[] {
  const marker='\uE000'
  let value=stripSystemCEmoji(text).replace(/(\d)\.\s+(?=(?:Januar|Februar|März|April|Mai|Juni|Juli|August|September|Oktober|November|Dezember)\b)/gi,`$1${marker} `)
  for(const abbreviation of ['z. B.','z.B.','u. a.','u.a.','d. h.','d.h.','i. d. R.','Dr.','Prof.','Mag.','Dipl.','bzw.','ca.','ggf.','Nr.','Fr.','Mo.','Di.','Mi.','Do.','Sa.','So.'])
    value=value.split(abbreviation).join(abbreviation.replaceAll('.',marker))
  return [...new Intl.Segmenter('de',{granularity:'sentence'}).segment(value)].map(x=>x.segment.replaceAll(marker,'.').trim()).filter(Boolean)
}
type EditorialLocale = SystemCInput['editorial_locale']
function matchesLanguage(text:string,locale:EditorialLocale) {
  return franc(text,{minLength:20})===(locale==='en'?'eng':'deu')
}
export function systemCGreetingFailures(text:string,maxSentences=3,locale?:EditorialLocale):string[] {
  const clean=stripSystemCEmoji(text),count=systemCSentences(text).length,failures:string[]=[]
  if(!clean)failures.push('empty')
  if(count<1||count>maxSentences)failures.push('sentence_count')
  // Quoted source names are neither the assistant's voice nor its form of address.
  const unquoted=text.replace(/[„“”"][^„“”"]*[„“”"]|[‚‘][^‘’]*[‘’]|«[^»]*»|'[^']*'/g,' ')
  if(/\b(?:Sie|Ihnen|Ihr|Ihre|Ihren|Ihrem|Ihrer|Ihres)\b/.test(unquoted)||/\bS\.?A\.?R\.?A\b/i.test(unquoted))failures.push('address_or_brand')
  if(machine.test(text)||testMarker.test(text)||testWords.test(text)||inline.test(text))failures.push('machine_or_test_text')
  if(!matchesLanguage(clean,locale))failures.push(locale==='en'?'not_english':'not_german')
  return failures
}
/** Sentence limits apply separately; language, tone and machine-text gates keep their combined context. */
export function systemCEditorialGreetingFailures(greeting:{text:string;intro?:string},locale?:EditorialLocale):string[] {
  const textFailures=systemCGreetingFailures(greeting.text,3,locale)
  const introFailures=greeting.intro===undefined?[]:systemCGreetingFailures(greeting.intro,3,locale)
  const combined=greeting.intro===undefined?greeting.text:`${greeting.text} ${greeting.intro}`
  return [...textFailures.filter(reason=>reason==='sentence_count'||reason==='empty'),
    ...introFailures.filter(reason=>reason==='sentence_count').map(()=> 'intro_sentence_count'),
    ...systemCGreetingFailures(combined,Infinity,locale).filter(reason=>reason!=='sentence_count'&&reason!=='empty')]
}
export const systemCGreetingValid=(text:string,maxSentences=3):boolean=>systemCGreetingFailures(text,maxSentences).length===0
/** Match Today's existing day-part boundaries in Vienna, independent of the host time zone. */
export function systemCDayPart(iso:string):'morning'|'afternoon'|'evening' {
  const hour=Number(new Intl.DateTimeFormat('en',{timeZone:'Europe/Vienna',hour:'2-digit',hourCycle:'h23'}).format(new Date(iso)))
  return hour<12?'morning':hour<18?'afternoon':'evening'
}
const normalized = (text: string) => text.normalize('NFKC').replace(/\s+/gu, ' ').trim().toLowerCase()
export function distinctSystemCOptions(options: readonly TodayDecisionOption[]): TodayDecisionOption[] {
  const labels = new Set<string>()
  return options.filter(option => {
    const label = normalized(option.label).replace(/[\p{P}\p{S}]+/gu, ' ').replace(/\s+/gu, ' ').trim()
    if (!label || labels.has(label)) return false
    labels.add(label)
    return true
  })
}

export function systemCSubjectKey(input: SystemCInput, handle: number): string {
  const entry = input.handle_map[handle]
  // Independent questions on the same business object keep their own receipts.
  if(entry.kind==='Today-Info'&&!entry.subscription_key&&!entry.subject_key?.startsWith('sara.info:payment:')&&
    entry.original.entry_kind==='sara_info'&&entry.original.decision_options?.length>=2)
    return entry.ref
  return entry.subject_key ?? entry.ref
}

const dateOnly = /^\d{4}-\d{2}-\d{2}$/u
const explicitOffset = /(?:Z|[+-]\d{2}:\d{2})$/u
const deadlineWords = /(?:\b(?:due|deadline|until|by|bis|spätestens|fällig(?:keit)?|verlängerungsdatum|abholfrist|frist(?:ende)?|zahlbar)\b)/iu
const monthLabels = ['january|jan\.?|januar|jänner', 'february|feb\.?|februar', 'march|mar\.?|märz|maerz', 'april|apr\.?',
  'may|mai', 'june|jun\.?|juni', 'july|jul\.?|juli', 'august|aug\.?', 'september|sept?\.?',
  'october|oct\.?|oktober|okt\.?', 'november|nov\.?', 'december|dec\.?|dezember|dez\.?']
const calendarDate = (year: string, month: string|number, day: string) =>
  [year, String(month).padStart(2, '0'), day.padStart(2, '0')].join('-')
function validCalendarDate(day: string): boolean {
  const parsed = new Date(day+'T00:00:00Z')
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === day
}
function quotedDates(quote: string, at: string|null, timeZone: string): string[] {
  const dates = new Set([...quote.matchAll(/\b(\d{4}-\d{2}-\d{2})(?=T|\b)/gu)].map(match => match[1]!))
  const anchor = at && Number.isFinite(Date.parse(at)) ? (dateOnly.test(at) ? at : localDay(at, timeZone)) : null
  for (const match of quote.matchAll(/\b(\d{1,2})\.(\d{1,2})\.(\d{4})\b/gu)) {
    dates.add(calendarDate(match[3]!, match[2]!, match[1]!))
  }
  for (const [index, names] of monthLabels.entries()) {
    const matches = new RegExp(`\\b(?:(\\d{1,2})\\.?\\s+(?:${names})|(?:${names})\\s+(\\d{1,2})(?:st|nd|rd|th)?)(?![\\p{L}\\d])(?:,?\\s+(\\d{4}))?`, 'giu')
    for (const match of quote.matchAll(matches)) {
      if (match[3]) dates.add(calendarDate(match[3], index + 1, (match[1] ?? match[2])!))
    }
  }
  if (anchor) {
    if (/\b(?:heute|today)\b/iu.test(quote)) dates.add(anchor)
    if (/(?:^|\s)(?:übermorgen|day after tomorrow)\b/iu.test(quote)) dates.add(addDay(anchor, 2))
    else if (/\b(?:morgen|tomorrow)\b/iu.test(quote)) dates.add(addDay(anchor, 1))
  }
  return [...dates].filter(validCalendarDate)
}
function deadlineFact(value: string, timeZone?: string) {
  const zone = isValidTimeZone(timeZone) ? timeZone : 'Europe/Vienna'
  const day = value.slice(0, 10)
  if (!validCalendarDate(day)) return null
  const time = value.slice(11, 16)
  const dayLevel = dateOnly.test(value) || /^24:00(?::00(?:\.0+)?)?(?:Z|[+-]\d{2}:\d{2})?$/u.test(value.slice(11))
  const clock = dayLevel ? '00:00' : time
  const nextDay = dayLevel ? addDay(day, 1) : day
  const offset = value.match(explicitOffset)?.[0]
  if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/u.test(clock)) return null
  const localSeconds=dayLevel?0:Number(value.slice(17)||0)
  const instant = offset
    ? new Date(dayLevel ? nextDay+'T00:00:00'+offset : value)
    : new Date(routineLocalTimeToDate(nextDay, clock, zone).getTime()+localSeconds*1000)
  if(!Number.isFinite(instant.getTime()))return null
  return {deadline_at:instant.toISOString(),
    deadline_date:dayLevel ? day : value, deadline_time_zone:zone}
}
type SourceFacts=Omit<SystemCSource,'kind'>&{kind:SystemCSource['kind']|'Wissen'}
const sourceTexts = (source: SourceFacts) =>
  [source.evidence_text, source.summary, source.title, ...(source.source_body_excerpts ?? []).map(body => body.text)]
const containsQuote = (texts: Array<string|undefined>, quote: string) =>
  normalized(quote) !== '' && texts.some(text => text !== undefined && normalized(text).includes(normalized(quote)))
function corroboratedDeadline(source: SourceFacts, quote: string, value: string, timeZone?: string) {
  if (!deadlineWords.test(quote) || !containsQuote(sourceTexts(source), quote)) return null
  const zone = timeZone && (source.deadline_time_zone === timeZone || normalized(quote).includes(normalized(timeZone)))
    ? timeZone : source.deadline_time_zone
  const quoteOffset = quote.match(/(?:UTC|GMT)\s*([+-]\d{2}:\d{2})|([+-]\d{2}:\d{2})|\b(CEST|CET|UTC|GMT|MESZ|MEZ)\b/u)
  const zoneOffset = quoteOffset?.[1] ?? quoteOffset?.[2] ?? (quoteOffset?.[3] ? ({
    CEST:'+02:00', MESZ:'+02:00', CET:'+01:00', MEZ:'+01:00', UTC:'Z', GMT:'Z',
  } as Record<string,string>)[quoteOffset[3]] : undefined)
  const offset = value.match(explicitOffset)?.[0]
  const hasZulu = /\dT\d{2}:\d{2}(?::\d{2})?Z\b/u.test(quote)
  if (offset && offset !== zoneOffset && !(offset === 'Z' && hasZulu) &&
    (!isValidTimeZone(zone) || Date.parse(value)!==Date.parse(deadlineFact(value.replace(explicitOffset,''),zone)?.deadline_at??''))) return null
  const dates = quotedDates(quote, source.at, isValidTimeZone(zone) ? zone : 'Europe/Vienna')
  if (dates.length !== 1 || dates[0] !== value.slice(0, 10)) return null
  const time = value.slice(11).replace(explicitOffset,'').replace(/^(\d{2}:\d{2}):00(?:\.0+)?$/u,'$1')
  const statedTime = [...quote.matchAll(/(?<![\d.])(?:T)?(\d{1,2}):([0-5]\d)(?::([0-5]\d)(\.\d+)?)?(?!\d)/gu)]
    .filter(match => match.index === 0 || !/[+-]/u.test(quote[match.index!-1]!))
    .map(match => match[1]!.padStart(2, '0')+':'+match[2]+(match[3]&&(match[3]!=='00'||Number(match[4])>0)?':'+match[3]+(match[4]??''):''))
  const times = [...new Set(statedTime)]
  if (times.length && (times.length !== 1 || times[0] !== time) || time && !times.length) return null
  const datedValue = zoneOffset && !offset ? dateOnly.test(value) ? value+'T24:00'+zoneOffset : value+zoneOffset : value
  return deadlineFact(datedValue, zone)
}

const roleEvidence: Record<NonNullable<TodayEditorialMatter['subscription_evidence']>[number]['role'], RegExp> = {
  annual:/\b(?:jährlich(?:e[nrsm]?)?|jahres\p{L}*|annual(?:ly)?|yearly|(?:one|1) year|12 monat\p{L}*|12 months)\b/iu,
  opt_out:/\b(?:kündig\p{L}*|kündbar|abbestell\p{L}*|abmeld\p{L}*|widersprech\p{L}*|cancel\p{L}*|opt[ -]out|unsubscribe|turn off (?:auto[ -]?)?renewal)\b/iu,
  choice:/\b(?:wahl|entscheide\p{L}*|choose|decide|option\p{L}*|alternativ\p{L}*|verläng\p{L}*|renew\p{L}*|kündig\p{L}*|cancel\p{L}*|opt[ -]out|accept|decline|angebot|offer)\b/iu,
  cancellation:/\b(?:(?:wurde|ist|haben|hiermit)\b[^.\n]*\b(?:gekündigt|storniert)|(?:kündigung|stornierung)\b[^.\n]*\b(?:bestätigt|erhalten|eingegangen|wirksam)|(?:has been|was|is|successfully)\s+cancell?ed|cancel(?:l)?ation (?:confirmed|complete|received)|(?:cancelled|canceled) (?:on|your|successfully))\b/iu,
  offer:/\b(?:an(?:ge)?bot\p{L}*|aktion\p{L}*|rabatt\p{L}*|offer\p{L}*|promot\p{L}*|discount\p{L}*)\b/iu,
  replacement:/\b(?:(?:neue (?:bestellung|lizenz)|ersatzbestellung|bestellbestätigung|bestellung bestätigt)|(?:new|replacement) (?:order|subscription)|order (?:confirmation|confirmed|placed)|(?:aktion|angebot|offer)\b[^.\n]*\b(?:angenommen|akzeptiert|accepted))\b/iu,
}
const negativeCancellation = /\b(?:nicht|noch nicht|not|failed to|unable to)\s+(?:(?:erfolgreich|successfully)\s+)?(?:gekündigt|storniert|bestätigt|cancelled|canceled|confirmed)\b/iu
const subscriptionChoiceKinds = {
  keep_subscription:/\b(?:verläng\p{L}*|weiterführ\p{L}*|behalt\p{L}*|fortsetz\p{L}*|renew\p{L}*|continue|keep)\b/iu,
  cancel_subscription:roleEvidence.opt_out,
  accept_offer:/\b(?:akzeptier\p{L}*|annehm\p{L}*|accept\p{L}*|einlös\p{L}*|redeem)\b/iu,
  decline_offer:/\b(?:ablehn\p{L}*|declin\p{L}*|reject\p{L}*|verstreichen|gilt bis|gültig bis|let (?:it|the offer) expire|offer expires|valid until)\b/iu,
} as const
const sourceOptions = (source: SourceFacts): TodayDecisionOption[] => {
  const options = todayDecisionOptionsSchema.safeParse(source.options)
  return options.success && source.needs_decision !== false ? options.data ?? [] : []
}
// A question is its own decision, even if a second question names the same
// object. The prepared target remains evidence, never authority to answer it.
function openProducer(input:SystemCInput,source:SourceFacts){
  if(source.kind!=='Today-Info'||source.needs_decision!==true||source.subscription)return
  const handle=input.handle_map[source.source]
  if(!handle||!handle.ref.startsWith('notification:')||handle.original.entry_kind!=='sara_info'||handle.original.is_test||handle.decision_origin===null)return
  const options=distinctSystemCOptions(sourceOptions(source))
  const stored=todayDecisionOptionsSchema.safeParse(handle.original.decision_options)
  if(options.length<2||!stored.success||!stored.data||JSON.stringify(options)!==JSON.stringify(stored.data))return
  const origin=handle.decision_origin
  if(origin&&handle.ref!=='notification:'+origin.notification_id)return
  if(!Array.isArray(handle.original.source_refs))return
  // Older packets carry the receipt and its issued original, but no question key.
  // Never pick one arbitrary original from a supporting source collection.
  const refs=[...new Set<string>(handle.original.source_refs)].filter(ref=>ref!==handle.ref)
  const anchor=origin?origin.source_ref:refs.length===1?refs[0]:undefined
  if(anchor&&(!refs.includes(anchor)||!handle.source_refs.includes(anchor)))return
  return {source,options,anchor}
}

function bindProducer(input:SystemCInput,matter:TodayEditorialMatter,primary:SourceFacts,
  producers:NonNullable<ReturnType<typeof openProducer>>[],sources:Map<number,SourceFacts>){
  if(primary.decision_only||primary.subscription||primary.kind==='Wissen')return
  if(matter.section!=='decision'&&matter.expected_action!=='decide'&&!matter.effects?.length)return
  const subject=input.handle_map[primary.source]
  if(!subject||subject.original.is_test)return
  const cited=new Set(matter.source_refs)
  const matches=producers.filter(({source,anchor,options})=>{
    if(source.source===primary.source)return true
    if(!anchor||sourceOptions(primary).length)return false
    const actions=new Set(options.map(option=>option.action_kind))
    if(subject.ref===anchor||subject.subject_key===anchor){
      // A general supporting citation is not a request about the producer.
      // Only a direct subject or an exact operation on that subject qualifies.
      return matter.effects?.length?matter.effects.every(effect=>effect.target===primary.source&&
          actions.has(effect.kind)&&systemCOperationTarget(subject,effect.kind)===anchor)
        :cited.has(source.source)&&matter.section==='decision'
    }
    if(primary.kind!=='Kalenderserie')return false
    const series=subject.original as CalendarSeriesEvidence
    const draft=series.recommended_draft&&actions.has('reply_to_organizer_first')&&
      series.supported_operations.includes('email_draft')
    const removal=series.candidate&&actions.has('clean_up_declined_recurring_series')&&
      series.supported_operations.includes(series.candidate.kind)
    const retained=draft?series.recommended_draft!.retained_refs:removal?series.candidate!.retained_refs:undefined
    if(!retained?.length||!primary.compare_series?.length||matter.effects?.some(effect=>
      effect.target!==primary.source||!(draft&&effect.kind==='email_draft'||removal&&effect.kind===series.candidate!.kind)))return false
    const comparison=primary.compare_series.filter(handle=>{
      const control=input.handle_map[handle]
      return cited.has(handle)&&sources.get(handle)?.kind==='Kalenderserie'&&control&&!control.original.is_test&&
        retained.includes(control.ref)&&control.original.occurrence_refs?.includes(anchor)&&source.related_series?.includes(handle)
    })
    return comparison.length===1
  })
  if(matches.length!==1)return
  const {source,options}=matches[0]!
  if(matter.options.some(o=>!options.some(option=>option.label===o.label&&option.action_kind===o.action_kind)))return
  if(source.source!==primary.source){
    if(producers.some(other=>other.source.source!==source.source&&cited.has(other.source.source)))return
    if(!cited.has(source.source))matter.source_refs.push(source.source)
    if(!matter.items.some(item=>item.source_ref===source.source))matter.items.push({source_ref:source.source,role:null})
  }
  matter.primary_source=source.source
  matter.options=options
  matter.section='decision'
  matter.expected_action='decide'
  matter.action_text??=source.decision_question??null
}

function subscriptionFacts(m:TodayEditorialMatter, primary:SourceFacts, sources:Map<number,SourceFacts>) {
  if (!primary.subscription) return undefined
  const {subject, search_complete} = primary.subscription
  const evidence = (m.subscription_evidence ?? []).filter(({source_ref, role, quote}) => {
    const original = sources.get(source_ref)
    return original?.subscription?.subject === subject && original.subscription.evidence === true
      && containsQuote([original.evidence_text], quote) && roleEvidence[role].test(quote)
      && (role!=='cancellation' || !negativeCancellation.test(quote))
  })
  const evidence_roles = [...new Set(evidence.map(entry=>entry.role))]
  const annual = evidence_roles.includes('annual'), opt_out = evidence_roles.includes('opt_out')
  const cancellations = evidence.filter(entry=>entry.role==='cancellation')
  const replacements = evidence.filter(entry=>entry.role==='replacement')
  const settled = cancellations.some(cancel=>replacements.some(replacement=>cancel.source_ref!==replacement.source_ref))
  const choices = evidence.filter(entry=>entry.role==='choice')
  const options = distinctSystemCOptions(m.options.filter(option=> {
    const pattern = subscriptionChoiceKinds[option.action_kind as keyof typeof subscriptionChoiceKinds]
    return pattern instanceof RegExp && pattern.test(option.label) && choices.some(choice=>pattern.test(choice.quote))
  }))
  const kinds = new Set(options.map(option=>option.action_kind))
  const open = search_complete && !settled && !cancellations.length && (annual||opt_out)
    && (kinds.has('keep_subscription')&&kinds.has('cancel_subscription') || kinds.has('accept_offer')&&kinds.has('decline_offer'))
  return {evidence, options:open?options:[],
    state:{status:settled?'settled' as const:open?'open_choice' as const:'incomplete' as const,annual,opt_out,evidence_roles,search_complete}}
}

const visible=(m:TodayEditorialMatter)=>[m.title,m.summary,m.deadline??'',m.why_shown,m.action_text??'',...m.items.map(x=>x.role??''),...m.options.map(x=>x.label)].join('\n')
// The producer cites an occurrence of the accepted series. Only the domain
// investigation can link it to an external organizer's declined series.
function organizerClarification(input:SystemCInput,matter:TodayEditorialMatter,
  producers:NonNullable<ReturnType<typeof openProducer>>[]){
  const producer=producers.find(p=>p.source.source===matter.primary_source)
  if(!producer?.anchor||!producer.options.some(option=>option.action_kind==='reply_to_organizer_first'))return
  const series=input.packet.sources.filter(s=>s.kind==='Kalenderserie').flatMap(source=>{
    const handle=input.handle_map[source.source]
    if(handle?.kind!=='Kalenderserie'||handle.original.is_test||handle.original.ref!==handle.ref||
      handle.original.no_ai_usage||handle.original.deleted_at||handle.original.visible===false)return []
    return [{source,handle,row:handle.original as CalendarSeriesEvidence}]
  })
  const controls=series.filter(({row})=>row.occurrence_refs.includes(producer.anchor!))
  if(controls.length!==1)return
  const {source:control,row:accepted}=controls[0]!
  if(!producer.source.related_series?.includes(control.source)||accepted.own_response_status!=='accepted'||
    !accepted.organizer_key||!accepted.series_master_id)return
  const recommendations=series.filter(({row})=>row.recommended_draft?.retained_refs.includes(accepted.ref))
  if(recommendations.length!==1)return
  const {source,handle,row}=recommendations[0]!
  if(row.recommended_draft?.reason_code!=='clarify_slots'||row.recommended_draft.retained_refs.length!==1||
    row.own_response_status!=='declined'||row.organizer_key!==accepted.organizer_key||
    !row.series_master_id||row.series_master_id===accepted.series_master_id||
    source.compare_series?.length!==1||source.compare_series[0]!==control.source||
    systemCOperationTarget(handle,'email_draft')!==row.ref)return
  return {target:source.source,comparison:control.source,title:row.title,comparisonTitle:accepted.title}
}

// G9 has matched this decision to the producer's exact options. Expand only
// owner-declined slots. The primary notification may cite an older occurrence
// of the accepted comparison, not one of the declined copies.
function attachCleanupChoices(input:SystemCInput,output:TodayEditorial,producers:NonNullable<ReturnType<typeof openProducer>>[]){
  const series=input.packet.sources.filter(s=>s.kind==='Kalenderserie')
    .map(s=>({handle:s.source,row:input.handle_map[s.source].original as CalendarSeriesEvidence}))
  for(const matter of output.matters){
    if(!matter.options.some(option=>option.action_kind==='clean_up_declined_recurring_series'))continue
    const cited=new Set(matter.source_refs)
    const producer=producers.find(p=>p.source.source===matter.primary_source)
    // When a producer owns the decision, arbitrary model citations must not
    // expand its scope. Start at its issued object and Core's retained links.
    const linked=new Set(input.packet.sources.flatMap(s=>cited.has(s.source)?s.related_series??[]:[]))
    const comparisons=new Set(series.filter(({handle,row})=>producer
      ?producer.anchor&&producer.source.related_series?.includes(handle)&&row.occurrence_refs.includes(producer.anchor)
      :linked.has(handle)||cited.has(handle)).map(s=>s.row.ref))
    const anchors=series.filter(({row})=>row.own_response_status==='declined'&&(
      comparisons.has(row.ref)||row.recommended_draft?.retained_refs.some(ref=>comparisons.has(ref))||
      row.candidate?.retained_refs.some(ref=>comparisons.has(ref))))
    // A shared time and title do not link an unrelated calendar. Require an
    // admitted overlap that actually cites both originals before expanding.
    const pairs=input.packet.sources.filter(s=>input.handle_map[s.source].ref.startsWith('lagebild_hint:overlap:'))
      .map(s=>new Set(input.handle_map[s.source].source_refs))
    const seen=new Set<string>()
    for(const {handle,row} of series){
      if(seen.has(row.series_master_id)||!anchors.some(anchor=>anchor.handle===handle||
        sameDeclinedSlot(anchor.row,row)&&pairs.some(pair=>pair.has(anchor.row.ref)&&pair.has(row.ref))))continue
      seen.add(row.series_master_id)
      if(!cited.has(handle)){
        matter.source_refs.push(handle)
        matter.context_sources??=[]
        matter.context_sources.push(handle)
      }
      if(!matter.items.some(item=>item.source_ref===handle))matter.items.push({source_ref:handle,role:null})
      const effects=matter.effects??=[]
      for(const kind of ['calendar_silence','calendar_hide','calendar_stop_reminders','calendar_remove_copy'] as const){
        if(!row.supported_operations.includes(kind))continue
        for(const after of ['occurrence','series'] as const){
          // A covered series removal carries its own exact retained controls.
          if(kind==='calendar_remove_copy'&&after==='series'&&row.candidate)continue
          if(effects.some(e=>e.target===handle&&e.kind===kind&&e.after===after))continue
          let id=kind+'-'+after+'-'+row.series_master_id
          while(effects.some(e=>e.id===id))id+='-choice'
          effects.push({id,kind,target:handle,retained:[],after,depends_on:[],reason:row.title})
        }
      }
    }
  }
}

// A domain-prepared series proposal needs no model-selected effect. Match the exact
// occurrence on an existing matter, or preserve the offer as its own native calendar item.
function attachSeriesProposals(input:SystemCInput,output:TodayEditorial,eligible?:Set<number>){
  const series=input.packet.sources.filter(source=>source.kind==='Kalenderserie')
  const byRef=new Map(series.map(source=>[input.handle_map[source.source].ref,source.source]))
  for(const source of series){
    const row=input.handle_map[source.source].original as CalendarSeriesEvidence
    const proposal=row.candidate
    if(!proposal||!row.supported_operations.includes(proposal.kind)||eligible&&!eligible.has(source.source))continue
    const retained=proposal.retained_refs.map(ref=>byRef.get(ref))
    if(!retained.length||!retained.every((handle):handle is number=>handle!==undefined&&handle!==source.source))continue
    const matching=new Set([source.source,...input.packet.sources.filter(s=>s.related_series?.includes(source.source)).map(s=>s.source)])
    const subject=systemCSubjectKey(input,source.source)
    let matter=output.matters.find(m=>m.effects?.some(e=>e.kind===proposal.kind&&e.target===source.source))
      ??output.matters.find(m=>m.primary_subject_keys?.includes(subject))
      ??output.matters.find(m=>m.primary_source!==undefined&&matching.has(m.primary_source))
      ??output.matters.find(m=>m.source_refs.some(h=>matching.has(h)))
    if(!matter){
      // Preserve the full native title on the resolved card and in its source. Only
      // the stored editorial feedback carrier has a 70-character title field.
      const title=source.title.length<=70?source.title:source.title.slice(0,69).replace(/[\uD800-\uDBFF]$/,'')+'…'
      matter={matter_key:'series-'+row.series_master_id,section:'calendar',title,summary:'',
        why_shown:row.calendar_name,expected_action:'review',action_text:null,
        deadline:null,urgency:'normal',importance:'normal',primary_source:source.source,context_sources:[],
        source_refs:[source.source],items:[],options:[],primary_subject_keys:[subject],item_kinds:['task']}
      output.matters.push(matter)
    }
    for(const handle of [source.source,...retained]){
      if(!matter.source_refs.includes(handle)){
        matter.source_refs.push(handle)
        matter.context_sources??=[]
        matter.context_sources.push(handle)
      }
      if(!matter.items.some(item=>item.source_ref===handle))matter.items.push({source_ref:handle,role:null})
    }
    const effects=matter.effects??=[]
    const existing=effects.find(effect=>effect.target===source.source&&effect.kind===proposal.kind)
    if(existing)existing.retained=retained
    else effects.push({id:'remove-'+row.series_master_id,kind:proposal.kind,target:source.source,retained,
      after:proposal.kind==='calendar_remove'?null:'series',depends_on:[],reason:proposal.reason})
  }
}

/** G10: pure transformation of a frozen input; this module owns no database/source writes. */
export function guardSystemC(content:string,finishReason:string,input:SystemCInput,publication=false):SystemCGuardResult {
  const events:SystemCGuardEvent[]=[],invalid=new Set<TodayEditorialSection>();let discarded_refs=0,discarded_matters=0,total_refs=0
  const result=(editorial:TodayEditorial|null,greeting_valid=false):SystemCGuardResult=>({ok:editorial!==null,editorial,events,discarded_refs,discarded_matters,invalid_sections:[...invalid],greeting_valid})
  let raw:unknown
  try{raw=JSON.parse(content)}catch{events.push({gate:'G1',reason:'Incomplete JSON'});return result(null)}
  if (typeof raw === 'object' && raw !== null && 'matters' in raw && Array.isArray(raw.matters)) {
    const matters: unknown[] = raw.matters
    for (const matter of matters) {
      if (typeof matter !== 'object' || matter === null || Array.isArray(matter)) continue
      // An unsupported proposal must not discard the edition or silently offer a subset of a plan.
      if ('effects' in matter && !todayEditorialEffectsSchema.safeParse(matter.effects).success) {
        delete matter.effects
        events.push({gate:'G2',reason:'Invalid effect proposal, advice only'})
      }
      if (!('options' in matter) || matter.options === null) Object.assign(matter, {options: []})
    }
  }
  const parsed=todayEditorialSchema.safeParse(raw)
  if(finishReason!=='stop'||!parsed.success){events.push({gate:'G1',reason:finishReason!=='stop'?`Incomplete completion: ${finishReason}`:'Invalid editorial carrier'});return result(null)}
  const output=parsed.data,allowed=new Set([...input.packet.sources.map(x=>x.source),...input.packet.knowledge.map(x=>x.source)])
  // At publication the preceding rebind has already excluded changed targets and
  // retained originals. Reconstruct only those native cards, never a new candidate
  // seen for the first time on the second read. Model-authored prose stays in G1–G9.
  const standalone=publication?new Set<number>():undefined
  if(standalone)output.matters=output.matters.filter(m=>{
    const handle=m.primary_source
    const row=handle&&input.handle_map[handle]
    if(!handle||!row||row.kind!=='Kalenderserie'||!row.original.candidate||
      m.matter_key!=='series-'+row.original.series_master_id)return true
    standalone.add(handle)
    return false
  })
  const source=new Map<number,SourceFacts>([
    ...input.packet.sources.map(row=>[row.source,row] as const),
    ...input.packet.knowledge.map(row=>[row.source,{source:row.source,kind:'Wissen' as const,
      title:row.label,summary:typeof row.value==='string'?row.value:'',at:row.observed_at}] as const),
  ]),keys=new Set<string>()
  const producers=input.packet.sources.flatMap(row=>openProducer(input,row)??[])
  const bySubject=new Map<string,TodayEditorialMatter>(),catalogueSubjects=new Map<string,number[]>()
  const sheetOwners=new Map<number,TodayEditorialMatter>()
  const moveSourcesOut=(matter:TodayEditorialMatter,handles:ReadonlySet<number>)=>{
    if(!handles.size)return
    matter.source_refs=matter.source_refs.filter(handle=>!handles.has(handle))
    matter.items=matter.items.filter(item=>!handles.has(item.source_ref))
    matter.context_sources=matter.context_sources?.filter(handle=>!handles.has(handle))
    for(const handle of handles)events.push({gate:'G9',reason:'Different primary source moved out of proposed entry',handle,matter_key:matter.matter_key})
  }
  // G3: every cited sheet belongs to one admitted matter and is nested there.
  const claimPreparedSheets=(matter:TodayEditorialMatter)=>{
    const alreadyClaimed=new Set<number>()
    for(const handle of new Set(matter.source_refs)){
      if(source.get(handle)?.kind!=='Vorbereitetes Blatt')continue
      const owner=sheetOwners.get(handle)
      if(owner&&owner!==matter){
        if(handle!==matter.primary_source){alreadyClaimed.add(handle);continue}
        // A primary sheet takes precedence over an earlier context citation.
        moveSourcesOut(owner,new Set([handle]))
      }
      sheetOwners.set(handle,matter)
      if(!matter.items.some(item=>item.source_ref===handle)){
        matter.items.push({source_ref:handle,role:null})
        events.push({gate:'G3',reason:'Cited prepared source attached',handle,matter_key:matter.matter_key})
      }
    }
    moveSourcesOut(matter,alreadyClaimed)
  }
  for(const entry of input.packet.sources){
    if(entry.kind!=='Today-Info')continue
    const key=systemCSubjectKey(input,entry.source)
    const aliases=catalogueSubjects.get(key)
    if(aliases)aliases.push(entry.source)
    else catalogueSubjects.set(key,[entry.source])
  }
  const filterRefs=(refs:number[],matter_key?:string)=>refs.filter(handle=>{
    total_refs++
    if(allowed.has(handle))return true
    discarded_refs++;events.push({gate:'G2',reason:'Unknown or unprovided handle',handle,...(matter_key?{matter_key}:{})});return false
  })
  output.greeting.source_refs=filterRefs(output.greeting.source_refs)
  const greetingUsesInvitation=output.greeting.source_refs.some(handle=>source.get(handle)?.decision_only)
  for(const history of output.history)history.source_refs=filterRefs(history.source_refs)
  output.history=output.history.filter(x=>x.source_refs.length)
  const judgments=new Map<string,TodayEditorial['calendar_judgments'][number]>()
  output.calendar_judgments=output.calendar_judgments.filter(j=>{
    const before=j.event_sources.length;j.event_sources=filterRefs(j.event_sources)
    if(before!==j.event_sources.length||new Set(j.event_sources).size<2||
      !j.event_sources.every(h=>['Termin','Kalenderserie'].includes(source.get(h)?.kind??'')&&!source.get(h)?.decision_only))return false
    const events=new Set(j.event_sources.map(handle=>input.handle_map[handle].ref))
    if(events.size<2)return false
    const key=[...events].sort().join(',')
    const earlier=judgments.get(key)
    if(!earlier){judgments.set(key,j);return true}
    if(earlier.is_personal_conflict!==j.is_personal_conflict)earlier.is_personal_conflict=null
    return false
  })
  // v6 checker evaluates one combined visible block; short calendar labels misdetect individually.
  // Source titles are copied verbatim and may be in another language than the reader's.
  const languageText=[output.greeting.text,output.greeting.intro??'',...output.matters.map(m=>visible(m)),
    ...(input.editorial_locale?[]:output.matters.flatMap(m=>m.items.map(item=>input.handle_map[item.source_ref]?.title??'')))].join('\n')
  const languageMatches=matchesLanguage(languageText,input.editorial_locale)
  output.matters=output.matters.filter(m=>{
    const reject=(gate:string,reason:string,keepPrior=true)=>{events.push({gate,reason,matter_key:m.matter_key});if(keepPrior)invalid.add(m.section);discarded_matters++;return false}
    m.source_refs=filterRefs(m.source_refs,m.matter_key)
    m.items=m.items.filter(item=>{
      total_refs++
      if(source.get(item.source_ref)?.kind!=='Wissen'&&source.has(item.source_ref)&&m.source_refs.includes(item.source_ref))return true
      discarded_refs++;events.push({gate:'G2',reason:'Nested source is not an admitted cited catalogue source',handle:item.source_ref,matter_key:m.matter_key});return false
    })
    if(!m.source_refs.length)return reject('G2','Matter has no remaining citation')
    const proposedPrimary=m.primary_source??m.source_refs.find(handle=>source.get(handle)?.kind!=='Wissen'&&!source.get(handle)?.subscription?.evidence)??m.source_refs.find(handle=>source.has(handle))
    const proposedSource=proposedPrimary===undefined?undefined:source.get(proposedPrimary)
    if(proposedPrimary===undefined||!proposedSource||!m.source_refs.includes(proposedPrimary))return reject('G2','No admitted primary business source')
    // Bind before independent-source separation, while all original citations
    // are still available. Publication only revalidates the frozen choice.
    if(!publication)bindProducer(input,m,proposedSource,producers,source)
    const primaryHandle=m.primary_source??proposedPrimary
    const primary=source.get(primaryHandle)!
    const subject=systemCSubjectKey(input,primaryHandle)
    const question=producers.find(producer=>producer.source.source===primaryHandle)
    const context:number[]=[],primaryHandles:number[]=[]
    const independentSources=new Set<number>()
    for(const handle of m.source_refs){
      const citation=source.get(handle)
      if(!citation||citation.kind==='Wissen'&&handle!==primaryHandle){context.push(handle);continue}
      if(systemCSubjectKey(input,handle)===subject){primaryHandles.push(handle);continue}
      const linkedOriginal=citation.subscription?.evidence===true&&citation.subscription.subject===primary.subscription?.subject
      const independentAction=citation.decision_only||sourceOptions(citation).length>0||citation.deadline_at!==undefined
        ||citation.needs_decision===true||citation.kind==='Offene Aufgabe'
      // A linked task stays context only. Its deadline and choices never become the primary subject's.
      const linkedTask=citation.kind==='Offene Aufgabe'&&(question?.anchor===input.handle_map[handle].ref||
        m.effects?.some(effect=>effect.kind.startsWith('task_')&&effect.target===handle))
      if(!linkedOriginal&&!linkedTask&&independentAction){independentSources.add(handle);continue}
      context.push(handle)
    }
    for(const alias of catalogueSubjects.get(subject)??[]){
      if(!m.source_refs.includes(alias))m.source_refs.push(alias)
      if(!primaryHandles.includes(alias))primaryHandles.push(alias)
    }
    const originalMail=primary.subscription?input.packet.sources.filter(candidate=>
      candidate.subscription?.subject===primary.subscription?.subject&&candidate.subscription?.evidence===true):[]
    for(const original of originalMail){
      if(!m.source_refs.includes(original.source))m.source_refs.push(original.source)
      if(systemCSubjectKey(input,original.source)===subject){
        if(!primaryHandles.includes(original.source))primaryHandles.push(original.source)
      }else if(!context.includes(original.source))context.push(original.source)
      if(!m.items.some(item=>item.source_ref===original.source))m.items.push({source_ref:original.source,role:null})
    }
    m.primary_source=primaryHandle
    m.context_sources=context
    m.primary_subject_keys=[subject]
    const movedTestSource=[...independentSources].some(handle=>input.handle_map[handle]?.original.is_test===true)
    moveSourcesOut(m,independentSources)
    if(new Set(m.items.map(x=>x.source_ref)).size!==m.items.length)return reject('G2','Duplicate nested source')
    const text=visible(m)
    if(machine.test(text))return reject('G4','Internal identifier or ISO date in visible text')
    if(!languageMatches)return reject('G5',input.editorial_locale==='en'?'Combined visible editorial text is not English':'Combined visible editorial text is not German')
    if(testMarker.test(text)||testWords.test(text)||movedTestSource||m.source_refs.some(h=>input.handle_map[h]?.original.is_test===true))return reject('G6','Test content')
    if(inline.test(text))return reject('G7','Inline process status')
    if(!nonempty(m.why_shown)&&m.expected_action==='none'){
      output.history.push({source_refs:m.source_refs,reason_code:'no_action'})
      events.push({gate:'R5',reason:'No reason to show and no expected action; retained in history',matter_key:m.matter_key});discarded_matters++;return false
    }
    if(!nonempty(m.why_shown)||(m.expected_action!=='none'&&!nonempty(m.action_text)))return reject('R5','Missing why_shown or action_text')
    if(m.expected_action==='none'&&m.action_text!==null)return reject('R5','Information-only matter carries action text')
    const subscription=subscriptionFacts(m,primary,source)
    delete m.subscription_state
    if(subscription){
      m.subscription_evidence=subscription.evidence
      m.subscription_state=subscription.state
    }
    const choicesBySource=primaryHandles.map(handle=>sourceOptions(source.get(handle)!))
    const supplied=sourceOptions(primary)
    const aliasOptions=choicesBySource.filter(choices=>choices.length)
    const singleAliasSet=aliasOptions.every(choices=>JSON.stringify(choices)===JSON.stringify(aliasOptions[0]))
      ? aliasOptions[0]??[] : []
    const offered=subscription?subscription.options:supplied.length?supplied:primary.needs_decision===false?[]:singleAliasSet
    const proposed=distinctSystemCOptions(m.options), options=distinctSystemCOptions(offered)
    const matches=JSON.stringify(proposed)===JSON.stringify(options)
    const decisionOpen=m.section==='decision'&&m.expected_action==='decide'&&options.length>=2&&matches&&(!subscription||subscription.state.status==='open_choice')
    const nativeInvitation=primary.decision_only===true
    const task=primary.kind==='Offene Aufgabe'||input.handle_map[primaryHandle]?.original.entry_kind==='task_question'
    const storedPayment=subject.startsWith('sara.info:payment:')
    const subscriptionInfo=!decisionOpen&&subscription&&(m.expected_action!=='pay'||subscription.state.status==='settled'&&!storedPayment)
    const warning=!subscriptionInfo&&(m.section==='important'||m.expected_action==='pay'||primary.item_kinds?.includes('warning')===true)
    if(nativeInvitation){
      m.section='calendar'
      m.expected_action='decide'
    }else if(subscriptionInfo){
      m.section='good_to_know'
      m.expected_action='none'
      m.action_text=null
    }else if(!decisionOpen&&m.section==='decision'){
      m.section=warning?'important':task||m.expected_action==='reply'||m.expected_action==='decide'?'tasks':'good_to_know'
      if(m.expected_action==='decide')m.expected_action='review'
      events.push({gate:'G9',reason:'Decision has no single supported open set of distinct options',matter_key:m.matter_key})
    }
    m.options=!nativeInvitation&&decisionOpen?options:[]
    const hasTask=!subscriptionInfo&&(task||!['none','decide','attend'].includes(m.expected_action)||primary.item_kinds?.includes('task')===true)
    m.item_kinds=nativeInvitation||decisionOpen?['decision']:warning?(hasTask?['warning','task']:['warning']):hasTask?['task']:['information']

    const typedDates=primaryHandles.flatMap(handle=>{
      const fact=source.get(handle)
      const deadline=fact?.deadline_at?deadlineFact(fact.deadline_at,fact.deadline_time_zone):null
      return deadline?[deadline]:[]
    })
    const citation=m.deadline_evidence
    const deadlineSource=citation&&primaryHandles.includes(citation.source_ref)?source.get(citation.source_ref):undefined
    const quoted=citation&&deadlineSource?corroboratedDeadline(deadlineSource,citation.quote,citation.date,citation.time_zone):null
    const deadlineByInstant=new Map([...typedDates,...(quoted?[quoted]:[])].map(fact=>[fact.deadline_at,fact]))
    const ambiguous=deadlineByInstant.size>1||m.deadline_uncertain==='ambiguous'||
      primaryHandles.some(handle=>source.get(handle)?.deadline_uncertain==='ambiguous')
    const deadline=!ambiguous&&deadlineByInstant.size===1?[...deadlineByInstant.values()][0]:null
    delete m.deadline_status
    delete m.deadline_date
    delete m.deadline_time_zone
    m.deadline_at=null
    if(deadline){
      Object.assign(m,deadline)
      if(decisionOpen&&Date.parse(deadline.deadline_at)<=Date.parse(input.packet.snapshot_at)){
        m.section='good_to_know'
        m.expected_action='none'
        m.action_text=null
        m.options=[]
        m.item_kinds=['information']
        if(m.subscription_state?.status==='open_choice')m.subscription_state.status='incomplete'
      }
    }else if(ambiguous||citation||m.deadline_uncertain||m.deadline||m.expected_action==='pay'){
      m.deadline_status=ambiguous?'ambiguous':'missing'
      m.deadline_uncertain=m.deadline_status
      m.deadline=null
    }
    if(keys.has(m.matter_key))return reject('G1','Duplicate matter_key',false)
    keys.add(m.matter_key)
    const duplicate=bySubject.get(subject)
    if(duplicate){
      const combinedRefs=[...new Set([...duplicate.source_refs,...m.source_refs])]
      const combinedItems=[...new Map([...m.items,...duplicate.items].map(item=>[item.source_ref,item])).values()]
      const combinedContext=[...new Set([...(duplicate.context_sources??[]),...context])]
      const combinedEvidence=[...new Map([...(duplicate.subscription_evidence??[]),...(m.subscription_evidence??[])]
        .map(proof=>[JSON.stringify(proof),proof])).values()]
      const incompatibleDeadlines=duplicate.deadline_at!=null&&m.deadline_at!=null&&duplicate.deadline_at!==m.deadline_at
      const replace=duplicate.subscription_state?.status!=='settled'&&m.subscription_state?.status==='settled'||
        duplicate.options.length<2&&m.options.length>=2
      const sameQuestion=question&&duplicate.primary_source===m.primary_source
      const prepared=sameQuestion?(duplicate.effects?.length?duplicate.effects:m.effects):undefined
      if(replace)Object.assign(duplicate,m,{matter_key:duplicate.matter_key})
      if(prepared?.length)duplicate.effects=prepared
      duplicate.source_refs=combinedRefs
      duplicate.items=combinedItems
      duplicate.context_sources=combinedContext
      if(combinedEvidence.length)duplicate.subscription_evidence=combinedEvidence
      if(incompatibleDeadlines){
        duplicate.deadline_at=null
        duplicate.deadline=null
        delete duplicate.deadline_date
        delete duplicate.deadline_time_zone
        duplicate.deadline_evidence=null
        duplicate.deadline_uncertain=duplicate.deadline_status='ambiguous'
      }
      claimPreparedSheets(duplicate)
      events.push({gate:'G9',reason:'Duplicate subject cited in an existing matter',matter_key:m.matter_key})
      discarded_matters++
      return false
    }
    bySubject.set(subject,m)
    claimPreparedSheets(m)
    return true
  })
  // G2 runs again after source movement, including at publication with the current catalogue.
  for(const matter of output.matters){
    const organizerChoice=matter.options.some(option=>option.action_kind==='reply_to_organizer_first')
    const clarification=organizerChoice?organizerClarification(input,matter,producers):undefined
    if(!publication&&clarification&&!matter.effects?.some(effect=>effect.kind==='email_draft')){
      for(const handle of [clarification.target,clarification.comparison]){
        if(!matter.source_refs.includes(handle)){
          matter.source_refs.push(handle)
          matter.context_sources??=[]
          matter.context_sources.push(handle)
        }
        if(!matter.items.some(item=>item.source_ref===handle))matter.items.push({source_ref:handle,role:null})
      }
      const effects=matter.effects??=[]
      let id='clarify-slots'
      while(effects.some(effect=>effect.id===id))id+='-draft'
      effects.push({id,kind:'email_draft',target:clarification.target,retained:[],depends_on:[],
        ...todayOrganizerClarification(input.draft_locale,clarification.title,clarification.comparisonTitle)})
    }
    if(!matter.effects?.length)continue
    const cleanup=matter.options.some(option=>option.action_kind==='clean_up_declined_recurring_series')
    const independent=cleanup&&matter.effects.every(effect=>!effect.depends_on.length&&
      (effect.kind==='email_draft'||effect.kind.startsWith('calendar_')))
    const valid=matter.effects.filter(effect=>{
      if(!matter.source_refs.includes(effect.target)||machine.test(effect.reason))return false
      const target=source.get(effect.target)
      if(!target||(target.decision_only&&effect.kind!=='calendar_decline')||!systemCOperationTarget(input.handle_map[effect.target],effect.kind))return false
      if(cleanup&&effect.kind.startsWith('calendar_')){
        const row=input.handle_map[effect.target].original
        if(!['calendar_hide','calendar_silence','calendar_stop_reminders','calendar_remove_copy','calendar_remove'].includes(effect.kind)||
          (target.kind==='Kalenderserie'&&row.own_response_status!=='declined'))return false
      }
      if(effect.kind.startsWith('calendar_'))return effect.retained.every(handle=>handle!==effect.target&&
        matter.source_refs.includes(handle)&&source.get(handle)?.kind==='Kalenderserie')
      if(effect.retained.length)return false
      if(effect.kind==='task_due'&&effect.after!==null&&Date.parse(effect.after)===Date.parse(target.deadline_at??''))return false
      if(effect.kind==='email_draft'&&organizerChoice&&(target.kind==='Kalenderserie'||cleanup||clarification))
        return clarification?.target===effect.target&&matter.source_refs.includes(clarification.comparison)
      if(effect.kind==='email_draft'&&target.kind==='Kalenderserie'&&target.context?.recommended_draft)
        return !!target.compare_series?.length&&target.compare_series.every(handle=>matter.source_refs.includes(handle))
      return true
    })
    if(valid.length!==matter.effects.length){
      if(independent&&valid.length)matter.effects=valid
      else delete matter.effects
      events.push({gate:'G2',reason:matter.effects?'Unsupported independent calendar choice excluded':
        'Effect target or change not supported by this matter, advice only',matter_key:matter.matter_key})
    }
  }
  if(total_refs&&discarded_refs/total_refs>0.1){events.push({gate:'G2',reason:'Discarded reference rate exceeds 10 percent'});return result(null)}
  // v6: a sheet is reachable in a matter OR typed history. No sheet disappears on a missing citation.
  const reached=new Set([...output.matters.flatMap(m=>m.source_refs),...output.history.flatMap(h=>h.source_refs)])
  for(const sheet of input.packet.sources.filter(s=>s.kind==='Vorbereitetes Blatt'))if(!reached.has(sheet.source)){
    // Raw catalogue text is retained by the resolver/composer fallback; never rewrite source titles to fit the model schema.
    events.push({gate:'G3',reason:'Unreached prepared sheet retained as raw prepared source',handle:sheet.source})
  }
  const greetingFailures=systemCEditorialGreetingFailures(output.greeting,input.editorial_locale)
  if(greetingUsesInvitation)greetingFailures.push('invitation')
  if(!output.greeting.source_refs.length)greetingFailures.push('no_source_refs')
  const {intro,...greetingWithoutIntro}=output.greeting
  if(greetingFailures.length===1&&greetingFailures[0]==='intro_sentence_count'
    &&intro!==undefined&&systemCSentences(intro).length>3
    &&systemCEditorialGreetingFailures(greetingWithoutIntro,input.editorial_locale).length===0){
    output.greeting=greetingWithoutIntro
    greetingFailures.length=0
    events.push({gate:'G8',reason:'Greeting introduction exceeds three sentences',
      reasons:['intro_sentence_count'],rejected_intro:intro})
  }
  const greeting_valid=greetingFailures.length===0
  if(!greeting_valid){events.push({gate:'G8',reason:greetingUsesInvitation?'Greeting cites an open calendar invitation':input.editorial_locale==='en'?'Greeting fails English/tone/sentence/citation gate':'Greeting fails corrected German/tone/sentence/citation gate',
    reasons:greetingFailures,rejected_text:output.greeting.text,rejected_intro:output.greeting.intro});output.greeting={text:'',source_refs:[]}}
  if(!publication)attachCleanupChoices(input,output,producers)
  attachSeriesProposals(input,output,standalone)
  return result(output,greeting_valid)
}
