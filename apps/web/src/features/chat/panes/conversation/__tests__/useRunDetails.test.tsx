import {act,cleanup,renderHook} from '@testing-library/react'
import {QueryClient,QueryClientProvider} from '@tanstack/react-query'
import {afterEach,beforeEach,expect,it,vi} from 'vitest'
import {useRunDetails} from '../useRunDetails'
const m=vi.hoisted(()=>({read:vi.fn()}))
vi.mock('@/lib/api/chat-run-details',()=>({fetchChatRunDetails:m.read}))
vi.mock('@/lib/supabase/auth-context',async()=>({AuthContext:(await import('react')).createContext(null)}))
vi.mock('@/lib/active-workspace',()=>({ACTIVE_WORKSPACE_CHANGE_EVENT:'test-workspace-change',getActiveWorkspaceId:()=>''}))
let client:QueryClient
const wrapper=({children}:{children:React.ReactNode})=><QueryClientProvider client={client}>{children}</QueryClientProvider>
const advance=async(ms:number)=>{await act(async()=>{await vi.advanceTimersByTimeAsync(ms)})}
beforeEach(()=>{vi.useFakeTimers();vi.setSystemTime(new Date('2026-11-04T10:00:00Z'));m.read.mockReset();client=new QueryClient({defaultOptions:{queries:{retry:false,gcTime:0}}})})
afterEach(()=>{cleanup();client.clear();vi.useRealTimers()})
it('polls queued and running results, then stops at the terminal receipt',async()=>{
 let calls=0;m.read.mockImplementation(async()=>({run:{finished_at:'2026-11-04T10:00:00Z'},memory_pass:{status:['queued','running','completed'][Math.min(calls++,2)]}}))
 renderHook(()=>useRunDetails('run',true),{wrapper});await advance(1);await advance(2000);await advance(2000);expect(m.read).toHaveBeenCalledTimes(3);await advance(60000);expect(m.read).toHaveBeenCalledTimes(3)
})
it('delivers a receipt on its originating turn even when the pass settles after 45 seconds',async()=>{
 const started=Date.now()
 m.read.mockImplementation(async()=>({run:{finished_at:'2026-11-04T10:00:00Z'},memory_pass:{status:Date.now()-started<50000?'running':'completed'}}))
 const hook=renderHook(()=>useRunDetails('run',true),{wrapper})
 await advance(48000)
 expect(hook.result.current.data?.memory_pass?.status).toBe('running')
 await advance(2500)
 expect(hook.result.current.data?.memory_pass?.status).toBe('completed')
 const count=m.read.mock.calls.length
 await advance(60000)
 expect(m.read).toHaveBeenCalledTimes(count)
})
it('does not poll a failed pass or fetch a disabled disclosure',async()=>{
 m.read.mockResolvedValue({run:{finished_at:'2026-11-04T10:00:00Z'},memory_pass:{status:'failed'}});const view=renderHook(({enabled})=>useRunDetails('run',enabled),{wrapper,initialProps:{enabled:false}});await advance(10000);expect(m.read).not.toHaveBeenCalled();view.rerender({enabled:true});await advance(60000);expect(m.read).toHaveBeenCalledTimes(1)
})
