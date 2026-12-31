import { describe, expect, it } from 'vitest'
import { projectSavedCalendar,projectTodayCalendarApiEvents } from './TodayCalendarProjection'

const unknownContext = {source:{provider:null,account_id:null,account_label:null,account_email:null,calendar_id:null,calendar_name:null,provider_calendar_id:null},own_response_status:'unknown' as const,own_response_changed_at:null}

const zone = 'Europe/Vienna'
const now = new Date('2026-11-09T17:00:00.000Z')
const base = {
  time_zone: zone,
  from_day: '2026-11-09',
  through_day: '2026-11-16',
}

describe('S-08 saved Today calendar projection', () => {
  it('uses saved event refs and user-zone minutes, keeps all-day bounds, and marks only ended events done', () => {
    const result = projectSavedCalendar({
      ...base,
      items: [
        {
          ref: 'calendar_event:past', source_refs: ['calendar_event:past'], title: 'Past appointment',
          start_at: '2026-11-09T15:00:00.000Z', end_at: '2026-11-09T16:00:00.000Z',
          is_all_day: false, days: ['2026-11-09'],
        },
        {
          ref: 'calendar_event:future', title: 'Later appointment',
          start_at: '2026-11-09T18:00:00.000Z', end_at: '2026-11-09T19:00:00.000Z',
          is_all_day: false, days: ['2026-11-09'],
        },
        {
          ref: 'calendar_event:all-day', title: 'All day', start_date: '2026-11-09', end_date: '2026-11-09',
          is_all_day: true, days: ['2026-11-09'],
        },
        {
          ref: 'calendar_event:test', title: 'TEST 10.78 1600', start_at: '2026-11-09T08:00:00Z',
          end_at: '2026-11-09T09:00:00Z', is_all_day: false, days: ['2026-11-09'],
        },
      ],
      test_items: [{ ref: 'calendar_event:collapsed-test', title: 'Test row', days: ['2026-11-09'] }],
    }, now, { calendarState: 'ready', locale: 'en-GB' })

    expect(result.dateLabel).toBe('2026-11-09')
    expect(result.events).toEqual([
      {
        ...unknownContext, id: 'calendar_event:past', label: 'Past appointment', start: 960, end: 1020,
        start_min: 960, end_min: 1020, all_day: false, done: true,end_at:'2026-11-09T16:00:00.000Z', source_refs: ['calendar_event:past'],
      },
      {
        ...unknownContext, id: 'calendar_event:future', label: 'Later appointment', start: 1140, end: 1200,
        start_min: 1140, end_min: 1200, all_day: false, done: false,end_at:'2026-11-09T19:00:00.000Z', source_refs: ['calendar_event:future'],
      },
      {
        ...unknownContext, id: 'calendar_event:all-day', label: 'All day', start: 0, end: 1440,
        start_min: 0, end_min: 1440, all_day: true, done: false,end_date:'2026-11-09', source_refs: ['calendar_event:all-day'],
      },
    ])
  })

  it('carries provenance and strongest own RSVP through the timeline and each next-day event without hiding declines', () => {
    const source={provider:'google',account_id:'account',account_label:'Owner account',account_email:'owner@example.test',
      calendar_id:'calendar',calendar_name:'Owner calendar',provider_calendar_id:'provider-calendar'}
    const first={ref:'calendar_event:invitation',title:'Invitation',start_at:'2026-11-09T18:00:00Z',end_at:'2026-11-09T19:00:00Z',
      is_all_day:false,days:['2026-11-09'],calendar_container_id:'calendar',source,own_response_status:'declined',own_response_changed_at:'2026-11-09T12:00:00Z'}
    const copy={...first,ref:'calendar_event:other-copy',calendar_container_id:'other-calendar',source:{...source,calendar_id:'other-calendar'},own_response_status:'accepted'}
    const next={...first,ref:'calendar_event:declined-tomorrow',start_at:'2026-11-10T08:00:00Z',end_at:'2026-11-10T09:00:00Z',days:['2026-11-10']}
    const own={...next,ref:'calendar_event:own-tomorrow',title:'Own event',start_at:'2026-11-10T10:00:00Z',end_at:'2026-11-10T11:00:00Z',own_response_status:null}
    const projected=projectSavedCalendar({...base,items:[first,copy,next,own]},now,{calendarState:'ready'})
    expect(projected.events).toHaveLength(1)
    expect(projected.events[0]).toMatchObject({source:copy.source,own_response_status:'accepted',display_count:2})
    expect(projected.events[0]?.source_variants).toEqual(expect.arrayContaining([
      expect.objectContaining({ref:first.ref,source,own_response_status:'declined',own_response_changed_at:'2026-11-09T12:00:00Z'}),
      expect.objectContaining({ref:copy.ref,source:copy.source,own_response_status:'accepted'}),
    ]))
    expect(projected.nextDays[0]?.events).toEqual(expect.arrayContaining([
      expect.objectContaining({id:next.ref,source,own_response_status:'declined',start:540,end:600}),
      expect.objectContaining({id:own.ref,own_response_status:null,start:660,end:720}),
    ]))
    expect(projected.nextDays[0]?.event_refs).toEqual([next.ref,own.ref])
  })

  it('projects seven covered days, exposes all event refs/titles and uses saved overlap facts', () => {
    const result = projectSavedCalendar({
      ...base,
      items: [
        {
          ref: 'calendar_event:crossing', title: 'Overnight event',
          start_at: '2026-11-09T22:30:00.000Z', end_at: '2026-11-10T00:30:00.000Z',
          is_all_day: false, days: ['2026-11-09', '2026-11-10'],
        },
        {
          ref: 'calendar_event:overlap', title: 'Morning event',
          start_at: '2026-11-10T02:00:00.000Z', end_at: '2026-11-10T02:30:00.000Z',
          is_all_day: false, days: ['2026-11-10'],
        },
        {
          ref: 'calendar_event:third', title: 'Another event',
          start_at: '2026-11-10T04:00:00.000Z', end_at: '2026-11-10T04:30:00.000Z',
          is_all_day: false, days: ['2026-11-10'],
        },
        {
          ref: 'calendar_event:test', title: 'TEST 10.78 hidden',
          start_at: '2026-11-10T02:00:00Z', end_at: '2026-11-10T03:00:00Z',
          is_all_day: false, days: ['2026-11-10'],
        },
      ],
      test_items: [{ ref: 'calendar_event:collapsed-test', title: 'Collapsed', days: ['2026-11-10'] }],
    }, now, {
      calendarState: 'ready', locale: 'en-GB',
      savedOverlapHints: [{ type: 'overlap', source_refs: ['calendar_event:crossing', 'calendar_event:overlap'] }],
    })

    expect(result.events[0]).toMatchObject({ start_min: 1410, end_min: 1440, done: false })
    expect(result.nextDays).toHaveLength(7)
    expect(result.nextDays[0]).toMatchObject({
      date_iso: '2026-11-10', date: '10 Nov', weekday: 'Tue',
      title: 'Overnight event · Morning event · Another event',
      overlap: true, empty: false,
      event_refs: ['calendar_event:crossing', 'calendar_event:overlap', 'calendar_event:third'],
    })
    expect(result.nextDays.slice(1)).toEqual(Array.from({ length: 6 }, (_, index) => expect.objectContaining({
      date_iso: `2026-11-${String(11 + index).padStart(2, '0')}`,
      date: `${11 + index} Nov`, empty: true, title: '', title_key: 'calendar.agenda.empty', event_refs: [],
    })))
    expect(JSON.stringify(result)).not.toMatch(/TEST|Collapsed/)
  })

  it('omits overlap when saved hints are unavailable and returns false only with a complete nonmatching hint set', () => {
    const payload = {
      ...base,
      items: [
        { ref: 'calendar_event:a', title: 'A', start_at: '2026-11-10T08:00:00Z', end_at: '2026-11-10T09:00:00Z', days: ['2026-11-10'] },
        { ref: 'calendar_event:b', title: 'B', start_at: '2026-11-10T08:30:00Z', end_at: '2026-11-10T09:30:00Z', days: ['2026-11-10'] },
      ],
    }
    const unavailable = projectSavedCalendar(payload, now, { calendarState: 'ready', locale: 'en-GB' })
    const complete = projectSavedCalendar(payload, now, { calendarState: 'ready', locale: 'en-GB', savedOverlapHints: [] })
    expect(unavailable.nextDays[0]).not.toHaveProperty('overlap')
    expect(complete.nextDays[0]).toHaveProperty('overlap', false)
  })

  it('reuses the Briefing calendar grouping and marker selection and preserves source aliases', () => {
    const result = projectSavedCalendar({
      ...base,
      briefing_scope: { test_data: 'collapsed' },
      collapsed_test_count: 1,
      source_refs: [],
      limitations: [],
      items: [
        {
          ref: 'calendar_event:copy-old', source_refs: ['calendar_event:copy-old'], title: 'Repeated event',
          ical_uid: 'provider-uid', original_start_at: '2026-11-10T08:00:00Z',
          start_at: '2026-11-10T08:00:00Z', end_at: '2026-11-10T09:00:00Z',
          is_all_day: false, days: ['2026-11-10'], source_updated_at: '2026-11-08T08:00:00Z',own_response_status:'accepted',own_response_changed_at:'2026-11-08T07:00:00Z',
        },
        {
          ref: 'calendar_event:copy-new', source_refs: ['calendar_event:copy-new'], title: 'Repeated event',
          ical_uid: 'provider-uid', original_start_at: '2026-11-10T08:00:00Z',
          start_at: '2026-11-10T08:00:00Z', end_at: '2026-11-10T09:00:00Z',
          is_all_day: false, days: ['2026-11-10'], source_updated_at: '2026-11-09T08:00:00Z',own_response_status:'accepted',own_response_changed_at:'2026-11-09T07:00:00Z',
        },
        {
          ref: 'calendar_event:separate', source_refs: ['calendar_event:separate'], title: 'Separate event',
          start_at: '2026-11-10T12:00:00Z', end_at: '2026-11-10T13:00:00Z',
          is_all_day: false, days: ['2026-11-10'],
        },
        {
          ref: 'calendar_event:holiday', source_refs: ['calendar_event:holiday'], title: 'Holiday marker',
          hint_meaning: 'holiday', is_all_day: true, start_date: '2026-11-10', end_date: '2026-11-10',
          days: ['2026-11-10'],
        },
      ],
      test_items: [{ ref: 'calendar_event:test', title: 'TEST 10.78 excluded', days: ['2026-11-10'] }],
    }, now, {
      calendarState: 'ready', locale: 'en-GB',
      savedOverlapHints: [{ type: 'overlap', source_refs: ['calendar_event:copy-old', 'calendar_event:separate'] }],
    })

    expect(result.nextDays[0]).toMatchObject({
      title: 'Repeated event · Separate event',
      event_refs: ['calendar_event:copy-new', 'calendar_event:copy-old', 'calendar_event:separate'],
      overlap: true,
    })
    expect(result.nextDays[0].title).not.toContain('Holiday marker')
    expect(JSON.stringify(result)).not.toMatch(/TEST|Holiday marker/)
  })

  it('does not claim empty days outside the saved calendar coverage', () => {
    const result = projectSavedCalendar({ ...base, through_day: '2026-11-11', items: [] }, now, { calendarState: 'ready', locale: 'en-GB' })
    expect(result.nextDays).toHaveLength(2)
    expect(result.nextDays.every((day) => day.empty && day.title_key === 'calendar.agenda.empty')).toBe(true)
  })

  it('returns no fabricated empty calendar when saved timezone or date coverage is missing', () => {
    expect(projectSavedCalendar({ items: [] }, now, { calendarState: 'ready', locale: 'en-GB' })).toEqual({ dateLabel: null, events: [], nextDays: [] })
    expect(projectSavedCalendar({ ...base, time_zone: undefined, items: [] }, now, { calendarState: 'ready', locale: 'en-GB' })).toEqual({
      dateLabel: null, events: [], nextDays: [],
    })
  })

  it('marks an all-day event done only after its inclusive local end date passes midnight, including DST', () => {
    const payload = {
      ...base,
      from_day: '2026-10-25',
      through_day: '2026-11-01',
      items: [{
        ref: 'calendar_event:all-day-dst', title: 'All day', is_all_day: true,
        start_date: '2026-10-25', end_date: '2026-10-25', days: ['2026-10-25'],
      }],
    }
    const beforeLocalMidnight = projectSavedCalendar(payload, new Date('2026-10-25T22:59:59.999Z'), { calendarState: 'ready', locale: 'en-GB' })
    const atLocalMidnight = projectSavedCalendar(payload, new Date('2026-10-25T23:00:00.000Z'), { calendarState: 'ready', locale: 'en-GB' })
    const afterLocalMidnight = projectSavedCalendar(payload, new Date('2026-10-25T23:00:00.001Z'), { calendarState: 'ready', locale: 'en-GB' })
    expect(beforeLocalMidnight.events[0]?.done).toBe(false)
    expect(atLocalMidnight.events[0]?.done).toBe(false)
    expect(afterLocalMidnight.events[0]?.done).toBe(true)
  })
})

 it('never silently drops a selected appointment with an unreadable source interval',()=>{
  expect(()=>projectSavedCalendar({...base,items:[{ref:'calendar_event:incomplete',title:'Actual appointment',days:['2026-11-09'],start_at:'2026-11-09T15:00:00Z',end_at:null}]},now)).toThrow('TODAY_CALENDAR_SOURCE_TIME_INCOMPLETE')
 })


