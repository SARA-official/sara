// Why a program stopped, through the real host and QuickJS sandbox: line, kind and message, and only checked data.
import { beforeEach, expect, it, vi } from 'vitest'

const ports = vi.hoisted(() => ({ phase: vi.fn(), pin: vi.fn(), dispatch: vi.fn(), check: vi.fn() }))
vi.mock('../../../services/chat/ChatPhaseRealtimeService', () => ({ publishChatPhaseRealtimeEvent: ports.phase }))
vi.mock('../../../services/TenantAccessService', async original => ({
  ...await original<object>(),
  TenantAccessService: class {
    async resolveTenantContextFresh() { return { memberships: [{ tenant_id: 't', role: 'owner' }] } }
  },
}))
vi.mock('../start/previousRecords', async original => ({ ...await original<object>(),
  readableRecords: async (_db: unknown, _key: unknown, refs: readonly string[]) => new Map(refs.map(ref => [ref, undefined])) }))
vi.mock('../tools/executor/capabilityTools', async original => ({
  ...await original<object>(), assertCurrentChatSdkRun: async () => {}
}))
vi.mock('./sdkSurface', async original => {
  const actual = await original<typeof import('./sdkSurface')>()
  return { ...actual, requireSdkRunPin: ports.pin, requireCodeModeSafetyRunPin: ports.check,
    loadSdkSurface: async (_: unknown, options: object) => actual.buildSdkSurface(
      (await ports.pin()).availableToolKeys, 'chat', undefined, options) }
})
vi.mock('../runtime/stepRecovery', () => ({}))
vi.mock('../runtime/tool-execution/canonicalToolDispatch', () => ({ dispatchCanonicalNativeTool: ports.dispatch }))
vi.mock('../../../playground/javascriptContract', async original => {
  const actual = await original<typeof import('../../../playground/javascriptContract')>()
  return { ...actual, playgroundJavaScriptLimits: { ...actual.playgroundJavaScriptLimits, wallMs: 8000 } }
})
vi.mock('../promptContext', async original => ({
  ...await original<object>(), loadCanonicalPromptPreferences: async () => ({}),
}))

import { createCanonicalAgentToolReferenceStore } from '../runtime/loopPromptCompaction'
import { rememberChatPaths } from '../tools/executor/chatPaths'
import { runChatProgram } from './chatProgram'
import { dispatchDirectRead } from './sdkHost'

const pinned = ['calculate', 'get_my_capabilities', 'workspace_read']
const parent = { select: () => parent, where: () => parent, executeTakeFirst: async () => ({ step_index: 1 }) }
const referenceStore = createCanonicalAgentToolReferenceStore()
const input = { tenantId: 't', userId: 'u', agentId: 'a', payload: {}, toolName: 'code.run', referenceStore, runtime: {
  sessionId: 's', runId: 'r', stepId: 'step', toolCallId: 'call', chatThreadId: 'thread', chatTurnId: 'turn',
  sourceMessageId: 'message', runLeaseOwner: 'o', runLeaseGeneration: 1, chatSourceSentAt: '2026-12-24T10:00:00.000Z',
} }
/** The program as it runs in the chat, and the text SARA reads afterwards. */
async function program(source: string) {
  const done = await runChatProgram({ db: { selectFrom: () => parent } as never,
    input: { ...input, payload: { source } } as never, executeTool: vi.fn() })
  const receipt = done.receipt as { error_code?: string; message?: string }
  const view = 'recoverProgram' in done.projection ? (done.projection.recoverProgram as () => string | undefined)() : undefined
  return { receipt, text: view ?? receipt.message ?? '' }
}
const id = '11111111-1111-4111-8111-111111111111'
const empty = JSON.stringify({ status: 'success', complete: true, records: [], provenance: { source_refs: [] }, read_adapter_meta: {} })

beforeEach(() => {
  ports.pin.mockReset().mockResolvedValue({ status: 'pinned', sourceType: 'chat', codeRunAllowed: true,
    availableToolKeys: pinned, loadedToolKeys: pinned })
  ports.dispatch.mockReset().mockResolvedValue(empty)
  ports.check.mockReset().mockResolvedValue(undefined)
})

