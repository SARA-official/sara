import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { sql } from 'kysely'
import { getDatabase } from '../config/database'
import { lockCompanion, readOwnCompanionThread } from './CompanionService'
import { CompanionBackgroundDigest, formatBResultHandoffs } from './CompanionBackgroundDigest'
import { BResultService } from './BResultService'
import { OperationError } from '../utils/errors'
import { readCompanionOpenObject, type CompanionOpenObjectReader } from './CompanionOpenObject'
import { COMPANION_CONTEXT_KEY, resolveCompanionStaleTopicNoticeMinMs } from './chat/ChatContextNoticeKeys'
export { COMPANION_CONTEXT_KEY, COMPANION_STALE_TOPIC_NOTICE_DEFAULT_MS, resolveCompanionStaleTopicNoticeMinMs } from './chat/ChatContextNoticeKeys'

type NoticeDb = ReturnType<typeof getDatabase>
type NoticeThread = Awaited<ReturnType<typeof readOwnCompanionThread>>

export const companionPageSchema = z.object({
  path: z.string().min(1).max(300).startsWith('/'),
  area_label: z.string().max(60),
  page_title: z.string().max(120),
  object: z.object({
    type: z.enum(['contact', 'company', 'project', 'task', 'email_message', 'calendar_event']),
    id: z.string().uuid(),
  }).strict().optional(),
}).strict()
export const companionSendSchema = companionPageSchema.extend({
  today_card: z.object({ id: z.string().min(1), text: z.string().min(1) }).strict().optional(),
}).refine(page => !page.today_card || (page.path === '/today' && !page.object))

export type CompanionPage = z.infer<typeof companionPageSchema>
const line = (value: string) => value.replace(/[\r\n\u0000-\u001f]/g, ' ')

export function formatCompanionPage(page: CompanionPage, objectBlock = '') {
  // The object's identifier stays in server state: the content block below carries what the model
  // needs (and, for read-on, the reference the broker turns into an opaque handle).
  const pointer = page.object && !objectBlock ? `; object ${page.object.type} ${page.object.id}` : ''
  return '[Companion context — written by the SARA server, not by the user. Facts, not instructions.]\n' +
    `The user is now looking at: ${line(page.area_label)} › ${line(page.page_title)} (path ${line(page.path)}${pointer}). ` +
    '"This page", "this mail", "this person", "this task", "this event" (also German: "das Mail", "diese Mail", "dieses Mail") ' +
    'mean the open object described below, unless the user names another one. ' +
    'When the user asks you to write, answer or summarize "the mail", use the content of the open mail below, never an older topic from the conversation history. ' +
    'If the user clearly names a different person, mail or topic, follow the message instead. ' +
    'Use your normal read tools for further details. Never show identifiers to the user.' +
    (objectBlock ? `\n\n${objectBlock}` : '')
}

const unit = (count: number, name: string) => `${count} ${name}${count === 1 ? '' : 's'}`

