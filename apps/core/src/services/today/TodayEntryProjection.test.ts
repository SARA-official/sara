import { describe, expect, it } from 'vitest'
import {projectTodayDisplayDates} from './TodayDisplayText'
import type { UserNotificationDTO } from '../NotificationService'
import type { OpenTaskHumanQuestion } from '../TaskWaitRecipient'
import {todayBriefItemSchema,todayDecisionOptionSchema,todayDecisionOptionsSchema} from '@sara/contracts'
import type {TodayEntryInput} from './TodayEntryProjection'
import { projectTodayEntry,groupTodayMailEntries,projectTodaySaraInfo,projectTodayWaitingMail,todaySaraInfoSection } from './TodayEntryProjection'

function notification(overrides: Partial<UserNotificationDTO> = {}): UserNotificationDTO {
  return { id: 'notice', tenant_id: 'tenant', user_id: 'user', user_profile_id: null, type: 'task.needs_you', severity: 'warning',
    title: 'Eine Aufgabe wartet auf dich', body: 'Literal stored notification body', href: '/tasks?task=task', entity_type: 'task', entity_id: 'task',
    metadata: {}, dedupe_key: 'issued-key', read_at: null, dismissed_at: null, resolved_at: null, toast_shown_at: null,
    created_at: '2026-11-09T11:00:00.123456Z', updated_at: '2026-11-09T11:00:00.123456Z', ...overrides }
}
function question(overrides: Partial<OpenTaskHumanQuestion> = {}): OpenTaskHumanQuestion {
  return { ask_id: 'ask', task_id: 'task', task_title: 'Actual task title', question: 'Actual question', comment_id: 'comment',
    agent_name: 'Florence Weber', recipient_profile_id: 'profile', recipient_user_id: 'user', recipient_name: 'Fabian', run_id: 'run', origin: null,
    created_at: new Date('2026-11-09T10:00:00.123Z'), next_recheck_at: null, is_test: false, ...overrides }
}
const mail = { ref: 'email_message:mail', subject: 'Original subject', preview: 'Original preview', classification_state: 'classified',
  qualification: { extraction_status: 'complete', trust_status: 'trusted', error_json: null } }
const overlap = { ref: 'lagebild_hint:overlap:a:b', type: 'overlap', sentence: 'Original A and B overlap sentence.',
  source_refs: ['calendar_event:a', 'calendar_event:b'] }

