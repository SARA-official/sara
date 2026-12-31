import { createHash } from 'node:crypto'
import { sql, type Kysely } from 'kysely'
import type { Database } from '../../config/database'
import type { PreparedAtomicUnitEmailMaterializationClaim } from './PreparedAtomicUnitEmailMaterializationPipelineService'
import { semanticSourceInfrastructureCode, SemanticSourceDataError, SemanticSourceInfrastructureError } from '../semantic-memory/admission/SemanticSourceFailure'

export interface EmailPaidProviderResult { readonly rawOutput: string; readonly attemptId: string; readonly finishReason?: string | null }
export interface EmailPaidResultKey {
  readonly claim: PreparedAtomicUnitEmailMaterializationClaim
  readonly inputHash: string
  readonly repair?: boolean
  readonly requestHash: string
}
export interface EmailPaidResultPort {
  read(key: EmailPaidResultKey): Promise<EmailPaidProviderResult | null>
  requestIdentity(key: EmailPaidResultKey): Promise<{ logicalRequestId: string; accountingAttemptId: string }>
  retain(key: EmailPaidResultKey, result: EmailPaidProviderResult): Promise<void>
}
const hash = (text: string) => createHash('sha256').update(text).digest('hex')

/** Private retry handoff only. Nothing returned by this owner enters model input or a GUI. */
export class PreparedEmailPaidResultStore implements EmailPaidResultPort {
  constructor(private readonly db: Kysely<Database>) {}
  async read(key: EmailPaidResultKey): Promise<EmailPaidProviderResult | null> {
    try { return await this.readOne(key) }
    catch (error) { if (semanticSourceInfrastructureCode(error)) throw new SemanticSourceInfrastructureError(); throw error }
  }
  private async readOne(key: EmailPaidResultKey): Promise<EmailPaidProviderResult | null> {
    const { claim } = key
    const generation = claim.sourceGeneration
    const result = await sql<{ raw_output: string; provider_attempt_id: string; finish_reason: string | null; finish_reason_present: boolean; payload_hash: string }>`
      SELECT paid.raw_output,paid.provider_attempt_id,paid.finish_reason,paid.finish_reason_present,paid.payload_hash
      FROM prepared_email_paid_result paid JOIN prepared_job job ON job.tenant_id=paid.tenant_id AND job.id=paid.prepared_job_id
      JOIN object_ref source ON source.tenant_id=job.tenant_id AND source.id=job.object_ref_id
      JOIN prepared_object_requirement requirement ON requirement.tenant_id=job.tenant_id AND requirement.id=job.requirement_id
      WHERE paid.tenant_id=${claim.tenantId}::uuid AND paid.prepared_job_id=${claim.preparedJobId}::uuid
        AND paid.consumed_at IS NULL AND paid.input_hash=${key.inputHash} AND paid.request_hash=${key.requestHash}
        AND paid.source_hash=${generation.sourceHash} AND paid.source_version=${Number(generation.sourceVersion)}
        AND paid.processing_revision=${generation.processingRevision}
        AND job.status='running' AND job.lease_owner=${claim.workerId} AND job.lease_generation=${String(claim.leaseGeneration)}::bigint
        AND job.lease_until>clock_timestamp() AND requirement.is_current
        AND job.source_hash=paid.source_hash AND job.source_version=paid.source_version AND job.processing_revision=paid.processing_revision
        AND source.source_hash=paid.source_hash AND source.source_version=paid.source_version
        AND source.no_ai_usage=false AND source.deleted_at IS NULL
      ORDER BY paid.created_at DESC LIMIT 1`.execute(this.db)
    const row = result.rows[0]
    if (!row) {
      await this.assertClaim(key)
      const prior = await sql<{ ready: boolean; same_input: boolean }>`SELECT EXISTS(SELECT 1 FROM prepared_email_paid_result
        WHERE tenant_id=${claim.tenantId}::uuid AND prepared_job_id=${claim.preparedJobId}::uuid
          AND consumed_at IS NULL) AS ready,EXISTS(SELECT 1 FROM prepared_email_paid_result
        WHERE tenant_id=${claim.tenantId}::uuid AND prepared_job_id=${claim.preparedJobId}::uuid
          AND input_hash=${key.inputHash} AND consumed_at IS NULL) AS same_input`.execute(this.db)
      // A changed source/request must never silently spend a second paid attempt of this job.
      if (prior.rows[0]?.ready && (!key.repair || !prior.rows[0]?.same_input)) throw new SemanticSourceDataError('EMAIL_PAID_RESULT_INPUT_CHANGED')
      return null
    }
    if (hash(row.raw_output) !== row.payload_hash) throw new Error('EMAIL_PAID_RESULT_INTEGRITY_FAILED')
    console.info('[EmailPaidResult] replay', { tenantId: claim.tenantId, preparedJobId: claim.preparedJobId, providerAttemptId: row.provider_attempt_id })
    return { rawOutput: row.raw_output, attemptId: row.provider_attempt_id, ...(row.finish_reason_present ? { finishReason: row.finish_reason } : {}) }
  }
  private async assertClaim(key: EmailPaidResultKey): Promise<void> {
    const { claim } = key
    const valid = await sql<{ valid: boolean }>`SELECT EXISTS(SELECT 1 FROM prepared_job job
      JOIN object_ref source ON source.tenant_id=job.tenant_id AND source.id=job.object_ref_id
      JOIN prepared_object_requirement requirement ON requirement.tenant_id=job.tenant_id AND requirement.id=job.requirement_id
      WHERE job.tenant_id=${claim.tenantId}::uuid AND job.id=${claim.preparedJobId}::uuid
        AND job.status='running' AND job.lease_owner=${claim.workerId}
        AND job.lease_generation=${String(claim.leaseGeneration)}::bigint AND job.lease_until>clock_timestamp()
        AND requirement.is_current AND job.processing_revision=${claim.sourceGeneration.processingRevision}
        AND job.source_hash=${claim.sourceGeneration.sourceHash} AND job.source_version=${Number(claim.sourceGeneration.sourceVersion)}
        AND source.source_hash=${claim.sourceGeneration.sourceHash}
        AND source.source_version=${Number(claim.sourceGeneration.sourceVersion)}
        AND source.no_ai_usage=false AND source.deleted_at IS NULL) AS valid`.execute(this.db)
    if (!valid.rows[0]?.valid) throw new SemanticSourceDataError('EMAIL_PAID_RESULT_CLAIM_CHANGED')
  }
  async requestIdentity(key: EmailPaidResultKey): Promise<{ logicalRequestId: string; accountingAttemptId: string }> {
    try {
      await this.assertClaim(key)
      const logicalRequestId = emailPaidRequestId(key)
      const state = await sql<{ blocked: boolean; ordinal: string }>`SELECT
        EXISTS(SELECT 1 FROM ai_provider_attempt attempt
          LEFT JOIN ai_provider_attempt_outcome outcome ON outcome.tenant_id=attempt.tenant_id AND outcome.attempt_id=attempt.id
          WHERE attempt.tenant_id=${key.claim.tenantId}::uuid AND attempt.job_id=${key.claim.preparedJobId}
            AND (${!key.repair} OR attempt.logical_request_id=${logicalRequestId})
            AND (outcome.attempt_id IS NULL OR outcome.terminal_status IN ('unknown','succeeded')
              AND NOT EXISTS(SELECT 1 FROM prepared_email_paid_result paid
                WHERE paid.tenant_id=attempt.tenant_id AND paid.provider_attempt_id=attempt.id AND paid.consumed_at IS NOT NULL))) AS blocked,
        (SELECT count(*)::text FROM ai_provider_attempt attempt WHERE attempt.tenant_id=${key.claim.tenantId}::uuid
          AND attempt.job_id=${key.claim.preparedJobId} AND attempt.logical_request_id=${logicalRequestId}) AS ordinal`.execute(this.db)
      if (state.rows[0]?.blocked) throw new SemanticSourceInfrastructureError()
      // Concurrent claimants get the same physical attempt ID. The canonical accounting
      // boundary admits it once before HTTP; a failed terminal request may retry normally.
      return { logicalRequestId, accountingAttemptId: uuidFromHash(`${logicalRequestId}:${state.rows[0]?.ordinal ?? '0'}`) }
    } catch (error) {
      if (semanticSourceInfrastructureCode(error)) throw new SemanticSourceInfrastructureError()
      throw error
    }
  }
  async retain(key: EmailPaidResultKey, result: EmailPaidProviderResult): Promise<void> {
    const generation = key.claim.sourceGeneration
    // A successful response stays in this invocation until durable. No source/candidate locks
    // or lease connection is held while infrastructure recovers; no provider invocation here.
    for (let attempt = 0; ; attempt++) {
      try {
        await this.db.transaction().execute(async tx => {
          await sql`SET LOCAL lock_timeout='2s'`.execute(tx)
          const inserted = await sql<{ id: string }>`INSERT INTO prepared_email_paid_result
            (tenant_id,prepared_job_id,provider_attempt_id,source_ref_id,source_hash,source_version,processing_revision,
             input_hash,request_hash,payload_hash,raw_output,finish_reason,finish_reason_present)
            SELECT ${key.claim.tenantId}::uuid,${key.claim.preparedJobId}::uuid,attempt.id,${generation.objectRefId}::uuid,
              ${generation.sourceHash},${Number(generation.sourceVersion)},${generation.processingRevision},
              ${key.inputHash},${key.requestHash},${hash(result.rawOutput)},${result.rawOutput},${result.finishReason ?? null},${result.finishReason !== undefined}
            FROM ai_provider_attempt attempt JOIN ai_provider_attempt_outcome outcome ON outcome.tenant_id=attempt.tenant_id AND outcome.attempt_id=attempt.id
            WHERE attempt.tenant_id=${key.claim.tenantId}::uuid AND attempt.id=${result.attemptId}::uuid
              AND attempt.job_id=${key.claim.preparedJobId} AND outcome.terminal_status='succeeded'
            ON CONFLICT(tenant_id,provider_attempt_id) DO NOTHING RETURNING id`.execute(tx)
          if (!inserted.rows.length) {
            const existing = await sql<{ payload_hash: string }>`SELECT payload_hash FROM prepared_email_paid_result
              WHERE tenant_id=${key.claim.tenantId}::uuid AND prepared_job_id=${key.claim.preparedJobId}::uuid
                AND provider_attempt_id=${result.attemptId}::uuid`.execute(tx)
            if (!existing.rows.length) throw new SemanticSourceInfrastructureError()
            if (existing.rows[0]?.payload_hash !== hash(result.rawOutput)) throw new Error('EMAIL_PAID_RESULT_RECEIPT_CONFLICT')
          }
        })
        const { PreparedWorkLedgerService } = await import('./PreparedWorkLedgerService')
        await new PreparedWorkLedgerService(this.db).resumeRetainedPaidResult(key.claim)
        return
      } catch (error) {
        if (!semanticSourceInfrastructureCode(error)) throw error
        await new Promise(resolve => setTimeout(resolve,Math.min(1000,50*(attempt+1))))
      }
    }
  }
}

