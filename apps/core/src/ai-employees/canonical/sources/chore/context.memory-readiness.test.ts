import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { getDatabase } from '../../../../config/database'
import { getMemoryFirewallReadiness } from '../../../../toolbroker/runtime'
import { resolveCanonicalAgentToolSurface } from '../../tools/surfaces/resolver'

vi.mock('../../../../toolbroker/runtime', () => ({ getMemoryFirewallReadiness: vi.fn() }))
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
const now = new Date('2026-09-09T12:00:00Z')
const row = {
  id: '20000000-0000-4000-8000-000000000001',
  tenant_id: tenantId,
  agent_id: '30000000-0000-4000-8000-000000000001',
  parent_task_id: null,
  title: 'Check memory evidence',
  description: 'Verify the evidence',
  status: 'pending',
  agent_loop_version: 'canonical',
  created_at: now,
  updated_at: now,
}
// The real context loaders run over a read-only query fixture; readiness is the only variable.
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

const cases = [
  { name: 'ready', ready: true, probe_status: 'determined', decision: 'available' },
  { name: 'known unavailable', ready: false, probe_status: 'determined', decision: 'withheld' },
  {
    name: 'undetermined',
    ready: false,
    probe_status: 'undetermined',
    decision: 'withheld_unverified',
  },
  { name: 'failed', ready: false, probe_status: 'undetermined', decision: 'withheld_unverified' },
] as const
beforeEach(() => {
  vi.clearAllMocks()
})

import { loadCanonicalAgentChoreContext } from './context'
import { renderCanonicalAgentChorePrompt } from './prompt'

describe('chore Memory readiness from context to model prompt', () => {
  it.each(cases)('preserves $name truth and unchanged tool exposure', async (scenario) => {
    const readiness = vi.mocked(getMemoryFirewallReadiness)
    if (scenario.name === 'failed')
      readiness.mockRejectedValueOnce(new Error('private credential diagnostic'))
    else
      readiness.mockResolvedValueOnce({
        ready: scenario.ready,
        probe_status: scenario.probe_status,
      } as Awaited<ReturnType<typeof getMemoryFirewallReadiness>>)
    const context = await loadCanonicalAgentChoreContext({ tenantId, choreId: row.id }, database())
    const report = context.tool_capabilities?.memoryFirewallReadiness
    expect(report).toEqual({
      capability: 'memory_firewall',
      probe_status: scenario.probe_status,
      probe_error: null,
      decision: scenario.decision,
    })
    expect(context.tool_capabilities?.memoryFirewallReady).toBe(scenario.ready)
    const surface = resolveCanonicalAgentToolSurface({
      sourceType: 'chore',
      tenantId,
      capabilities: context.tool_capabilities,
    })
    const baseline = resolveCanonicalAgentToolSurface({
      sourceType: 'chore',
      tenantId,
      capabilities: { ...context.tool_capabilities, memoryFirewallReadiness: undefined },
    })
    expect(surface).toEqual(baseline)
    expect(surface.tools.some((tool) => tool.name === 'knowledge_entry_propose')).toBe(
      scenario.ready
    )
    const prompt = renderCanonicalAgentChorePrompt({ context, toolDefinitions: surface.tools })
    expect(prompt).toContain('<capability_probe capability="memory_firewall">')
    expect(prompt).toContain(`<probe_status>${scenario.probe_status}</probe_status>`)
    expect(prompt).toContain(`<decision>${scenario.decision}</decision>`)
    expect(prompt).not.toContain('private credential diagnostic')
    expect(prompt).toContain('Do not write chat messages.')
    expect(prompt).toContain('Do not communicate with the human directly.')
  })
})