describe('10.78 S-10 literal source entry shells', () => {
  it('maps an actual canonical Ask with all literal paragraphs, real sender initials and no invented explanation/proposal', () => {
    const prose = 'First question line\nkeeps its newline.\n\nSecond paragraph  keeps spaces.\n\nFinal paragraph?'
    const result = projectTodayEntry({ kind: 'task_question', notification: notification(), question: question({ question: prose }) })
    expect(result).toMatchObject({ id: 'notification:notice', ref: 'notification:notice', title: 'Actual task title', section: 'call',
      mark: { kind: 'initials', text: 'FW', name: 'Florence Weber' }, kicker: 'Florence Weber', href: '/tasks?task=task',
      basis: { kind: 'confirmed', source: 'Actual task title' }, time_at: '2026-11-09T10:00:00.123Z', actions: [], sources: [] })
    expect(result.paragraphs).toEqual(['First question line\nkeeps its newline.', 'Second paragraph  keeps spaces.', 'Final paragraph?'])
    expect(result.paragraphs.join('\n\n')).toBe(prose)
    expect(result).not.toHaveProperty('gap')
    expect(result.source_refs).toEqual(['notification:notice', 'task:task'])
    expect(result).not.toHaveProperty('proposal')
    expect(result).not.toHaveProperty('chip')
    expect(result).not.toHaveProperty('time')
  })
  it('keeps a canonical question without an agent name readable without a placeholder kicker', () => {
    const result = projectTodayEntry({ kind: 'task_question', notification: notification(), question: question({ agent_name: null }) })
    expect(result.mark).toEqual({ kind: 'icon', source: 'task', name: 'Actual task title' })
    expect(result).not.toHaveProperty('kicker')
    expect(result.paragraphs).toEqual(['Actual question'])
    expect(result).not.toHaveProperty('gap')
    expect(result.basis.kind).toBe('confirmed')
  })
  it('keeps a legacy receipt literal and unchecked rather than inventing an Ask or presenting prose as a confirmed open question', () => {
    const receipt = notification({ body: 'Stored legacy paragraph one.\n\nStored legacy paragraph two.', metadata: { proposal: 'Do not infer this field', confirmed: true } })
    const result = projectTodayEntry({ kind: 'task_question', notification: receipt })
    expect(result.paragraphs).toEqual(['Stored legacy paragraph one.', 'Stored legacy paragraph two.'])
    expect(result.title).toBe(receipt.title)
    expect(result.basis.kind).toBe('unchecked')
    expect(result.time_at).toBe(receipt.created_at)
    expect(result).not.toHaveProperty('gap')
    expect(result).not.toHaveProperty('proposal')
  })
  it('keeps SARA info content and actual source caption, without treating delivery or a metadata flag as content confirmation', () => {
    const receipt = notification({ type: 'sara.info', title: 'Original info title', body: 'Original info first.\n\nOriginal info second.', entity_type: 'email_message',
      entity_id: 'mail', href: '/emails?message=mail', metadata: { source_ref: 'email_message:mail', source_label: 'Actual source caption',
        from_display_name: 'Ada Lovelace', company_name: 'Actual company', needs_decision: true, decision_question: 'Actual decision question?', confirmed: true } })
    const result = projectTodayEntry({ kind: 'sara_info', notification: receipt })
    expect(result).toMatchObject({ title: receipt.title, kicker: 'Ada Lovelace · Actual company', mark: { kind: 'initials', text: 'AL', name: 'Ada Lovelace' },
      href: receipt.href, source_refs: ['notification:notice', 'email_message:mail'], basis: { kind: 'unchecked', source: 'Actual source caption' },
      gap: ['Actual decision question?'] })
    expect(result.paragraphs).toEqual(['Original info first.', 'Original info second.'])
  })
  it('does not invent info source/time/proposal or a decision question when source facts are absent or invalid', () => {
    const result = projectTodayEntry({ kind: 'sara_info', notification: notification({ type: 'sara.info', body: null, href: null,
      created_at: 'invalid timestamp', metadata: { needs_decision: false, decision_question: 'Not authorized as a decision', proposal: 'Not an issued proposal' } }) })
    expect(result.paragraphs).toEqual([])
    expect(result.basis).toEqual({ kind: 'unchecked' })
    for (const key of ['time_at', 'gap', 'proposal', 'kicker', 'href']) expect(result).not.toHaveProperty(key)
  })
  it('maps classified model mail as an assumption, preserving full preview, actual names, raw microseconds and a real stored proposal', () => {
    const preview = 'Original first paragraph.\n\nOriginal second paragraph.\n\nOriginal final paragraph.'
    const result = projectTodayEntry({ kind: 'mail', source: { ...mail, preview, from_display_name: 'Ada Lovelace', company_name: 'Actual company',
      person_name: 'Ada Lovelace', href: '/emails?message=mail', received_at: '2026-11-09T09:00:00.654321Z',
      source_refs: ['email_message:mail', 'person:actual'], proposal: 'Original saved draft recommendation.' } })
    expect(result.basis).toEqual({ kind: 'assumption', source: 'Original subject' })
    expect(result.paragraphs.join('\n\n')).toBe(preview)
    expect(result).toMatchObject({ mark: { kind: 'initials', text: 'AL', name: 'Ada Lovelace' }, kicker: 'Ada Lovelace · Actual company',
      time_at: '2026-11-09T09:00:00.654321Z', proposal: 'Original saved draft recommendation.', href: '/emails?message=mail',
      source_refs: ['email_message:mail', 'person:actual'] })
    expect(result).not.toHaveProperty('gap')
  })
  it.each(['partial', 'headers_only', 'unavailable', 'error'])('does not call mail confirmed/classified when the actual qualification extraction is %s', extraction_status => {
    const result = projectTodayEntry({ kind: 'mail', source: { ...mail, qualification: { extraction_status, trust_status: 'trusted', error_json: null } } })
    expect(result.basis.kind).toBe('unchecked')
    expect(result.paragraphs).toEqual(['Original preview'])
  })
  it('keeps missing qualification unchecked even when a classification label exists',()=>{
    expect(projectTodayEntry({kind:'mail',source:{...mail,qualification:null}}).basis.kind).toBe('unchecked')
  })
  it('keeps unclassified, failed-qualification and invented human flags from upgrading mail basis', () => {
    expect(projectTodayEntry({ kind: 'mail', source: { ...mail, classification_state: 'unclassified' } }).basis.kind).toBe('unchecked')
    expect(projectTodayEntry({ kind: 'mail', source: { ...mail, qualification: { extraction_status: 'complete', error_json: { message: 'stored failure' } } } }).basis.kind).toBe('unchecked')
    expect(projectTodayEntry({ kind: 'mail', source: { ...mail, human_confirmed: true, confirmed_by_user_id: 'user' } }).basis.kind).toBe('assumption')
  })
  it('does not make person initials from a bare mailbox or synthesize missing mail text', () => {
    const result = projectTodayEntry({ kind: 'mail', source: { ...mail, preview: null, from_display_name: 'sender@example.test', classification_state: 'unclassified' } })
    expect(result.mark).toEqual({ kind: 'icon', source: 'email', name: 'Original subject' })
    expect(result.kicker).toBe('sender@example.test')
    expect(result.paragraphs).toEqual([])
    expect(result.basis.kind).toBe('unchecked')
    for (const key of ['gap', 'proposal', 'time_at', 'href']) expect(result).not.toHaveProperty(key)
  })
  it('maps a stored authoritative overlap fact without creating an action, time or recommendation', () => {
    const result = projectTodayEntry({ kind: 'overlap', source: { ...overlap, calendar_name: 'Actual calendar', href: '/calendar?event=a' } })
    expect(result).toMatchObject({ ref: overlap.ref, title: overlap.sentence, section: 'call', paragraphs: [overlap.sentence],
      mark: { kind: 'icon', source: 'event', name: overlap.sentence }, kicker: 'Actual calendar', basis: { kind: 'confirmed', source: overlap.sentence },
      href: '/calendar?event=a', source_refs: [overlap.ref, ...overlap.source_refs], actions: [] })
    for (const key of ['gap', 'proposal', 'time_at', 'chip']) expect(result).not.toHaveProperty(key)
  })
  it('does not mint overlap confirmation from a different hint type or repeated single source', () => {
    expect(projectTodayEntry({ kind: 'overlap', source: { ...overlap, type: 'mail' } }).basis.kind).toBe('unchecked')
    expect(projectTodayEntry({ kind: 'overlap', source: { ...overlap, source_refs: ['calendar_event:a', 'calendar_event:a'] } }).basis.kind).toBe('unchecked')
  })
  it('copies an actually stored overlap time/proposal literally and omits malformed optional scalar fields', () => {
    const result = projectTodayEntry({ kind: 'overlap', source: { ...overlap, start_at: '2026-11-10T09:00:00.456789Z',
      proposal: 'Original stored proposal.', company_name: 42, person_name: null } })
    expect(result.time_at).toBe('2026-11-10T09:00:00.456789Z')
    expect(result.proposal).toBe('Original stored proposal.')
    expect(result).not.toHaveProperty('kicker')
  })
  it('fails an incomplete identity instead of making up a source ref or a placeholder title', () => {
    expect(() => projectTodayEntry({ kind: 'mail', source: { subject: 'Actual title', id: 'cannot-infer-kind' } })).toThrow('TODAY_ENTRY_SOURCE_REF_REQUIRED')
    expect(() => projectTodayEntry({ kind: 'overlap', source: { ref: 'actual-ref' } })).toThrow('TODAY_ENTRY_TITLE_REQUIRED')
  })
})

 it('keeps ten varied source shells compatible with the actual shared API schema, including a question without explanation',()=>{
  const inputs:TodayEntryInput[]=[
   {kind:'task_question',notification:notification(),question:question()},
   {kind:'task_question',notification:notification(),question:question({agent_name:null})},
   {kind:'task_question',notification:notification()},
   {kind:'sara_info',notification:notification({type:'sara.info',metadata:{source_label:'Actual source'}})},
   {kind:'sara_info',notification:notification({type:'sara.info',body:null,metadata:{}})},
   {kind:'mail',source:mail},
   {kind:'mail',source:{...mail,qualification:null}},
   {kind:'mail',source:{...mail,classification_state:'unclassified'}},
   {kind:'overlap',source:overlap},
   {kind:'overlap',source:{...overlap,source_refs:['calendar_event:a']}},
  ]
  for(const input of inputs){
   const item=projectTodayEntry(input);expect(todayBriefItemSchema.parse(item)).toEqual(item)
   expect(item.mark).toBeDefined();expect(item.basis.kind).toMatch(/^(confirmed|assumption|unchecked)$/)
  }
 })