/** Metadata only; called by the existing ledger, never grants a second provider call. */
export function unconsumedEmailPaidResult(jobAlias: string) {
  return sql<boolean>`(${sql.ref(`${jobAlias}.lane`)}='prepared.atomic_unit'
    AND ${sql.ref(`${jobAlias}.job_version`)} IN('email-message-materialization.v1','email-attachment-materialization.v1') AND EXISTS(SELECT 1 FROM prepared_email_paid_result paid
    WHERE paid.tenant_id=${sql.ref(`${jobAlias}.tenant_id`)} AND paid.prepared_job_id=${sql.ref(`${jobAlias}.id`)}
      AND paid.source_hash=${sql.ref(`${jobAlias}.source_hash`)} AND paid.source_version=${sql.ref(`${jobAlias}.source_version`)}
      AND paid.processing_revision=${sql.ref(`${jobAlias}.processing_revision`)} AND paid.consumed_at IS NULL))`
}

/** UUIDv8 server accounting identity; same exact request cannot be sent twice after a lease handover. */
export function emailPaidRequestId(key: EmailPaidResultKey): string {
  return uuidFromHash(`${key.claim.tenantId}:${key.claim.preparedJobId}:${key.inputHash}:${key.requestHash}`)
}
function uuidFromHash(value: string): string {
  const h=hash(value)
  return `${h.slice(0,8)}-${h.slice(8,12)}-8${h.slice(13,16)}-${((parseInt(h[16]!,16)&3)|8).toString(16)}${h.slice(17,20)}-${h.slice(20,32)}`
}
