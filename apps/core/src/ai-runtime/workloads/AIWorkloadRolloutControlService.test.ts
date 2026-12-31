import { beforeEach, describe, expect, it, vi } from 'vitest'

const audit = vi.hoisted(() => ({ write: vi.fn() }))
vi.mock('../../config/database', () => ({ getDatabase: vi.fn() }))
vi.mock('../../settings/SettingsAuditService', () => ({
  writeSettingsMutationAudit: audit.write,
}))

import { PlatformControlSettingsService } from '../../settings/PlatformControlSettingsService'
import {
  AIWorkloadRolloutControlService,
  type AIWorkloadRolloutReadiness,
} from './AIWorkloadRolloutControlService'
import { AI_WORKLOAD_CATALOG_VERSION } from './catalog'

const notReady: AIWorkloadRolloutReadiness = {
  ready: false,
  window_hours: 24,
  expected_workloads: 1,
  observed_workloads: 0,
  exact_events: 0,
  accepted_runtime_key_events: 0,
  mismatch_events: 0,
  missing_workloads: ['chat.primary'],
}
const input = {
  mode: 'canonical' as const,
  expectedRevision: 4,
  reason: 'Align reviewed deployed workload catalog',
  actorId: 'platform-admin',
  requestId: 'catalog-update-request',
}

function fixture(mode: string | null = 'canonical', revision = 4) {
  let row: { value: Record<string, unknown>; revision: number; updated_at: Date } | undefined =
    mode === null
      ? undefined
      : { value: { mode, catalog_version: '2026-10-08.v3' }, revision, updated_at: new Date() }
  const query = {
    select: vi.fn().mockReturnThis(),
    where: vi.fn().mockReturnThis(),
    forUpdate: vi.fn().mockReturnThis(),
    executeTakeFirst: vi.fn(async () => row),
  }
  let pending: typeof row
  const writeQuery = {
    values: vi.fn((value) => {
      pending = value
      return writeQuery
    }),
    onConflict: vi.fn().mockReturnThis(),
    execute: vi.fn(async () => {
      row = pending
    }),
  }
  const trx = {
    selectFrom: vi.fn(() => query),
    insertInto: vi.fn(() => writeQuery),
  }
  const db = {
    selectFrom: trx.selectFrom,
    transaction: vi.fn(() => ({ execute: (fn: (value: unknown) => unknown) => fn(trx) })),
  }
  const acquireLock = vi.fn().mockResolvedValue(undefined)
  const settings = new PlatformControlSettingsService(db as never, acquireLock)
  const service = new AIWorkloadRolloutControlService({} as never, settings)
  const readiness = vi.spyOn(service, 'getReadiness').mockResolvedValue(notReady)
  return { service, readiness, writeQuery, trx, acquireLock }
}

describe('AIWorkloadRolloutControlService', () => {
  beforeEach(() => vi.clearAllMocks())

  it('reports the stored catalog separately from the deployed catalog', async () => {
    const { service } = fixture()
    expect(await service.getState()).toMatchObject({
      mode: 'canonical',
      catalog_version: '2026-10-08.v3',
      current_catalog_version: AI_WORKLOAD_CATALOG_VERSION,
      revision: 4,
    })
    expect(await fixture(null).service.getState()).toMatchObject({
      catalog_version: null,
      current_catalog_version: AI_WORKLOAD_CATALOG_VERSION,
      revision: 0,
    })
  })

  it('aligns an already canonical catalog under the existing lock, CAS, and audit without shadow parity', async () => {
    const { service, readiness, writeQuery, trx, acquireLock } = fixture()
    expect(await service.update(input)).toMatchObject({
      mode: 'canonical',
      catalog_version: AI_WORKLOAD_CATALOG_VERSION,
      current_catalog_version: AI_WORKLOAD_CATALOG_VERSION,
      revision: 5,
      readiness: notReady,
    })
    expect(acquireLock).toHaveBeenCalledWith(trx, 'ai.workload_rollout')
    expect(readiness).toHaveBeenCalledTimes(1) // Returned state only; no activation gate.
    expect(writeQuery.values).toHaveBeenCalledWith(
      expect.objectContaining({
        key: 'ai.workload_rollout',
        value: { mode: 'canonical', catalog_version: AI_WORKLOAD_CATALOG_VERSION },
        revision: 5,
      })
    )
    expect(audit.write).toHaveBeenCalledWith(
      trx,
      expect.objectContaining({
        capability: 'platform.ai_rollout.manage',
        beforeValue: { mode: 'canonical', catalog_version: '2026-10-08.v3' },
        afterValue: { mode: 'canonical', catalog_version: AI_WORKLOAD_CATALOG_VERSION },
        reason: input.reason,
        actorUserId: input.actorId,
        requestId: input.requestId,
        revision: 5,
      })
    )
  })

  it.each(['legacy', 'shadow', null])(
    'still refuses entering canonical mode from %s without parity',
    async (mode) => {
      const { service, trx } = fixture(mode)
      await expect(
        service.update({ ...input, expectedRevision: mode === null ? 0 : 4 })
      ).rejects.toMatchObject({ code: 'AI_WORKLOAD_SHADOW_PARITY_REQUIRED', readiness: notReady })
      expect(trx.insertInto).not.toHaveBeenCalled()
      expect(audit.write).not.toHaveBeenCalled()
    }
  )

  it('still permits an actual canonical transition with complete shadow parity', async () => {
    const { service, readiness, writeQuery } = fixture('shadow')
    readiness.mockResolvedValue({ ...notReady, ready: true, missing_workloads: [] })
    expect(await service.update(input)).toMatchObject({ mode: 'canonical', revision: 5 })
    expect(readiness).toHaveBeenCalledTimes(2) // Activation gate and returned state.
    expect(writeQuery.execute).toHaveBeenCalledOnce()
  })

  it.each(['canonical', 'shadow'])(
    'refuses a stale revision against the locked %s row before parity or writes',
    async (mode) => {
      const { service, readiness, trx } = fixture(mode, 5)
      await expect(service.update(input)).rejects.toMatchObject({ code: 'STALE_SETTING_REVISION' })
      expect(readiness).not.toHaveBeenCalled()
      expect(trx.insertInto).not.toHaveBeenCalled()
      expect(audit.write).not.toHaveBeenCalled()
    }
  )
})
