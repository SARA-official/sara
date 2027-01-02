import { randomUUID } from 'node:crypto'
import { sql, type Expression, type Kysely } from 'kysely'
import type { Database } from '../config/database'
import { canonicalJcs } from '../artifacts/canonicalization'
import { workspaceObjectAiVisibility } from '../db/repositories/objectRef'
import { readableChatMemoryMessages, readableChatMemoryThreads } from '../db/repositories/atomicUnitContext'
import { chatMessageSender, chatMessageSenderAt, chatMessageSenderRole, chatSenderCutoffQuery, isGuestMessage,
  type ChatSenderClass } from './chat/ChatMessageSender'
import { withChatSender } from './chat/ChatSenderParams'
import { jsonbArray } from './chat/chatJson'
import { redactSensitiveText } from './logging/SensitiveLogRedaction'
import { countReadableBackgroundMessages, readBackgroundSourceObject, readBackgroundThoughts, readOwnBackgroundBinding,
  retainBackgroundThoughtSourceDisclosure, type BackgroundActionObject } from './read-adapters/BackgroundWorkReadAdapter'
import { ReadAdapterRequestError } from './read-adapters/ReadAdapter'
import { readTaskSurfaceSource } from './read-adapters/CanonicalTaskReadGateway'
import { readProactiveBinding, readProactiveOperationBindings, PROACTIVE_KEY, type ProactiveSettings } from './ProactivePolicy'
import { COMPANION_KEY } from './CompanionService'
import { fromStoredThought, toStoredThought, thoughtProgressAge } from './ProactiveThoughtAge'
import type { CanonicalAgentExecutorInput } from '../ai-employees/canonical/tools/executor/shared'
import type { ChatMemoryPassSource } from './chat/memory-pass/ChatMemoryPassTrigger'
import type { KnowledgeRunScope } from './atomic-units/KnowledgeRunAuthority'
import type { PreparedSaraConclusionQuote, RunQuoteSources } from './atomic-units/SaraConclusionWriter'

type ThoughtScope = { tenantId: string; userId: string }
type ThoughtSource = Pick<BackgroundActionObject, 'ref' | 'title' | 'href' | 'source_detail'> & { quote?: string }
type ThoughtMemoryEvidence = { messageId: string; quote: string }
type ThoughtState = 'open' | 'resting' | 'done'
type ThoughtImportance = 'low' | 'normal' | 'high'
type ThoughtOriginClass = 'owner' | 'system' | 'planner' | 'test'
type ThoughtOrigin = {
  kind: 'Proactive' | 'Companion' | 'Chat' | 'Task' | 'Routine'
  title: string
  at: string
  speaker: string
  thread_category?: string | null
  class?: ThoughtOriginClass | 'unknown'
  thread_id?: string
  message_id?: string
  turn_id?: string
  run_id?: string
  captured_by?: 'memory_pass'
}
type ThoughtProvenance = {
  origin: ThoughtOrigin & { thread_category: string | null; class: ThoughtOriginClass }
  sources: ThoughtSource[]
  sharedChat: boolean
}
type ThoughtFinding = { unit_id: string; statement: string }
type UnverifiedFinding = { statement: string }
type FindingResult = { index: number } & (
  { status: 'saved'; unit_id: string }
  | { status: 'stored_as_thought'; message: string; run_sources?: RunQuoteSources }
  | { status: 'rejected'; reason: string; run_sources?: RunQuoteSources }
)
type OriginReplyResult =
  | { status: 'delivered'; message_id: string }
  | { status: 'withheld'; reason: 'NO_CHAT_ORIGIN' | 'ORIGIN_NOT_READABLE' | 'ORIGIN_ARCHIVED' }
type ThoughtReceipt = {
  topic: string
  state: ThoughtState
  outcome: 'executed' | 'executed_no_effect'
  progress: string | null
  finding_results?: FindingResult[]
  reply_to_origin?: OriginReplyResult
  unknown_sources?: string[]
  argument_repairs?: Array<{ kind: string; detail: string }>
}
type ThoughtPlan = {
  goal?: string
  done_when?: string
  next_step?: string
  due?: string
}
export class StoredProgressConflict extends Error {
  constructor() {
    super('Progress already exists, use progress for an explicit update instead of progress_note.')
  }
}

export type ThoughtChanges = ThoughtPlan & {
  progress_note?: string
  topic?: string
  title?: string
  why?: string
  importance?: ThoughtImportance
  importance_reason?: string
  state?: ThoughtState
  progress?: string
  findings?: { statement: string; source_quote?: string }[]
  reply_to_origin?: string
}

export type ProactiveThought = ThoughtPlan & {
  schema: 'sara.topic.v1'
  n: number
  title: string
  why: string | null
  importance: ThoughtImportance
  importance_reason: string | null
  state: ThoughtState
  progress: string | null
  last_progress_at?: string
  sources: ThoughtSource[]
  origin: ThoughtOrigin
  findings: ThoughtFinding[]
  unverifiedFindings?: UnverifiedFinding[]
}

// Stored events and published records keep the historical child key.
export type StoredThought = Omit<ProactiveThought, 'unverifiedFindings'> & { thoughts?: UnverifiedFinding[] }

export const PROACTIVE_THOUGHT_EVENT = 'proactive.topic'
export const thoughtLabel = (n: number) => `T${n}`
export { thoughtProgressAge }

const thoughtDedupeKey = (n: number) => `proactive:topic:${n}`
const normalizedTitle = (title: string) => title.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase()

