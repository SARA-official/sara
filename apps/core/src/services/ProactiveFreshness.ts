import * as agentSessionRepository from '../db/repositories/agentSession'
import { getProactiveMessageTimestamp } from '../db/repositories/emailMessage'
import { sql, type Kysely } from 'kysely'
import type { Database } from '../config/database'
import type { CanonicalAgentExecutorInput } from '../ai-employees/canonical/tools/executor/shared'
import type { CanonicalAgentToolReferenceStore } from '../ai-employees/canonical/tools/executor/references'
import { metadataMap } from '../ai-employees/canonical/tools/metadata'
import { readProactiveOperationBindings } from './ProactivePolicy'

type ObjectKind = 'task' | 'email_message' | 'email_thread' | 'contact' | 'company' | 'calendar_event'
export interface ProactiveObjectRef { kind: ObjectKind; id: string; source_ref: string }
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
function decoded(value: unknown): Record<string, unknown> {
  if (typeof value === 'string') { try { return object(JSON.parse(value)) } catch { return {} } }
  return object(value)
}
function resultOf(value: unknown): Record<string, unknown> {
  const row = decoded(value)
  return Object.hasOwn(row, 'tool_result') ? decoded(row.tool_result) : row
}
// PostgreSQL can change an object within one millisecond. Preserve its six fractional digits;
// Date parsing alone would silently admit a newer source in that same millisecond.
function micros(value: unknown): bigint | null {
  if (typeof value !== 'string') return null
  const milliseconds = Date.parse(value)
  if (!Number.isFinite(milliseconds)) return null
  const fraction = /\.(\d+)(?:Z|[+-]\d)/.exec(value)?.[1] ?? ''
  return BigInt(milliseconds) * 1000n + BigInt(fraction.slice(3, 6).padEnd(3, '0'))
}
const pgUtc = (column: string) => sql<string>`to_char(${sql.ref(column)} AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`

/** Exact typed identifiers only: prose, mailbox addresses and injected Chat routing are not targets. */
export function extractProactiveObjectRefs(
  payload: unknown, referenceStore?: CanonicalAgentToolReferenceStore, toolName = ''
): ProactiveObjectRef[] {
  const refs = new Map<string, ProactiveObjectRef>()
  const add = (kind: string, value: unknown) => {
    if (kind === 'person') kind = 'contact'
    if (!['task', 'email_message', 'email_thread', 'contact', 'company', 'calendar_event'].includes(kind) ||
      typeof value !== 'string' || !uuid.test(value)) return
    const id = value.toLowerCase(), source_ref = `${kind}:${id}`
    refs.set(source_ref, { kind: kind as ObjectKind, id, source_ref })
  }
  const typed = (value: unknown) => {
    if (typeof value !== 'string') return
    const [kind, id, extra] = value.split(':')
    if (!extra) add(kind!, id)
  }
  const fields: Record<string, ObjectKind> = {
    task_id: 'task', parent_task_id: 'task', dependency_task_id: 'task',
    contact_id: 'contact', target_contact_id: 'contact', accepted_contact_id: 'contact', person_id: 'contact', company_id: 'company',
    email_message_id: 'email_message', reply_message_id: 'email_message',
    email_thread_id: 'email_thread', event_id: 'calendar_event', calendar_event_id: 'calendar_event',
  }
  const plural: Record<string, ObjectKind> = { task_ids: 'task', source_contact_ids: 'contact' }
  const visit = (value: unknown) => {
    if (Array.isArray(value)) { for (const item of value) visit(item); return }
    for (const [key, item] of Object.entries(object(value))) {
      if (fields[key]) add(fields[key]!, item)
      else if (plural[key] && Array.isArray(item)) { for (const id of item) add(plural[key]!, id) }
      else if (key === 'thread_id' && /^(email_|outbound_)/.test(toolName)) add('email_thread', item)
      else if (key === 'thread_ids' && /^(email_|outbound_)/.test(toolName) && Array.isArray(item)) { for (const id of item) add('email_thread', id) }
      else if (key === 'message_id' && /^email_/.test(toolName)) add('email_message', item)
      else if (key === 'event_ref') {
        typed(item)
        if (typeof item === 'string') add('calendar_event', referenceStore?.calendarEventIdsByRef.get(item))
      } else if (['record_ref', 'source_ref', 'thread_ref', 'ref'].includes(key)) typed(item)
      else if (['source_refs', 'record_refs', 'evidence_refs'].includes(key) && Array.isArray(item)) {
        for (const ref of item) typed(ref)
      } else if (item && typeof item === 'object') visit(item)
    }
  }
  visit(payload)
  return [...refs.values()]
}

