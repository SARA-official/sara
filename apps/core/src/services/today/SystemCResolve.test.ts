import {describe,expect,it} from 'vitest'
import type {TodayBriefPage,TodayEditorial,TodayEditorialMatter} from '@sara/contracts'
import {buildSystemCInput,selectSystemCAppointments,type SystemCInput} from './SystemCInput'
import {revalidateSystemC} from './SystemCResolve'

const page:TodayBriefPage={
  greeting:{name:'Alex',part:'morning'},summary:[],day:{dateLabel:'',now:0,from:0,to:1440,events:[],nextDays:[]},
  items:[],atHand:{resume:{title:'',summary:'',prepared:'',stamp:''},recent:[],tasks:{total:0,items:[]},priorities:[]},
  learned:[],work:[],evening:{summary:'',groups:[],tomorrow:[]},visiblePerSection:5,
}
const pair=['calendar_event:227fad16-8732-4c72-a11d-15bf63309b11','calendar_event:838d8788-dace-4d09-832d-fa114682fd13']
const hint='lagebild_hint:overlap:pair'
const independent='task:unrelated'
const handle=(input:SystemCInput,ref:string)=>Number(Object.keys(input.handle_map).find(k=>input.handle_map[Number(k)].ref===ref))
const source=(input:SystemCInput,ref:string)=>input.packet.sources.find(row=>row.source===handle(input,ref))!
const original=(input:SystemCInput,ref:string)=>input.handle_map[handle(input,ref)].original
const scenarios=[
  {kind:'Kalenderserie',title:'Night shift exchange',zone:'Pacific/Auckland',start:'2027-01-03T22:10:00.000Z'},
  {kind:'Termin',title:'Supplier visit',zone:'Asia/Kathmandu',start:'2027-03-16T04:35:00.000Z'},
  {kind:'Termin',title:'Choir rehearsal',zone:'America/Toronto',start:'2027-11-07T06:30:00.000Z'},
] as const

function fixture({kind,title,zone,start}:typeof scenarios[number]=scenarios[0]){
  const series=kind==='Kalenderserie'
  const response=series?'declined':'accepted'
  const end=new Date(Date.parse(start)+45*60_000).toISOString()
  const events=pair.map((ref,index)=>({
    ref,title:series?title:title+' '+index,start_at:start,end_at:end,status:'confirmed',own_response_status:response,
    participants:['first@example.invalid'],provider:'google',writable:true,source_refs:[ref],
    supported_operations:['calendar_hide','calendar_silence'],
    ...(series?{series_master_id:'master-'+index,occurrence_refs:[ref],organizer_key:'organizer',
      series_context:'Recurring appointment',calendar_name:'Work',recommended_draft:null,candidate:null}:{}),
  }))
  const input=(fresh:boolean)=>buildSystemCInput({
    page,date:start.slice(0,10),snapshot_at:new Date(Date.parse(start)-3_600_000).toISOString(),time_zone:zone,
    isTest:()=>false,appointment_selection:selectSystemCAppointments(events,start.slice(0,10),zone),
    additional_sources:[
      // New evidence can renumber every local handle without changing an existing event.
      ...(fresh?[{kind:'Benachrichtigung' as const,row:{ref:'notification:additional',title:'New notice'}}]:[]),
      ...structuredClone(events).map(row=>({kind,row})),
      {kind:'Ungeprüfter Hinweiskandidat',row:{ref:hint,type:'overlap',sentence:'Conflicting appointments',
        source_refs:[...pair],overlap_state:fresh?'unavailable':'stale'}},
      {kind:'Offene Aufgabe',row:{ref:independent,title:'Reconcile inventory',status:'open'}},
    ],
  })
  const before=input(false),now=input(true)
  const [a,b,h,t]=[...pair,hint,independent].map(ref=>handle(before,ref))
  const info:TodayEditorialMatter={matter_key:'other',section:'good_to_know',title:'Stock count',summary:'Inventory is open.',
    why_shown:'Upcoming work',expected_action:'none',action_text:null,deadline:null,urgency:'normal',importance:'normal',
    primary_source:t,source_refs:[t],items:[{source_ref:t,role:null}],options:[]}
  const calendar:TodayEditorialMatter={...info,matter_key:'calendar',section:series?'decision':'calendar',title,
    summary:'The two appointments overlap.',primary_source:a,source_refs:[a,b,h],context_sources:[h],
    items:[a,b,h].map(source_ref=>({source_ref,role:null})),
    ...(series?{expected_action:'decide',options:[{label:'Hide',action_kind:'calendar_hide'},{label:'Keep',action_kind:'dismiss'}],
      effects:[{id:'hide',kind:'calendar_hide',target:a,retained:[b],after:'series',depends_on:[],reason:'Declined copy'}]}:{}),
  }
  const editorial:TodayEditorial={matters:[calendar,info],greeting:{text:'Welcome',source_refs:[t]},
    calendar_judgments:[{event_sources:[a,b],is_personal_conflict:false}],history:[]}
  return {before,now,editorial}
}