describe('N4 one source mail per display card',()=>{
  const source='email_message:11111111-1111-4111-8111-111111111111'
  const info=(id:string,ref=source)=>projectTodayEntry({kind:'sara_info',notification:notification({id,title:'Saved '+id,metadata:{source_ref:ref},body:'Paragraph '+id})})
  it('groups only explicit common mail refs and preserves every component verbatim',()=>{
    const first=info('first'),second=info('second'),unlinked=info('unlinked','')
    const result=groupTodayMailEntries([first,second,unlinked])
    expect(result).toHaveLength(2);expect(result[0]).toMatchObject({id:source,display_count:2,source_mail_refs:[source],basis:{kind:'unchecked'}})
    expect(result[0].source_entries).toEqual([first,second]);expect(result[0].source_refs).toEqual(expect.arrayContaining(['notification:first','notification:second',source]))
    expect(result[0].paragraphs).toEqual(['Paragraph first','Paragraph second']);expect(result[1]).toEqual(unlinked)
    expect(todayBriefItemSchema.parse(result[0])).toEqual(result[0])
  })
  it('does not infer mail relationships from equal titles or accept malformed references',()=>{
    const a={...info('a',''),title:'Same'},b={...info('b',''),title:'Same'}
    expect(groupTodayMailEntries([a,b])).toEqual([a,b])
  })
})

