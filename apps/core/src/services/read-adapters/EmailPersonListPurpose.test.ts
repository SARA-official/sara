import { beforeEach, describe, expect, it, vi } from 'vitest'
const evaluate=vi.hoisted(()=>vi.fn())
vi.mock('../../ai-runtime/gateway/AIModelGateway',()=>({AIModelGateway:class{evaluateNativeIntent=evaluate}}))
import {judgeEmailPersonListPurpose} from './EmailReadAdapter'
const input={domain:'email' as const,tenantId:'00000000-0000-4000-8000-000000000001',
  userId:'11111111-1111-4111-8111-111111111111',answerContract:'list' as const,count:25,
  question:'Was ist bei Nora offen?',participants:[{name:'Nora',role:'any' as const}]}
describe('5.46 native question projection',()=>{
 beforeEach(()=>evaluate.mockReset())
 it.each(['no_reply_threads','messages'])('uses the typed semantic choice %s without deriving vocabulary',async choice=>{
  evaluate.mockResolvedValue({status:'completed',answers:{projection:{type:'choice',choice,confidence:0.95}}})
  expect(await judgeEmailPersonListPurpose(input)).toBe(choice)
  expect(evaluate.mock.calls[0]![0]).toMatchObject({runtime_context:{tenant_id:input.tenantId,user_id:input.userId,
    runtime_key:'canonical_agent.tool_intent_normalizer'},state:{question:input.question,participants:input.participants}})
  const finite=JSON.parse(JSON.stringify(evaluate.mock.calls[0]![0].state))
  expect(finite).toEqual(evaluate.mock.calls[0]![0].state)
 })
 it.each([{status:'unavailable'}, {status:'completed',answers:{projection:{type:'choice',choice:'no_reply_threads',confidence:0.1}}},
  {status:'completed',answers:{projection:{type:'choice',choice:'send',confidence:1}}}])('never substitutes an unavailable or invalid judgment',async result=>{
  evaluate.mockResolvedValue(result);expect(await judgeEmailPersonListPurpose(input)).toBe('unknown')
 })
})
