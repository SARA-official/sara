import {describe,expect,it} from 'vitest'
import {lagebildModelView,LAGEBILD_REUSE_POLICY} from './lagebildModelView'
const data=(items:any[],test_items:any[]=[])=>({items,test_items,collapsed_test_count:test_items.length,limitations:[],source_refs:[]})
function snapshot() {
  const calendar=Array.from({length:26},(_,i)=>({title:`Termin ${i}`,ref:`calendar_event:${i}`,days:['2026-10-28'],
    start_at:'2026-10-28T09:00:00Z',end_at:'2026-10-28T10:00:00Z',hint_meaning:i<5?'appointment':'unknown',
    participants:Array.from({length:7},(_,i)=>({emailAddress:{name:`Person ${i}`,address:'private@example.test'}})),
    meaning_context:{description:'x'.repeat(2300)},decision_trace:['trace'.repeat(300)],calendar_name:'Arbeit'}))
  return {horizon_days:7,fringe_day:8,starters:[{text:'not for model'}],hints:data([{type:'overlap',sentence:'Zwei Termine',source_refs:['calendar_event:0']}]),
    configuration:{horizon_days:7,sections:{calendar:true,tasks:false},sources:{calendars:null},prompts:{secret:'never'}},
    sections:[{section:'calendar',as_of:'2026-10-26T16:00:00Z',state:'ready',data:{...data(calendar),from_day:'2026-10-26',through_day:'2026-11-02',time_zone:'Europe/Vienna'}},
      {section:'important_mail',state:'ready',data:{...data(Array.from({length:4},(_,i)=>({ref:`email:${i}`,subject:`Mail ${i}`,from_display_name:'Anna',received_at:'2026-10-26T16:00:00Z',qualification:'x'.repeat(4000)})),
        Array.from({length:13},()=>({subject:'TEST PRIVATE CONTENT',body:'x'.repeat(3800)}))),excluded_items:['for inspection only'],saved_hints:{trace:'private'}}}]}
}
describe('compact Lagebild allow-list',()=>{
  it('projects separate gate bands and the mail assessment with a local deadline',()=>{
    const assessment = {
      status:'complete',important:true,urgent:false,reason:'A decision is needed.',needs_decision:true,
      due_at:'2026-10-26T14:00:00Z',decision_question:'Not in the model view',
    }
    const snapshot = {sections:[{section:'important_mail',state:'ready',data:data([
      {ref:'email_message:complete',classification:{band:'high'},urgency:{band:'low'},assessment},
      {ref:'email_message:legacy'},
    ])}]}
    const table = lagebildModelView(snapshot, new Date('2026-10-26T08:00:00Z')).sections[0].data.items
    const fields = ['gate_importance','gate_urgency','mail_assessment']
    expect(table.rows.map((row: unknown[]) => fields.map(field => row[table.columns.indexOf(field)]))).toEqual([
      ['high','low',{status:'complete',important:true,urgent:false,reason:'A decision is needed.',
        needs_decision:true,due_at_local:'2026-10-26 15:00'}],
      [null,null,null],
    ])
  })

  it('keeps 26 calendar rows and 4 mail groups below 48 KiB; 13 test mails are counts only',()=>{
    const original=snapshot(),before=JSON.stringify(original),view=lagebildModelView(original, new Date('2026-10-26T08:00:00Z')),json=JSON.stringify(view)
    expect(Buffer.byteLength(json)).toBeLessThanOrEqual(48*1024)
    expect(view.sections[0].data.items.rows).toHaveLength(26)
    expect(view.sections[1].data.items.rows).toHaveLength(4)
    expect(view.counts.important_mail.collapsed_test_count).toBe(13)
    for(const forbidden of ['test_items','TEST PRIVATE CONTENT','decision_trace','meaning_context','saved_hints','excluded_items','qualification','starters','private@example.test','prompts'])expect(json).not.toContain(forbidden)
    expect(JSON.stringify(original)).toBe(before)
    expect(view.source_ref_index).toContain('calendar_event:0')
    expect(view.calendar_counts_by_day).toEqual([{day:'2026-10-28',listed_entries:26,by_meaning:{appointment:5,unknown:21}}])
  })
  it('projects today with linked preparation and keeps the model view within 48 KiB',()=>{
    const original:any=snapshot()
    const calendar=original.sections[0].data
    calendar.items.push(...Array.from({length:12},(_,i)=>({title:`Today ${i}`,ref:`calendar_event:today${i}`,
      source_refs:[`calendar_event:today${i}`],days:['2026-10-26'],start_at:'2026-10-26T10:05:00Z',
      end_at:'2026-10-26T11:00:00Z',participants:Array.from({length:5},(_,n)=>({name:`Person ${n}`})),
      open_points:['Prepare','Review','Follow up']})))
    calendar.items.push({title:'Test',is_test:true,days:['2026-10-26']},{title:'Marker',hint_meaning:'calendar_marker',days:['2026-10-26']})
    const [linkedMail, ...otherPreparation] = Array.from({length:11},(_,i)=>({ref:`email:today${i}`,subject:`Preparation ${i}`,
      from_display_name:'Anna',received_at:'2026-10-26T07:00:00Z',reply_state:'no_reply_detected',related_event_refs:[`calendar_event:today${i}`]}))
    const mailLabels = ['spam', 'quarantine']
    original.sections[1].data.items.push({
      ...linkedMail, mail_labels:mailLabels, display_group_kind:'mail_thread',
      source_variants:[
        {...linkedMail, mail_labels:mailLabels},
        {ref:'email:earlier', subject:'Earlier preparation', received_at:'2026-10-26T06:00:00Z', mail_labels:[]},
      ],
    }, ...otherPreparation)
    const view=lagebildModelView(original,new Date('2026-10-26T08:00:00Z'))
    expect(Buffer.byteLength(JSON.stringify(view))).toBeLessThanOrEqual(48*1024)
    expect(view.today.events).toHaveLength(12)
    expect(view.today.events[0]).toMatchObject({starts_in_minutes:125,starts_in:'in 2 Std. 5 Min.',open_points:['Prepare','Review'],open_points_more:1,
      mail:{subject:'Preparation 0',reply_state:'no_reply_detected',mail_labels:mailLabels}})
    const mailTable = view.sections[1].data.items
    const labelledRow = mailTable.rows.find((row: any[]) => row[mailTable.columns.indexOf('subject')] === linkedMail.subject)
    expect(labelledRow?.[mailTable.columns.indexOf('mail_labels')]).toEqual(mailLabels)
    expect(labelledRow?.[mailTable.columns.indexOf('source_variants')]).toMatchObject([
      {subject:linkedMail.subject, mail_labels:mailLabels},
      {subject:'Earlier preparation', mail_labels:[]},
    ])
    expect(view.today.events[0].time_line).toBe(`${view.today.events[0].time_range_local} (in 2 Std. 5 Min.)`)
    expect(LAGEBILD_REUSE_POLICY.startsWith('TODAY FIRST')).toBe(true)
    expect(view.today.events[11].mail).toBeNull()
    expect(view.today.omitted_events).toBe(0)
    expect(view.sections[0].data.items.rows).toHaveLength(26)
    expect(view.calendar_counts_by_day.find((entry:any)=>entry.day==='2026-10-26').listed_entries).toBe(14)
  })
  it('retains ordered local ranges across DST and participant names capped with an explicit count',()=>{
    const original=snapshot();original.sections[0].data.items[0].start_at='2026-10-24T08:00:00Z';original.sections[0].data.items[0].end_at='2026-10-24T09:00:00Z'
    const table=lagebildModelView(original, new Date('2026-10-26T08:00:00Z')).sections[0].data.items
    const cell=(row:number,key:string)=>table.rows[row][table.columns.indexOf(key)]
    expect(cell(0,'time_range_local')).toBe('2026-10-24 10:00–11:00')
    expect(cell(1,'time_range_local')).toBe('2026-10-28 10:00–11:00')
    expect(cell(0,'participants')).toEqual(['Person 0','Person 1','Person 2','Person 3','Person 4','+2'])
  })
  it('keeps unknown task states unknown and review in Prüfung without inventing open work',()=>{
    const snapshot={hints:null,sections:[{section:'tasks',data:data([
      {title:'Unbekannt'}, {title:'Neuer Status',status:'future_status'}, {title:'Prüfen',status:'review'},
    ])}]}
    const table=lagebildModelView(snapshot, new Date('2026-10-26T08:00:00Z')).sections[0].data.items
    expect(table.rows.map((row:any[])=>row[table.columns.indexOf('status')])).toEqual(['unbekannt','unbekannt','in Prüfung'])
  })
  it('does not pass newly added payload or nested item fields into the model',()=>{
    const original:any=snapshot();original.sections[0].data.future={secret:'FORBIDDEN'};original.sections[0].data.items[0].future={secret:'FORBIDDEN'}
    expect(JSON.stringify(lagebildModelView(original, new Date('2026-10-26T08:00:00Z')))).not.toContain('FORBIDDEN')
  })
})
