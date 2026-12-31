import { randomUUID } from 'node:crypto'
import type { Kysely } from 'kysely'
import type { Database } from '../config/database'
import { KyselyAIPriceCatalog } from '../ai-runtime/usage/pricing/AIUsagePricingService'
import { calculateProratedMicros } from '../ai-runtime/usage/pricing/pricing'
import { readBootstrap } from './b-memory-replay-shadow'

/** Shadow reservation: actual TEST policy/counter + canonical prices; no persisted reservation. */
export function replayBudget(db:Kysely<Database>,starts:any[]){
 let localReserved=0n
 const decisions:any[]=[]
 return{
  decisions,
  async reserve(input:any){
   const attempt=starts.find(x=>x.attemptId===input.attemptId)
   if(!attempt||input.tenantId!=='00000000-0000-4000-8000-000000000001')throw Error('REPLAY_BUDGET_SCOPE_INVALID')
   const policies=readBootstrap(`select distinct on (p.period_kind) p.id,p.budget_key,p.currency,p.mode,p.limit_micros::text,p.warning_threshold_bps,p.period_kind,
    date_trunc(p.period_kind,now() at time zone 'UTC') at time zone 'UTC' as period_start,
    (date_trunc(p.period_kind,now() at time zone 'UTC')+case when p.period_kind='day' then interval '1 day' else interval '1 month' end) at time zone 'UTC' as period_end,
    coalesce(c.known_liability_micros,0)::text as known_liability,coalesce(c.unknown_liability_count,0)::text as unknown_liability
    from public.ai_budget_policy_version p left join public.ai_budget_period_counter c on c.tenant_id='${input.tenantId}' and c.budget_key=p.budget_key and c.currency=p.currency and c.period_kind=p.period_kind and c.period_start=date_trunc(p.period_kind,now() at time zone 'UTC') at time zone 'UTC'
    where p.budget_key='ai-cost-test' and p.currency='USD' and p.period_timezone='UTC' and p.mode='enforce' and p.effective_from<=now() and now()<p.effective_until and (p.scope='platform' or p.tenant_id='${input.tenantId}') order by p.period_kind,case when p.scope='tenant' then 0 else 1 end,p.effective_from desc`)
   if(!policies.some(p=>p.period_kind==='day'))throw Error('REPLAY_NO_ACTIVE_ENFORCED_TEST_BUDGET')
   const catalog=new KyselyAIPriceCatalog(db)
   let estimate=0n
   // Use the full requested output maximum, conservatively above the gateway's empirical reserve.
   for(const [sku,quantity]of [['input_tokens',input.estimate.inputQuantity],['output_tokens',BigInt(attempt.requestMaxOutputTokens)]] as const){
    if(quantity===undefined)throw Error('REPLAY_BUDGET_BOUND_MISSING')
    const price=await catalog.resolve({tenantId:input.tenantId,resolvedProvider:attempt.resolvedProvider,credentialAlias:attempt.credentialId??null,exactModel:attempt.resolvedModel,protocol:attempt.protocol,sku,unit:'token',currency:'USD',occurredAt:attempt.startedAt,promptTokens:{mode:'conservative',upperBound:input.estimate.inputQuantity}})
    if(!price)throw Error('REPLAY_EXACT_PRICE_MISSING')
    estimate+=calculateProratedMicros({rateMicros:price.rateMicros,quantity,unitQuantity:price.unitQuantity})
   }
   const reservations=policies.map(p=>{
    const known=BigInt(p.known_liability)+localReserved,limit=BigInt(p.limit_micros),wouldBlock=known+estimate>limit
    return{reservationId:randomUUID(),policyVersionId:p.id,budgetKey:p.budget_key,currency:p.currency,policyMode:p.mode,periodStart:new Date(p.period_start),periodEnd:new Date(p.period_end),estimateAmountMicros:estimate,estimateQuality:'known',limitMicros:limit,currentKnownLiabilityMicros:known,currentUnknownLiabilityCount:Number(p.unknown_liability),utilizationBps:limit?known*10000n/limit:10000n,warning:wouldBlock,wouldBlock,decisionQuality:'complete',duplicate:false}
   })
   const wouldBlock=reservations.some(r=>r.wouldBlock)
   decisions.push({budget_key:'ai-cost-test',estimated_full_bound_micros:estimate.toString(),would_block:wouldBlock,limits:reservations.map(r=>({policy_id:r.policyVersionId,limit_micros:r.limitMicros.toString(),known_liability_micros:r.currentKnownLiabilityMicros.toString()}))})
   if(!wouldBlock)localReserved+=estimate
   return{configured:true,mode:'enforce',enforcementActive:true,wouldBlock,quality:'complete',reservations}
  },
  async settleActual(){return[]},async retainUnknownLiability(){return[]},async releaseNotDelivered(){return[]},async expireStale(){return 0},
 }
}
