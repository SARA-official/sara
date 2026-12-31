import { expect, it, vi } from 'vitest'
import { createRecordingKysely } from '../tests/recording-kysely'
import { AdvisorService } from './AdvisorService'
import { AutonomyLoopService } from './AutonomyLoopService'
import { executeCanonicalAgentChoreTool } from '../ai-employees/canonical/tools/executor/choreTools'

vi.mock('../config/database', () => ({ getDatabase: () => ({}) }))
vi.mock('../coreengine', () => ({ coreEngine: {} }))
vi.mock('./AutonomyRuntimeService', () => ({}))
vi.mock('./PreparedFeedService', () => ({}))
vi.mock('./AgenticEngineService', () => ({}))
vi.mock('./ProposalGovernanceService', () => ({ proposalGovernanceService: {} }))
vi.mock('./prepared-metadata/PreparedEmailIntelligenceService', () => ({ preparedEmailIntelligenceService: {} }))
vi.mock('./logging/AuditLogService', () => ({ auditLogService: { logPrincipalMailProvenance: vi.fn() } }))
vi.mock('../queues', () => ({ getAiEmployeeRunQueue: () => ({ add: vi.fn() }) }))
vi.mock('../queues/failedRetention', () => ({ failedJobRetention: vi.fn() }))
vi.mock('../ai-employees/canonical/tools/executor/shared', async () => ({ crypto: await import('node:crypto') }))

const input = { tenantId: 'tenant', userId: 'actor', runId: 'run', question: 'Status?' }
it('keeps state and elapsed time for an admin, with only the admin’s own autonomy content', async () => {
  const created_at = new Date('2026-01-01T10:00:00Z')
  const updated_at = new Date('2026-01-01T10:00:03Z')
  const other = { id: 'run', created_by: 'other', created_at, updated_at, status: 'failed',
    goal: 'private', memory_context: { text: 'private' }, inputs_snapshot: { text: 'private' },
    outputs_summary: { error: 'private' }, input_hash: 'private', lease_owner: 'private' }
  const mine = { ...other, id: 'mine', created_by: input.userId }
  const event = { id: 'event', run_id: 'run', created_by: 'other', type: 'tick_started',
    status: 'pending', created_at, payload: { text: 'private' } }
  const { db, queries } = createRecordingKysely(i => i === 0 ? [other, mine] : [event])
  const service = new AutonomyLoopService(db)
  const admin = { ...input, canReadDiagnostics: true }
  const runs = await service.listRuns(admin)
  expect(runs[0]).toMatchObject({ id: 'run', status: 'failed', created_at, updated_at,
    duration_ms: 3000, content_restricted: true })
  expect(JSON.stringify(runs[0])).not.toContain('private')
  expect(runs[1]).toMatchObject(mine)
  expect(await service.getRunEvents(admin)).toEqual([{ id: 'event', run_id: 'run',
    type: 'tick_started', status: 'pending', created_at, content_restricted: true }])
  for (const q of queries) {
    expect(q.parameters).toContain(input.tenantId)
    expect(q.sql).not.toMatch(/"created_by" = \$\d+/)
  }
})

it('binds autonomy snapshots and events, replay and advisor to the actor before returning any run', async () => {
  const { db, queries } = createRecordingKysely(() => [])
  const service = new AutonomyLoopService(db)
  await service.listRuns(input)
  await service.getRunEvents(input)
  await expect(service.replayRun(input)).rejects.toThrow(/not found/i)
  await expect(new AdvisorService(db).consult(input)).rejects.toThrow(/not found/i)
  expect(queries).toHaveLength(4)
  for (const q of queries) {
    expect(q.sql).toMatch(/"created_by" = \$\d+/)
    expect(q.parameters).toContain(input.userId)
  }
})

it('routes hidden work back to the executing session even if supplied origin fields disagree', async () => {
  const { db, queries } = createRecordingKysely(i => i === 0 ? [{ available: true }] : [{ id: 'chore', updated_at: new Date() }])
  await executeCanonicalAgentChoreTool({
    db, input: { ...input, agentId: 'agent', toolName: 'employee_hidden_work_create',
      runtime: { sessionId: 'session', runId: 'run', chatThreadId: 'thread', sourceMessageId: 'message' } },
    parsed: { data: { title: 'TEST', description: 'TEST', origin_session_id: 'foreign', origin_run_id: 'foreign',
      origin_message_id: 'foreign', origin_source_id: 'foreign', origin_source_type: 'task' } },
  } as never)
  const insert = queries.find(q => q.sql.startsWith('insert into "ai_chore"'))!
  expect(insert.parameters).not.toContain('foreign')
  expect(insert.parameters).toEqual(expect.arrayContaining(['session', 'run', 'chat_thread', 'thread', 'message']))
})