// Wake preparation takes the settings lock. Only thought writers and explicit session rotation
// need this lock, acquired before reading the current session or computing the next number.
export async function lockProactiveThoughts(db: Kysely<Database>, scope: ThoughtScope) {
  await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`${scope.tenantId}:${scope.userId}:${PROACTIVE_THOUGHT_EVENT}`}, 0))`.execute(db)
}

type ThoughtRun = CanonicalAgentExecutorInput & { userId: string; runtime: NonNullable<CanonicalAgentExecutorInput['runtime']> }

function readableThoughtChatSourcePredicate(turnId: Expression<string | null>) {
  return sql<boolean>`NOT EXISTS (SELECT 1 FROM public.object_ref source
    WHERE source.tenant_id = thread.tenant_id AND (source.no_ai_usage OR source.deleted_at IS NOT NULL)
      AND ((source.object_type = 'chat_thread' AND source.object_id = thread.id)
        OR (source.object_type = 'chat_turn' AND source.object_id = ${turnId})
        OR (source.object_type = 'chat_message' AND source.object_id = message.id)))`
}

function readableThoughtChatSource(db: Kysely<Database>, scope: ThoughtScope, threadId: string, messageId: string, turnId: string) {
  return readableChatMemoryMessages(db, scope, [messageId])
    .where('thread.id', '=', threadId)
    .where(readableThoughtChatSourcePredicate(sql<string>`${turnId}::uuid`))
}

const thoughtChatSourceColumns = ['thread.title', 'thread.category', 'message.id',
  'message.created_at', 'message.role', 'message.message_params'] as const
const thoughtSourcePrefix = sql<string | null>`left(message.content, 10)`.as('content_prefix')
const testSource = /^TEST(?:\s|$)/u

function classifyThoughtOrigin(
  source: { title: string | null; category: string | null; content_prefix: string | null },
  sender: ChatSenderClass, role: string | undefined, guest: boolean, proactive: boolean,
): ThoughtOriginClass {
  if ((sender === 'owner_delegate' && !guest) || testSource.test(source.title ?? '') || testSource.test(source.content_prefix ?? '')) return 'test'
  if (role === 'planner' || sender === 'agent' || source.category) return 'planner'
  return sender === 'machine' || proactive ? 'system' : 'owner'
}

export function isSeparateThoughtOrigin(origin: ThoughtOrigin): origin is ThoughtOrigin & { class: 'planner' | 'test' } {
  return origin.class === 'planner' || origin.class === 'test'
}

/** Project old payloads through the current source gates, leaving stored thought origins intact. */
export async function resolveStoredThoughtOrigins(db: Kysely<Database>, scope: ThoughtScope, thoughts: readonly ProactiveThought[]) {
  const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu
  const refs = thoughts.flatMap(({ origin }, position) =>
    origin.class == null && origin.thread_id && uuid.test(origin.thread_id) && origin.message_id && uuid.test(origin.message_id)
      ? [{ position, thread_id: origin.thread_id, message_id: origin.message_id,
          turn_id: origin.turn_id && uuid.test(origin.turn_id) ? origin.turn_id : null }]
      : [])
  const sources = refs.length ? await readableChatMemoryMessages(db, scope, [...new Set(refs.map(ref => ref.message_id))])
    .innerJoin(sql<(typeof refs)[number]>`(SELECT * FROM jsonb_to_recordset(${JSON.stringify(refs)}::jsonb)
      AS ref(position integer, thread_id uuid, message_id uuid, turn_id uuid))`.as('origin_ref'), join => join
      .onRef('origin_ref.thread_id', '=', 'thread.id').onRef('origin_ref.message_id', '=', 'message.id'))
    .where(readableThoughtChatSourcePredicate(sql<string | null>`coalesce(origin_ref.turn_id, message.chat_turn_id)`))
    .select([...thoughtChatSourceColumns, 'origin_ref.position', thoughtSourcePrefix,
      chatSenderCutoffQuery(db).select(sql<Date>`(value #>> '{}')::timestamptz`.as('cutoff')).as('sender_cutoff')])
    .execute() : []
  const byPosition = new Map(sources.map(source => [source.position, source]))

  return thoughts.map(({ origin }, position): ThoughtOrigin => {
    if (origin.class != null) return origin
    const source = byPosition.get(position)
    if (!source) return { ...origin, thread_category: null, class: 'unknown' }
    return { ...origin, thread_category: source.category,
      class: classifyThoughtOrigin(source, chatMessageSenderAt({ ...source, tenant_id: scope.tenantId }, source.sender_cutoff),
        chatMessageSenderRole(source), isGuestMessage(source), origin.kind === 'Proactive') }
  })
}

export async function readChatThoughtProvenance(
  db: Kysely<Database>, scope: ThoughtScope, threadId: string, turnId: string, sessionId: string, proactive: boolean,
  evidence?: ThoughtMemoryEvidence,
): Promise<ThoughtProvenance | null> {
  const turn = await db.selectFrom('chat_turn').select(['user_message_id', 'final_message_id'])
    .where('tenant_id', '=', scope.tenantId).where('thread_id', '=', threadId)
    .where('id', '=', turnId).where('agent_session_id', '=', sessionId)
    .where('requested_by_user_id', '=', scope.userId).executeTakeFirst()
  if (!turn) return null
  const messageId = evidence?.messageId ?? turn.user_message_id
  if (messageId !== turn.user_message_id && messageId !== turn.final_message_id) return null
  const message = await readableThoughtChatSource(db, scope, threadId, messageId, turnId)
    .select([...thoughtChatSourceColumns, 'thread.visibility', thoughtSourcePrefix])
    .$if(Boolean(evidence), query => query.select('message.content').forShare('message'))
    .executeTakeFirst()
  if (!message || (evidence && !message.content?.includes(evidence.quote))) return null

  const companion = proactive ? null : await db.selectFrom('user_settings').select('id')
    .where('tenant_id', '=', scope.tenantId).where('user_id', '=', scope.userId).where('key', '=', COMPANION_KEY)
    .where(sql<boolean>`value->>'schema' = 'sara.companion.v1' AND value->>'thread_id' = ${threadId}`).executeTakeFirst()
  const kind = proactive ? 'Proactive' : companion && message.visibility === 'private' ? 'Companion' : 'Chat'
  const title = message.title ?? kind
  const sender = await chatMessageSender(db, { ...message, tenant_id: scope.tenantId })
  const role = chatMessageSenderRole(message)
  const speaker = role ?? {
    owner: 'Owner', owner_attributed: 'Owner', owner_delegate: 'Owner delegate',
    self: 'SARA', agent: 'SARA', machine: 'System', tool: 'Tool',
  }[sender]
  return {
    origin: {
      kind, title, at: message.created_at.toISOString(), speaker,
      thread_category: message.category, class: classifyThoughtOrigin(message, sender, role, isGuestMessage(message), proactive),
      thread_id: threadId, message_id: message.id, turn_id: turnId,
      ...(evidence && { captured_by: 'memory_pass' as const }),
    },
    sources: [
      { ref: `chat_message:${message.id}`, title, href: `/chat?conversation=${threadId}&message=${message.id}`,
        ...(evidence && { quote: evidence.quote }) },
      { ref: `chat_thread:${threadId}`, title, href: `/chat?conversation=${threadId}` },
    ],
    sharedChat: message.visibility !== 'private',
  }
}

