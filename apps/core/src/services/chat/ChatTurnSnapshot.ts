import type { DelegationReceipt } from '../../coordination/delegation/handover'
import type { CanonicalAgentOperationIdentity } from '../DatabaseTenantContext'
import { AsyncLocalStorage } from 'node:async_hooks'
import type { QuestionUnitPayload } from '../../db/repositories/atomicUnitKnowledge'

/**
 * A turn-bound read snapshot: one chat turn reads the session, run, turn and thread rows (and
 * derived lists) at most once per phase and shares them across every service that needs the same
 * row. It is created per executing turn by `withCanonicalAgentChatPromptTurn`, is discarded when
 * that async scope ends, and never survives into another turn.
 *
 * Phase boundaries clear the cells (`refreshChatTurnSnapshot`), so a value that may have changed
 * between phases is read again instead of being carried over. Values a turn changes inside the
 * phase, such as a terminal run state, are written at the place that changes them
 * (`writeChatTurnSnapshot`); the abort/lease check keeps its own fresh read and is not served from
 * here.
 */
export interface ChatTurnSnapshotScope {
  /** By signed cursor fingerprint. Null means issued, a count means delivery later withheld evidence (zero for a quote alone). */
  overviewDeliveries?: Map<string, number | null>
  readOrderedKnowledge?: ReturnType<typeof import('../../ai-employees/canonical/runtime/chatKnowledge').createChatKnowledgeReader>
  preparationGuard?: ReturnType<typeof chatPreparationGuard>
  tenantId: string
  threadId: string | null
  turnId: string | null
  sessionId: string | null
  subjectDeliveries?: import('../atomic-units/SubjectWorkingStateProjection').SubjectDelivery[]
  comparisonTest?: ComparisonTestBinding
  enqueueComparison?: (runId: string) => Promise<void>
  knowledge?: {
    params: { context_mode: string; context_package_version: string; knowledge_context_tokens: number; knowledge_context_tokens_method: 'chars_div3' }
    delivery?: { mandatoryBindings: Record<string, string>; evaluatedBindings: Record<string, string>
      remaining: number; unjudged: number }
    /** The relevance pass runs beside the first main call; round two collects its card. */
    deferred?: import('./ChatQuestionContextPackage').DeferredQuestionRelevance
    compare?: {
      // Older encrypted jobs may still carry the 1.116 comparison inputs.
      no_working_state?: string
      workingSubjects?: string[]
      questionComparison?: import('./ChatQuestionContextPackage').QuestionComparison
      deferredQuestion?: import('./ChatQuestionContextPackage').DeferredQuestion
      legacyMemory?: { revision: string | null; message?: string }
      comparisonBindings?: Record<string, string>
      comparisonReceiver?: 'owner' | 'test' | 'planner'
      no_focus?: string
      search?: import('./ChatQuestionContextPackage').NoFocusSearch
      failure?: string
      visible: string
      legacy: string
      package_top10: string
      top10Markdown: string
      selected: string[]
      shown: string[]
    }
  }
}

// Count logical workload calls, not retries. The scope survives context refreshes,
// but is never shared between turns. From the 61st call of a workload on, the call
// is not made and ChatPreparationJudgmentsStopped is thrown; the turn itself goes on.
export class ChatPreparationJudgmentsStopped extends Error {
  constructor(readonly workload: string, readonly count: number) {
    super(`CHAT_PREPARATION_JUDGMENTS_STOPPED:${workload}:${count}`)
  }
}

export function chatPreparationGuard(report: (workload: string, count: number) => Promise<void>) {
  const calls = new Map<string, number>()
  // Never aborted: a runaway no longer ends the turn. Kept for callers that combine signals.
  const controller = new AbortController()
  async function dispatch<T>(workload: string, signal: AbortSignal | undefined,
    call: (signal: AbortSignal, started?: () => void) => Promise<T>): Promise<T> {
    signal?.throwIfAborted()
    const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal
    const count = (calls.get(workload) ?? 0) + 1
    calls.set(workload, count)
    if (count < 61) return call(combined)
    if (count === 61) await report(workload, count)
    throw new ChatPreparationJudgmentsStopped(workload, count)
  }
  return Object.assign(dispatch, { signal: controller.signal })
}

