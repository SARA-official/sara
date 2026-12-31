// A writer that takes a credential out of a text: what the server writes down afterwards carries only the stored text.
import { beforeEach, expect, it, vi } from 'vitest'
const findings = vi.hoisted(() => ({ now: [] as object[] }))
vi.mock('../../../../services/chat/chatSemanticMessages', () => ({ resolveChatUtilityDispatch: async () => ({ utilityProfile: {}, fallbackModel: null, runtimeContext: { metadata: {} },
  gateway: { generate: async () => ({ stop_reason: 'final', final_message: {}, final_text: JSON.stringify({ findings: findings.now }) }) } }) }))
vi.mock('../../../../services/retrieval/EmailRetrievalGatewayService', () => ({ EmailRetrievalGatewayService: class {} }))
import { finishDataChangeObservations } from './dataChangeObservations'
import { asStored, protectCredentialsInWorkspaceText } from './credentialReference'
import type { CanonicalAgentExecutorInput } from './shared'

const id = '11111111-1111-4111-8111-111111111111', secret = 'geheim-4711', gone = 'Zugangsdaten: im Chat genannt — nicht gespeichert'
const input = (toolName: string, payload: object, contract?: object) => ({ tenantId: id, userId: id, agentId: id, toolName, payload,
  runtime: { runId: id, stepId: id, toolCallId: 'call', ...(contract ? { dataChangeContract: { schema: 'sara.data-change-observations.v1', ...contract } } : {}) } }) as unknown as CanonicalAgentExecutorInput
const found = (field: string, quote = secret) => ({ field, quote, label: 'Passwort', source: 'none' })
beforeEach(() => { findings.now = [] })

// Every writer that takes credentials out, with the fields it hands over (the callers of protectCredentialsInWorkspaceText).
it.each([['task_create', 'title'], ['task_create', 'description'], ['task_update', 'title'], ['task_update', 'description'], ['task_comment_create', 'body'],
  ['board_field_create', 'name'], ['board_field_update', 'default_value'], ['project_work_change', 'text'], ['project_work_change', 'name']])('%s: %s', async (tool, field) => {
  const text = `Zugang: ${secret}`, call = input(tool, { [field]: text, other: 'bleibt' })
  findings.now = [found(field)]
  const { fields, replaced } = await protectCredentialsInWorkspaceText({ input: call, db: {} } as never, { [field]: text })
  expect([fields[field], replaced]).toEqual([`Zugang: ${gone}`, true])
  // Also when the writer gives back what it was sent.
  const kept = asStored(call, JSON.stringify({ status: 'success', receipt: { [field]: text, note: 'bleibt' } }))
  expect(JSON.stringify([kept.input.payload, kept.result])).not.toContain(secret)
  expect(kept.input.payload).toEqual({ [field]: `Zugang: ${gone}`, other: 'bleibt' })
  expect(JSON.parse(kept.result)).toEqual({ status: 'success', receipt: { [field]: `Zugang: ${gone}`, note: 'bleibt' } })
})

it('observes the stored text and a source without the credential, whatever kind of record it is', async () => {
  const text = ` Zugang: ${secret} `, quote = `Mein Passwort ist ${secret}`
  for (const [tool, entity, field] of [['task_update', 'task', 'description'], ['note_create', 'note', 'title'], ['company_update', 'company', 'industry']] as const) {
    const call = input(tool, { [field]: text.trim() }, { entity, reference: `${entity}:${id}`, fields: { [field]: text, name: 'Ada' }, fieldProvenance: { [field]: { source_ref: 'current_owner_statement', quote_or_reason: quote } } })
    findings.now = [found(field)]
    await protectCredentialsInWorkspaceText({ input: call, db: {} } as never, { [field]: text.trim() })
    const kept = asStored(call, JSON.stringify({ status: 'updated', record_ref: `${entity}:${id}` })), written = vi.fn(async (..._args: unknown[]) => ({ count: 2, sourced: 1, noSource: 1 }))
    await finishDataChangeObservations({} as never, kept.input, kept.result, written as never)
    expect(written.mock.calls[0]![1], tool).toMatchObject({ fields: { [field]: `Zugang: ${gone}`, name: 'Ada' }, fieldProvenance: { [field]: { quote_or_reason: `Mein Passwort ist ${gone}` } } })
    expect(JSON.stringify(written.mock.calls)).not.toContain(secret)
  }
})

it('leaves a call alone that held no credential, and a name that also is one in the other fields', async () => {
  const call = input('task_update', { title: 'Ada', description: 'Login Ada' })
  expect(asStored(call, 'OK')).toEqual({ input: call, result: 'OK' })
  findings.now = [found('description', 'Ada')]
  await protectCredentialsInWorkspaceText({ input: call, db: {} } as never, { title: 'Ada', description: 'Login Ada' })
  expect(asStored(call, 'OK').input.payload).toEqual({ title: 'Ada', description: `Login ${gone}` })
  expect(asStored(call, 'OK').result).toBe('OK')
})