interface HistoryStep {
  id: string; tool_key: string; result_status: string | null; result_json: unknown
  created_at: Date | string; started_at: Date | string | null; completed_at: Date | string | null
}
interface CurrentObject extends ProactiveObjectRef { changed_at: string; label: string }

class SourceUnavailable extends Error {
  constructor(readonly sourceRef: string) { super('PROACTIVE_FRESHNESS_SOURCE_UNAVAILABLE') }
}

async function mailTimestamp(db: Kysely<Database>, tenantId: string, id: string): Promise<string> {
  const at = await getProactiveMessageTimestamp(db, tenantId, id)
  if (!at || micros(at) === null) throw new SourceUnavailable(`email_message:${id}`)
  return at
}

/** A successful request is not a read: only provenance-bound returned records establish it. */
function readReferences(step: HistoryStep, referenceStore?: CanonicalAgentToolReferenceStore): Set<string> {
  if (step.result_status !== 'success') return new Set()
  const payload = resultOf(step.result_json), result = object(payload.result)
  if (payload.error_code || result.status === 'error' || result.status === 'rejected') return new Set()
  const refs = new Set<string>()
  const addNative = (kind: ObjectKind, row: Record<string, unknown>, field: string) => {
    if (!Object.hasOwn(row, field)) return
    for (const ref of extractProactiveObjectRefs({ source_ref: `${kind}:${row.id}` })) refs.add(ref.source_ref)
  }
  // These are existing native reader result shapes, never the request's selectors or IDs.
  if (step.tool_key === 'task_lookup_one') addNative('task', object(payload.task), 'title')
  if (step.tool_key === 'company_lookup_one') addNative('company', object(payload.company), 'name')
  if (step.tool_key === 'crm_contact_lookup_one') addNative('contact', payload, 'first_name')
  if (step.tool_key === 'email_message_lookup_one') addNative('email_message', payload, 'body_text')
  if (step.tool_key === 'calendar_event_lookup_one' && Object.hasOwn(payload, 'starts_at'))
    for (const ref of extractProactiveObjectRefs({ event_ref: payload.ref }, referenceStore)) refs.add(ref.source_ref)
  if (step.tool_key === 'email_thread_lookup_one' && Array.isArray(payload.messages)) {
    const messages = payload.messages.map(object)
    for (const row of messages) addNative('email_message', row, 'body_text')
    if (messages.length && object(payload.page_info).has_more === false)
      addNative('email_thread', object(payload.thread), 'subject')
  }
  const records = Array.isArray(result.records) ? result.records.map(object) : []
  const provenance = object(result.provenance)
  const bound = new Set(Array.isArray(provenance.source_refs) ? provenance.source_refs : [])
  for (const record of records) {
    // A fragment or a candidate is not the source content. Failed reads and echoed arguments
    // have no provenance-bound record and cannot clear a stale-context refusal.
    if (typeof record.ref !== 'string' || !bound.has(record.ref) || record.content_fragment || record.read_selector) continue
    for (const ref of extractProactiveObjectRefs({ source_ref: record.ref })) refs.add(ref.source_ref)
  }
  const meta = object(result.read_adapter_meta), coverage = object(meta.coverage)
  if (meta.query_shape === 'email.thread_conversation' && coverage.has_more === false && records.length) {
    const selected = object(object(meta.predicate_facts).executed).selected_thread_ref
    if (typeof selected === 'string' && records.every(record => record.thread_ref === selected && refs.has(String(record.ref)))) {
      for (const ref of extractProactiveObjectRefs({ source_ref: selected })) refs.add(ref.source_ref)
    }
  }
  return refs
}

function refusal(code: string, reason: string, message: string, stale_objects?: unknown[]) {
  // Our own sentence from our own rows. A write result keeps it, it says what to read first (writeResult.ts).
  return JSON.stringify({ status: 'rejected', error_code: code, reason, message, detected: { argument_refusal: true },
    executed: false, ...(stale_objects ? { stale_objects } : {}) })
}