interface ChatTurnSnapshotStore {
  scope: ChatTurnSnapshotScope
  cells: Map<string, Promise<unknown>>
  delegationReads?: Map<string, DelegationReceipt>
  questionPayloads?: Map<string, { rows: Map<string, QuestionUnitPayload>; reused: number }>
  /** Identity only: a value fixed for the whole turn, which a phase boundary must not clear. */
  stable: Map<string, Promise<unknown>>
}

const snapshotStorage = new AsyncLocalStorage<ChatTurnSnapshotStore>()

export function runWithChatTurnSnapshot<T>(scope: ChatTurnSnapshotScope, execute: () => T): T {
  return snapshotStorage.run({ scope, cells: new Map(), stable: new Map() }, execute)
}

export function getChatTurnSnapshotScope(): ChatTurnSnapshotScope | null {
  return snapshotStorage.getStore()?.scope ?? null
}

// These are historical read receipts only. They survive a phase refresh, but
// never supply action permissions or cross a chat turn boundary.
export function recordChatDelegationRead(operation: CanonicalAgentOperationIdentity, receipt: DelegationReceipt) {
  const store = snapshotStorage.getStore()
  if (!store || !operation.turnId || !operation.threadId || operation.tenantId !== store.scope.tenantId ||
      operation.threadId !== store.scope.threadId || operation.turnId !== store.scope.turnId ||
      (store.scope.sessionId && operation.sessionId !== store.scope.sessionId)) return
  store.delegationReads ??= new Map()
  const { delegation_id, delegated_task_id, task_version } = receipt
  store.delegationReads.set(delegation_id + ':' + task_version, { delegation_id, delegated_task_id, task_version })
}

// Both reply writers use the same server-owned turn binding, never message or tool input.
export function chatKnowledgeReplyParams(tenantId: string, threadId: string, turnId: string) {
  const scope = getChatTurnSnapshotScope()
  if (scope?.tenantId !== tenantId || scope.threadId !== threadId || scope.turnId !== turnId) return undefined
  const receipts = snapshotStorage.getStore()?.delegationReads
  return receipts?.size ? { ...scope.knowledge?.params, delegation_handovers: [...receipts.values()] }
    : scope.knowledge?.params
}

/**
 * Read one value at most once per phase. The key must already name every scope id that could
 * change the answer (tenant, thread, turn, session, row id); the store itself is per turn, so a
 * caller with a different tenant or row composes a different key rather than reading a stale row.
 * Outside a turn the fetch runs directly and nothing is remembered.
 */
export function readChatTurnSnapshot<T>(key: string, fetch: () => Promise<T>): Promise<T> {
  const store = snapshotStorage.getStore()
  if (!store) return fetch()
  const cached = store.cells.get(key)
  if (cached) return cached as Promise<T>
  const pending = fetch()
  store.cells.set(key, pending)
  // A failed read must not poison later phases with the same rejection.
  void pending.catch(() => { if (store.cells.get(key) === pending) store.cells.delete(key) })
  return pending
}

/**
 * Read one turn identity at most once for the whole turn.
 *
 * Only for values that cannot change while the turn runs (row ids, tenant, thread, hat, profile).
 * State that can change inside the turn (status, cancellation, cursors) must stay on the fresh path;
 * a phase boundary does not clear these cells, because the identity it names is still the same row.
 */
export function readChatTurnStableSnapshot<T>(key: string, fetch: () => Promise<T>): Promise<T> {
  const store = snapshotStorage.getStore()
  if (!store) return fetch()
  const cached = store.stable.get(key)
  if (cached) return cached as Promise<T>
  const pending = fetch()
  store.stable.set(key, pending)
  void pending.catch(() => { if (store.stable.get(key) === pending) store.stable.delete(key) })
  return pending
}

