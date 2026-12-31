import {describe,it,expect} from 'vitest'
import {todayWorkSinceVisit} from './TodayCounters'

describe('N9 proven event time after last visit',()=>{
  it.each([null,undefined,'','invalid'])('never admits a missing or invalid visit %s',visit=>{
    expect(todayWorkSinceVisit('2026-11-09T12:00:00Z',visit)).toBe(false)
  })
  it('rejects old, equal and invalid events, admits only later observations',()=>{
    const visit='2026-11-09T11:00:00Z'
    for(const event of [null,'invalid','2026-10-26T12:00:00Z',visit])expect(todayWorkSinceVisit(event,visit)).toBe(false)
    expect(todayWorkSinceVisit('2026-11-09T11:00:00.001Z',visit)).toBe(true)
    expect(todayWorkSinceVisit(new Date('2026-11-09T11:00:01Z'),new Date(visit))).toBe(true)
  })
})
