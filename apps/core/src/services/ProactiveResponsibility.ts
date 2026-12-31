import * as agentSessionRepository from '../db/repositories/agentSession'
import * as emailMessageRepository from '../db/repositories/emailMessage'
import { agentRunHasLivenessSql } from './AgentSessionAbandonmentService'
import { sql, type Kysely } from 'kysely'
import type { Database } from '../config/database'
import { ReadAdapterRequestError } from './read-adapters/ReadAdapter'

/** Ownership of a case is distinct from the existence of a tool or a table. */
export const PROACTIVE_RESPONSIBILITIES = [
  { case_type: 'incoming_reply_draft', label: 'Reply draft for incoming mail', owner: 'Mail routine', plan: '8.3', built: false, state_store: 'outbound_draft (drafts only; routine not built)' },
  { case_type: 'incoming_unanswered_resurface', label: 'Bring an unanswered incoming mail back up', owner: 'Mail routine', plan: '8.7', built: false, state_store: 'email_thread.waiting_on (reader only; routine not built)' },
  { case_type: 'outgoing_missing_reply', label: 'Outgoing mail without a reply', owner: 'Outgoing-mail routine', plan: '8.7 B', built: false, state_store: null },
  { case_type: 'reply_evidence', label: 'Evidence that the user replied', owner: 'Canonical reply evidence', plan: '8.18', built: true, state_store: 'email_reply_judgment / email_message' },
  { case_type: 'recurring_work', label: 'Recurring work with fixed instructions', owner: 'Routines', plan: '9.1 / 9.4 / 9.7', built: true, built_scope: 'Routine mechanism; each standard routine is checked separately', state_store: 'automation / automation_run' },
  { case_type: 'routine_failure', label: 'A routine failed', owner: 'Routine failure notification', plan: '9.5', built: true, state_store: 'automation_run / user_notification' },
  { case_type: 'briefing_preparation', label: 'Briefing, workspace picture and meeting preparation', owner: 'Canonical briefing and preparation paths', plan: 'B-30 / 1.66 / 10.24', built: true, built_scope: 'Stored briefing and workspace picture; a specific meeting preparation is checked separately', state_store: 'lagebild_section; specific preparation ownership is checked separately' },
  { case_type: 'mail_knowledge', label: 'Knowledge from mail', owner: 'Canonical knowledge pipeline', plan: '1.24 / 1.28', built: true, state_store: 'Atomic Units / Object Wiki; no separate background store' },
  { case_type: 'task_execution', label: 'Task execution by an AI employee', owner: 'Canonical task sessions', plan: '5.38 / B-34', built: true, state_store: 'task / task_result / agent_session / agent_session_run' },
  { case_type: 'system_issue', label: 'Report a system defect or an uncovered case', owner: 'Planner report (Stage 1)', plan: '10.55', built: true, built_scope: '10.55 Stage 1 only; 10.56 is not confirmed built', state_store: 'Existing sara-to-session-workspace outbox' },
] as const

interface Scope { tenantId: string; userId: string }
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** The caller has just admitted this exact thread through the existing mail reader. */
export async function findOpenBackgroundThreadDraft(db: Kysely<Database>, scope: Scope & { threadId: string }) {
  return emailMessageRepository.findOpenBackgroundThreadDraft({ ...scope, trx: db })
}

/** Body-free canonical admission before a B draft can disclose an existing draft reference. */
export async function readBackgroundReplyThread(db: Kysely<Database>, scope: Scope & { replyMessageId: string }) {
  if (!UUID.test(scope.replyMessageId)) throw new ReadAdapterRequestError('invalid_request', 'A reply requires the observed original message ID.')
  const { ProcessingEmailRetrievalGatewayService } = await import('./retrieval/EmailRetrievalGatewayService')
  const ref = `email_message:${scope.replyMessageId}`
  const metadata = await new ProcessingEmailRetrievalGatewayService(db).readSourceTitleMetadata({
    tenantId: scope.tenantId, userId: scope.userId, recordRefs: [ref],
  })
  if (!metadata.some(row => row.ref === ref))
    throw new ReadAdapterRequestError('not_found', 'The reply source is not currently readable. No draft was created.')
  const message = await emailMessageRepository.findBackgroundReplyThread({ ...scope, trx: db })
  if (!message?.thread_id) throw new ReadAdapterRequestError('not_found', 'The reply thread is unavailable. No draft was created.')
  return message.thread_id
}

