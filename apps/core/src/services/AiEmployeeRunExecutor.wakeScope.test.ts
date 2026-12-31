import { afterEach, describe, expect, it, vi } from 'vitest'
import { DatabaseConnectionScope } from '../config/database-connection-scope'
import { memoizeTurnTenantReadDecision, withTurnTenantReadDecisions } from '../config/tenant-decision-scope'
import { runWithDatabaseTenantContext } from './DatabaseTenantContext'
import type { AiEmployeeRunJobData } from '../queues'

const mocks = vi.hoisted(() => ({ execute: vi.fn(), db: {} }))
vi.mock('../ai-employees/registry', () => ({
  getAgentLoopStrategy: () => ({ execute: mocks.execute }),
  resolveRunnableAgentLoopVersionId: (versionId: string) => versionId,
}))
vi.mock('../ai-employees/agentTrigger', () => ({
  buildDueSessionQueueJobId: vi.fn(),
  hasUnfinishedActiveSessionRun: vi.fn(),
  isSessionWakeCausePending: vi.fn(),
}))
vi.mock('../ai-employees/canonical/runtime/SessionWakeInbox', () => ({
  dueSessionWakeCausesFromRows: vi.fn(),
}))
vi.mock('../config/database', () => ({ getDatabase: () => mocks.db }))
vi.mock('./chat/ChatTurnLifecycleService', () => ({
  chatTurnLifecycleService: {},
  readChatKnowledgeContinuation: vi.fn(),
}))
vi.mock('./chat/PresentationCompletionDeliveryService', () => ({
  recoverPresentationCompletionWakes: vi.fn(),
}))

import { executeAiEmployeeRunJob } from './AiEmployeeRunExecutor'

const job: AiEmployeeRunJobData = {
  tenant_id: 'tenant-a', requested_by_user_id: 'user-a', source: 'heartbeat',
  session_type: 'research', source_type: 'research',
  source_entity_type: 'agent_subprocess_dispatch', source_entity_id: 'dispatch-a',
  agent_id: 'agent-a', version_id: 'canonical', trigger_id: null,
  override_version_id: null, reason: 'proactive_wakeup', queue_job_id: 'wake-a',
}
const provenance = {
  ingressEnvironment: null, ingressReleaseSha: null,
  workerEnvironment: 'demo', workerReleaseSha: 'a'.repeat(40),
} as const
const completed = {
  sessionId: 'session-a', runId: 'run-a', versionId: 'canonical',
  status: 'completed', actionLogId: null,
} as const

describe('finite wake execution scope', () => {
  afterEach(() => { vi.restoreAllMocks(); vi.clearAllMocks() })

  it.each(['heartbeat', 'manual'] as const)(
    '%s uses its own scope policy without inheriting read decisions', async source => {
      const scopeRun = vi.spyOn(DatabaseConnectionScope.prototype, 'run')
      const load = vi.fn().mockResolvedValueOnce('allowed').mockResolvedValue('revoked')
      const read = () => memoizeTurnTenantReadDecision(mocks.db, 'tenant-a', 'user-a', load)
      mocks.execute.mockImplementation(async () => {
        const scopes = scopeRun.mock.contexts as DatabaseConnectionScope[]
        expect(scopes.map(scope => scope.isOpen)).toEqual(source === 'heartbeat' ? [true] : [])
        // A decision cached by the caller must not survive into a background run.
        expect(await read()).toBe('revoked')
        expect(await read()).toBe('revoked')
        expect(load).toHaveBeenCalledTimes(3)
        return completed
      })
      await runWithDatabaseTenantContext({ tenantId: 'tenant-a', userId: 'user-a' }, () =>
        withTurnTenantReadDecisions(async () => {
          expect(await read()).toBe('allowed')
          expect(await executeAiEmployeeRunJob({ ...job, source }, provenance)).toBe(completed)
          expect(await read()).toBe('allowed')
          expect(load).toHaveBeenCalledTimes(3)
        }))
      expect(mocks.execute).toHaveBeenCalledTimes(1)
      expect((scopeRun.mock.contexts as DatabaseConnectionScope[]).every(scope => !scope.isOpen)).toBe(true)
    },
  )
})
