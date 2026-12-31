import { describe, expect, it } from 'vitest'
import { todayBriefPageSchema, todayResponseSchema } from './today'

const page = {
  greeting: { name: '', part: 'morning' }, summary: [],
  day: { dateLabel: '', now: 0, from: 0, to: 1440, events: [], nextDays: [] }, items: [],
  atHand: { resume: { title: '', summary: '', prepared: '', stamp: '' }, recent: [], tasks: { total: 0, items: [] }, priorities: [] },
  learned: [], work: [], evening: { summary: '', groups: [], tomorrow: [] }, visiblePerSection: 5,
}

describe('Today saved-read contract', () => {
  it('accepts the existing complete empty page shape', () => {
    expect(todayBriefPageSchema.parse(page)).toEqual(page)
  })

  it('retains additive event source and own-response fields for Today, copies and next-day events', () => {
    const source={provider:'google',account_id:'account',account_label:'Owner',account_email:'owner@example.test',calendar_id:'calendar',calendar_name:'Work',provider_calendar_id:'provider-calendar'}
    const event={id:'calendar_event:event',label:'Meeting',start:540,end:600,source,own_response_status:'needsAction',
      source_variants:[{ref:'calendar_event:copy',source,own_response_status:'declined'}]}
    const input={...page,day:{...page.day,events:[event],nextDays:[{weekday:'Wed',date:'11 Nov',title:'Meeting',events:[{...event,own_response_status:null}]}]}}
    const parsed=todayBriefPageSchema.parse(input)
    expect(parsed.day.events[0]).toEqual(event)
    expect(parsed.day.nextDays[0]?.events?.[0]?.source).toEqual(source)
    expect(parsed.day.nextDays[0]?.events?.[0]?.own_response_status).toBeNull()
    expect(todayBriefPageSchema.safeParse({...input,day:{...input.day,events:[{...event,own_response_status:'unknown'}]}}).success).toBe(true)
  })

  it('requires a bounded read with no source-reader work', () => {
    const response = {
      page, as_of: null, state: 'pending', stale_since: null,
      parts: { today: { as_of: null, state: 'pending', stale_since: null } }, source_reads: 0,
      decision_trace: ['must not be returned'],
    }
    const parsed = todayResponseSchema.parse(response)
    expect(parsed.source_reads).toBe(0)
    expect(parsed).not.toHaveProperty('decision_trace')
    expect(todayResponseSchema.safeParse({ ...response, source_reads: 1 }).success).toBe(false)
    expect(todayResponseSchema.safeParse({ ...response, state: 'failed' }).success).toBe(false)
  })
})
