import Fastify from 'fastify'
import { beforeEach, expect, it, vi } from 'vitest'
const m=vi.hoisted(()=>({recover:vi.fn(),authenticated:true}))
vi.mock('../../config/database',()=>({getDatabase:()=>({fixture:true})}))
vi.mock('../../middleware/auth',()=>({requireAuth:async(request:any)=>{
  if(m.authenticated){request.tenantId='server-tenant';request.user={id:'server-user'}}
}}))
vi.mock('../../services/chat/memory-pass/ChatMemoryPassRecovery',()=>({
  recoverChatMemoryPass:m.recover,
  ChatMemoryPassRecoveryError:class extends Error{constructor(readonly code:string){super(code)}}
}))
import { ChatMemoryPassRecoveryError } from '../../services/chat/memory-pass/ChatMemoryPassRecovery'
import { registerChatMemoryPassRecoveryRoute } from './memory-pass-recovery'
const turn='11111111-1111-4111-8111-111111111111'
async function post(payload:unknown={},id=turn){const app=Fastify();registerChatMemoryPassRecoveryRoute(app)
  try{return await app.inject({method:'POST',url:`/api/chat/turns/${id}/memory-pass/recovery`,payload})}finally{await app.close()}}
beforeEach(()=>{vi.clearAllMocks();m.authenticated=true;m.recover.mockResolvedValue({prepared_job_id:'job',run_id:'run',recovery_attempt:1,status:'pending'})})
it('uses authenticated scope and returns the durable job without opening a chat',async()=>{
  const response=await post();expect(response.statusCode).toBe(202)
  expect(m.recover).toHaveBeenCalledWith({fixture:true},{tenantId:'server-tenant',userId:'server-user',turnId:turn})
})
it.each([{tenantId:'foreign'},{userId:'foreign'},{attempt:2},{model:'foreign'},{force:true}])('rejects client authority/attempt overrides %j',async payload=>{
  expect((await post(payload)).statusCode).toBe(400);expect(m.recover).not.toHaveBeenCalled()
})
it('requires authentication and a UUID',async()=>{
  m.authenticated=false;expect((await post()).statusCode).toBe(401)
  m.authenticated=true;expect((await post({},'bad')).statusCode).toBe(400);expect(m.recover).not.toHaveBeenCalled()
})
it.each([['MEMORY_PASS_RECOVERY_NOT_FOUND',404],['MEMORY_PASS_RECOVERY_INELIGIBLE',409],['MEMORY_PASS_RECOVERY_DISABLED',409]] as const)('projects only %s',async(code,status)=>{
  m.recover.mockRejectedValue(new ChatMemoryPassRecoveryError(code))
  const result=await post();expect(result.statusCode).toBe(status);expect(result.json()).toEqual({code})
})
