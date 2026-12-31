// The runtime lock for program writes, through the real host and QuickJS sandbox.
import { beforeEach, describe, expect, it, vi } from 'vitest'

const ports = vi.hoisted(() => ({ pin: vi.fn(), dispatch: vi.fn(), begin: vi.fn(), settle: vi.fn() }))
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
  return { ...actual, requireSdkRunPin: ports.pin, requireCodeModeSafetyRunPin: async () => {},
    loadSdkSurface: async (_: unknown, options: object) => actual.buildSdkSurface(
      (await ports.pin()).availableToolKeys, 'chat', undefined, options) }
})
vi.mock('../runtime/stepRecovery', () => ({ beginStepRecord: ports.begin, settleStepRecord: ports.settle }))
vi.mock('../runtime/tool-execution/canonicalToolDispatch', () => ({ dispatchCanonicalNativeTool: ports.dispatch }))
vi.mock('../../../playground/javascriptContract', async original => {
  const actual = await original<typeof import('../../../playground/javascriptContract')>()
  return { ...actual, playgroundJavaScriptLimits: { ...actual.playgroundJavaScriptLimits, wallMs: 4000 } }
})
vi.mock('../promptContext', async original => ({
  ...await original<object>(), loadCanonicalPromptPreferences: async () => ({}),
}))

import { executePlaygroundJavaScript } from '../../../playground/javascript'
import { createChatCodeModeSdkHost } from './sdkHost'
import { runChatProgram } from './chatProgram'

const pinned = ['calculate', 'get_my_capabilities', 'workspace_read', 'knowledge_remember']
const parent = { select: () => parent, where: () => parent, executeTakeFirst: async () => ({ step_index: 1 }) }
const context = () => ({
  db: { selectFrom: () => parent } as never,
  input: { tenantId: 't', userId: 'u', agentId: 'a', payload: {}, toolName: 'code.run', runtime: {
    sessionId: 's', runId: 'r', stepId: 'step', toolCallId: 'call', chatThreadId: 'thread', chatTurnId: 'turn',
    sourceMessageId: 'message', runLeaseOwner: 'o', runLeaseGeneration: 1, routineStateExecuteAdmitted: true,
  } } as never,
})
function gate() {
  let open!: (value: boolean) => void
  const predecessors = new Promise<boolean>(resolve => { open = resolve })
  return { open, predecessors }
}
const host = (predecessors?: Promise<boolean>) =>
  createChatCodeModeSdkHost(context(), { executeTool: vi.fn() }, undefined, predecessors)
const write = (sdk: Awaited<ReturnType<typeof host>>, signal = new AbortController().signal) =>
  sdk.call('knowledge_remember', {}, signal)
const pause = () => new Promise(resolve => setTimeout(resolve, 20))
const program = (source: string, predecessors: Promise<boolean>, mayWrite?: () => Promise<boolean>) => {
  const { db, input } = context() as { db: never; input: Record<string, unknown> }
  return runChatProgram({ db, input: { ...input, payload: { source } } as never, executeTool: vi.fn(), predecessors, mayWrite })
}

beforeEach(() => {
  ports.pin.mockReset().mockResolvedValue({ status: 'pinned', sourceType: 'chat', codeRunAllowed: true,
    availableToolKeys: pinned, loadedToolKeys: pinned })
  ports.begin.mockReset().mockResolvedValue('nested')
  ports.settle.mockReset().mockResolvedValue('nested')
  ports.dispatch.mockReset().mockResolvedValue(JSON.stringify({ status: 'success' }))
})

