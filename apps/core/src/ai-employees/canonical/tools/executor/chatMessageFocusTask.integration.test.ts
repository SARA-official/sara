import { describe, expect, it, vi } from 'vitest'
import { coreEngine } from '../../../../coreengine/coreEngine'
import { canonicalAgentToolSchemas } from '../schemas'
import { executeCanonicalAgentChatTool } from './chatTools'
import type { CanonicalAgentExecutorContext } from './shared'

vi.mock('../../../../coreengine/coreEngine', () => ({ coreEngine: { execute: vi.fn() } }))
vi.mock('./documentOutputReadiness', () => ({ waitForChatDocumentPdfs: vi.fn(async () => undefined) }))

const schema = canonicalAgentToolSchemas.chat_message_create
const focus = {
  subject: 'Subject', latest_report_or_proposal: null, question: null,
  options: [], status: 'open', sources: [],
}
const prefix = 'a'.repeat(119) + '🌍'
const sessionId = '33333333-3333-4333-8333-333333333333'
const runId = '44444444-4444-4444-8444-444444444444'

describe('chat_message_create focus task', () => {
  it.each([
    { input: focus, task: 'Subject', derived: true },
    { input: { ...focus, task: '   ', subject: null }, task: prefix, derived: true },
    { input: { ...focus, subject: '  ' }, task: prefix, derived: true },
    { input: { ...focus, task: ' Explicit ' }, task: 'Explicit', derived: false },
    { input: undefined, task: undefined, derived: false },
  ])('delivers the reply with focus $input', async ({ input, task, derived }) => {
    const execute = vi.mocked(coreEngine.execute).mockResolvedValueOnce({
      status: 'success', execution: { status: 'success' },
      data: [{ type: 'chat.message.create.result', message: { id: 'reply' } }],
    } as Awaited<ReturnType<typeof coreEngine.execute>>)
    const payload = {
      ...schema.parse({ content: 'Answer', focus: input }),
      thread_id: '11111111-1111-4111-8111-111111111111',
      agent_session_id: sessionId, agent_session_run_id: runId,
      chat_turn_id: '55555555-5555-4555-8555-555555555555',
    }
    const raw = await executeCanonicalAgentChatTool({
      input: { tenantId: 'tenant', userId: 'owner', agentId: 'agent', toolName: 'chat_message_create',
        payload, runtime: { sessionId, runId, chatTurnId: payload.chat_turn_id, chatReplyRequestText: prefix + '?' } },
      db: {} as CanonicalAgentExecutorContext['db'], parsed: { data: payload },
    })
    const [command, context] = execute.mock.calls.at(-1)!
    const saved = (command.raw_intent as { payload: typeof payload }).payload
    expect(saved.content).toBe('Answer')
    expect(saved.focus).toEqual(input ? { ...input, task } : undefined)
    expect(context?.canonicalChatRunCommitAuthority?.focusTaskDerived).toBe(derived || undefined)
    expect(JSON.parse(raw!).focus_task_derived).toBe(derived || undefined)
  })

  it('passes shown thinking only as trusted commit data, never in the journaled command or the result', async () => {
    const execute = vi.mocked(coreEngine.execute).mockResolvedValueOnce({
      status: 'success', execution: { status: 'success' },
      data: [{ type: 'chat.message.create.result', message: { id: 'reply' } }],
    } as Awaited<ReturnType<typeof coreEngine.execute>>)
    const payload = { ...schema.parse({ content: 'Answer' }), thread_id: '11111111-1111-4111-8111-111111111111',
      agent_session_id: sessionId, agent_session_run_id: runId, chat_turn_id: '55555555-5555-4555-8555-555555555555' }
    const raw = await executeCanonicalAgentChatTool({
      input: { tenantId: 'tenant', userId: 'owner', agentId: 'agent', toolName: 'chat_message_create',
        payload, runtime: { sessionId, runId, chatTurnId: payload.chat_turn_id, replyThinking: 'Shown thinking' } },
      db: {} as CanonicalAgentExecutorContext['db'], parsed: { data: payload },
    })
    const [command, context] = execute.mock.calls.at(-1)!
    expect(context?.canonicalChatRunCommitAuthority?.replyThinking).toBe('Shown thinking')
    expect(JSON.stringify(command)).not.toContain('Shown thinking')
    expect(raw).not.toContain('Shown thinking')
  })

  it('still requires content and rejects malformed or extra focus fields', () => {
    expect(schema.safeParse({ focus }).success).toBe(false)
    for (const invalid of [{ task: null }, { status: undefined }, { extra: true }]) {
      expect(schema.safeParse({ content: 'Answer', focus: { ...focus, ...invalid } }).success).toBe(false)
    }
  })
})
