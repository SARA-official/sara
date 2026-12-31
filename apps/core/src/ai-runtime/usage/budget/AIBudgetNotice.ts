import type { Kysely } from 'kysely'
import type { Database } from '../../../config/database'
import { KyselyAIUsageAccountingRepository, queryCurrentBudgetLiabilities } from '../accounting/AIUsageAccountingRepository'
import { resolveBudgetPolicies } from '../accounting/AIUsageAccountingService'
import type { AICostBudgetKey } from './types'

export interface TenantDailyAIBudget {
  budgetKey: AICostBudgetKey
  used: number
  limit: number
  unknownCount: number
}

/** Same authorized liability projection and policy resolver as the workspace budget panel. */
export async function readTenantDailyAIBudget(
  db: Kysely<Database>, tenantId: string, budgetKey: AICostBudgetKey = 'ai-cost-total', at = new Date()
): Promise<TenantDailyAIBudget | null> {
  const start = new Date(at)
  start.setUTCHours(0, 0, 0, 0)
  const repository = new KyselyAIUsageAccountingRepository(db)
  const [policies, liabilities] = await Promise.all([
    repository.queryBudgetPolicies({ tenantIds: [tenantId], at, currency: 'USD' }),
    queryCurrentBudgetLiabilities(db, { tenantIds: [tenantId], at }),
  ])
  const policy = resolveBudgetPolicies([tenantId], policies).find(({ policy }) =>
    policy.budgetKey === budgetKey && policy.periodKind === 'day' && policy.mode === 'enforce'
  )?.policy
  const row = liabilities.find(row => row.tenantId === tenantId && row.budgetKey === budgetKey &&
    row.currency === 'USD' && row.periodKind === 'day' && row.periodTimezone === 'UTC' &&
    row.periodStart.getTime() === start.getTime())
  if (!policy || !row) return null
  const usedMicros = Number(row.knownLiabilityMicros)
  const limitMicros = Number(policy.limitMicros)
  if (!Number.isSafeInteger(usedMicros) || !Number.isSafeInteger(limitMicros)) return null
  return { budgetKey, used: usedMicros / 1_000_000, limit: limitMicros / 1_000_000,
    unknownCount: row.nonKnownLiabilityCount }
}
