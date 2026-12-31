import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { getDatabase } from '../../../../config/database'
import { resolveAgentRuntimeSchemaReadiness } from '../../runtime/schemaReadiness'
import { resolveCanonicalAgentToolSurface } from '../../tools/surfaces/resolver'

vi.mock('../../runtime/schemaReadiness', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../runtime/schemaReadiness')>()),
  resolveAgentRuntimeSchemaReadiness: vi.fn(),
}))
vi.mock('../../../../toolbroker/runtime', () => ({
  getMemoryFirewallReadiness: vi
    .fn()
    .mockResolvedValue({ ready: true, probe_status: 'determined' }),
}))
vi.mock('../../../../services/SearchService', () => ({
  searchService: {
    getProviderReadiness: vi.fn().mockResolvedValue({
      probe_id: 'public_web_search_provider_readiness',
      label: 'Public Web Search',
      probe_status: 'determined',
      providers: [],
    }),
  },
}))
vi.mock('../../../../services/atomic-units/AtomicUnitProductionRollout', () => ({
  createAtomicUnitProductionRollout: () => ({}),
}))
vi.mock('../../tools', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../tools')>()),
  loadCanonicalAgentAtomicContextReadGates: vi.fn().mockResolvedValue([]),
}))

const tenantId = '10000000-0000-4000-8000-000000000001'
const now = new Date('2026-09-19T12:00:00Z')
const row = {
  id: '20000000-0000-4000-8000-000000000001',
  tenant_id: tenantId,
  agent_id: '30000000-0000-4000-8000-000000000001',
  parent_task_id: null,
  title: 'Check subprocess creation readiness',
  description: 'Verify the gate',
  status: 'pending',
  agent_loop_version: 'canonical',
  created_at: now,
  updated_at: now,
}

// The real context loader runs over a read-only query fixture; readiness is the only variable.
function database() {
  return {
    selectFrom(table: string) {
      const query: any = new Proxy(
        {},
        {
          get: (_target, key) => {
            if (key === 'executeTakeFirst')
              return async () => (['task as task', 'ai_chore'].includes(table) ? row : undefined)
            if (key === 'execute') return async () => []
            if (key === 'then') return undefined
            return () => query
          },
        }
      )
      return query
    },
  } as unknown as ReturnType<typeof getDatabase>
}

beforeEach(() => {
  vi.clearAllMocks()
})

import { loadCanonicalAgentContext } from './context'

describe('task subprocessCreationReady derivation (E09 gate 3)', () => {
  it.each([
    { name: 'durable schema ready and activated', ready: true },
    { name: 'activation disabled', ready: false },
    { name: 'schema incomplete', ready: false },
  ])('mirrors the runtime durability census verdict: $name', async ({ ready }) => {
    vi.mocked(resolveAgentRuntimeSchemaReadiness).mockResolvedValueOnce({
      activationEnabled: ready,
      schemaReady: ready,
      ready,
      reason: ready ? 'ready' : 'activation_disabled',
      missingRequirements: [],
    })

    const context = await loadCanonicalAgentContext({ tenantId, taskId: row.id }, database())

    expect(context.tool_capabilities?.subprocessCreationReady).toBe(ready)

    const surface = resolveCanonicalAgentToolSurface({
      sourceType: 'task',
      tenantId,
      capabilities: context.tool_capabilities,
    })
    expect(surface.tools.some((tool) => tool.name === 'helper_run_start')).toBe(ready)
    expect(
      surface.gatedTools.some(
        (gated) =>
          gated.tool === 'helper_run_start' && gated.reason === 'subprocess_creation_unavailable'
      )
    ).toBe(!ready)
  })

  it('fails closed when the census inspection itself fails', async () => {
    vi.mocked(resolveAgentRuntimeSchemaReadiness).mockResolvedValueOnce({
      activationEnabled: true,
      schemaReady: false,
      ready: false,
      reason: 'schema_inspection_failed',
      missingRequirements: [],
    })

    const context = await loadCanonicalAgentContext({ tenantId, taskId: row.id }, database())

    expect(context.tool_capabilities?.subprocessCreationReady).toBe(false)
  })

  it('asks the census with the same db handle the rest of the task context uses', async () => {
    vi.mocked(resolveAgentRuntimeSchemaReadiness).mockResolvedValueOnce({
      activationEnabled: false,
      schemaReady: false,
      ready: false,
      reason: 'activation_disabled',
      missingRequirements: [],
    })

    const db = database()
    await loadCanonicalAgentContext({ tenantId, taskId: row.id }, db)

    expect(resolveAgentRuntimeSchemaReadiness).toHaveBeenCalledWith({ db })
  })
})
