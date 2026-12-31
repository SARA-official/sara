import { randomUUID } from 'node:crypto'

import { sql, type Kysely } from 'kysely'

import type { Database } from '../../../config/database'
import { lockSemanticSourceMessage } from '../../../db/repositories/emailMessage'
import { KyselyEmailMessageSemanticSourceRepository } from './KyselyEmailMessageSemanticSourceRepository'
import {
  EMAIL_ATOMIC_UNIT_MATERIALIZATION_PROFILE_BY_FAMILY,
  EMAIL_ATOMIC_UNIT_PROCESSING_REVISION,
} from './EmailSemanticSourceAdmissionTrigger'
import type {
  CanonicalEmailSemanticSource,
  EmailSemanticObjectRefWriterPort,
  RegisteredEmailSemanticObjectRef,
} from './EmailSemanticSourceRegistrationService'

export interface EmailPreparedAtomicUnitClaimFenceIdentity {
  readonly laneRegistryHash: string
}

/** Exact object_ref writer for canonical email source generations. */
export class KyselyEmailSemanticSourceRegistrationRepository implements EmailSemanticObjectRefWriterPort {
  private readonly laneRegistryHash: string

  constructor(
    private readonly db: Kysely<Database>,
    claimFenceIdentity: EmailPreparedAtomicUnitClaimFenceIdentity
  ) {
    if (!/^[a-f0-9]{64}$/.test(claimFenceIdentity.laneRegistryHash)) {
      throw new Error('EMAIL_SOURCE_CLAIM_FENCE_IDENTITY_INVALID')
    }
    this.laneRegistryHash = claimFenceIdentity.laneRegistryHash
  }

