import {describe,expect,it} from 'vitest'
import settings from '../../../messages/de/settings.json'
import {jevStatusText} from './RunInventorySection'
import type {RunInventoryJevState} from '@/lib/api/run-inventory'

const strings=settings.runInventory.jev
const t=((key:string,values:Record<string,string|number>={})=>{
  const text=strings[key.replace('jev.','') as keyof typeof strings]
  return text.replace(/\{(\w+)\}/g,(_,name:string)=>String(values[name]))
}) as Parameters<typeof jevStatusText>[0]
const f={time:(value:string|null)=>value?'12:24':null,full:(value:string|null)=>value?'11.11.2026, 13:12':null,number:(value:number|null)=>value===null?'?':String(value)}
const recovered:RunInventoryJevState={checked_at:'2026-11-11T12:00:00Z',last_success_at:'2026-11-11T11:24:00Z',
  last_failure_at:'2026-11-11T11:09:00Z',errors_since:null,errors_since_count:0,outage_started_at:null,
  rejudge_paused:false,pause_reason:null,status:'ok'}

describe('W0 Jev line outage/recovery replay',()=>{
  it('shows current errors and paused re-judging, then removes that clause after recovery',()=>{
    const outage:RunInventoryJevState={...recovered,status:'outage',errors_since:'2026-11-11T12:12:00Z',errors_since_count:6,
      outage_started_at:'2026-11-11T12:12:00Z',rejudge_paused:true,pause_reason:'http_402'}
    expect(jevStatusText(t,f,outage)).toBe('Jev: letzter Erfolg 12:24, 6 Fehler seit 11.11.2026, 13:12 · Nachholen pausiert (HTTP 402)')
    expect(jevStatusText(t,f,{...outage,rejudge_paused:false,pause_reason:null})).toBe('Jev: letzter Erfolg 12:24, 6 Fehler seit 11.11.2026, 13:12')
    expect(jevStatusText(t,f,recovered)).toBe('Jev: letzter Erfolg 12:24')
    expect(jevStatusText(t,f,recovered)).not.toMatch(/Fehler|pausiert/)
  })
  it('shows the shared longer-outage pause without inventing a new policy in the web client',()=>{
    const outage:RunInventoryJevState={...recovered,status:'outage',errors_since:'2026-11-11T12:12:00Z',errors_since_count:3,
      outage_started_at:'2026-11-11T12:12:00Z',rejudge_paused:true,pause_reason:'outage_over_1h'}
    expect(jevStatusText(t,f,outage)).toContain('Nachholen pausiert (Ausfall länger als 1 Stunde)')
  })
  it('keeps missing and unmeasured results distinct from healthy zero errors',()=>{
    expect(jevStatusText(t,f,undefined)).toBe(strings.unknown)
    expect(jevStatusText(t,f,null)).toBe(strings.unknown)
    expect(jevStatusText(t,f,{...recovered,status:'unknown'})).toBe(strings.unknown)
    expect(jevStatusText(t,f,{...recovered,last_success_at:null})).toBe('Jev: letzter Erfolg ?')
    expect(jevStatusText(t,f,{...recovered,rejudge_paused:true,pause_reason:null})).toBe('Jev: letzter Erfolg 12:24 · Nachholen pausiert')
  })
})
