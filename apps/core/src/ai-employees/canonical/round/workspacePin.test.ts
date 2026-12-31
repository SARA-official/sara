import { beforeEach, expect, it, vi } from 'vitest'

const seen = vi.hoisted(() => ({ allow: vi.fn(), pin: vi.fn(), scopes: [] as string[] }))
vi.mock('../../../toolbroker/rollout/ToolBrokerRolloutService', () => ({ ToolBrokerRolloutService: class { assertExecutionAllowed = seen.allow } }))
vi.mock('../../../toolbroker/internal/InternalCapabilityExecutors', () => ({ WORKSPACE_READ_CAPABILITY_ID: 'workspace.read', WORKSPACE_READ_CAPABILITY_VERSION: '2.0.0' }))
vi.mock('../../../toolbroker/capabilities/CapabilityGraphSnapshotService', () => ({ CapabilityGraphSnapshotService: class { getWorkspaceReadPin = seen.pin } }))
vi.mock('../../../config/database-connection-scope', () => ({
  withoutDatabaseConnectionScope: (work: () => unknown) => { seen.scopes.push('left the turn'); return work() },
  withDatabaseConnectionScope: (work: () => unknown) => { seen.scopes.push('own'); return work() },
}))
const { prepareWorkspacePin } = await import('./workspacePin')
const run = { tenantId: 't', actorId: 'a', runId: 'r', turnId: 'c', loop: {} }
beforeEach(() => { vi.clearAllMocks(); seen.scopes.length = 0; vi.spyOn(console, 'warn').mockImplementation(() => undefined) })

it('builds for exactly this run on a checkout outside the turn', async () => {
  const rollout = { execution_allowed: true }
  seen.allow.mockResolvedValue(rollout)
  await prepareWorkspacePin({} as never, run)
  expect(seen.allow).toHaveBeenCalledWith('t', 'workspace.read', '2.0.0', { executionRole: 'user' })
  expect(seen.pin).toHaveBeenCalledWith('t', rollout, { loop: run.loop, runId: 'r', actorId: 'a' })
  expect(seen.scopes).toEqual(['left the turn', 'own'])
})

it('builds nothing without the rollout and never rejects into the turn', async () => {
  seen.allow.mockRejectedValue(Object.assign(new Error('off'), { code: 'TOOL_DISABLED' }))
  await expect(prepareWorkspacePin({} as never, run)).resolves.toBeUndefined()
  expect(seen.pin).not.toHaveBeenCalled()
})
