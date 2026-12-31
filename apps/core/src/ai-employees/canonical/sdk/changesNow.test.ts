// "Until now" comes from the stored current message time, never from a copied or fresh clock.
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createProgramCursors, createSdkHost } from './sdkHost'
import { codeModeSafetyProfile } from './sdkSurface'
import { resolveNowInReads } from './chatReads'

const state = vi.hoisted(() => ({ tools: [] as string[], requests: [] as Array<{ payload: any; tenantId: string; userId?: string }>,
  pages: [] as unknown[] }))

// Only the run pin, membership, preferences and the native reader are replaced.
vi.mock('../start/previousRecords', async original => ({ ...await original<object>(),
  readableRecords: async (_db: unknown, _key: unknown, refs: readonly string[]) => new Map(refs.map(ref => [ref, undefined])) }))
vi.mock('../tools/executor/capabilityTools', async importOriginal => ({
  ...await importOriginal<object>(),
  loadPinnedRunToolSurface: async () => ({ status: 'pinned', availableToolKeys: state.tools, sourceType: 'chat', codeRunAllowed: true }),
  assertCurrentChatSdkRun: async () => {},
}))
vi.mock('../runtime/tool-execution/canonicalToolDispatch', async importOriginal => ({
  ...await importOriginal<object>(),
  dispatchCanonicalNativeTool: async (_adapter: unknown, input: any) => {
    state.requests.push(input)
    return JSON.stringify(state.pages.shift())
  },
}))
vi.mock('../../../services/TenantAccessService', async importOriginal => ({
  ...await importOriginal<object>(),
  TenantAccessService: class {
    async resolveTenantContextFresh() { return { memberships: [{ tenant_id: 'tenant', role: 'user' }] } }
  },
}))
vi.mock('../promptContext', async importOriginal => ({
  ...await importOriginal<object>(),
  loadCanonicalPromptPreferences: async () => ({ settings_time_zone: 'Europe/Vienna' }),
}))

const more = { records: [], complete: false, nextCursor: 'broker-position' }
const rest = { records: [], complete: true }

function host(sentAt: string | undefined, cursors = createProgramCursors()) {
  return createSdkHost({ db: {} as never, input: { tenantId: 'tenant', userId: 'user', agentId: 'agent', toolName: 'get_my_capabilities',
    payload: {}, runtime: { sessionId: 'session', runId: 'run', chatThreadId: 'thread', chatSourceSentAt: sentAt } } as never },
  { executeTool: async () => '' }, { profile: codeModeSafetyProfile, chatCodeRun: true, cursors })
}
const signal = new AbortController().signal
const viennaClock = (instant: string) => new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Vienna', hour: '2-digit',
  minute: '2-digit', second: '2-digit', hourCycle: 'h23' }).format(new Date(instant))

describe('Chat SDK change digest through now', () => {
  beforeEach(() => {
    state.tools = ['calculate', 'get_my_capabilities', 'workspace_read']
    state.requests.length = 0
    state.pages.length = 0
  })

  it.each([
    ['winter', '2026-12-24T11:47:58.150Z', '12:47:58'],
    ['summer', '2026-07-24T11:47:58.150Z', '13:47:58'],
  ])('ends at the exact UTC message instant in %s and keeps it on continuation', async (_season, sentAt, local) => {
    const cursors = createProgramCursors()
    const args = { from: '2026-07-01T00:00:00+02:00', to: 'now', stores: ['development'] }
    state.pages.push(more, rest)
    await (await host(sentAt, cursors)).call('knowledge.changes', args, signal)
    // A later program of the same turn gets a new host with the same stored message time.
    // "previous" only resolves when the selectors, including the end, are unchanged.
    await (await host(sentAt, cursors)).call('knowledge.changes', { ...args, nextCursor: 'previous' }, signal)

    const range = { from: args.from, to: sentAt }
    expect(state.requests.map(request => request.payload.date_range)).toEqual([range, range])
    expect(state.requests.map(request => request.payload.page)).toEqual([undefined, 'next'])
    expect(state.requests.map(request => [request.tenantId, request.userId])).toEqual([['tenant', 'user'], ['tenant', 'user']])
    expect(viennaClock(state.requests[0]!.payload.date_range.to)).toBe(local)
    expect(args.to).toBe('now')
  })

  it('passes the requested page size to the same reader', async () => {
    state.pages.push(rest)
    await (await host('2026-12-24T11:47:58.150Z')).call('knowledge.changes', { from: '2026-12-01T00:00:00+01:00', to: 'now', count: 10 }, signal)
    expect(state.requests[0]!.payload).toMatchObject({ read_mode: 'changes_digest', count: 10 })
  })

  it('leaves an earlier explicit interval unchanged across its continuation', async () => {
    const args = { from: '2026-03-01T00:00:00+01:00', to: '2026-03-02T00:00:00+01:00' }
    const sdk = await host('2026-12-24T11:47:58.150Z')
    state.pages.push(more, rest)
    const first = await sdk.call('knowledge.changes', args, signal) as { nextCursor: string }
    await sdk.call('knowledge.changes', { ...args, nextCursor: first.nextCursor }, signal)
    expect(state.requests.map(request => request.payload.date_range)).toEqual([args, args])
  })

  it('resolves the same word in every time window of a direct read and of a read inside a program', async () => {
    const sentAt = '2026-12-24T11:47:58.150Z', from = '2026-12-20T00:00:00+01:00'
    const digest = { domain: 'current_state', read_mode: 'changes_digest', answer_contract: 'list', date_range: { from, to: 'now' } }
    const range = { domain: 'calendar', read_mode: 'range', answer_contract: 'list', time_range: { start: 'now', end: '2026-12-31T00:00:00+01:00' } }
    const due = { domain: 'task', read_mode: 'due_scan', answer_contract: 'list', due_range: { direction: 'window', from, to: 'now' } }
    const { reads } = resolveNowInReads({ reads: [digest, range, due], status_message: 'now' }, sentAt) as { reads: any[] }
    expect(reads.map(read => read.date_range ?? read.time_range ?? read.due_range)).toEqual([
      { from, to: sentAt }, { start: sentAt, end: range.time_range.end }, { direction: 'window', from, to: sentAt }])
    const sdk = await host(sentAt)
    expect(sdk.prepareReadArguments('workspace_read', { read: digest })).toEqual({ read: reads[0] })
    expect(sdk.prepareReadArguments('workspace_read', { ...digest, nextCursor: 'previous' })).toEqual({ read: reads[0], nextCursor: 'previous' })
  })

  it('invents no time and grants no read without the pinned tool', async () => {
    const args = { from: '2026-12-01T00:00:00+01:00', to: 'now' }
    await expect((await host(undefined)).call('knowledge.changes', args, signal)).rejects.toThrow('SDK_MESSAGE_TIME_UNAVAILABLE')
    const sdk = await host('2026-12-24T11:47:58.150Z')
    state.tools = ['calculate', 'get_my_capabilities']
    await expect(sdk.call('knowledge.changes', args, signal)).rejects.toThrow('SDK_PROOF_PIN_MISSING')
    expect(state.requests).toEqual([])
  })
})
