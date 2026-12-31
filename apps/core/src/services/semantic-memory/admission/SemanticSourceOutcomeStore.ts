import { sql, type Kysely, type RawBuilder } from 'kysely'
import type { Database } from '../../../config/database'
import { TENANT_WIDE_SEMANTIC_WORKSPACE_KEY } from '../../atomic-units/AtomicUnitSourceAdmissionCheckpointContract'
import { getDatabaseTenantContext, runWithDatabaseTenantContext } from '../../DatabaseTenantContext'

export const STRANDED_MAIL_OUTCOME_REASON = 'SOURCE_REQUIREMENT_OBSOLETE'
export const STRANDED_MAIL_GAP_CODE = 'source_requirement_obsolete'

export interface StrandedMailGeneration {
  sourceId: string
  sourceHash: string
  sourceVersion: string
}

type StrandedMailScope = { tenantId: string; policyHash: string }

export type EmailOutcomeFamily = 'email_message' | 'email_attachment'
export interface SemanticSourceOutcomeInput {
  tenantId: string
  sourceFamily: EmailOutcomeFamily
  sourceId: string
  cursorAt: Date
  policyHash: string
  sourceHash?: string | null
  sourceVersion?: string | null
  outcome: 'queued' | 'unavailable' | 'abstained' | 'processed' | 'superseded'
  reason: string
  preparedJobId?: string | null
  origin?: string
  testActor?: string | null
  preserveFinal?: boolean
}

/** Content-free history, not a second knowledge writer. Persistence failure must hold the cursor. */
export class SemanticSourceOutcomeStore {
  constructor(private readonly db: Kysely<Database>) {}
  /** The checkpoint marker is a hint. Only the ledger and a current successor prove closure. */
  async countOpenStrandedMail(input: StrandedMailScope): Promise<number> {
    const result = await this.readMailGap(input.tenantId, sql<{ open: string; observed: string }>`
      SELECT count(*) FILTER (WHERE open)::text AS open, count(*)::text AS observed
      FROM (${this.strandedMailStatus(input)}) AS gaps
    `)
    const counts = result.rows[0]
    if (!counts || !(Number(counts.observed) > 0)) throw new Error('SOURCE_DISCOVERY_GAP_EVIDENCE_MISSING')
    return Number(counts.open)
  }

  async hasOpenStrandedMail(input: StrandedMailScope & StrandedMailGeneration): Promise<boolean> {
    const result = await this.readMailGap(input.tenantId, sql<{ open: boolean }>`
      SELECT EXISTS (SELECT 1 FROM (${this.strandedMailStatus(input, input)}) AS gaps WHERE open) AS open
    `)
    return result.rows[0]!.open
  }

  private readMailGap<T>(tenantId: string, query: RawBuilder<T>) {
    const context = getDatabaseTenantContext()
    if (context?.tenantId && context.tenantId !== tenantId) throw new Error('SOURCE_OUTCOME_TENANT_MISMATCH')
    return runWithDatabaseTenantContext({ tenantId, userId: context?.userId ?? null,
      tenantRole: context?.tenantRole ?? 'platform_worker', isPlatformAdmin: false },
    () => query.execute(this.db))
  }

