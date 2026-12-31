import assert from 'node:assert/strict'
import {describe,it} from 'vitest'
import {projectTodayDone,todayDoneEntry} from './TodayDoneProjection'

const now=new Date('2026-11-09T22:30:00Z'),timeZone='Europe/Vienna'
const unit='atomic_unit:10000000-0000-4000-8000-000000000001'
const task='task:10000000-0000-4000-8000-000000000002'
const base={now,timeZone,background:[],completed:[],results:[]}
const background=(overrides:Record<string,any>={})=>({ref:'agent_session_step:a',title:'Mail versendet',href:'/emails?message=a',tool:'email_send',created_at:'2026-11-09T10:00:00Z',background_outcome:'executed',source_detail_state:'readable',source_refs:[task],...overrides})
const result=(overrides:Record<string,any>={})=>({id:'receipt',title:'Aufgabe abgeschlossen',severity:'success',entity_type:'task',entity_id:task.slice(5),created_at:'2026-11-09T11:00:00Z',metadata:{},...overrides})

describe('10.78 S-12 / N5 saved done projection',()=>{
  it('moves info and knowledge to history, preserving the complete assertion and exact references',()=>{
    const statement='Eine gespeicherte Aussage. '.repeat(40)
    const actual=projectTodayDone({...base,lastVisitAt:'2026-11-09T09:00:00Z',background:[background({title:'Info gesendet: Echter Infotitel',tool:'user_info_send'}),background({ref:'agent_session_step:b',title:'Wissen gemerkt: '+statement,tool:'knowledge_remember',source_refs:[unit],href:'/knowledge?unit='+unit.slice(12)})]})
    assert.equal(actual.done.length,0);assert.equal(actual.backgroundDoneCount,0);assert.equal(actual.history.length,2)
    assert.equal(actual.history[0]!.title,'Echter Infotitel');assert.equal(actual.history[1]!.title,'Wissenseintrag gespeichert')
    assert.equal(actual.history[1]!.statement,statement);assert.deepEqual(actual.history[1]!.source_refs,[unit]);assert.equal(actual.history[1]!.title_is_fallback,true)
    assert.ok(actual.history.every(item=>item.is_since_last_visit));assert.ok(actual.history.every(item=>!/^Info gesendet:|^Wissen gemerkt:/.test(item.title??'')))
    const named=projectTodayDone({...base,background:[background({tool:'knowledge_remember',object_title:'Gelesener Einheitentitel'})]})
    assert.equal(named.history[0]!.title,'Gelesener Einheitentitel');assert.equal(named.history[0]!.title_is_fallback,undefined)
  })
  it('retains executed background history without age expiry; withheld, TEST and prepared rows cannot become done',()=>{
    const actual=projectTodayDone({...base,background:[background(),background({ref:'prepared',background_outcome:'prepared'}),background({ref:'withheld',source_detail_state:'withheld',title:'Private'}),background({ref:'test',title:'TEST 10.78 2200'}),background({ref:'yesterday',source_refs:['task:10000000-0000-4000-8000-000000000003'],created_at:'2026-11-08T20:00:00Z'})]})
    assert.equal(actual.done.length,2);assert.equal(actual.todayDone.length,1);assert.equal(actual.withheld,1);assert.equal(actual.backgroundDoneCount,2);assert.ok(!JSON.stringify(actual).includes('Private'))
  })
  it('uses local calendar dates including midnight and DST, without an arbitrary row cap',()=>{
    const rows=Array.from({length:31},(_,i)=>background({ref:'step:'+i,source_refs:['task:'+String(i)],created_at:'2026-11-08T23:00:00Z'}))
    assert.equal(projectTodayDone({...base,background:rows}).done.length,31)
    assert.equal(projectTodayDone({...base,background:[background({created_at:'2026-11-09T23:00:00Z'})]}).todayDone.length,0)
    const autumn={...base,now:new Date('2026-10-25T22:00:00Z'),background:[background({created_at:'2026-10-24T22:00:00Z'}),background({ref:'end',source_refs:['task:10000000-0000-4000-8000-000000000003'],created_at:'2026-10-25T23:00:00Z'})]}
    assert.equal(projectTodayDone(autumn).done.length,2);assert.equal(projectTodayDone(autumn).todayDone.length,1)
  })
  it('merges only exact object references and retains every source and receipt reference',()=>{
    const actual=projectTodayDone({...base,background:[background()],completed:[{ref:task,title:'Aufgabe erledigt',completed_at:'2026-11-09T10:30:00Z',status:'done'}],results:[result()]})
    assert.equal(actual.done.length,1);assert.equal(actual.backgroundDoneCount,1)
    assert.deepEqual(new Set(actual.done[0]!.source_refs),new Set([task,'agent_session_step:a','notification:receipt']))
    assert.equal(actual.done[0]!.result.evidence_ref,'notification:receipt');assert.equal(todayDoneEntry(actual.done[0]!).section,'done')
    const distinct=projectTodayDone({...base,completed:[{ref:task,title:'Same',completed_at:'2026-11-09T10:00:00Z'},{ref:unit,title:'Same',completed_at:'2026-11-09T10:00:00Z'}]})
    assert.equal(distinct.done.length,2)
  })
  it('rejects cancelled, failed and partial result receipts even when another status says done',()=>{
    for(const metadata of [{status:'cancelled'},{outcome:'partial',status:'done'},{status:'partial',outcome:'done'},{partial:true},{status:'failed'}])assert.equal(projectTodayDone({...base,results:[result({metadata})]}).done.length,0)
    assert.equal(projectTodayDone({...base,results:[result({severity:'info'})]}).done.length,0)
    assert.equal(projectTodayDone({...base,results:[result({metadata:{is_test:true}})]}).done.length,0)
    assert.equal(projectTodayDone({...base,results:[result({body:'Gespeichertes Ergebnis'})]}).done[0]!.result.text,'Gespeichertes Ergebnis')
  })
  it('never treats an unknown visit or an equal timestamp as since the visit',()=>{
    const row=background({tool:'user_info_send',title:'Info gesendet: Objekt'})
    assert.equal(projectTodayDone({...base,background:[row]}).history[0]!.is_since_last_visit,false)
    assert.equal(projectTodayDone({...base,background:[row],lastVisitAt:row.created_at}).history[0]!.is_since_last_visit,false)
  })
  it('B excludes stop and non-business mutations, moves knowledge correction to history and requires task-done evidence',()=>{
    const rows=[background({tool:'my_background_work_stop',source_detail_state:'none'}),
      background({ref:'correction',tool:'knowledge_correct',source_detail_state:'none',title:'Arbeit erledigt · Details nicht verfügbar'}),
      background({ref:'note',tool:'note_create'}),background({ref:'task-open',tool:'task_create',object_status:'todo'}),
      background({ref:'task-unproven',tool:'task_update'}),
      background({ref:'task-done',tool:'task_status_move',object_status:'done'}),
      background({ref:'document',tool:'artifact_create',source_refs:['artifact_revision:document']})]
    const actual=projectTodayDone({...base,background:rows})
    assert.deepEqual(actual.done.map(item=>item.ref),['document','task-done'])
    assert.equal(actual.history.length,1);assert.equal(actual.history[0]!.kind,'knowledge')
    assert.equal(actual.history[0]!.title,'Wissenseintrag korrigiert');assert.equal(actual.history[0]!.tool,'knowledge_correct')
    assert.equal(actual.history[0]!.statement,undefined)
    assert.equal(actual.todayDone.length,2)
    assert.equal(projectTodayDone({...base,results:[result({metadata:{tool:'stop'}})]}).done.length,0)
  })

  it('C keeps admitted result source refs and source status; a readable partial/cancelled source is never done',()=>{
    const sourceRefs=['artifact_revision:source','artifact_instance:instance','asset:output']
    const ready=projectTodayDone({...base,results:[result({source_refs:sourceRefs,metadata:{source_status:'ready'},body:'Source summary'})]})
    assert.ok(sourceRefs.every(ref=>ready.done[0]!.source_refs.includes(ref)))
    assert.equal(ready.done[0]!.result.status,'ready');assert.equal(ready.done[0]!.result.text,'Source summary')
    for(const source_status of ['partial','cancelled','failed','running','waiting_for_user','unknown'])
      assert.equal(projectTodayDone({...base,results:[result({metadata:{status:'done',source_status}})]}).done.length,0)
  })

})
