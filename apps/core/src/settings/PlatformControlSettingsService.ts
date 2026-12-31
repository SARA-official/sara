import { sql, type Kysely } from 'kysely'
import { getDatabase } from '../config/database'
import { writeSettingsMutationAudit } from './SettingsAuditService'

export type PlatformControlSettingKey =
  | 'chat_upload_limits'
  | 'ai.workload_rollout'
  | 'worker_runtime'
  | 'heartbeat.email_canary'
  | 'onboarding.prompt'

export class PlatformControlSettingError extends Error {
  constructor(
    message: string,
    public readonly code: 'STALE_SETTING_REVISION' | 'PLATFORM_SETTING_NOT_ALLOWED'
  ) {
    super(message)
    this.name = 'PlatformControlSettingError'
  }
}

export interface PlatformControlSettingRecord<T> {
  value: T
  revision: number
  updatedAt: Date | string
}

const ALLOWED_KEYS = new Set<PlatformControlSettingKey>([
  'chat_upload_limits',
  'ai.workload_rollout',
  'worker_runtime',
  'heartbeat.email_canary',
  'onboarding.prompt',
])

export interface PlatformControlSettingMutationContext<T> {
  current: PlatformControlSettingRecord<T> | null
  nextRevision: number
  transaction: Kysely<any>
}

export type PlatformControlSettingLock = (
  transaction: Kysely<any>,
  key: PlatformControlSettingKey
) => Promise<void>

const acquirePlatformControlSettingLock: PlatformControlSettingLock = async (transaction, key) => {
  // A row lock cannot serialize the first write because no row exists yet. The transaction-scoped
  // advisory lock closes that creation race and the subsequent FOR UPDATE keeps the persisted row
  // on the same serialized path. A hash collision can only over-serialize unrelated keys.
  await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`sara:platform_runtime_settings:${key}`}, 0))`.execute(
    transaction
  )
}

function capabilityFor(key: PlatformControlSettingKey): string {
  if (key === 'chat_upload_limits') return 'platform.limits.manage'
  if (key === 'ai.workload_rollout') return 'platform.ai_rollout.manage'
  return 'platform.runtime.manage'
}

/** Revisioned, audited owner for adopted platform control records. */
export class PlatformControlSettingsService {
  constructor(
    private readonly db: Kysely<any> = getDatabase() as Kysely<any>,
    private readonly acquireLock: PlatformControlSettingLock = acquirePlatformControlSettingLock
  ) {}

  async get<T>(key: PlatformControlSettingKey): Promise<PlatformControlSettingRecord<T> | null> {
    this.assertAllowed(key)
    const row = await this.db
      .selectFrom('platform_runtime_settings')
      .select(['value', 'revision', 'updated_at'])
      .where('key', '=', key)
      .executeTakeFirst()
    return row
      ? { value: row.value as T, revision: Number(row.revision ?? 1), updatedAt: row.updated_at }
      : null
  }

  async update<T extends Record<string, unknown>>(input: {
    key: PlatformControlSettingKey
    value: T
    expectedRevision: number
    reason: string
    actorId?: string | null
    requestId?: string | null
    idempotencyKey?: string | null
  }): Promise<PlatformControlSettingRecord<T>> {
    return this.mutate({
      ...input,
      isReplay: undefined,
      buildValue: () => input.value,
    })
  }

  async mutate<T extends Record<string, unknown>>(input: {
    key: PlatformControlSettingKey
    expectedRevision: number
    reason: string
    actorId?: string | null
    requestId?: string | null
    idempotencyKey?: string | null
    /**
     * Checked under the same-key transaction lock before revision validation. This lets a retried
     * operation return its already-applied record even though its original expected revision is
     * now stale. Throw from the callback when an operation ID was reused with another request.
     */
    isReplay?: (current: PlatformControlSettingRecord<T> | null) => boolean
    buildValue: (context: PlatformControlSettingMutationContext<T>) => T | Promise<T>
  }): Promise<PlatformControlSettingRecord<T>> {
    this.assertAllowed(input.key)
    return this.db.transaction().execute(async (trx) => {
      await this.acquireLock(trx, input.key)
      const current = await trx
        .selectFrom('platform_runtime_settings')
        .select(['value', 'revision', 'updated_at'])
        .where('key', '=', input.key)
        .forUpdate()
        .executeTakeFirst()
      const currentRevision = current ? Number(current.revision ?? 1) : 0
      const currentRecord = current
        ? {
            value: current.value as T,
            revision: currentRevision,
            updatedAt: current.updated_at,
          }
        : null

      if (input.isReplay?.(currentRecord)) {
        if (!currentRecord) {
          throw new Error('A platform setting replay cannot resolve without a current record.')
        }
        return currentRecord
      }

      if (currentRevision !== input.expectedRevision) {
        throw new PlatformControlSettingError(
          `Setting revision changed (expected ${input.expectedRevision}, current ${currentRevision})`,
          'STALE_SETTING_REVISION'
        )
      }
      const revision = currentRevision + 1
      const now = new Date()
      const value = await input.buildValue({
        current: currentRecord,
        nextRevision: revision,
        transaction: trx,
      })
      await trx
        .insertInto('platform_runtime_settings')
        .values({
          key: input.key,
          value,
          revision,
          created_by: input.actorId ?? null,
          updated_by: input.actorId ?? null,
          created_at: now,
          updated_at: now,
        })
        .onConflict((conflict) =>
          conflict.column('key').doUpdateSet({
            value,
            revision,
            updated_by: input.actorId ?? null,
            updated_at: now,
          })
        )
        .execute()

      await writeSettingsMutationAudit(trx, {
        tenantId: null,
        scope: 'platform',
        actorUserId: input.actorId,
        actorKind: 'platform_admin',
        capability: capabilityFor(input.key),
        settingKey: input.key,
        operation: current ? 'update' : 'create',
        beforeValue: current?.value,
        afterValue: value,
        reason: input.reason,
        requestId: input.requestId,
        idempotencyKey: input.idempotencyKey,
        revision,
      })

      return { value, revision, updatedAt: now }
    })
  }

  private assertAllowed(key: string): asserts key is PlatformControlSettingKey {
    if (!ALLOWED_KEYS.has(key as PlatformControlSettingKey)) {
      throw new PlatformControlSettingError(
        `Platform setting is not owned by this service: ${key}`,
        'PLATFORM_SETTING_NOT_ALLOWED'
      )
    }
  }
}

export const platformControlSettingsService = new PlatformControlSettingsService()
