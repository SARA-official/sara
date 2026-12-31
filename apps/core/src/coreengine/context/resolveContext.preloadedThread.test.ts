import { beforeEach, describe, expect, it, vi } from 'vitest'

// Static import is safe here: vitest hoists the vi.mock declarations above all imports, so the
// module under test still sees the mocks. The previous dynamic `await import(...)` was a
// top-level await, which apps/core/tsconfig.tests.json's module setting rejects (TS1378) --
// caught by dev CI after the PR run had resolver-skipped the compiler lanes.
import { resolveCoreContext } from './resolveContext'

const selectFrom = vi.fn()
const getEffectivePolicyForPrincipal = vi.fn()
const getOrCreateUnassignedHatId = vi.fn()

vi.mock('../../config/database', () => ({
  getDatabase: () => ({ selectFrom }),
}))
vi.mock('../registry/teamRegistry', () => ({
  getEffectivePolicyForPrincipal: (...args: unknown[]) => getEffectivePolicyForPrincipal(...args),
  resolveTeamAgentPrincipal: vi.fn(),
}))
vi.mock('../../services/hat-context', () => ({
  getOrCreateUnassignedHatId: (...args: unknown[]) => getOrCreateUnassignedHatId(...args),
  assertHatBelongsToTenant: vi.fn(),
}))

const TENANT = '00000000-0000-4000-8000-000000000001'
const OTHER_TENANT = '00000000-0000-4000-8000-000000000002'
const THREAD = '11111111-1111-4111-8111-111111111111'
const OTHER_THREAD = '22222222-2222-4222-8222-222222222222'
const HAT = '33333333-3333-4333-8333-333333333333'

/** A `chat_threads` lookup that records that it ran and answers with the real row. */
function recordingThreadQuery() {
  const query = {
    select: () => query,
    where: () => query,
    executeTakeFirst: async () => ({ id: THREAD, tenant_id: TENANT, hat_id: HAT }),
  }
  return query
}

const command = () => ({
  source: 'chat' as const,
  lane: 'execution' as const,
  tenant_id: TENANT,
  thread_id: THREAD,
  principal_type: 'human' as const,
  principal_id: 'user-1',
  raw_intent: { intent: 'chat.message.create' },
})

describe('resolveCoreContext preloaded thread', () => {
  beforeEach(() => {
    selectFrom.mockReset()
    selectFrom.mockImplementation(() => recordingThreadQuery())
    getEffectivePolicyForPrincipal.mockReset()
    getEffectivePolicyForPrincipal.mockResolvedValue({ id: 'policy-1' })
    getOrCreateUnassignedHatId.mockReset()
  })

  it('reads no thread row when the caller already loaded that thread', async () => {
    const context = await resolveCoreContext(command() as never, {
      id: THREAD,
      tenant_id: TENANT,
      hat_id: HAT,
    })

    expect(selectFrom).not.toHaveBeenCalled()
    expect(context.thread_id).toBe(THREAD)
    expect(context.hat_id).toBe(HAT)
  })

  it('ignores a row from another tenant and reads the thread itself', async () => {
    // The whole safety argument for accepting a preloaded row: a row that is not the one this
    // command is about must cost a query, never a resolution against the wrong tenant's thread.
    await resolveCoreContext(command() as never, {
      id: THREAD,
      tenant_id: OTHER_TENANT,
      hat_id: 'someone-elses-hat',
    })

    expect(selectFrom).toHaveBeenCalledWith('chat_threads')
  })

  it('ignores a row for another thread and reads the thread itself', async () => {
    await resolveCoreContext(command() as never, {
      id: OTHER_THREAD,
      tenant_id: TENANT,
      hat_id: 'another-threads-hat',
    })

    expect(selectFrom).toHaveBeenCalledWith('chat_threads')
  })

  it('reads the thread when no row was preloaded, exactly as before', async () => {
    const context = await resolveCoreContext(command() as never)

    expect(selectFrom).toHaveBeenCalledWith('chat_threads')
    expect(context.hat_id).toBe(HAT)
  })
})
