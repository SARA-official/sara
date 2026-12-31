import {describe,it,expect} from 'vitest'
import {todayInfoDisplayText} from './TodayDisplayText'
import {humanizeInfoText} from '@sara/contracts'

describe('S07 server info display',()=>{
  it.each([
    'Grund: worker_failed',
    'Reason: wake_start_unconfirmed',
    'Grund: some_new_code',
    'Termin 2026-11-09T15:00:00Z',
    'noreply_service@example.test · Grund: worker_failed · 2026-11-09T15:00:00Z',
  ])('renders machine slots in German: %s',(text)=>{
    const display=todayInfoDisplayText(text,'de','Europe/Vienna')
    expect(display).not.toMatch(/worker_failed|wake_start_unconfirmed|some_new_code|Reason:|\d{4}-\d{2}-\d{2}T/)
    if(text.includes('15:00'))expect(display).toContain('16:00')
    if(text.startsWith('noreply'))expect(display).toContain('Absender bei example.test')
  })
  it('keeps stored free prose and addresses in their original language',()=>{
    expect(todayInfoDisplayText('Please keep this original sentence: mail_a@example.test','de','Europe/Vienna'))
      .toBe('Please keep this original sentence: mail_a@example.test')
  })
  it('uses requested English and the saved timezone without reading sources',()=>{
    const out=todayInfoDisplayText('Grund: worker_failed · 2026-11-09T15:00:00Z','en-GB','America/New_York')
    expect(out).toContain('Reason: The background service stopped');expect(out).toContain('10:00')
  })
  it('preserves the previous browser formatter when no reasonLabel is passed',()=>{
    expect(humanizeInfoText('Grund: worker_failed',{formatTime:x=>x,reason:()=> 'known',fallbackReason:'fallback',addressWithoutName:x=>x}))
      .toBe('Grund: known')
  })
})