it.each([
  ['a method that does not exist', 'const read = 1;\nconst digest = await sara.knowledge.changes_digest({});\nreturn digest',
    ['at line 2', 'TypeError', 'sara.knowledge.changes_digest does not exist']],
  ['a missing page field', 'const page = {};\nawait sara.date.format({ instant: "2026-12-24T10:00:00Z" });\nreturn page.items.map(x => x)',
    ['at line 3', "cannot read property 'map' of undefined"]],
  ['a program that does not compile', 'const a = 1;\nreturn (', ['with SyntaxError']],
  ['an own error', 'throw new Error("no board found")', ['at line 1', 'no board found']],
  ['a plain text', 'throw "no board found"', ['stopped: no board found']],
  ['a continuation without an open page', 'const read = { domain: "task", read_mode: "open_enumeration", answer_contract: "list" };\n' +
    'return await sara.workspace_read({ read, nextCursor: "previous" })', ['at line 2.', 'The continuation was not run']],
  ['an invented field', 'return await sara.data.query({ entity: "task", since: "2026-12-01" })', ['at line 1.', 'unknown field in data.query, allowed: entity, filter']],
  ['a field of another kind', 'return await sara.data.query({ entity: "email", status: "open" })', ['at line 1.', 'status is not accepted here']],
])('names %s', async (_, source, said) => {
  const { receipt, text } = await program(source)
  expect(receipt.error_code).toBe('code_run_failed')
  for (const part of said) { expect(receipt.message).toContain(part); expect(text).toContain(part) }
})

it('names the reason also when the program catches the rejection', async () => {
  const { receipt } = await program('try { return await sara.workspace_read({ read: { domain: "task", read_mode: "open_enumeration", ' +
    'answer_contract: "list" }, nextCursor: "previous" }) } catch (error) { return { failed: error.code } }')
  expect(receipt.message).toContain('The continuation was not run')
})

it('shows what a program threw only after the last check of its sources', async () => {
  // The program puts into its error what a page had told it. No other check follows after it stopped.
  const source = 'throw new Error("found Zitronen")'
  expect((await program(source)).text).toContain('found Zitronen')
  const checks = ports.check.mock.calls.length
  let count = 0
  ports.check.mockImplementation(async () => { if (++count === checks) throw new Error('SDK_SOURCE_NOT_AUTHORIZED') })
  const refused = await program(source).then(() => 'shown', (error: Error) => error.message)
  expect(refused).toBe('SDK_SOURCE_NOT_AUTHORIZED')
  expect(count).toBe(checks)
})

it('accepts a chat path with and without spaces around the slash', async () => {
  const thread = 'chat_thread:' + id, message = 'chat_message:22222222-2222-4222-8222-222222222222', at = '2026-12-23T19:58:28.943Z'
  rememberChatPaths(referenceStore, input as never, { read_adapter_meta: { query_shape: 'chat.transcript' }, provenance: { source_refs: [thread] },
    records: [{ ref: thread, created_at: '2026-12-23T19:56:30.635Z', messages: [{ ref: message, created_at: at }] }] })
  for (const slash of [' / ', '/']) {
    ports.dispatch.mockClear()
    await program(`return await sara.workspace_read({ read: { domain: "chat", read_mode: "transcript", answer_contract: "fact",
      record_ref: "Chat 2026-12-23T19:56:30.635Z${slash}${at}" } })`)
    expect(ports.dispatch.mock.calls[0]?.[1].payload.record_ref, slash).toBe(thread + '/' + message)
  }
})


it.each(['direct', 'program'])('reports live read phases around a %s workspace dispatch', async way => {
  const db = { selectFrom: () => parent } as never
  const runtime = { ...input.runtime, readSurface: 'chat' as const }
  const read = { domain: 'task', read_mode: 'open_enumeration', answer_contract: 'list' }
  ports.phase.mockClear()
  if (way === 'direct') {
    await dispatchDirectRead(db, { ...input, runtime, toolName: 'workspace_read', payload: read },
      new AbortController().signal, request => ports.dispatch(null, request))
  } else {
    const source = `return await sara.workspace_read({read: ${JSON.stringify(read)}})`
    await runChatProgram({ db, input: { ...input, runtime, payload: { source } } as never,
      executeTool: vi.fn() })
  }
  expect(ports.dispatch).toHaveBeenCalledOnce()
  const events = ports.phase.mock.calls.map(([event]) => event)
  expect(events.map(event => event.phase)).toEqual(['started', 'completed'])
  expect(events[0].read).toMatchObject({ number: expect.any(Number), key: 'chat.workspaceRead.task.list' })
  expect(events[1].read).toEqual(events[0].read)
  expect(ports.phase.mock.invocationCallOrder[0]).toBeLessThan(ports.dispatch.mock.invocationCallOrder[0]!)
  expect(ports.phase.mock.invocationCallOrder[1]).toBeGreaterThan(ports.dispatch.mock.invocationCallOrder[0]!)
})