/** A value this turn itself just changed, carried forward for the rest of the phase. */
export function writeChatTurnSnapshot<T>(key: string, value: T): void {
  snapshotStorage.getStore()?.cells.set(key, Promise.resolve(value))
}

/** Whether a phase already holds this cell, without reading anything. */
export function peekChatTurnSnapshot<T>(key: string): Promise<T> | undefined {
  return snapshotStorage.getStore()?.cells.get(key) as Promise<T> | undefined
}

/** Phase boundary: every shape is read fresh again. */
export function refreshChatTurnSnapshot(): void {
  const store = snapshotStorage.getStore()
  if (!store) return
  store.cells.clear()
  store.questionPayloads = new Map()
}

// The context loader opens this phase. Tool calls and comparison jobs never inherit its rows.
export function chatQuestionPayloads(input: {
  tenantId: string; userId: string; memoryThreadId?: string; memoryReceiver?: string
}) {
  const store = snapshotStorage.getStore()
  if (!store?.questionPayloads || !store.scope.turnId || store.scope.tenantId !== input.tenantId ||
      !input.memoryThreadId || input.memoryThreadId !== store.scope.threadId || !input.memoryReceiver) return
  const key = JSON.stringify([input.userId, input.memoryReceiver])
  const current = store.questionPayloads.get(key)
  if (current) return current
  const created = { rows: new Map<string, QuestionUnitPayload>(), reused: 0 }
  store.questionPayloads.set(key, created)
  return created
}

export function releaseChatQuestionPayloads() {
  const store = snapshotStorage.getStore()
  if (store) delete store.questionPayloads
}

/** The snapshot key for a run's immutable terminal state. */
export function chatRunTerminalStateKey(tenantId: string, runId: string): string {
  return `chat:run_terminal_state:${tenantId}:${runId}`
}
// S12 is injected by the internal Demo runner only. Nothing in an HTTP body,
// header, test actor or thread title can create this request-local binding.
export type ComparisonTestBinding = {
  runId: string
  caseId: string
  digest: string
  mode: 'disabled' | 'immediate' | 'deferred'
  tenantId: string
  userId: string
  threadId: string
  turnId: string
  version: string
  permissions: string
  delegateSession: string
}
export const comparisonTestIngress = new AsyncLocalStorage<ComparisonTestBinding>()

export function requireComparisonDemo() {
  const url = new URL(process.env.DATABASE_URL ?? 'about:blank')
  if (process.env.SARA_RUNTIME_ENVIRONMENT !== 'demo' || url.hostname !== '127.0.0.1' ||
      url.port !== '55322' || url.pathname !== '/postgres') throw new Error('COMPARE_DEMO_REQUIRED')
}

