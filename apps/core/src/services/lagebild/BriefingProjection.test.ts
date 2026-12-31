import {afterEach, describe, expect, it, vi} from 'vitest'
import {calendarResponseMarker, deduplicateBriefingMail, projectBriefingSection, waitingExclusions} from './BriefingProjection'
import {collapseTests, isTestMarker} from './semantics'

describe('saved Briefing presentation', () => {
  afterEach(() => vi.unstubAllEnvs())
  it('applies saved test visibility without mixing fixtures into real items or changing stored data', () => {
    const base=collapseTests([{ref:'task:real',title:'Angebot prüfen'},
      {ref:'task:test',title:'Task 1 Test',is_test:true}])
    const stored={...base,briefing_scope:{test_data:'hidden'},saved_hints:base}
    const before=JSON.stringify(stored)
    const hidden=projectBriefingSection('tasks',stored)!
    expect(hidden.items.map(item=>item.ref)).toEqual(['task:real'])
    expect(hidden.test_items).toEqual([])
    expect(hidden.hidden_test_count).toBe(1)
    expect((hidden.saved_hints as any).test_items).toEqual([])
    expect(hidden.limitations.join(' ')).toContain('Prüfansicht')
    expect(JSON.stringify(stored)).toBe(before)
    const expanded=projectBriefingSection('tasks',{...base,briefing_scope:{test_data:'expanded'}})!
    expect(expanded.test_data_mode).toBe('expanded')
    expect(expanded.test_items.map(item=>item.ref)).toEqual(['task:test'])
    expect(expanded.items.map(item=>item.ref)).toEqual(['task:real'])
  })
  it('uses only saved intake exclusion decisions and never infers needs_reply from priority', () => {
    expect(waitingExclusions({gate_decision:'quarantine'})).toEqual(['gate_quarantine'])
    expect(waitingExclusions({gate_decision:'drop'})).toEqual(['gate_drop'])
    expect(waitingExclusions({gate_decision:'keep_high',reasons:[
      {code:'bulk_band',value:{band:'bulk'}},{code:'transactional_context',value:true},
      {code:'auto_generated',value:true},{code:'sender_policy_deny_decisive',value:true},
    ]})).toEqual(['bulk_band','transactional_context','auto_generated','sender_policy_deny_decisive'])
    expect(waitingExclusions({gate_decision:'keep_low',reasons:[
      {code:'provider_operational_context',value:true},{code:'bulk_band',value:{band:'personal'}},
      {code:'auto_generated',value:false},
    ]})).toEqual([])
    expect(waitingExclusions(null)).toEqual([])
    const semantic={semantic_status:'complete',semantic_tags:{has_unsubscribe:true,contains_newsletter_markers:true,is_reply:false},
      components:{route_components:[{code:'newsletter_marker',delta:-0.08}]}}
    expect(waitingExclusions({gate_decision:'keep_low'},false,semantic)).toEqual(['newsletter_marker'])
    expect(waitingExclusions(null,false,{...semantic,semantic_tags:{...semantic.semantic_tags,is_reply:true}})).toEqual([])
    expect(waitingExclusions(null,false,semantic,'<prior@example.org>')).toEqual([])
    expect(waitingExclusions(null,false,{...semantic,semantic_status:'pending'})).toEqual([])
    expect(waitingExclusions(null,false,{...semantic,components:{route_components:[]}})).toEqual([])
  })
  it('recognizes typed provider and iMIP response markers without classifying invitation subjects', () => {
    expect(calendarResponseMarker({odata_type:'#microsoft.graph.eventMessageResponse'})).toBe(true)
    expect(calendarResponseMarker({meeting_message_type:'meetingDeclined'})).toBe(true)
    expect(calendarResponseMarker({raw_headers:[{name:'Content-Type',value:'text/calendar; method="REPLY"; charset=UTF-8'}]})).toBe(true)
    expect(calendarResponseMarker({odata_type:'#microsoft.graph.eventMessageRequest'})).toBe(false)
    expect(calendarResponseMarker({raw_headers:[{name:'Content-Type',value:'text/calendar; method=REQUEST'}]})).toBe(false)
  })
  it('merges exact copy identities transitively, preserves sources, and lets any stored exclusion win', () => {
    const row=(ref:string,keys:string[],extra={})=>({ref,source_refs:[ref],mail_identity_keys:keys,...extra})
    const result=deduplicateBriefingMail([
      row('email_message:a',['message:a']),row('email_message:b',['fingerprint:b']),
      row('email_message:bridge',['message:a','fingerprint:b'],{waiting_exclusion_reasons:['reply_confirmed']}),
      row('email_message:different',[],{subject:'same subject'}),
    ])
    expect(result).toHaveLength(2)
    const merged=result.find(item=>item.ref==='email_message:a')!
    expect(merged.source_refs).toEqual(['email_message:a','email_message:b','email_message:bridge'])
    expect(merged.source_variants).toHaveLength(3)
    expect(merged.waiting_exclusion_reasons).toEqual(['reply_confirmed'])
  })
  it('keeps intake-excluded mail auditable and explicit fixtures only in Testdaten', () => {
    vi.stubEnv('SARA_TEST_LEAD_SENDER_PATTERN', '^erika\\.muster\\+lead[^@]*@example\\.invalid$')
    const stored=collapseTests([
      {ref:'email_message:newsletter',waiting_exclusion_reasons:['bulk_band']},
      {ref:'email_message:normal',subject:'Project question'},
      {ref:'email_message:test',subject:'[8.13 lead81422 2026-10-22]'},
      {ref:'email_message:lead',from:'erika.muster+lead3@example.invalid',waiting_exclusion_reasons:['transactional_context']},
    ])
    const result=projectBriefingSection('important_mail',stored)!
    expect(result.items.map(item=>item.ref)).toEqual(['email_message:normal','email_message:test'])
    expect(result.test_items.map(item=>item.ref)).toEqual(['email_message:lead'])
    expect(result.collapsed_test_count).toBe(1)
    expect((result.excluded_items as any[]).map(item=>item.ref)).toEqual(['email_message:newsletter'])
    expect(result.source_refs).toEqual(stored.source_refs)
    expect(projectBriefingSection('important_mail',result)).toEqual(result)
    expect(isTestMarker('[8.6 lead4 2026-10-22]')).toBe(false)
    expect(isTestMarker('Task 1 Test')).toBe(false)
    expect(isTestMarker('QA-WORK-20261008-TASK')).toBe(false)
  })
  it('localizes displayed scope in both saved hint copies while leaving original evidence intact',()=>{
    const stored={...collapseTests([],['PREPARED_GENERATION_MISSING']),saved_hints:collapseTests([],['PREPARED_GENERATION_MISSING'])}
    const before=JSON.stringify(stored),result=projectBriefingSection('important_mail',stored)!
    expect(result.limitations).toEqual(['Eine vorbereitete Wissenszusammenstellung liegt noch nicht vor.'])
    expect((result.saved_hints as any).limitations).toEqual(result.limitations)
    expect(JSON.stringify(stored)).toBe(before)
  })
  it('shows the latest selected message once per canonical thread, counting mailbox copies once', () => {
    const base={subject:'same subject',thread_ref:'email_thread:t'}
    const stored=collapseTests([
      {...base,ref:'email_message:old',received_at:'2026-10-23T10:00:00Z',mail_identity_keys:['message:old']},
      {...base,ref:'email_message:new',received_at:'2026-10-24T10:00:00Z',mail_identity_keys:['message:new']},
      {...base,ref:'email_message:copy',received_at:'2026-10-24T10:00:00Z',mail_identity_keys:['message:new']},
      {...base,ref:'email_message:other',thread_ref:'email_thread:other'},
    ])
    const result=projectBriefingSection('important_mail',stored)!
    expect(result.items).toHaveLength(2)
    expect(result.items[0]).toMatchObject({ref:'email_message:new',display_group_kind:'mail_thread',
      message_count:2,message_count_scope:'selected_important_messages',source_refs:['email_message:old','email_message:new','email_message:copy']})
    expect((result.items[0].source_variants as any[])).toHaveLength(2)
    expect(projectBriefingSection('important_mail',result)).toEqual(result)
  })
  it('groups task presentation without merging identities or losing conflicting due dates', () => {
    const task={title:'Angebot nachfassen',assignee:{user_id:'owner'},hat_ref:'hat:a',status:'todo'}
    const stored=collapseTests([
      {...task,ref:'task:a',due_date:'2026-10-15T22:00:00Z',overdue:true},
      {...task,ref:'task:b',due_date:'2026-10-16T22:00:00Z',overdue:true},
      {...task,ref:'task:other-person',person_ref:'person:b',due_date:null},
      {...task,ref:'task:test',title:'Task 1 Test'},
    ])
    const result=projectBriefingSection('tasks',stored)!
    expect(result.items).toHaveLength(2)
    expect(result.items[0]).toMatchObject({display_group_kind:'task_records',display_count:2,
      source_refs:['task:a','task:b'],due_dates:['2026-10-15T22:00:00Z','2026-10-16T22:00:00Z']})
    expect((result.items[0].source_variants as any[]).map(item=>item.ref)).toEqual(['task:a','task:b'])
    expect(result.test_items.map(item=>item.ref)).toEqual(['task:test'])
    expect(stored.items).toHaveLength(4)
  })
  it('keeps marker judgments out of appointments and groups uncertain identical intervals only for display', () => {
    const appointment={title:'Jour Fix',hint_meaning:'appointment',identity_uncertain:true,start_at:'2026-10-26T08:15:00Z',end_at:'2026-10-26T09:00:00Z'}
    const stored=collapseTests([
      {...appointment,ref:'calendar_event:a',ical_uid:'a',calendar_name:'A'},
      {...appointment,ref:'calendar_event:b',ical_uid:'b',calendar_name:'B'},
      {...appointment,ref:'calendar_event:later',start_at:'2026-10-26T10:15:00Z'},
      {ref:'calendar_event:week',hint_meaning:'information',title:'Week 44 of 2026'},
      {ref:'calendar_event:holiday-a',hint_meaning:'holiday',title:'Nationalfeiertag',is_all_day:true,start_date:'2026-10-26',end_date:'2026-10-26',calendar_name:'Feiertage'},
      {ref:'calendar_event:holiday-b',hint_meaning:'information',title:'Nationalfeiertag',is_all_day:true,start_date:'2026-10-26',end_date:'2026-10-26',calendar_name:'Owner'},
      {ref:'calendar_event:test',hint_meaning:'information',title:'[SARA-Test] week'},
      {ref:'calendar_event:unknown',hint_meaning:'unknown'},
    ])
    const result=projectBriefingSection('calendar',stored)!
    expect(result.items).toHaveLength(3)
    expect(result.items[0]).toMatchObject({identity_uncertain:true,display_count:2,calendar_names:['A','B'],source_refs:['calendar_event:a','calendar_event:b']})
    expect((result.marker_items as any[]).map(item=>item.ref)).toEqual(['calendar_event:week','calendar_event:holiday-a'])
    expect((result.marker_items as any[])[1]).toMatchObject({display_count:2,source_refs:['calendar_event:holiday-a','calendar_event:holiday-b'],calendar_names:['Feiertage','Owner']})
    expect(result.test_items.map(item=>item.ref)).toEqual(['calendar_event:test'])
    expect(result.source_refs).toEqual(stored.source_refs)
    expect(stored.items).toHaveLength(8)
  })
})
