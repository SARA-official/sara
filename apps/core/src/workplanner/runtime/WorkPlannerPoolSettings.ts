export const workPlannerLogicalPools = ['database', 'preparation', 'model', 'synthesis'] as const
export type WorkPlannerLogicalPool = (typeof workPlannerLogicalPools)[number]
export type WorkPlannerExecutionPool = 'database' | 'preparation' | 'model'

export interface WorkPlannerPoolLimit {
  global: number
  perTenant: number
}

export type WorkPlannerPoolLimits = Record<WorkPlannerLogicalPool, WorkPlannerPoolLimit>

export interface WorkPlannerPoolEnvironment {
  WORKPLANNER_POOL_DATABASE_GLOBAL_CONCURRENCY: number
  WORKPLANNER_POOL_DATABASE_TENANT_CONCURRENCY: number
  WORKPLANNER_POOL_PREPARATION_GLOBAL_CONCURRENCY: number
  WORKPLANNER_POOL_PREPARATION_TENANT_CONCURRENCY: number
  WORKPLANNER_POOL_MODEL_GLOBAL_CONCURRENCY: number
  WORKPLANNER_POOL_MODEL_TENANT_CONCURRENCY: number
  WORKPLANNER_POOL_SYNTHESIS_GLOBAL_CONCURRENCY: number
  WORKPLANNER_POOL_SYNTHESIS_TENANT_CONCURRENCY: number
}

export const DEFAULT_WORKPLANNER_POOL_LIMITS: WorkPlannerPoolLimits = {
  database: { global: 2, perTenant: 2 },
  preparation: { global: 2, perTenant: 1 },
  model: { global: 4, perTenant: 2 },
  synthesis: { global: 1, perTenant: 1 },
}

export function executionPoolForLogicalPool(
  logicalPool: WorkPlannerLogicalPool
): WorkPlannerExecutionPool {
  return logicalPool === 'synthesis' ? 'model' : logicalPool
}

export function queueKindForExecutionPool(
  executionPool: WorkPlannerExecutionPool
): 'workplanner_database' | 'workplanner_preparation' | 'workplanner_model' {
  if (executionPool === 'database') return 'workplanner_database'
  if (executionPool === 'preparation') return 'workplanner_preparation'
  return 'workplanner_model'
}

export function queueKindForLogicalPool(
  logicalPool: WorkPlannerLogicalPool
):
  | 'workplanner_database'
  | 'workplanner_preparation'
  | 'workplanner_model'
  | 'workplanner_synthesis' {
  if (logicalPool === 'synthesis') return 'workplanner_synthesis'
  return queueKindForExecutionPool(executionPoolForLogicalPool(logicalPool))
}

export function validateWorkPlannerPoolLimits(
  limits: WorkPlannerPoolLimits
): WorkPlannerPoolLimits {
  for (const pool of workPlannerLogicalPools) {
    const value = limits[pool]
    if (
      !Number.isSafeInteger(value.global) ||
      value.global < 1 ||
      value.global > 32 ||
      !Number.isSafeInteger(value.perTenant) ||
      value.perTenant < 1 ||
      value.perTenant > value.global
    ) {
      throw new Error(
        `Invalid WorkPlanner ${pool} pool limits: per-tenant concurrency must be between 1 and global concurrency (${value.global}).`
      )
    }
  }
  return limits
}

export function workerConcurrencyForLogicalPool(
  limits: WorkPlannerPoolLimits,
  logicalPool: WorkPlannerLogicalPool
): number {
  return validateWorkPlannerPoolLimits(limits)[logicalPool].global
}

export function workPlannerPoolLimitsFromEnvironment(
  source: Readonly<WorkPlannerPoolEnvironment>
): WorkPlannerPoolLimits {
  return validateWorkPlannerPoolLimits({
    database: {
      global: source.WORKPLANNER_POOL_DATABASE_GLOBAL_CONCURRENCY,
      perTenant: source.WORKPLANNER_POOL_DATABASE_TENANT_CONCURRENCY,
    },
    preparation: {
      global: source.WORKPLANNER_POOL_PREPARATION_GLOBAL_CONCURRENCY,
      perTenant: source.WORKPLANNER_POOL_PREPARATION_TENANT_CONCURRENCY,
    },
    model: {
      global: source.WORKPLANNER_POOL_MODEL_GLOBAL_CONCURRENCY,
      perTenant: source.WORKPLANNER_POOL_MODEL_TENANT_CONCURRENCY,
    },
    synthesis: {
      global: source.WORKPLANNER_POOL_SYNTHESIS_GLOBAL_CONCURRENCY,
      perTenant: source.WORKPLANNER_POOL_SYNTHESIS_TENANT_CONCURRENCY,
    },
  })
}

export function assertWorkPlannerSpecializedPoolActivation(input: {
  enabled: boolean
  runtimeEnvironment: RuntimeEnvironment
}): void {
  if (input.enabled && input.runtimeEnvironment !== 'dev') {
    throw new Error(
      'Specialized WorkPlanner pools are dev-only until the immutable dev smoke gate is promoted.'
    )
  }
}
import type { RuntimeEnvironment } from '../../config/runtimeEnvironment'
