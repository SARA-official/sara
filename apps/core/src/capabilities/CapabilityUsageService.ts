import { getDatabase } from '../config/database'
import type { Database } from '../config/database'
import type { Kysely } from 'kysely'
import { jsonb, sha256 } from './utils'

export class CapabilityUsageService {
  private db: Kysely<Database>

  constructor(db: Kysely<Database> = getDatabase()) {
    this.db = db
  }

  async recordUsage(input: {
    tenantId: string
    capabilityId: string
    capabilityVersionId: string
    agentRunId?: string | null
    userId?: string | null
    inputPayload: unknown
    outputPayload?: unknown
    success: boolean
    evaluatorScore?: number | null
    error?: string | null
    latencyMs?: number | null
    costEstimateMicrocents?: number
    userFeedback?: Record<string, unknown> | null
  }) {
    return this.db
      .insertInto('capability_usages')
      .values({
        id: crypto.randomUUID(),
        tenant_id: input.tenantId,
        capability_id: input.capabilityId,
        capability_version_id: input.capabilityVersionId,
        agent_run_id: input.agentRunId ?? null,
        user_id: input.userId ?? null,
        input_hash: sha256(JSON.stringify(input.inputPayload ?? {})),
        output_hash:
          input.outputPayload === undefined ? null : sha256(JSON.stringify(input.outputPayload)),
        success: input.success,
        evaluator_score: input.evaluatorScore ?? null,
        user_feedback: input.userFeedback ? jsonb(input.userFeedback) : null,
        error: input.error ?? null,
        latency_ms: input.latencyMs ?? null,
        cost_estimate_microcents: input.costEstimateMicrocents ?? 0,
        created_at: new Date(),
      })
      .returningAll()
      .executeTakeFirstOrThrow()
  }
}

export const capabilityUsageService = new CapabilityUsageService()
