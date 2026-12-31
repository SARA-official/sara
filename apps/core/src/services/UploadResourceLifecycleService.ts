import { randomUUID } from 'node:crypto'
import { sql, type Kysely } from 'kysely'
import { getDatabase } from '../config/database'
import { getDatabaseTenantContext, runWithDatabaseTenantContext } from './DatabaseTenantContext'
import { getSupabaseServiceClient } from '../lib/auth'
import { TOOL_BROKER_RESULT_ORPHAN_GRACE_MS } from '../toolbroker/ToolBrokerPersistenceBudget'

const GiB = 1024 * 1024 * 1024
export const TOOL_BROKER_BACKING_IDEMPOTENCY_PREFIX = 'tool-broker-result:' as const

export const DEFAULT_UPLOAD_RESOURCE_QUOTAS = Object.freeze({
  // Compatibility rollout defaults are above the measured pre-SET-M14 production high-water mark.
  // Platform/tenant policy ownership moves these into the canonical limits registry with SET-M17.
  storageLogicalBytes: 100 * GiB,
  storageObjectCount: 250_000,
  activeDraftCount: 200,
  activeDraftBytes: GiB,
  dailyIngressBytes: 25 * GiB,
  concurrentRequests: 4,
})

export const INTERNAL_TOOL_BROKER_BACKING_QUOTAS = Object.freeze({
  // Internal result backing is still charged to the ordinary tenant totals, but it may consume at
  // most this smaller slice so cached Tool-Broker results cannot starve user-authored uploads.
  storageLogicalBytes: 10 * GiB,
  storageObjectCount: 25_000,
  dailyIngressBytes: Math.floor(DEFAULT_UPLOAD_RESOURCE_QUOTAS.dailyIngressBytes / 10),
  concurrentRequests: 4,
})

/**
 * The allowance for files that wait in chat composers (`chat.upload.active_draft_bytes`), per
 * workspace: the general 1 GiB, or twice the workspace's audio upload limit when that is more.
 * A refusal names the number in force (`effective_value`).
 */
export function chatActiveDraftBytesMaximum(audioLimitBytes: number): number {
  return Math.max(DEFAULT_UPLOAD_RESOURCE_QUOTAS.activeDraftBytes, 2 * audioLimitBytes)
}

export type UploadResourceQuotaKey =
  | 'tenant.storage.logical_bytes'
  | 'tenant.storage.object_count'
  | 'chat.upload.active_draft_count'
  | 'chat.upload.active_draft_bytes'
  | 'tenant.upload.ingress_bytes_per_day'
  | 'chat.upload.concurrent_requests'
  | 'tool_broker.backing.logical_bytes'
  | 'tool_broker.backing.object_count'
  | 'tool_broker.backing.ingress_bytes_per_day'
  | 'tool_broker.backing.concurrent_requests'

export class UploadResourceQuotaError extends Error {
  readonly code = 'UPLOAD_RESOURCE_QUOTA_EXCEEDED'

  constructor(
    readonly limitKey: UploadResourceQuotaKey,
    readonly effectiveValue: number,
    readonly currentOrReservedValue: number,
    readonly unit: 'bytes' | 'objects' | 'drafts' | 'requests',
    readonly currentValue: number = currentOrReservedValue
  ) {
    super(`Upload rejected because ${limitKey} would be exceeded.`)
    this.name = 'UploadResourceQuotaError'
  }
}

export function assertUploadResourceCapacity(input: {
  key: UploadResourceQuotaKey
  current: number
  requested: number
  maximum: number
  unit: UploadResourceQuotaError['unit']
}): void {
  if (input.current + input.requested > input.maximum) {
    throw new UploadResourceQuotaError(
      input.key,
      input.maximum,
      input.current + input.requested,
      input.unit,
      input.current
    )
  }
}

export interface UploadReservation {
  id: string
  tenantId: string
  userId: string | null
  reservedBytes: number
  reservedObjects: number
  reservedDrafts: number
  expiresAt: Date
}

interface StorageRemovalPort {
  remove(bucket: string, paths: string[]): Promise<void>
}

const storageRemoval: StorageRemovalPort = {
  async remove(bucket, paths) {
    const result = await getSupabaseServiceClient().storage.from(bucket).remove(paths)
    if (result.error) throw new Error(result.error.message || 'Storage object removal failed')
  },
}

function numberValue(value: unknown): number {
  const parsed = Number(value ?? 0)
  return Number.isFinite(parsed) ? parsed : 0
}

export class UploadResourceLifecycleService {
  constructor(
    private readonly db: Kysely<any> = getDatabase() as Kysely<any>,
    private readonly storage: StorageRemovalPort = storageRemoval
  ) {}

