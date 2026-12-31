import { describe, expect, it, vi } from 'vitest'
const report = vi.hoisted(() => vi.fn(async () => ({ status: 'received', note_name: 'actual-note.md',
  received_at_utc: '2026-10-29T18:00:00Z', redacted: false, occurrence_added: true, canonical_receipt: true })))
const surface = vi.hoisted(() => vi.fn(async () => null))
vi.mock('../../services/PlannerReportService', async importOriginal => ({
  ...await importOriginal<typeof import('../../services/PlannerReportService')>(),
  PLANNER_REPORT_OWNER_TENANT_ID: '00000000-0000-4000-8000-000000000001',
  PlannerReportService: class { report = report }, PlannerReportError: class extends Error {},
}))
vi.mock('../rollout/ToolBrokerRolloutService', () => ({ ToolBrokerRolloutService: class {
  getEffectiveRollout = vi.fn(async () => ({ execution_allowed: true }))
} }))
vi.mock('../../ai-employees/canonical/tools/executor/capabilityTools', () => ({
  getCanonicalAgentToolDispatchRefusal: surface,
  executeCanonicalAgentCapabilityTool: async () => null,
}))
// Import the REAL registry first: the new definition must survive normal runtime module order.
import { getCanonicalAgentToolRegistryEntry } from '../../ai-employees/canonical/tools/registry'
import { executeCanonicalAgentTool } from '../../ai-employees/canonical/tools/executor'
import { getCanonicalAgentToolSchema } from '../../ai-employees/canonical/tools'
import { getCanonicalAgentToolContract } from '../../ai-employees/canonical/tools/contracts/registry'
import { canonicalAgentToolSchemas } from '../../ai-employees/canonical/tools/schemas'
import { fixedChatToolSchemas, projectChatToolSchemas } from '../../ai-employees/canonical/runtime/toolSchemaProjection'
import { getCanonicalAgentChatToolSurface } from '../../ai-employees/canonical/tools/surfaces/chat'
import type { CanonicalAgentExecutorInput, Db } from '../../ai-employees/canonical/tools/executor/shared'

const owner = '00000000-0000-4000-8000-000000000001'
const payload = { topic: 'issue', wording: 'Original statement', steps: [], evidence_refs: [] }
const input = (): CanonicalAgentExecutorInput => ({ tenantId: owner, userId: 'user', agentId: 'agent',
  toolName: 'planner_report', payload, runtime: { sessionId: 'session', runId: 'run',
    chatThreadId: 'thread', chatTurnId: 'turn', sourceMessageId: 'message', stepId: 'step',
    runLeaseOwner: 'lease', runLeaseGeneration: 1, throwIfStopped: async () => {} } })

describe('planner_report actual Registry → existing executor plumbing', () => {
  it('is discoverable and loadable as Registry data while fixed native/classic schemas remain unchanged', () => {
    const entry = getCanonicalAgentToolRegistryEntry('planner_report')
    expect(getCanonicalAgentToolSchema('planner_report')).toBe(entry.schema)
    expect(getCanonicalAgentToolContract('planner_report').metadata.effect).toBe('write_internal')
    expect(canonicalAgentToolSchemas).not.toHaveProperty('planner_report')
    expect(fixedChatToolSchemas().map(tool => tool.name)).not.toContain('planner_report')
    const available = getCanonicalAgentChatToolSurface({}, owner).tools
    expect(available.some(tool => tool.name === 'planner_report')).toBe(true)
    expect(getCanonicalAgentChatToolSurface({}, 'foreign').tools.some(tool => tool.name === 'planner_report')).toBe(false)
    const loaded = projectChatToolSchemas({ authorizedTools: available, persistedNames: ['planner_report'],
      runId: 'run', sessionId: 'session', trustedResults: [] })
    expect(loaded.requestedNames).toContain('planner_report')
    expect(loaded.tools.map(tool => tool.name)).not.toContain('planner_report')
    expect(loaded.directory).toContain('planner_report')
  })
  it('uses the common executor fences, calls the service once, and rejects untrusted fields before service', async () => {
    report.mockClear(); surface.mockClear()
    const result = JSON.parse(await executeCanonicalAgentTool(input(), {} as Db))
    expect(result).toMatchObject({ outcome: 'executed', what: 'note', where: 'note:actual-note.md', id: 'actual-note.md' })
    for (const key of ['status', 'note_name', 'received_at_utc', 'occurrence_added']) expect(result).not.toHaveProperty(key)
    expect(report).toHaveBeenCalledTimes(1)
    expect(surface).toHaveBeenCalledTimes(1)
    const bad = input(); bad.payload = { ...payload, tenant_id: 'foreign' }
    const rejected = JSON.parse(await executeCanonicalAgentTool(bad, {} as Db))
    expect(rejected).toMatchObject({ outcome: 'rejected', canonical_receipt: false })
    expect(report).toHaveBeenCalledTimes(1)
  })
})
