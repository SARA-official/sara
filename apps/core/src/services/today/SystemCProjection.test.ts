import {describe,expect,it,vi} from 'vitest'
import type {TodayBriefItem,TodayBriefPage} from '@sara/contracts'
import type {SystemCLayer,SystemCResolvedMatter} from './SystemCResolve'
import {projectSystemC} from './SystemCProjection'
const stamp='2026-11-10T07:45:00.000Z'
const entry=(ref:string,title:string,section:TodayBriefItem['section']='know'):TodayBriefItem=>({id:ref,ref,title,section,mark:{kind:'icon',source:'note',name:title},paragraphs:[`Vollständiger gespeicherter Text: ${title}.`],basis:{kind:'unchecked'},actions:[],sources:[{kind:'note',name:title,meta:'Original',ref}],source_refs:[ref]})
function page():TodayBriefPage {
 const first=entry('notification:one','Aktueller Originaltitel','prep')
 first.source_refs!.push('company:shared')
 return {greeting:{name:'Alex',part:'morning'},summary:[],day:{dateLabel:'10. November',now:480,from:0,to:1440,events:[],nextDays:[]},items:[first,entry('notification:new','Neue Quelle','fix'),entry('company:shared','Eigenständige Firmenkarte'),entry('notification:closed','Abgeschlossener Vorgang'),entry('receipt:done','Erledigte Arbeit','done')],atHand:{resume:{title:'',summary:'',prepared:'',stamp:''},recent:[],tasks:{total:2,items:[]},priorities:[]},learned:[],work:[],done:[],evening:{summary:'',groups:[],tomorrow:[]},visiblePerSection:5}
}
function layer():SystemCLayer {
 const matter:SystemCResolvedMatter&{primary_refs:string[]}={matter_key:'registration',section:'prepared',category_label:'Vorbereitet',title:'Anmeldung',summary:'Die Unterlagen zur Anmeldung liegen bereit.',why_shown:'Die Anmeldefrist ist diese Woche.',expected_action:'review',action_text:'Prüfe die vorbereiteten Unterlagen.',deadline:'morgen',urgency:'high',importance:'normal',source_refs:['notification:one','company:shared'],primary_refs:['notification:one'],source_handles:[1],items:[{handle:1,ref:'notification:one',title:'Wortgetreuer Katalogtitel',href:'/documents/one',kind:'Vorbereitetes Blatt',at:stamp,source_refs:['notification:one','company:shared'],role:'Grundlage'}],options:[]}
 const sections=Object.fromEntries(['decision','important','good_to_know','prepared','communication','calendar','tasks'].map(section=>[section,{editorial_built_at:stamp,input_hash:'old-input',matters:section==='prepared'?[matter]:[]}])) as SystemCLayer['sections']
 return {version:1,input_hash:'input',editorial_built_at:stamp,greeting:{text:'Guten Morgen, Alex. Die Unterlagen sind vorbereitet.',source_refs:['notification:one']},sections,calendar_judgments:[],history:[{source_refs:['notification:closed'],primary_refs:['notification:closed'],reason_code:'done'} as any],covered_refs:['notification:one','company:shared','notification:closed','notification:new']}
}
describe('System C saved-page projection',()=>{
 it.each([['foss',true],['hosted',false]] as const)('keeps verified replies visible across editorial history in %s', (mode,visible)=>{
  vi.stubEnv('SARA_DEPLOYMENT_MODE',mode)
  try {
   const raw=page(),stored=layer(),ref='email_message:waiting'
   const mail=entry(ref,'Awaiting your answer')
   mail.entry_kind='mail'
   mail.source_refs=[ref,'email_reply_judgment:required']
   raw.items.push(mail)
   stored.history.push({...stored.history[0],primary_refs:[ref],source_refs:[ref]})
   const read=()=>projectSystemC(raw,stored,[],new Date(stamp)).items
   expect(read().some(item=>item.ref===ref)).toBe(visible)
   expect(read().some(item=>item.ref==='notification:closed')).toBe(false)
   raw.items.pop()
   expect(read().some(item=>item.ref===ref)).toBe(false)
  } finally {vi.unstubAllEnvs()}
 })
 it('keeps the remaining Today card and its count without reattaching a withdrawn mail from the raw page',()=>{
  const stored=layer(),raw=page(),ref='email_message:withdrawn'
  const affected=entry('notification:withdrawn','Private mail')
  affected.source_refs!.push(ref)
  raw.items.push(affected)
  raw.background_history=[{ref:'notification:withdrawn',kind:'info',title:'Private mail',href:null,at:stamp,tool:null,
    source_refs:[ref],is_since_last_visit:false}]
  stored.unavailable_refs=[ref]
  stored.withdrawn_sources=['access']
  const result=projectSystemC(raw,stored,[],new Date(stamp))
  expect(result.withdrawn_sources).toEqual(['access'])
  expect(result.items.map(item=>item.id)).toContain('editorial:registration')
  expect(result.background_history).toEqual([])
  expect(JSON.stringify(result)).not.toContain('Private mail')
  expect(JSON.stringify(result)).not.toContain(ref)
 })
 it('validates registry-annotated proposals without losing the edition or exposing excluded sources',()=>{
  const stored=layer(),raw=page()
  const effect={id:'change',kind:'task_priority' as const,target_ref:'task:target',after:'high',depends_on:[],
   source_refs:['notification:one'],retained_refs:[],reason:'Review now',before:'normal',updated_at:stamp,is_test:false}
  stored.sections.prepared.matters[0].proposed_effects=[effect]
  const read=(excluded:string[]=[])=>projectSystemC(raw,stored,excluded,new Date(stamp))
  expect(read().items[0]).toMatchObject({id:'editorial:registration',has_proposed_effects:true})
  expect(read().editorial_greeting).toBe(stored.greeting!.text)
  expect(read(['task:target']).items.some(item=>item.has_proposed_effects)).toBe(false)
  expect(read(['notification:one']).items.some(item=>item.has_proposed_effects)).toBe(false)
  Object.assign(effect,{is_test:true,test_marker_reason:'registered'})
  expect(read().items.some(item=>item.has_proposed_effects)).toBe(false)
  expect(read().editorial_greeting).toBeUndefined()
  expect(effect.is_test).toBe(true)
 })
 it('still rejects malformed proposals, unknown keys and invalid registry annotations',()=>{
  for(const patch of [{after:'invalid'},{unexpected:true},{is_test:'false'},{test_marker_reason:'unexpected'}]){
   const stored=layer(),raw=page()
   const effect={id:'change',kind:'task_priority' as const,target_ref:'task:target',after:'high',depends_on:[],
    source_refs:['notification:one'],retained_refs:[],reason:'Review now',before:'normal',updated_at:stamp,is_test:false,...patch}
   stored.sections.prepared.matters[0].proposed_effects=[effect]
   expect(projectSystemC(raw,stored,[],new Date(stamp))).toBe(raw)
  }
 })
 it('uses C fields/catalogue titles while retaining new primary sources, raw bodies and deterministic surfaces',()=>{
  const raw=page(),stored=layer(),result=projectSystemC(raw,stored,[],new Date(stamp)),card=result.items[0] as any
  expect(result.summary).toEqual([stored.greeting!.text]);expect(result.greeting).toBe(raw.greeting)
  expect(card).toMatchObject({section:'prep',title:'Anmeldung',why_shown:'Die Anmeldefrist ist diese Woche.',expected_action:'review',action_text:'Prüfe die vorbereiteten Unterlagen.',urgency:'high',editorial_built_at:stamp})
  expect(card.source_entries[0]).toMatchObject({title:'Wortgetreuer Katalogtitel',href:'/documents/one',paragraphs:raw.items[0].paragraphs,sources:raw.items[0].sources})
  expect(result.items.map(item=>item.ref)).toEqual(['notification:one','notification:new','company:shared','receipt:done'])
  expect(result.day).toBe(raw.day);expect(result.atHand).toBe(raw.atHand);expect(result.done).toBe(raw.done);expect(result.work).toBe(raw.work)
  expect(result.counts).toEqual({call:0,fix:1,prep:1,know:1,done:1,work:0,tasks_open:2})
  expect(raw.items).toHaveLength(5)
 })
 it('retains an earlier day-part greeting and introduction with their original time',()=>{
  const raw=page(),stored=layer();stored.greeting!.intro='Die Unterlagen sind vorbereitet.'
  const before=JSON.stringify(stored)
  const morning=projectSystemC(raw,stored,[],new Date('2026-11-10T10:59:59Z'))
  expect(morning.editorial_greeting).toBe(stored.greeting!.text)
  expect(morning.editorial_intro).toBe(stored.greeting!.intro)
  for(const at of ['2026-11-10T11:00:00Z','2026-11-10T17:00:00Z']){
   const result=projectSystemC(raw,stored,[],new Date(at))
   expect(result.editorial_greeting).toBe(stored.greeting!.text);expect(result.editorial_intro).toBe(stored.greeting!.intro)
   expect(result.editorial_greeting_reused_at).toBe(stamp)
   expect(result.summary).toEqual([stored.greeting!.intro]);expect(result.items).toEqual(morning.items)
  }
  expect(JSON.stringify(stored)).toBe(before)
 })
 it('exposes the original reused greeting time across Vienna days',()=>{
  const raw=page(),stored=layer();stored.greeting!.reused_from=stamp
  const before=JSON.stringify(stored)
  for(const at of ['2026-11-10T11:00:00Z','2026-11-10T17:00:00Z','2026-11-10T22:59:59Z']){
   const result=projectSystemC(raw,stored,[],new Date(at))
   expect(result.editorial_greeting).toBe(stored.greeting!.text)
   expect(result.editorial_greeting_reused_at).toBe(stamp)
  }
  const nextDay=projectSystemC(raw,stored,[],new Date('2026-11-10T23:00:00Z'))
  expect(nextDay.editorial_greeting).toBe(stored.greeting!.text);expect(nextDay.greeting).toBe(raw.greeting);expect(nextDay.editorial_greeting_reused_at).toBe(stamp)
  expect(projectSystemC(raw,stored,['notification:one'],new Date(stamp)).editorial_greeting_reused_at).toBeUndefined()
  expect(JSON.stringify(stored)).toBe(before)
 })
 it('omits the previous-day introduction and retains the deterministic greeting and Stand',()=>{
  const raw={...page(),items:[]},stored=layer()
  stored.editorial_built_at='2026-11-16T18:59:03.000Z'
  stored.greeting={text:'Guten Abend, Fabian!',intro:'Die Unterlagen sind vorbereitet.',source_refs:['notification:one']}
  for(const section of Object.values(stored.sections))section.matters=[]
  const fresh=projectSystemC(raw,stored,[],new Date('2026-11-16T19:00:00Z'))
  expect(fresh.editorial_greeting).toBe(stored.greeting.text)
  expect(fresh.editorial_intro).toBe(stored.greeting.intro)
  expect(fresh.editorial_greeting_reused_at).toBeUndefined()
  const morning=projectSystemC(raw,stored,[],new Date('2026-11-17T07:00:00Z'))
  expect(morning.items).toEqual([])
  expect(morning.editorial_intro).toBeUndefined()
  expect(morning.editorial_greeting).toBeUndefined()
  expect(morning.greeting).toBe(raw.greeting)
  expect(morning.summary).toEqual([])
  expect(morning.editorial_greeting_reused_at).toBe(stored.editorial_built_at)
 })
 it('uses the stored local day and never relabels reused prose as a new-day introduction',()=>{
  const raw=page(),stored=layer()
  stored.local_day='2026-11-10';stored.time_zone='America/New_York'
  stored.editorial_built_at='2026-11-11T04:30:00Z'
  stored.greeting={text:'Hallo!',intro:'TEST overview for the previous day.',source_refs:['notification:one']}
  const before=projectSystemC(raw,stored,[],new Date('2026-11-11T04:59:59Z'))
  expect(before.editorial_intro).toBe(stored.greeting.intro)
  const after=projectSystemC(raw,stored,[],new Date('2026-11-11T05:00:00Z'))
  expect(after.editorial_intro).toBe(stored.greeting.intro);expect(after.summary).toEqual([stored.greeting.intro])
  expect(after.greeting).toBe(raw.greeting);expect(after.items).toEqual(before.items)
  expect(after.editorial_greeting_reused_at).toBe(stored.editorial_built_at)
  stored.local_day='2026-11-11';stored.greeting.reused_from=stored.editorial_built_at
  stored.editorial_built_at='2026-11-11T05:10:00Z'
  expect(projectSystemC(raw,stored,[],new Date('2026-11-11T05:20:00Z')).editorial_intro).toBe(stored.greeting.intro)
 })
 it('returns the exact raw object for absent/malformed C and keeps uncertain legacy primary coverage visible',()=>{
  const raw=page()
  for(const bad of [null,{}, {...layer(),version:2}, {...layer(),sections:{}}])expect(projectSystemC(raw,bad)).toBe(raw)
  const old=layer();delete (old.sections.prepared.matters[0] as any).primary_refs
  delete (old.history[0] as any).primary_refs
  const result=projectSystemC(raw,old)
  expect(result.items.some(item=>item.ref==='company:shared')).toBe(true)
  expect(result.items.some(item=>item.ref==='notification:closed')).toBe(true)
 })
 it('keeps complete grouped raw source bodies in Details and never counts nested rows as cards',()=>{
  const raw=page(),parent=raw.items[0]
  parent.source_entries=[entry('email:one','Erste Nachricht'),entry('email:two','Zweite Nachricht')]
  const stored=layer();(stored.sections.prepared.matters[0] as any).primary_refs.push('email:one','email:two');stored.sections.prepared.matters[0].source_refs.push('email:one','email:two');stored.sections.prepared.matters[0].source_handles.push(2,3)
  const result=projectSystemC(raw,stored)
  expect(result.items[0].source_entries!.map(item=>item.paragraphs)).toEqual([parent.paragraphs,...parent.source_entries.map(item=>item.paragraphs)])
  expect(result.counts!.prep).toBe(1)
 })
 it('honours exact registry exclusion refs even when a legacy C leaf lacks the artifact marker bridge',()=>{
  const raw=page();raw.items=raw.items.filter(item=>item.ref!=='notification:one')
  const result=projectSystemC(raw,layer(),['notification:one'])
  expect(result.items.some(item=>item.id==='editorial:registration')).toBe(false)
  expect(result.summary).toEqual([])
  expect(result.items.some(item=>item.ref==='company:shared')).toBe(true)
 })
 it('does not resurrect a currently marked C source or its greeting after registry projection',()=>{
  const raw=page();raw.items=raw.items.filter(item=>item.ref!=='notification:one')
  const stored=layer();(stored.sections.prepared.matters[0].items[0] as any).is_test=true
  const result=projectSystemC(raw,stored)
  expect(result.items.some(item=>item.id==='editorial:registration')).toBe(false)
  expect(result.summary).toEqual(raw.summary)
  expect(JSON.stringify(result)).not.toContain('Wortgetreuer Katalogtitel')
 })
})

it('uses calendar judgments only for matching overlap candidates and keeps the calendar readable',()=>{
 const raw=page(),stored=layer(),a='calendar_event:a',b='calendar_event:b'
 const overlap={...entry('lagebild_hint:overlap:ab','Zwei Kalenderzeilen','call'),entry_kind:'overlap' as const,source_refs:[a,b]}
 raw.items.push(overlap);raw.hints=[{ref:overlap.ref!,type:'overlap',sentence:'Zwei Kalenderzeilen',source_refs:[a,b]}]
 stored.calendar_judgments=[{event_sources:[a,b],is_personal_conflict:false}]
 const result=projectSystemC(raw,stored)
 expect(result.items.some(item=>item.ref===overlap.ref)).toBe(false);expect(result.hints).toEqual([]);expect(result.day).toBe(raw.day)
 stored.calendar_judgments[0].is_personal_conflict=null
 expect(projectSystemC(raw,stored).items.some(item=>item.ref===overlap.ref)).toBe(true)
})
