import {describe,it,expect} from 'vitest'
import {todayEntrySourceRefs,projectTodayEntrySources,todaySourceMeta} from './TodaySourceProjection'
import type {TodayBriefItem} from '@sara/contracts'
const task='task:10000000-0000-4000-8000-000000000001',mail='email_message:10000000-0000-4000-8000-000000000002'
const card=(source_refs:string[]):TodayBriefItem=>({id:'card',title:'Stored title',section:'call',mark:{kind:'icon',source:'task',name:'Stored title'},paragraphs:[],basis:{kind:'unchecked'},actions:[],sources:[],source_refs})
describe('Saved source list',()=>{
  it('keeps exact refs and variants, while names come only from admitted rows',()=>{
    const item={...card([task,task,mail,'notification:unknown']),source_entries:[card([task])]}
    expect(todayEntrySourceRefs([item])).toEqual([task,mail,'notification:unknown'])
    const result=projectTodayEntrySources([item],[{ref:task,kind:'task',name:'Actual task',meta:'',meta_at:null}], 'de','Europe/Vienna')[0]!
    expect(result.sources.map(source=>source.name)).toEqual(['Actual task'])
    expect(result.source_resolution).toEqual({requested_count:3,resolved_count:1,unresolved_count:2,unsupported_count:1})
    expect(result.source_refs).toEqual(item.source_refs)
    expect(result.source_entries![0]!.sources[0]!.name).toBe('Actual task')
  })
  it('never replaces a missing/denied name with an id or displays UUIDs embedded in source text',()=>{
    const ref=task.slice(5)
    for(const name of [null,'','  ',ref,'Actual '+ref])expect(projectTodayEntrySources([card([task])],[{ref:task,kind:'task',name,meta:'',meta_at:null}],'de','Europe/Vienna')[0]!.sources).toEqual([])
    expect(projectTodayEntrySources([card([mail])],[{ref:mail,kind:'email',name:'Subject',meta:ref,meta_at:null}],'de','Europe/Vienna')[0]!.sources).toEqual([])
  })
  it('formats source times from saved scalars for each locale, preserving an all-day date',()=>{
    expect(todaySourceMeta({meta_text:'Sender',meta_at:'2026-11-09T12:00:00Z'},'de','Europe/Vienna')).toContain('Sender')
    expect(todaySourceMeta({meta_at:'2026-11-09'},'en','America/Los_Angeles')).toBe('Nov 9, 2026')
    expect(todaySourceMeta({},'de','Europe/Vienna')).toBe('')
  })
})