  private strandedMailStatus(input: StrandedMailScope, generation?: StrandedMailGeneration) {
    return sql`
      SELECT NOT EXISTS (
        SELECT 1
        FROM semantic_source_outcome successor
        JOIN object_ref ref
          ON ref.tenant_id = successor.tenant_id AND ref.object_type = 'email_message'
          AND ref.object_id = successor.source_id AND ref.deleted_at IS NULL AND NOT ref.no_ai_usage
          AND ref.source_hash = successor.source_hash AND ref.source_version::text = successor.source_version
        JOIN prepared_object_requirement requirement
          ON requirement.tenant_id = ref.tenant_id AND requirement.object_ref_id = ref.id
          AND requirement.profile_key = 'email' AND requirement.requirement_key = 'atomic_units'
          AND requirement.is_current AND requirement.policy_status = 'allowed'
          AND requirement.source_hash = ref.source_hash AND requirement.source_version = ref.source_version
          AND requirement.admission_policy_hash = successor.policy_hash
        WHERE successor.tenant_id = latest_gap.tenant_id
          AND successor.workspace_key = latest_gap.workspace_key
          AND successor.source_family = latest_gap.source_family AND successor.source_id = latest_gap.source_id
          AND successor.event_order > latest_gap.event_order AND successor.policy_hash = ${input.policyHash}
          AND (
            (successor.outcome_kind IN ('processed', 'abstained') AND successor.prepared_job_id IS NOT NULL
              AND requirement.state = 'satisfied')
            OR (successor.outcome_kind = 'queued'
              AND requirement.state IN ('pending', 'waiting_dependency', 'running', 'retry_scheduled', 'satisfied')
              AND EXISTS (
                SELECT 1 FROM prepared_job job
                WHERE job.tenant_id = ref.tenant_id AND job.object_ref_id = ref.id
                  AND job.requirement_id = requirement.id AND job.lane = 'prepared.atomic_unit'
                  AND job.job_version = requirement.lane_variant
                  AND job.source_hash = ref.source_hash AND job.source_version = ref.source_version
                  AND job.admission_policy_hash = successor.policy_hash
                  AND job.status IN ('pending', 'running', 'retry_scheduled', 'completed')
                  AND (job.id = successor.prepared_job_id
                    OR (successor.prepared_job_id IS NULL AND
                      (successor.source_hash, successor.source_version, successor.policy_hash)
                      IS DISTINCT FROM (latest_gap.source_hash, latest_gap.source_version, latest_gap.policy_hash)))
              ))
          )
      ) AS open
      FROM (
        SELECT DISTINCT ON (source_id)
          tenant_id, workspace_key, source_family, source_id, event_order,
          policy_hash, source_hash, source_version
        FROM semantic_source_outcome
        WHERE tenant_id = ${input.tenantId}::uuid
          AND workspace_key = ${TENANT_WIDE_SEMANTIC_WORKSPACE_KEY}::uuid
          AND source_family = 'email_message' AND outcome_kind = 'superseded'
          AND reason_code = ${STRANDED_MAIL_OUTCOME_REASON}
          ${generation ? sql`AND source_id = ${generation.sourceId}::uuid` : sql``}
        ORDER BY source_id, event_order DESC
      ) AS latest_gap
      ${generation ? sql`WHERE latest_gap.policy_hash = ${input.policyHash}
        AND latest_gap.source_hash = ${generation.sourceHash}
        AND latest_gap.source_version = ${generation.sourceVersion}` : sql``}
    `
  }

