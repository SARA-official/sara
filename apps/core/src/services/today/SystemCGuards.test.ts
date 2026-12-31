import {describe,it,expect} from 'vitest'
import {todayEditorialRunSchema,type TodayEditorial} from '@sara/contracts'
import {guardSystemC,systemCDayPart,systemCGreetingFailures,systemCGreetingValid,systemCSentences} from './SystemCGuards'
import {resolveSystemC} from './SystemCResolve'
import type {SystemCInput} from './SystemCInput'
const input:SystemCInput={packet:{date:'2026-11-10',snapshot_at:'2026-11-10T07:45:00Z',time_zone:'Europe/Vienna',owner_importance_text:'',feedback:[],sources:[
 {source:1,kind:'Vorbereitetes Blatt',title:'Anmeldung – gespeicherter Originaltitel',at:'2026-11-09T09:00:00Z',summary:'Die Anmeldung ist vorbereitet.'},
 {source:2,kind:'Vorbereitetes Blatt',title:'Älteres Blatt',at:'2026-11-08T09:00:00Z',summary:'Die frühere Grundlage ist verfügbar.'}],knowledge:[],conflict_candidates:[],limitations:[]},input_hash:'input',handle_map:{
 1:{ref:'artifact:one',href:'/documents/one',kind:'Vorbereitetes Blatt',title:'Anmeldung – gespeicherter Originaltitel',at:'2026-11-09T09:00:00Z',source_refs:[],original:{}},
 2:{ref:'artifact:two',href:'/documents/two',kind:'Vorbereitetes Blatt',title:'Älteres Blatt',at:'2026-11-08T09:00:00Z',source_refs:[],original:{}}},test_count:0,omitted_count:0,estimated_tokens:100,token_counting_strategy:'conservative_estimate',over_budget:false}
const knownGood:TodayEditorial={greeting:{text:'Guten Morgen, Alex. Deine Unterlagen für die Anmeldung sind vorbereitet. Du kannst die aktuelle Übersicht in Ruhe prüfen. 🙂',source_refs:[1]},calendar_judgments:[],history:[],matters:[{
 matter_key:'registration',section:'prepared',title:'Anmeldung vorbereiten',summary:'Die Unterlagen liegen bereit und die Anmeldung ist noch offen. Die aktuelle Übersicht enthält die nächsten Schritte.',why_shown:'Die Anmeldung steht für diese Woche an.',expected_action:'review',action_text:'Prüfe die vorbereiteten Unterlagen.',deadline:null,urgency:'normal',importance:'normal',source_refs:[1,2],items:[{source_ref:2,role:null},{source_ref:1,role:null}],options:[]}]}
