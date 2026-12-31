import { sql, type Kysely } from 'kysely'
import type { Database } from '../../config/database'
import { tenantSelect, type TenantScope } from '../base'

/** Read the persisted job fence before admitting a prepared-work executor. */
export function getExecutionFence(scope: TenantScope, jobId: string) {
  return tenantSelect(scope, 'prepared_job')
    .select(['lane', 'job_version', 'object_ref_id', 'created_at'])
    .where('id', '=', jobId)
    .executeTakeFirst()
}

/** Find the requirement tracked by a job before verifying its completion. */
export function getJobRequirement(scope: TenantScope, jobId: string) {
  return tenantSelect(scope, 'prepared_job')
    .select('requirement_id')
    .where('id', '=', jobId)
    .executeTakeFirst()
}

/** Load the source and retry metadata for a claimed chat memory pass. */
export function getChatMemoryPassJob(scope: TenantScope, jobId: string, version: string) {
  return tenantSelect(scope, 'prepared_job')
    .select(['id', 'source_job_id', 'metrics_json', 'attempt', 'created_at'])
    .where('id', '=', jobId)
    .where('lane', '=', 'prepared.atomic_unit')
    .where('job_version', '=', version)
    .where('source_job_table', '=', 'chat_turn')
    .executeTakeFirst()
}

/** Load the job used by the completion output probe using its supplied connection. */
export function getOutputProbeJob(db: Kysely<Database>, tenantId: string, jobId: string) {
  return db
    .selectFrom('prepared_job')
    .where('tenant_id', '=', tenantId)
    .select([
      'id',
      'lane',
      'source_hash',
      'source_version',
      'processing_revision',
      sql<string | null>`to_jsonb(prepared_job) ->> 'admission_policy_revision'`.as(
        'admission_policy_revision'
      ),
      sql<string | null>`to_jsonb(prepared_job) ->> 'admission_policy_hash'`.as(
        'admission_policy_hash'
      ),
      'source_job_table',
      'source_job_id',
      'object_ref_id',
      'metrics_json',
      'requirement_id',
    ])
    .where('id', '=', jobId)
    .executeTakeFirst()
}

/** Load the requirement used by the completion output probe. */
export function getOutputProbeRequirement(db: Kysely<Database>, tenantId: string, requirementId: string) {
  return db
    .selectFrom('prepared_object_requirement')
    .where('tenant_id', '=', tenantId)
    .select([
      'object_ref_id',
      'requirement_key',
      'lane_id',
      'lane_variant',
      'input_fingerprint',
      'source_hash',
      'source_version',
      'processing_revision',
      'state',
      'freshness_status',
      'policy_status',
      'readiness_status',
      'state_details_json',
      'output_fingerprint',
      'output_verified_at',
      'satisfied_at',
      'is_current',
      sql<
        string | null
      >`to_jsonb(prepared_object_requirement) ->> 'admission_policy_revision'`.as(
        'admission_policy_revision'
      ),
      sql<
        string | null
      >`to_jsonb(prepared_object_requirement) ->> 'admission_policy_hash'`.as(
        'admission_policy_hash'
      ),
    ])
    .where('id', '=', requirementId)
    .executeTakeFirst()
}


/** Load a claimed job with its tenant and lease fence. */
export function getEmailSignalRefreshJob(db: Kysely<Database>, input: {
  tenantId: string
  preparedJobId: string
  workerId: string
  leaseGeneration: number
}) {
  return db
    .selectFrom('prepared_job')
    .where('tenant_id', '=', input.tenantId)
    .select(['lane', 'job_version', 'metrics_json', 'priority_class'])
    .where('id', '=', input.preparedJobId)
    .where('status', '=', 'running')
    .where('lease_owner', '=', input.workerId)
    .where('lease_generation', '=', String(input.leaseGeneration))
    .executeTakeFirstOrThrow()
}

/** Load a claimed job with its tenant and lease fence. */
export function getPolicyClaimedJob(db: Kysely<Database>, input: {
  tenantId: string
  preparedJobId: string
  workerId: string
  leaseGeneration: number
}) {
  return db
    .selectFrom('prepared_job')
    .where('tenant_id', '=', input.tenantId)
    .select([
      'lane',
      'job_version',
      'source_job_table',
      'source_job_id',
      'admission_policy_revision',
      'admission_policy_hash',
      'metrics_json',
      'priority_class',
    ])
    .where('id', '=', input.preparedJobId)
    .where('status', '=', 'running')
    .where('lease_owner', '=', input.workerId)
    .where('lease_generation', '=', String(input.leaseGeneration))
    .executeTakeFirstOrThrow()
}

/** Read the metrics of the fenced relink job from the caller's connection. */
export function getRelinkClaimedJob(db: Kysely<Database>, input: {
  tenantId: string
  preparedJobId: string
  workerId: string
  leaseGeneration: number
}, jobVersion: string) {
  return db.selectFrom('prepared_job')
    .where('tenant_id', '=', input.tenantId)
    .select('metrics_json')
    .where('id', '=', input.preparedJobId)
    .where('job_version', '=', jobVersion)
    .where('status', '=', 'running')
    .where('lease_owner', '=', input.workerId)
    .where('lease_generation', '=', String(input.leaseGeneration))
    .executeTakeFirstOrThrow()
}
