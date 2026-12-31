import {createElement,useEffect} from 'react'
import {useQuery, useQueryClient} from '@tanstack/react-query'
import {act,render,screen,waitFor,cleanup} from '@testing-library/react'
import {afterEach,beforeEach,describe,expect,it,vi} from 'vitest'
vi.mock('./supabase/client',()=>({supabase:()=>({auth:{getSession:async()=>({data:{session:null},error:null})}})}))
import {AuthContext} from './supabase/auth-context'
import {QueryProvider} from './query-client'
import {ACTIVE_WORKSPACE_CHANGE_EVENT,clearActiveWorkspaceId,setActiveWorkspaceId} from './active-workspace'
import {clearChatSnapshot,getChatSnapshotGeneration,saveChatSnapshot} from './chat-snapshot'
const scope={tenantId:'tenant-a',userId:'user-a',threadId:'thread-a'}
const row={id:'row-a',thread_id:'thread-a',role:'assistant' as const,content:'TEST foreign text',created_at:'2026-11-05T00:00:00Z',reasoning_content:null,used_snippets:null,sources:null}
let client:ReturnType<typeof useQueryClient>
function Probe(){client=useQueryClient();const read=useQuery({queryKey:['chat','threads','thread-a','messages'],queryFn:async()=>[],enabled:false});return <div>{JSON.stringify(read.data??[])}</div>}
function Tree({userId}:{userId:string|null}){const auth:any={user:userId?{id:userId}:null,session:userId?{user:{id:userId}}:null,loading:false};return createElement(AuthContext.Provider,{value:auth},createElement(QueryProvider,null,createElement(Probe)))}
beforeEach(()=>{localStorage.clear();sessionStorage.clear();clearChatSnapshot()})
afterEach(()=>{cleanup();localStorage.clear();sessionStorage.clear();vi.restoreAllMocks()})
describe('5.61 private cache lifecycle',()=>{
 it.each(['logout','user change','workspace change'])('%s removes snapshot and mounted chat rows before the next scope paints',async change=>{
  const view=render(<Tree userId="user-a"/>);
  const original=client!;
  const generation=getChatSnapshotGeneration();
  expect(saveChatSnapshot(scope,{messages:[row],updatedAt:row.created_at,isComplete:true,generation})).toBe(true)
  act(()=>{client.setQueryData(['chat','threads','thread-a','messages'],[row])})
  await screen.findByText(/TEST foreign text/)
  if(change==='workspace change')act(()=>setActiveWorkspaceId('user-a','tenant-b'))
  else view.rerender(<Tree userId={change==='logout'?null:'user-b'}/>)
  await waitFor(()=>expect(screen.queryByText(/TEST foreign text/)).toBeNull())
  expect(client!).not.toBe(original)
  expect(Array.from({length:sessionStorage.length},(_,i)=>sessionStorage.getItem(sessionStorage.key(i)!)).join('')).not.toContain('TEST foreign text')
  expect(saveChatSnapshot(scope,{messages:[row],updatedAt:row.created_at,isComplete:true,generation})).toBe(false)
 })
})

it('clears a previous actor snapshot on a fresh app mount before any chat opens',()=>{
 const generation=getChatSnapshotGeneration()
 expect(saveChatSnapshot(scope,{messages:[row],updatedAt:row.created_at,isComplete:true,generation})).toBe(true)
 render(<Tree userId="user-b"/>)
 expect(screen.queryByText(/TEST foreign text/)).toBeNull()
 expect(Array.from({length:sessionStorage.length},(_,i)=>sessionStorage.getItem(sessionStorage.key(i)!)).join('')).not.toContain('TEST foreign text')
})

it('keeps the matching actor snapshot during a normal warm reload',()=>{
 setActiveWorkspaceId('user-a','tenant-a')
 saveChatSnapshot(scope,{messages:[row],updatedAt:row.created_at,isComplete:true,generation:getChatSnapshotGeneration()})
 render(<Tree userId="user-a"/>)
 expect(sessionStorage.length).toBe(1)
 expect(sessionStorage.getItem(sessionStorage.key(0)!)).toContain('TEST foreign text')
})

it('waits for auth hydration before deciding whether the previous snapshot belongs to this session',()=>{
 setActiveWorkspaceId('user-a','tenant-a')
 saveChatSnapshot(scope,{messages:[row],updatedAt:row.created_at,isComplete:true,generation:getChatSnapshotGeneration()})
 const pending:any={user:null,session:null,loading:true}
 const settled:any={user:{id:'user-a'},session:{user:{id:'user-a'}},loading:false}
 const tree=(auth:any)=>createElement(AuthContext.Provider,{value:auth},createElement(QueryProvider,null,createElement(Probe)))
 const view=render(tree(pending))
 expect(sessionStorage.length).toBe(1)
 view.rerender(tree(settled))
 expect(sessionStorage.getItem(sessionStorage.key(0)!)).toContain('TEST foreign text')
})

