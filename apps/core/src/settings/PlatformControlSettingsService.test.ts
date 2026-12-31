import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type Dialect,
  type LogEvent,
} from 'kysely'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Database } from '../config/database'

const auditMocks = vi.hoisted(() => ({ writeSettingsMutationAudit: vi.fn() }))

vi.mock('./SettingsAuditService', () => ({
  writeSettingsMutationAudit: auditMocks.writeSettingsMutationAudit,
}))

import {
  PlatformControlSettingError,
  PlatformControlSettingsService,
} from './PlatformControlSettingsService'

describe('PlatformControlSettingsService', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('rejects a stale revision before writing', async () => {
    const expectedError: Partial<PlatformControlSettingError> = {
      code: 'STALE_SETTING_REVISION',
    }
    const currentQuery = {
      select: vi.fn().mockReturnThis(),
      where: vi.fn().mockReturnThis(),
      forUpdate: vi.fn().mockReturnThis(),
      executeTakeFirst: vi.fn().mockResolvedValue({ value: {}, revision: 3 }),
    }
    const trx = { selectFrom: vi.fn(() => currentQuery) }
    const db = {
      transaction: vi.fn(() => ({ execute: (fn: (value: unknown) => unknown) => fn(trx) })),
    }
    const acquireLock = vi.fn().mockResolvedValue(undefined)
    const service = new PlatformControlSettingsService(db as never, acquireLock)

    await expect(
      service.update({
        key: 'ai.workload_rollout',
        value: { mode: 'shadow' },
        expectedRevision: 2,
        reason: 'test stale revision',
      })
    ).rejects.toMatchObject(expectedError)
    expect(acquireLock).toHaveBeenCalledWith(trx, 'ai.workload_rollout')
  })

  it('writes worker runtime changes and their platform audit in one transaction', async () => {
    const currentQuery = {
      select: vi.fn().mockReturnThis(),
      where: vi.fn().mockReturnThis(),
      forUpdate: vi.fn().mockReturnThis(),
      executeTakeFirst: vi.fn().mockResolvedValue({
        value: { HEARTBEAT_ENABLED: true },
        revision: 3,
      }),
    }
    const writeQuery = {
      values: vi.fn().mockReturnThis(),
      onConflict: vi.fn().mockReturnThis(),
      execute: vi.fn().mockResolvedValue(undefined),
    }
    const trx = {
      selectFrom: vi.fn(() => currentQuery),
      insertInto: vi.fn(() => writeQuery),
    }
    const db = {
      transaction: vi.fn(() => ({ execute: (fn: (value: unknown) => unknown) => fn(trx) })),
    }
    const acquireLock = vi.fn().mockResolvedValue(undefined)
    const service = new PlatformControlSettingsService(db as never, acquireLock)

    const result = await service.update({
      key: 'worker_runtime',
      value: { HEARTBEAT_ENABLED: false },
      expectedRevision: 3,
      reason: 'Pause heartbeat during queue incident',
      actorId: '22222222-2222-4222-8222-222222222222',
      requestId: 'request-1',
    })

    expect(result).toMatchObject({
      value: { HEARTBEAT_ENABLED: false },
      revision: 4,
    })
    expect(writeQuery.values).toHaveBeenCalledWith(
      expect.objectContaining({
        key: 'worker_runtime',
        value: { HEARTBEAT_ENABLED: false },
        revision: 4,
      })
    )
    expect(auditMocks.writeSettingsMutationAudit).toHaveBeenCalledWith(
      trx,
      expect.objectContaining({
        tenantId: null,
        scope: 'platform',
        actorKind: 'platform_admin',
        capability: 'platform.runtime.manage',
        settingKey: 'worker_runtime',
        operation: 'update',
        beforeValue: { HEARTBEAT_ENABLED: true },
        afterValue: { HEARTBEAT_ENABLED: false },
        reason: 'Pause heartbeat during queue incident',
        requestId: 'request-1',
        idempotencyKey: undefined,
        revision: 4,
      })
    )
    expect(acquireLock).toHaveBeenCalledWith(trx, 'worker_runtime')
  })

  it('returns an idempotent replay under the same-key lock before stale-revision rejection', async () => {
    const current = {
      value: { operation_history: [{ operation_id: 'operation-1' }] },
      revision: 4,
      updated_at: new Date('2026-08-23T20:00:00.000Z'),
    }
    const currentQuery = {
      select: vi.fn().mockReturnThis(),
      where: vi.fn().mockReturnThis(),
      forUpdate: vi.fn().mockReturnThis(),
      executeTakeFirst: vi.fn().mockResolvedValue(current),
    }
    const trx = {
      selectFrom: vi.fn(() => currentQuery),
      insertInto: vi.fn(),
    }
    const db = {
      transaction: vi.fn(() => ({ execute: (fn: (value: unknown) => unknown) => fn(trx) })),
    }
    const acquireLock = vi.fn().mockResolvedValue(undefined)
    const service = new PlatformControlSettingsService(db as never, acquireLock)
    const buildValue = vi.fn()

    const result = await service.mutate({
      key: 'heartbeat.email_canary',
      expectedRevision: 3,
      reason: 'Retry the same canary operation',
      isReplay: (record) =>
        record?.value.operation_history?.some(
          (entry: { operation_id?: string }) => entry.operation_id === 'operation-1'
        ) ?? false,
      buildValue,
    })

    expect(result).toEqual({
      value: current.value,
      revision: 4,
      updatedAt: current.updated_at,
    })
    expect(acquireLock).toHaveBeenCalledWith(trx, 'heartbeat.email_canary')
    expect(buildValue).not.toHaveBeenCalled()
    expect(trx.insertInto).not.toHaveBeenCalled()
    expect(auditMocks.writeSettingsMutationAudit).not.toHaveBeenCalled()
  })

  it('locks, writes, and audits the heartbeat canary record in one transaction', async () => {
    const order: string[] = []
    const currentQuery = {
      select: vi.fn().mockReturnThis(),
      where: vi.fn().mockReturnThis(),
      forUpdate: vi.fn().mockReturnThis(),
      executeTakeFirst: vi.fn(async () => {
        order.push('read')
        return undefined
      }),
    }
    const writeQuery = {
      values: vi.fn().mockReturnThis(),
      onConflict: vi.fn().mockReturnThis(),
      execute: vi.fn(async () => {
        order.push('write')
      }),
    }
    const trx = {
      selectFrom: vi.fn(() => currentQuery),
      insertInto: vi.fn(() => writeQuery),
    }
    const db = {
      transaction: vi.fn(() => ({ execute: (fn: (value: unknown) => unknown) => fn(trx) })),
    }
    const acquireLock = vi.fn(async () => {
      order.push('lock')
    })
    auditMocks.writeSettingsMutationAudit.mockImplementationOnce(async () => {
      order.push('audit')
    })
    const service = new PlatformControlSettingsService(db as never, acquireLock)
    const value = {
      version: 1,
      target_tenant_id: '11111111-1111-4111-8111-111111111111',
    }

    await service.mutate({
      key: 'heartbeat.email_canary',
      expectedRevision: 0,
      reason: 'Prepare the bounded cohort',
      requestId: 'request-canary-1',
      idempotencyKey: '33333333-3333-4333-8333-333333333333',
      buildValue: () => value,
    })

    expect(order).toEqual(['lock', 'read', 'write', 'audit'])
    expect(writeQuery.values).toHaveBeenCalledWith(
      expect.objectContaining({ key: 'heartbeat.email_canary', value, revision: 1 })
    )
    expect(auditMocks.writeSettingsMutationAudit).toHaveBeenCalledWith(
      trx,
      expect.objectContaining({
        capability: 'platform.runtime.manage',
        settingKey: 'heartbeat.email_canary',
        operation: 'create',
        afterValue: value,
        requestId: 'request-canary-1',
        idempotencyKey: '33333333-3333-4333-8333-333333333333',
        revision: 1,
      })
    )
  })

  it('executes the canonical default same-key advisory SQL before row access and mutation', async () => {
    const queries: Array<Extract<LogEvent, { level: 'query' }>> = []
    const dialect: Dialect = {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => new DummyDriver(),
      createIntrospector: (db) => new PostgresIntrospector(db),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    }
    const db = new Kysely<Database>({
      dialect,
      log(event) {
        if (event.level === 'query') queries.push(event)
      },
    })
    const service = new PlatformControlSettingsService(db)

    await service.update({
      key: 'heartbeat.email_canary',
      value: { version: 1 },
      expectedRevision: 0,
      reason: 'Exercise the canonical same-key lock',
    })

    const statements = queries.map((event) => event.query.sql.toLowerCase())
    const lockIndex = statements.findIndex((statement) =>
      statement.includes('pg_advisory_xact_lock(hashtextextended')
    )
    const readIndex = statements.findIndex(
      (statement) =>
        statement.startsWith('select') && statement.includes('from "platform_runtime_settings"')
    )
    const writeIndex = statements.findIndex((statement) =>
      statement.startsWith('insert into "platform_runtime_settings"')
    )

    expect(lockIndex).toBeGreaterThanOrEqual(0)
    expect(lockIndex).toBeLessThan(readIndex)
    expect(readIndex).toBeLessThan(writeIndex)
    expect(queries[lockIndex].query.parameters).toEqual([
      'sara:platform_runtime_settings:heartbeat.email_canary',
    ])
    await db.destroy()
  })
})