/** Small code register, with current state only for an explicitly admitted object. Never wakes B. */
export async function readProactiveResponsibility(db: Kysely<Database>, scope: Scope & { recordRef?: string }): Promise<Array<Record<string, unknown>>> {
  if (!scope.tenantId || !scope.userId) throw new ReadAdapterRequestError('invalid_request', 'Responsibility requires the authenticated workspace user.')
  const rows: Array<Record<string, unknown>> = PROACTIVE_RESPONSIBILITIES.map(entry => ({ ...entry,
    responsibility: entry.built ? 'owned' : 'free', state: entry.built ? 'not_checked' : 'not_built',
    state_scope: 'register_only',
  }))
  if (!scope.recordRef) return rows
  const [kind, objectId, extra] = scope.recordRef.split(':')
  if (extra || !UUID.test(objectId ?? '')) throw new ReadAdapterRequestError('invalid_request', 'Use the exact object reference returned by a reader.')
  const { createProcessingReadAdapterRegistry, readWorkspaceDomain } = await import('./read-adapters/ReadAdapterRegistry')
  const registry = createProcessingReadAdapterRegistry(db)
  const domain = ({ email_thread: 'email', email_message: 'email', task: 'task', calendar_event: 'calendar',
    person: 'contact', contact: 'contact', company: 'company' } as const)[kind as 'task']
  if (!domain) throw new ReadAdapterRequestError('invalid_request', 'This object type has no admitted responsibility-state read. Read the register without record_ref.')
  const input = { tenantId: scope.tenantId, userId: scope.userId, domain, answerContract: 'verify' as const, count: 1,
    ...(domain === 'task' ? { sourceDisclosure: true } : {}),
    ...(kind === 'email_thread' ? { readMode: 'thread', threadRef: scope.recordRef }
      : { readMode: 'detail', recordRef: kind === 'contact' ? `person:${objectId}` : scope.recordRef }) }
  const result = await readWorkspaceDomain(registry, input as import('./read-adapters/ReadAdapterRegistry').WorkspaceReadInput)
  if (!result.records.length || result.meta.read_outcome || result.meta.answerability.answerability === 'INSUFFICIENT')
    throw new ReadAdapterRequestError('not_found', 'The object is not currently readable; its responsibility state is unknown.')
  const setState = (caseType: string, state: unknown) => {
    const row = rows.find(row => row.case_type === caseType)!
    row.current_state = state; row.state_scope = 'admitted_object'; row.object_ref = scope.recordRef
  }
  if (kind === 'email_message' || kind === 'email_thread') {
    const threadRef = kind === 'email_thread' ? scope.recordRef : result.records[0]?.thread_ref
    const threadId = typeof threadRef === 'string' && threadRef.startsWith('email_thread:') ? threadRef.slice(13) : null
    if (threadId && UUID.test(threadId)) {
      const draft = await findOpenBackgroundThreadDraft(db, { ...scope, threadId })
      setState('incoming_reply_draft', { routine: 'not_built', existing_draft_ref: draft ? `outbound_draft:${draft.id}` : null,
        rule: 'one_thread_one_draft; revise the existing SARA-created draft under the same id when facts change; never create a parallel draft; human-created drafts are read-only and a human edit requires asking first' })
      setState('outgoing_missing_reply', { routine: 'not_built', responsibility: 'free' })
    }
    if (kind === 'email_message') {
      const { EmailReplyJudgmentService } = await import('./EmailReplyJudgmentService')
      const judgment = await new EmailReplyJudgmentService(db as never).latest({ ...scope, emailId: objectId })
      setState('reply_evidence', judgment ? { state: judgment.state, source: judgment.source,
        reason: judgment.reason, revoked: judgment.revoked_at !== null } : { state: 'not_assessed' })
    }
  }
  if (kind === 'task') {
    const { proactiveSessionVisibility } = await import('./ProactivePrivacy')
    const sessions = await (async () => { const rows = []; let after: string | null = null; do { const page = await agentSessionRepository.listProactiveTaskLivenessSessionsPage(agentSessionRepository.agentSessionScope(scope.tenantId, db), objectId, scope.userId, { after }); rows.push(...page.rows); after = page.next } while (after); return rows })()
    setState('task_execution', { task_status: result.records[0].status ?? 'unknown', sessions,
      instruction: 'Read existing results; the listed sessions have observed runtime liveness (is_running=true). Do not take over their running work; status alone is not liveness.' })
  }
  if (kind === 'calendar_event') {
    const sections = await db.selectFrom('lagebild_section').select(['section', 'state', 'as_of'])
      .where('tenant_id', '=', scope.tenantId).where('user_id', '=', scope.userId)
      .where(sql<boolean>`COALESCE(payload->'source_refs','[]'::jsonb) ? ${scope.recordRef}`).orderBy('section').execute()
    setState('briefing_preparation', { stored_briefing_sections: sections,
      preparation: 'not_checked; this register does not replace the existing preparation reader' })
  }
  return rows
}
