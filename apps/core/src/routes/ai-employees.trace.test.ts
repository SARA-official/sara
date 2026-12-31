import Fastify from 'fastify'
import { expect, it, vi } from 'vitest'

const mail = 'the text of a mail SARA read for somebody else'
vi.mock('../middleware/auth', () => ({
  requireAuth: async (request: { tenantId?: string; user?: object }) => { request.tenantId = 'tenant'; request.user = { id: 'colleague' } },
  requirePlatformAdmin: async () => undefined,
}))
vi.mock('../config/database', () => ({ getDatabase: () => ({}) }))
vi.mock('../queues', () => ({ getAiEmployeeRunQueue: vi.fn() }))
vi.mock('../ai-employees/agentTrigger', () => ({ enqueueAiEmployeeRun: vi.fn() }))
vi.mock('../ai-employees/registry', () => ({ listRunnableAgentLoopVersions: () => [], resolveRunnableAgentLoopVersionId: () => 'canonical' }))
vi.mock('../services/MailRoutineService', () => ({ loadMailRoutineInput: vi.fn() }))
vi.mock('../services/TaskService', () => ({ taskService: { getTaskForTenant: async () => ({ id: 'task', title: 'Offer' }) } }))
vi.mock('../db/repositories/agentSession', () => ({
  agentSessionScope: () => ({}),
  listTaskRuntimeSessionsPage: async () => ({ next: null, rows: [{ id: 'session', status: 'completed', working_summary: mail }] }),
  listTaskRuntimeRunsPage: async () => ({ next: null, rows: [{ id: 'run', session_id: 'session', started_at: '2026-12-30T04:00:00Z',
    error_json: { message: mail }, tool_scope_snapshot_json: { reads: [mail] } }] }),
}))

import { aiEmployeeRoutes } from './ai-employees'

it('shows a colleague that SARA worked on the task, and nothing she read for somebody else', async () => {
  const app = Fastify()
  await aiEmployeeRoutes(app)
  const response = await app.inject('/api/ai-employees/tasks/11111111-1111-4111-8111-111111111111/trace')
  expect(response.statusCode).toBe(200)
  expect(response.body).not.toContain(mail)
  expect(response.json()).toEqual({ task: { id: 'task', title: 'Offer' }, versions: [], sessions: [{ id: 'session', status: 'completed' }],
    runs: [{ id: 'run', session_id: 'session', started_at: '2026-12-30T04:00:00Z' }] })
  await app.close()
})
