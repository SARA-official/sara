import {createHash} from 'node:crypto'
import {beforeEach,describe,expect,it,vi} from 'vitest'
const {transcript,metadata,access}=vi.hoisted(()=>({transcript:vi.fn(),metadata:vi.fn(),access:vi.fn()}))
vi.mock('../../retrieval/ChatReadGatewayService',()=>({ChatReadGatewayService:class{transcript=transcript;readSourceTitleMetadata=metadata}}))
vi.mock('../../TenantAccessService',()=>({TenantAccessService:class{resolveTenantContextFresh=access}}))
import {readPreCompactionChat,preparePreCompactionChat,revalidatePreCompactionChat} from './ChatMemoryPassCompactionSource'
const source={tenantId:'tenant',requestedByUserId:'owner',threadId:'thread',sessionId:'session',turnId:'turn',sourceRunId:'run',userMessageId:'u',replyMessageId:'reply',compactionId:'checkpoint'}
const message=(id:string,content:string,at='2026-11-05T01:00:00Z')=>({ref:`chat_message:${id}`,role:id==='reply'?'assistant':'user',content,created_at:at})
const page=(messages:unknown[],next:string|null=null)=>({status:'success',threads:[{messages}],continuation_token:next})
const uuid=(n:number)=>`${String(n).padStart(8,'0')}-1111-4111-8111-111111111111`
const bound={...source,replyMessageId:uuid(20)}
const proof=(row:{ref:string;content:string})=>({ref:row.ref,content_hash:createHash('sha256').update(row.content).digest('hex')})
beforeEach(()=>{vi.clearAllMocks();access.mockResolvedValue({tenantId:'tenant',memberships:[{tenant_id:'tenant',role:'user'}]})})
describe('fresh pre-compaction conversation source',()=>{
 it('follows every source page, keeps more than six turns, and excludes later messages',async()=>{
  const rows=Array.from({length:9},(_,i)=>message(uuid(i+1),`TEST turn ${i+1}`))
  const reply={...message(uuid(20),'TEST answer'),role:'assistant'}
  transcript.mockResolvedValueOnce(page(rows.slice(0,5),'next')).mockResolvedValueOnce(page([...rows.slice(5),reply,message(uuid(21),'FUTURE','2026-11-05T02:00:00Z')]))
  metadata.mockResolvedValue([...rows,reply].map(proof))
  const result=await readPreCompactionChat({} as never,bound)
  expect(result).toHaveLength(10)
  expect(result.some(m=>m.content==='FUTURE')).toBe(false)
  expect(transcript).toHaveBeenNthCalledWith(2,expect.objectContaining({tenantId:'tenant',ownerUserId:'owner',threadId:'thread',continuationToken:'next'}))
 })
 it('reopens truncated messages through exact canonical chunks without joining across a gap',async()=>{
  const ref=`chat_message:${uuid(20)}`
  transcript.mockResolvedValueOnce(page([{...message(uuid(20),'preview'),role:'assistant',truncated:true,content_token:'chunk0'}]))
   .mockResolvedValueOnce(page([{ref,content:'TEST ',chunk_start:0,chunk_end:5,complete:false}],'chunk1'))
   .mockResolvedValueOnce(page([{ref,content:'answer',chunk_start:5,chunk_end:11,complete:true}]))
  metadata.mockResolvedValue([proof({ref,content:'TEST answer'})])
  expect((await readPreCompactionChat({} as never,bound))[0]!.content).toBe('TEST answer')
 })
 it('excludes a currently AI-withheld source and rejects a changed exact body',async()=>{
  const visible={...message(uuid(20),'TEST answer'),role:'assistant'}
  transcript.mockResolvedValue(page([message(uuid(1),'WITHHELD'),visible]))
  metadata.mockResolvedValueOnce([proof(visible)])
  expect((await readPreCompactionChat({} as never,bound)).map(m=>m.content)).toEqual(['TEST answer'])
  metadata.mockResolvedValueOnce([proof({...visible,content:'CHANGED'})])
  await expect(readPreCompactionChat({} as never,bound)).rejects.toThrow('COMPACTION_CHAT_SOURCE_CHANGED')
 })
 it('fails closed when current owner permission is unavailable',async()=>{
  transcript.mockResolvedValueOnce({status:'not_found',threads:[],continuation_token:null})
  await expect(readPreCompactionChat({} as never,bound)).rejects.toThrow('COMPACTION_CHAT_SOURCE_UNAVAILABLE')
 })
 it('rejects repeating source cursors instead of silently truncating the pass',async()=>{
  transcript.mockResolvedValue(page([],'again'))
  await expect(readPreCompactionChat({} as never,bound)).rejects.toThrow('COMPACTION_CHAT_SOURCE_CONTINUATION_CYCLE')
 })
})


