// A program overlapping earlier reads: start order, write release and stored order.
import { beforeEach, describe, expect, it, vi } from 'vitest'

const ports = vi.hoisted(() => ({
  phase: vi.fn(),
  openTools: 0,
  log: [] as string[], steps: [] as Array<[string, number]>,
  reads: new Map<string, { resolve: (v: string) => void; reject: (e: Error) => void }>(),
  program: undefined as undefined | { predecessors?: Promise<boolean>; withSlot?: unknown; finish: () => void },
  programs: [] as { predecessors?: Promise<boolean>; finish: () => void }[],
  slot: (_signal: AbortSignal, action: () => unknown) => action(),
  check: vi.fn(async (..._args: unknown[]): Promise<unknown> => undefined),
}))
vi.mock('../../../services/chat/ChatPhaseRealtimeService', () => ({ publishChatPhaseRealtimeEvent: ports.phase }))
vi.mock('../../../config/database', () => ({ getDatabase: () => ({}) }))
vi.mock('../tools/executor', () => ({ executeCanonicalAgentTool: vi.fn() }))
vi.mock('../../../onboarding/onboardingChatRuntime', () => ({ checkOnboardingToolCall: async () => null }))
vi.mock('../../../observability/logolytics', () => ({
  recordLogolyticsToolCall: () => {},
  withChatRead: (_scope: unknown, run: () => Promise<string>) => run(),
  beginLogolyticsTurnPhase: (phase: string) => {
    expect(phase).toBe('tools')
    ports.openTools++
    return () => { ports.openTools-- }
  },
}))
vi.mock('../runtime/stepRecovery', () => ({
  extractCoreEngineActionLogId: () => null,
  beginStepRecord: async (step: { toolCallId: string; stepIndex: number }) => {
    ports.steps.push([step.toolCallId, step.stepIndex]); return step.toolCallId
  },
  settleStepRecord: async (step: { stepId: string }) => { ports.log.push('settled ' + step.stepId) },
}))
vi.mock('../sdk/sdkHost', () => ({
  dispatchDirectRead: (_db: unknown, input: { id: string }) => new Promise<string>((resolve, reject) => {
    ports.log.push('read ' + input.id); ports.reads.set(input.id, { resolve, reject })
  }),
  bindDirectReadEvidence: () => ({ grant: 'workspace_read' }),
  // It returns the entries that were replaced since they were read.
  assertTurnEvidenceCurrent: async (...args: unknown[]) => await ports.check(...args) ?? new Map(),
  fourReadSlots: () => ports.slot,
}))
vi.mock('../sdk/chatProgram', () => ({
  CHAT_PROGRAM: 'sara_code_mode',
  runChatProgram: ({ predecessors, withSlot }: { predecessors?: Promise<boolean>; withSlot?: unknown }) => new Promise(resolve => {
    ports.log.push('program')
    ports.program = { predecessors, withSlot, finish: () => resolve({
      receipt: { operation: 'code.run' }, evidence: {}, read: { grant: 'code.run' }, projection: {},
      modelResult: (raw: string) => { ports.log.push('program shown'); return raw },
    }) }
    ports.programs.push(ports.program)
  }),
}))

import { LOST_CALL_NOTE } from '../../../ai-runtime/tools/readsBeforeLostCall'
import { executeBatch, executeOperation } from './operations'
import { executeCanonicalAgentTool } from '../tools/executor'

const active = { assertActive: async () => {}, signal: new AbortController().signal, run: {} } as never
const broker = {
  admit: async (wire: { id: string; name: string; arguments: object }) =>
    wire.name === 'sara_code_mode' ? { ...wire, name: 'code.run' } : { ...wire, name: 'workspace_read' },
  bind: async (call: { id: string }) => ({ id: call.id, runtime: {} }),
  mailPaths: { attach: (_: unknown, result: string) => result },
} as never
const call = (id: string, name = 'workspace_read') => ({ id, name, arguments: {} })
function start() {
  let step = 0
  return executeBatch(active, broker, [call('a'), call('b'), call('p', 'sara_code_mode')], undefined, () => ++step)
}
const tick = () => new Promise(resolve => setTimeout(resolve, 0))
const ok = JSON.stringify({ status: 'success' })
async function released() {
  let value: boolean | undefined
  void ports.program!.predecessors!.then(v => { value = v })
  await tick()
  return value
}