describe('System C overlap evidence at publication',()=>{
  it.each(scenarios)('retains the $title matter in $zone and rebinds every handle to the current packet',scenario=>{
    const {before,now,editorial}=fixture(scenario)
    expect(source(before,hint).context).toMatchObject({overlap_state:'stale',interval_evidence:'missing'})
    expect(source(now,hint).context).toMatchObject({overlap_state:'unavailable',interval_evidence:'referenced_calendar_rows'})
    const result=revalidateSystemC(before,now,editorial)
    const [a,b,h,t]=[...pair,hint,independent].map(ref=>handle(now,ref))
    expect(a).not.toBe(handle(before,pair[0]))
    expect(result.mattersDropped).toBe(0)
    expect(result.editorial.matters[0]).toMatchObject({...editorial.matters[0],primary_source:a,source_refs:[a,b,h],
      context_sources:[h],items:[a,b,h].map(source_ref=>({source_ref,role:null})),
      ...(scenario.kind==='Kalenderserie'?{effects:[{...editorial.matters[0].effects![0],target:a,retained:[b]}]}:{})})
    expect(result.editorial.matters[1]).toMatchObject({matter_key:'other',source_refs:[t]})
    expect(result.editorial.greeting.source_refs).toEqual([t])
    expect(result.editorial.calendar_judgments[0].event_sources).toEqual([a,b])
  })

  it('accepts a state-only refresh when both admitted calendar originals are unchanged',()=>{
    const {before,now,editorial}=fixture()
    source(now,hint).context={...source(before,hint).context,overlap_state:'unavailable'}
    expect(revalidateSystemC(before,now,editorial).mattersDropped).toBe(0)
  })

  it('does not bind an appointment to its local row number or the number of other reports',()=>{
    const {before,now,editorial}=fixture(scenarios[1])
    source(before,hint).context=structuredClone(source(now,hint).context)
    original(before,hint).overlap_state='unavailable'
    const interval=source(now,hint).context!.overlap_interval as {this_pair:{interval_row:number}[]}
    Object.assign(interval,{reporting_sources:3,distinct_pairs:3,distinct_occurrence_rows:3})
    interval.this_pair[1].interval_row=3
    expect(revalidateSystemC(before,now,editorial).mattersDropped).toBe(0)
  })

  it('can rebind an older packet only from its exact admitted representatives',()=>{
    const {before,now,editorial}=fixture()
    delete before.handle_map[handle(before,hint)].overlap_origins
    expect(revalidateSystemC(before,now,editorial).mattersDropped).toBe(0)
    delete now.handle_map[handle(now,pair[1])]
    expect(revalidateSystemC(before,now,editorial).editorial.matters.map(m=>m.matter_key)).toEqual(['other'])
  })

  it('uses admitted underlying facts for a collapsed pair and drops it when either origin is withdrawn',()=>{
    const {before,now,editorial}=fixture(scenarios[2])
    for(const input of [before,now]){
      input.packet.sources=input.packet.sources.filter(row=>row.kind!=='Termin')
      for(const ref of pair)delete input.handle_map[handle(input,ref)]
    }
    const h=handle(before,hint)
    Object.assign(editorial.matters[0],{source_refs:[h],primary_source:h,context_sources:[],items:[{source_ref:h,role:null}]})
    editorial.calendar_judgments=[]
    expect(revalidateSystemC(before,now,editorial).mattersDropped).toBe(0)
    now.handle_map[handle(now,hint)].overlap_origins!.pop()
    expect(revalidateSystemC(before,now,editorial).editorial.matters.map(m=>m.matter_key)).toEqual(['other'])
  })

  const changes:Array<[string,(input:SystemCInput)=>void]>=[
    ['replacement identity',input=>{input.handle_map[handle(input,pair[0])].ref='calendar_event:replacement'}],
    ['moved appointment',input=>{original(input,pair[1]).start_at='2027-01-14T08:30:00.000Z'}],
    ['changed participants',input=>{original(input,pair[0]).participants=['other@example.invalid']}],
    ['changed reply',input=>{original(input,pair[0]).own_response_status='tentative'}],
    ['operation withdrawn',input=>{original(input,pair[0]).supported_operations=['calendar_silence']
      source(input,pair[0]).context!.supported_operations=['calendar_silence']}],
    ['write access withdrawn',input=>{original(input,pair[0]).writable=false;source(input,pair[0]).context!.writable=false}],
    ['different hint pair',input=>{input.handle_map[handle(input,hint)].source_refs=[pair[0],independent]}],
    ['other hint facts',input=>{source(input,hint).context!.hint_meaning='Different claim'}],
    ['calendar access unavailable',input=>{source(input,hint).context!.calendar_state='unavailable'}],
    ['interval changed without moving the sources',input=>{
      Object.assign(source(input,hint).context!.overlap_interval as object,{start_at:'2027-01-02T03:04:00.000Z'})
    }],
    ['contradictory interval reply',input=>{
      const interval=source(input,hint).context!.overlap_interval as {this_pair:{own_response_status:string}[]}
      interval.this_pair[0].own_response_status='tentative'
    }],
    ['contradicted overlap',input=>{source(input,hint).context!.interval_evidence='no_current_overlap'}],
    ['missing original',input=>{delete input.handle_map[handle(input,pair[0])]}],
    // A NoAI or hidden source can still have a server-side handle but is no longer admitted.
    ['event excluded from packet',input=>{input.packet.sources=input.packet.sources.filter(row=>row!==source(input,pair[1]))}],
    ['hint excluded from packet',input=>{input.packet.sources=input.packet.sources.filter(row=>row!==source(input,hint))}],
  ]
  it.each(changes)('drops only the dependent matter on %s',(_label,change)=>{
    for(const scenario of scenarios.slice(0,2)){
      const {before,now,editorial}=fixture(scenario)
      change(now)
      const result=revalidateSystemC(before,now,editorial)
      expect(result.mattersDropped).toBe(1)
      expect(result.editorial.matters).toMatchObject([{matter_key:'other',source_refs:[handle(now,independent)]}])
    }
  })
})