describe('program writes behind earlier reads', () => {
  it('prepares nothing until the reads succeeded', async () => {
    const { open, predecessors } = gate()
    const sdk = await host(predecessors)
    ports.pin.mockClear()
    const writes = [write(sdk), write(sdk)]
    await pause()
    for (const port of [ports.pin, ports.begin, ports.dispatch]) expect(port).not.toHaveBeenCalled()
    open(true)
    await Promise.all(writes)
    expect(ports.dispatch).toHaveBeenCalledTimes(2)
    expect(ports.begin.mock.calls.map(([step]) => step.toolCallId)).toEqual(['call:sdk:1', 'call:sdk:2'])
    // The executor may then only answer in the schema's own words.
    expect(ports.dispatch.mock.calls.every(([, input]) => input.runtime.calledByProgram === true)).toBe(true)
  })

  it.each([['a failed read', Promise.resolve(false)], ['an unknown outcome', Promise.resolve(undefined as never)]])(
    'never writes after %s', async (_, predecessors) => {
      const sdk = await host(predecessors)
      await expect(write(sdk)).rejects.toThrow('SDK_WRITE_NOT_STARTED')
      expect(ports.begin).not.toHaveBeenCalled()
      expect(ports.dispatch).not.toHaveBeenCalled()
      expect(sdk.writes().held).toEqual(['knowledge_remember'])
    })

  it('never writes after the program was aborted while waiting', async () => {
    const { open, predecessors } = gate()
    const sdk = await host(predecessors)
    const abort = new AbortController()
    const pending = expect(write(sdk, abort.signal)).rejects.toThrow('stop')
    abort.abort(new Error('stop'))
    await pending
    open(true)
    await pause()
    expect(ports.begin).not.toHaveBeenCalled()
  })

  it('holds a write from a computed operation name inside the sandbox', async () => {
    const { open, predecessors } = gate()
    const run = program('const name = ["knowledge", "remember"].join("_"); return await sara[name]({});', predecessors)
    await new Promise(resolve => setTimeout(resolve, 1500))
    expect(ports.dispatch).not.toHaveBeenCalled()
    open(true)
    const done = await run
    expect(ports.dispatch).toHaveBeenCalledTimes(1)
    expect(done.receipt).not.toHaveProperty('error_code')
  })

  it.each([true, false])('writes only under the rules it was written under (unchanged: %s)', async unchanged => {
    const mayWrite = vi.fn(async () => unchanged)
    const done = await program('const [, page] = await Promise.allSettled([sara.knowledge_remember({}), ' +
      'sara.get_my_capabilities({})]); return page.value;', Promise.resolve(true), mayWrite)
    // Asked for the write only, not for the read beside it.
    expect(mayWrite).toHaveBeenCalledOnce()
    expect(ports.dispatch).toHaveBeenCalledTimes(unchanged ? 1 : 0)
    if (unchanged) return expect(done.receipt).not.toHaveProperty('error_code')
    expect(done.receipt).toMatchObject({ error_code: 'SDK_WRITE_NOT_STARTED', message: expect.stringContaining('a rule or preference changed') })
    const text = (done.projection as { recoverProgram: () => string }).recoverProgram()
    expect(text).toContain('NOT WRITTEN: knowledge_remember. Nothing was saved, because a rule or preference changed')
    expect(text).toContain('SDK catalogue')
  })

  it.each([['success', 'WRITTEN: knowledge_remember (write 1 of the program). Do not repeat it.'],
    ['error', 'NO CONFIRMED OUTCOME: knowledge_remember (write 1 of the program).']])(
    'names what was already written when the rules change between two writes (first one: %s)', async (status, said) => {
    const mayWrite = vi.fn(async () => false).mockResolvedValueOnce(true)
    ports.dispatch.mockResolvedValue(JSON.stringify({ status, ...(status === 'error' ? { error_code: 'UNAVAILABLE' } : {}) }))
    const done = await program('await sara.knowledge_remember({}); const [, page] = await Promise.allSettled([sara.knowledge_remember({}), ' +
      'sara.get_my_capabilities({})]); return page.value;', Promise.resolve(true), mayWrite)
    expect(ports.dispatch).toHaveBeenCalledOnce()
    for (const text of [(done.receipt as { message: string }).message, (done.projection as { recoverProgram: () => string }).recoverProgram()]) {
      expect(text).toContain('NOT WRITTEN: knowledge_remember (write 2 of the program), because a rule or preference changed')
      expect(text).toContain(said)
      expect(text).not.toContain('Nothing was saved')
    }
  })

  it('reports a held-back write even when the program catches it', async () => {
    const done = await program('await Promise.allSettled([sara.knowledge_remember({})]); return "saved";',
      Promise.resolve(false))
    expect(ports.dispatch).not.toHaveBeenCalled()
    expect(done.receipt).toMatchObject({ error_code: 'SDK_WRITE_NOT_STARTED',
      delivery_coverage: { complete_for_request: false }, result: { reasons: ['write_not_started'] } })
  })

  it('shows the held-back write together with the page although the program caught the rejection', async () => {
    const done = await program('const [, page] = await Promise.allSettled([sara.knowledge_remember({}), ' +
      'sara.get_my_capabilities({})]); return page.value;', Promise.resolve(false))
    expect(done.receipt).toMatchObject({ error_code: 'SDK_WRITE_NOT_STARTED' })
    const text = (done.projection as { recoverProgram: () => string }).recoverProgram()
    expect(text).toContain('NOT WRITTEN: knowledge_remember')
    expect(text).toContain('SDK catalogue')
  })

  it('does not count the wait for earlier reads as program time', async () => {
    const { open, predecessors } = gate()
    const sdk = await host(predecessors)
    const run = executePlaygroundJavaScript('return await sara.knowledge_remember({});', sdk)
    // Longer than the whole wall of this test run.
    await new Promise(resolve => setTimeout(resolve, 4500))
    open(true)
    expect(await run).toMatchObject({ incomplete: false, result: { status: 'success' } })
  }, 20_000)
})

