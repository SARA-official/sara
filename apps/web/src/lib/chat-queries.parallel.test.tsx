import {createElement} from 'react'
import {renderHook,waitFor} from '@testing-library/react'
import {QueryClient,QueryClientProvider} from '@tanstack/react-query'
import {afterEach,describe,expect,it,vi} from 'vitest'
vi.mock('./auth-utils',()=>({getAuthHeaders:vi.fn(async()=>({Authorization:'Bearer test-token'}))}))
vi.mock('./supabase/client',()=>({supabase:()=>({auth:{getSession:async()=>({data:{session:null},error:null})}})}))
vi.mock('./api-config',()=>({getApiBaseUrl:()=> 'http://core.test',getSupabaseUrl:()=> 'http://supabase.test'}))
import {AuthContext} from './supabase/auth-context'
import {clearChatSnapshot,getChatSnapshotGeneration,loadChatSnapshot,saveChatSnapshot} from './chat-snapshot'
import {chatQueryKeys,useChatThread,useChatMessages} from './chat-queries'
const user={id:'user-a',app_metadata:{tenant_id:'tenant-a'},user_metadata:{}}
const response=(body:unknown)=>({ok:true,status:200,statusText:'OK',json:async()=>body}) as Response
function wrapper(client:QueryClient,sessionActor='user-a'){
 const auth:any={user,session:{user:{...user,id:sessionActor},access_token:'test-token'},loading:false}
 return ({children}:{children:React.ReactNode})=>createElement(AuthContext.Provider,{value:auth},
  createElement(QueryClientProvider,{client},children))
}
afterEach(()=>{vi.unstubAllGlobals();localStorage.clear();clearChatSnapshot()})
describe('5.61 parallel read chain',()=>{
 it('starts tenant, exact conversation and exact messages before tenant resolution without rendering synthetic thread authority',async()=>{
  let release!:(value:Response)=>void
  const tenant=new Promise<Response>(resolve=>{release=resolve})
  const calls:string[]=[]
  vi.stubGlobal('fetch',vi.fn(async(input:RequestInfo|URL)=>{
   const url=String(input);calls.push(url)
   if(url.endsWith('/api/tenant/current'))return tenant
   if(url.includes('/messages?'))return response([{id:'message-1',thread_id:'thread-1',role:'assistant',content:'TEST complete',created_at:'2026-11-05T00:00:00Z'}])
   return response({id:'thread-1',tenant_id:'tenant-a',agent_status:'idle'})
  }))
  const client=new QueryClient({defaultOptions:{queries:{retry:false}}})
  const view=renderHook(()=>useChatThread('thread-1'),{wrapper:wrapper(client)})
  await waitFor(()=>expect(calls).toEqual(expect.arrayContaining([
   'http://core.test/api/tenant/current','http://core.test/api/chat/threads/thread-1?tenant_id=tenant-a',
   'http://core.test/api/chat/threads/thread-1/messages?tenant_id=tenant-a&limit=20'])))
  expect(client.getQueryData(chatQueryKeys.currentTenant)).toBeUndefined()
  release(response({id:'tenant-a'}))
  await waitFor(()=>expect(client.getQueryData(chatQueryKeys.currentTenant)).toBe('tenant-a'))
  expect(calls.filter(url=>url.endsWith('/api/tenant/current'))).toHaveLength(1)
  view.unmount();client.clear()
 })
 it('does not speculate with a user identity that does not match the authenticated session',async()=>{
  const calls:string[]=[]
  vi.stubGlobal('fetch',vi.fn(async(input:RequestInfo|URL)=>{calls.push(String(input));return new Promise<Response>(()=>{})}))
  const client=new QueryClient({defaultOptions:{queries:{retry:false}}})
  const view=renderHook(()=>useChatThread('thread-1'),{wrapper:wrapper(client,'user-b')})
  expect(view.result.current.fetchStatus).toBe('idle')
  expect(calls).toHaveLength(0)
  view.unmount();client.clear()
 })
})

