import { describe, expect, it } from 'vitest'
import type { TodayResponse, TodayDeferredPart } from '@sara/contracts'
import { initialTodayResponse, deferredTodayPart, TODAY_INITIAL_MAX_BYTES } from './TodayResponseDelivery'
const scope={tenantId:'tenant',userId:'owner'}
function fixture(): TodayResponse {
  return {
    page:{visiblePerSection:2,items:Array.from({length:12},(_,i)=>({ref:`mail:${i}`,section:i<6?'call':'prep',title:`Mail ${i} `+'ä'.repeat(6000)})),
      absence:{entry_count:20,days:[{entries:[{title:'absence '.repeat(30000)}]}]},
      atHand:{recent:Array.from({length:100},(_,i)=>({id:`recent:${i}`,title:'recent '.repeat(100)})),tasks:{total:1,items:[{ref:'task:real',title:'Preserved'}]}},
      prepared:[{ref:'artifact:one',older:[{title:'version '.repeat(10000)}]}],learned:[{id:'knowledge:one',text:'knowledge '.repeat(5000)}],work:[],background_history:[]},
    as_of:'2026-11-10T08:00:00Z',state:'ready',source_reads:0,test_count:10,test_counts:{tasks:10},
    test_items:[{ref:'task:test',title:'test inventory '.repeat(2000)}],parts:{today:{state:'ready',as_of:'2026-11-10T08:00:00Z',stale_since:null}},
  } as unknown as TodayResponse
}
function restore(full: TodayResponse) {
  const initial=initialTodayResponse(scope,full), merged=structuredClone(initial)
  for(const [part,entry] of Object.entries(initial.deferred!.parts)){
    const result=deferredTodayPart(scope,full,part as TodayDeferredPart,initial.deferred!.snapshot)
    const keys=entry.path.split('.'),key=keys.pop()!
    const parent=keys.reduce<any>((value,key)=>value[key],merged)
    parent[key]=result.value
  }
  delete merged.deferred
  return {initial,merged}
}
describe('Today stored response delivery',()=>{
  it('fits the UTF-8 initial budget and reassembles every original field losslessly',()=>{
    const full=fixture(),unchanged=structuredClone(full)
    const {initial,merged}=restore(full)
    expect(Buffer.byteLength(JSON.stringify(initial),'utf8')).toBeLessThanOrEqual(TODAY_INITIAL_MAX_BYTES)
    expect(initial.test_count).toBe(10)
    expect(initial.page.atHand.tasks).toEqual(full.page.atHand.tasks)
    expect(initial.deferred?.parts.absence.path).toBe('page.absence')
    expect(initial.deferred?.parts.recent).toMatchObject({item_count:100,initial_count:0})
    expect(initial.deferred?.parts.items).toMatchObject({item_count:12})
    expect(merged).toEqual(full)
    expect(full).toEqual(unchanged)
    expect(initial.source_reads).toBe(0)
  })
  it('never shortens oversized text: the exact complete item stays available afterwards',()=>{
    const full=fixture();full.page.items=[{section:'call',title:'🙂'.repeat(70000)}] as any
    const {initial,merged}=restore(full)
    expect(initial.page.items).toEqual([])
    expect(initial.deferred?.parts.items).toMatchObject({item_count:1,initial_count:0})
    expect(merged.page.items[0].title).toBe(full.page.items[0].title)
    expect(Buffer.byteLength(JSON.stringify(initial))).toBeLessThanOrEqual(TODAY_INITIAL_MAX_BYTES)
  })
  it('defers oversized done receipts and restores all their bytes without changing the saved page',()=>{
    const full=fixture();full.page.done=[{ref:'receipt:one',title:'Completed '.repeat(15000)}] as any
    const {initial,merged}=restore(full)
    expect(initial.page.done).toEqual([])
    expect(initial.deferred?.parts.done).toMatchObject({path:'page.done',item_count:1,initial_count:0})
    expect(Buffer.byteLength(JSON.stringify(initial))).toBeLessThanOrEqual(TODAY_INITIAL_MAX_BYTES)
    expect(merged).toEqual(full)
  })
  it('keeps delivering when non-deferrable metadata still exceeds the budget',()=>{
    const full=fixture();full.page.summary=['🙂'.repeat(30000)]
    const {initial,merged}=restore(full)
    expect(Buffer.byteLength(JSON.stringify(initial))).toBeGreaterThan(TODAY_INITIAL_MAX_BYTES)
    expect(initial.page.summary).toEqual(full.page.summary)
    expect(merged).toEqual(full)
  })
  it('rejects stale, foreign-actor and foreign-tenant snapshots before mixing their parts',()=>{
    const full=fixture(),initial=initialTodayResponse(scope,full),snapshot=initial.deferred!.snapshot
    expect(()=>deferredTodayPart({...scope,userId:'another'},full,'recent',snapshot)).toThrow('snapshot changed')
    expect(()=>deferredTodayPart({...scope,tenantId:'another'},full,'recent',snapshot)).toThrow('snapshot changed')
    const changed=structuredClone(full);changed.as_of='2026-11-10T08:01:00Z'
    expect(()=>deferredTodayPart(scope,changed,'absence',snapshot)).toThrow('snapshot changed')
  })
  it('keeps an empty pending read small without advertising nonexistent parts',()=>{
    const full={page:{items:[],atHand:{recent:[]},visiblePerSection:2,learned:[],work:[]},state:'pending',source_reads:0} as unknown as TodayResponse
    expect(initialTodayResponse(scope,full)).toEqual(full)
  })
})