  async upsertExact(
    source: CanonicalEmailSemanticSource
  ): Promise<RegisteredEmailSemanticObjectRef> {
    const register = async (transaction: Kysely<Database>) => {
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${registrationLockIdentity(source)}, 0))`.execute(
        transaction
      )

      // Enrichment also advances object_ref.updated_at. Fence native observations against
      // the actual mail instead, locking source before ref like the canonical mail readers.
      const nativeMessage = source.sourceFamily === 'email_message'
        ? await lockSemanticSourceMessage(
            { tenantId: source.tenantId, trx: transaction }, source.sourceObjectId
          )
        : undefined
      const assertNativeObservation = async () => {
        if (source.sourceFamily !== 'email_message') return
        const current = await new KyselyEmailMessageSemanticSourceRepository(transaction)
          .readCurrentIdentity({ tenantId: source.tenantId, sourceObjectId: source.sourceObjectId })
        if (!nativeMessage || nativeMessage.updated_at.getTime() !== source.observedAt.getTime() ||
            !current || current.sourceHash !== source.sourceHash ||
            current.noAiUsage !== source.noAiUsage || current.deleted !== (source.deletedAt !== null)) {
          throw new Error('EMAIL_SOURCE_STALE_OBSERVATION')
        }
      }

      let previous = await transaction
        .selectFrom('object_ref')
        .select(registeredObjectRefColumns)
        .where('tenant_id', '=', source.tenantId)
        .where('object_type', '=', source.sourceObjectType)
        .where('object_id', '=', source.sourceObjectId)
        .forUpdate()
        .executeTakeFirst()

      await assertNativeObservation()
      if (previous && source.sourceFamily !== 'email_message' && isOlderOrConflictingObservation(source, previous)) {
        return toRegisteredObjectRef(previous, false, false)
      }

      const now = new Date()
      if (!previous) {
        const inserted = await transaction
          .insertInto('object_ref')
          .values(objectRefInsertValues(source, now))
          .onConflict((conflict) =>
            conflict.columns(['tenant_id', 'object_type', 'object_id']).doNothing()
          )
          .returning(registeredObjectRefColumns)
          .executeTakeFirst()
        if (inserted) {
          return toRegisteredObjectRef(inserted, true, false)
        }

        // The advisory lock serializes this repository, while the conflict-safe retry also protects
        // against an existing writer that does not yet participate in the advisory-lock protocol.
        previous = await transaction
          .selectFrom('object_ref')
          .select(registeredObjectRefColumns)
          .where('tenant_id', '=', source.tenantId)
          .where('object_type', '=', source.sourceObjectType)
          .where('object_id', '=', source.sourceObjectId)
          .forUpdate()
          .executeTakeFirstOrThrow()
        await assertNativeObservation()
        if (source.sourceFamily !== 'email_message' && isOlderOrConflictingObservation(source, previous)) {
          return toRegisteredObjectRef(previous, false, false)
        }
      }

      const restorableSourceHashChange =
        previous.source_hash !== source.sourceHash &&
        !previous.no_ai_usage &&
        !source.noAiUsage &&
        previous.deleted_at === null &&
        source.deletedAt === null
      const lockedPreparedJobs = !restorableSourceHashChange
        ? []
        : await transaction
            .selectFrom('prepared_job as job')
            .innerJoin('prepared_object_requirement as requirement', (join) =>
              join
                .onRef('requirement.tenant_id', '=', 'job.tenant_id')
                .onRef('requirement.id', '=', 'job.requirement_id')
                .onRef('requirement.object_ref_id', '=', 'job.object_ref_id')
            )
            .select([
              'job.id',
              'job.status',
              'job.lease_owner',
              'job.lease_until',
              'job.lease_generation',
              'job.error_json',
              'job.updated_at',
            ])
            .where('job.tenant_id', '=', source.tenantId)
            .where('job.object_ref_id', '=', previous.id)
            .where('job.source_job_table', '=', source.sourceFamily)
            .where('job.source_job_id', '=', source.sourceObjectId)
            .where('job.lane', '=', 'prepared.atomic_unit')
            .where(
              'job.job_version',
              '=',
              EMAIL_ATOMIC_UNIT_MATERIALIZATION_PROFILE_BY_FAMILY[source.sourceFamily]
            )
            .where('job.lane_registry_hash', '=', this.laneRegistryHash)
            .where('job.status', 'in', ['pending', 'retry_scheduled', 'running'])
            .where('job.source_hash', '=', previous.source_hash)
            .where('job.source_version', '=', previous.source_version)
            .where('job.processing_revision', '=', EMAIL_ATOMIC_UNIT_PROCESSING_REVISION)
            .whereRef('job.source_hash', '=', 'requirement.source_hash')
            .whereRef('job.source_version', '=', 'requirement.source_version')
            .whereRef('job.processing_revision', '=', 'requirement.processing_revision')
            .whereRef('job.admission_policy_revision', '=', 'requirement.admission_policy_revision')
            .whereRef('job.admission_policy_hash', '=', 'requirement.admission_policy_hash')
            .where('requirement.requirement_key', '=', 'atomic_units')
            .where('requirement.lane_id', '=', 'prepared.atomic_unit')
            .where(
              'requirement.lane_variant',
              '=',
              EMAIL_ATOMIC_UNIT_MATERIALIZATION_PROFILE_BY_FAMILY[source.sourceFamily]
            )
            .where('requirement.registry_hash', '=', this.laneRegistryHash)
            .where('requirement.is_current', '=', true)
            .orderBy('job.id', 'asc')
            .forUpdate()
            .execute()
      const staleSettlementClaimCandidates = lockedPreparedJobs.filter(
        (job) => job.status === 'running' && job.lease_owner && job.lease_until
      )

      const row = await transaction
        .updateTable('object_ref')
        .set({
          workspace_id: source.workspaceId,
          source_kind: source.sourceKind,
          source_provider: source.sourceProvider,
          source_external_id: source.sourceExternalId,
          source_account_id: source.sourceAccountId,
          owner_user_id: source.ownerUserId,
          creator_user_id: source.creatorUserId,
          source_hash: source.sourceHash,
          source_version: sql`CASE WHEN object_ref.source_hash IS DISTINCT FROM ${source.sourceHash} THEN object_ref.source_version + 1 ELSE object_ref.source_version END`,
          visibility_scope: source.visibilityScope,
          no_ai_usage: source.noAiUsage,
          ai_enrichment_state: source.noAiUsage
            ? 'blocked_by_policy'
            : sql`CASE WHEN object_ref.source_hash IS DISTINCT FROM ${source.sourceHash} THEN 'stale' ELSE object_ref.ai_enrichment_state END`,
          enrichment_error: null,
          deleted_at: source.deletedAt,
          updated_at: source.observedAt,
        })
        .where('id', '=', previous.id)
        .where('tenant_id', '=', source.tenantId)
        .returning(registeredObjectRefColumns)
        .executeTakeFirstOrThrow()

      // The synchronous object-ref invalidation trigger correctly invalidates the old requirement
      // and cancels queued work when the source hash changes. Preserve only an already-running,
      // exact, unexpired Atomic Unit claim inside this registration transaction so its authenticated
      // worker can observe the stale fence and settle that immutable job generation. New claims stay
      // blocked because the requirement is no longer current, and policy/deletion invalidations are
      // never restored through this source-hash-only branch.
      for (const claim of staleSettlementClaimCandidates) {
        if (!claim.lease_owner || !claim.lease_until) {
          throw new Error('EMAIL_SOURCE_RUNNING_CLAIM_INVALID')
        }
        const restored = await transaction
          .updateTable('prepared_job')
          .set({
            status: 'running',
            lease_owner: claim.lease_owner,
            lease_until: claim.lease_until,
            error_json: claim.error_json,
            updated_at: claim.updated_at,
          })
          .where('tenant_id', '=', source.tenantId)
          .where('id', '=', claim.id)
          .where('status', '=', 'cancelled')
          .where('lease_generation', '=', claim.lease_generation)
          .where(sql<boolean>`error_json ->> 'code' = 'SOURCE_HASH_CHANGED'`)
          .where(sql<boolean>`${claim.lease_until}::timestamptz > clock_timestamp()`)
          .returning('id')
          .executeTakeFirst()
        if (!restored) {
          const lease = await sql<{ expired: boolean }>`
            SELECT ${claim.lease_until}::timestamptz <= clock_timestamp() AS expired
          `.execute(transaction)
          if (lease.rows[0]?.expired) continue
          throw new Error('EMAIL_SOURCE_STALE_SETTLEMENT_CLAIM_LOST')
        }
      }
      return toRegisteredObjectRef(row, false, previous.source_hash !== row.source_hash)
    }
    const registered = this.db.isTransaction ? await register(this.db) : await this.db.transaction().execute(register)
    if (source.sourceFamily === 'email_message' && !registered.noAiUsage && !registered.deletedAt) {
      // Native retrieval must follow the committed source generation even while the
      // Atomic Unit gate is pending/denied. Reuse readiness on idempotent registration
      // too, so an interrupted enqueue can be resumed by the existing discovery retry.
      const { PreparedRetrievalPipelineService } = await import(
        '../../prepared-work/PreparedRetrievalPipelineService'
      )
      await new PreparedRetrievalPipelineService(this.db).ensureNext({
        tenantId: source.tenantId,
        objectRefId: registered.id,
        expectedSourceHash: registered.sourceHash,
        reactivateCancelled: true,
      })
    }
    return registered
  }
}

const registeredObjectRefColumns = [
  'id',
  'tenant_id',
  'object_type',
  'object_id',
  'source_hash',
  'source_version',
  'source_account_id',
  'no_ai_usage',
  'deleted_at',
  'updated_at',
] as const

function registrationLockIdentity(source: CanonicalEmailSemanticSource): string {
  return JSON.stringify([
    'email-semantic-object-ref-v1',
    source.tenantId,
    source.sourceObjectType,
    source.sourceObjectId,
  ])
}

function isOlderOrConflictingObservation(
  source: CanonicalEmailSemanticSource,
  current: { readonly source_hash: string; readonly updated_at: Date }
): boolean {
  const observedTime = source.observedAt.getTime()
  const currentTime = current.updated_at.getTime()
  return (
    currentTime > observedTime ||
    (currentTime === observedTime && current.source_hash !== source.sourceHash)
  )
}

function objectRefInsertValues(source: CanonicalEmailSemanticSource, now: Date) {
  return {
    id: randomUUID(),
    tenant_id: source.tenantId,
    workspace_id: source.workspaceId,
    object_type: source.sourceObjectType,
    object_id: source.sourceObjectId,
    source_kind: source.sourceKind,
    source_provider: source.sourceProvider,
    source_external_id: source.sourceExternalId,
    source_account_id: source.sourceAccountId,
    owner_user_id: source.ownerUserId,
    creator_user_id: source.creatorUserId,
    active_hat_id: null,
    source_hash: source.sourceHash,
    source_version: 1,
    visibility_scope: source.visibilityScope,
    privacy_flags: sql`'{}'::jsonb`,
    no_ai_usage: source.noAiUsage,
    ai_enrichment_state: source.noAiUsage ? ('blocked_by_policy' as const) : ('pending' as const),
    enrichment_error: null,
    deleted_at: source.deletedAt,
    created_at: now,
    updated_at: source.observedAt,
  }
}

function toRegisteredObjectRef(
  row: {
    readonly id: string
    readonly tenant_id: string
    readonly object_type: string
    readonly object_id: string
    readonly source_hash: string
    readonly source_version: number
    readonly source_account_id: string | null
    readonly no_ai_usage: boolean
    readonly deleted_at: Date | null
  },
  created: boolean,
  sourceChanged: boolean
): RegisteredEmailSemanticObjectRef {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    objectType: row.object_type as CanonicalEmailSemanticSource['sourceObjectType'],
    objectId: row.object_id,
    sourceHash: row.source_hash,
    sourceVersion: Number(row.source_version),
    sourceAccountId: row.source_account_id ?? '',
    noAiUsage: row.no_ai_usage,
    deletedAt: row.deleted_at,
    created,
    sourceChanged,
  }
}
