import { createHash } from 'node:crypto'
import { beforeEach, describe, expect, it, vi } from 'vitest'
const mocks=vi.hoisted(()=>({ config:vi.fn(),complete:vi.fn(),resolve:vi.fn(),fence:vi.fn(),transcript:vi.fn(),access:vi.fn(),unit:vi.fn() }))
vi.mock('../../AIService',()=>({AIService:class {
  constructor(config:unknown){mocks.config(config)}
  chatCompletionWithTools=mocks.complete
}}))
vi.mock('../../../ai-runtime/workloads/PersistentAIWorkloadResolver',()=>({PersistentAIWorkloadResolver:class {resolve=mocks.resolve}}))
vi.mock('../../TenantAccessService',()=>({TenantAccessService:class {resolveTenantContextFresh=mocks.access}}))
vi.mock('../../retrieval/ChatReadGatewayService',()=>({ChatReadGatewayService:class {transcript=mocks.transcript}}))
vi.mock('../../atomic-units/KnowledgeRetractionService',()=>({KnowledgeRetractionService:class {readReceiptUnit=mocks.unit}}))
vi.mock('../../atomic-units/AtomicUnitStore',()=>({stableHash:()=> 'test-statement-hash'}))
vi.mock('../../atomic-units/AtomicUnitGovernedSemanticAdapter',()=>({
  CHAT_RULE_SCOPE_REINTERPRETATION:'test-scope',readLegacyChatRuleScopeFence:mocks.fence,
  legacyChatRuleHasTestMarker:()=>false,reinterpretLegacyChatRuleScope:vi.fn(),
}))
import {ChatMemoryPassRuleScopeReinterpretation} from './ChatMemoryPassRuleScopeReinterpretation'
const tenantId='00000000-0000-4000-8000-000000000001',userId='84485db2-0c69-411a-bb35-39eeb31349f1'
const threadId='10000000-0000-4000-8000-000000000001',messageId='20000000-0000-4000-8000-000000000001'
const text='TEST 4.20 write clearly'
beforeEach(()=>{
  vi.clearAllMocks()
  mocks.access.mockResolvedValue({tenantId,memberships:[{tenant_id:tenantId,role:'user'}]})
  mocks.unit.mockResolvedValue({activated:true,assessment:{authority_class:'user_explicit'},value:{type:'string',value:text}})
  mocks.fence.mockResolvedValue({digest:'same-fence',threadId,sources:[{message_id:messageId,source_text_hash:createHash('md5').update(text).digest('hex')}]})
  mocks.transcript.mockResolvedValue({status:'success',threads:[{messages:[{ref:`chat_message:${messageId}`,role:'user',content:text,truncated:false}]}],continuation_token:null})
  mocks.complete.mockResolvedValue({toolCalls:[{name:'rule_scope',arguments:{scope:'user'}}],outputLimitReached:false})
})
describe('rule_scope workload Thinking policy',()=>{
  it.each([['deepseek','disabled'],['qwen','disabled'],['tokenplan','provider_default']] as const)(
    'keeps the previous %s SDK wire mode explicit',async(provider_name,mode)=>{
      mocks.resolve.mockResolvedValue({execution:{provider:'openai',provider_name,model:'test-model',apiKey:'test-key',maxTokens:100}})
      const plan=await new ChatMemoryPassRuleScopeReinterpretation({} as never).prepare({tenantId,userId,unitId:threadId})
      expect(plan.scope).toBe('user')
      expect(mocks.config).toHaveBeenCalledWith(expect.objectContaining({workload:'knowledge.generation',providerThinkingMode:mode}))
      expect(mocks.complete).toHaveBeenCalledWith(expect.objectContaining({requiredToolName:'rule_scope'}))
    })
})