export async function readThoughtSource(
  db: Kysely<Database>, scope: ThoughtScope, ref: string, mailAccessUnavailable = false,
): Promise<ThoughtSource | null> {
  const match = /^([a-z_]+):([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/iu.exec(ref)
  if (match) {
    const [, kind, id] = match
    const blocked = await db.selectFrom('object_ref').select('id')
      .where('tenant_id', '=', scope.tenantId).where('object_id', '=', id)
      .where('object_type', 'in', kind === 'person' || kind === 'contact' ? ['person', 'contact'] : [kind])
      .where(eb => eb.or([eb('no_ai_usage', '=', true), eb('deleted_at', 'is not', null)])).executeTakeFirst()
    if (blocked) return null
    if (kind === 'task' && !await db.selectFrom('task as t').select('t.id')
      .where('t.tenant_id', '=', scope.tenantId).where('t.id', '=', id)
      .where(workspaceObjectAiVisibility('task', 't', scope.userId)).executeTakeFirst()) return null
  }
  try {
    const source = await readBackgroundSourceObject(db, scope, ref, { mailAccessUnavailable })
    return source ? {
      ref: source.ref, title: source.title, href: source.href,
      ...(source.source_detail && { source_detail: source.source_detail }),
    } : null
  } catch (error) {
    if (error instanceof ReadAdapterRequestError && error.code !== 'stale_cursor') return null
    if (error instanceof Error && 'statusCode' in error && (error.statusCode === 403 || error.statusCode === 404)) return null
    throw error
  }
}

// These sources have a current disclosure owner. A historical read must never substitute
// for that owner's denial, including loss of access to a mailbox or dependent source.
const currentThoughtSourceReader = /^(?:T[1-9]\d*$|(?:chat_thread|chat_message|agent_session_run|task|contact|person|company|initiative|calendar_event|calendar_range|note|email_message|email_thread|asset|atomic_unit|automation_run|routine|artifact|artifact_revision|document|workplanner_run|b_result|notification|outbound_draft|sara\.info|proactive\.thought|thought):)/iu

function returnedReference(value: unknown, ref: string): boolean {
  if (Array.isArray(value)) return value.some(item => returnedReference(item, ref))
  if (!value || typeof value !== 'object') return false
  const row = value as Record<string, unknown>
  if (row.error_code || row.ok === false ||
      ['error', 'failed', 'denied', 'blocked', 'not_found', 'refused', 'rejected'].includes(String(row.status))) return false
  return Object.entries(row).some(([key, child]) => {
    if (/^(?:input|arguments|request|payload|selector|selectors|text|content|raw|body|fields|metadata|record_change_references)$/u.test(key)) return false
    if (/(?:^|_)(?:refs?|urls?)$/u.test(key) &&
        (child === ref || (Array.isArray(child) && child.includes(ref)))) return true
    if (key === 'result' && typeof child === 'string') {
      try { return returnedReference(JSON.parse(child), ref) } catch { return false }
    }
    return returnedReference(child, ref)
  })
}

/** Reuse durable results from completed reads in this run. An opaque ref carries no
 * source text and does not confer authority to reopen the underlying result. */
export async function readObservedThoughtSource(
  db: Kysely<Database>, run: ThoughtRun, ref: string, issuedByRead = false,
): Promise<ThoughtSource | null> {
  if (currentThoughtSourceReader.test(ref)) return null
  const { sessionId, runId, stepId } = run.runtime
  if (!stepId) return null
  const resultStep = /^chat_read_result_step:([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/iu.exec(ref)?.[1]
  const { chatReadResultHandle, parseChatResultReference } = await import('../ai-employees/canonical/runtime/chatToolModelView')
  const exactResult = parseChatResultReference(ref)
  const readStepId = resultStep ?? (exactResult?.kind === 'read' ? exactResult.stepId : undefined)
  if (!issuedByRead || readStepId) {
    const { metadataMap } = await import('../ai-employees/canonical/tools/metadata')
    const readTools = Object.entries(metadataMap).filter(([, metadata]) => !metadata.side_effects).map(([name]) => name)
    const steps = await db.selectFrom('agent_session_step as reader')
      .innerJoin('agent_session_step as writer', join => join.on('writer.id', '=', stepId)
        .onRef('writer.tenant_id', '=', 'reader.tenant_id').onRef('writer.session_id', '=', 'reader.session_id')
        .onRef('writer.run_id', '=', 'reader.run_id'))
      .select(['reader.id', 'reader.result_json'])
      .where('reader.tenant_id', '=', run.tenantId).where('reader.session_id', '=', sessionId)
      .where('reader.run_id', '=', runId).where('writer.tool_key', '=', 'my_topics')
      .whereRef('reader.step_index', '<', 'writer.step_index').whereRef('reader.completed_at', '<=', 'writer.created_at')
      .where('reader.tool_key', 'in', readTools).where('reader.status', '=', 'completed')
      .where('reader.result_status', '=', 'success')
      .where(eb => readStepId ? eb('reader.id', '=', readStepId)
        : sql<boolean>`strpos(reader.result_json->>'tool_result', ${JSON.stringify(ref).slice(1, -1)}) > 0
          OR strpos(reader.result_json->>'tool_result', ${ref}) > 0`)
      .execute()
    if (readStepId) {
      const step = steps[0]
      const result = step?.result_json?.tool_result
      if (!step || typeof result !== 'string') return null
      const canonical = chatReadResultHandle(step.id, result)
      return resultStep || canonical === ref ? { ref: canonical, title: 'Read result', href: '' } : null
    }
    if (!steps.some(step => {
      const result = step.result_json?.tool_result
      if (typeof result !== 'string') return returnedReference(result, ref)
      try { return returnedReference(JSON.parse(result), ref) } catch { return false }
    })) return null
  }
  const object = /^([a-z_]+):([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/iu.exec(ref)
  if (object && await db.selectFrom('object_ref').select('id')
    .where('tenant_id', '=', run.tenantId).where('object_type', '=', object[1]!).where('object_id', '=', object[2]!)
    .where(eb => eb.or([eb('no_ai_usage', '=', true), eb('deleted_at', 'is not', null),
      eb('visibility_scope', 'in', ['restricted', 'audit_only'])])).executeTakeFirst()) return null
  return { ref, title: null, href: '' }
}

/** Resolve the original source from server-bound run ancestry, never from tool arguments. */
export async function readThoughtProvenance(db: Kysely<Database>, run: ThoughtRun): Promise<ThoughtProvenance | null> {
  const scope = { tenantId: run.tenantId, userId: run.userId }
  const bindings = await readProactiveOperationBindings(db, run)
  if (bindings.some(binding => binding.userId !== scope.userId)) return null
  const proactive = bindings[0]
  if (proactive)
    return readChatThoughtProvenance(db, scope, proactive.threadId, proactive.turnId, proactive.sessionId, true)
  if (run.runtime.chatThreadId && run.runtime.chatTurnId)
    return readChatThoughtProvenance(db, scope, run.runtime.chatThreadId, run.runtime.chatTurnId, run.runtime.sessionId, false)

  const current = await readTaskSurfaceSource(db, run)
  const taskId = current?.task_id
  const routineRunId = current?.automation_run_id
  if (!taskId && !routineRunId) return null
  const kind = taskId ? 'Task' : 'Routine'
  const ref = taskId ? `task:${taskId}` : `automation_run:${routineRunId}`
  const source = await readThoughtSource(db, scope, ref)
  if (!source) return null
  const row = await db.selectFrom('agent_session_run').select('started_at')
    .where('tenant_id', '=', scope.tenantId).where('session_id', '=', run.runtime.sessionId)
    .where('id', '=', run.runtime.runId).executeTakeFirst()
  if (!row) return null
  const title = source.title ?? kind
  return {
    origin: { kind, title, at: row.started_at.toISOString(), speaker: 'SARA', thread_category: null,
      class: 'system', run_id: run.runtime.runId },
    sources: [{ ...source, title }],
    sharedChat: false,
  }
}

export async function readMemoryPassThoughtTurnState(db: Kysely<Database>, source: ChatMemoryPassSource) {
  if (source.backgroundCheckpointId || source.compactionId || source.ruleRepair || source.splitHistorical) return 'background'
  if (await readProactiveBinding(db, source.tenantId, source.threadId)) return 'background'
  const call = await db.selectFrom('agent_session_step as step')
    .innerJoin('agent_session_run as run', join => join.onRef('run.tenant_id', '=', 'step.tenant_id')
      .onRef('run.id', '=', 'step.run_id').onRef('run.session_id', '=', 'step.session_id'))
    .select('step.id').where('step.tenant_id', '=', source.tenantId).where('step.tool_key', '=', 'my_topics')
    .where(eb => eb.or([eb('run.chat_turn_id', '=', source.turnId), eb('run.id', '=', source.sourceRunId)]))
    .limit(1).executeTakeFirst()
  return call ? 'called' : 'eligible'
}

export async function readMemoryPassThoughtsContext(db: Kysely<Database>, source: ChatMemoryPassSource) {
  const state = await readMemoryPassThoughtTurnState(db, source).catch(() => 'unavailable' as const)
  if (state !== 'eligible') return { turn: state }
  const thoughts = await readChatThoughtContext(db, {
    tenantId: source.tenantId, userId: source.requestedByUserId, threadId: source.threadId, activity: false,
  }).catch(() => 'unavailable' as const)
  if (thoughts === 'unavailable') return { turn: state, list: thoughts }
  if (!thoughts) return { turn: state, list: 'not_exposed' }
  const title = ({ topic, title }: { topic: string; title: string }) => ({ topic, title })
  return { turn: state, list: 'available', active: thoughts.active.map(title),
    completed_here: thoughts.completed_here.map(title), completed_here_withheld: thoughts.completed_here_withheld,
    other_completed: thoughts.other_completed, other_origin: thoughts.other_origin, read: thoughts.read }
}

const chatOrigin = (origin: ThoughtOrigin) => origin.kind === 'Chat' || origin.kind === 'Companion'

async function readThoughtFindingUnits(db: Kysely<Database>, scope: ThoughtScope, thoughts: ProactiveThought[]) {
  const ids = thoughts.flatMap(thought => thought.findings.map(finding => finding.unit_id))
  if (!ids.length) return new Set<string>()
  const { KnowledgeRetractionService } = await import('./atomic-units/KnowledgeRetractionService')
  const units = await new KnowledgeRetractionService(db).readReceiptUnits(scope, ids)
  return new Set([...units].filter(([, unit]) => unit.activated && unit.source_state === 'active').map(([id]) => id))
}

const thoughtRead = { domain: 'my_background_work', read_mode: 'topics', answer_contract: 'list' } as const

export async function readPreviousTurnAt(db: Kysely<Database>, scope: ThoughtScope & { threadId: string; turnId?: string }) {
  let previous = db.selectFrom('chat_turn as previous')
    .select(sql<string>`to_char(previous.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`.as('at'))
    .where('previous.tenant_id', '=', scope.tenantId)
    .where('previous.thread_id', '=', scope.threadId)
    .where('previous.requested_by_user_id', '=', scope.userId)
  if (scope.turnId) previous = previous.where(sql<boolean>`
    (previous.created_at, previous.id) < (
      SELECT current_turn.created_at, current_turn.id FROM chat_turn current_turn
      WHERE current_turn.tenant_id = ${scope.tenantId} AND current_turn.thread_id = ${scope.threadId}
        AND current_turn.id = ${scope.turnId}
    )`)
  const turn = await previous.orderBy('previous.created_at', 'desc').orderBy('previous.id', 'desc').limit(1).executeTakeFirst()
  return turn?.at
}

async function readThoughtActivity(db: Kysely<Database>, scope: ThoughtScope & { threadId: string; turnId?: string },
  settings: ProactiveSettings) {
  const [wake, previousTurnAt] = await Promise.all([
    settings.last_wake_id ? db.selectFrom('agent_session_pending_event as wake')
      .leftJoin('proactive_wake_detail as detail', join => join.onRef('detail.wake_id', '=', 'wake.id')
        .onRef('detail.tenant_id', '=', 'wake.tenant_id'))
      .select(sql<Date>`coalesce(detail.created_at, wake.created_at)`.as('at'))
      .where('wake.tenant_id', '=', scope.tenantId).where('wake.session_id', '=', settings.session_id)
      .where('wake.event_type', '=', 'proactive.wakeup').where('wake.id', '=', settings.last_wake_id)
      .executeTakeFirst() : undefined,
    readPreviousTurnAt(db, scope),
  ])
  return {
    last_wake_at: settings.last_wake_id ? wake?.at.toISOString() : null,
    new_message_count: await countReadableBackgroundMessages(db, { ...scope, since: previousTurnAt }),
  }
}

export async function readChatThoughtContext(db: Kysely<Database>, scope: ThoughtScope & {
  threadId: string; sessionId?: string; turnId?: string; activity?: false
}) {
  // The workspace thought reader keeps this agenda private even in shared threads the user owns.
  const thread = await readableChatMemoryThreads(db, scope)
    .select(['thread.id', 'thread.title', 'thread.category', 'thread.owner_user_id'])
    .where('thread.id', '=', scope.threadId).where('thread.visibility', '=', 'private')
    .where(eb => eb.not(eb.exists(eb.selectFrom('object_ref as source').select('source.id')
      .whereRef('source.tenant_id', '=', 'thread.tenant_id').whereRef('source.object_id', '=', 'thread.id')
      .where('source.object_type', '=', 'chat_thread')
      .where(source => source.or([source('source.no_ai_usage', '=', true), source('source.deleted_at', 'is not', null)])))))
    .executeTakeFirst()
  if (!thread) return undefined

  const { readChatMemoryReceiver } = await import('../ai-employees/canonical/sources/chat/ChatMemoryRuleContext')
  const [binding, receiver] = await Promise.all([
    readOwnBackgroundBinding(db, scope), readChatMemoryReceiver(db, scope, thread),
  ])
  const [allThoughts, activity] = binding ? await Promise.all([
    readBackgroundThoughts(db, { tenantId: scope.tenantId, binding }),
    scope.activity === false ? undefined : readThoughtActivity(db, scope, binding.settings),
  ]) : [[], scope.activity === false ? undefined : { last_wake_at: null, new_message_count: 0 }] as const

  if (scope.activity === false && !allThoughts.length) return undefined
  const thoughts = receiver === 'owner' ? allThoughts.filter(thought => !isSeparateThoughtOrigin(thought.origin)) : allThoughts

  const completed = thoughts.filter(thought => thought.state === 'done')
  const local = completed.filter(thought => thought.origin.thread_id === thread.id && chatOrigin(thought.origin))
  const number = sql<string>`message.message_params->>'proactive_topic_number'`
  const localNumbers = new Set(local.map(thought => thought.n))
  const related = thoughts.filter(thought => thought.origin.thread_id && chatOrigin(thought.origin) &&
    (localNumbers.has(thought.n) || (scope.activity !== false && thought.findings.length > 0)))
  const [delivered, disclosed, allowedUnits] = await Promise.all([
    related.length ? readableChatMemoryThreads(db, scope)
      .innerJoin('chat_messages as message', 'message.thread_id', 'thread.id')
      .select([number.as('number'), 'message.thread_id', 'message.sources',
        sql<string | null>`CASE WHEN message.thread_id = ${thread.id}::uuid THEN message.content ELSE NULL END`.as('content')])
      .where('thread.owner_user_id', '=', scope.userId).where('thread.visibility', '=', 'private')
      .where('message.thread_id', 'in', [...new Set(related.map(thought => thought.origin.thread_id!))])
      .where('message.role', '=', 'assistant')
      .where('message.ai_context_enabled', '=', true).where('message.deleted_at', 'is', null)
      .where('message.superseded_by_message_id', 'is', null)
      .where(sql<boolean>`${number} = ANY(${related.map(thought => String(thought.n))}::text[])`)
      .where(eb => eb.not(eb.exists(eb.selectFrom('object_ref as source').select('source.id')
        .where('source.tenant_id', '=', scope.tenantId)
        .where(source => source.or([
          source.and([source('source.object_type', '=', 'chat_message'), source('source.object_id', '=', source.ref('message.id'))]),
          source.and([source('source.object_type', '=', 'chat_thread'), source('source.object_id', '=', source.ref('thread.id'))]),
        ]))
        .where(source => source.or([source('source.no_ai_usage', '=', true), source('source.deleted_at', 'is not', null)])))))
      .orderBy('message.created_at', 'desc').orderBy('message.id', 'desc').execute() : [],
    retainBackgroundThoughtSourceDisclosure(db, scope, local.map(thought => ({ ...thought, sources: [] }))),
    readThoughtFindingUnits(db, scope, scope.activity === false ? local : thoughts),
  ])
  const thoughtOrigins = new Map(related.map(thought => [String(thought.n), thought.origin.thread_id]))
  const replies = new Map<string, string>()
  const reported = new Map<string, Set<string>>()
  for (const row of delivered) {
    if (thoughtOrigins.get(row.number) !== row.thread_id) continue
    if (row.content !== null && !replies.has(row.number)) replies.set(row.number, row.content)
    const ids = reported.get(row.number) ?? new Set<string>()
    for (const source of Array.isArray(row.sources) ? row.sources : []) {
      if (source?.entity_type === 'atomic_unit' && typeof source.entity_id === 'string') ids.add(source.entity_id)
    }
    reported.set(row.number, ids)
  }
  const readableResults = disclosed.filter(thought => thought.origin.thread_id === thread.id)
  const asOf = Date.now()
  const summary = (thought: ProactiveThought) => {
    const age = thoughtProgressAge(thought, asOf)
    const reportedUnits = reported.get(String(thought.n))
    const saved = thought.findings.filter(finding => allowedUnits.has(finding.unit_id))
    const reportedCount = saved.filter(finding => reportedUnits?.has(finding.unit_id)).length
    const open = thought.unverifiedFindings?.length ?? 0
    return {
      topic: thoughtLabel(thought.n), title: thought.title, importance: thought.importance, state: thought.state,
      next_step: thought.next_step ?? null,
      days_without_progress: age === null ? null : Math.floor(age),
      finding_counts: {
        total: thought.findings.length + open, reported: reportedCount, saved: saved.length - reportedCount,
        open, unavailable: thought.findings.length - saved.length,
      },
    }
  }
  return {
    status: 'available' as const,
    ...(activity && { activity: { ...activity, topic_count: thoughts.length } }),
    active: thoughts.filter(thought => thought.state !== 'done').map(summary),
    completed_here: readableResults.map(thought => ({
      ...summary(thought), progress: thought.progress,
      findings: thought.findings.map(finding => allowedUnits.has(finding.unit_id) ? finding.statement : null),
      reply: replies.get(String(thought.n)) ?? null,
    })),
    ...(local.length > readableResults.length && { completed_here_withheld: local.length - readableResults.length }),
    other_completed: completed.length - local.length,
    ...(receiver === 'owner' && { other_origin: { count: allThoughts.length - thoughts.length, read: thoughtRead } }),
    read: thoughtRead,
  }
}

async function replyToThoughtOrigin(db: Kysely<Database>, scope: ThoughtScope, thought: ProactiveThought,
  reply: string): Promise<OriginReplyResult> {
  const { origin } = thought
  if (!chatOrigin(origin) || !origin.thread_id || !origin.message_id || !origin.turn_id)
    return { status: 'withheld', reason: 'NO_CHAT_ORIGIN' }

  // Match Chat deletion's message-before-thread lock order and keep the original NoAI fence.
  const source = await readableThoughtChatSource(db, scope, origin.thread_id, origin.message_id, origin.turn_id)
    .where('thread.owner_user_id', '=', scope.userId).where('thread.visibility', '=', 'private')
    .select('message.id').forShare('message').executeTakeFirst()
  if (!source) return { status: 'withheld', reason: 'ORIGIN_NOT_READABLE' }
  const thread = await readableChatMemoryThreads(db, scope)
    .where('thread.id', '=', origin.thread_id).where('thread.owner_user_id', '=', scope.userId)
    .where('thread.visibility', '=', 'private').select(['thread.id', 'thread.is_archived'])
    .forNoKeyUpdate('thread').executeTakeFirst()
  if (!thread) return { status: 'withheld', reason: 'ORIGIN_NOT_READABLE' }
  if (thread.is_archived) return { status: 'withheld', reason: 'ORIGIN_ARCHIVED' }

  const allowedUnits = await readThoughtFindingUnits(db, scope, [thought])
  const sources = thought.findings.filter(finding => allowedUnits.has(finding.unit_id)).map(finding => ({
    kind: 'atomic_unit', entity_type: 'atomic_unit', entity_id: finding.unit_id,
    source_ref: `atomic_unit:${finding.unit_id}`, title: finding.statement,
  }))
  const message = await db.insertInto('chat_messages').values({
    id: randomUUID(), thread_id: thread.id, role: 'assistant', semantic_type: 'plain',
    content: reply, reasoning_content: null,
    // Which background topic speaks is said by the server, beside the model's words.
    message_params: withChatSender({ proactive_topic_number: thought.n, proactive_topic_title: thought.title }, { class: 'self' }),
    used_snippets: jsonbArray([]), sources: jsonbArray(sources),
    agent_session_id: null, agent_session_run_id: null, chat_turn_id: null, created_at: new Date(),
  }).returning('id').executeTakeFirstOrThrow()
  return { status: 'delivered', message_id: message.id }
}

export class ProactiveThoughtService {
  constructor(private readonly db: Kysely<Database>) {}

  async resolveSourceReference(scope: ThoughtScope, thoughtNumber: string, sourceNumber: string,
    field: 'record_ref' | 'thread_ref' | 'url'): Promise<string | null> {
    const binding = await readOwnBackgroundBinding(this.db, scope).catch(error => {
      if (error instanceof ReadAdapterRequestError && error.code === 'not_found') return null
      throw error
    })
    if (!binding) return null
    const [thought] = await readBackgroundThoughts(this.db, { tenantId: scope.tenantId, binding, thoughtNumber })
    if (!thought) return null
    const source = thought.sources[Number(sourceNumber) - 1]
    if (!source) return null
    const [current] = await retainBackgroundThoughtSourceDisclosure(this.db, scope, [{ ...thought, sources: [source] }])
    if (!current) return null
    const { thoughtSourceReadCall } = await import('./ProactiveWakeText')
    const admitted = current.sources[0]
    const reference = admitted && thoughtSourceReadCall(admitted, thought.origin)?.args[field]
    return typeof reference === 'string' ? reference : null
  }

  async save(scope: ThoughtScope, input: ThoughtChanges, provenance: ThoughtProvenance, run: ThoughtRun['runtime'],
    unknownSources: string[] = []) {
    const number = input.topic && /^T[1-9]\d*$/u.test(input.topic) ? input.topic : undefined
    const title = number ? input.title : input.topic ?? input.title
    if (!number) {
      // Create a missing binding through the existing private Proactive owner.
      const { ProactiveService } = await import('./ProactiveService')
      await new ProactiveService(this.db).getOrInitializeSettings(scope.tenantId, scope.userId)
    }

    const runScope: KnowledgeRunScope | undefined =
      run.stepId && run.runLeaseOwner && Number.isSafeInteger(run.runLeaseGeneration) ? {
        ...scope, sessionId: run.sessionId, runId: run.runId, stepId: run.stepId,
        leaseOwner: run.runLeaseOwner, leaseGeneration: run.runLeaseGeneration!,
        threadId: run.chatThreadId, turnId: run.chatTurnId, sourceMessageId: run.sourceMessageId,
      } : undefined
    let preparedQuotes: ReadonlyMap<string, PreparedSaraConclusionQuote> = new Map()
    if (runScope && input.findings?.length) {
      // The writer joins the thought transaction so its finding and step receipt commit together.
      const { prepareSaraConclusionQuotes } = await import('./atomic-units/SaraConclusionWriter')
      preparedQuotes = await prepareSaraConclusionQuotes(this.db, runScope,
        input.findings.flatMap(({ statement, source_quote: quote }) =>
          quote?.trim() && statement.trim() && redactSensitiveText(statement) === statement &&
          redactSensitiveText(quote) === quote ? [quote] : []))
    }

    const write = async (db: Kysely<Database>) => {
      const memoryPass = provenance.origin.captured_by === 'memory_pass'
      await lockProactiveThoughts(db, scope)
      const row = await db.selectFrom('user_settings').select(sql<string>`value->>'thread_id'`.as('thread_id'))
        .where('tenant_id', '=', scope.tenantId).where('user_id', '=', scope.userId)
        .where('key', '=', PROACTIVE_KEY).executeTakeFirst()
      if (!row) return null
      const binding = memoryPass
        ? await readOwnBackgroundBinding(db, scope).catch(error => {
            if (error instanceof ReadAdapterRequestError && error.code === 'not_found') return null
            throw error
          })
        : await readProactiveBinding(db, scope.tenantId, row.thread_id, scope.userId)
      if (memoryPass && !binding) return null
      if (!binding) throw new Error('PROACTIVE_TOPIC_SESSION_UNAVAILABLE')
      const sessionId = binding.settings.session_id

      // Use the canonical step checkpoint so an acknowledged DB commit can be replayed
      // without reapplying a stale update or duplicating a just-completed thought.
      const currentStep = run.stepId ? await db.selectFrom('agent_session_step').select(['id', 'checkpoint_json'])
        .where('tenant_id', '=', scope.tenantId).where('session_id', '=', run.sessionId)
        .where('run_id', '=', run.runId).where('id', '=', run.stepId).where('tool_key', '=', 'my_topics')
        .forNoKeyUpdate().executeTakeFirst() : null
      const previousReceipt = currentStep?.checkpoint_json?.proactive_topic_receipt as ThoughtReceipt | undefined
      const rows = await db.selectFrom('agent_session_pending_event').select(['id', 'event_payload'])
        .where('tenant_id', '=', scope.tenantId).where('session_id', '=', sessionId)
        .where('event_type', '=', PROACTIVE_THOUGHT_EVENT).execute()
      const thoughts = rows.map(row => ({ id: row.id, thought: fromStoredThought(row.event_payload as StoredThought) }))
        .sort((a, b) => a.thought.n - b.thought.n)
      const separate = isSeparateThoughtOrigin(provenance.origin)
      const origins = await resolveStoredThoughtOrigins(db, scope, thoughts.map(({ thought }) => thought))
      const group = thoughts.filter((_, index) => isSeparateThoughtOrigin(origins[index]!) === separate)
      const openThoughts = () => memoryPass || provenance.sharedChat
        ? { open_topics: null }
        : {
            total_topics: group.length,
            open_topics: group.filter(({ thought }) => thought.state === 'open')
              .map(({ thought }) => ({ topic: thoughtLabel(thought.n), title: thought.title })),
          }
      if (previousReceipt) return { ...previousReceipt, ...openThoughts() }

      const titleMatches = ({ thought }: { thought: ProactiveThought }) =>
        normalizedTitle(thought.title) === normalizedTitle(title!)
      const existing = number
        ? thoughts.find(({ thought }) => thoughtLabel(thought.n) === number)
        : group.find(row => row.thought.state !== 'done' && titleMatches(row)) ??
          (memoryPass ? group.find(row => row.thought.origin.thread_id === provenance.origin.thread_id && titleMatches(row)) : undefined)
      if (number && !existing) return null

      const sources = new Map((existing?.thought.sources ?? []).map(source => [source.ref, source]))
      if (memoryPass && existing && provenance.sources.some(source => source.quote && sources.get(source.ref)?.quote === source.quote)) {
        const original = existing.thought.origin
        const memoryPassCreated = original.captured_by === 'memory_pass' && original.message_id === provenance.origin.message_id
        return { topic: thoughtLabel(existing.thought.n), state: existing.thought.state, progress: existing.thought.progress,
          outcome: 'executed_no_effect' as const, ...openThoughts(), memory_pass_created: memoryPassCreated }
      }
      for (const source of provenance.sources) {
        const previous = sources.get(source.ref)
        sources.set(source.ref, { ...previous, ...source })
      }
      const previous = existing?.thought
      if (input.progress_note !== undefined) {
        if (previous?.progress || input.progress) throw new StoredProgressConflict()
        input = { ...input, progress: input.progress_note }
      }
      const now = new Date()
      const goal = input.goal ?? previous?.goal
      const doneWhen = input.done_when ?? previous?.done_when
      const nextStep = input.next_step ?? previous?.next_step
      const due = input.due ?? previous?.due
      const next: ProactiveThought = {
        schema: 'sara.topic.v1',
        n: previous?.n ?? (thoughts.at(-1)?.thought.n ?? 0) + 1,
        title: (input.topic ? input.title : undefined) ?? previous?.title ?? title!,
        why: input.why ?? previous?.why ?? null,
        importance: input.importance ?? previous?.importance ?? 'normal',
        importance_reason: input.importance_reason ?? previous?.importance_reason ?? null,
        state: input.state ?? previous?.state ?? 'open',
        progress: input.progress ?? previous?.progress ?? null,
        ...(goal !== undefined && { goal }),
        ...(doneWhen !== undefined && { done_when: doneWhen }),
        ...(nextStep !== undefined && { next_step: nextStep }),
        ...(due !== undefined && { due }),
        ...(previous?.last_progress_at && { last_progress_at: previous.last_progress_at }),
        sources: [...sources.values()],
        origin: previous?.origin ?? provenance.origin,
        findings: previous?.findings ?? [],
        ...(previous?.unverifiedFindings && { unverifiedFindings: previous.unverifiedFindings }),
      }
      const findingResults = input.findings?.length
        ? await this.saveFindings(db, runScope, next, input.findings, preparedQuotes)
        : undefined
      const findingsChanged = findingResults?.some(result => result.status !== 'rejected') && previous &&
        (canonicalJcs(previous.findings) !== canonicalJcs(next.findings) ||
          canonicalJcs(previous.unverifiedFindings ?? []) !== canonicalJcs(next.unverifiedFindings ?? []))
      const completedNow = next.state === 'done' && previous?.state !== 'done'
      if (!previous || (input.progress?.trim() && next.progress !== previous.progress) || findingsChanged || completedNow) {
        next.last_progress_at = now.toISOString()
      }
      const changed = !previous || canonicalJcs(previous) !== canonicalJcs(next)
      if (changed && existing) {
        await db.updateTable('agent_session_pending_event').set({ event_payload: toStoredThought(next) })
          .where('tenant_id', '=', scope.tenantId).where('session_id', '=', sessionId)
          .where('event_type', '=', PROACTIVE_THOUGHT_EVENT).where('id', '=', existing.id).execute()
        existing.thought = next
      } else if (!existing) {
        const id = randomUUID()
        await db.insertInto('agent_session_pending_event').values({
          id, tenant_id: scope.tenantId, session_id: sessionId, event_type: PROACTIVE_THOUGHT_EVENT,
          dedupe_key: thoughtDedupeKey(next.n), merge_key: null, event_payload: toStoredThought(next),
          created_at: now, processed_at: now, disposition: 'record_only',
        }).execute()
        group.push({ id, thought: next })
      }

      const originReply = input.reply_to_origin === undefined ? undefined
        : await replyToThoughtOrigin(db, scope, next, input.reply_to_origin)
      const receipt: ThoughtReceipt = {
        topic: thoughtLabel(next.n), state: next.state, progress: next.progress,
        outcome: changed || originReply?.status === 'delivered' ? 'executed' : 'executed_no_effect',
        ...(findingResults && { finding_results: findingResults }),
        ...(originReply && { reply_to_origin: originReply }),
        ...(unknownSources.length > 0 && { unknown_sources: unknownSources }),
        ...(input.progress_note !== undefined && { argument_repairs: [
          { kind: 'progress_note', detail: 'Used progress_note to fill empty progress.' },
        ] }),
      }
      if (currentStep) {
        await db.updateTable('agent_session_step')
          .set({ checkpoint_json: { ...currentStep.checkpoint_json, proactive_topic_receipt: receipt } })
          .where('tenant_id', '=', scope.tenantId).where('session_id', '=', run.sessionId)
          .where('run_id', '=', run.runId).where('id', '=', currentStep.id).execute()
      }
      return { ...receipt, ...openThoughts(), ...(memoryPass && { memory_pass_created: !existing }) }
    }
    if (this.db.isTransaction) return write(this.db)
    const commit = () => this.db.transaction().execute(write)
    return commit().catch(error => {
      // The unit write inside runs under short lock and statement limits, so it never holds the run's
      // rows for long. A limit that fires rolls everything back; the evidence found before stays
      // valid and is checked again in the new transaction. Once more, then the error is the answer.
      const code = (error as { code?: unknown } | null)?.code
      if (code !== '57014' && code !== '55P03') throw error
      return commit()
    })
  }

  private async saveFindings(db: Kysely<Database>, runScope: KnowledgeRunScope | undefined,
    thought: ProactiveThought, findings: NonNullable<ThoughtChanges['findings']>,
    preparedQuotes: ReadonlyMap<string, PreparedSaraConclusionQuote>): Promise<FindingResult[]> {
    const [{ formatRunQuoteSources, writeSaraConclusion }, { KnowledgeRunAuthorityError, requireKnowledgeRunAuthority }] = await Promise.all([
      import('./atomic-units/SaraConclusionWriter'),
      import('./atomic-units/KnowledgeRunAuthority'),
    ])
    const results: FindingResult[] = []
    const saved = new Map(thought.findings.map(finding => [finding.unit_id, finding]))
    const unverifiedFindings = new Map((thought.unverifiedFindings ?? []).map(finding => [finding.statement, finding]))
    const keepUnverifiedFinding = (index: number, statement: string, message: string, runSources?: RunQuoteSources) => {
      unverifiedFindings.set(statement, { statement })
      results.push({ index, status: 'stored_as_thought',
        message: runSources ? `${message} ${formatRunQuoteSources(runSources)}` : message,
        ...(runSources && { run_sources: runSources }) })
    }
    for (const [index, finding] of findings.entries()) {
      if (!runScope) {
        results.push({ index, status: 'rejected', reason: 'ACTIVE_RUN_REQUIRED' })
        continue
      }
      try {
        if (!finding.source_quote?.trim()) {
          await requireKnowledgeRunAuthority(db, runScope)
          if (redactSensitiveText(finding.statement) !== finding.statement) {
            results.push({ index, status: 'rejected', reason: 'RUN_STATEMENT_SENSITIVE_CONTENT' })
          } else if (!finding.statement.trim()) {
            results.push({ index, status: 'rejected', reason: 'CONCLUSION_STATEMENT_REQUIRED' })
          } else {
            keepUnverifiedFinding(index, finding.statement, 'Saved as an unverified finding on this thought. No quote was supplied.')
          }
          continue
        }
        const outcome = await writeSaraConclusion(db, {
          scope: runScope,
          statement: finding.statement,
          thought: { number: thought.n, title: thought.title, sources: thought.sources.map(({ ref }) => ref),
            quote: finding.source_quote },
          preparedQuote: preparedQuotes.get(finding.source_quote),
        })
        if (outcome.status === 'activated' && outcome.unitId && outcome.statement) {
          saved.set(outcome.unitId, { unit_id: outcome.unitId, statement: outcome.statement })
          unverifiedFindings.delete(finding.statement)
          results.push({ index, status: 'saved', unit_id: outcome.unitId })
        } else if (outcome.status === 'rejected' && outcome.reason === 'TOPIC_QUOTE_NOT_OBSERVED') {
          keepUnverifiedFinding(index, finding.statement, 'Saved as an unverified finding on this thought. The quote could not be verified.',
            outcome.run_sources)
        } else {
          results.push({ index, status: 'rejected', reason: outcome.reason ?? 'CONCLUSION_NOT_ACTIVATED',
            ...(outcome.run_sources && { run_sources: outcome.run_sources }) })
        }
      } catch (error) {
        if (!(error instanceof KnowledgeRunAuthorityError)) throw error
        results.push({ index, status: 'rejected', reason: 'ACTIVE_RUN_REQUIRED' })
      }
    }
    thought.findings = [...saved.values()]
    if (unverifiedFindings.size || thought.unverifiedFindings) thought.unverifiedFindings = [...unverifiedFindings.values()]
    return results
  }
}