describe('5.61 initial snapshot and authoritative reconciliation',()=>{
 it.each(['idle', null])('paints old scoped rows and replaces changed/deleted server rows exactly for settled state %s',async(agentStatus)=>{
  const scope={userId:'user-a',tenantId:'tenant-a',threadId:'thread-1'}
  const old={id:'kept',thread_id:'thread-1',role:'assistant' as const,content:'TEST old',created_at:'2026-11-05T00:00:00Z',reasoning_content:null,used_snippets:null,sources:null}
  saveChatSnapshot(scope,{messages:[old,{...old,id:'deleted'}],updatedAt:old.created_at,isComplete:true,generation:getChatSnapshotGeneration()})
  let release!:()=>void
  const hold=new Promise<void>(resolve=>{release=resolve})
  const canonical=[{...old,content:'TEST edited by server'}]
  const fetch=vi.fn(async(input:RequestInfo|URL)=>{
   const url=String(input)
   if(url.endsWith('/api/tenant/current'))return response({id:'tenant-a'})
   if(url.includes('/messages?')){await hold;return response(canonical)}
   return response({id:'thread-1',tenant_id:'tenant-a',agent_status:agentStatus,updated_at:'2026-11-05T00:01:00Z'})
  })
  vi.stubGlobal('fetch',fetch)
  const client=new QueryClient({defaultOptions:{queries:{retry:false}}})
  const view=renderHook(()=>useChatMessages('thread-1'),{wrapper:wrapper(client)})
  expect(view.result.current.data?.map(row=>row.id)).toEqual(['kept','deleted'])
  expect(view.result.current.dataUpdatedAt).toBe(1)
  await waitFor(()=>expect(fetch.mock.calls.some(([input])=>String(input).includes('/messages?'))).toBe(true))
  release()
  await waitFor(()=>expect(view.result.current.data).toEqual(canonical))
  await waitFor(()=>expect(loadChatSnapshot(scope)?.messages).toEqual(canonical))
  expect(loadChatSnapshot(scope)?.updatedAt).toBe('2026-11-05T00:01:00Z')
  view.unmount();client.clear()
 })
})


it('starts the three reads together only after auth settles, without discarding an earlier tenant read',async()=>{
 let ready=false
 const calls:string[]=[]
 vi.stubGlobal('fetch',vi.fn(async(input:RequestInfo|URL)=>{
  const url=String(input);calls.push(url)
  if(url.endsWith('/api/tenant/current'))return response({id:'tenant-a'})
  if(url.includes('/messages?'))return response([])
  return response({id:'thread-1',tenant_id:'tenant-a',agent_status:null})
 }))
 const client=new QueryClient({defaultOptions:{queries:{retry:false}}})
 const Provider=({children}:{children:React.ReactNode})=>{
  const auth:any={user:ready?user:null,session:ready?{user}:null,loading:!ready}
  return createElement(AuthContext.Provider,{value:auth},createElement(QueryClientProvider,{client},children))
 }
 const view=renderHook(()=>useChatThread('thread-1'),{wrapper:Provider})
 expect(calls).toHaveLength(0)
 ready=true;view.rerender()
 await waitFor(()=>expect(calls.filter(url=>url.includes('/api/chat/threads/'))).toHaveLength(2))
 expect(calls.filter(url=>url.endsWith('/api/tenant/current'))).toHaveLength(1)
 view.unmount();client.clear()
})

it('uses the existing authoritative tenant read when the session has no default claim, ignoring a user-editable foreign hint',async()=>{
 let release!:(response:Response)=>void
 const tenant=new Promise<Response>(resolve=>{release=resolve})
 const calls:string[]=[]
 const raw={id:'legacy',thread_id:'thread-1',role:'assistant' as const,content:'TEST legacy settled',created_at:'2026-11-05T00:00:00Z',reasoning_content:null,used_snippets:null,sources:null}
 vi.stubGlobal('fetch',vi.fn(async(input:RequestInfo|URL)=>{
  const url=String(input);calls.push(url)
  if(url.endsWith('/api/tenant/current'))return tenant
  if(url.includes('/messages?'))return response([raw])
  return response({id:'thread-1',tenant_id:'tenant-a',agent_status:null,updated_at:raw.created_at})
 }))
 const authUser={...user,app_metadata:{},user_metadata:{tenant_id:'tenant-foreign'}}
 const auth:any={user:authUser,session:{user:authUser},loading:false}
 const client=new QueryClient({defaultOptions:{queries:{retry:false}}})
 const Provider=({children}:{children:React.ReactNode})=>createElement(AuthContext.Provider,{value:auth},createElement(QueryClientProvider,{client},children))
 const view=renderHook(()=>useChatMessages('thread-1'),{wrapper:Provider})
 await waitFor(()=>expect(calls).toEqual(['http://core.test/api/tenant/current']))
 release(response({id:'tenant-a'}))
 await waitFor(()=>expect(loadChatSnapshot({userId:'user-a',tenantId:'tenant-a',threadId:'thread-1'})?.messages).toEqual([raw]))
 expect(calls.some(url=>url.includes('tenant-foreign'))).toBe(false)
 view.unmount();client.clear()
})
