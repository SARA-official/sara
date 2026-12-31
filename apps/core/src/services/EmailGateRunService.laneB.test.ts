/**
 * Lane B `only_stale` re-walk staleness.
 *
 * The defect: `runLaneB` skipped a message whenever its persisted semantic row carried the
 * current Lane B config hash — without consulting `semantic_status`. Lane B's error path stamps
 * `unavailable` rows with that same current hash, so every semantic result produced during a
 * semantic-service outage was treated as "current" forever and the outage backlog (7,300 emails
 * on dev-preview) could never drain.
 *
 * These tests drive the real `EmailGateRunService` through `startRun` and fake only the edges:
 * the database (DummyDriver — run-state snapshots need no rows) and the service singletons'
 * methods via `vi.spyOn` on the real modules (no hand-built module fakes).
 */
import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type Dialect,
} from 'kysely'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Database } from '../config/database'

vi.mock('../config/database', () => ({
  getDatabase: () => ({}) as unknown,
}))
vi.mock('../heartbeat/executors/emailSpamExecutor', () => ({
  executeEmailSpamScan: vi.fn(async () => ({ success: true })),
}))

import { EmailGateRunService } from './EmailGateRunService'
import { emailGateScopeService } from './EmailGateScopeService'
import { emailGateLaneAService } from './EmailGateLaneAService'
import { emailGateLaneBService } from './EmailGateLaneBService'

const LANE_A_HASH = 'lane-a-hash-current'
const LANE_B_HASH = 'lane-b-hash-current'

function createDb(): Kysely<Database> {
  const dialect: Dialect = {
    createAdapter: () => new PostgresAdapter(),
    createDriver: () => new DummyDriver(),
    createIntrospector: (db) => new PostgresIntrospector(db),
    createQueryCompiler: () => new PostgresQueryCompiler(),
  }
  return new Kysely<Database>({ dialect })
}

/**
 * Wire every collaborator runLaneB touches so the ONLY variable across tests is the persisted
 * semantic row. Lane A is current and KEEPs the message, spam is done — so the run reaches the
 * Lane B staleness check for the single scoped message.
 */
function arrange(semanticRow: Record<string, unknown> | null) {
  vi.spyOn(emailGateScopeService, 'getScope').mockResolvedValue({ only_stale: true } as never)
  vi.spyOn(emailGateScopeService, 'getScopedMessages').mockResolvedValue([
    { id: 'message-1', spam_state: 'done' },
  ] as never)

  vi.spyOn(emailGateLaneAService, 'getSettings').mockResolvedValue({} as never)
  vi.spyOn(emailGateLaneAService, 'getEffectiveSettings').mockReturnValue({} as never)
  vi.spyOn(emailGateLaneAService, 'getConfigHash').mockReturnValue(LANE_A_HASH)
  vi.spyOn(emailGateLaneAService, 'getItemDetail').mockResolvedValue({
    qualification: { config_hash: LANE_A_HASH, gate_decision: 'keep_normal' },
  } as never)

  vi.spyOn(emailGateLaneBService, 'getSettings').mockResolvedValue({} as never)
  vi.spyOn(emailGateLaneBService, 'getEffectiveSettings').mockReturnValue({} as never)
  vi.spyOn(emailGateLaneBService, 'getConfigHash').mockReturnValue(LANE_B_HASH)
  vi.spyOn(emailGateLaneBService, 'getItemDetail').mockResolvedValue({
    semantic: semanticRow,
  } as never)
  const persistSemantic = vi
    .spyOn(emailGateLaneBService, 'persistSemantic')
    .mockResolvedValue({} as never)

  return { persistSemantic }
}

async function runLaneBToCompletion(service: EmailGateRunService) {
  await service.startRun({ tenantId: 'tenant-1', userId: 'user-1', mode: 'lane_b' })
  await vi.waitFor(async () => {
    const state = await service.getState({ tenantId: 'tenant-1', userId: 'user-1' })
    expect(state.status).toBe('done')
    return state
  })
  return service.getState({ tenantId: 'tenant-1', userId: 'user-1' })
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('runLaneB only_stale semantic staleness', () => {
  it('re-runs Lane B for an `unavailable` row even though it carries the current config hash', async () => {
    const { persistSemantic } = arrange({
      config_hash: LANE_B_HASH,
      semantic_status: 'unavailable',
    })

    const state = await runLaneBToCompletion(new EmailGateRunService(createDb()))

    expect(persistSemantic).toHaveBeenCalledTimes(1)
    expect(state.lane_b.totals.replayed).toBe(1)
    expect(state.lane_b.totals.skipped).toBeUndefined()
    expect(state.lane_b.totals.failed).toBeUndefined()
  })

  it('still skips a `complete` row with the current config hash', async () => {
    const { persistSemantic } = arrange({
      config_hash: LANE_B_HASH,
      semantic_status: 'complete',
    })

    const state = await runLaneBToCompletion(new EmailGateRunService(createDb()))

    expect(persistSemantic).not.toHaveBeenCalled()
    expect(state.lane_b.totals.skipped).toBe(1)
    expect(state.lane_b.totals.failed).toBeUndefined()
  })

  it('still re-runs a stale-hash row regardless of status', async () => {
    const { persistSemantic } = arrange({
      config_hash: 'lane-b-hash-previous',
      semantic_status: 'complete',
    })

    const state = await runLaneBToCompletion(new EmailGateRunService(createDb()))

    expect(persistSemantic).toHaveBeenCalledTimes(1)
    expect(state.lane_b.totals.replayed).toBe(1)
  })
})