/** Reauthorize through the existing domain reader before looking at a source timestamp or link. */
async function currentObjects(
  db: Kysely<Database>, tenantId: string, userId: string, targets: ProactiveObjectRef[], followLinks = true
): Promise<CurrentObject[]> {
  const { createProcessingReadAdapterRegistry, readWorkspaceDomain } = await import('./read-adapters/ReadAdapterRegistry')
  const registry = createProcessingReadAdapterRegistry(db)
  const current = new Map<string, CurrentObject>(), visited = new Set<string>()
  const queue = [...targets]
  for (let index = 0; index < queue.length; index++) {
    const target = queue[index]!
    if (visited.has(target.source_ref)) continue
    visited.add(target.source_ref)
    try {
      if (target.kind === 'email_thread') {
        const { ProcessingEmailRetrievalGatewayService } = await import('./retrieval/EmailRetrievalGatewayService')
        const read = await new ProcessingEmailRetrievalGatewayService(db).threadConversation({ tenantId, userId, threadRef: target.source_ref })
        if (!read.readable || read.executed_shape !== 'email.thread_conversation' || read.selected_thread_ref !== target.source_ref || !read.records.length)
          throw new Error('PROACTIVE_FRESHNESS_SOURCE_UNAVAILABLE')
        let latest: CurrentObject | null = null
        for (const record of read.records) {
          const message = extractProactiveObjectRefs({ source_ref: record.ref })[0]
          if (!message || message.kind !== 'email_message') throw new Error('PROACTIVE_FRESHNESS_SOURCE_UNAVAILABLE')
          // Only IDs returned by the authorized conversation may enter this mechanical lookup.
          const change = { ...message, changed_at: await mailTimestamp(db, tenantId, message.id),
            label: `Mail from ${String(record.from_name ?? record.from_email_norm ?? 'the correspondent')}` }
          current.set(change.source_ref, change)
          if (!latest || micros(change.changed_at)! > micros(latest.changed_at)!) latest = change
        }
        current.set(target.source_ref, { ...target, changed_at: latest!.changed_at, label: latest!.label })
        continue
      }
      const domain = target.kind === 'email_message' ? 'email' : target.kind === 'calendar_event' ? 'calendar' : target.kind
      const recordRef = target.kind === 'contact' ? `person:${target.id}` : target.source_ref
      const read = await readWorkspaceDomain(registry, { domain, tenantId, userId, readMode: 'detail',
        recordRef, count: 1, answerContract: 'fact', ...(target.kind === 'task' ? { sourceDisclosure: true as const } : {}) })
      const row = read.records.find(record => extractProactiveObjectRefs({ source_ref: record.ref }).some(ref => ref.source_ref === target.source_ref))
      if (!row || read.meta.read_outcome || read.meta.answerability.answerability === 'INSUFFICIENT')
        throw new Error('PROACTIVE_FRESHNESS_SOURCE_UNAVAILABLE')
      let changedAt: string | null = null
      if (target.kind === 'calendar_event') {
        const source = await sql<{ changed_at: string }>`SELECT
          to_char(COALESCE(source_last_modified_at,updated_at) AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS changed_at
          FROM calendar_event WHERE tenant_id=${tenantId}::uuid AND id=${target.id}::uuid AND deleted_at IS NULL`.execute(db)
        changedAt = source.rows[0]?.changed_at ?? null
      } else if (target.kind === 'email_message') {
        changedAt = await mailTimestamp(db, tenantId, target.id)
        if (followLinks) queue.push(...extractProactiveObjectRefs({ source_ref: row.thread_ref }))
      } else if (target.kind === 'task') {
        const source = await sql<{ changed_at: string; waiting_for_object_type: string | null; waiting_for_object_id: string | null }>`
          SELECT ${pgUtc('updated_at')} AS changed_at,waiting_for_object_type,waiting_for_object_id
          FROM task WHERE tenant_id=${tenantId}::uuid AND id=${target.id}::uuid AND deleted_at IS NULL`.execute(db)
        const linked = source.rows[0]
        changedAt = linked?.changed_at ?? null
        if (followLinks && linked?.waiting_for_object_type && ['email_message', 'email_thread'].includes(linked.waiting_for_object_type))
          queue.push(...extractProactiveObjectRefs({ source_ref: `${linked.waiting_for_object_type}:${linked.waiting_for_object_id}` }))
      } else {
        const table = target.kind === 'contact' ? 'person' : 'company'
        const source = await sql<{ changed_at: string }>`SELECT ${pgUtc('updated_at')} AS changed_at
          FROM ${sql.table(table)} WHERE tenant_id=${tenantId}::uuid AND id=${target.id}::uuid AND deleted_at IS NULL`.execute(db)
        changedAt = source.rows[0]?.changed_at ?? null
      }
      if (!changedAt || micros(changedAt) === null) throw new Error('PROACTIVE_FRESHNESS_SOURCE_UNAVAILABLE')
      current.set(target.source_ref, { ...target, changed_at: changedAt,
        label: target.kind === 'task' ? 'Task changed' : target.kind === 'email_message' ? 'Mail changed' : `${target.kind} changed` })
    } catch (error) {
      // Carry only the typed reference, never reader errors, source bodies or timestamps.
      throw error instanceof SourceUnavailable ? error : new SourceUnavailable(target.source_ref)
    }
  }
  return [...current.values()]
}