it('clears another workspace snapshot on initial mount',()=>{
 setActiveWorkspaceId('user-a','tenant-b')
 saveChatSnapshot(scope,{messages:[row],updatedAt:row.created_at,isComplete:true,generation:getChatSnapshotGeneration()})
 render(<Tree userId="user-a"/>)
 expect(sessionStorage.length).toBe(0)
})

it('drops text and old private query rows when another tab changes the current actor workspace',async()=>{
 setActiveWorkspaceId('user-a','tenant-a')
 render(<Tree userId="user-a"/>)
 saveChatSnapshot(scope,{messages:[row],updatedAt:row.created_at,isComplete:true,generation:getChatSnapshotGeneration()})
 act(()=>client.setQueryData(['chat','threads','thread-a','messages'],[row]))
 await screen.findByText(/TEST foreign text/)
 act(()=>{
  localStorage.setItem('sara.active-workspace:user-a','tenant-b')
  window.dispatchEvent(new StorageEvent('storage',{storageArea:localStorage,key:'sara.active-workspace:user-a',newValue:'tenant-b',oldValue:'tenant-a'}))
 })
 await waitFor(()=>expect(screen.queryByText(/TEST foreign text/)).toBeNull())
 expect(sessionStorage.length).toBe(0)
})

it('clears a persisted snapshot when the app starts already signed out',()=>{
 saveChatSnapshot(scope,{messages:[row],updatedAt:row.created_at,isComplete:true,generation:getChatSnapshotGeneration()})
 render(<Tree userId={null}/>)
 expect(sessionStorage.length).toBe(0)
})

/* Every way from one scope to another: does the tree below mount again, and with an empty cache? Only the
   two arrivals at the top keep it (mounting again emptied the chat's field while somebody typed). */
