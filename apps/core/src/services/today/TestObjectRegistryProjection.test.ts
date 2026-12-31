import {beforeEach,describe,expect,it,vi} from 'vitest'
const markers=vi.hoisted(()=>({rows:new Map<string,string>(),load:vi.fn()}))
vi.mock('../TestObjectMarkerService',()=>({
  canonicalTestObjectRef:(ref:string)=>ref.replace(/^task_board:/,'board:').replace(/^user_notification:/,'notification:'),
  loadTestObjectMarkers:markers.load,
}))
import {markSavedTestObjectTree,projectRegistryTodayPage,savedTestObjectRefs,pruneSavedTodayArtifact} from './TestObjectRegistryProjection'
const db={} as any,tenant='00000000-0000-4000-8000-000000000001',reason='reviewed pattern-era test candidate'
beforeEach(()=>{markers.rows.clear();markers.load.mockReset().mockImplementation(async()=>markers.rows)})
describe('saved test registry projection',()=>{
  it('uses exact identities in one tenant batch, never shared titles',async()=>{
    markers.rows.set('task:a',reason)
    const original={items:[{ref:'task:a',title:'A normal name'},{ref:'task:b',title:'A normal name'}],test_items:[]}
    const result=await markSavedTestObjectTree(db,tenant,original)
    expect(result.items).toEqual([expect.objectContaining({ref:'task:b',is_test:false})])
    expect(result.test_items).toEqual([expect.objectContaining({ref:'task:a',is_test:true,test_marker_reason:reason})])
    expect(original.items).toHaveLength(2)
    expect(markers.load).toHaveBeenCalledOnce()
    expect(markers.load.mock.calls[0][1]).toBe(tenant)
  })
  it('unmark restores a stored registry row without rewriting titles',async()=>{
    markers.rows.set('task:a',reason)
    const marked=await markSavedTestObjectTree(db,tenant,{items:[{ref:'task:a',title:'A normal name'}],test_items:[]})
    markers.rows.clear()
    const restored=await markSavedTestObjectTree(db,tenant,marked)
    expect(restored.items).toEqual([expect.objectContaining({ref:'task:a',title:'A normal name',is_test:false})])
    expect(restored.items[0]).not.toHaveProperty('test_marker_reason')
    expect(restored.test_items).toEqual([])
  })
  it('does not retain an old pattern-only saved flag as authority',async()=>{
    const result=await markSavedTestObjectTree(db,tenant,{items:[],test_items:[{ref:'task:a',title:'QA-Freigabe Q3',is_test:true}]})
    expect(result.items).toEqual([expect.objectContaining({ref:'task:a',is_test:false})])
    expect(result.test_items).toEqual([])
  })
  it('keeps explicit TEST and authenticated acceptance independently of the registry',async()=>{
    const result=await markSavedTestObjectTree(db,tenant,{items:[{ref:'task:a',title:'TEST example'},{ref:'task:b',title:'Normal',metadata:{origin:'acceptance'}}],test_items:[]})
    expect(result.items).toEqual([])
    expect(result.test_items).toHaveLength(2)
  })
  it('removes marked rows from the cached Today page and retains reason inventory',async()=>{
    markers.rows.set('task:a',reason)
    const saved=await markSavedTestObjectTree(db,tenant,{items:[],atHand:{tasks:{total:2,items:[{ref:'task:a',id:'a',title:'A normal name'},{ref:'task:b',id:'b',title:'Another task'}]}}})
    const projected=projectRegistryTodayPage(saved)
    expect(projected.page.atHand.tasks.items).toEqual([expect.objectContaining({ref:'task:b'})])
    expect(projected.page.atHand.tasks.total).toBe(1)
    expect(projected.tests).toEqual([expect.objectContaining({ref:'task:a',test_marker_reason:reason})])
  })
  it('preserves unmaterialized population counts and real rows in mixed summaries',async()=>{
    markers.rows.set('task:a',reason)
    const saved=await markSavedTestObjectTree(db,tenant,{items:[],atHand:{tasks:{total:50,has_more:true,items:[{ref:'task:a',title:'A normal name'},{ref:'task:b',title:'Other'}]}},
      hints:[{ref:'hint:mixed',title:'Two source summary',source_refs:['task:a','task:b']}]})
    const projected=projectRegistryTodayPage(saved)
    expect(projected.page.atHand.tasks.total).toBe(49)
    expect(projected.page.atHand.tasks.has_more).toBe(true)
    expect(projected.page.hints).toHaveLength(1)
  })
  it('clears a prior registry-derived metadata flag when the row is unmarked',async()=>{
    const restored=await markSavedTestObjectTree(db,tenant,{items:[] as Record<string,any>[],test_items:[{ref:'notification:x',title:'Normal',is_test:true,test_marker_reason:reason,
      metadata:{is_test:true,test_marker_reason:reason}}]})
    expect(restored.items[0].is_test).toBe(false)
    expect(restored.items[0].metadata.is_test).toBe(false)
    expect(restored.items[0]).not.toHaveProperty('test_marker_reason')
  })
  it('retains withheld test coverage counts beyond materialized rows',async()=>{
    const result=await markSavedTestObjectTree(db,tenant,{items:[],test_items:[{ref:'task:a',title:'TEST explicit',is_test:true}],collapsed_test_count:4})
    expect(result.collapsed_test_count).toBe(4)
  })
  it('uses native source plus id as identity but never an untyped UUID alone',async()=>{
    markers.rows.set('task:a',reason)
    const marked=await markSavedTestObjectTree(db,tenant,{updates:[{id:'a',source:'task',title:'Normal'},
      {id:'a',title:'Normal'},{id:'run',source_entity_type:'task',source_entity_id:'a',title:'Normal'}]})
    expect(marked.updates[0]).toMatchObject({is_test:true,test_marker_reason:reason})
    expect(marked.updates[1]).not.toHaveProperty('is_test')
    expect(marked.updates[2]).toMatchObject({is_test:true,test_marker_reason:reason})
  })
  it('recognizes explicit stored notification provenance but never guesses raw UUIDs',()=>{
    expect(savedTestObjectRefs({id:'raw-uuid',title:'A name'})).toEqual([])
    expect(savedTestObjectRefs({id:'sara_info:a',metadata:{notification_id:'a'}})).toEqual(['notification:a'])
  })
  it('hides retained N10 prepared records and their previously stored shells by exact public identity',async()=>{
    markers.rows.set('artifact:art_exact123',reason)
    const cache={items:[{id:'prepared:art_exact123',ref:'artifact_revision:revision',title:'Normal document'}],
      prepared:[{artifact_ref:'art_exact123',ref:'artifact_revision:revision',title:'Normal document'}]}
    const marked=await markSavedTestObjectTree(db,tenant,cache)
    const hidden=projectRegistryTodayPage(marked)
    expect(hidden.page.items).toEqual([]);expect(hidden.page.prepared).toEqual([])
    markers.rows.clear()
    const unmarked=projectRegistryTodayPage(await markSavedTestObjectTree(db,tenant,marked))
    expect(unmarked.page.items).toHaveLength(1);expect(unmarked.page.prepared).toHaveLength(1)
    expect(savedTestObjectRefs({id:'untyped-art_exact123',title:'Normal'})).toEqual([])
  })

  it('retains inherited reasons for custom/board-bound identities and restores them when the resolver unmarks',async()=>{
    const inherited='Board "TEST fixtures": 10.78 K4 / 5.64'
    markers.rows.set('custom_entity_record:record',inherited)
    markers.rows.set('board_record:board:object',inherited)
    const cache={items:[{source_entity_type:'custom_entity_record',source_entity_id:'record',title:'Normal record'},
      {ref:'board_record:board:object',title:'Normal member'},{ref:'contact:real',title:'Real contact'}],test_items:[]}
    const marked=await markSavedTestObjectTree(db,tenant,cache)
    expect(marked.items).toHaveLength(1)
    expect(marked.items[0]).toMatchObject({ref:'contact:real',is_test:false})
    expect(marked.test_items).toHaveLength(2)
    expect(marked.test_items.every((item:any)=>item.test_marker_reason===inherited)).toBe(true)
    markers.rows.clear()
    const restored=await markSavedTestObjectTree(db,tenant,marked)
    expect(restored.items).toHaveLength(3)
    expect(restored.test_items).toEqual([])
  })

  it('uses the actual UUID registry key already carried by cached N10 sources, without mapping public ids',async()=>{
    const instance='10000000-0000-4000-8000-000000000001'
    markers.rows.set('artifact:'+instance,reason)
    const cached={items:[{id:'prepared:art_public123',ref:'artifact_revision:revision',title:'Normal document',source_refs:['artifact_instance:'+instance]}],
      prepared:[{artifact_ref:'art_public123',ref:'artifact_revision:revision',title:'Normal document',source_refs:['artifact_instance:'+instance]}]}
    const hidden=projectRegistryTodayPage(await markSavedTestObjectTree(db,tenant,cached))
    expect(hidden.page.items).toEqual([]);expect(hidden.page.prepared).toEqual([])
  })

})


