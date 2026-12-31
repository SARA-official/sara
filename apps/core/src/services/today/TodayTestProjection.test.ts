import {describe,it,expect} from 'vitest'
import {todaySavedTests,isTodayTest} from './TodayTestProjection'
const payload=(items:any[],test_items:any[]=[])=>({items,test_items,source_refs:[],limitations:[],collapsed_test_count:test_items.length})
describe('S07 stored test display inventory',()=>{
  it('uses Legacy grouping, retains complete display access and strips raw context',()=>{
    const rows=[{section:'tasks',payload:payload([],['a','b'].map(id=>({ref:'task:'+id,title:'TEST 10.78 grouped',is_test:true,status:'todo',source_refs:['task:'+id],decision_trace:'private',raw_headers:'private'})))}]
    const result=todaySavedTests(rows,{},true)
    expect(result.test_counts.tasks).toBe(1);expect(result.test_count).toBe(1)
    expect(result.test_items).toEqual([{section:'tasks',ref:'task:a',title:'TEST 10.78 grouped',source_refs:['task:a','task:b']}])
    expect(JSON.stringify(result)).not.toMatch(/decision_trace|raw_headers|private/)
  })
  it('keeps Test rows out of ordinary inventories and counts displayed hint occurrences by enabled type',()=>{
    const test={ref:'hint:x',type:'overlap',sentence:'TEST 10.78 overlap',is_test:true,source_refs:['calendar_event:a','calendar_event:b']}
    const rows=[{section:'important_mail',payload:{...payload([{ref:'message:ordinary',subject:'Ordinary',source_refs:['message:ordinary']}]),saved_hints:payload([],[test])}}]
    const enabled=todaySavedTests(rows,{overlap:true},true),disabled=todaySavedTests(rows,{overlap:false},true)
    expect(enabled.test_count).toBe(1);expect(enabled.test_counts.hints).toBe(1)
    expect(enabled.test_items.map(x=>x.ref)).toEqual(['hint:x']);expect(disabled.test_count).toBe(0)
    expect(enabled.test_count).toBe(enabled.test_items.length)
  })
  it('retains the complete opt-in inventory even when the ordinary saved display setting is hidden',()=>{
    const result=todaySavedTests([{section:'calendar',payload:{...payload([],[{ref:'calendar_event:test',title:'TEST 10.78 calendar',is_test:true,source_refs:['calendar_event:test'],start_at:'2026-11-09T15:00:00Z',end_at:'2026-11-09T16:00:00Z'}]),briefing_scope:{test_data:'hidden'}}}],{},false)
    expect(result.test_count).toBe(1);expect(result.test_items[0]).toMatchObject({ref:'calendar_event:test',start_at:'2026-11-09T15:00:00Z'})
  })
})

describe('N1 explicit info/background title markers',()=>{
  it('counts marker-only infos without changing or requiring source metadata',()=>{
    const infos=Array.from({length:4},(_,i)=>({id:'sara_info:'+i,kind:'info',title:'TEST 10.78 '+i,reason:'Stored reason',href:null,metadata:{}}))
    const ordinary={...infos[0],id:'sara_info:real',title:'Actual ordinary information'}
    const result=todaySavedTests([],{},false,[...infos,ordinary])
    expect(result.test_counts.attention).toBe(4);expect(result.test_count).toBe(4)
    expect(infos.every(isTodayTest)).toBe(true);expect(isTodayTest(ordinary)).toBe(false)
    expect(infos.every(item=>Object.keys(item.metadata).length===0)).toBe(true)
  })
  it('recognizes each independent background test signal and retains the exact count',()=>{
    const entries=[{ref:'a',title:'TEST 10.78 marker'},{ref:'b',title:'Recorded result',metadata:{origin:'acceptance'}},{ref:'c',title:'Recorded result',metadata:{legacy_test:true}}]
    const result=todaySavedTests([{section:'background',payload:payload(entries)}],{},false)
    expect(result.test_counts.background).toBe(3);expect(result.test_items.map(item=>item.ref)).toEqual(['a','b','c'])
  })
})