  async reserve(input: {
    tenantId: string
    userId?: string | null
    requestId?: string | null
    idempotencyKey: string
    bytes: number
    drafts: 0 | 1
    expiresInMs?: number
    resourceClass?: 'tool_broker_result_backing'
    /** Authenticated owner, after the canonical route validates its capture and slot. */
    captureOwnerUserId?: string
    captureAsset?: { assetId: string; assetVersionId: string }
    /** Replaces the default `chat.upload.active_draft_bytes` maximum; see `chatActiveDraftBytesMaximum`. */
    activeDraftBytesMaximum?: number
  }): Promise<UploadReservation> {
    if (input.captureOwnerUserId && input.captureOwnerUserId !== input.userId) {
      throw new Error('Private capture reservation owner does not match its authenticated user.')
    }
    if (!Number.isSafeInteger(input.bytes) || input.bytes <= 0) {
      throw new Error('Upload reservation bytes must be a positive safe integer.')
    }
    const usesToolBrokerPrefix = input.idempotencyKey.startsWith(
      TOOL_BROKER_BACKING_IDEMPOTENCY_PREFIX
    )
    if ((input.resourceClass === 'tool_broker_result_backing') !== usesToolBrokerPrefix) {
      throw new Error('Tool Broker backing resource class and idempotency namespace must match.')
    }
    await this.expireStalePendingUploads({ tenantIds: [input.tenantId], limit: 25 })
    return this.db.transaction().execute(async (trx) => {
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`upload-quota:${input.tenantId}`}, 0))`.execute(
        trx
      )
      let renewedStoredBytes = 0
      let renewedStoredObjects = 0
      if (input.captureAsset) {
        const context = getDatabaseTenantContext()
        const asset = await trx
          .selectFrom('assets as a')
          .innerJoin('asset_versions as v', 'v.asset_id', 'a.id')
          .innerJoin('work_capture as c', 'c.id', 'a.work_capture_id')
          .select(['a.id', 'v.size_bytes', 'v.status'])
          .where('a.id', '=', input.captureAsset.assetId)
          .where('v.id', '=', input.captureAsset.assetVersionId)
          .whereRef('v.version_number', '=', 'a.current_version')
          .where('a.tenant_id', '=', input.tenantId)
          .where('a.owner_id', '=', input.userId ?? '')
          .where('c.owner_user_id', '=', input.userId ?? '')
          .where('c.deleted_at', 'is', null)
          .where('c.state', '=', 'in_box')
          .where('a.deleted_at', 'is', null)
          .where('v.deleted_at', 'is', null)
          .executeTakeFirst()
        if (
          !asset ||
          context?.userId !== input.userId ||
          context?.tenantId !== input.tenantId ||
          input.captureOwnerUserId !== input.userId
        ) {
          throw Object.assign(new Error('Asset file not found'), { code: 'ASSET_NOT_FOUND' })
        }
        // The tenant quota lock covers reuse, renewed admission and binding, so concurrent retries
        // cannot reserve twice for one immutable capture version.
        const active = await trx
          .selectFrom('upload_limit_reservation')
          .selectAll()
          .where('tenant_id', '=', input.tenantId)
          .where('asset_id', '=', input.captureAsset.assetId)
          .where('asset_version_id', '=', input.captureAsset.assetVersionId)
          .where((eb) =>
            eb.or([
              eb('state', '=', 'settled'),
              eb.and([eb('state', '=', 'reserved'), eb('expires_at', '>', sql`clock_timestamp()`)]),
            ])
          )
          .orderBy('created_at', 'desc')
          .executeTakeFirst()
        if (active) return this.toReservation(active)
        // The aggregate already counts a preserved version after its attempt expires. Renewing
        // its reservation must move that same object into the reserved bucket, not charge twice.
        if (!['failed', 'deleted'].includes(asset.status)) {
          renewedStoredBytes = Number(asset.size_bytes ?? 0)
          renewedStoredObjects = 1
        }
      }
      const existing = await trx
        .selectFrom('upload_limit_reservation')
        .selectAll()
        .where('tenant_id', '=', input.tenantId)
        .where('idempotency_key', '=', input.idempotencyKey)
        .executeTakeFirst()
      if (existing) {
        const error = new Error('Upload idempotency key has already been claimed.')
        Object.assign(error, {
          code:
            existing.state === 'reserved'
              ? 'UPLOAD_REQUEST_ALREADY_IN_PROGRESS'
              : 'UPLOAD_IDEMPOTENCY_CONFLICT',
        })
        throw error
      }

      const totals = await sql<{
        stored_bytes: string | number
        stored_objects: string | number
        reserved_bytes: string | number
        reserved_objects: string | number
        reserved_draft_bytes: string | number
        reserved_drafts: string | number
        concurrent_requests: string | number
        active_draft_bytes: string | number
        active_draft_count: string | number
        ingress_24h: string | number
      }>`SELECT * FROM public.sara_upload_quota_totals_v1(${input.tenantId}::uuid)`.execute(trx)
      const totalsRow = totals.rows[0]
      if (!totalsRow) throw new Error('Tenant quota aggregate is not authorized.')
      const storedRow = { bytes: totalsRow.stored_bytes, objects: totalsRow.stored_objects }
      const reservedRow = {
        bytes: totalsRow.reserved_bytes,
        objects: totalsRow.reserved_objects,
        draft_bytes: totalsRow.reserved_draft_bytes,
        drafts: totalsRow.reserved_drafts,
        requests: totalsRow.concurrent_requests,
      }
      const draftsRow = { bytes: totalsRow.active_draft_bytes, count: totalsRow.active_draft_count }
      const ingressRow = { bytes: totalsRow.ingress_24h }
      this.assertCapacity({
        key: 'tenant.storage.logical_bytes',
        current:
          numberValue(storedRow?.bytes) + numberValue(reservedRow?.bytes) - renewedStoredBytes,
        requested: input.bytes,
        maximum: DEFAULT_UPLOAD_RESOURCE_QUOTAS.storageLogicalBytes,
        unit: 'bytes',
      })
      this.assertCapacity({
        key: 'tenant.storage.object_count',
        current:
          numberValue(storedRow?.objects) +
          numberValue(reservedRow?.objects) -
          renewedStoredObjects,
        requested: 1,
        maximum: DEFAULT_UPLOAD_RESOURCE_QUOTAS.storageObjectCount,
        unit: 'objects',
      })
      if (input.drafts) {
        this.assertCapacity({
          key: 'chat.upload.active_draft_count',
          current: numberValue(draftsRow?.count) + numberValue(reservedRow?.drafts),
          requested: 1,
          maximum: DEFAULT_UPLOAD_RESOURCE_QUOTAS.activeDraftCount,
          unit: 'drafts',
        })
        this.assertCapacity({
          key: 'chat.upload.active_draft_bytes',
          current: numberValue(draftsRow?.bytes) + numberValue(reservedRow?.draft_bytes),
          requested: input.bytes,
          maximum: input.activeDraftBytesMaximum ?? DEFAULT_UPLOAD_RESOURCE_QUOTAS.activeDraftBytes,
          unit: 'bytes',
        })
      }
      this.assertCapacity({
        key: 'tenant.upload.ingress_bytes_per_day',
        current: numberValue(ingressRow?.bytes) + numberValue(reservedRow?.bytes),
        requested: input.bytes,
        maximum: DEFAULT_UPLOAD_RESOURCE_QUOTAS.dailyIngressBytes,
        unit: 'bytes',
      })
      // Owner decision: tenant upload concurrency is counted for visibility, not rejected.
      // Internal Tool-Broker backing retains its separate admission limit below.

      if (input.resourceClass === 'tool_broker_result_backing') {
        const internalUsage = await sql<{
          stored_bytes: string | number
          stored_objects: string | number
          reserved_bytes: string | number
          reserved_objects: string | number
          ingress_bytes: string | number
          active_requests: string | number
        }>`
          SELECT
            COALESCE((
              SELECT sum(version.size_bytes)
              FROM asset_versions version
              JOIN assets asset ON asset.id = version.asset_id
              WHERE asset.tenant_id = ${input.tenantId}
                AND asset.deleted_at IS NULL
                AND version.deleted_at IS NULL
                AND version.status NOT IN ('failed', 'deleted')
                AND version.metadata ->> 'schema' = 'sara.asset.internal-tool-broker-result.v1'
                AND NOT EXISTS (
                  SELECT 1
                  FROM upload_limit_reservation reservation
                  WHERE reservation.tenant_id = ${input.tenantId}
                    AND reservation.asset_version_id = version.id
                    AND reservation.state = 'reserved'
                    AND reservation.expires_at > now()
                )
            ), 0) AS stored_bytes,
            COALESCE((
              SELECT count(*)
              FROM asset_versions version
              JOIN assets asset ON asset.id = version.asset_id
              WHERE asset.tenant_id = ${input.tenantId}
                AND asset.deleted_at IS NULL
                AND version.deleted_at IS NULL
                AND version.status NOT IN ('failed', 'deleted')
                AND version.metadata ->> 'schema' = 'sara.asset.internal-tool-broker-result.v1'
                AND NOT EXISTS (
                  SELECT 1
                  FROM upload_limit_reservation reservation
                  WHERE reservation.tenant_id = ${input.tenantId}
                    AND reservation.asset_version_id = version.id
                    AND reservation.state = 'reserved'
                    AND reservation.expires_at > now()
                )
            ), 0) AS stored_objects,
            COALESCE((
              SELECT sum(reserved_bytes)
              FROM upload_limit_reservation
              WHERE tenant_id = ${input.tenantId}
                AND state = 'reserved'
                AND expires_at > now()
                AND idempotency_key LIKE ${`${TOOL_BROKER_BACKING_IDEMPOTENCY_PREFIX}%`}
            ), 0) AS reserved_bytes,
            COALESCE((
              SELECT sum(reserved_objects)
              FROM upload_limit_reservation
              WHERE tenant_id = ${input.tenantId}
                AND state = 'reserved'
                AND expires_at > now()
                AND idempotency_key LIKE ${`${TOOL_BROKER_BACKING_IDEMPOTENCY_PREFIX}%`}
            ), 0) AS reserved_objects,
            COALESCE((
              SELECT sum(event.bytes)
              FROM upload_limit_usage_event event
              JOIN upload_limit_reservation reservation ON reservation.id = event.reservation_id
              WHERE event.tenant_id = ${input.tenantId}
                AND event.event_type = 'settled'
                AND event.created_at >= now() - interval '24 hours'
                AND reservation.idempotency_key LIKE ${`${TOOL_BROKER_BACKING_IDEMPOTENCY_PREFIX}%`}
            ), 0) AS ingress_bytes,
            COALESCE((
              SELECT sum(reserved_concurrency)
              FROM upload_limit_reservation
              WHERE tenant_id = ${input.tenantId}
                AND state = 'reserved'
                AND expires_at > now()
                AND idempotency_key LIKE ${`${TOOL_BROKER_BACKING_IDEMPOTENCY_PREFIX}%`}
            ), 0) AS active_requests
        `.execute(trx)
        const internal = internalUsage.rows[0]
        this.assertCapacity({
          key: 'tool_broker.backing.logical_bytes',
          current: numberValue(internal?.stored_bytes) + numberValue(internal?.reserved_bytes),
          requested: input.bytes,
          maximum: INTERNAL_TOOL_BROKER_BACKING_QUOTAS.storageLogicalBytes,
          unit: 'bytes',
        })
        this.assertCapacity({
          key: 'tool_broker.backing.object_count',
          current: numberValue(internal?.stored_objects) + numberValue(internal?.reserved_objects),
          requested: 1,
          maximum: INTERNAL_TOOL_BROKER_BACKING_QUOTAS.storageObjectCount,
          unit: 'objects',
        })
        this.assertCapacity({
          key: 'tool_broker.backing.ingress_bytes_per_day',
          current: numberValue(internal?.ingress_bytes) + numberValue(internal?.reserved_bytes),
          requested: input.bytes,
          maximum: INTERNAL_TOOL_BROKER_BACKING_QUOTAS.dailyIngressBytes,
          unit: 'bytes',
        })
        this.assertCapacity({
          key: 'tool_broker.backing.concurrent_requests',
          current: numberValue(internal?.active_requests),
          requested: 1,
          maximum: INTERNAL_TOOL_BROKER_BACKING_QUOTAS.concurrentRequests,
          unit: 'requests',
        })
      }

      const expiresAt = new Date(Date.now() + (input.expiresInMs ?? 15 * 60 * 1000))
      const row = await trx
        .insertInto('upload_limit_reservation')
        .values({
          id: randomUUID(),
          tenant_id: input.tenantId,
          user_id: input.userId ?? null,
          ...(input.captureOwnerUserId ? { work_capture_owner_id: input.captureOwnerUserId } : {}),
          request_id: input.requestId ?? null,
          idempotency_key: input.idempotencyKey,
          state: 'reserved',
          reserved_bytes: input.bytes,
          reserved_objects: 1,
          reserved_drafts: input.drafts,
          reserved_concurrency: 1,
          observed_bytes: null,
          asset_id: input.captureAsset?.assetId ?? null,
          asset_version_id: input.captureAsset?.assetVersionId ?? null,
          draft_id: null,
          expires_at: expiresAt,
          settled_at: null,
          released_at: null,
          created_at: new Date(),
          updated_at: new Date(),
        })
        .returningAll()
        .executeTakeFirstOrThrow()
      await this.writeEvent(trx, {
        tenantId: input.tenantId,
        userId: input.userId,
        reservationId: row.id,
        eventType: 'reserved',
        bytes: input.bytes,
        objects: 1,
        drafts: input.drafts,
        reasonCode: 'upload_request_reserved',
      })
      return this.toReservation(row)
    })
  }

  async bindPending(input: {
    reservationId: string
    tenantId: string
    assetId: string
    assetVersionId: string
  }): Promise<void> {
    await this.db
      .updateTable('upload_limit_reservation')
      .set({
        asset_id: input.assetId,
        asset_version_id: input.assetVersionId,
        updated_at: new Date(),
      })
      .where('id', '=', input.reservationId)
      .where('tenant_id', '=', input.tenantId)
      .where('state', '=', 'reserved')
      .executeTakeFirstOrThrow()
  }

  /** Re-admit an expired capture attempt through the ordinary tenant quota calculation. */
  async ensureWorkCaptureReservation(input: {
    tenantId: string
    userId: string
    assetId: string
    assetVersionId: string
    requestId: string
  }): Promise<UploadReservation | null> {
    const asset = await this.db
      .selectFrom('assets as a')
      .innerJoin('asset_versions as v', 'v.asset_id', 'a.id')
      .select(['a.work_capture_id', 'a.size_bytes', 'a.owner_id'])
      .where('a.tenant_id', '=', input.tenantId)
      .where('a.id', '=', input.assetId)
      .where('v.id', '=', input.assetVersionId)
      .executeTakeFirst()
    if (!asset) throw Object.assign(new Error('Asset file not found'), { code: 'ASSET_NOT_FOUND' })
    if (!asset.work_capture_id) return null
    return this.reserve({
      tenantId: input.tenantId,
      userId: input.userId,
      requestId: input.requestId,
      captureOwnerUserId: input.userId,
      captureAsset: { assetId: input.assetId, assetVersionId: input.assetVersionId },
      idempotencyKey: `capture-retry:${randomUUID()}`,
      bytes: Number(asset.size_bytes),
      drafts: 0,
      expiresInMs: 15 * 60 * 1000,
    })
  }

  async getReservationForAsset(input: {
    tenantId: string
    assetId: string
    assetVersionId: string
  }): Promise<UploadReservation | null> {
    const row = await this.db
      .selectFrom('upload_limit_reservation')
      .selectAll()
      .where('tenant_id', '=', input.tenantId)
      .where('asset_id', '=', input.assetId)
      .where('asset_version_id', '=', input.assetVersionId)
      .where('state', 'in', ['reserved', 'settled'])
      .orderBy('created_at', 'desc')
      .executeTakeFirst()
    return row ? this.toReservation(row) : null
  }

  async settle(input: {
    reservationId: string
    tenantId: string
    userId?: string | null
    assetId: string
    assetVersionId: string
    draftId?: string | null
    bucket: string
    path: string
    observedBytes: number
    checksum: string
    observedMime: string
    retentionUntil: Date
  }): Promise<void> {
    await this.db.transaction().execute(async (trx) => {
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`upload-quota:${input.tenantId}`}, 0))`.execute(
        trx
      )
      const row = await trx
        .selectFrom('upload_limit_reservation')
        .selectAll()
        .where('id', '=', input.reservationId)
        .where('tenant_id', '=', input.tenantId)
        .forUpdate()
        .executeTakeFirstOrThrow()
      if (row.state === 'settled') return
      if (
        row.state !== 'reserved' ||
        (row.work_capture_owner_id && new Date(row.expires_at).getTime() <= Date.now())
      ) {
        const error = new Error('Upload reservation is no longer active.')
        Object.assign(error, { code: 'UPLOAD_RESERVATION_INACTIVE' })
        throw error
      }
      if (input.observedBytes > Number(row.reserved_bytes)) {
        const error = new Error('Observed upload size exceeds the reserved amount.')
        Object.assign(error, { code: 'UPLOAD_RESERVATION_SIZE_EXCEEDED' })
        throw error
      }
      const now = new Date()
      await trx
        .updateTable('upload_limit_reservation')
        .set({
          state: 'settled',
          observed_bytes: input.observedBytes,
          asset_id: input.assetId,
          asset_version_id: input.assetVersionId,
          draft_id: input.draftId ?? null,
          reserved_concurrency: 0,
          settled_at: now,
          updated_at: now,
        })
        .where('id', '=', input.reservationId)
        .execute()
      await trx
        .insertInto('upload_resource_lifecycle')
        .values({
          id: randomUUID(),
          tenant_id: input.tenantId,
          user_id: input.userId ?? null,
          reservation_id: input.reservationId,
          asset_id: input.assetId,
          asset_version_id: input.assetVersionId,
          draft_id: input.draftId ?? null,
          storage_bucket: input.bucket,
          storage_path: input.path,
          observed_bytes: input.observedBytes,
          checksum_sha256: input.checksum,
          observed_mime: input.observedMime,
          state: 'ready',
          exclusive_object: true,
          retention_until: input.retentionUntil,
          reclaimed_at: null,
          last_error_code: null,
          created_at: now,
          updated_at: now,
        })
        .onConflict((conflict) => conflict.column('reservation_id').doNothing())
        .execute()
      await this.writeEvent(trx, {
        tenantId: input.tenantId,
        userId: input.userId,
        reservationId: input.reservationId,
        eventType: 'settled',
        bytes: input.observedBytes,
        objects: 1,
        drafts: input.draftId ? 1 : 0,
        reasonCode: 'storage_observed_settlement',
        resourceId: input.assetVersionId,
      })
    })
  }

  async release(input: {
    reservationId: string
    tenantId: string
    reasonCode: string
  }): Promise<void> {
    await this.db.transaction().execute(async (trx) => {
      const row = await trx
        .updateTable('upload_limit_reservation')
        .set({
          state: 'released',
          reserved_concurrency: 0,
          released_at: new Date(),
          updated_at: new Date(),
        })
        .where('id', '=', input.reservationId)
        .where('tenant_id', '=', input.tenantId)
        .where('state', '=', 'reserved')
        .returningAll()
        .executeTakeFirst()
      if (!row) return
      await this.writeEvent(trx, {
        tenantId: input.tenantId,
        userId: row.user_id,
        reservationId: row.id,
        eventType: 'released',
        bytes: Number(row.reserved_bytes),
        objects: Number(row.reserved_objects),
        drafts: Number(row.reserved_drafts),
        reasonCode: input.reasonCode,
      })
    })
  }

  /**
   * Finish quota/lifecycle accounting for an exclusive internal asset whose storage object has
   * already been removed by its canonical retention owner.
   *
   * The caller must invoke this inside the same transaction that marks the asset/version deleted.
   * A crash between upload and the ordinary `settle` call is reconciled honestly: the bytes still
   * count as ingress, then the exclusive resource is recorded reclaimed. This method deliberately
   * does not remove storage itself; the feature owner must first revalidate its own live-reference
   * predicate while holding the asset-version row lock.
   */
  async finalizeExclusiveInternalReclaimInTransaction(
    trx: Kysely<any>,
    input: {
      reservationId: string
      tenantId: string
      userId?: string | null
      assetId: string
      assetVersionId: string
      bucket: string
      path: string
      observedBytes: number
      checksum: string
      observedMime: string
      retentionUntil: Date
      reasonCode: string
      storageWriteObserved: boolean
    }
  ): Promise<boolean> {
    const reservation = await trx
      .selectFrom('upload_limit_reservation')
      .selectAll()
      .where('id', '=', input.reservationId)
      .where('tenant_id', '=', input.tenantId)
      .forUpdate()
      .executeTakeFirst()
    if (!reservation) return false
    if (!String(reservation.idempotency_key).startsWith(TOOL_BROKER_BACKING_IDEMPOTENCY_PREFIX)) {
      return false
    }
    if (
      (reservation.asset_id && reservation.asset_id !== input.assetId) ||
      (reservation.asset_version_id && reservation.asset_version_id !== input.assetVersionId)
    ) {
      return false
    }

    if (
      (reservation.state === 'released' || reservation.state === 'expired') &&
      !input.storageWriteObserved
    ) {
      return true
    }

    const now = new Date()
    if (reservation.state === 'reserved') {
      await trx
        .updateTable('upload_limit_reservation')
        .set({
          state: 'settled',
          observed_bytes: input.observedBytes,
          asset_id: input.assetId,
          asset_version_id: input.assetVersionId,
          reserved_concurrency: 0,
          settled_at: now,
          updated_at: now,
        })
        .where('id', '=', input.reservationId)
        .execute()
      await this.writeEvent(trx, {
        tenantId: input.tenantId,
        userId: input.userId ?? reservation.user_id,
        reservationId: input.reservationId,
        eventType: 'settled',
        bytes: input.observedBytes,
        objects: 1,
        drafts: 0,
        reasonCode: 'internal_storage_observed_before_reclaim',
        resourceId: input.assetVersionId,
      })
    }

    if (reservation.state === 'released' || reservation.state === 'expired') {
      const accounted = await trx
        .selectFrom('upload_limit_usage_event')
        .select('id')
        .where('tenant_id', '=', input.tenantId)
        .where('reservation_id', '=', input.reservationId)
        .where('event_type', '=', 'settled')
        .limit(1)
        .executeTakeFirst()
      if (!accounted) {
        // An expired upload may have reached storage after the first empty-path remove. Charge the
        // exact declared bytes conservatively so crash/retry churn cannot evade the Broker ingress
        // subcap. The reservation remains terminal; this event is the quota accounting fact.
        await this.writeEvent(trx, {
          tenantId: input.tenantId,
          userId: input.userId ?? reservation.user_id,
          reservationId: input.reservationId,
          eventType: 'settled',
          bytes: input.observedBytes,
          objects: 1,
          drafts: 0,
          reasonCode: 'internal_storage_conservatively_observed_after_expiry',
          resourceId: input.assetVersionId,
        })
      }
    }

    if (!['reserved', 'settled', 'released', 'expired'].includes(String(reservation.state))) {
      return false
    }

    // The reservation row lock serializes all reclaim attempts for this exclusive object. Keep a
    // durable reclaimed lifecycle row as the terminal accounting acknowledgement: late-storage
    // tombstone probes may continue removing the physical path, but they must not append an
    // unbounded reclaimed event (or churn this row) on every probe.
    const existingLifecycle = await trx
      .selectFrom('upload_resource_lifecycle')
      .select(['id', 'state'])
      .where('reservation_id', '=', input.reservationId)
      .forUpdate()
      .executeTakeFirst()
    if (existingLifecycle?.state === 'reclaimed') return true

    const lifecycle = existingLifecycle
      ? await trx
          .updateTable('upload_resource_lifecycle')
          .set({
            state: 'reclaimed',
            reclaimed_at: now,
            last_error_code: null,
            updated_at: now,
          })
          .where('id', '=', existingLifecycle.id)
          .returning('id')
          .executeTakeFirst()
      : await trx
          .insertInto('upload_resource_lifecycle')
          .values({
            id: randomUUID(),
            tenant_id: input.tenantId,
            user_id: input.userId ?? reservation.user_id,
            reservation_id: input.reservationId,
            asset_id: input.assetId,
            asset_version_id: input.assetVersionId,
            draft_id: null,
            storage_bucket: input.bucket,
            storage_path: input.path,
            observed_bytes: input.observedBytes,
            checksum_sha256: input.checksum,
            observed_mime: input.observedMime,
            state: 'reclaimed',
            exclusive_object: true,
            retention_until: input.retentionUntil,
            reclaimed_at: now,
            last_error_code: null,
            created_at: now,
            updated_at: now,
          })
          .returning('id')
          .executeTakeFirst()
    if (!lifecycle) return false

    await this.writeEvent(trx, {
      tenantId: input.tenantId,
      userId: input.userId ?? reservation.user_id,
      reservationId: input.reservationId,
      eventType: 'reclaimed',
      bytes: input.observedBytes,
      objects: 1,
      drafts: 0,
      reasonCode: input.reasonCode,
      resourceId: input.assetVersionId,
    })
    return true
  }

  async linkDraft(input: {
    reservationId: string
    tenantId: string
    draftId: string
    retentionUntil: Date
  }): Promise<void> {
    await this.db.transaction().execute(async (trx) => {
      await trx
        .updateTable('upload_limit_reservation')
        .set({ draft_id: input.draftId, updated_at: new Date() })
        .where('id', '=', input.reservationId)
        .where('tenant_id', '=', input.tenantId)
        .where('state', '=', 'settled')
        .executeTakeFirstOrThrow()
      await trx
        .updateTable('upload_resource_lifecycle')
        .set({
          draft_id: input.draftId,
          retention_until: input.retentionUntil,
          updated_at: new Date(),
        })
        .where('reservation_id', '=', input.reservationId)
        .where('tenant_id', '=', input.tenantId)
        .executeTakeFirstOrThrow()
    })
  }

  async markReservationTerminal(input: {
    reservationId: string
    tenantId: string
    state: 'cancelled' | 'expired'
  }): Promise<void> {
    await this.db
      .updateTable('upload_resource_lifecycle')
      .set({ state: input.state, retention_until: new Date(), updated_at: new Date() })
      .where('reservation_id', '=', input.reservationId)
      .where('tenant_id', '=', input.tenantId)
      .where('state', 'not in', ['attached', 'retained', 'reclaimed'])
      .execute()
  }

  async markDraftTerminal(input: {
    tenantId: string
    draftIds: string[]
    state: 'attached' | 'cancelled' | 'expired'
  }): Promise<void> {
    if (input.draftIds.length === 0) return
    await this.db
      .updateTable('upload_resource_lifecycle')
      .set({ state: input.state, updated_at: new Date() })
      .where('tenant_id', '=', input.tenantId)
      .where('draft_id', 'in', input.draftIds)
      .where('state', 'not in', ['reclaimed', 'retained'])
      .execute()
  }

  /** The existing heartbeat owns this sweep; paths survive until every removal succeeds. */
  async reclaimDueWorkCaptures(
    input: { tenantIds?: readonly string[]; limit?: number } = {}
  ): Promise<{
    discovered: number
    purged: number
    retained: number
    failed: number
  }> {
    const result = { discovered: 0, purged: 0, retained: 0, failed: 0 }
    const limit = Math.min(Math.max(input.limit ?? 25, 1), 100)
    // An explicit empty runtime allowlist must never become an unscoped platform sweep.
    const scopes = input.tenantIds === undefined ? [null] : [...new Set(input.tenantIds)]
    for (const tenantId of scopes) {
      const remaining = limit - result.discovered
      if (remaining <= 0) break
      const context = tenantId
        ? { tenantId, userId: null, tenantRole: 'worker', isPlatformAdmin: false }
        : { tenantId: null, userId: null, tenantRole: 'platform_worker', isPlatformAdmin: true }
      // Quota attempts can expire before trash is due; this function never returns/removes bytes.
      await runWithDatabaseTenantContext(context, () =>
        sql`select public.expire_work_capture_upload_attempts_v1(${tenantId}::uuid, ${limit})`.execute(
          this.db
        )
      )
      const prepared = await runWithDatabaseTenantContext(context, () =>
        sql<{
          tenant_id: string
          capture_id: string
          status: 'prepared' | 'retained' | 'failed'
          paths: { bucket: string; path: string }[]
        }>`select * from public.prepare_work_capture_purge_v1(${tenantId}::uuid, ${remaining})`.execute(
          this.db
        )
      )
      result.discovered += prepared.rows.length
      for (const capture of prepared.rows) {
        if (capture.status === 'retained') {
          result.retained += 1
          continue
        }
        if (capture.status !== 'prepared') {
          result.failed += 1
          continue
        }
        try {
          let removed = true
          // Same canonical adapter as terminal upload reclamation. Repeating successful object
          // removals on retry is intentional; metadata remains until the complete set succeeds.
          try {
            for (const object of capture.paths)
              await this.storage.remove(object.bucket, [object.path])
          } catch {
            removed = false
          }
          const finished = await runWithDatabaseTenantContext(
            {
              tenantId: capture.tenant_id,
              userId: null,
              tenantRole: 'worker',
              isPlatformAdmin: false,
            },
            () =>
              sql<{ purged: boolean }>`select public.finish_work_capture_purge_v1(
              ${capture.tenant_id}::uuid, ${capture.capture_id}::uuid,
              ${JSON.stringify(capture.paths)}::jsonb, ${removed}
            ) as purged`.execute(this.db)
          )
          if (finished.rows[0]?.purged) result.purged += 1
          else result.failed += 1
        } catch {
          // A failed capture must not prevent the remaining prepared captures from being
          // finished during the same heartbeat. The canonical SQL function leaves metadata in
          // place when finish fails, so this remains safe to retry on the next tick.
          result.failed += 1
        }
      }
    }
    return result
  }

  async reclaimTerminal(input: { tenantIds?: string[] | null; limit?: number } = {}): Promise<{
    reclaimed: number
    retained: number
    failed: number
  }> {
    let query = this.db
      .selectFrom('upload_resource_lifecycle')
      .select(['id'])
      .where('state', 'in', ['cancelled', 'expired', 'reclaim_pending', 'reclaim_failed'])
      .where('retention_until', '<=', new Date())
      .orderBy('updated_at', 'asc')
      .limit(Math.min(Math.max(input.limit ?? 25, 1), 100))
    if (input.tenantIds?.length) query = query.where('tenant_id', 'in', input.tenantIds)
    const candidates = await query.execute()
    const result = { reclaimed: 0, retained: 0, failed: 0 }
    for (const candidate of candidates) {
      const prepared = await this.prepareReclaim(candidate.id)
      if (!prepared) continue
      if (prepared.retained) {
        result.retained += 1
        continue
      }
      try {
        await this.storage.remove(prepared.bucket, [prepared.path])
        await this.finishReclaim(prepared.id, prepared.tenantId, true)
        result.reclaimed += 1
      } catch {
        await this.finishReclaim(prepared.id, prepared.tenantId, false)
        result.failed += 1
      }
    }
    return result
  }

  async expireStalePendingUploads(
    input: {
      tenantIds?: string[] | null
      limit?: number
      now?: Date
      resourceClass?: 'tool_broker_result_backing'
    } = {}
  ): Promise<{ expired: number; reclaimed: number; failed: number }> {
    const observedAt = input.now ?? new Date()
    const context = getDatabaseTenantContext()
    let privateExpired = 0
    if (
      !input.resourceClass &&
      !context?.userId &&
      (context?.tenantRole === 'worker' || context?.tenantRole === 'platform_worker')
    ) {
      const tenants = input.tenantIds ?? (context.tenantId ? [context.tenantId] : [])
      for (const tenant of tenants) {
        const result = await sql<{
          expired: number
        }>`SELECT public.expire_work_capture_upload_attempts_v1(
          ${tenant}::uuid, ${input.limit ?? 25}::integer) AS expired`.execute(this.db)
        privateExpired += Number(result.rows[0]?.expired ?? 0)
      }
    }
    let query = this.db
      .selectFrom('upload_limit_reservation')
      .select(['id'])
      .where((eb) =>
        eb.or([
          eb.and([eb('state', '=', 'reserved'), eb('expires_at', '<=', observedAt)]),
          eb.and([
            eb('state', '=', 'expired'),
            eb('released_at', 'is', null),
            eb('asset_version_id', 'is not', null),
          ]),
        ])
      )
      // Cleanup attempts update updated_at, so a failed oldest object cannot poison the bounded
      // prefix forever. The reservation remains expired/retryable, but later candidates progress.
      .orderBy('updated_at', 'asc')
      .limit(Math.min(Math.max(input.limit ?? 25, 1), 100))
    if (input.tenantIds?.length) query = query.where('tenant_id', 'in', input.tenantIds)
    if (input.resourceClass === 'tool_broker_result_backing') {
      query = query.where('idempotency_key', 'like', `${TOOL_BROKER_BACKING_IDEMPOTENCY_PREFIX}%`)
    }
    const candidates = await query.execute()
    const result = { expired: privateExpired, reclaimed: 0, failed: 0 }
    for (const candidate of candidates) {
      const pending = await this.db.transaction().execute(async (trx) => {
        const reservation = await trx
          .selectFrom('upload_limit_reservation')
          .selectAll()
          .where('id', '=', candidate.id)
          .where('state', 'in', ['reserved', 'expired'])
          .forUpdate()
          .executeTakeFirst()
        if (!reservation) return null
        const newlyExpired = reservation.state === 'reserved'
        if (newlyExpired && new Date(reservation.expires_at).getTime() > observedAt.getTime()) {
          return null
        }
        let storage: { bucket: string; path: string } | null = null
        if (
          !reservation.work_capture_owner_id &&
          reservation.asset_id &&
          reservation.asset_version_id
        ) {
          const version = await trx
            .selectFrom('asset_versions as version')
            .innerJoin('assets as asset', 'asset.id', 'version.asset_id')
            .select([
              'version.storage_bucket',
              'version.storage_path',
              'version.metadata',
              'asset.work_capture_id',
            ])
            .where('asset.tenant_id', '=', reservation.tenant_id)
            .where('asset.id', '=', reservation.asset_id)
            .where('version.id', '=', reservation.asset_version_id)
            .where('version.status', 'in', ['uploading', 'deleted'])
            .forUpdate()
            .executeTakeFirst()
          if (version && !version.work_capture_id) {
            const now = new Date()
            storage = { bucket: version.storage_bucket, path: version.storage_path }
            if (newlyExpired) {
              const brokerBacking = String(reservation.idempotency_key).startsWith(
                TOOL_BROKER_BACKING_IDEMPOTENCY_PREFIX
              )
              const cleanupAfter = new Date(
                observedAt.getTime() + TOOL_BROKER_RESULT_ORPHAN_GRACE_MS
              )
              await trx
                .updateTable('asset_versions')
                .set({
                  status: 'deleted',
                  deleted_at: now,
                  metadata: brokerBacking
                    ? sql`jsonb_set(
                        jsonb_set(
                          COALESCE(metadata, '{}'::jsonb),
                          '{late_storage_cleanup_pending}',
                          'true'::jsonb,
                          true
                        ),
                        '{late_storage_cleanup_after}',
                        to_jsonb(${cleanupAfter.toISOString()}::text),
                        true
                      )`
                    : version.metadata,
                  updated_at: now,
                })
                .where('id', '=', reservation.asset_version_id)
                .execute()
              await trx
                .updateTable('assets')
                .set({ status: 'deleted', deleted_at: now, updated_at: now })
                .where('id', '=', reservation.asset_id)
                .execute()
            }
          }
        }
        if (newlyExpired) {
          await trx
            .updateTable('upload_limit_reservation')
            .set({
              state: 'expired',
              reserved_concurrency: 0,
              updated_at: new Date(),
              ...(reservation.work_capture_owner_id ? { released_at: new Date() } : {}),
            })
            .where('id', '=', reservation.id)
            .execute()
          await this.writeEvent(trx, {
            tenantId: reservation.tenant_id,
            userId: reservation.user_id,
            reservationId: reservation.id,
            eventType: 'expired',
            bytes: Number(reservation.reserved_bytes),
            objects: Number(reservation.reserved_objects),
            drafts: Number(reservation.reserved_drafts),
            reasonCode: storage ? 'stale_signed_upload' : 'stale_unbound_reservation',
            resourceId: reservation.asset_version_id,
          })
        }
        return {
          id: reservation.id,
          tenantId: reservation.tenant_id,
          userId: reservation.user_id,
          bytes: Number(reservation.reserved_bytes),
          resourceId: reservation.asset_version_id,
          storage,
        }
      })
      if (!pending) continue
      result.expired += 1
      if (!pending.storage) continue
      try {
        await this.storage.remove(pending.storage.bucket, [pending.storage.path])
        await this.recordPendingCleanup(pending, true)
        result.reclaimed += 1
      } catch {
        await this.recordPendingCleanup(pending, false)
        result.failed += 1
      }
    }
    return result
  }

  /**
   * Platform-visible keyset page of tenants that have ever created an upload reservation.
   *
   * `upload_limit_reservation` deliberately has no platform-admin SELECT policy. Its immutable
   * usage event is the canonical platform-visible inventory, and every reservation writes its
   * `reserved` event in the same transaction. Callers must re-enter tenant context before reading
   * the reservation itself.
   */
  async listUploadReservationTenantPage(input: {
    afterTenantId?: string | null
    limit?: number
  }): Promise<{ tenantIds: string[]; nextAfterTenantId: string | null }> {
    const limit = Math.max(1, Math.min(input.limit ?? 128, 512))
    let query = this.db
      .selectFrom('upload_limit_usage_event')
      .select('tenant_id')
      .where('reservation_id', 'is not', null)
      .groupBy('tenant_id')
      .orderBy('tenant_id', 'asc')
      .limit(limit + 1)
    if (input.afterTenantId) query = query.where('tenant_id', '>', input.afterTenantId)
    const rows = await query.execute()
    const tenantIds = rows.slice(0, limit).map((row) => row.tenant_id)
    return {
      tenantIds,
      nextAfterTenantId: rows.length > limit ? (tenantIds.at(-1) ?? null) : null,
    }
  }

  /** Tenant-scoped stale Broker reservation probe; RLS remains the authority for the row read. */
  async findStaleToolBrokerBackingForTenant(input: {
    tenantId: string
    now?: Date
  }): Promise<{ tenantId: string; oldestPendingAt: Date } | null> {
    const observedAt = input.now ?? new Date()
    const row = await this.db
      .selectFrom('upload_limit_reservation')
      .select(sql<Date | null>`min(updated_at)`.as('oldest_pending_at'))
      .where('tenant_id', '=', input.tenantId)
      .where('idempotency_key', 'like', `${TOOL_BROKER_BACKING_IDEMPOTENCY_PREFIX}%`)
      .where((eb) =>
        eb.or([
          eb.and([eb('state', '=', 'reserved'), eb('expires_at', '<=', observedAt)]),
          eb.and([
            eb('state', '=', 'expired'),
            eb('released_at', 'is', null),
            eb('asset_version_id', 'is not', null),
          ]),
        ])
      )
      .executeTakeFirst()
    if (!row?.oldest_pending_at) return null
    return { tenantId: input.tenantId, oldestPendingAt: row.oldest_pending_at }
  }

  async getTenantUsage(tenantId: string): Promise<Record<string, unknown>> {
    const result = await sql<{
      logical_bytes: string | number
      object_count: string | number
      active_draft_bytes: string | number
      active_draft_count: string | number
      reserved_bytes: string | number
      concurrent_requests: string | number
      ingress_24h: string | number
      reclaim_pending: string | number
      reclaim_failed: string | number
    }>`SELECT * FROM public.sara_upload_quota_totals_v1(${tenantId}::uuid)`.execute(this.db)
    const row = result.rows[0]
    if (!row) throw new Error('Tenant quota aggregate is not authorized.')
    return {
      schemaVersion: 1,
      measuredAt: new Date().toISOString(),
      usage: {
        storageLogicalBytes: numberValue(row?.logical_bytes),
        storageObjectCount: numberValue(row?.object_count),
        activeDraftBytes: numberValue(row?.active_draft_bytes),
        activeDraftCount: numberValue(row?.active_draft_count),
        reservedBytes: numberValue(row?.reserved_bytes),
        concurrentRequests: numberValue(row?.concurrent_requests),
        ingressBytes24h: numberValue(row?.ingress_24h),
        reclaimPending: numberValue(row?.reclaim_pending),
        reclaimFailed: numberValue(row?.reclaim_failed),
      },
      quotas: DEFAULT_UPLOAD_RESOURCE_QUOTAS,
    }
  }

  private async prepareReclaim(
    id: string
  ): Promise<
    | { retained: true }
    | { retained: false; id: string; tenantId: string; bucket: string; path: string }
    | null
  > {
    return this.db.transaction().execute(async (trx) => {
      const row = await trx
        .selectFrom('upload_resource_lifecycle')
        .selectAll()
        .where('id', '=', id)
        .forUpdate()
        .executeTakeFirst()
      if (
        !row ||
        !['cancelled', 'expired', 'reclaim_pending', 'reclaim_failed'].includes(row.state)
      ) {
        return null
      }
      // Capture storage belongs to the capture's 30-day trash boundary, never a quota attempt.
      // Only the due-capture prepare/finish path may remove it, including owner-driven calls.
      if (row.work_capture_owner_id) return { retained: true }
      if (row.draft_id) {
        await trx
          .selectFrom('chat_upload_draft')
          .select('id')
          .where('id', '=', row.draft_id)
          .forUpdate()
          .executeTakeFirst()
      }
      const [attachment, otherDraft, source] = await Promise.all([
        trx
          .selectFrom('chat_message_attachments')
          .select('id')
          .where('tenant_id', '=', row.tenant_id)
          .where('asset_version_id', '=', row.asset_version_id)
          .limit(1)
          .executeTakeFirst(),
        trx
          .selectFrom('chat_upload_draft')
          .select('id')
          .where('tenant_id', '=', row.tenant_id)
          .where('asset_version_id', '=', row.asset_version_id)
          .where('consumed_at', 'is', null)
          .where('status', 'in', ['ready', 'preparing', 'blocked', 'unsupported', 'failed'])
          .limit(1)
          .executeTakeFirst(),
        trx
          .selectFrom('asset_sources')
          .select('asset_id')
          .where('asset_id', '=', row.asset_id)
          .limit(1)
          .executeTakeFirst(),
      ])
      if (attachment || otherDraft || source || !row.exclusive_object) {
        await trx
          .updateTable('upload_resource_lifecycle')
          .set({ state: attachment ? 'attached' : 'retained', updated_at: new Date() })
          .where('id', '=', row.id)
          .execute()
        if (!attachment) {
          await this.writeEvent(trx, {
            tenantId: row.tenant_id,
            userId: row.user_id,
            reservationId: row.reservation_id,
            eventType: 'retained',
            bytes: Number(row.observed_bytes),
            objects: 1,
            drafts: row.draft_id ? 1 : 0,
            reasonCode: otherDraft
              ? 'active_draft_reference'
              : source
                ? 'asset_source_reference'
                : 'shared_object',
            resourceId: row.asset_version_id,
          })
        }
        return { retained: true }
      }
      const now = new Date()
      await trx
        .updateTable('upload_resource_lifecycle')
        .set({ state: 'reclaim_pending', last_error_code: null, updated_at: now })
        .where('id', '=', row.id)
        .execute()
      await trx
        .updateTable('asset_versions')
        .set({ status: 'deleted', deleted_at: now, updated_at: now })
        .where('id', '=', row.asset_version_id)
        .where('deleted_at', 'is', null)
        .execute()
      await trx
        .updateTable('assets')
        .set({ status: 'deleted', deleted_at: now, updated_at: now })
        .where('id', '=', row.asset_id)
        .where('deleted_at', 'is', null)
        .execute()
      await this.writeEvent(trx, {
        tenantId: row.tenant_id,
        userId: row.user_id,
        reservationId: row.reservation_id,
        eventType: 'reclaim_pending',
        bytes: Number(row.observed_bytes),
        objects: 1,
        drafts: row.draft_id ? 1 : 0,
        reasonCode: 'exclusive_unreferenced_upload',
        resourceId: row.asset_version_id,
      })
      return {
        retained: false,
        id: row.id,
        tenantId: row.tenant_id,
        bucket: row.storage_bucket,
        path: row.storage_path,
      }
    })
  }

  private async finishReclaim(id: string, tenantId: string, succeeded: boolean): Promise<void> {
    await this.db.transaction().execute(async (trx) => {
      const row = await trx
        .updateTable('upload_resource_lifecycle')
        .set({
          state: succeeded ? 'reclaimed' : 'reclaim_failed',
          reclaimed_at: succeeded ? new Date() : null,
          last_error_code: succeeded ? null : 'STORAGE_REMOVE_FAILED',
          updated_at: new Date(),
        })
        .where('id', '=', id)
        .where('tenant_id', '=', tenantId)
        .returningAll()
        .executeTakeFirst()
      if (!row) return
      await this.writeEvent(trx, {
        tenantId,
        userId: row.user_id,
        reservationId: row.reservation_id,
        eventType: succeeded ? 'reclaimed' : 'reclaim_failed',
        bytes: Number(row.observed_bytes),
        objects: 1,
        drafts: row.draft_id ? 1 : 0,
        reasonCode: succeeded ? 'storage_object_removed' : 'storage_remove_failed',
        resourceId: row.asset_version_id,
      })
    })
  }

  private async recordPendingCleanup(
    input: {
      id: string
      tenantId: string
      userId: string | null
      bytes: number
      resourceId: string | null
    },
    succeeded: boolean
  ): Promise<void> {
    await this.db.transaction().execute(async (trx) => {
      await trx
        .updateTable('upload_limit_reservation')
        .set({ released_at: succeeded ? new Date() : null, updated_at: new Date() })
        .where('id', '=', input.id)
        .where('tenant_id', '=', input.tenantId)
        .execute()
      await this.writeEvent(trx, {
        tenantId: input.tenantId,
        userId: input.userId,
        reservationId: input.id,
        eventType: succeeded ? 'reclaimed' : 'reclaim_failed',
        bytes: input.bytes,
        objects: 1,
        drafts: 0,
        reasonCode: succeeded ? 'stale_storage_object_removed' : 'stale_storage_remove_failed',
        resourceId: input.resourceId,
      })
    })
  }

  private assertCapacity(input: {
    key: UploadResourceQuotaKey
    current: number
    requested: number
    maximum: number
    unit: UploadResourceQuotaError['unit']
  }): void {
    assertUploadResourceCapacity(input)
  }

  private toReservation(row: any): UploadReservation {
    return {
      id: String(row.id),
      tenantId: String(row.tenant_id),
      userId: row.user_id ? String(row.user_id) : null,
      reservedBytes: Number(row.reserved_bytes),
      reservedObjects: Number(row.reserved_objects),
      reservedDrafts: Number(row.reserved_drafts),
      expiresAt: new Date(row.expires_at),
    }
  }

  private async writeEvent(
    db: Kysely<any>,
    input: {
      tenantId: string
      userId?: string | null
      reservationId?: string | null
      eventType: string
      bytes: number
      objects: number
      drafts: number
      reasonCode: string
      resourceId?: string | null
    }
  ): Promise<void> {
    await db
      .insertInto('upload_limit_usage_event')
      .values({
        id: randomUUID(),
        tenant_id: input.tenantId,
        user_id: input.userId ?? null,
        reservation_id: input.reservationId ?? null,
        event_type: input.eventType,
        bytes: input.bytes,
        objects: input.objects,
        drafts: input.drafts,
        reason_code: input.reasonCode,
        resource_id: input.resourceId ?? null,
        created_at: new Date(),
      })
      .execute()
  }
}

export const uploadResourceLifecycleService = new UploadResourceLifecycleService()
