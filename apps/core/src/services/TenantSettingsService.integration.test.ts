import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { sql, type Kysely } from 'kysely'

import type { Database } from '../config/database'
import {
  DEFAULT_SEMANTIC_MEMORY_SOURCE_SETTINGS,
  SEMANTIC_MEMORY_SOURCES_SETTING_KEY,
} from '../settings/semantic-memory/contracts'
import { cleanupTenant, createTestDb, ensureTenant, id } from '../tests/heartbeat/test-fixtures'
import { TenantSettingsService } from './TenantSettingsService'

describe('TenantSettingsService idempotent mutation integration', () => {
  let db: Kysely<Database>
  let tenantId: string
  let service: TenantSettingsService

  beforeEach(async () => {
    db = createTestDb()
    tenantId = id()
    service = new TenantSettingsService(db)
    await ensureTenant(db, tenantId)
  })

  afterEach(async () => {
    await cleanupTenant(db, tenantId)
    await db.destroy()
  })

  function mutation(idempotencyKey: string) {
    return {
      tenantId,
      key: SEMANTIC_MEMORY_SOURCES_SETTING_KEY,
      value: DEFAULT_SEMANTIC_MEMORY_SOURCE_SETTINGS,
      expectedRevision: 0,
      reason: 'semantic_memory_source_settings_update',
      requestId: id(),
      idempotencyKey,
    }
  }

  it('serializes concurrent retries and persists one revision with one audit event', async () => {
    const idempotencyKey = id()

    const [first, replay] = await Promise.all([
      service.upsertSetting(mutation(idempotencyKey)),
      service.upsertSetting(mutation(idempotencyKey)),
    ])

    expect(first).toEqual(DEFAULT_SEMANTIC_MEMORY_SOURCE_SETTINGS)
    expect(replay).toEqual(DEFAULT_SEMANTIC_MEMORY_SOURCE_SETTINGS)
    expect(
      await service.getSettingRecord(tenantId, SEMANTIC_MEMORY_SOURCES_SETTING_KEY)
    ).toMatchObject({
      revision: 1,
      value: DEFAULT_SEMANTIC_MEMORY_SOURCE_SETTINGS,
    })

    const events = await sql<{ setting_key: string; revision: string | number }>`
      SELECT setting_key, revision
        FROM public.settings_mutation_event
       WHERE tenant_id = ${tenantId}::uuid
         AND idempotency_key = ${idempotencyKey}
    `.execute(db)
    expect(events.rows).toHaveLength(1)
    expect(events.rows[0]?.setting_key).toBe(SEMANTIC_MEMORY_SOURCES_SETTING_KEY)
    expect(Number(events.rows[0]?.revision)).toBe(1)
  })

  it('rejects reuse of an idempotency key for different semantic settings', async () => {
    const idempotencyKey = id()
    await service.upsertSetting(mutation(idempotencyKey))

    await expect(
      service.upsertSetting({
        ...mutation(idempotencyKey),
        value: {
          ...DEFAULT_SEMANTIC_MEMORY_SOURCE_SETTINGS,
          enabled: !DEFAULT_SEMANTIC_MEMORY_SOURCE_SETTINGS.enabled,
        },
      })
    ).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' })
  })

  it('rejects idempotent values whose audit representation is lossy', async () => {
    await expect(
      service.upsertSetting({
        tenantId,
        key: 'ai_runtime',
        value: { api_key: 'must-not-be-used-as-an-idempotency-comparison' },
        expectedRevision: 0,
        idempotencyKey: id(),
      })
    ).rejects.toMatchObject({
      code: 'IDEMPOTENCY_VALUE_NOT_REPLAYABLE',
    })

    expect(await service.getSettingRecord(tenantId, 'ai_runtime')).toBeNull()
  })
})