describe('retired artifact saved Today projection',()=>{
  const instance='artifact_instance:10000000-0000-4000-8000-000000000001'
  const revision='artifact_revision:10000000-0000-4000-8000-000000000002'
  const receipt='notification:10000000-0000-4000-8000-000000000003'
  const task='task:10000000-0000-4000-8000-000000000004'
  const source_refs=[instance,revision,'chat_thread:shared']
  const artifact={id:'prepared:art_known',ref:revision,title:'Retired title',section:'prep',source_refs}
  const real={id:task,ref:task,title:'Retired title',section:'call',source_refs:[task],paragraphs:[instance],sources:[{ref:revision,kind:'file',name:'Old document',meta:''},{ref:task,kind:'task',name:'Real task',meta:''}],source_resolution:{requested_count:2,resolved_count:2,unresolved_count:0,unsupported_count:0}}
  const done={ref:receipt,object_ref:revision,title:'Retired title',source:'result.ready',source_refs,at:'2026-11-10T08:00:00Z'}
  const entry=(ref:string,section:string,refs:string[]=[])=>({ref,section,title:ref===task?'Real task':'Retired title',source_refs:refs,at:'2026-11-10T08:00:00Z',href:null})
  function saved(){return {items:[],source_refs:[...source_refs,task,receipt],test_items:[{section:'result_ready',ref:receipt,title:'TEST old result',source_refs}],collapsed_test_count:5,
    today:{test_counts:{result_ready:4,calendar:1},source_counts:{page:{as_of:'2026-11-10T09:00:00Z',counts:{prep:1,call:1,done:1}},result_ready:{receipt_count:7},bell:{unread_count:11}},
      page:{items:[artifact,real,{id:'done:'+receipt,ref:revision,title:'Done title',section:'done',source_refs}],prepared:[{...artifact,older:[{ref:revision,title:'Earlier retired title'}]}],
        done:[done],work:[],background_history:[],atHand:{tasks:{total:20,items:[{id:task,ref:task,title:'Real task'}]},resume:{title:'Continue real task',summary:'Unchanged',prepared:'',stamp:''}},
        evening:{done_count:2,groups:[{label:'Today done',rows:[{ref:receipt,text:'Retired title'},{ref:task,text:'Real task'}]}]},
        absence:{last_visit_at:'2026-11-01T00:00:00Z',days_since:9,show:true,complete:true,limitations:[],entry_count:3,since_count:2,
          days:[{day:'2026-11-10',counts:{done:1,call:1},top_refs:[{section:'done',ref:receipt},{section:'call',ref:task}],entries:[entry(receipt,'done'),entry(task,'call')]}],other_entries:[entry(revision,'prep',source_refs)]}}}}}
  it('removes every exact artifact copy and derived receipt row, preserving unrelated saved data and counts',()=>{
    const original=saved(),snapshot=JSON.stringify(original)
    const result=pruneSavedTodayArtifact(original,[instance,revision]),page=result.payload.today.page
    expect(result.changed).toBe(true);expect(result.removed_refs).toContain(receipt)
    expect(page.items).toHaveLength(1);expect(page.items[0].title).toBe('Retired title')
    expect(page.items[0].sources).toEqual([real.sources[1]])
    expect(page.items[0].paragraphs).toEqual([instance])
    expect(page.items[0].source_resolution).toEqual({requested_count:1,resolved_count:1,unresolved_count:0,unsupported_count:0})
    expect(page.prepared).toEqual([]);expect(page.done).toEqual([])
    expect(page.evening).toEqual({done_count:1,groups:[{label:'Today done',rows:[{ref:task,text:'Real task'}]}]})
    expect(page.counts).toEqual({call:1,fix:0,prep:0,know:0,done:0,work:0,tasks_open:20})
    expect(result.payload.today.source_counts.page.counts).toEqual(page.counts)
    expect(result.payload.today.source_counts.result_ready).toEqual({receipt_count:7})
    expect(result.payload.today.source_counts.bell).toEqual({unread_count:11})
    expect(page.absence).toMatchObject({entry_count:1,since_count:1,other_entries:[],days:[{day:'2026-11-10',counts:{call:1},top_refs:[{section:'call',ref:task}],entries:[entry(task,'call')]}]})
    expect(result.payload.test_items).toEqual([]);expect(result.payload.today.test_counts).toEqual({result_ready:3,calendar:1});expect(result.payload.collapsed_test_count).toBe(4)
    expect(result.payload.source_refs).toEqual(['chat_thread:shared',task])
    expect(JSON.stringify(original)).toBe(snapshot)
  })
  it('does not infer an artifact identity from a title, href, raw UUID or prefix match',()=>{
    const original=saved(),unchanged=pruneSavedTodayArtifact(original,[instance+'0',revision+'0'])
    expect(unchanged.changed).toBe(false);expect(unchanged.payload).toBe(original)
    expect(unchanged.removed_refs).toEqual([])
    const noIdentity={today:{page:{items:[{id:'raw',title:revision,href:'/artifact/'+revision,source_refs:[instance+'0']}]}}}
    expect(pruneSavedTodayArtifact(noIdentity,[instance,revision]).changed).toBe(false)
  })
  it('empties only a directly bound mandatory resume shell, and keeps unrelated aggregates',()=>{
    const original=saved();original.today.page.atHand.resume={ref:revision,title:'Retired resume',summary:'Private',prepared:'Prepared title',stamp:''} as any
    const result=pruneSavedTodayArtifact(original,[instance,revision])
    expect(result.payload.today.page.atHand.resume).toEqual({title:'',summary:'',prepared:'',stamp:''})
    expect(result.payload.today.page.atHand.tasks.total).toBe(20)
    expect(result.payload.today.page.absence.days[0].entries[0].ref).toBe(task)
  })
})