describe('what a change of scope does to the cache',()=>{
 const U='11111111-1111-4111-8111-111111111111',V='22222222-2222-4222-8222-222222222222'
 const W='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',X='bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
 type Auth={user:string|null;meta?:string;loading?:boolean}
 const stored=(user:string)=>`sara.active-workspace:${user}`
 let mounts=0,told:unknown[]=[]
 const listen=(event:Event)=>told.push((event as CustomEvent).detail)
 function Below(){client=useQueryClient();useEffect(()=>{mounts+=1},[]);return null}
 const tree=({user,meta,loading=false}:Auth)=>{
  const person=user?{id:user,user_metadata:meta?{tenant_id:meta}:{}}:null
  const auth:any={user:person,session:person?{user:person}:null,loading}
  return createElement(AuthContext.Provider,{value:auth},createElement(QueryProvider,null,createElement(Below)))
 }
 /** Core's answer to /api/me brings only this cookie, and nobody is told. */
 const coreNames=(user:string,workspace:string)=>{document.cookie=`sara.active-workspace=${encodeURIComponent(`v1:${user}:${workspace}`)}; Path=/`}
 const otherTabChooses=(workspace:string,tell=true)=>{
  const oldValue=localStorage.getItem(stored(U))
  localStorage.setItem(stored(U),workspace)
  if(tell)window.dispatchEvent(new StorageEvent('storage',{storageArea:localStorage,key:stored(U),newValue:workspace,oldValue}))
 }
 beforeEach(()=>{mounts=0;told=[];window.addEventListener(ACTIVE_WORKSPACE_CHANGE_EVENT,listen)})
 afterEach(()=>{
  window.removeEventListener(ACTIVE_WORKSPACE_CHANGE_EVENT,listen)
  cleanup();clearActiveWorkspaceId(U);clearActiveWorkspaceId(V)
  document.cookie='sara.active-workspace=; Path=/; Max-Age=0'
 })

 const none:Auth={user:null,loading:true}
 const transitions:Array<{name:string;before:Auth[];stored?:string;named?:string;change?:()=>void;after:Auth;kept:boolean}>=[
  {name:'first auth answer, no workspace stored',before:[none],after:{user:U},kept:true},
  {name:'first auth answer, workspace stored',before:[none],stored:W,after:{user:U},kept:true},
  {name:'same user, no workspace -> the one Core names',before:[none,{user:U}],change:()=>coreNames(U,W),after:{user:U},kept:true},
  {name:'same user and workspace, new token',before:[none,{user:U}],stored:W,after:{user:U},kept:true},
  {name:'workspace of the auth metadata -> Core names the same',before:[none,{user:U,meta:W}],change:()=>coreNames(U,W),after:{user:U,meta:W},kept:true},
  {name:'stored workspace, Core names another: the stored one stays',before:[none,{user:U}],stored:W,change:()=>coreNames(U,X),after:{user:U},kept:true},

  {name:'no workspace -> one chosen here',before:[none,{user:U}],change:()=>setActiveWorkspaceId(U,W),after:{user:U},kept:false},
  {name:'no workspace -> one chosen in another tab',before:[none,{user:U}],change:()=>otherTabChooses(W),after:{user:U},kept:false},
  {name:'no workspace -> chosen in another tab, seen before the tab is told',before:[none,{user:U}],change:()=>otherTabChooses(W,false),after:{user:U},kept:false},
  {name:'no workspace -> Core names one, another is chosen before it is seen',before:[none,{user:U}],change:()=>{coreNames(U,W);setActiveWorkspaceId(U,X)},after:{user:U},kept:false},
  {name:'no workspace -> one named for another user',before:[none,{user:U}],change:()=>coreNames(V,W),after:{user:V},kept:false},
  {name:'workspace -> another one chosen here',before:[none,{user:U}],stored:W,change:()=>setActiveWorkspaceId(U,X),after:{user:U},kept:false},
  {name:'workspace -> another one chosen in another tab',before:[none,{user:U}],stored:W,change:()=>otherTabChooses(X),after:{user:U},kept:false},
  {name:'workspace Core named -> another one',before:[none,{user:U}],named:W,change:()=>setActiveWorkspaceId(U,X),after:{user:U},kept:false},
  {name:'workspace -> none',before:[none,{user:U}],stored:W,change:()=>clearActiveWorkspaceId(U),after:{user:U},kept:false},
  {name:'workspace Core named -> none',before:[none,{user:U}],named:W,change:()=>clearActiveWorkspaceId(U),after:{user:U},kept:false},
  {name:'workspace of the auth metadata -> Core names another',before:[none,{user:U,meta:X}],change:()=>coreNames(U,W),after:{user:U,meta:X},kept:false},
  {name:'no workspace -> one arrives in the auth metadata',before:[none,{user:U}],after:{user:U,meta:W},kept:false},
  {name:'signed in, workspace stored -> signed out',before:[none,{user:U}],stored:W,after:{user:null},kept:false},
  {name:'signed in, no workspace -> signed out',before:[none,{user:U}],after:{user:null},kept:false},
  {name:'signed in, workspace Core named -> signed out',before:[none,{user:U}],named:W,after:{user:null},kept:false},
  {name:'user -> another user',before:[none,{user:U}],stored:W,after:{user:V},kept:false},
  {name:'user -> another user in the same workspace',before:[none,{user:U}],stored:W,change:()=>localStorage.setItem(stored(V),W),after:{user:V},kept:false},
  {name:'signed out -> signed in',before:[none,{user:null}],after:{user:U},kept:false},
  {name:'signed out in between -> the same user again',before:[none,{user:U},{user:null}],stored:W,after:{user:U},kept:false},
 ]
 it.each(transitions)('$name: kept $kept',({before,stored:own,named,change,after,kept})=>{
  if(own)localStorage.setItem(stored(U),own)
  const view=render(tree(before[0]!))
  for(const step of before.slice(1))view.rerender(tree(step))
  if(named){coreNames(U,named);view.rerender(tree(before.at(-1)!))}
  const earlier=client,mounted=mounts
  act(()=>earlier.setQueryData(['private'],'TEST private'))
  act(()=>change?.())
  view.rerender(tree(after))
  expect(client===earlier).toBe(kept)
  expect(client.getQueryData(['private'])).toBe(kept?'TEST private':undefined)
  expect(mounts>mounted).toBe(!kept)
 })

 it('tells the readers below about the workspace Core named, once, and keeps the saved conversation',()=>{
  const view=render(tree(none))
  view.rerender(tree({user:U}))
  saveChatSnapshot({...scope,tenantId:W,userId:U},{messages:[row],updatedAt:row.created_at,isComplete:true,generation:getChatSnapshotGeneration()})
  coreNames(U,W)
  view.rerender(tree({user:U}))
  view.rerender(tree({user:U}))
  expect(told).toEqual([{userId:U,tenantId:W,named:true}])
  expect(sessionStorage.length).toBe(1)
 })
})
