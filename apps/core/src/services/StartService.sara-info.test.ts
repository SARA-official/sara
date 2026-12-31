import { expect, it, vi } from 'vitest'
vi.hoisted(() => { process.env.DATABASE_URL ??= 'postgresql://unit:tests@127.0.0.1:1/unused' })

// The notification projection does not invoke Lagebild generation or Atomic knowledge reads.
vi.mock('./lagebild/LagebildService', () => ({ LagebildService: class {} }))
vi.mock('./atomic-units/AtomicUnitProductionRuntime', () => ({ getAtomicUnitProductionRuntime: vi.fn() }))
vi.mock('../toolbroker/rollout/ToolBrokerEvaluationService', () => ({ ToolBrokerEvaluationService: class {} }))
const questions = vi.hoisted(() => vi.fn())
vi.mock('./TaskWaitRecipient', () => ({ loadOpenTaskHumanQuestions: questions }))
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely'
import { StartService } from './StartService'

it('projects fresh, user-scoped open infos with source and decision metadata without a result cap', async () => {
  const queries: CompiledQuery[] = []
  let rows = [
    {id: 'critical', title: 'Eine Frist', body: 'Ich brauche deine Freigabe.', href: '/tasks?task=source',
      metadata: {urgency: 'time_critical', needs_decision: true, decision_question: 'Gibst du frei?', source_label: 'Meine Aufgabe'}, created_at: new Date('2026-11-03T10:00:00Z')},
    {id: 'normal', title: 'Eine Info', body: 'Ich habe etwas gefunden.', href: '/emails?message=source',
      metadata: {urgency: 'normal', needs_decision: false, source_label: 'Meine Mail'}, created_at: new Date('2026-11-03T11:00:00Z')},
  ]
  const driver = new DummyDriver()
  driver.acquireConnection = async () => ({executeQuery: async (query: CompiledQuery) => {
    queries.push(query); return {rows}
  }}) as never
  const db = new Kysely<any>({dialect: {createAdapter: () => new PostgresAdapter(), createDriver: () => driver,
    createIntrospector: instance => new PostgresIntrospector(instance), createQueryCompiler: () => new PostgresQueryCompiler()}})
  try {
    const service = new StartService(db as never) as unknown as {
      loadSaraInfoAttention(scope: {tenantId: string; userId: string}): Promise<Array<Record<string, any>>>
    }
    const result = await service.loadSaraInfoAttention({tenantId: 'authenticated-tenant', userId: 'authenticated-user'})
    expect(result.map(item => item.kind)).toEqual(['info', 'info'])
    expect(result[0]).toMatchObject({title: rows[0].title, reason: rows[0].body, href: rows[0].href,
      metadata: {notification_id: 'critical', needs_decision: true, decision_question: 'Gibst du frei?', source_label: 'Meine Aufgabe'}})
    const query = queries[0]
    expect(query.parameters).toEqual(['authenticated-tenant', 'authenticated-user', 'sara.info'])
    for (const predicate of ['"dismissed_at" is null', '"resolved_at" is null', "interval '7 days'", "metadata->>'urgency' = 'time_critical'", '"created_at" desc'])
      expect(query.sql).toContain(predicate)
    expect(query.sql.toLowerCase()).not.toContain('limit')
    rows = [] // Dismissal is observed on the next fresh read, not a cached Lagebild summary.
    expect(await service.loadSaraInfoAttention({tenantId: 'authenticated-tenant', userId: 'authenticated-user'})).toEqual([])
    expect(queries).toHaveLength(2)
  } finally {await db.destroy()}
})


it('shares the exact native attention inventory without applying bell filters, test hiding, or another order', async () => {
  const scope = { tenantId: 'authenticated-tenant', userId: 'authenticated-user' }
  const service = new StartService({} as never)
  const infos = [{ id: 'sara_info:notice', kind: 'info', title: 'Saved source title', reason: 'Saved source prose',
    priority: 90, rank: 1, metadata: { is_test: false } }]
  const readInfos = vi.spyOn(service as any, 'loadSaraInfoAttention').mockResolvedValue(infos)
  questions.mockResolvedValue([
    { ask_id: 'ask-real', task_id: 'task-real', task_title: 'Actual task title', agent_name: null,
      question: 'Actual question', is_test: false, created_at: new Date('2026-11-09T10:00:00.000Z') },
    { ask_id: 'ask-test', task_id: 'task-test', task_title: 'TEST 10.78 native attention', agent_name: 'Saved employee',
      question: 'TEST 10.78 question', is_test: true, created_at: new Date('2026-11-09T11:00:00.000Z') },
  ])
  const section = await service.readAttentionSection(scope)
  expect(questions).toHaveBeenCalledWith((service as any).db, scope)
  expect(readInfos).toHaveBeenCalledWith(scope)
  expect(section.source_status).toEqual({})
  expect(section.items[0]).toBe(infos[0])
  expect(section.items.map(row => row.id)).toEqual(['sara_info:notice', 'task_question:ask-real', 'task_question:ask-test'])
  expect(section.items[1]).toEqual({ id: 'task_question:ask-real', kind: 'task', title: 'Actual task title', subtitle: null,
    href: '/tasks?task=task-real', reason: 'Actual question', priority: 98, due_at: null, status: 'needs_input',
    metadata: { ask_id: 'ask-real', is_test: false, created_at: '2026-11-09T10:00:00.000Z' },
    rank: 2, reason_key: 'start.reason.taskQuestion', reason_params: { question: 'Actual question' },
    urgency_band: 'high', is_stale: false })
  expect(section.items[2]!.metadata.is_test).toBe(true)
  expect(section.items[2]!.rank).toBe(3)
})
