// execute operation=data.change: the one form to create or change a contact, company, project, task, note or
// custom record. The admission of the previous chat loop decides, with the same reads, versions, sources and rights.
import type { ChatMessage, NativeToolCall } from '../../../ai-runtime/messages/chatTurnTypes'
import type { CanonicalAgentExecutorInput } from '../tools/executor'
import { executeCanonicalAgentTool } from '../tools/executor'
import { admitChatRecordChangeCalls, hasChatRecordChangeContract } from '../runtime/chatRecordChangeRuntime'
import { recordFieldKinds, UNHELD_SOURCE } from '../runtime/dataChangeHandles'
import { findCanonicalAgentToolRegistryEntry } from '../tools/registry'
import { readRecordsSeenInChat, recordsClosedToChat } from '../../../db/operations/chatSeenRecords'
import { readForChange } from './readForChange'
import type { RecordHandles } from '../session/recordHandles'

type Admission = Parameters<typeof admitChatRecordChangeCalls>[1]
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
const reference = /^(?:reference|source_ref|record_ref)$|_ids?$/
const id = /^(?:([a-z_]+):)?([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i

export function isRecordChange(call: NativeToolCall) {
  return call.name === 'execute' && call.arguments.operation === 'data.change' && !call.validationError
}

export function createRecordChanges(input: Pick<Admission, 'db' | 'tenantId' | 'agentId' | 'userId' | 'authorizedTools' | 'timeZone'> & {
  executeOffered: boolean
  loadedTools: () => readonly string[]
  referenceStore: NonNullable<CanonicalAgentExecutorInput['referenceStore']>
  runtime: (toolCallId: string | null) => CanonicalAgentExecutorInput['runtime']
  open: RecordHandles['resolve']
  /** The broker session of the turn. A read without one closes or replaces it. */
  brokerSession: () => Promise<string>
  signal: AbortSignal
}) {
  const state: Admission['state'] = { chatToolWireCalls: new Map(), messages: [], messageCompactionMetadata: new WeakMap(),
    referenceStore: input.referenceStore }

  const bindings = (record: string) => [...input.referenceStore.recordChangeReferences?.values() ?? []]
    .filter(item => !item.stale && item.id.toLowerCase() === record)

  /** SARA names a record by its heading number, its short word or the reference of a read. The admission knows it by
   * the handle this run issued when it read the record. `unread` collects the records that have none, `bound` the others. */
  function issued(value: unknown, unread?: Map<string, string>, bound?: Set<string>, key = '', entity = ''): unknown {
    if (Array.isArray(value)) return value.map(item => issued(item, unread, bound, key, entity))
    if (object(value)) return Object.fromEntries(Object.entries(value).map(([name, item]) =>
      [name, issued(item, unread, bound, name, typeof value.entity === 'string' ? value.entity : entity)]))
    if (typeof value !== 'string' || !reference.test(key)) return value
    const [, prefix, known] = id.exec(input.open({ record_ref: value }).record_ref.trim()) ?? []
    if (!known) {
      // A plain name is matched by the admission. Only a contact this turn has just created still lacks its version.
      const named = /^contact/.test(entity) && key === 'reference' ? [...input.referenceStore.recordChangeReferences?.values() ?? []]
        .filter(item => !item.stale && item.kind === 'contact' && item.names?.some(name => name.trim().toLowerCase() === value.trim().toLowerCase())) : []
      if (named.length && !named.some(item => item.read)) for (const item of named) unread?.set(item.id.toLowerCase(), 'contact')
      if (bound) for (const item of input.referenceStore.recordChangeReferences?.values() ?? [])
        if (!item.stale && item.names?.some(name => name.trim().toLowerCase() === value.trim().toLowerCase())) bound.add(item.kind + ':' + item.id.toLowerCase())
      return value
    }
    if (key === 'source_ref' && prefix && UNHELD_SOURCE.test(prefix + ':' + known)) return prefix + ':' + known
    const held = bindings(known.toLowerCase()), read = held.find(item => item.read)
    for (const item of held) bound?.add(item.kind + ':' + known.toLowerCase())
    const kind = prefix ?? (key === 'reference' ? entity : recordFieldKinds[key])
    // The receipt of a new contact names it, but only a read brings the version its change needs.
    if (kind && !read && (!held.length || held[0]!.kind === 'contact'))
      unread?.set(known.toLowerCase(), kind === 'person' || kind === 'contact_company' ? 'contact' : kind)
    return (read ?? held[0])?.handle ?? value
  }

  /** What an earlier turn showed is read again by the server, with the rights of the person who asks. A record the
   * chat never showed stays without a handle, so the admission refuses it. */
  async function readShown(change: unknown, toolCallId: string) {
    const unread = new Map<string, string>(), bound = new Set<string>()
    issued(change, unread, bound)
    // Closed since SARA read it in this turn. Not every writer asks again (a project, a note), so its handle ends here.
    if (bound.size && input.userId) for (const ref of await recordsClosedToChat(input.db as never, { tenantId: input.tenantId, actorId: input.userId }, [...bound]))
      for (const item of bindings(ref.slice(ref.indexOf(':') + 1))) item.stale = true
    const runtime = input.runtime(toolCallId)
    if (!unread.size || !input.userId || !runtime?.chatThreadId || !runtime.chatTurnId) return
    const chat = { tenantId: input.tenantId, actorId: input.userId, agentId: input.agentId,
      threadId: runtime.chatThreadId, turnId: runtime.chatTurnId }
    const shown = await readRecordsSeenInChat(input.db as never, chat, [...unread.keys()],
      tool => findCanonicalAgentToolRegistryEntry(tool)?.metadata.side_effects !== true)
    // Closed to AI, deleted or private to somebody else since: as unknown as a record the chat never showed.
    const closed = await recordsClosedToChat(input.db as never, chat, [...unread].map(([record, kind]) => kind + ':' + record))
    // Her own change one step before shows the record too. What somebody else changed since then is refused by the
    // version she has seen (writeVersions.ts), not by this read.
    const written = (record: string) => bindings(record).some(item => !item.read && item.runId === runtime.runId)
    const open = [...unread].filter(([record, kind]) => (shown.has(record) || written(record)) && !closed.has(kind + ':' + record))
    if (!open.length) return
    const reader = { tenantId: input.tenantId, agentId: input.agentId, userId: input.userId, referenceStore: input.referenceStore, toolName: 'workspace_read',
      payload: {}, runtime: { ...runtime, toolBrokerSessionId: await input.brokerSession() } } as unknown as CanonicalAgentExecutorInput
    for (const [record, kind] of open) await readForChange(reader, input.db as never, input.signal, kind, record)
  }

  return {
    /** The results as the executor returned them. A source or version is proven by these, never by the text SARA reads. */
    remember(results: readonly { tool: string; payload: unknown; result: string; status: string }[]) {
      const message: ChatMessage = { role: 'user', content: JSON.stringify({ type: 'tool_results',
        tool_results: results.map(({ tool, payload, result, status }) => ({ tool, payload, result, status })) }) }
      state.messages.push(message)
      state.messageCompactionMetadata.set(message, { provenance: 'structured_tool_result' } as never)
    },
    /** One change can need two commands of the executor. Each keeps its own durable step. */
    async admit(wire: NativeToolCall): Promise<NativeToolCall[]> {
      let change = wire.arguments.arguments
      if (typeof change === 'string') { try { change = JSON.parse(change) } catch { /* The admission names the error. */ } }
      await readShown(change, wire.id)
      return admitChatRecordChangeCalls([{ ...wire, arguments: { ...wire.arguments, arguments: issued(change) } }], {
        state, db: input.db, tenantId: input.tenantId, agentId: input.agentId, userId: input.userId,
        authorizedTools: input.authorizedTools, loadedTools: input.loadedTools(), executeOffered: input.executeOffered,
        recordOperationsOnly: true, timeZone: input.timeZone,
        sourceAdapter: { executeTool: request => executeCanonicalAgentTool(request, input.db as never) },
        buildExecutorRuntime: input.runtime,
      })
    },
    contract: (toolCallId: string) => hasChatRecordChangeContract(state, toolCallId),
  }
}