  async record(input: SemanticSourceOutcomeInput): Promise<void> {
    const context = getDatabaseTenantContext()
    if (context?.tenantId && context.tenantId !== input.tenantId) throw new Error('SOURCE_OUTCOME_TENANT_MISMATCH')
    if (!Number.isFinite(input.cursorAt.getTime()) || !/^[A-Z][A-Z0-9_]{0,127}$/.test(input.reason)) {
      throw new Error('SOURCE_OUTCOME_INVALID')
    }
    const append = async (db: Kysely<Database>) => {
      const enteredAt = new Date().toISOString()
      console.info('[SemanticSourceOutcome] lock enter', { tenantId: input.tenantId,
        sourceFamily: input.sourceFamily, sourceId: input.sourceId, enteredAt })
      // Ordered on the server, not an inferred budget on another checkout/earlier phase.
      const acquired = await sql<{ backend: number; budget: string }>`
        WITH budget AS MATERIALIZED (SELECT set_config('lock_timeout', '2s', true) AS value)
        SELECT pg_backend_pid() AS backend, budget.value AS budget,
          pg_advisory_xact_lock(hashtextextended(
            ${`semantic-source-outcome:${input.tenantId}:${input.sourceFamily}:${input.sourceId}`}, 0))
        FROM budget WHERE budget.value = '2s'`.execute(db)
      console.info('[SemanticSourceOutcome] lock acquired', { tenantId: input.tenantId,
        sourceFamily: input.sourceFamily, sourceId: input.sourceId,
        backend: acquired.rows[0]?.backend, budget: acquired.rows[0]?.budget, enteredAt })
      if (input.sourceFamily === 'email_message' && input.outcome === 'superseded' &&
          input.reason === STRANDED_MAIL_OUTCOME_REASON) {
        if (!input.sourceHash || !input.sourceVersion) throw new Error('SOURCE_OUTCOME_GENERATION_REQUIRED')
        // One observation per generation, even after an unrelated later outcome or a replay.
        const existing = await sql<{ present: boolean }>`SELECT EXISTS (
          SELECT 1 FROM semantic_source_outcome
          WHERE tenant_id = ${input.tenantId}::uuid
            AND workspace_key = ${TENANT_WIDE_SEMANTIC_WORKSPACE_KEY}::uuid
            AND source_family = 'email_message' AND source_id = ${input.sourceId}::uuid
            AND policy_hash = ${input.policyHash} AND source_hash = ${input.sourceHash}
            AND source_version = ${input.sourceVersion} AND outcome_kind = 'superseded'
            AND reason_code = ${STRANDED_MAIL_OUTCOME_REASON}
        ) AS present`.execute(db)
        if (existing.rows[0]!.present) return
      }
      const previous = await sql<{ state: string; outcome_kind: string; policy_hash: string; source_hash: string | null; source_version: string | null; cursor_at: Date }>`SELECT concat_ws('|',
        cursor_at::text, policy_hash, COALESCE(source_hash, ''), COALESCE(source_version, ''),
        outcome_kind, reason_code, COALESCE(prepared_job_id::text, '')) AS state, outcome_kind, policy_hash, source_hash, source_version, cursor_at
        FROM semantic_source_outcome WHERE tenant_id = ${input.tenantId}::uuid
          AND workspace_key = '00000000-0000-0000-0000-000000000000'
          AND source_family = ${input.sourceFamily} AND source_id = ${input.sourceId}::uuid
        ORDER BY event_order DESC LIMIT 1`.execute(db)
      const last = previous.rows[0]
      if (input.preserveFinal && last &&
          ['processed', 'abstained', 'unavailable'].includes(last.outcome_kind) &&
          ((input.sourceHash && last.source_hash === input.sourceHash &&
            last.source_version === (input.sourceVersion ?? null)) ||
            (!input.sourceHash && new Date(last.cursor_at).getTime() === input.cursorAt.getTime()))) return
      // Compare in PostgreSQL's timestamp representation; exact same last observation is a no-op.
      const current = await sql<{ state: string }>`SELECT concat_ws('|',
        ${input.cursorAt}::timestamptz::text, ${input.policyHash}::text,
        ${input.sourceHash ?? ''}::text, ${input.sourceVersion ?? ''}::text,
        ${input.outcome}::text, ${input.reason}::text, ${input.preparedJobId ?? ''}::text) AS state`.execute(db)
      if (previous.rows[0]?.state === current.rows[0]?.state) return
      await sql`INSERT INTO semantic_source_outcome
        (tenant_id, source_family, source_id, cursor_at, policy_hash, source_hash, source_version,
         outcome_kind, reason_code, prepared_job_id, actor_user_id, origin, test_actor)
        VALUES (${input.tenantId}::uuid, ${input.sourceFamily}, ${input.sourceId}::uuid,
          ${input.cursorAt}, ${input.policyHash}, ${input.sourceHash ?? null}, ${input.sourceVersion ?? null},
          ${input.outcome}, ${input.reason}, ${input.preparedJobId ?? null}::uuid,
          ${context?.userId ?? null}::uuid, ${input.origin ?? 'product'}, ${input.testActor ?? null})`.execute(db)
    }
    return runWithDatabaseTenantContext({ tenantId: input.tenantId, userId: context?.userId ?? null,
      tenantRole: context?.tenantRole ?? 'platform_worker', isPlatformAdmin: false },
      () => this.db.isTransaction ? append(this.db) : this.db.transaction().execute(append))
  }
}
