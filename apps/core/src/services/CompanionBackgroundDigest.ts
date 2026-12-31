import { readableByChat } from './chat/chatMessageContext'
import * as agentSessionRepository from '../db/repositories/agentSession'
import { sql } from 'kysely'
import { getDatabase } from '../config/database'
import {
  loadCanonicalPromptPreferences,
  resolveCanonicalPromptTemporalContext,
  resolveServerTimeZone,
} from '../ai-employees/canonical/promptContext'
import { metadataMap } from '../ai-employees/canonical/tools/metadata'
import { PROACTIVE_KEY, type ProactiveSettings } from './ProactivePolicy'
import { BResultService } from './BResultService'
export { formatBResultHandoffs } from './companion/formatBResultHandoffs'

export const COMPANION_BACKGROUND_OFF = 'My background work is switched off. The user can switch it on under Settings › SARA › Proactive.'
const sideEffectTools = Object.entries(metadataMap).filter(([, value]) => value.side_effects).map(([key]) => key)
const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
const text = (value: unknown): string => typeof value === 'string'
  ? value.replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '[internal identifier]').replace(/[\r\n]+/g, ' ').trim() : ''

interface BackgroundDigest {
  block: string; stateKey: string; hasNew: boolean; stateLine?: string
}

/** Only named receipt fields are read; raw tool output is never turned into a digest. */
function receiptTitle(value: unknown): string {
  const root = object(value)
  let payload = root.tool_result ?? root.result ?? value
  // Canonical steps persist executor JSON as a serialized tool_result, including task_create.
  if (typeof payload === 'string') {
    try { payload = JSON.parse(payload) } catch { return '' }
  }
  const result = object(payload)
  const receipt = object(result.canonical_receipt ?? result.receipt)
  for (const item of [receipt, object(result.task), object(result.note), object(result.company), object(result.contact), result]) {
    const title = text(item.title ?? item.name ?? item.subject)
    if (title) return title
  }
  return ''
}

/** W3 is a read of the user's existing B only: it never initializes, wakes or changes it. */
export class CompanionBackgroundDigest {
  constructor(private db = getDatabase()) {}

