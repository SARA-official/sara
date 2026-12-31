import Fastify from 'fastify'
import {beforeEach,afterEach,it,expect,vi} from 'vitest'
const mocks=vi.hoisted(()=>({authenticated:true,open:vi.fn()}))
vi.mock('../middleware/auth',()=>({requireAuth:async(request:any,reply:any)=>{
  if(!mocks.authenticated)return reply.code(401).send({error:'Unauthorized'})
  request.tenantId='00000000-0000-4000-8000-000000000001';request.user={id:'10000000-0000-4000-8000-000000000001'}
}}))
vi.mock('../services/EmailGateEmailsService',()=>({emailGateEmailsService:{}}))
vi.mock('../services/EmailReadStateService',()=>({emailReadStateService:{open:mocks.open}}))
vi.mock('../security/serviceRoleKey',()=>({requestPresentsServiceRoleKey:(request:any)=>Boolean(request.headers['x-service-role-key'])}))
vi.mock('../services/EmailReplyJudgmentService',()=>({EmailReplyJudgmentService:class{}}))
import {emailGateEmailsRoutes} from './email-gate-emails'
let server:ReturnType<typeof Fastify>
const account='20000000-0000-4000-8000-000000000001',message='30000000-0000-4000-8000-000000000001',requestId='40000000-0000-4000-8000-000000000001'
const url=`/api/users/email-gate/mailboxes/${account}/messages/${message}/open`
beforeEach(async()=>{mocks.authenticated=true;mocks.open.mockReset().mockResolvedValue({message_id:message,is_read:true,provider_write:'confirmed'});server=Fastify();await server.register(emailGateEmailsRoutes)})
afterEach(async()=>{await server.close()})
it('binds the explicit open command to the authenticated actor and exact route identities',async()=>{
  const response=await server.inject({method:'POST',url,payload:{request_id:requestId}})
  expect(response.statusCode).toBe(200)
  expect(mocks.open).toHaveBeenCalledWith({tenantId:'00000000-0000-4000-8000-000000000001',userId:'10000000-0000-4000-8000-000000000001',accountId:account,messageId:message,requestId})
})
it('denies model/service sources, caller-supplied scope and mark-unread before provider work',async()=>{
  for(const headers of [{'x-source':'canonical-agent'},{'x-source':'tool-broker'},{'x-actor-type':'system'},{'x-service-role-key':'test'}])
    expect((await server.inject({method:'POST',url,headers,payload:{request_id:requestId}})).statusCode).toBe(403)
  for(const extra of [{tenant_id:account},{is_read:false}])
    expect((await server.inject({method:'POST',url,payload:{request_id:requestId,...extra}})).statusCode).toBe(400)
  mocks.authenticated=false
  expect((await server.inject({method:'POST',url,payload:{request_id:requestId}})).statusCode).toBe(401)
  expect(mocks.open).not.toHaveBeenCalled()
})
