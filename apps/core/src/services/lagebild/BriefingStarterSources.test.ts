import {Kysely,PostgresDialect} from 'kysely'
import {describe,expect,it,vi} from 'vitest'
import {visibleStarterSources} from './BriefingStarterSources'
import type {BriefingStarter} from './types'
const scope={tenantId:'00000000-0000-4000-8000-000000000001',userId:'00000000-0000-4000-8000-000000000002'}
const first='00000000-0000-4000-8000-000000000003',second='00000000-0000-4000-8000-000000000004'
const chip=(source:string|null):BriefingStarter=>({id:String(source),text:'Gespeicherte Frage?',source_ref:source,reason_kind:source?'frequent_question':'daytime'})
describe('current actor disclosure of saved question starters',()=>{
  it('removes revoked/missing question sources and malformed chat refs without loading text or a model',async()=>{
    const calls:any[]=[]
    const db=new Kysely<any>({dialect:new PostgresDialect({pool:{on(){},end:async()=>{},connect:async()=>({release(){},query:async(text:string,values:unknown[])=>{
      calls.push({text,values});return {rows:[{id:first}]}
    }})} as any})})
    const result=await visibleStarterSources(db,scope,[chip('chat_message:'+first),chip('chat_message:'+second),chip(null),chip('chat_message:bad')])
    expect(result).toEqual([chip('chat_message:'+first),chip(null)])
    expect(calls).toHaveLength(1)
    expect(calls[0].text).toContain('"message"."id"')
    expect(calls[0].text).not.toMatch(/select[^]*message\.content/i)
    expect(calls[0].text).toContain('message.ai_context_enabled')
    expect(calls[0].text).toContain('turn.requested_by_user_id')
    expect(calls[0].text).toContain('thread.owner_user_id')
    expect(calls[0].text).toContain('ref.no_ai_usage')
    expect(calls[0].text).toContain("ref.object_type='chat_thread'")
    expect(calls[0].values).toEqual(expect.arrayContaining([scope.tenantId,scope.userId,first,second]))
    await db.destroy()
  })
  it('does not touch the DB at all for daytime or ordinary prepared-source chips',async()=>{
    const selectFrom=vi.fn(),starters=[chip(null),chip('task:real')]
    expect(await visibleStarterSources({selectFrom} as any,scope,starters)).toEqual(starters)
    expect(selectFrom).not.toHaveBeenCalled()
    expect(await visibleStarterSources({selectFrom} as any,scope,[chip('chat_message:bad')])).toEqual([])
    const unavailable={selectFrom:()=>{throw new Error('READ_UNAVAILABLE')}}
    expect(await visibleStarterSources(unavailable as any,scope,[chip('chat_message:'+first),chip(null)])).toEqual([chip(null)])
  })
})