beforeEach(() => {
  ports.openTools = 0
  ports.log.length = ports.steps.length = 0; ports.reads.clear(); ports.program = undefined; ports.programs.length = 0
  ports.check.mockReset().mockResolvedValue(undefined)
})

describe('reads overlapping a following program', () => {
  it('starts the program at once, releases writes after the last check and keeps provider order', async () => {
    let checked!: () => void
    ports.check.mockImplementationOnce(() => new Promise<void>(resolve => { checked = resolve }))
    const batch = start()
    await tick()
    expect([...ports.log].sort()).toEqual(['program', 'read a', 'read b'])
    expect(ports.openTools).toBe(3)
    ports.program!.finish()
    ports.reads.get('b')!.resolve(ok)
    await tick()
    expect(await released()).toBeUndefined()
    ports.reads.get('a')!.resolve(ok)
    await tick()
    expect(ports.openTools).toBe(1)
    // The read returned, but its evidence check and settlement are outstanding.
    expect(await released()).toBeUndefined()
    expect(ports.log).not.toContain('program shown')
    checked()
    const result = await batch
    expect(await released()).toBe(true)
    expect(ports.log).toContain('settled a')
    expect(ports.log.indexOf('program shown')).toBeGreaterThan(ports.log.indexOf('settled a'))
    expect(result.messages.map(message => message.tool_use_id)).toEqual(['a', 'b', 'p'])
    expect(ports.steps.sort((x, y) => x[1] - y[1])).toEqual([['a', 1], ['b', 2], ['p', 3]])
    expect(result.evidence).toHaveLength(3)
    expect(ports.openTools).toBe(0)
  })

  it.each([
    ['returns an error', () => ports.reads.get('a')!.resolve(JSON.stringify({ status: 'error', error_code: 'DENIED' }))],
    ['loses its source grant', () => ports.reads.get('a')!.reject(new Error('SDK_SOURCE_NOT_AUTHORIZED'))],
  ])('releases writes only after every read settled when one %s', async (_, fail) => {
    const batch = start()
    await tick()
    fail()
    await tick()
    // The failed read is settled and withheld. Its sibling is still open, so nothing may be written yet.
    expect(ports.log).toContain('settled a')
    expect(await released()).toBeUndefined()
    ports.reads.get('b')!.resolve(ok)
    await tick()
    expect(await released()).toBe(true)
    ports.program!.finish()
    expect((await batch).messages.map(message => message.status)).toEqual(['error', 'success', 'success'])
  })

  it('keeps a withheld read out of the evidence that later rounds recheck', async () => {
    const batch = start()
    await tick()
    ports.reads.get('a')!.reject(new Error('SDK_SOURCE_NOT_AUTHORIZED'))
    ports.reads.get('b')!.resolve(ok)
    await tick()
    ports.program!.finish()
    const result = await batch
    expect(result.evidence).toHaveLength(2)
    expect(result.messages[0]!.result).toContain('This result was withheld')
  })

  it.each([
    ['only leaves out the refused entry', '', 'success', /1 entry of this page left out/],
    ['says why the whole page is withheld', 'atomic_unit:11111111-1111-4111-8111-111111111111', 'error', /SDK_SOURCE_CHANGED.*Read the page once more/],
  ])('%s, and forgets it as a source', async (_, summary, status, text) => {
    const id = (n: number) => `${n}1111111-1111-4111-8111-111111111111`, unit = (n: number) => 'atomic_unit:' + id(n)
    // 3 was read earlier in the turn, 4 is an event only the refused entry rests on. This read registers 1, 2 and 4.
    const source = (n: number) => ({ entity_id: unit(n), title: 'Entry ' + n })
    const store = { workspaceSources: [source(3)], currentTurnWorkspaceSources: [source(3)] }
    const own = { ...broker as object, bind: async (item: { id: string }) => ({ id: item.id, runtime: {}, referenceStore: store }) } as never
    ports.check.mockRejectedValueOnce(Object.assign(new Error('SDK_SOURCE_NOT_AUTHORIZED'), { entries: new Set([id(1)]) }))
    const batch = executeBatch(active, own, [call('a')], undefined, () => 1)
    await tick()
    for (const list of Object.values(store)) list.push(source(1), source(2), source(4))
    ports.reads.get('a')!.resolve(JSON.stringify({ result: { summary, records: [1, 2].map(n => ({ ref: unit(n), value: 'Text ' + n, ...(n === 1 ? { event: unit(4) } : {}) })), read_adapter_meta: {} } }))
    const { messages: [message] } = await batch
    expect(message).toMatchObject({ status, result: expect.stringMatching(text) })
    expect(message!.result).not.toContain('Text 1')
    for (const list of Object.values(store)) expect(list.map(source => source.title)).toEqual(status === 'success' ? ['Entry 3', 'Entry 2'] : ['Entry 3'])
  })

  it('leaves out one entry after the other when two gates refuse', async () => {
    const id = (n: number) => `${n}1111111-1111-4111-8111-111111111111`
    for (const n of [1, 2]) ports.check.mockRejectedValueOnce(Object.assign(new Error('SDK_SOURCE_NOT_AUTHORIZED'), { entries: new Set([id(n)]) }))
    const batch = executeBatch(active, broker, [call('a')], undefined, () => 1)
    await tick()
    ports.reads.get('a')!.resolve(JSON.stringify({ result: { records: [1, 2, 3].map(n => ({ ref: 'atomic_unit:' + id(n), value: 'Text ' + n })), read_adapter_meta: {} } }))
    const { messages: [message] } = await batch
    expect(message!.status).toBe('success')
    expect(message!.result).toContain('Text 3')
    expect(message!.result).not.toMatch(/Text [12]/)
  })

  it('keeps writes closed when a check throws and reports that error only after the program settled', async () => {
    ports.check.mockRejectedValueOnce(new Error('CHECK_FAILED'))
    const batch = start()
    let done = false
    const outcome = batch.catch((error: Error) => error.message).finally(() => { done = true })
    await tick()
    ports.reads.get('a')!.resolve(ok)
    ports.reads.get('b')!.resolve(ok)
    await tick()
    expect(await released()).toBe(false)
    expect(done).toBe(false)
    ports.program!.finish()
    expect(await outcome).toBe('CHECK_FAILED')
    expect(ports.openTools).toBe(0)
    expect(ports.log).toContain('settled p')
  })

  it('stores a header read that waits for its sender list ahead of the program', async () => {
    const list = { domain: 'email', answer_contract: 'list', read_mode: 'list', order_by: 'newest_first',
      participants: [{ name: 'Alex', role: 'sender' }] }
    let step = 0
    const batch = executeBatch(active, broker, [{ id: 'a', name: 'workspace_read', arguments: list },
      { id: 'h', name: 'mail_latest', arguments: { from: 'Alex', view: 'headers' } }, call('p', 'sara_code_mode')],
    undefined, () => ++step)
    await tick()
    expect([...ports.log].sort()).toEqual(['program', 'read a'])
    ports.program!.finish()
    ports.reads.get('a')!.resolve(ok)
    await tick()
    expect(await released()).toBeUndefined()
    ports.reads.get('h')!.resolve(ok)
    await batch
    expect(await released()).toBe(true)
    expect(ports.steps.sort((x, y) => x[1] - y[1])).toEqual([['a', 1], ['h', 2], ['p', 3]])
  })

  it('runs two reading programs and the reads around them at once, on the same slots', async () => {
    const program = (id: string) => ({ ...call(id, 'sara_code_mode'), arguments: { source: 'return await sara.tasks.list({})' } })
    let step = 0
    const batch = executeBatch(active, broker, [program('p'), call('a'), program('q'), call('b')], undefined, () => ++step)
    await tick()
    expect([...ports.log].sort()).toEqual(['program', 'program', 'read a', 'read b'])
    expect(ports.program!.withSlot).toBe(ports.slot)
    // Should one of them write after all, it waits for the reads and the programs before it, also for the later read.
    const open = [false, false]
    ports.programs.forEach((item, index) => void item.predecessors!.then(() => { open[index] = true }))
    ports.reads.get('a')!.resolve(ok)
    await tick()
    expect(open).toEqual([false, false])
    ports.reads.get('b')!.resolve(ok)
    await tick()
    expect(open).toEqual([true, false])
    for (const item of ports.programs) item.finish()
    const { messages } = await batch
    expect(open).toEqual([true, true])
    expect(messages.map(message => message.tool_use_id)).toEqual(['p', 'a', 'q', 'b'])
    expect(ports.steps.sort((x, y) => x[1] - y[1]).map(([id]) => id)).toEqual(['p', 'a', 'q', 'b'])
  })

  it('stops in the middle of a group: what runs ends first, nothing that waits starts, no write is released', async () => {
    const stop = new AbortController()
    const stopped = { ...active as object, signal: stop.signal, assertActive: async () => { stop.signal.throwIfAborted() } } as never
    let step = 0, done = false
    const batch = executeBatch(stopped, broker, [call('a'), call('b'), call('p', 'sara_code_mode'), call('c', 'task_create')], undefined, () => ++step)
    const outcome = batch.catch((error: Error) => error.message).finally(() => { done = true })
    await tick()
    stop.abort(new Error('STOPPED'))
    ports.reads.get('a')!.resolve(ok)
    await tick()
    expect(done).toBe(false)
    ports.reads.get('b')!.resolve(ok)
    await tick()
    expect(await released()).toBe(false)
    expect(done).toBe(false)
    ports.program!.finish()
    expect(await outcome).toBe('STOPPED')
    expect(ports.steps.map(([id]) => id).sort()).toEqual(['a', 'b', 'p'])
    expect(ports.log.filter(line => line.startsWith('settled'))).toEqual([])
    expect(ports.openTools).toBe(0)
  })

  it('says beside the complete reads that another call did not arrive', async () => {
    let step = 0
    const batch = executeBatch(active, broker, [{ ...call('a'), lostCall: true as const }, call('b')], undefined, () => ++step)
    await tick()
    ports.reads.get('a')!.resolve(ok)
    ports.reads.get('b')!.resolve(ok)
    const { messages } = await batch
    expect(messages.map(message => [message.tool_use_id, message.diagnostic])).toEqual([['a', LOST_CALL_NOTE], ['b', undefined]])
  })
})


