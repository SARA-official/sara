import {describe,expect,it,vi} from 'vitest'
import {lagebildMarkdown} from '../../ai-employees/canonical/runtime/lagebildMarkdown'
import {LAGEBILD_SECTIONS,type LagebildRead} from '../lagebild/types'
import {LagebildReadAdapter,type LagebildWorkspaceReadInput} from './LagebildReadAdapter'
const input:LagebildWorkspaceReadInput={domain:'lagebild',readMode:'overview',tenantId:'tenant-a',userId:'owner-a',answerContract:'list',count:1}
function snapshot():LagebildRead {
  const empty=()=>({items:[],test_items:[],collapsed_test_count:0,source_refs:[],limitations:[]})
  return {horizon_days:7,fringe_day:8,hints:empty(),sections:LAGEBILD_SECTIONS.map(section=>({section,state:'ready',as_of:'2026-10-24T15:00:00Z',stale_since:null,error:null,source_refs:[],data:section==='calendar'?{...empty(),
    from_day:'2026-10-24',through_day:'2026-10-31',fringe_day:'2026-11-01',time_zone:'Europe/Vienna',
    items:[{ref:'calendar_event:today',title:'Heute',days:['2026-10-24']},{ref:'calendar_event:overlap',title:'Mehrere Tage',days:['2026-10-24','2026-10-25']},{ref:'calendar_event:fringe',days:['2026-11-01']}],
    test_items:[{ref:'calendar_event:test',days:['2026-10-24']}],collapsed_test_count:1}:empty()}))}
}
describe('Lagebild stored read',()=>{
  it('uses one authenticated stored read despite count=1 and keeps tests as counts',async()=>{
    const stored=snapshot(),before=JSON.stringify(stored),read=vi.fn().mockResolvedValue(stored)
    const result=await new LagebildReadAdapter({read}).read(input)
    expect(read).toHaveBeenCalledTimes(1)
    expect(read).toHaveBeenCalledWith({tenantId:'tenant-a',userId:'owner-a'})
    expect(result.records).toHaveLength(1)
    expect(result.records[0].counts).toMatchObject({calendar:{visible_entries:3,collapsed_test_count:1}})
    expect(JSON.stringify(result.records[0])).not.toContain('calendar_event:test')
    expect(JSON.stringify(stored)).toBe(before)
    expect(result.meta.authority.read_path).toBe('prepared_overview')
    expect(result.meta.answerability.answerability).toBe('AUTHORITATIVE')
  })
  it('projects local days including overlaps, without hints on a section read',async()=>{
    const result=await new LagebildReadAdapter({read:async()=>snapshot()}).read({...input,days:1,section:'calendar'})
    const view=result.records[0] as any
    expect(view.sections).toHaveLength(1)
    expect(view.sections[0].data.items.rows).toHaveLength(2)
    expect(view.sections[0].data.collapsed_test_count).toBe(1)
    expect(view.hints).toBeNull()
    expect(view.calendar_counts_by_day).toEqual([{day:'2026-10-24',listed_entries:2,by_meaning:{unknown:2}}])
  })
  it('carries a gap of the calendar copy in its head, for the days it shows, and nothing without one',async()=>{
    const gap='Calendar gap: the Google account me@example.com has not been synced completely yet, so any appointment in it can be missing here.'
    const show=async(gaps:string[],section?:'tasks')=>{
      const looked=vi.fn(async()=>gaps),result=await new LagebildReadAdapter({read:async()=>snapshot()},undefined,undefined,looked).read({...input,section})
      return {looked,text:lagebildMarkdown({records:result.records,read_adapter_meta:result.meta} as never)!}
    }
    const found=await show([gap])
    expect(found.looked).toHaveBeenCalledWith({tenantId:'tenant-a',userId:'owner-a'},{range:{start:'2026-10-23T22:00:00.000Z',end:'2026-10-31T23:00:00.000Z'},omitAccountNames:true})
    expect(found.text.indexOf(gap)).toBeGreaterThan(0)
    expect(found.text.indexOf(gap)).toBeLessThan(found.text.indexOf('### Today'))
    expect((await show([])).text).not.toContain('Calendar gap')
    expect((await show([gap],'tasks')).looked).not.toHaveBeenCalled()
  })
  it('does not complement a configured horizon or disabled section with live data',async()=>{
    const stored=snapshot();stored.horizon_days=3;stored.sections[0].data!.through_day='2026-10-27'
    const read=vi.fn().mockResolvedValue(stored)
    const result=await new LagebildReadAdapter({read}).read({...input,days:8,section:'calendar'})
    expect((result.records[0] as any).sections[0].data.through_day).toBe('2026-10-27')
    expect(result.meta.limitations.join(' ')).toContain('nicht automatisch durch Live-Lesungen')
    expect(result.meta.answerability.answerability).not.toBe('AUTHORITATIVE')
    stored.sections[0].enabled=false
    const disabled=await new LagebildReadAdapter({read}).read({...input,section:'calendar'})
    expect(disabled.meta.limitations.join(' ')).toContain('ausgeschaltet')
    expect(disabled.meta.answerability.answerability).not.toBe('AUTHORITATIVE')
  })
  it.each(['stale','unavailable'] as const)('retains %s state and refuses completeness',async state=>{
    const stored=snapshot();stored.sections[0].state=state
    if(state==='unavailable')stored.sections[0].data=null
    const result=await new LagebildReadAdapter({read:async()=>stored}).read(input)
    expect((result.records[0] as any).sections[0]).toMatchObject({state,as_of:'17:00'})
    expect(result.meta.answerability.answerability).not.toBe('AUTHORITATIVE')
  })
  it('propagates scope refusal without a source fallback',async()=>{
    const read=vi.fn().mockRejectedValue(new Error('LAGEBILD_USER_CONTEXT_REQUIRED'))
    await expect(new LagebildReadAdapter({read}).read(input)).rejects.toThrow('LAGEBILD_USER_CONTEXT_REQUIRED')
    expect(read).toHaveBeenCalledTimes(1)
  })
  it.each([0,9,1.5])('rejects invalid days %s before reading',async days=>{
    const read=vi.fn()
    await expect(new LagebildReadAdapter({read}).read({...input,days})).rejects.toThrow('integer from 1 to 8')
    expect(read).not.toHaveBeenCalled()
  })
  it('shows SARA only the time of a private event, and no hint or mail that tells what it is',async()=>{
    const stored=snapshot(),secret='calendar_event:secret',other='calendar_event:open'
    const calendar=stored.sections.find(row=>row.section==='calendar')!.data!
    calendar.items=[{ref:secret,source_refs:[secret],title:'VERBORGEN Befund',days:['2026-10-24'],start_at:'2026-10-24T17:00:00Z',end_at:'2026-10-24T18:00:00Z',participants:['VERBORGEN Arzt'],open_points:['VERBORGEN Punkt'],
      meaning_context:{description:'VERBORGEN Text'}},{ref:secret,title:'VERBORGEN Befund',days:['2026-10-25'],new_field:'VERBORGEN'},{ref:other,title:'Jour Fix',days:['2026-10-25'],participants:['Ada']}]
    const mail=stored.sections.find(row=>row.section==='important_mail')!.data!
    mail.items=[{ref:'email_message:a',source_refs:['email_message:a',secret,other],subject:'Unterlagen',from_display_name:'Bert',related_event_refs:[secret,other],received_at:'2026-10-24T08:00:00Z'}]
    stored.hints.items=[{ref:'h1',type:'overlap',sentence:'VERBORGEN Befund und Jour Fix: zwei Termine gleichzeitig.',source_refs:[secret,other]},{ref:'h2',type:'holiday',sentence:'Feiertag; trotzdem 1 Eintrag.',source_refs:[secret]},
      {ref:'h3',type:'mail',sentence:'Jour Fix: 1 Mail von Ada.',source_refs:[other]}]
    const before=JSON.stringify(stored),asked=vi.fn(async(_scope:unknown,refs:readonly string[])=>new Set(refs.filter(ref=>ref!==secret)))
    const read=async(open?:typeof asked)=>(await new LagebildReadAdapter({read:async()=>stored},()=>new Date('2026-10-24T16:00:00Z'),open).read(input))
    const result=await read(asked),text=JSON.stringify(result),view=result.records[0] as any
    expect(text).not.toContain('VERBORGEN')
    expect(asked).toHaveBeenCalledWith({tenantId:'tenant-a',userId:'owner-a'},expect.arrayContaining([secret,other]))
    expect(view.today.events[0]).toMatchObject({title:'Private event',participants:[],open_points:[],mail:null,time_range_local:'2026-10-24 19:00–20:00'})
    for(const part of ['Jour Fix','Ada','Feiertag; trotzdem 1 Eintrag.','Jour Fix: 1 Mail von Ada.','Unterlagen'])expect(text).toContain(part)
    // A mail names its events among its sources. It stays a mail and only the link to the private event is gone.
    const mails=view.sections.find((row:any)=>row.section==='important_mail').data.items,cell=(name:string)=>mails.rows[0][mails.columns.indexOf(name)]
    expect([cell('subject'),cell('sender_name')]).toEqual(['Unterlagen','Bert'])
    expect(cell('source_refs').map((index:number)=>view.source_ref_index[index])).toEqual(['email_message:a',other])
    expect(result.meta.limitations.join(' ')).toContain('1 stored hint is about private events and not shown.')
    // The stored overview of the Heute page is not touched, and without the check the words would be there.
    expect(JSON.stringify(stored)).toBe(before)
    expect(JSON.stringify(await read())).toContain('VERBORGEN Befund')
  })
  it('shows nothing when the check cannot be made',async()=>{
    const stored=snapshot()
    await expect(new LagebildReadAdapter({read:async()=>stored},undefined,async()=>{throw new Error('unavailable')}).read(input)).rejects.toThrow('unavailable')
  })
})