/** A report is evidence about a failure, not a mutation of the cited source. */
export async function plannerReportEvidenceRefs(
  db: Kysely<Database>, tenantId: string, userId: string, evidenceRefs: string[]
): Promise<string[]> {
  const marked: string[] = []
  for (const evidence of evidenceRefs) {
    const targets = extractProactiveObjectRefs({ evidence_refs: [evidence] })
    try {
      // Mark the cited evidence itself; an unavailable link does not make a readable task absent.
      if (targets.length) await currentObjects(db, tenantId, userId, targets, false)
      marked.push(evidence)
    } catch {
      marked.push(`${evidence} (nicht auffindbar)`)
    }
  }
  return marked
}

/** B correctness boundary. It reads existing durable steps; it never writes or authorizes a tool. */
export async function proactiveFreshnessRefusal(
  db: Kysely<Database>, input: CanonicalAgentExecutorInput, approvalId?: string,
  admitted?: ReturnType<typeof readProactiveOperationBindings>
): Promise<string | null> {
  if (!input.runtime || String(input.toolName) === 'my_background_work_stop' || input.toolName === 'planner_report' || input.toolName === 'my_topics') return null
  const targets = extractProactiveObjectRefs(input.payload, input.referenceStore, input.toolName)
  if (!targets.length) return null
  let metadata: { side_effects: boolean } | undefined = (metadataMap as Record<string, { side_effects: boolean }>)[input.toolName]
  if (!metadata) {
    const { findCanonicalAgentToolRegistryEntry } = await import('../ai-employees/canonical/tools/registry')
    metadata = findCanonicalAgentToolRegistryEntry(input.toolName)?.metadata
  }
  if (!metadata?.side_effects) return null
  const bindings = await (admitted ?? readProactiveOperationBindings(db, input))
  if (!bindings.length) return null
  const runRows = await agentSessionRepository.readProactiveFreshnessRunStartedAt(agentSessionRepository.agentSessionScope(input.tenantId, db), { runId: input.runtime.runId, sessionId: input.runtime.sessionId })
  const run = runRows.rows[0]
  if (!run || micros(run.started_at) === null)
    return refusal('POLICY_DENIED', 'proactive_source_unavailable', 'I could not verify the current background run. No operation was started.')
  const history = await (async () => ({ rows: await (async () => { const rows = []; let after: string | null = null; do { const page = await agentSessionRepository.listProactiveFreshnessHistoryPage(agentSessionRepository.agentSessionScope(input.tenantId, db), { runId: input.runtime!.runId, sessionId: input.runtime!.sessionId, approvalId }, { after }); rows.push(...page.rows); after = page.next } while (after); return rows })() }))()
  const lastRead = new Map<string, { value: bigint; at: string }>(), warned = new Set<string>()
  for (const step of history.rows) {
    const result = resultOf(step.result_json)
    if (result.error_code === 'STALE_CONTEXT' && Array.isArray(result.stale_objects))
      for (const ref of extractProactiveObjectRefs({ source_refs: result.stale_objects.map(item => object(item).source_ref) })) warned.add(ref.source_ref)
    const sideEffects = (metadataMap as Record<string, { side_effects: boolean }>)[step.tool_key]?.side_effects
    if (sideEffects !== false) continue
    // The read's start is conservative if the source changed during the reader itself.
    const at = step.started_at ?? step.created_at, value = micros(at)
    if (typeof at !== 'string' || value === null) continue
    for (const ref of readReferences(step, input.referenceStore)) if (!lastRead.has(ref) || lastRead.get(ref)!.value < value)
      lastRead.set(ref, { value, at })
  }
  const changes: Array<CurrentObject & { observed_at: string }> = []
  try {
    for (const binding of bindings) {
      for (const current of await currentObjects(db, input.tenantId, binding.userId, targets)) {
        const after = lastRead.get(current.source_ref) ?? { value: micros(run.started_at)!, at: run.started_at }
        if (micros(current.changed_at)! > after.value && !changes.some(item => item.source_ref === current.source_ref))
          changes.push({ ...current, observed_at: after.at })
      }
    }
  } catch (error) {
    const source = error instanceof SourceUnavailable ? error.sourceRef : targets.map(target => target.source_ref).join(', ')
    return refusal('POLICY_DENIED', 'proactive_source_unavailable', `I could not verify a currently readable source (${source}). Read it again before changing it. No operation was started.`)
  }
  if (!changes.length) return null
  const first = changes.filter(item => !warned.has(item.source_ref))
  return refusal(first.length ? 'STALE_CONTEXT' : 'POLICY_DENIED',
    first.length ? 'proactive_stale_context' : 'proactive_read_required',
    `New since my last read: ${changes.map(item => `${item.label} ${item.changed_at} (${item.source_ref})`).join('; ')}. Read these sources before acting. No operation was started.`,
    first.length ? first : changes)
}