it('attributes parallel direct, SDK mail and workspace reads to server steps, excluding writes', async () => {
  const { mkdtemp, rm } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const directory = await mkdtemp(tmpdir() + '/sara-sdk-read-')
  vi.resetModules()
  vi.stubEnv('LOGOLYTICS_ROOT', directory)
  try {
    const { summarizeLogolyticsChatTurn, currentChatRead } = await import('../../../observability/logolytics')
    const { createChatCodeModeSdkHost, dispatchDirectRead } = await import('./sdkHost')
    const { input, db } = context()
    const signal = new AbortController().signal
    const observed = new Map<string, string | undefined>()
    await summarizeLogolyticsChatTurn({ tenantId: '00000000-0000-4000-8000-000000000001',
      turnId: '00000000-0000-4000-8000-000000000002', workerBuild: 'test', claimReceivedAtMs: 1, queueMs: 0 }, async () => {
      const sdk = await createChatCodeModeSdkHost({ db, input }, { executeTool: vi.fn() })
      ports.dispatch.mockImplementation(async (_, request) => {
        await Promise.resolve()
        observed.set(request.payload.domain ?? request.toolName, currentChatRead()?.readId)
        return JSON.stringify({ status: 'success', records: [], complete: true })
      })
      const bound: Parameters<typeof dispatchDirectRead>[1] = input
      const direct = (id: string) => dispatchDirectRead(db, { ...bound, toolName: 'workspace_read',
        runtime: { ...bound.runtime!, stepId: id, toolCallId: 'guest' }, payload: { readId: 'guest' },
      }, signal, async () => {
        await Promise.resolve()
        observed.set(id, currentChatRead()?.readId)
        return '{}'
      })
      await Promise.all([direct('one'), direct('two'), sdk.call('mail.latest', { from: 'Alex' }, signal),
        sdk.call('workspace_read', { read: { domain: 'my_background_work', read_mode: 'reports', answer_contract: 'list' } }, signal),
        write(sdk)])
      expect(currentChatRead()).toBeUndefined()
    })
    expect(Object.fromEntries(observed)).toStrictEqual({
      one: 'one', two: 'two', email: 'step.1', my_background_work: 'step.2', knowledge_remember: undefined,
    })
  } finally {
    vi.unstubAllEnvs()
    vi.resetModules()
    await rm(directory, { recursive: true, force: true })
  }
})