describe('prepared compaction source admission',()=>{
 async function prepared(){
  const first=message(uuid(1),'TEST original'),reply={...message(uuid(20),'TEST answer'),role:'assistant'}
  transcript.mockResolvedValue(page([first,reply]));metadata.mockResolvedValue([first,reply].map(proof))
  return {prepared:await preparePreCompactionChat({} as never,bound),rows:[first,reply]}
 }
 it('reuses complete bytes without repaging and rechecks current owner/tenant/hash admission every time',async()=>{
  const value=await prepared()
  const first=await revalidatePreCompactionChat({} as never,bound,value.prepared)
  expect(first.map(row=>row.content)).toEqual(['TEST original','TEST answer'])
  first[0]!.content='FORGED WORKING COPY'
  expect((await revalidatePreCompactionChat({} as never,bound,value.prepared))[0]!.content).toBe('TEST original')
  expect(transcript).toHaveBeenCalledTimes(1)
  expect(access).toHaveBeenCalledTimes(2)
  expect(metadata).toHaveBeenCalledTimes(3)
  expect(metadata).toHaveBeenLastCalledWith(expect.objectContaining({tenantId:'tenant',userId:'owner',includeContentHash:true}))
 })
 it.each(['tenantId','requestedByUserId','threadId','sessionId','turnId','sourceRunId','userMessageId','replyMessageId','compactionId'] as const)('rejects a prepared source rebound across %s',async field=>{
  const value=await prepared()
  await expect(revalidatePreCompactionChat({} as never,{...bound,[field]:'foreign'},value.prepared))
   .rejects.toThrow('COMPACTION_CHAT_SOURCE_PREPARATION_INVALID')
  expect(access).not.toHaveBeenCalled()
 })
 it('rejects a forged or copied opaque handle',async()=>{
  const value=await prepared()
  for(const forged of [{}, {...value.prepared}]) await expect(revalidatePreCompactionChat({} as never,bound,forged as never))
   .rejects.toThrow('COMPACTION_CHAT_SOURCE_PREPARATION_INVALID')
 })
 it('rejects changed content, current AI exclusion and revoked membership before reuse',async()=>{
  const value=await prepared()
  metadata.mockResolvedValueOnce([proof({...value.rows[0]!,content:'CHANGED'}),proof(value.rows[1]!)])
  await expect(revalidatePreCompactionChat({} as never,bound,value.prepared)).rejects.toThrow('COMPACTION_CHAT_SOURCE_CHANGED')
  metadata.mockResolvedValueOnce([proof(value.rows[1]!)])
  await expect(revalidatePreCompactionChat({} as never,bound,value.prepared)).rejects.toThrow('COMPACTION_CHAT_SOURCE_UNAVAILABLE')
  access.mockResolvedValueOnce({tenantId:'tenant',memberships:[]})
  await expect(revalidatePreCompactionChat({} as never,bound,value.prepared)).rejects.toThrow('COMPACTION_CHAT_SOURCE_UNAVAILABLE')
 })
 it('honors cancellation before source reuse',async()=>{
  const value=await prepared(),controller=new AbortController();controller.abort(new Error('TEST cancelled'))
  await expect(revalidatePreCompactionChat({} as never,bound,value.prepared,controller.signal)).rejects.toThrow('TEST cancelled')
 })
})