describe('N7 calendar copies and proven empty days', () => {
  const copies = ['one', 'two', 'three'].map((calendar, index) => ({
    ref: `calendar_event:copy-${index}`, source_refs: [`calendar_event:copy-${index}`],
    title: 'Jour Fix', calendar_container_id: calendar, own_response_status:index===0?'accepted':'tentative',status: ['accepted', 'tentative', 'declined'][index],
    start_at: '2026-11-09T08:15:00Z', end_at: '2026-11-09T09:00:00Z', days: ['2026-11-09'],
  }))

  it('shows one copy across three calendars and retains every source ref regardless of response state', () => {
    const result = projectSavedCalendar({...base, items: copies}, now, {calendarState: 'ready'})
    expect(result.events).toHaveLength(1)
    expect(result.events[0]).toMatchObject({label: 'Jour Fix', start_min: 555, end_min: 600,
      source_refs: copies.map(copy => copy.ref)})
  })

  it('exposes only safe copy details, preserving differing calendar names and response states', () => {
    const named = copies.map((item, index) => ({...item, calendar_name: `Calendar ${index}`}))
    const event = projectSavedCalendar({...base, items: named}, now, {calendarState: 'ready'}).events[0]
    expect(event).toMatchObject({display_count: 3, calendar_names: ['Calendar 0', 'Calendar 1', 'Calendar 2'],
      source_variants: named.map(item => ({ref: item.ref, calendar_name: item.calendar_name, status: item.status}))})
    expect(event.source_variants?.every(item => Object.keys(item).every(key => ['ref', 'calendar_name', 'status', 'source', 'own_response_status','own_response_changed_at'].includes(key)))).toBe(true)
  })

  it('does not group different start times or titles', () => {
    for (const other of [
      {...copies[1], start_at: '2026-11-09T08:16:00Z'},
      {...copies[1], title: 'Different appointment'},
    ]) {
      const result = projectSavedCalendar({...base, items: [copies[0], other]}, now)
      expect(result.events).toHaveLength(2)
    }
  })

  it('groups four parallel series in the same calendar by title/start and retains all sources', () => {
    const series = [0,1,2,3].map(index => ({...copies[0], ref:`calendar_event:series-${index}`,
      source_refs:[`calendar_event:series-${index}`],own_response_changed_at:`2026-11-0${index+1}T10:00:00Z`, series_master_id:`series-${index}`,
      end_at:index===3?'2026-11-09T09:30:00Z':copies[0].end_at}))
    const result=projectSavedCalendar({...base,items:series},now,{calendarState:'ready'})
    expect(result.events).toHaveLength(1)
    expect(result.events[0]).toMatchObject({display_count:4,selected_source_ref:series[3].ref,source_refs:expect.arrayContaining(series.map(item=>item.ref))})
    expect(result.events[0].source_variants).toHaveLength(4)
  })

  it('does not mark two copied aliases as an overlap on the next day', () => {
    const result = projectSavedCalendar({...base, items: copies.map(item => ({...item,
      start_at: '2026-11-10T08:15:00Z', end_at: '2026-11-10T09:00:00Z', days: ['2026-11-10']}))}, now,
      {calendarState: 'ready', savedOverlapHints: [{type: 'overlap', source_refs: copies.slice(0, 2).map(copy => copy.ref)}]})
    expect(result.nextDays[0]).toMatchObject({title: 'Jour Fix', overlap: false})
  })

  it('omits empty rows and negative text unless the source is explicitly ready and unlimited', () => {
    const payload = {...base, items: []}
    for (const calendarState of [undefined, 'pending', 'stale', 'unavailable'] as const) {
      expect(projectSavedCalendar(payload, now, {calendarState}).nextDays).toEqual([])
    }
    expect(projectSavedCalendar({...payload, limitations: ['limited source']}, now, {calendarState: 'ready'}).nextDays).toEqual([])
    expect(projectSavedCalendar(payload, now, {calendarState: 'ready'}).nextDays).toHaveLength(7)
    const partial = projectSavedCalendar({...base, items: copies, limitations: ['limited source']}, now, {calendarState: 'ready'})
    expect(partial.events).toHaveLength(1)
    expect(partial.nextDays).toEqual([])
  })
})


