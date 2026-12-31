import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'

/** A password in an order, in a comment on it and in a comment on a task: every table and every answer keeps only the stored text. */
const findings = vi.hoisted(() => ({ now: [] as object[] }))
vi.mock('../../services/chat/chatSemanticMessages', async original => ({ ...await original<object>(), resolveChatUtilityDispatch: async () => ({ utilityProfile: {}, fallbackModel: null, runtimeContext: { metadata: {} },
  gateway: { generate: async () => ({ stop_reason: 'final', final_message: {}, final_text: JSON.stringify({ findings: findings.now }) }) } }) }))
import { closeDatabase, getDatabase } from '../../config/database'
import { runWithDatabaseTenantContext } from '../../services/DatabaseTenantContext'
import { policyService } from '../../services/PolicyService'
import { admin, insert, newApp, newTenant, writeExample, type Tenant } from './work-fixture'

let http: Awaited<ReturnType<typeof newApp>>
let alpha: Tenant
const as = <T>(run: () => Promise<T>) => runWithDatabaseTenantContext({ tenantId: alpha.tenantId, userId: alpha.userId, tenantRole: 'admin', isPlatformAdmin: false }, run)
beforeAll(async () => {
  http = await newApp()
  alpha = await newTenant('TEST SARA credentials')
  const x = await writeExample(alpha)
  await as(() => policyService.ensureDefaultPolicy(alpha.tenantId))
  await http.call(alpha, 'POST', `/api/boards/${x.board.id}/statuses`, { status_group: 'inbox', label: 'Eingang' }, 201)
}, 180_000)
afterAll(async () => { await http.app.close(); await closeDatabase(); await admin.end() })

it('keeps a password out of everything but the call itself', async () => {
  const { executeCanonicalAgentTool } = await import('../../ai-employees/canonical/tools/executor')
  const own = { tenant_id: alpha.tenantId }, agentId = alpha.agents.sara, referenceStore = {}
  const thread = await insert('chat_threads', { ...own, owner_user_id: alpha.userId, assigned_agent_id: agentId, visibility: 'private', title: 'Ask' })
  const message = await insert('chat_messages', { id: randomUUID(), thread_id: thread.id, role: 'user', content: 'Bitte mach das.', ai_context_enabled: true })
  const session = await insert('agent_session', { ...own, id: randomUUID(), agent_id: agentId, session_type: 'chat', source_entity_type: 'chat_thread', source_entity_id: thread.id })
  const turn = await insert('chat_turn', { ...own, id: randomUUID(), thread_id: thread.id, user_message_id: message.id, requested_by_user_id: alpha.userId, agent_id: agentId, agent_session_id: session.id, status: 'running' })
  const tools = ['project_work_change', 'task_comment_create']
  const run = await insert('agent_session_run', { ...own, id: randomUUID(), session_id: session.id, execution_mode: 'live', chat_turn_id: turn.id,
    tool_scope_snapshot_json: { schema: 'canonical_agent_tool_scope_snapshot.v1', source_type: 'chat', tools: tools.map(name => ({ name, status: 'available' })), withheld_tools: [] } })
  await admin.query('UPDATE agent_session SET active_run_id = $1 WHERE id = $2', [run.id, session.id])
  await admin.query('UPDATE chat_turn SET active_run_id = $1 WHERE id = $2', [run.id, turn.id])
  const answers: string[] = []
  const sara = async (toolName: string, payload: object, field: string, quote: string, chat = true) => {
    findings.now = [{ field, quote, label: 'Passwort', source: 'none' }]
    answers.push(await as(() => executeCanonicalAgentTool({ tenantId: alpha.tenantId, userId: alpha.userId, agentId, toolName, payload, referenceStore,
      runtime: { sessionId: session.id, runId: run.id, toolCallId: 'call-' + answers.length, ...(chat ? { chatThreadId: thread.id, chatTurnId: turn.id, sourceMessageId: message.id, readSurface: 'chat' } : {}) } } as never, getDatabase())))
  }
  await sara('project_work_change', { action: 'create_order', name: 'Zugang geheim-order-1', topic: 'Chat', checks: ['Eine Zeile'] }, 'name', 'geheim-order-1')
  const { rows: [order] } = await admin.query('SELECT id, order_no FROM task WHERE tenant_id = $1 AND title LIKE $2', [alpha.tenantId, 'Zugang %'])
  expect(order, answers[0]).toBeDefined()
  await sara('project_work_change', { action: 'comment', order: 'SARA-' + order.order_no, text: 'Zugang: geheim-text-2' }, 'text', 'geheim-text-2')
  await sara('task_comment_create', { task_id: order.id, body: 'Zugang: geheim-body-3' }, 'body', 'geheim-body-3', false)
  const { rows: comments } = await admin.query('SELECT body FROM task_comment WHERE task_id = $1 ORDER BY created_at', [order.id])
  expect(comments, answers.join('\n')).toEqual(Array(2).fill({ body: 'Zugang: Zugangsdaten: im Chat genannt — nicht gespeichert' }))
  expect(answers.join() + JSON.stringify([...(referenceStore as { recordChangeReferences?: Map<string, unknown> }).recordChangeReferences ?? []])).not.toContain('geheim-')
  const found: string[] = []
  for (const { name } of (await admin.query(`SELECT c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relkind = 'r'`)).rows)
    if ((await admin.query(`SELECT 1 FROM public."${name}" r WHERE r::text LIKE '%geheim-%' LIMIT 1`)).rowCount) found.push(name)
  // No step is written here: the call did not come through a chat round.
  expect(found).toEqual([])
}, 180_000)