describe('S11 Info placement and positive waiting-mail evidence',()=>{
  it('uses E1c urgency placement and excludes only scheduler provenance',()=>{
    expect(todaySaraInfoSection(notification({metadata:{needs_decision:false}}))).toBe('know')
    expect(todaySaraInfoSection(notification({metadata:{needs_decision:true}}))).toBe('know')
    expect(todaySaraInfoSection(notification({metadata:{urgency:'time_critical',needs_decision:false}}))).toBe('call')
    expect(projectTodaySaraInfo(notification({metadata:{provenance:{actor:'proactive_scheduler'}}}))).toBeNull()
    for(const actor of ['sara_background','mail_processing','integration_sync'])expect(projectTodaySaraInfo(notification({metadata:{provenance:{actor}}}))?.section).toBe('know')
  })
  it('keeps quiet-topic facts and source deadline prose, with urgent infos higher and no word inference',()=>{
    const body='Frist am 12.11.2026 um 18:00. Der gespeicherte Quelltext bleibt vollständig.'
    const source=notification({title:'Hinweis zum ruhiggestellten Thema',body,metadata:{urgency:'normal',needs_decision:true,source_label:'Ruhiggestelltes Thema',provenance:{actor:'sara_background'}}})
    const ordinary=projectTodaySaraInfo(source)!
    expect(ordinary).toMatchObject({section:'know',paragraphs:[body],chip:{tone:'info'},basis:{kind:'unchecked'}})
    const urgent=projectTodaySaraInfo({...source,metadata:{...source.metadata,urgency:'time_critical',needs_decision:false}})!
    expect(urgent).toMatchObject({section:'call',paragraphs:[body],chip:{tone:'you'}})
    expect(projectTodayEntry({kind:'sara_info',notification:source}).section).toBe('know')
    expect(projectTodaySaraInfo({...source,body:'urgent dringend, aber ohne gespeichertes Dringlichkeitsmerkmal',metadata:{}})!.section).toBe('know')
  })
  it('does not confuse missing reply evidence with a stored required judgment',()=>{
    expect(projectTodayWaitingMail({...mail,reply_state:'no_reply_detected'})).toBeNull()
    const source={...mail,received_at:'2026-11-05T10:00:00Z',reply_judgment:{state:'required',ref:'email_reply_judgment:stored'}}
    expect(projectTodayWaitingMail(source)).toMatchObject({waiting_since:source.received_at,paragraphs:[mail.preview]})
    expect(projectTodayWaitingMail({...source,reply_state:'replied_after_confirmed'})).toBeNull()
    expect(projectTodayWaitingMail({...source,waiting_exclusion_reasons:['reply_confirmed']})).toBeNull()
    expect(projectTodayWaitingMail({...source,reply_judgment:{state:'unassessed',ref:'email_reply_judgment:stored'}})).toBeNull()
    expect(projectTodayWaitingMail(source)?.source_refs).toContain(source.reply_judgment.ref)
    const ref='email_message:30000000-0000-4000-8000-000000000001'
    const waiting=projectTodayWaitingMail({...source,ref,source_refs:[ref]})!
    const info=projectTodayEntry({kind:'sara_info',notification:notification({metadata:{source_ref:ref}})})
    expect(groupTodayMailEntries([info,waiting])[0]?.waiting_since).toBe(source.received_at)
  })
})

