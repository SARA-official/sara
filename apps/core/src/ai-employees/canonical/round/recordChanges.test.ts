import { expect, it, vi } from 'vitest'
import type { CanonicalAgentExecutorInput } from '../tools/executor'
import { createRecordHandles } from '../session/recordHandles'

const admit = vi.hoisted(() => vi.fn(async (calls: unknown[]) => calls))
vi.mock('../tools/executor', () => ({ executeCanonicalAgentTool: vi.fn() }))
vi.mock('../runtime/chatRecordChangeRuntime', () => ({ admitChatRecordChangeCalls: admit, hasChatRecordChangeContract: () => false }))
const shown = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => new Map<string, Date>()))
const readForChange = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => {}))
const closed = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => new Set<string>()))
vi.mock('../../../db/operations/chatSeenRecords', () => ({ readRecordsSeenInChat: shown, recordsClosedToChat: closed }))
vi.mock('./readForChange', () => ({ readForChange }))
vi.mock('../tools/registry', () => ({ findCanonicalAgentToolRegistryEntry: () => undefined }))
import { createRecordChanges } from './recordChanges'

const [read, written, unread] = ['1', '2', '3'].map(n => `d716580e-27e2-5a6a-a768-ca91fee6793${n}`) as [string, string, string]

it('names a record by the handle its read issued, however the model wrote it, and leaves the rest to the admission', async () => {
  const bound = (handle: string, id: string, extra = {}) => [handle, { handle, id, read: true, ...extra }] as const
  const store = { recordChangeReferences: new Map([bound('record_company_1', read), bound('record_company_2', read, { read: false }),
    bound('record_contact_3', written, { stale: true })]) } as unknown as NonNullable<CanonicalAgentExecutorInput['referenceStore']>
  const handles = createRecordHandles(position => position === 4 ? 'company:' + read : undefined)
  const label = handles.label('company:' + read)
  const changes = createRecordChanges({ db: {} as never, tenantId: 't', agentId: 'a', userId: 'u', authorizedTools: [], executeOffered: true,
    loadedTools: () => [], referenceStore: store, runtime: () => ({ runId: 'r', chatThreadId: 'h', chatTurnId: 'n' }) as never, open: handles.resolve,
    brokerSession: async () => 'session of the turn', signal: new AbortController().signal })
  const named = async (change: unknown) => {
    await changes.admit({ id: 'c', name: 'execute', arguments: { operation: 'data.change', arguments: change } })
    return (admit.mock.lastCall![0] as { arguments: { arguments: Record<string, any> } }[])[0]!.arguments.arguments
  }
  for (const reference of ['[4]', label, 'company:' + read, read]) expect((await named({ entity: 'company', reference, fields: {} })).reference).toBe('record_company_1')
  // Not read in this run, outdated since, or a plain name: the admission sees what the model wrote.
  for (const reference of ['company:' + unread, 'contact:' + written, 'TEST Zitronenhof', '[9]']) expect((await named({ entity: 'company', reference, fields: {} })).reference).toBe(reference)
  // Text stays text, also when it looks like a reference.
  expect(await named(JSON.stringify({ entity: 'contact', fields: { company_id: '[4]', notes: '[4]', name: 'company:' + read } })))
    .toEqual({ entity: 'contact', fields: { company_id: 'record_company_1', notes: '[4]', name: 'company:' + read } })
  // Nothing above was shown by an earlier turn, so the server read none of it.
  expect(readForChange).not.toHaveBeenCalled()
  shown.mockResolvedValue(new Map([[unread, new Date()]]))
  // Closed since: as if the chat had never shown it.
  closed.mockResolvedValueOnce(new Set(['company:' + unread]))
  expect((await named({ entity: 'company', reference: 'company:' + unread, fields: {} })).reference).toBe('company:' + unread)
  expect(readForChange).not.toHaveBeenCalled()
  readForChange.mockImplementation(async (_input, _db, _signal, kind, id) => { store.recordChangeReferences!.set('record_company_9', { handle: 'record_company_9', id, kind, read: true } as never) })
  expect((await named({ entity: 'company', reference: 'company:' + unread, fields: { contact_id: written } })))
    .toEqual({ entity: 'company', reference: 'record_company_9', fields: { contact_id: written } })
  expect(readForChange.mock.calls.map(([request, , , kind, id]) => [(request as CanonicalAgentExecutorInput).runtime?.toolBrokerSessionId, kind, id])).toEqual([['session of the turn', 'company', unread]])
  expect(shown.mock.lastCall![2]).toEqual([unread, written])
})