describe('current owner declines only',()=>{
  it('keeps only a known decline within 14 days, without filtering the calendar inventory',()=>{
    const current=new Date('2026-11-12T12:00:00Z')
    const rows=['2026-11-12T07:00:00Z','2026-10-29T12:00:00Z','2026-10-29T11:59:59Z',null,'2026-11-13T12:00:00Z']
      .map((changed,index)=>({ref:`calendar_event:decline-${index}`,source_refs:[`calendar_event:decline-${index}`],title:`Decline ${index}`,
        own_response_status:'declined',own_response_changed_at:changed,start_at:'2026-11-12T13:00:00Z',end_at:'2026-11-12T14:00:00Z',days:['2026-11-12']}))
    const payload={...base,from_day:'2026-11-12',through_day:'2026-11-19',items:rows}
    expect(projectSavedCalendar(payload,current,{calendarState:'ready'}).events.map(row=>row.label)).toEqual(['Decline 0','Decline 1'])
    expect(payload.items).toHaveLength(5)
  })
})


describe('last accepted source is the display authority',()=>{
  const a={ref:'calendar_event:a',source_refs:['calendar_event:a'],title:'TEST Jour Fix',start_at:'2026-11-09T18:00:00Z',end_at:'2026-11-09T19:00:00Z',days:['2026-11-09'],own_response_status:'accepted',own_response_changed_at:'2026-11-09T10:00:00Z',location:'Old room',source:{...unknownContext.source,calendar_name:'Old calendar'}}
  const b={...a,ref:'calendar_event:b',source_refs:['calendar_event:b'],own_response_changed_at:'2026-11-09T11:00:00Z',location:'Accepted room',source:{...unknownContext.source,calendar_name:'Accepted calendar'}}
  it('selects the later acceptance and its place/calendar, independent of provider modification order',()=>{
    const result=projectSavedCalendar({...base,items:[{...a,title:'Jour Fix',source_updated_at:'2026-11-09T16:00:00Z'},{...b,title:'Jour Fix',source_updated_at:'2026-11-09T12:00:00Z'}]},now,{calendarState:'ready'})
    expect(result.events).toHaveLength(1)
    expect(result.events[0]).toMatchObject({id:b.ref,selected_source_ref:b.ref,location:'Accepted room',source:b.source,copy_selection_state:'last_accepted',display_count:2})
  })
  it('uses the approved provider-date fallback only in details, without a card or section warning',()=>{
    const result=projectSavedCalendar({...base,items:[{...a,title:'Jour Fix',own_response_changed_at:null,source_updated_at:'2026-11-09T15:00:00Z'},
      {...b,title:'Jour Fix',own_response_changed_at:null,source_updated_at:'2026-11-09T16:00:00Z'}]},now,{calendarState:'ready'})
    expect(result.events).toHaveLength(1)
    expect(result.events[0]).toMatchObject({id:b.ref,label:'Jour Fix',location:'Accepted room',source:b.source,
      copy_selection_state:'provider_modified_fallback',copy_selection_details:{acceptance_order_unknown:true,provider_modified_at:'2026-11-09T16:00:00.000Z'}})
    expect(result.events[0].copy_selection_details?.note).toContain('Annahmereihenfolge')
    expect(result).not.toHaveProperty('limitations')
    expect(result.events[0].label).not.toMatch(/unbekannt|Annahmereihenfolge/)
  })
  it('uses provider modification for tied latest acceptance clocks and discloses that only in details',()=>{
    const result=projectSavedCalendar({...base,items:[{...a,title:'Jour Fix',source_updated_at:'2026-11-09T15:00:00Z'},
      {...b,title:'Jour Fix',own_response_changed_at:a.own_response_changed_at,source_updated_at:'2026-11-09T16:00:00Z'}]},now)
    expect(result.events).toHaveLength(1)
    expect(result.events[0]).toMatchObject({id:b.ref,label:'Jour Fix',copy_selection_state:'provider_modified_fallback',
      copy_selection_details:{acceptance_order_unknown:true,provider_modified_at:'2026-11-09T16:00:00.000Z'}})
    expect(result.events[0].copy_selection_details?.note).toContain('Annahmereihenfolge')
    expect(result).not.toHaveProperty('limitations')
  })
  it('lets a real acceptance clock beat a historical copy with a later provider modification',()=>{
    const result=projectSavedCalendar({...base,items:[{...a,title:'Jour Fix',source_updated_at:'2026-11-09T12:00:00Z'},
      {...b,title:'Jour Fix',own_response_changed_at:null,source_updated_at:'2026-11-09T16:00:00Z'}]},now)
    expect(result.events[0]).toMatchObject({id:a.ref,copy_selection_state:'last_accepted',copy_selection_details:{acceptance_order_unknown:false,note:null}})
  })
  it('shows an open-only duplicate group once using the most recently provider-modified source',()=>{
    const result=projectSavedCalendar({...base,items:[{...a,title:'Invitation',own_response_status:null,source_updated_at:'2026-11-09T12:00:00Z'},
      {...b,title:'Invitation',own_response_status:'needsAction',source_updated_at:'2026-11-09T16:00:00Z'}]},now)
    expect(result.events).toHaveLength(1)
    expect(result.events[0]).toMatchObject({id:b.ref,own_response_status:'needsAction',copy_selection_state:'open',source:b.source})
  })
  it('uses only a recent decline when no duplicate is accepted',()=>{
    const declined={...a,title:'Jour Fix',own_response_status:'declined'}
    expect(projectSavedCalendar({...base,items:[declined,{...b,title:'Jour Fix',own_response_status:'tentative'}]},now).events[0]).toMatchObject({id:a.ref,copy_selection_state:'recent_decline'})
    expect(projectSavedCalendar({...base,items:[{...declined,own_response_changed_at:null},{...b,title:'Jour Fix',own_response_status:'tentative'}]},now).events).toEqual([])
  })
})