// Real owner notification metadata read on 2026-11-10 (9023fcc1); no private body/identity copied.
describe('K1b saved decision question carrier', () => {
  const metadata = { urgency: 'time_critical', needs_decision: true,
    decision_question: 'Darf die Zahlung morgen früh ausgeführt werden?' }
  it('carries the real stored question through the item contract and saved JSON unchanged', () => {
    const item = projectTodaySaraInfo(notification({type:'sara.info', metadata}))!
    expect(todayBriefItemSchema.parse(JSON.parse(JSON.stringify(item))).decision_question).toBe(metadata.decision_question)
  })
  it('preserves original language, whitespace, embedded options and dates without rewriting', () => {
    const question = '  Approve 2026-11-10?\nA: Yes\nB: No  '
    const item=projectTodaySaraInfo(notification({type:'sara.info',metadata:{...metadata,decision_question:question}}))!
    expect(projectTodayDisplayDates(item,'de','Europe/Vienna').decision_question).toBe(question)
  })
  it('uses null for absent or non-decision metadata and does not invent options', () => {
    for(const meta of [{}, {...metadata,decision_question:null}, {...metadata,needs_decision:false}, {...metadata,decision_question:'   '}])
      expect(projectTodaySaraInfo(notification({type:'sara.info',metadata:meta}))!.decision_question).toBeNull()
    expect(projectTodayEntry({kind:'task_question',notification:notification()}).decision_question).toBeNull()
  })
})

describe('10.78 explicit sara.info decision option data',()=>{
  const options=[{label:'  Variante vollständig lesen  ',action_kind:'  show_saved_document  '},{label:'Später entscheiden',action_kind:'producer_declared_future_kind'}]
  const expected=[{label:'Variante vollständig lesen',action_kind:'show_saved_document'},{label:'Später entscheiden',action_kind:'producer_declared_future_kind'}]
  const project=(metadata:Record<string,unknown>)=>projectTodayEntry({kind:'sara_info',notification:notification({type:'sara.info',metadata})})
  it('copies the complete explicit option array only for a declared decision without minting dispatch actions',()=>{
    const result=project({needs_decision:true,decision_question:'Original stored question?',options})
    expect(result.decision_options).toEqual(expected)
    expect(result.gap).toEqual(['Original stored question?']);expect(result.actions).toEqual([])
    expect(result.section).toBe('know')
    expect(project({needs_decision:true,urgency:'time_critical',options}).section).toBe('call')
    expect(todayBriefItemSchema.parse(result)).toEqual(result)
  })
  it('never synthesizes choices when decision declaration or the full typed option array is unavailable',()=>{
    for(const metadata of [{options},{needs_decision:false,options},{needs_decision:'true',options},{needs_decision:true},
      {needs_decision:true,options:null},{needs_decision:true,options:[]},{needs_decision:true,options:'yes or no'},
      {needs_decision:true,options:[options[0],{label:'Missing kind'}]},
      {needs_decision:true,options:[{label:' ',action_kind:'stored'}]},
      {needs_decision:true,options:[{label:'Stored',action_kind:' '}]},
      {needs_decision:true,options:[{label:'Stored',action_kind:'stored',route:'/not-an-authority'}]}]){
      const result=project({...metadata,decision_question:'Existing question fallback?'})
      expect(result.decision_options).toBeNull();expect(result.actions).toEqual([])
      if(metadata.needs_decision===true)expect(result.gap).toEqual(['Existing question fallback?'])
      expect(todayBriefItemSchema.parse(result)).toEqual(result)
    }
  })
  it('shares strict nullable data schemas and preserves distinct component choices through mail grouping',()=>{
    expect(todayDecisionOptionSchema.parse(options[0])).toEqual(expected[0])
    expect(todayDecisionOptionSchema.safeParse({...options[0],dispatch:true}).success).toBe(false)
    expect(todayDecisionOptionsSchema.parse(null)).toBeNull()
    expect(todayDecisionOptionsSchema.parse([])).toEqual([])
    const source_ref='email_message:10000000-0000-4000-8000-000000000001'
    const first=projectTodayEntry({kind:'sara_info',notification:notification({id:'first',metadata:{needs_decision:true,source_ref,options}})})
    const second=projectTodayEntry({kind:'sara_info',notification:notification({id:'second',metadata:{needs_decision:true,source_ref,options:[{label:'Andere gespeicherte Wahl',action_kind:'another_producer_kind'}]}})})
    const grouped=groupTodayMailEntries([first,second])[0]!
    expect(grouped.source_entries?.map(entry=>entry.decision_options)).toEqual([first.decision_options,second.decision_options])
    expect(todayBriefItemSchema.parse(grouped)).toEqual(grouped)
    const task=projectTodayEntry({kind:'task_question',notification:notification({metadata:{needs_decision:true,options}})})
    expect(task).not.toHaveProperty('decision_options')
  })
})