it('reports live read phases around a direct connector dispatch in the round', async () => {
  const wire = { id: 'direct', name: 'connected_system_read', arguments: { capability_id: 'sara.web.research' } }
  const bound = {
    admit: async () => wire,
    bind: async () => ({ toolName: wire.name, payload: wire.arguments, tenantId: 't', userId: 'actor',
      runtime: { sessionId: 's', chatTurnId: 'turn', chatThreadId: 'thread', runId: 'run',
        readSurface: 'chat', sourceMessageId: 'message' } }),
  }
  ports.phase.mockClear()
  vi.mocked(executeCanonicalAgentTool).mockResolvedValueOnce(ok)
  const result = await executeOperation(active, bound as never, wire as never, undefined, 1)
  expect(result.message.result).toBe(ok)
  const events = ports.phase.mock.calls.map(([event]) => event)
  expect(events.map(event => event.phase)).toEqual(['started', 'completed'])
  expect(events[0].read).toMatchObject({ number: expect.any(Number), key: 'chat.workspaceRead.web.list' })
  expect(events[1].read).toEqual(events[0].read)
  const call = vi.mocked(executeCanonicalAgentTool).mock.invocationCallOrder.at(-1)!
  expect(ports.phase.mock.invocationCallOrder[0]).toBeLessThan(call)
  expect(ports.phase.mock.invocationCallOrder[1]).toBeGreaterThan(call)
})
