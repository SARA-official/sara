import { sql, type Kysely } from 'kysely'

import type { Database } from '../config/database'
import { OperationError } from '../utils/errors'

export class EmailGateSettingsRevisionConflictError extends OperationError {
  constructor(readonly currentRevision: string) {
    super(
      'Inbound email expert settings changed since they were loaded.',
      'INBOUND_EMAIL_EXPERT_SETTINGS_STALE',
      409
    )
    this.name = 'EmailGateSettingsRevisionConflictError'
  }
}

export function emailGateSettingsLockIdentity(input: {
  tenantId: string
  userId: string
  settingsKey: string
}): string {
  return `sara:email-gate-settings:${input.tenantId}:${input.userId}:${input.settingsKey}`
}

interface EmailGateSettingsMutationInput<T extends object> {
  db: Kysely<Database>
  tenantId: string
  userId: string
  settingsKey: string
  settings: Partial<T>
  expectedRevision?: string
  normalizeSettings: (value: unknown) => T
  getEffectiveSettings: (settings: T) => T
  getConfigHash: (settings: T) => string
  validateSettings?: (settings: T) => void
}

/**
 * The single write primitive for all email-gate lane settings.
 *
 * The advisory lock is deliberately acquired before the row read. A row lock cannot serialize the
 * first insert, and reading before locking would still permit two writers to merge against the same
 * stale JSON document. Every caller therefore locks, reads, checks an optional optimistic revision,
 * merges, validates and writes in one transaction.
 */
export async function mutateEmailGateSettings<T extends object>(
  input: EmailGateSettingsMutationInput<T>
): Promise<T> {
  return input.db.transaction().execute(async (transaction) => {
    const lockIdentity = emailGateSettingsLockIdentity(input)
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${lockIdentity}, 0))`.execute(
      transaction
    )

    const existing = await transaction
      .selectFrom('user_settings')
      .select(['id', 'value'])
      .where('tenant_id', '=', input.tenantId)
      .where('user_id', '=', input.userId)
      .where('key', '=', input.settingsKey)
      .forUpdate()
      .executeTakeFirst()

    const current = input.normalizeSettings(existing?.value)
    const currentRevision = input.getConfigHash(input.getEffectiveSettings(current))
    if (input.expectedRevision !== undefined && input.expectedRevision !== currentRevision) {
      throw new EmailGateSettingsRevisionConflictError(currentRevision)
    }

    const next = input.normalizeSettings({ ...current, ...input.settings })
    input.validateSettings?.(next)

    if (existing) {
      await transaction
        .updateTable('user_settings')
        .set({ value: next as any, updated_at: new Date() })
        .where('id', '=', existing.id)
        .execute()
    } else {
      await transaction
        .insertInto('user_settings')
        .values({
          tenant_id: input.tenantId,
          user_id: input.userId,
          key: input.settingsKey,
          value: next as any,
        })
        .execute()
    }

    return next
  })
}
