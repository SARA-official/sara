import { sql, type Transaction, type Kysely } from 'kysely'
import { z } from 'zod'
import { getChatTurnSnapshotScope, readChatTurnStableSnapshot } from '../chat/ChatTurnSnapshot'
import { withheldChatSource } from '../../db/operations/chatSource'
import type { Database } from '../../config/database'
import { readCompletedBrowserTiming } from '../../observability/logolytics'
import { executeReadOnlyDatabaseTransaction } from '../../config/database-query-access'
import { READ_SHAPE_KINDS } from './answerability'

type Binding = { tenantId: string; userId: string; threadId: string; messageId: string }
type Run = {
  session: string; agent: string; turn: string; build: string | null; requestKey: string | null; created: Date; question: string
  asked: Date; answered: Date; started: Date; completed: Date; test: boolean; chatTitle: string | null
  pages: { build_times?: string[] | null; shape: string | null; status: string; complete: boolean | null; more: boolean | null; pages: number }[]
}

// Only descendants of one traversal share this map. There is no reuse between disclosure
// checks, transactions, actors or turns. Store settled results only, so cycles never await themselves.
export type MeasuredRuns = Map<string, Run | null>

// The two messages and their turn identify the observed task. No prompt, response body, raw
// tool payload or diagnostic file becomes a workspace record. A release has its own local clock.
/** The completed turns behind these answers, as far as the reader still has them. What the answers rest on is not judged here. */
async function completedRuns(db: Transaction<Database>, reader: Pick<Binding, 'tenantId' | 'userId'>,
  bindings: readonly Pick<Binding, 'threadId' | 'messageId'>[], withPages: boolean) {
  return (await sql<Run & { thread: string; answer: string }>`
    SELECT h.id AS thread, a.id AS answer, t.agent_session_id AS session, t.agent_id AS agent, t.id AS turn, h.created_at AS created, h.title AS "chatTitle", q.id AS question, q.created_at AS asked,
      a.created_at AS answered, t.created_at AS started, t.completed_at AS completed,
      CASE WHEN t.last_worker_release_sha = t.ingress_release_sha THEN t.last_worker_release_sha END AS build,
      t.demo_hot_request_key AS "requestKey",
      (h.title ~ '^TEST([[:space:]]|$)' OR q.message_params->>'origin' IN ('acceptance','lane_test')
        OR q.message_params #>> '{sender,class}' = 'owner_delegate') IS TRUE AS test,
      ${withPages ? sql`coalesce((SELECT jsonb_agg(p ORDER BY p.shape, p.status, p.complete, p.more) FROM (
        SELECT b.result_json #>> '{result,read_adapter_meta,query_shape}' AS shape,
          b.status, b.result_json #> '{result,read_adapter_meta,coverage,complete_for_request}' AS complete,
          b.result_json #> '{result,read_adapter_meta,coverage,has_more}' AS more, count(*)::int AS pages,
          jsonb_agg(DISTINCT b.plan_json #>> '{runtime_build,build_time}') FILTER (
            WHERE b.plan_json #>> '{runtime_build,build_commit}' = t.last_worker_release_sha
              AND b.plan_json #>> '{runtime_build,build_dirty}' IS DISTINCT FROM 'true'
              AND b.plan_json #>> '{runtime_build,build_time}' IS NOT NULL) AS build_times
        FROM public.tool_broker_run b
        WHERE b.tenant_id = t.tenant_id AND b.agent_session_run_id = r.id AND b.capability_id = 'workspace.read'
        GROUP BY 1,2,3,4
      ) p), '[]'::jsonb)` : sql`'[]'::jsonb`} AS pages
    FROM public.chat_turn t
    JOIN public.chat_threads h ON h.id = t.thread_id AND h.tenant_id = t.tenant_id
      AND h.owner_user_id = t.requested_by_user_id AND h.visibility = 'private'
    JOIN public.chat_messages a ON a.id = t.final_message_id AND a.thread_id = h.id AND a.chat_turn_id = t.id
      AND a.role = 'assistant' AND a.semantic_type = 'plain' AND a.message_key IS NULL
      AND a.ai_context_enabled AND a.deleted_at IS NULL AND a.superseded_by_message_id IS NULL
    JOIN public.chat_messages q ON q.id = t.user_message_id AND q.thread_id = h.id
      AND q.role = 'user' AND q.semantic_type = 'plain' AND q.message_key IS NULL
      AND q.ai_context_enabled AND q.deleted_at IS NULL AND q.superseded_by_message_id IS NULL
      AND (q.message_params #>> '{sender,user_id}' IS NULL OR q.message_params #>> '{sender,user_id}' = h.owner_user_id::text)
    JOIN public.agent_session_run r ON r.tenant_id = t.tenant_id AND r.id = a.agent_session_run_id
      AND r.session_id = t.agent_session_id AND r.chat_turn_id = t.id AND r.finished_at IS NOT NULL AND r.run_type='manual'
    WHERE t.tenant_id = ${reader.tenantId}::uuid AND t.requested_by_user_id = ${reader.userId}::uuid
      AND t.tenant_id = public.app_current_tenant_id() AND t.requested_by_user_id = public.app_current_user_id()
      AND (h.id, a.id) IN (SELECT * FROM unnest(${bindings.map(binding => binding.threadId)}::uuid[], ${bindings.map(binding => binding.messageId)}::uuid[]))
      AND t.status = 'completed' AND t.completed_at >= t.created_at AND t.cancel_requested_at IS NULL
      AND NOT EXISTS (SELECT FROM public.object_ref withheld WHERE withheld.tenant_id = t.tenant_id
        AND ((withheld.object_type = 'chat_message' AND withheld.object_id IN (q.id,a.id))
          OR (withheld.object_type = 'chat_thread' AND withheld.object_id = h.id))
        AND ${withheldChatSource(reader.userId)})
  `.execute(db)).rows
}

const runKey = (input: Binding) => JSON.stringify([input.tenantId, input.userId, input.threadId, input.messageId])

/** The run of this answer. Anything but exactly one matching turn establishes none. */
function runOf(rows: Awaited<ReturnType<typeof completedRuns>>, binding: Pick<Binding, 'threadId' | 'messageId'>): Run | null {
  const [found, second] = rows.filter(row => row.thread === binding.threadId.toLowerCase() && row.answer === binding.messageId.toLowerCase())
  if (!found || second) return null
  const { thread: _thread, answer: _answer, ...run } = found
  return run
}

/** The runs of several measured answers, read in one statement, for a caller that checks all those answers itself in one
 * step: `runIn` then takes a run from the returned map. Never hand that map to another check. */
export async function measuredRuns(db: Transaction<Database>, reader: Pick<Binding, 'tenantId' | 'userId'>,
  bindings: readonly Pick<Binding, 'threadId' | 'messageId'>[], checked: MeasuredRuns): Promise<MeasuredRuns> {
  const runs: MeasuredRuns = new Map(checked)
  const found = await completedRuns(db, reader, bindings, false)
  for (const binding of bindings) runs.set(runKey({ ...reader, ...binding }), runOf(found, binding))
  return runs
}

export const runIn = (runs: MeasuredRuns, reader: Pick<Binding, 'tenantId' | 'userId'>, binding: Pick<Binding, 'threadId' | 'messageId'>) =>
  runs.get(runKey({ ...reader, ...binding })) ?? null

/** Of these completed runs the ones whose answer rests on something the reader no longer has are closed. All answers in one check. */
async function closeWithheld(db: Transaction<Database>, reader: Pick<Binding, 'tenantId' | 'userId'>,
  bindings: readonly Pick<Binding, 'threadId' | 'messageId'>[], runs: MeasuredRuns, ancestors: ReadonlySet<string>) {
  const found = bindings.filter(binding => runIn(runs, reader, binding))
  if (!found.length) return
  const { withheldHistoryAnswers } = await import('../../ai-employees/canonical/start/previousEvidence')
  const hidden = await withheldHistoryAnswers(db, reader.tenantId, reader.userId,
    found.map(binding => binding.messageId.toLowerCase()), ancestors, runs)
  for (const binding of found) if (hidden.has(binding.messageId.toLowerCase())) runs.set(runKey({ ...reader, ...binding }), null)
}

const inTransaction = <T>(db: Kysely<Database>, read: (tx: Transaction<Database>) => Promise<T>) =>
  db.isTransaction ? read(db as Transaction<Database>) : executeReadOnlyDatabaseTransaction(db, read, 'repeatable read')

/** The completed runs behind several answers, each only if its answer may still be shown: one statement for the runs and
 * one common check of the answers. Read them with `runIn`. */
export function readAuthorizedRuns(db: Kysely<Database>, reader: Pick<Binding, 'tenantId' | 'userId'>,
  bindings: readonly Pick<Binding, 'threadId' | 'messageId'>[], ancestors: ReadonlySet<string> = new Set(),
  checked: MeasuredRuns = new Map()): Promise<MeasuredRuns> {
  return inTransaction(db, async tx => {
    const open = bindings.filter(binding => !ancestors.has(binding.messageId) && !checked.has(runKey({ ...reader, ...binding })))
    if (!open.length) return checked
    const runs = await measuredRuns(tx, reader, open, checked)
    await closeWithheld(tx, reader, open, runs, ancestors)
    return runs
  })
}

export function readAuthorizedRun(db: Kysely<Database>, input: Binding, withPages = false): Promise<Run | null> {
  return inTransaction(db, async tx => {
    const runs: MeasuredRuns = new Map([[runKey(input), runOf(await completedRuns(tx, input, [input], withPages), input)]])
    await closeWithheld(tx, input, [input], runs, new Set())
    return runIn(runs, input, input)
  })
}

export async function completedBrowserTiming(input: Pick<Binding, 'tenantId' | 'threadId' | 'userId'>,
  run: Pick<Run, 'requestKey' | 'turn' | 'build'>) {
  const requestKey = run.requestKey?.split(':').at(-1)
  if (!run.build || !requestKey || !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(requestKey)) return null
  const { resolveChatMessageIdempotencyKey } = await import('../chat/ChatAdmissionService')
  if (resolveChatMessageIdempotencyKey({ ...input, headerValue: requestKey, fallbackTraceId: '' }) !== run.requestKey)
    return null
  return readCompletedBrowserTiming({ tenantId: input.tenantId, turnId: run.turn, userId: input.userId,
    workerBuild: run.build, requestKey })
}

const timestamp = z.iso.datetime({ offset: true })

// Compare the complete internal identities, never a short prefix or two clocks. Group
// numbers are local to the current comparison and cannot be carried across turns.
export async function measuredBuild(input: Pick<Binding, 'tenantId' | 'userId'>, run: Pick<Run, 'build' | 'pages' | 'started'>) {
  const unknown = { build_time: null, build_group: null }
  if (!run.build || !/^[0-9a-f]{40}$/i.test(run.build)) return unknown
  const times = new Set(run.pages.flatMap(page => page.build_times ?? []).map(time =>
    timestamp.safeParse(time).success ? Date.parse(time) : NaN))
  const [time] = times
  const build_time = times.size === 1 && time !== undefined && time <= run.started.getTime() ? new Date(time).toISOString() : null
  const scope = getChatTurnSnapshotScope()
  if (!scope?.turnId || scope.tenantId !== input.tenantId) return { build_time, build_group: null }
  const builds = await readChatTurnStableSnapshot('measured-builds:' + input.userId, async () => new Map<string, number>())
  if (!builds.has(run.build)) builds.set(run.build, builds.size + 1)
  return { build_time, build_group: builds.get(run.build)! }
}

export async function chatRunSummary(db: Kysely<Database>, input: Binding) {
  const run = await readAuthorizedRun(db, input, true)
  if (!run) return null
  const browser = await completedBrowserTiming(input, run)
  const ref = 'chat_thread:' + input.threadId
  return {
    refs: [ref, 'chat_message:' + run.question, 'chat_message:' + input.messageId],
    record: { ref: 'chat_message:' + input.messageId, thread_ref: ref, title: run.chatTitle || 'Chat', created_at: run.created.toISOString(),
      question_ref: 'chat_message:' + run.question, question_at: run.asked.toISOString(),
      answer_ref: 'chat_message:' + input.messageId, answer_at: run.answered.toISOString(),
      test_material: run.test, started_at: run.started.toISOString(), completed_at: run.completed.toISOString(),
      server_ms: run.completed.getTime() - run.started.getTime(), browser_first_text_ms: browser,
      ...await measuredBuild(input, run),
      pages: run.pages.map(page => ({
        mode: page.shape && Object.hasOwn(READ_SHAPE_KINDS, page.shape) ? page.shape : 'unknown',
        status: page.status, count: page.pages, complete: page.complete, more: page.more,
      })) },
  }
}
