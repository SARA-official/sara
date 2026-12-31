import {describe,it,expect} from 'vitest'
import {todayPreparedItemSchema,todayBriefItemSchema} from '@sara/contracts'
import {projectTodayPrepared,todayPreparedEntry} from './TodayPreparedProjection'
import type {BackgroundDeliveredDocument} from '../read-adapters/BackgroundWorkReadAdapter'
const row=(artifact_ref:string,revision_number:string,at='2026-11-06T10:00:00Z'):BackgroundDeliveredDocument=>({
  artifact_ref,revision_ref:artifact_ref+'-r'+revision_number,revision_number,revision_created_at:at,at,title:'Same source title',
  message_ref:'chat_message:'+artifact_ref+'-'+revision_number,href:'/chat?message='+artifact_ref+'-'+revision_number,
  source_refs:['artifact_instance:'+artifact_ref,'chat_thread:private','asset:'+artifact_ref+'-'+revision_number],
})
describe('10.78 N10 exact-object prepared inventory',()=>{
  it('uses exact artifact identity, latest revision ordinal and complete older detail; never title/run grouping',()=>{
    const old=row('art_one','2','2026-11-07T10:00:00Z'),latest=row('art_one','10','2026-11-06T10:00:00Z')
    const items=projectTodayPrepared([old,latest,{...latest,at:'2026-11-08T10:00:00Z'},row('art_two','1')])
    expect(items).toHaveLength(2)
    const one=items.find(item=>item.key==='art_one')!
    expect(one.revision_number).toBe('10');expect(one.at).toBe('2026-11-08T10:00:00Z')
    expect(one.older.map(item=>item.revision_number)).toEqual(['2'])
    expect(one.key_kind).toBe('artifact_instance.public_id');expect(one.matter_unknown).toBe(true)
    expect(todayPreparedItemSchema.parse(one)).toEqual(one)
    const shell=todayPreparedEntry(one)
    expect(shell.section).toBe('prep');expect(shell.basis.kind).toBe('unchecked')
    expect(shell.source_refs).toContain('asset:art_one-2');expect(shell.source_refs).toContain('asset:art_one-10')
    expect(todayBriefItemSchema.parse(shell)).toEqual(shell)
  })
  it('keeps all ages/objects reachable and excludes TEST inventory from ordinary cards',()=>{
    const records=Array.from({length:101},(_,i)=>row('art_'+i,'1','2026-01-01T00:00:00Z'))
    expect(projectTodayPrepared([...records,{...row('art_test','1'),title:'TEST 10.78 0010'}])).toHaveLength(101)
    expect(projectTodayPrepared([])).toEqual([])
    const testRows=[{...row('art_test','1'),title:'TEST 10.78 0010'},{...row('art_test','2'),title:'TEST 10.78 0010'}]
    expect(projectTodayPrepared(testRows,true)).toHaveLength(1)
    expect(projectTodayPrepared(testRows,true)[0]!.older).toHaveLength(1)
  })
})
