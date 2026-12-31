import {describe,it,expect} from 'vitest'
import {Kysely,PostgresDialect} from 'kysely'
import {applyTestObjectMarkers,loadTestObjectMarkers} from './TestObjectMarkerService'
import {isTestMarker} from './lagebild/semantics'

const a='00000000-0000-4000-8000-000000000001',b='81d0c5d3-fd55-4670-a4b7-6a6491dcac54'
function fixture() {
  const records=[{tenant_id:a,object_ref:'task:one',reason:'review A'},{tenant_id:b,object_ref:'task:one',reason:'review B'}]
  const calls:Array<{sql:string;parameters:unknown[]}>=[]
  const client={release(){},async query(text:string,parameters:unknown[]) {
    calls.push({sql:text,parameters})
    const rows=records.filter(row=>row.tenant_id===parameters[0] && (parameters[1] as string[]).includes(row.object_ref))
    return {rows,rowCount:rows.length,command:'SELECT'}
  }}
  const db=new Kysely<any>({dialect:new PostgresDialect({pool:{async connect(){return client},async end(){}} as any})})
  return {db,records,calls}
}
describe('explicit reversible test registry',()=> {
  it('uses only explicit prefix, calendar or exact registry identity',()=>{
    const registry=new Map([['task:one','review']])
    expect(isTestMarker('T1234 Angebot')).toBe(false)
    expect(isTestMarker('QA-Freigabe Q3')).toBe(false)
    expect(isTestMarker('TEST Angebot')).toBe(true)
    expect(isTestMarker('Angebot','SARA-Test')).toBe(true)
    expect(isTestMarker('Angebot',undefined,{objectRef:'task:one',registry})).toBe(true)
    expect(isTestMarker('Angebot',undefined,{objectRef:'task:two',registry})).toBe(false)
  })
  it('batches exact refs and binds tenant explicitly, preserving all rows',async()=>{
    const {db,calls}=fixture()
    const rows=await applyTestObjectMarkers(db,a,[{ref:'task:one',title:'Angebot'},{ref:'task:two',title:'Angebot'}])
    expect(calls).toHaveLength(1)
    expect(calls[0].parameters).toEqual([a,['task:one','task:two']])
    expect(calls[0].sql).toContain('tenant_id=')
    expect(rows.map(row=>row.is_test)).toEqual([true,false])
    expect(rows[0].test_marker_reason).toBe('review A')
    await db.destroy()
  })
  it('does not reuse another tenants marker for the same object',async()=>{
    const {db}=fixture()
    expect((await loadTestObjectMarkers(db,a,['task:one'])).get('task:one')).toBe('review A')
    expect((await loadTestObjectMarkers(db,b,['task:one'])).get('task:one')).toBe('review B')
    await db.destroy()
  })
  it('unmark is effective on the next read without a restart',async()=>{
    const {db,records}=fixture()
    const [marked]=await applyTestObjectMarkers(db,a,[{ref:'task:one',title:'Angebot'}])
    records.splice(0,1)
    const [unmarked]=await applyTestObjectMarkers(db,a,[marked])
    expect(unmarked.is_test).toBe(false)
    expect(unmarked.test_marker_reason).toBeUndefined()
    await db.destroy()
  })
  it('retains independent explicit provenance after unmark',async()=>{
    const {db}=fixture()
    const rows=await applyTestObjectMarkers(db,a,[{ref:'task:two',title:'TEST Prüfung',is_test:true,test_marker_reason:'removed'},
      {ref:'task:three',title:'Normal',metadata:{origin:'acceptance'},is_test:true,test_marker_reason:'removed'}])
    expect(rows.every(row=>row.is_test)).toBe(true)
    await db.destroy()
  })
  it('does not query an empty batch',async()=>{
    const {db,calls}=fixture()
    expect(await applyTestObjectMarkers(db,a,[])).toEqual([])
    expect(calls).toHaveLength(0)
    await db.destroy()
  })
  it('applies inherited board reasons and removes them on the next resolved read without renaming data',async()=>{
    const {db,records}=fixture()
    const reason='Board "TEST fixtures": 10.78 K4 / 5.64'
    records.push({tenant_id:a,object_ref:'task:two',reason})
    const [marked,real]=await applyTestObjectMarkers(db,a,[{ref:'task:two',title:'Normal name'},{ref:'task:three',title:'Real work'}])
    expect(marked).toMatchObject({title:'Normal name',is_test:true,test_marker_reason:reason})
    expect(real).toMatchObject({title:'Real work',is_test:false})
    records.pop()
    const [restored]=await applyTestObjectMarkers(db,a,[marked])
    expect(restored).toMatchObject({title:'Normal name',is_test:false})
    expect(restored).not.toHaveProperty('test_marker_reason')
    await db.destroy()
  })

})
