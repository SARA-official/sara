import {describe,it,expect} from 'vitest'
import {notificationBriefVisible} from './TodayNotificationState'
const now=new Date('2026-11-12T08:00:00Z')
const row={id:'notice',dismissed_at:null,resolved_at:null,metadata:{}}
describe('persistent Brief notification states',()=>{
  it('keeps done/hidden/missing notices out across fresh reads',()=>{
    expect(notificationBriefVisible(undefined,now)).toBe(false)
    expect(notificationBriefVisible({...row,resolved_at:now},now)).toBe(false)
    expect(notificationBriefVisible({...row,dismissed_at:now},now)).toBe(false)
    expect(notificationBriefVisible(row,now)).toBe(true)
  })
  it('returns a deferred notice at the exact deadline using the same retained record',()=>{
    const deferred={...row,metadata:{brief_state:{action:'defer',defer_until_ms:now.getTime()+30000}}}
    expect(notificationBriefVisible(deferred,now)).toBe(false)
    expect(notificationBriefVisible(deferred,new Date(now.getTime()+29999))).toBe(false)
    expect(notificationBriefVisible(deferred,new Date(now.getTime()+30000))).toBe(true)
    expect(notificationBriefVisible(deferred,new Date(now.getTime()+30001))).toBe(true)
  })
})