  async read(tenantId: string, userId: string, since: Date, until: Date = new Date()): Promise<BackgroundDigest> {
    const row = await this.db.selectFrom('user_settings').select('value')
      .where('tenant_id', '=', tenantId).where('user_id', '=', userId).where('key', '=', PROACTIVE_KEY).executeTakeFirst()
    const settings = row?.value as ProactiveSettings | undefined
    const results = new BResultService(this.db)
    const viaC = await results.outputViaCEnabled({ tenantId, userId })
    if (!settings?.enabled) return { block: COMPANION_BACKGROUND_OFF, stateKey: 'off', hasNew: false }
    // Do not trust a stale binding to make another user's conversation readable.
    const thread = await this.db.selectFrom('chat_threads').select('id')
      .where('tenant_id', '=', tenantId).where('id', '=', settings.thread_id)
      .where('owner_user_id', '=', userId).executeTakeFirst()
    if (!thread) throw new Error('COMPANION_BACKGROUND_BINDING_UNAVAILABLE')
    const [session, preferences, notifications, replies, steps] = await Promise.all([
      agentSessionRepository.readCompanionSessionRecheck(agentSessionRepository.agentSessionScope(tenantId, this.db), settings.session_id, settings.thread_id),
      loadCanonicalPromptPreferences(this.db, tenantId, userId),
      this.db.selectFrom('user_notification')
        .select(['created_at', 'title', 'body', 'metadata', 'resolved_at', sql<number>`count(*) over ()`.as('total_count')])
        .where('tenant_id', '=', tenantId).where('user_id', '=', userId).where('type', '=', 'sara.info')
        .where('created_at', '>', since).where('created_at', '<=', until)
        .$if(viaC, query => query.where(sql<boolean>`NOT EXISTS(SELECT 1 FROM public.b_result result
          WHERE result.tenant_id=user_notification.tenant_id AND result.user_id=user_notification.user_id
            AND result.producer_kind='b' AND result.id::text=user_notification.metadata->>'b_result_id')`))
        .orderBy('created_at', 'desc').orderBy('id', 'desc').limit(10).execute(),
      this.db.selectFrom('chat_messages')
        // Messages inherit tenant scope from their owning thread; Schema V1 has no
        // chat_messages.tenant_id column. Keep both tenant and user on the canonical join.
        .innerJoin('chat_threads as owner_thread', 'owner_thread.id', 'chat_messages.thread_id')
        .select(['chat_messages.created_at', 'chat_messages.content', sql<number>`count(*) over ()`.as('total_count')])
        .where('owner_thread.tenant_id', '=', tenantId).where('owner_thread.owner_user_id', '=', userId)
        .where('chat_messages.thread_id', '=', settings.thread_id)
        .where('chat_messages.role', '=', 'assistant').where(readableByChat({ tenantId, userId }))
        .where('chat_messages.created_at', '>', since).where('chat_messages.created_at', '<=', until)
        .$if(viaC, query => query.where(sql<boolean>`NOT EXISTS(SELECT 1 FROM public.b_result result
          WHERE result.tenant_id=owner_thread.tenant_id AND result.user_id=owner_thread.owner_user_id
            AND result.producer_kind='b' AND result.result_kind='report'
            AND result.provenance->>'message_id'=chat_messages.id::text)`))
        .orderBy('chat_messages.created_at', 'desc').orderBy('chat_messages.id', 'desc').limit(3).execute(),
      agentSessionRepository.listCompanionBackgroundStepsPage(agentSessionRepository.agentSessionScope(tenantId, this.db), { sessionId: settings.session_id, userId, sideEffectTools, since, until, viaC }).then(page => page.rows),
    ])
    if (!session) throw new Error('COMPANION_BACKGROUND_SESSION_UNAVAILABLE')
    const stateKey = JSON.stringify({ enabled: true, next_recheck_at: session.next_recheck_at?.toISOString() ?? null })
    const hasNew = notifications.length + replies.length + steps.length > 0
    const temporal = resolveCanonicalPromptTemporalContext({ settingsTimeZone: preferences.settings_time_zone,
      browserTimeZone: null, serverTimeZone: resolveServerTimeZone() })
    const time = (value: Date) => new Intl.DateTimeFormat('en-GB', { timeZone: temporal.time_zone,
      dateStyle: 'full', timeStyle: 'medium' }).format(value)
    const stateLine = `My background work is switched on; next scheduled wake: ${session.next_recheck_at ? time(session.next_recheck_at) : 'none'}.`
    if (!hasNew) return { block: '', stateKey, hasNew: false, stateLine }
    const lines = [
      `My own background work since ${time(since)} (I did this myself as SARA in the background; speak about it as your own work, with its true state: prepared is not sent):`,
      stateLine,
    ]
    for (const notice of notifications) {
      const meta = object(notice.metadata)
      lines.push(`- Info from SARA at ${time(notice.created_at)}: ${text(notice.title)} — ${text(notice.body)} (time-critical: ${meta.urgency === 'time_critical'}; decision needed: ${meta.needs_decision === true}; done: ${Boolean(notice.resolved_at)}).`)
    }
    for (const reply of replies) {
      const content = reply.content ?? ''
      lines.push(`- My background reply at ${time(reply.created_at)}: ${text(content.slice(0, 600))}${content.length > 600 ? ' [preview: first 600 characters; full reply in Settings › SARA › Proactive conversation]' : ''}`)
    }
    for (const step of steps) {
      const title = receiptTitle(step.result_json)
      lines.push(`- My action at ${time(step.created_at)}: ${step.tool_key}; result status: ${text(step.result_status)}${title ? `; object: ${title}` : ''}.`)
    }
    for (const [label, rows, path] of [
      ['Info from SARA', notifications, 'the notification bell'],
      ['background replies', replies, 'Settings › SARA › Proactive conversation'],
      ['actions', steps, 'Settings › SARA › Proactive run details'],
    ] as const) {
      const total = Number(rows[0]?.total_count ?? 0)
      if (total > rows.length) lines.push(`Coverage: ${rows.length} of ${total} ${label} shown, newest first; ${total - rows.length} omitted from this bounded preview. Complete history is available in ${path}; do not imply this preview is complete.`)
    }
    return { block: lines.join('\n'), stateKey, hasNew: true }
  }
}