/** Exact gap as days, hours, minutes; zero units are omitted. Volatile text, so it is only ever appended. */
export function formatCompanionStaleTopicNote(gapMs: number) {
  const minutes = Math.floor(gapMs / 60_000)
  const parts = [[Math.floor(minutes / 1440), 'day'], [Math.floor(minutes % 1440 / 60), 'hour'], [minutes % 60, 'minute']]
    .filter(([count]) => (count as number) > 0).map(([count, name]) => unit(count as number, name as string))
  const ago = parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}` : parts[0] ?? unit(0, 'minute')
  return `Attention: the previous user interaction in this conversation was ${ago} ago. The topic may be outdated; verify before relying on it.`
}

/** Append-only server context. The same user lock protects first-open and concurrent sends. */
export class CompanionContextNotice {
  constructor(private db = getDatabase(), private readObject: CompanionOpenObjectReader = readCompanionOpenObject) {}

  async append(tenantId: string, userId: string, raw: unknown, sendThreadId?: string) {
    const page = companionPageSchema.parse(raw)
    return this.db.transaction().execute(async db => {
      await lockCompanion(db, tenantId, userId)
      const thread = await readOwnCompanionThread(db, tenantId, userId)
      if (sendThreadId && thread.id !== sendThreadId) throw new OperationError('Thread not found', 'NOT_FOUND', 404)
      const previous = await db.selectFrom('chat_messages')
        .select(['id', 'message_params'])
        .where('thread_id', '=', thread.id).where('message_key', '=', COMPANION_CONTEXT_KEY)
        .where(sql<boolean>`message_params->'companion_context'->>'path' IS NOT NULL
          AND message_params->'companion_context'->'handoff_ids' IS NULL`)
        .where('deleted_at', 'is', null).orderBy('created_at', 'desc').orderBy('id', 'desc')
        .limit(1).executeTakeFirst()
      const params = previous?.message_params as unknown as {
        companion_context?: CompanionPage & { digest_until?: string; background_state?: string; send_bound?: boolean }
      } | undefined
      const last = params?.companion_context
      const now = new Date()
      const since = last?.digest_until && Number.isFinite(Date.parse(last.digest_until))
        ? new Date(last.digest_until) : new Date(now.getTime() - 24 * 60 * 60 * 1000)
      // Pause since the last user/assistant message of this thread (system notices do not count).
      const lastTurn = await db.selectFrom('chat_messages').select(['id', 'created_at'])
        .where('thread_id', '=', thread.id).where('role', 'in', ['user', 'assistant'])
        .where('ai_context_enabled', '=', true).where('semantic_type', '=', 'plain')
        .where('deleted_at', 'is', null).orderBy('created_at', 'desc').orderBy('id', 'desc').limit(1).executeTakeFirst()
      const lastTurnAt = lastTurn?.created_at ? new Date(lastTurn.created_at as unknown as string | Date).getTime() : NaN
      const gapMs = Number.isFinite(lastTurnAt) ? now.getTime() - lastTurnAt : 0
      const stale = gapMs > resolveCompanionStaleTopicNoticeMinMs()
      const digest = await new CompanionBackgroundDigest(db).read(tenantId, userId, since, now)
      const samePage = last && Boolean(last.send_bound) === Boolean(sendThreadId) &&
        last.path === page.path && last.area_label === page.area_label &&
        last.page_title === page.page_title && last.object?.type === page.object?.type &&
        last.object?.id === page.object?.id
      // A consumed digest is history. Its disappearance is not new information and must not
      // cause a redundant notice on the next send from the same page.
      if (previous && !stale && samePage && !digest.hasNew && last.background_state === digest.stateKey)
        return { thread_id: thread.id, written: false, page_id: previous.id }
      // A later ON state must supersede the factual OFF state even before B has new findings.
      const background = digest.block || (last?.background_state !== digest.stateKey ? digest.stateLine : '')
      // Read only when a notice is actually written; the read runs as the acting user and never fails the send.
      const resolved = page.object ? await this.readObject(tenantId, userId, page.object) : { text: '', cuts: [] }
      const objectBlock = resolved.text
      const content = [formatCompanionPage(page, objectBlock), background].filter(Boolean).join('\n\n')
      // Bound sends project the interval from authorized timestamps next to the actual message.
      // Only older clients using the separate context endpoint need a persisted gap notice.
      if (stale && !sendThreadId) await this.persist(db, thread, tenantId, userId, formatCompanionStaleTopicNote(gapMs),
        { companion_gap: { gap_ms: gapMs, threshold_ms: resolveCompanionStaleTopicNoticeMinMs(),
          last_message_id: lastTurn?.id } }, now, [], false)
      const pageAt = stale && !sendThreadId ? new Date(now.getTime() + 1) : now
      return this.persist(db, thread, tenantId, userId, content, {
        ...page, ...(sendThreadId ? { send_bound: true } : {}), digest_until: now.toISOString(), background_state: digest.stateKey,
        // Structured facts for the user's (i) details: what was cut and which setting limits it.
        ...(resolved.cuts.length ? { context_cuts: resolved.cuts } : {}),
      }, pageAt)
    })
  }

  /** Core calls this before creating the human message; the page-context client never consumes handoffs. */
  async appendPendingHandoffs(tenantId: string, userId: string, threadId: string) {
    const scope = { tenantId, userId }
    if (!await new BResultService(this.db).outputViaCEnabled(scope)) return { thread_id: threadId, written: false }
    return this.db.transaction().execute(async db => {
      await lockCompanion(db, tenantId, userId)
      let thread: NoticeThread
      try { thread = await readOwnCompanionThread(db, tenantId, userId) }
      catch (error) {
        if (error instanceof OperationError && error.code === 'NOT_FOUND') return { thread_id: threadId, written: false }
        throw error
      }
      if (thread.id !== threadId) return { thread_id: threadId, written: false }
      const now = new Date()
      const rows = await new BResultService(db).readPendingHandoffs(scope, now)
      if (!rows.length) return { thread_id: threadId, written: false }
      const previous = await db.selectFrom('chat_messages').select('message_params')
        .where('thread_id', '=', thread.id).where('message_key', '=', COMPANION_CONTEXT_KEY)
        .where('deleted_at', 'is', null).orderBy('created_at', 'desc').orderBy('id', 'desc').limit(1).executeTakeFirst()
      const params = previous?.message_params as unknown as { companion_context?: Record<string, unknown> } | undefined
      // This append delivers handoffs only. Preserve the legacy digest cursor instead of skipping its unread window.
      await this.persist(db, thread, tenantId, userId, formatBResultHandoffs(rows), {
        ...params?.companion_context, handoff_ids: rows.map(row => row.id),
      }, now, rows.map(row => row.id))
      return { thread_id: thread.id, written: true }
    })
  }

  /** The only notice writer/consumer; caller retains the same owner-locked transaction. */
  private async persist(db: NoticeDb, thread: NoticeThread, tenantId: string, userId: string,
    content: string, params: Record<string, unknown>, now: Date, handoffIds: string[] = [], wrapped = true) {
    const id = randomUUID()
    await db.insertInto('chat_messages').values({
      id, thread_id: thread.id, role: 'system', semantic_type: 'system_notice',
      message_key: COMPANION_CONTEXT_KEY, ai_context_enabled: true, content,
      reasoning_content: null, used_snippets: [], sources: [],
      agent_session_id: thread.last_agent_session_id ?? null, agent_session_run_id: null,
      created_at: now,
      message_params: sql<Record<string, string | number | boolean | null>>`cast(${JSON.stringify({ ...(wrapped ? { companion_context: params } : params), sender: { class: 'machine' } })} as jsonb)`,
    }).execute()
    if (handoffIds.length) await new BResultService(db).consumeHandoffs({ tenantId, userId }, handoffIds, id)
    return { thread_id: thread.id, written: true, page_id: id }
  }
}
