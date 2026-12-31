import Fastify from 'fastify'
import {beforeEach,afterEach,it,expect,vi} from 'vitest'
const mocks=vi.hoisted(()=>({authenticated:true,open:vi.fn(),list:vi.fn(),listMetrics:vi.fn()}))
vi.mock('../middleware/auth',()=>({requireAuth:async(request:any,reply:any)=>{
  if(!mocks.authenticated)return reply.code(401).send({error:'Unauthorized'})
  request.tenantId='00000000-0000-4000-8000-000000000001';request.user={id:'10000000-0000-4000-8000-000000000001'}
}}))
vi.mock('../services/EmailGateEmailsService',()=>({emailGateEmailsService:{list:mocks.list,listMetrics:mocks.listMetrics}}))
vi.mock('../services/EmailReadStateService',()=>({emailReadStateService:{}}))
vi.mock('../services/EmailSummaryOnDemandService',()=>({emailSummaryOnDemandService:{summarize:mocks.open},runWithHumanEmailSummary:(_actor:any,work:()=>unknown)=>work()}))
vi.mock('../security/serviceRoleKey',()=>({requestPresentsServiceRoleKey:(request:any)=>Boolean(request.headers['x-service-role-key'])}))
vi.mock('../services/EmailReplyJudgmentService',()=>({EmailReplyJudgmentService:class{}}))
import {emailGateEmailsRoutes} from './email-gate-emails'
let server:ReturnType<typeof Fastify>
const account='20000000-0000-4000-8000-000000000001',message='30000000-0000-4000-8000-000000000001',requestId='40000000-0000-4000-8000-000000000001'
const url=`/api/users/email-gate/emails/${message}/summary`
beforeEach(async()=>{mocks.authenticated=true;mocks.open.mockReset().mockResolvedValue({http:200,body:{ai_summary:'TEST summary',status:'completed'}});server=Fastify();await server.register(emailGateEmailsRoutes)})
afterEach(async()=>{await server.close()})
it('binds the summary command to the authenticated actor and exact mail',async()=>{
  const response=await server.inject({method:'POST',url,payload:{request_id:requestId}})
  expect(response.statusCode).toBe(200)
  expect(mocks.open).toHaveBeenCalledWith({tenantId:'00000000-0000-4000-8000-000000000001',userId:'10000000-0000-4000-8000-000000000001',messageId:message,requestId})
})
it('denies model/service sources, caller-supplied scope and summary before model work',async()=>{
  for(const headers of [{'x-source':'canonical-agent'},{'x-source':'B'},{'x-source':'C'},{'x-source':'model'},{'x-source':'tool-broker'},{'x-actor-type':'system'},{'x-service-role-key':'test'}])
    expect((await server.inject({method:'POST',url,headers,payload:{request_id:requestId}})).statusCode).toBe(403)
  for(const extra of [{tenant_id:account},{ai_summary:'client text'}])
    expect((await server.inject({method:'POST',url,payload:{request_id:requestId,...extra}})).statusCode).toBe(400)
  mocks.authenticated=false
  expect((await server.inject({method:'POST',url,payload:{request_id:requestId}})).statusCode).toBe(401)
  expect(mocks.open).not.toHaveBeenCalled()
})

it.each([
  { offset: 0, returned: 10 },
  { offset: 10, returned: 3 },
])('returns exact metrics for offset $offset with the authenticated scope and page selectors', async ({ offset, returned }) => {
  const result = { meta: { total: 13, returned, limit: 10, offset }, metrics: { total_rows: 13 } }
  mocks.listMetrics.mockResolvedValueOnce(result)

  const response = await server.inject({
    method: 'GET',
    url: `/api/users/email-gate/emails/metrics?source_account_ids=${account}&limit=10&offset=${offset}&lane_a_decision=keep_normal&prepared_only=true&defer_totals=true`,
  })

  expect(response.statusCode).toBe(200)
  expect(response.json()).toEqual(result)
  expect(mocks.listMetrics).toHaveBeenCalledWith({
    tenantId: '00000000-0000-4000-8000-000000000001',
    userId: '10000000-0000-4000-8000-000000000001',
    source_account_ids: [account],
    limit: 10,
    offset,
    lane_a_decision: 'keep_normal',
    prepared_only: true,
    defer_totals: true,
  })
  expect(mocks.list).not.toHaveBeenCalled()
})