// Reuse the same TEST authority as chat ingress. Re-read the membership and
// thread on each side of the queue, without trusting the captured role.
export async function comparisonTestPermissions(db: import('kysely').Kysely<import('../../config/database').Database>,
  input: Pick<ComparisonTestBinding, 'tenantId' | 'userId' | 'threadId' | 'delegateSession'>) {
  requireComparisonDemo()
  const { SARA_OWNER_TENANT_ID } = await import('../../config/ownerTenant')
  const { TenantAccessService } = await import('../TenantAccessService')
  const { SARA_CHIEF_OF_STAFF_AGENT_KEY } = await import('../standardEmployees')
  const { canMarkTestProvenance } = await import('../../routes/runTestProvenance')
  const { tenantId, userId, threadId, delegateSession } = input
  if (tenantId !== SARA_OWNER_TENANT_ID) throw new Error('COMPARE_TEST_TENANT')
  const access = await new TenantAccessService({ db }).resolveTenantContextFresh({ userId, requestedTenantId: tenantId })
  if (access.tenantId !== tenantId || !access.tenantRole || !await canMarkTestProvenance({
    tenantId, user: { id: userId, is_platform_admin: access.isPlatformAdmin },
  } as import('fastify').FastifyRequest)) throw new Error('COMPARE_TEST_ACCESS')
  const thread = await db.selectFrom('chat_threads as h')
    .innerJoin('chat_delegate_session as d', join => join.onRef('d.tenant_id', '=', 'h.tenant_id')
      .onRef('d.user_id', '=', 'h.owner_user_id').on('d.session_id', '=', delegateSession))
    .select(['h.title', 'h.visibility', 'h.hat_id'])
    .select(eb => eb.selectFrom('agent as a').select('a.id').whereRef('a.tenant_id', '=', 'h.tenant_id')
      .where('a.status', '=', 'active').where(q => q.or([q('a.id', '=', q.ref('h.assigned_agent_id')),
        q.and([q('h.assigned_agent_id', 'is', null), q('a.agent_key', '=', SARA_CHIEF_OF_STAFF_AGENT_KEY)])]))
      .as('agent_id'))
    .select(eb => eb.selectFrom('tenant_settings').select('value').whereRef('tenant_id', '=', 'h.tenant_id')
      .where('key', '=', 'chat.context_mode').as('setting'))
    .where('h.tenant_id', '=', tenantId).where('h.owner_user_id', '=', userId)
    .where('h.id', '=', threadId).where('h.is_archived', '=', false).executeTakeFirst()
  if (!thread?.agent_id || !/^TEST(?:\s|$)/u.test(thread.title ?? '') ||
      (thread.setting != null && (thread.setting as { mode?: string }).mode !== 'package_dynamic'))
    throw new Error('COMPARE_TEST_THREAD')
  return JSON.stringify([userId, access.tenantRole, access.isPlatformAdmin, 'owner_delegate', 'test',
    thread.visibility, thread.hat_id, thread.agent_id])
}

export async function readComparisonTestBinding(db: import('kysely').Kysely<import('../../config/database').Database>,
  scope: { tenantId: string; threadId: string; userId: string; turnId: string }, version: string) {
  requireComparisonDemo()
  const { sql } = await import('kysely')
  const event = await db.selectFrom('chat_turn as t')
    .innerJoin('chat_messages as m', join => join.onRef('m.id', '=', 't.user_message_id').onRef('m.thread_id', '=', 't.thread_id'))
    .innerJoin('agent_session_pending_event as e', join => join.onRef('e.tenant_id', '=', 't.tenant_id')
      .onRef('e.session_id', '=', 't.agent_session_id')
      .on(sql<boolean>`e.dedupe_key = 'chat:user_message:' || t.thread_id || ':' || t.user_message_id`))
    .select(sql<ComparisonTestBinding | null>`e.event_payload->'comparison_test'`.as('binding'))
    .select(['t.status', 't.final_message_id'])
    .where('t.id', '=', scope.turnId).where('t.tenant_id', '=', scope.tenantId)
    .where('t.thread_id', '=', scope.threadId).where('t.requested_by_user_id', '=', scope.userId)
    .where('m.deleted_at', 'is', null).where('m.superseded_by_message_id', 'is', null)
    .where('m.ai_context_enabled', '=', true).where('m.role', '=', 'user')
    .where(sql<boolean>`m.message_params #>> '{sender,class}' = 'owner_delegate'
      and md5(m.content) = e.event_payload #>> '{comparison_test,digest}'
      and e.event_payload->>'chat_turn_id' = t.id::text and e.event_payload->>'test_actor' = 'lane:comparison-s12'`)
    .executeTakeFirst()
  const test = event?.binding
  if (!event || !test) return
  if (!test.runId || !test.caseId || !test.delegateSession || test.turnId !== scope.turnId ||
      test.tenantId !== scope.tenantId || test.userId !== scope.userId || test.threadId !== scope.threadId ||
      test.version !== version || !['disabled', 'immediate', 'deferred'].includes(test.mode) ||
      test.permissions !== await comparisonTestPermissions(db, test)) throw new Error('COMPARE_TEST_BINDING_CHANGED')
  return { test, delivered: event.status === 'completed' && !!event.final_message_id }
}