describe('Today expanded range delegates to the day projection rule',()=>{
  it('excludes old/undated own declines in both representations and retains source-clock winners',()=>{
    const at=new Date('2026-11-12T12:00:00Z')
    const source={id:'declined',title:'TEST next week declined',start_time:'2026-11-18T10:00:00Z',end_time:'2026-11-18T11:00:00Z',all_day:false,
      own_response_status:'declined',own_response_changed_at:null}
    expect(projectTodayCalendarApiEvents([source],at)).toEqual([])
    expect(projectTodayCalendarApiEvents([{...source,own_response_changed_at:'2026-11-12T10:00:00Z'}],at)).toHaveLength(1)
    const accepted={...source,title:'TEST accepted',own_response_status:'accepted',own_response_changed_at:'2026-11-12T09:00:00Z',location:'Earlier room',display:{source_updated_at:'2026-11-12T11:00:00Z'}}
    const later={...accepted,id:'latest-acceptance',own_response_changed_at:'2026-11-12T10:00:00Z',location:'Selected room',display:{source_updated_at:'2026-11-12T10:00:00Z'}}
    expect(projectTodayCalendarApiEvents([accepted,later],at)).toMatchObject([{id:later.id,location:'Selected room',selected_source_ref:'calendar_event:latest-acceptance'}])
  })
  it('does not treat a missing own response as a group-calendar decline',()=>{
    const event={id:'group-calendar-only',title:'TEST group copy',start_time:'2026-11-13T10:00:00Z',end_time:'2026-11-13T11:00:00Z',all_day:false,own_response_status:null}
    expect(projectTodayCalendarApiEvents([event],now)).toHaveLength(1)
  })
})
