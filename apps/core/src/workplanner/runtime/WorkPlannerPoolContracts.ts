import { z } from 'zod'

import { runtimeEnvironmentValues, type RuntimeEnvironment } from '../../config/runtimeEnvironment'
import { isReleaseSha } from '../../queues/runtimeQueueNames'
import {
  executionPoolForLogicalPool,
  workPlannerLogicalPools,
  type WorkPlannerExecutionPool,
  type WorkPlannerLogicalPool,
} from './WorkPlannerPoolSettings'

const uuid = z.string().uuid()
const positiveGeneration = z
  .union([z.string().regex(/^[1-9][0-9]*$/), z.number().int().positive()])
  .transform(String)

const poolJobSchema = z
  .object({
    tenant_id: uuid,
    user_id: uuid.nullish(),
    run_id: uuid,
    node_id: uuid,
    execution_pool: z.enum(['database', 'preparation', 'model']),
    logical_pool: z.enum(workPlannerLogicalPools),
    node_lease_owner: z.string().trim().min(1).max(200),
    node_lease_generation: positiveGeneration,
    slice_deadline_at: z.string().datetime({ offset: true }),
    runtime_environment: z.enum(runtimeEnvironmentValues),
    ingress_release_sha: z.string().refine(isReleaseSha, 'Invalid ingress release SHA'),
  })
  .strict()
  .superRefine((value, context) => {
    if (executionPoolForLogicalPool(value.logical_pool) !== value.execution_pool) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['execution_pool'],
        message: 'execution_pool does not match logical_pool',
      })
    }
  })

export interface WorkPlannerPoolJobData {
  tenant_id: string
  user_id?: string | null
  run_id: string
  node_id: string
  execution_pool: WorkPlannerExecutionPool
  logical_pool: WorkPlannerLogicalPool
  node_lease_owner: string
  node_lease_generation: string
  slice_deadline_at: string
  runtime_environment: RuntimeEnvironment
  ingress_release_sha: string
}

export class WorkPlannerPoolContractError extends Error {
  readonly code = 'INVALID_WORKPLANNER_POOL_JOB'

  constructor(message: string) {
    super(message)
    this.name = 'WorkPlannerPoolContractError'
  }
}

export function parseWorkPlannerPoolJobData(input: unknown): WorkPlannerPoolJobData {
  const parsed = poolJobSchema.safeParse(input)
  if (!parsed.success) {
    throw new WorkPlannerPoolContractError(
      parsed.error.issues[0]?.message ?? 'Invalid WorkPlanner pool job'
    )
  }
  return parsed.data
}
