import {describe,it,expect} from 'vitest'
import {todayBriefLearnedSchema} from '@sara/contracts'
import {todayLearningCandidateIds,projectTodayLearnings} from './TodayLearningProjection'
const current='10000000-0000-4000-8000-000000000001'
const old='10000000-0000-4000-8000-000000000002'
const subjectId='20000000-0000-4000-8000-000000000001'
const row=(id:string,metadata:Record<string,unknown>)=>({id,summary:'Original Aussage',title:'Quelle',created_at:'2026-11-10T08:00:00Z',metadata})
describe('K3 atomic-only learned projection',()=>{
  it('excludes legacy, malformed identity, digest and avatar rows before canonical admission',()=>{
    const items=[row('legacy',{}),row('bad',{atomic_unit_id:'not-a-unit'}),
      row('digest',{atomic_unit_id:current,record_type:'asset_digest'}),row('avatar',{atomic_unit_id:current,record_type:'hat_rollup'}),
      row('fact',{atomic_unit_id:current,record_type:'fact',primary_entity_type:'legacy_proxy',primary_entity_id:'wrong-proxy',language:'de'})]
    expect(todayLearningCandidateIds(items)).toEqual([current])
    const result=projectTodayLearnings(items,new Map([[current,{activated:true}]]),new Map([[current,{object_type:'contact',object_id:subjectId}]]))
    expect(result.learned).toHaveLength(1)
    expect(result.learned[0]).toMatchObject({id:'fact',unit_id:current,source_ref:`atomic_unit:${current}`,text:'Original Aussage',
      metadata:{record_type:'fact',primary_entity_type:'contact',primary_entity_id:subjectId,language:'de',content_source:'atomic'}})
  })
  it('retains null subject fields when absent rather than substituting a legacy proxy',()=>{
    const result=projectTodayLearnings([row('no-subject',{atomic_unit_id:current,primary_entity_type:'contact',primary_entity_id:'wrong-proxy'})],new Map([[current,{activated:true}]]))
    const saved=todayBriefLearnedSchema.parse(JSON.parse(JSON.stringify(result.learned[0])))
    expect(saved).toMatchObject({unit_id:current,metadata:{primary_entity_id:null,primary_entity_type:null}})
  })
  it('never presents retracted/superseded/event-only or unreadable units as current',()=>{
    const items=[row('current',{atomic_unit_id:current}),row('retired',{atomic_unit_id:old})]
    expect(projectTodayLearnings(items,new Map([[current,{activated:true}],[old,{activated:false}]])).learned.map(row=>row.unit_id)).toEqual([current])
    expect(projectTodayLearnings(items,new Map()).learned).toEqual([])
  })
  it('has an explicit authoritative zero for an entirely legacy saved inventory',()=>{
    const result=projectTodayLearnings([row('legacy',{record_type:'contact_latest_status'}),row('digest',{record_type:'task_rollup'})],new Map())
    expect(result.learned).toEqual([])
    expect(result.learningRefs).toEqual([])
    expect(result.learningCounts).toMatchObject({returned_count:2,admitted_count:0,excluded_legacy_count:2})
  })
})
