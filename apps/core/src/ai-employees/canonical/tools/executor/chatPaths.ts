// Display paths belong to one authenticated run. They select existing canonical
// reads, never replace the reader's visibility or revision checks.
import type { CanonicalAgentToolReferenceStore } from './references'
import { object } from '../../sdk/returnedPages'
import { knowledgeTime } from '../../runtime/knowledgePresentation'

type Principal = { tenantId: string; userId?: string | null; runtime?: { runId?: string | null } | null }
type Paths = Map<string, string | null>
const turns = new WeakMap<CanonicalAgentToolReferenceStore, Map<string, Paths>>()

function principal(input: Principal) {
  if (input.tenantId && input.userId && input.runtime?.runId)
    return JSON.stringify([input.tenantId, input.userId, input.runtime.runId])
}

function date(value: unknown) {
  return typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value) ? value : undefined
}

// A path names the owner's clock like every other time the model reads. The milliseconds keep it exact.
const zone = ' Vienna'
const local = (at: string) => knowledgeTime(at, true).slice(0, -zone.length)

export function threadPath(record: Record<string, unknown>) {
  const started = date(record.created_at)
  return started && 'Chat ' + local(started) + zone
}

export function messagePath(record: Record<string, unknown>, at: unknown) {
  const thread = threadPath(record)
  const sent = date(at)
  return thread && sent && thread.slice(0, -zone.length) + ' / ' + local(sent) + zone
}

function issuedPaths(store: CanonicalAgentToolReferenceStore, key: string) {
  const scopes = turns.get(store) ?? new Map<string, Paths>()
  turns.set(store, scopes)
  const paths = scopes.get(key) ?? new Map<string, string | null>()
  scopes.set(key, paths)
  function add(label: string | undefined, ref: string) {
    if (!label) return
    const existing = paths.get(label)
    paths.set(label, existing === undefined || existing === ref ? ref : null)
  }
  return { paths, add }
}

/** Only timestamp paths bound by the reader survive a turn. "Previous answer" and
 * "selected answer" always mean the current selection. Never infer paths from prose. */
export function chatPathsForReplay(store: CanonicalAgentToolReferenceStore, input: Principal) {
  const key = principal(input)
  if (key) return issuedPaths(store, key)
}

export function rememberChatPaths(store: CanonicalAgentToolReferenceStore, input: Principal, page: unknown) {
  const key = principal(input)
  if (!key || !object(page) || !object(page.read_adapter_meta) || !object(page.provenance) ||
      !Array.isArray(page.provenance.source_refs) || !Array.isArray(page.records)) return
  const shape = page.read_adapter_meta.query_shape
  if (shape !== 'chat.run_summary' && shape !== 'chat.topic_search' && shape !== 'chat.transcript' &&
      shape !== 'chat.thread_recency' && shape !== 'chat.transcript_count') return
  const bound = new Set(page.provenance.source_refs)
  const { add } = issuedPaths(store, key)
  for (const record of page.records) {
    if (!object(record)) continue
    const thread = shape === 'chat.run_summary' ? record.thread_ref : record.ref
    if (typeof thread !== 'string' || !/^chat_thread:[\da-f-]{36}$/i.test(thread) || !bound.has(thread)) continue
    add(threadPath(record), thread)
    function addMessage(at: unknown, ref: unknown) {
      if (typeof ref === 'string' && /^chat_message:[\da-f-]{36}$/i.test(ref))
        add(messagePath(record, at), thread + '/' + ref)
    }
    if (shape === 'chat.run_summary') {
      if (bound.has(record.question_ref)) addMessage(record.question_at, record.question_ref)
      if (bound.has(record.answer_ref)) {
        addMessage(record.answer_at, record.answer_ref)
        if (typeof record.answer_ref === 'string' && /^chat_message:[\da-f-]{36}$/i.test(record.answer_ref))
          add('run_summary', thread + '/' + record.answer_ref)
      }
    }
    if (shape === 'chat.topic_search') addMessage(record.matched_message_at, record.matched_message_ref)
    else if (shape === 'chat.transcript' && Array.isArray(record.messages)) for (const m of record.messages)
      if (object(m)) addMessage(m.created_at, m.ref)
  }
}

// The generic record_ref format can lead callers to spell an issued
// "Chat <timestamp>" as "chat:<timestamp>", and a program joins a thread and a message without
// the spaces around the slash. Normalize only that prefix and these spaces.
// Never look up a thread by date. Older answers and stored calls spell the same instant
// in UTC, so that spelling still selects the same issued path.
export function bindAnswerPaths(store: CanonicalAgentToolReferenceStore, input: Principal, threadId: string,
  previous?: string | null, selected?: string | null) {
  const key = principal(input)
  if (!key || (!previous && !selected)) return
  const paths: Paths = new Map()
  if (previous) paths.set('previous answer', 'chat_thread:' + threadId + '/chat_message:' + previous)
  if (selected) paths.set('selected answer', 'chat_thread:' + threadId + '/chat_message:' + selected)
  turns.set(store, new Map([[key, paths]]))
}

/** A page without selectors may refer only to the single summary served in this run. */
export function issuedRunSummary(store: CanonicalAgentToolReferenceStore | undefined, input: Principal) {
  const key = principal(input)
  return store && key ? turns.get(store)?.get(key)?.get('run_summary') ?? undefined : undefined
}

export function isChatPath(label: string | undefined | null): label is string {
  return typeof label === 'string' && (label === 'selected answer' || label === 'previous answer' || label.startsWith('Chat ') || label.startsWith('chat:'))
}

/** Said where a path was not issued in this turn. The path of the chat at hand never is, so the reader hears where it stands. */
export const UNKNOWN_CHAT_PATH = 'This path belongs to no chat found in this turn. The chat you are in cannot be opened by a path: it stands in the conversation before the current message. For another chat, search it in this turn and copy the complete path from that result, including its time and zone.'

export function resolveChatPath(store: CanonicalAgentToolReferenceStore, input: Principal, label: string) {
  const key = principal(input)
  if (label === 'selected answer' || label === 'previous answer') return key ? turns.get(store)?.get(key)?.get(label) : undefined
  const path = label.replace(/^chat:/, 'Chat ').replaceAll(zone, '').trim().replace(/\s*\/\s*/g, ' / ')
    .replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z/g, local) + zone
  return key ? turns.get(store)?.get(key)?.get(path) : undefined
}

// A program can select just the title and ref from a recent-thread list.
// Resolve structural fields only. Never infer a path from guest dates, change
// quoted text, or modify the original program result or durable receipt.
export function projectThreadRefs(store: CanonicalAgentToolReferenceStore, input: Principal,
  receipt: object, serialized: string): string {
  if (!serialized.includes('chat_thread:')) return serialized
  const key = principal(input)
  const paths = key && turns.get(store)?.get(key)
  if (!paths) return serialized
  const labels = new Map<string, string>()
  for (const [label, ref] of paths) {
    if (ref && !ref.includes('/') && !label.includes('/')) labels.set(ref, label)
  }
  if (!labels.size) return serialized
  // The model boundary treats every scalar in ref or record_ref as
  // private. Emit a distinct readable field without clobbering guest data.
  return JSON.stringify(receipt, (_, value: unknown) => {
    if (!object(value) || 'readPath' in value || ('ref' in value && 'record_ref' in value)) return value
    const key = 'ref' in value ? 'ref' : 'record_ref'
    const ref = value[key]
    const path = typeof ref === 'string' && labels.get(ref)
    if (!path) return value
    const { [key]: _source, ...rest } = value
    return { ...rest, readPath: path }
  })
}
