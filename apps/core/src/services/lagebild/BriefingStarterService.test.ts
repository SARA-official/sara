import {describe,expect,it,vi} from 'vitest'
vi.mock('../../ai-runtime/gateway/AIModelGateway',()=>({AIModelGateway:class{}}))
const profile={profile:{provider:'tokenplan',model:'tokenplan/qwen3.8-flash'},profile_id:'profile',capability:{protocol:'openai_chat_completions'}}
vi.mock('../../ai-runtime/profiles',()=>({withoutConfiguredModel:vi.fn(),runtimeProfileResolver:{resolve:vi.fn(async()=>({profile:{provider:'tokenplan',model:'tokenplan/qwen3.8-flash'},profile_id:'profile',capability:{protocol:'openai_chat_completions'}}))}}))
vi.mock('./HintJudgmentService',()=>({HintJudgmentService:class{}}))
vi.mock('../DatabaseTenantContext',()=>({getDatabaseTenantContext:()=>({tenantId:'tenant',userId:'owner'})}))
import {readFileSync} from 'node:fs'
import {join} from 'node:path'
import {BriefingStarterService,briefingStarterInstruction,daytimeStarters,daytimeTextKey,renderStarterChoices,starterCandidates,type StarterCandidate} from './BriefingStarterService'
import {collapseTests} from './semantics'
const now=new Date('2026-10-25T07:30:00Z'),zone='Europe/Vienna',scope={tenantId:'tenant',userId:'owner'}
const candidate:StarterCandidate={id:'real',reason_kind:'overdue_task',source_ref:'task:real',source_refs:['task:real'],fact:'die überfällige Aufgabe „Angebot nachfassen“'}
describe('saved Briefing chat starters',()=>{
  it('inserts a prepared dative phrase after mit without rewriting the protected title',()=>{
    const title='Angebot an Jörg nachfassen'
    const occasion=starterCandidates({tasks:collapseTests([{ref:'task:real',title,overdue:true,status:'todo',due_date:'2026-10-16'}])},now,zone)[0]!
    expect(occasion.fact_forms).toEqual({accusative:`die überfällige Aufgabe „${title}“`,dative:`der überfälligen Aufgabe „${title}“`})
    const result=renderStarterChoices([occasion],{choices:[{candidate_id:occasion.id,template:'Wie geht es mit {{fact}} weiter?',fact_form:'dative'}]})
    expect(result.starters[0]).toMatchObject({text:`Wie geht es mit der überfälligen Aufgabe „${title}“ weiter?`,source_ref:'task:real'})
    expect(()=>renderStarterChoices([occasion],{choices:[{candidate_id:occasion.id,template:'Wie geht es mit {{fact}} weiter?'}]})).toThrow('SOURCE_INVALID')
    expect(()=>renderStarterChoices([occasion],{choices:[{candidate_id:occasion.id,template:'Wie geht es mit {{fact}} weiter?',fact_form:'__proto__'}]})).toThrow('SOURCE_INVALID')
  })
  it('keeps the case-slot contract with a configured wording prompt',()=>{
    expect(briefingStarterInstruction('Custom starters')).toContain('Custom starters')
    expect(briefingStarterInstruction('Custom starters')).toContain('fact_form')
    expect(briefingStarterInstruction('Custom starters')).toContain('Originalfrage unverändert')
  })
  it('hashes prompt overrides and records selected and omitted occasions without inventing model reasons',async()=>{
    const other={...candidate,id:'other',source_ref:'task:other',source_refs:['task:other']}
    const generate=vi.fn(async(_input:any)=>({final_text:JSON.stringify({choices:[{candidate_id:'real',template:'Wie gehe ich {{fact}} an?'}]})})),
      judge=vi.fn(async()=>({kind:'wording',faithful:true})),service=new BriefingStarterService({} as any,{generate} as any,{judge} as any)
    const options={prompts:{starters:'Custom starters',faithful:'Custom fidelity'}}
    const first=await service.compose(scope,[candidate,other],now,zone,undefined,options)
    expect(generate.mock.calls[0][0].messages[0].content[0]).toMatchObject({text:expect.stringContaining('Custom starters')})
    expect(judge).toHaveBeenCalledWith(scope,expect.objectContaining({kind:'wording'}),options)
    expect(first.starter_decision_trace).toEqual(expect.arrayContaining([
      expect.objectContaining({candidate_id:'real',outcome:'kept'}),
      expect.objectContaining({candidate_id:'other',outcome:'dropped',reason:expect.stringContaining('kein Modellgrund aufgezeichnet')}),
    ]))
    expect(await service.compose(scope,[candidate,other],now,zone,first as any,options)).toEqual(first)
    const changed=await service.compose(scope,[candidate,other],now,zone,first as any,{prompts:{starters:null}})
    expect(changed.starter_input_hash).not.toBe(first.starter_input_hash)
    expect(generate).toHaveBeenCalledTimes(2)
  })
  it('rejects a mismatched actor scope before selecting questions, resolving profiles or generating',async()=>{
    const generate=vi.fn(),service=new BriefingStarterService({} as any,{generate} as any,{} as any)
    await expect(service.compose({tenantId:'foreign',userId:'owner'},[candidate],now,zone)).rejects.toThrow('USER_CONTEXT_REQUIRED')
    await expect(service.frequentQuestions({tenantId:'tenant',userId:'other'},now)).rejects.toThrow('USER_CONTEXT_REQUIRED')
    expect(generate).not.toHaveBeenCalled()
  })
  it('stores exactly two local daytime questions without fabricated entities or a model call when no occasion exists',async()=>{
    const generate=vi.fn(),service=new BriefingStarterService({} as any,{generate} as any,{} as any)
    const result=await service.compose(scope,[],now,zone)
    expect(result.starters.map(starter=>starter.text)).toEqual(['Was steht heute an?','Was ist heute besonders wichtig?'])
    expect(result.starters.every(starter=>starter.reason_kind==='daytime'&&starter.source_ref===null)).toBe(true)
    expect(generate).not.toHaveBeenCalled()
    expect(daytimeStarters(new Date('2026-10-25T17:15:00Z'),zone)[0].text).toBe('Was ist heute offen geblieben?')
    expect(daytimeStarters(new Date('2026-10-24T16:15:00Z'),zone)[0].text).toBe('Was ist heute offen geblieben?')
  })
  it('gives each fixed question a key, and the German catalogue says exactly the same words',()=>{
    const german=JSON.parse(readFileSync(join(__dirname,'../../../../web/messages/de/chat.json'),'utf8')).entry.questions
    const all=['07','14','19'].flatMap(hour=>daytimeStarters(new Date(`2026-10-26T${hour}:00:00Z`),zone))
    expect(all.map(starter=>german[daytimeTextKey(starter)!])).toEqual(all.map(starter=>starter.text))
    expect(new Set(all.map(daytimeTextKey)).size).toBe(6)
    expect(daytimeTextKey({text:'Was steht heute an?',reason_kind:'frequent_question'})).toBeUndefined()
  })
  it('takes actual current occasions, separates markers/tests, uses Vienna event times and never equates high with reply-needed',()=>{
    const candidates=starterCandidates({calendar:collapseTests([
      {ref:'calendar_event:past',title:'Past',hint_meaning:'appointment',start_at:'2026-10-24T09:00:00Z'},
      {ref:'calendar_event:week',title:'Week 44',hint_meaning:'information',start_at:'2026-10-26T09:00:00Z'},
      {ref:'calendar_event:real',title:'Besprechung',hint_meaning:'appointment',start_at:'2026-10-28T09:00:00Z'},
    ]),tasks:collapseTests([{ref:'task:test',title:'Task 1 Test',overdue:true},{ref:'task:real',title:'Angebot nachfassen',overdue:true}]),
      mail:collapseTests([{ref:'email_message:high',classification:{band:'high'},subject:'Important'},
        {ref:'email_message:reply',needs_reply:true,subject:'Actual reply'}])},now,zone)
    expect(candidates.map(row=>row.source_ref)).toEqual(['calendar_event:real','task:real','email_message:reply'])
    expect(candidates[0].fact).toContain('10:00')
    expect(candidates[0].fact).not.toContain('11:00')
    const allDay=starterCandidates({calendar:collapseTests([{ref:'calendar_event:all-day',title:'Workshop',
      hint_meaning:'appointment',is_all_day:true,start_date:'2026-10-26'}])},now,zone)
    expect(allDay[0].fact).toContain('Mo 26.10.')
    expect(allDay[0].fact).toContain('ganztägig')
  })
  it('keeps low-calendar appointments in the list without offering them as prepare-event starters',()=>{
    const calendar=collapseTests([
      {ref:'calendar_event:low',title:'Kurs',hint_meaning:'appointment',start_at:'2026-10-26T08:00:00Z',calendar_weight:1},
      {ref:'calendar_event:normal',title:'Besprechung',hint_meaning:'appointment',start_at:'2026-10-26T09:00:00Z',calendar_weight:2},
    ])
    const result=starterCandidates({calendar},now,zone).filter(item=>item.reason_kind==='prepare_event')
    expect(result.map(item=>item.source_ref)).toEqual(['calendar_event:normal'])
    expect(calendar.items.map(item=>item.ref)).toEqual(['calendar_event:low','calendar_event:normal'])
  })
  it.each([true,false])('uses high weight only as a same-time starter tiebreaker (sameTime=%s)',sameTime=>{
    const calendar=collapseTests([
      {ref:'calendar_event:normal',title:'Besprechung',hint_meaning:'appointment',start_at:'2026-10-26T09:00:00Z',calendar_weight:2},
      {ref:'calendar_event:high',title:'Wichtiger Termin',hint_meaning:'appointment',start_at:sameTime?'2026-10-26T09:00:00Z':'2026-10-26T10:00:00Z',calendar_weight:3},
    ])
    const result=starterCandidates({calendar},now,zone).filter(item=>item.reason_kind==='prepare_event')
    expect(result.map(item=>item.source_ref)).toEqual([sameTime?'calendar_event:high':'calendar_event:normal'])
    expect(calendar.items.map(item=>item.ref)).toEqual(['calendar_event:normal','calendar_event:high'])
  })
  it('renders source-bound facts verbatim and rejects invented references, dates, duplicates or changed owner questions',()=>{
    const result=renderStarterChoices([candidate],{choices:[{candidate_id:'real',template:'Wie gehe ich {{fact}} an?'}]})
    expect(result.starters[0]).toMatchObject({text:'Wie gehe ich die überfällige Aufgabe „Angebot nachfassen“ an?',source_ref:'task:real'})
    const literal=renderStarterChoices([{...candidate,fact:'R&D $& $1'}],{choices:[{candidate_id:'real',template:'Was ist mit {{fact}}?'}]})
    expect(literal.starters[0].text).toBe('Was ist mit R&D $& $1?')
    const frequent={...candidate,id:'frequent',reason_kind:'frequent_question',fact:'Was sind meine offenen Aufgaben?'}
    expect(()=>renderStarterChoices([candidate,frequent],{choices:[{candidate_id:'real',template:'Wie gehe ich {{fact}} an?'}]})).toThrow('OCCASION_MISSING')
    for(const choices of [[],[{candidate_id:'invented',template:'{{fact}}'}],
      [{candidate_id:'real',template:'{{fact}}'},{candidate_id:'real',template:'{{fact}}'}],
      [{candidate_id:'real',template:'Erledige {{fact}} bis 15 Uhr'}],[{candidate_id:'real',template:'{{fact}} {{new_fact}}'}]])
      expect(()=>renderStarterChoices([candidate],{choices})).toThrow()
    expect(()=>renderStarterChoices([{...candidate,reason_kind:'frequent_question'}],{choices:[{candidate_id:'real',template:'Neu {{fact}}'}]})).toThrow('QUESTION_CHANGED')
  })
  it('makes one background generation for a changed input and reuses its saved output and source refs unchanged',async()=>{
    const generate=vi.fn(async(_input:any)=>({final_text:JSON.stringify({choices:[{candidate_id:'real',template:'Wie gehe ich {{fact}} an?'}]})})),
      judge=vi.fn(async()=>({kind:'wording',faithful:true})),service=new BriefingStarterService({} as any,{generate} as any,{judge} as any)
    const first=await service.compose(scope,[candidate],now,zone)
    expect(first.starters).toHaveLength(3)
    expect(first.starter_source_refs).toEqual(['task:real'])
    const second=await service.compose(scope,[candidate],now,zone,first as any)
    expect(second).toEqual(first)
    expect(generate).toHaveBeenCalledTimes(1)
    expect(generate.mock.calls[0][0]).toMatchObject({workload:'lagebild.hint_semantics',resolved_profile:profile,runtime_context:{lane:'briefing.starters'}})
    expect(judge).toHaveBeenCalledTimes(1)
  })
  it('returns only saved daytime questions after an unsupported model claim, never a fabricated source',async()=>{
    const generate=vi.fn(async(_input:any)=>({final_text:JSON.stringify({choices:[{candidate_id:'real',template:'Was sagt Peter zu {{fact}}?'}]})})),
      judge=vi.fn(async()=>({kind:'wording',faithful:false})),service=new BriefingStarterService({} as any,{generate} as any,{judge} as any)
    const result=await service.compose(scope,[candidate],now,zone)
    expect(result.starter_state).toBe('unavailable')
    expect(result.starters).toEqual(daytimeStarters(now,zone))
    expect(result.starter_source_refs).toEqual([])
  })
})
