import { isDeepStrictEqual } from 'node:util'
import { sql, type Kysely } from 'kysely'
import { getDatabase } from '../config/database'
import { getParetoSettingDefinition } from '../settings/paretoRegistry'
import {
  redactSettingsAuditValue,
  writeSettingsMutationAudit,
} from '../settings/SettingsAuditService'

export class TenantSettingMutationError extends Error {
  constructor(
    message: string,
    public readonly code:
      | 'SETTING_NOT_REGISTERED'
      | 'SETTING_STORE_FORBIDDEN'
      | 'STALE_SETTING_REVISION'
      | 'IDEMPOTENCY_KEY_REUSED'
      | 'IDEMPOTENCY_VALUE_NOT_REPLAYABLE'
  ) {
    super(message)
    this.name = 'TenantSettingMutationError'
  }
}

export interface TenantSettingRecord<T> {
  value: T
  revision: number
  updatedAt: Date | string
}

export class TenantSettingsService {
  constructor(private readonly db: Kysely<any> = getDatabase() as Kysely<any>) {}

  async getSetting<T = Record<string, unknown>>(tenantId: string, key: string): Promise<T | null> {
    return (await this.getSettingRecord<T>(tenantId, key))?.value ?? null
  }

  async getSettingRecord<T = Record<string, unknown>>(
    tenantId: string,
    key: string
  ): Promise<TenantSettingRecord<T> | null> {
    const row = await this.db
      .selectFrom('tenant_settings')
      .select(['value', 'revision', 'updated_at'])
      .where('tenant_id', '=', tenantId)
      .where('key', '=', key)
      .executeTakeFirst()

    return row
      ? {
          value: row.value as T,
          revision: Number(row.revision ?? 1),
          updatedAt: row.updated_at,
        }
      : null
  }

  async upsertSetting(input: {
    tenantId: string
    key: string
    value: Record<string, unknown>
    actorId?: string | null
    actorKind?: 'user' | 'service' | 'platform_admin'
    expectedRevision?: number
    reason?: string
    requestId?: string | null
    correlationId?: string | null
    idempotencyKey?: string | null
  }): Promise<Record<string, unknown>> {
    const definition = getParetoSettingDefinition(input.key)
    if (!definition) {
      throw new TenantSettingMutationError(
        `Setting is not registered: ${input.key}`,
        'SETTING_NOT_REGISTERED'
      )
    }
    if (
      definition.persistence.kind !== 'generic_key' ||
      definition.persistence.table !== 'tenant_settings' ||
      definition.persistence.key !== input.key
    ) {
      throw new TenantSettingMutationError(
        `Setting must be mutated through its domain owner: ${definition.key}`,
        'SETTING_STORE_FORBIDDEN'
      )
    }

    const auditValue = redactSettingsAuditValue(input.value)
    if (input.idempotencyKey && !isDeepStrictEqual(input.value, auditValue)) {
      throw new TenantSettingMutationError(
        'Idempotent settings mutation value cannot be compared without audit redaction',
        'IDEMPOTENCY_VALUE_NOT_REPLAYABLE'
      )
    }

    const mutate = async (trx: Kysely<any>) => {
      if (input.idempotencyKey) {
        await sql`SELECT pg_advisory_xact_lock(
          hashtextextended(${`tenant-setting-idempotency:${input.tenantId}:${input.idempotencyKey}`}, 0)
        )`.execute(trx)
      }
      await sql`SELECT pg_advisory_xact_lock(
        hashtextextended(${`tenant-setting:${input.tenantId}:${input.key}`}, 0)
      )`.execute(trx)

      if (input.idempotencyKey) {
        const replay = await sql<{
          setting_key: string
          value_matches: boolean
        }>`
          SELECT setting_key,
                 after_value = ${JSON.stringify(auditValue)}::jsonb AS value_matches
            FROM public.settings_mutation_event
           WHERE tenant_id = ${input.tenantId}::uuid
             AND idempotency_key = ${input.idempotencyKey}
           LIMIT 1
        `.execute(trx)
        const existing = replay.rows[0]
        if (existing) {
          if (existing.setting_key !== input.key || !existing.value_matches) {
            throw new TenantSettingMutationError(
              'Idempotency key was already used for another settings mutation',
              'IDEMPOTENCY_KEY_REUSED'
            )
          }
          return input.value
        }
      }

      const current = await trx
        .selectFrom('tenant_settings')
        .select(['id', 'value', 'revision'])
        .where('tenant_id', '=', input.tenantId)
        .where('key', '=', input.key)
        .forUpdate()
        .executeTakeFirst()

      const currentRevision = current ? Number(current.revision ?? 1) : 0
      if (input.expectedRevision !== undefined && input.expectedRevision !== currentRevision) {
        throw new TenantSettingMutationError(
          `Setting revision changed (expected ${input.expectedRevision}, current ${currentRevision})`,
          'STALE_SETTING_REVISION'
        )
      }

      const nextRevision = currentRevision + 1
      const now = new Date()
      const row = current
        ? await trx
            .updateTable('tenant_settings')
            .set({
              value: input.value,
              revision: nextRevision,
              updated_by: input.actorId ?? null,
              updated_at: now,
            })
            .where('id', '=', current.id)
            .where('revision', '=', currentRevision)
            .returning(['value'])
            .executeTakeFirst()
        : await trx
            .insertInto('tenant_settings')
            .values({
              tenant_id: input.tenantId,
              key: input.key,
              value: input.value,
              revision: nextRevision,
              created_by: input.actorId ?? null,
              updated_by: input.actorId ?? null,
              created_at: now,
              updated_at: now,
            })
            .returning(['value'])
            .executeTakeFirst()

      if (!row) {
        throw new TenantSettingMutationError(
          'Setting was concurrently modified',
          'STALE_SETTING_REVISION'
        )
      }

      await writeSettingsMutationAudit(trx, {
        tenantId: input.tenantId,
        actorUserId: input.actorId,
        actorKind: input.actorKind,
        capability: definition.mutationCapability,
        settingKey: definition.key,
        operation: current ? 'update' : 'create',
        beforeValue: current?.value,
        afterValue: input.value,
        reason: input.reason ?? 'settings_update',
        requestId: input.requestId,
        correlationId: input.correlationId,
        idempotencyKey: input.idempotencyKey,
        revision: nextRevision,
      })

      return row.value as Record<string, unknown>
    }
    // Domain owners may include this audited mutation in their existing transaction.
    return this.db.isTransaction ? mutate(this.db) : this.db.transaction().execute(mutate)
  }
}

export const tenantSettingsService = new TenantSettingsService()