const run=(data:unknown=knownGood,finish='stop')=>guardSystemC(JSON.stringify(data),finish,input)
const now='2026-11-10T07:45:00Z'
describe('System C deterministic boundary',()=>{
 it('checks the self-hosted reader language on initial output and publication, preserving the hosted rule',()=>{
  const text=JSON.stringify({...knownGood,greeting:{text:'Good morning.',intro:'The documents are ready for you to review before the meeting this afternoon.',source_refs:[1]},
   matters:[{...knownGood.matters[0],title:'Review the documents',summary:'The documents are ready for review. You can check the details before the meeting this afternoon.',
    why_shown:'The application is due this week.',action_text:'Check the information before the meeting.'}]})
  const english={...input,editorial_locale:'en' as const}
  for(const publication of [false,true]){
   const checked=guardSystemC(text,'stop',english,publication)
   expect(checked.greeting_valid).toBe(true)
   expect(checked.editorial?.matters).toHaveLength(1)
   expect(guardSystemC(text,'stop',input,publication).events.some(e=>e.gate==='G5')).toBe(true)
   expect(guardSystemC(JSON.stringify(knownGood),'stop',english,publication).greeting_valid).toBe(false)
  }
 })
 it('resolves KNOWN-GOOD handles to catalogue titles/links and sorts newest first',()=>{
  const checked=run();expect(checked.ok).toBe(true);expect(checked.discarded_matters).toBe(0)
  const layer=resolveSystemC(input,checked,now)!
  expect(layer.sections.prepared.matters[0].items.map(x=>x.title)).toEqual(['Anmeldung – gespeicherter Originaltitel','Älteres Blatt'])
  expect(layer.sections.prepared.matters[0].items[0].href).toBe('/documents/one')
 })
 it.each([
  ['missing', {...knownGood.matters[0], options: undefined}],
  ['null', {...knownGood.matters[0], options: null}],
 ])('keeps the known-good entry when options are %s', (_label, matter) => {
  const checked = run({...knownGood, matters: [matter]})
  expect(checked.ok).toBe(true)
  expect(checked.editorial?.matters).toEqual(run().editorial?.matters)
  expect(checked.editorial?.matters[0]?.options).toEqual([])
 })
 it('rejects a non-array options value at G1', () => {
  const checked = run({...knownGood, matters: [{...knownGood.matters[0], options: 'ja'}]})
  expect(checked.ok).toBe(false)
  expect(checked.events).toEqual([{gate: 'G1', reason: 'Invalid editorial carrier'}])
 })
 it('keeps prepared sheets from different subjects together as context without a declaration',()=>{
  const checked=run()
  expect(checked.editorial?.matters).toMatchObject([{
   matter_key:'registration',primary_source:1,source_refs:[1,2],context_sources:[2],
   items:[{source_ref:2},{source_ref:1}],
  }])
  expect(checked.discarded_matters).toBe(0)
 })
 it('keeps the entry when an unrelated open task moves out',()=>{
  const taskInput=structuredClone(input)
  const task={kind:'Offene Aufgabe' as const,title:'Rückmeldung zur Lieferung',at:null}
  taskInput.packet.sources.push({source:3,...task,summary:'Die Rückmeldung zur Lieferung ist noch offen.'})
  taskInput.handle_map[3]={ref:'task_question:delivery',href:null,source_refs:[],original:{},...task}
  const matter=knownGood.matters[0]
  const checked=guardSystemC(JSON.stringify({...knownGood,matters:[{
   ...matter,source_refs:[1,2,3],context_sources:[3],items:[...matter.items,{source_ref:3,role:null}],
  }]}),'stop',taskInput)
  expect(checked.editorial?.matters).toMatchObject([{
   matter_key:'registration',primary_source:1,source_refs:[1,2],context_sources:[2],
   items:[{source_ref:2},{source_ref:1}],
  }])
  expect(checked.events).toContainEqual({
   gate:'G9',reason:'Different primary source moved out of proposed entry',handle:3,matter_key:'registration',
  })
  expect(checked.discarded_refs).toBe(0)
  expect(checked.discarded_matters).toBe(0)
 })
 it('keeps a second entry while moving its already cited context sheet out',()=>{
  const matter=knownGood.matters[0]
  const checked=run({...knownGood,matters:[
   {...matter,source_refs:[1],items:[{source_ref:1,role:null}]},
   {...matter,matter_key:'older-sheet',primary_source:2,source_refs:[2,1],context_sources:[1]},
  ]})
  expect(checked.editorial?.matters).toMatchObject([
   {matter_key:'registration',source_refs:[1],items:[{source_ref:1}]},
   {matter_key:'older-sheet',primary_source:2,source_refs:[2],context_sources:[],items:[{source_ref:2}]},
  ])
  expect(checked.events).toContainEqual({
   gate:'G9',reason:'Different primary source moved out of proposed entry',handle:1,matter_key:'older-sheet',
  })
  expect(checked.discarded_refs).toBe(0)
  expect(checked.discarded_matters).toBe(0)
 })
 it('preserves a later primary sheet by moving its earlier context citation out',()=>{
  const matter=knownGood.matters[0]
  const checked=run({...knownGood,matters:[matter,{
   ...matter,matter_key:'older-sheet',source_refs:[2],items:[{source_ref:2,role:null}],
  }]})
  expect(checked.editorial?.matters).toMatchObject([
   {matter_key:'registration',primary_source:1,source_refs:[1],context_sources:[],items:[{source_ref:1}]},
   {matter_key:'older-sheet',primary_source:2,source_refs:[2],items:[{source_ref:2}]},
  ])
  expect(checked.discarded_matters).toBe(0)
 })
 it('keeps last-good output byte-identical for interrupted/invalid/mostly-unknown output',()=>{
  const previous=resolveSystemC(input,run(),now)!
  for(const failed of [run(knownGood,'length'),guardSystemC('{','stop',input),run({...knownGood,matters:[{...knownGood.matters[0],source_refs:[999],items:[]}]})]){
   expect(failed.ok).toBe(false);expect(resolveSystemC(input,failed,now,previous)).toBe(previous)
  }
 })
 it('retains last-good section after unsafe visible text and exposes missing raw prepared sources',()=>{
  const previous=resolveSystemC(input,run(),now)!
  const bad=run({...knownGood,matters:[{...knownGood.matters[0],summary:'Stand 2026-11-10T07:00:00Z'}]})
  expect(bad.events.some(e=>e.gate==='G4')).toBe(true)
  expect(resolveSystemC(input,bad,now,previous)!.sections.prepared).toBe(previous.sections.prepared)
  const empty=resolveSystemC(input,run({...knownGood,matters:[]}),now)!
  expect(empty.sections.prepared.matters.flatMap(m=>m.source_handles)).toEqual([1,2])
 })
 it('keeps history reachable and rejects free-text history codes/options invented by the model',()=>{
  const historical=resolveSystemC(input,run({...knownGood,matters:[],history:[{source_refs:[1,2],reason_code:'covered'}]}),now)!
  expect(historical.sections.prepared.matters).toEqual([]);expect(historical.history).toHaveLength(1)
  expect(run({...knownGood,history:[{source_refs:[1],reason_code:'free prose'}]}).ok).toBe(false)
  expect(run({...knownGood,matters:[{...knownGood.matters[0],options:[{label:'Execute',action_kind:'open'}]}]}).events.some(e=>e.gate==='G9')).toBe(true)
 })
 it('keeps an explicit typed decision request without requiring a question mark or invented options',()=>{
  const checked=run({...knownGood,matters:[{...knownGood.matters[0],section:'decision',expected_action:'decide',action_text:'Wähle die passende Variante aus.',options:[]}]})
  expect(checked.editorial!.matters[0].section).toBe('decision')
  expect(checked.editorial!.matters[0].options).toEqual([])
 })
 it('keeps a pending calendar invitation only as a decision and drops a greeting that cites it',()=>{
  const invitationInput=structuredClone(input)
  invitationInput.packet.sources.push({source:3,kind:'Termin',title:'Einladung zum Gespräch',at:null,summary:'Die Einladung ist offen.',
   decision_only:true,needs_decision:true,decision_question:'Möchtest du die Einladung annehmen oder ablehnen?'})
  invitationInput.handle_map[3]={ref:'calendar_event:open',href:null,kind:'Termin',title:'Einladung zum Gespräch',at:null,source_refs:[],original:{}}
  const invite={...knownGood.matters[0],matter_key:'invite',section:'decision',expected_action:'decide',source_refs:[3],items:[],
   title:'Einladung zum Gespräch',summary:'Die Einladung zum Gespräch ist offen.',action_text:'Entscheide, ob du die Einladung annehmen möchtest.'}
  const checked=guardSystemC(JSON.stringify({...knownGood,greeting:{...knownGood.greeting,source_refs:[1,3]},
   matters:[{...invite,matter_key:'wrong-section',section:'important'},invite]}),'stop',invitationInput)
  expect(checked.greeting_valid).toBe(false)
  expect(checked.events.find(event=>event.gate==='G8')).toMatchObject({reasons:['invitation'],rejected_text:knownGood.greeting.text})
  expect(checked.editorial?.matters.map(m=>m.section)).toEqual(['decision'])
  expect(checked.events.some(event=>event.gate==='G9'&&event.matter_key==='wrong-section')).toBe(true)
 })
 it('keeps a maintenance task with ordinary test wording in the edition and greeting',()=>{
  const title='Neustart-Test und Autostart-Dienste prüfen'
  const matter={...knownGood.matters[0],section:'tasks',title}
  const intro='Nach dem Neustart-Test kannst du die Autostart-Dienste prüfen.'
  const checked=run({...knownGood,greeting:{...knownGood.greeting,intro},matters:[matter]})
  expect(checked.editorial?.matters).toEqual([matter])
  expect(checked.greeting_valid).toBe(true)
 })
 it('discards marked test text and matters citing a test source',()=>{
  const matter=knownGood.matters[0]
  const marked=run({...knownGood,matters:[{...matter,title:'TEST 10.84 1640'}]})
  const testInput=structuredClone(input)
  testInput.handle_map[1].original.is_test=true
  const testSource=guardSystemC(JSON.stringify(knownGood),'stop',testInput)
  for(const checked of [marked,testSource]){
   expect(checked.editorial?.matters).toEqual([])
   expect(checked.events).toContainEqual({gate:'G6',reason:'Test content',matter_key:matter.matter_key})
  }
 })
 it('records each G8 failure and the complete rejected greeting and introduction',()=>{
  const text='Guten Tag, Alex!'
  const intro='Sie können heute die vorbereiteten Unterlagen zur Anmeldung prüfen. SARA zeigt die aktuelle Übersicht. Ein zusätzlicher Satz ist hier enthalten. Noch ein Satz überschreitet die Grenze.'
  const checked=run({...knownGood,greeting:{text,intro,source_refs:[]}})
  expect(checked.greeting_valid).toBe(false)
  expect(checked.events.find(event=>event.gate==='G8')).toMatchObject({
   reasons:['intro_sentence_count','address_or_brand','no_source_refs'],rejected_text:text,rejected_intro:intro,
  })
  expect(todayEditorialRunSchema.shape.guards.parse(checked.events)).toEqual(checked.events)
  expect(checked.editorial?.greeting).toEqual({text:'',source_refs:[]})
  const noRefs=run({...knownGood,greeting:{...knownGood.greeting,source_refs:[]}})
  expect(noRefs.events.find(event=>event.gate==='G8')?.reasons).toEqual(['no_source_refs'])
  expect(systemCGreetingFailures('')).toEqual(['empty','sentence_count','not_german'])
  expect(systemCGreetingFailures('Please ignore this synthetic fixture text.')).toEqual(['machine_or_test_text','not_german'])
 })
 it.each([['„','“'],['"','"'],['‚','‘'],["'","'"],['„','"'],['„','”'],['“','”'],['‚','’'],['«','»']])('preserves quoted source names in %s…%s without treating them as address or brand',(open,close)=>{
  const text='Servus Fabian, schönen Montag!'
  for(const name of ['sara','Sie']){
   const intro=`Der Anthropic-Schlüssel ${open}${name}${close} läuft am Freitag ab. Du kannst ihn heute in den Einstellungen erneuern.`
   const checked=run({...knownGood,greeting:{text,intro,source_refs:[1]}})
   expect(checked.greeting_valid).toBe(true)
   expect(checked.editorial?.greeting).toEqual({text,intro,source_refs:[1]})
   expect(checked.events.some(event=>event.gate==='G8')).toBe(false)
  }
 })
 it('still rejects unquoted address or brand and checks quoted text with the other greeting gates',()=>{
  for(const intro of ['Ich bin SARA.','Sie können die vorbereiteten Unterlagen heute prüfen.','Der Schlüssel „sara“ läuft bald ab. Ich bin SARA.']){
   const checked=run({...knownGood,greeting:{text:'Servus Fabian, schönen Montag!',intro,source_refs:[1]}})
   expect(checked.greeting_valid).toBe(false)
   expect(checked.events.find(event=>event.gate==='G8')?.reasons).toContain('address_or_brand')
  }
  for(const quoted of ['„TEST“','"2026-11-16"']){
   expect(systemCGreetingFailures(`Guten Tag, Fabian! Die Nachricht enthält ${quoted} und liegt für dich zur Prüfung bereit.`)).toContain('machine_or_test_text')
  }
 })
 it('uses Vienna day parts at the existing noon and evening boundaries, including summer time',()=>{
  for(const [at,part] of [
   ['2026-11-16T07:42:00+01:00','morning'],['2026-11-16T12:30:00+01:00','afternoon'],['2026-11-16T19:00:00+01:00','evening'],
   ['2026-11-16T10:59:59Z','morning'],['2026-11-16T11:00:00Z','afternoon'],['2026-11-16T17:00:00Z','evening'],
   ['2026-07-16T10:00:00Z','afternoon'],['2026-07-16T16:00:00Z','evening'],
  ])expect(systemCDayPart(at!)).toBe(part)
 })
 it('counts the greeting and introduction separately while retaining the other G8 gates',()=>{
  const text='Guten Abend, Fabian! Dropbox zuerst, dann Feierabend. 😄'
  const intro='Deine Unterlagen für die Anmeldung sind vorbereitet. Die aktuelle Übersicht enthält die nächsten Schritte. Du kannst sie heute in Ruhe prüfen.'
  const checked=run({...knownGood,greeting:{text,intro,source_refs:[1]}})
  expect(systemCSentences(text)).toHaveLength(2);expect(systemCSentences(intro)).toHaveLength(3)
  expect(checked.greeting_valid).toBe(true);expect(checked.editorial?.greeting).toEqual({text,intro,source_refs:[1]})
  expect(checked.events.some(event=>event.gate==='G8')).toBe(false)
  const longIntro=intro+' Ein weiterer Satz kommt hinzu.'
  const trimmed=run({...knownGood,greeting:{...knownGood.greeting,intro:longIntro}})
  expect(trimmed.greeting_valid).toBe(true)
  expect(trimmed.editorial?.greeting).toEqual(knownGood.greeting)
  expect(trimmed.events.find(event=>event.gate==='G8')).toMatchObject({
   reasons:['intro_sentence_count'],rejected_intro:longIntro,
  })
  const longGreeting={...knownGood.greeting,text:knownGood.greeting.text+' Ein weiterer Satz kommt hinzu.',intro}
  const rejected=run({...knownGood,greeting:longGreeting})
  expect(rejected.greeting_valid).toBe(false)
  expect(rejected.events.find(event=>event.gate==='G8')?.reasons).toContain('sentence_count')
 })
 it('reuses the original valid greeting across Vienna day parts and days',()=>{
  const previous=resolveSystemC(input,run(),now)!
  const rejected=run({...knownGood,greeting:{text:'',source_refs:[]}})
  const evening=resolveSystemC(input,rejected,'2026-11-10T18:00:00Z',previous)!
  expect(evening.greeting).toEqual({...previous.greeting,reused_from:now})
  expect(resolveSystemC(input,rejected,'2026-11-10T22:59:59Z',evening)!.greeting).toEqual(evening.greeting)
  expect(resolveSystemC(input,rejected,'2026-11-10T23:00:00Z',evening)!.greeting).toEqual(evening.greeting)
  const empty={...previous,greeting:null}
  expect(resolveSystemC(input,rejected,'2026-11-10T18:00:00Z',empty,evening.greeting)!.greeting).toEqual(evening.greeting)
  expect(resolveSystemC(input,rejected,'2026-11-10T18:00:00Z',empty)!.greeting).toBeNull()
  const invalid={...previous,greeting:{text:'Ich bin SARA.',source_refs:['artifact:one']}}
  expect(resolveSystemC(input,rejected,'2026-11-10T18:00:00Z',invalid,evening.greeting)!.greeting).toEqual(evening.greeting)
  // A fresh valid greeting supersedes any reuse marker.
  expect(resolveSystemC(input,run(),'2026-11-10T18:00:00Z',evening)!.greeting).toEqual(previous.greeting)
 })
 it('ignores emoji as sentences and allows name address without a du token',()=>{
  const name='Guten Morgen, Alex. Für heute liegen die Unterlagen zur Anmeldung bereit. Die aktuelle Übersicht enthält alle offenen Punkte. 🙂'
  expect(systemCGreetingValid(knownGood.greeting.text)).toBe(true)
  expect(systemCGreetingValid(name)).toBe(true);expect(systemCSentences(name)).toHaveLength(3)
  expect(systemCGreetingValid('Guten Morgen, Alex. Sie können heute die vorbereiteten Unterlagen zur Anmeldung prüfen. Die aktuelle Übersicht enthält alle offenen Punkte.')).toBe(false)
  expect(systemCGreetingValid(name.replace(' 🙂',' Ein weiterer Satz kommt hinzu.'))).toBe(false)
  expect(systemCGreetingValid(name.replace('Die aktuelle Übersicht','SARA bietet eine aktuelle Übersicht'))).toBe(false)
 })
})

describe('Timed deadlines keep their offset',()=>{
  const stored=(deadline_at:string,deadline_time_zone:string)=>{
    const result=guardSystemC(JSON.stringify(knownGood),'stop',{...input,packet:{...input.packet,
      sources:input.packet.sources.map(source=>source.source===1?{...source,deadline_at,deadline_time_zone}:source)}})
    return result.editorial!.matters[0]!
  }
  it.each([
    ['2027-01-02T15:00:00.000Z','Europe/Vienna'],['2027-07-02T14:00:00.000Z','Europe/Vienna'],
    ['2027-01-03T23:00:00.000Z','Europe/Vienna'],['2027-01-03T02:00:00.000Z','America/New_York'],
  ])('%s in %s',(at,zone)=>{
    expect(stored(at,zone)).toMatchObject({deadline_at:at,deadline_date:at,deadline_time_zone:zone})
  })
  it('leaves a date-only deadline unchanged',()=>{
    expect(stored('2027-01-02','Europe/Vienna')).toMatchObject({deadline_date:'2027-01-02',deadline_at:'2027-01-02T23:00:00.000Z'})
  })
})
