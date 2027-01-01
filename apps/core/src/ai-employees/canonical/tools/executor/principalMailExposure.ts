import { normalizeLegacyToolName, withLegacyToolNames } from '@sara/contracts'
import { agentSessionScope, getSessionPrincipalMailMarkerSummary, listSessionPrincipalMailHistoryPage } from '../../../../db/repositories/agentSession'
import { runWithPrincipalMailAudit } from '../../../../services/logging/AuditLogService'
import { sql } from 'kysely'
import { getReferenceStore, mergePrincipalMailRead, type CanonicalAgentToolReferenceStore } from './references'
import { formatStructuredErrorWithDerivedRecovery } from './errors'
import type { CanonicalAgentExecutorInput, Db } from './shared'
import { readsOtherDomains } from '../../../../services/read-adapters/workspaceReadRequest'
import { foreignTaskHumanAuthors, loadTaskHumanAuthors } from '../../sources/taskHumanAuthors'

/**
 * Principal-mail exposure guard. Session mail exposure survives continuations through the runtime
 * reference snapshots. The output-writer registry retains every privacy refusal boundary; mail
 * provenance is recorded by the existing transactional audit writer, never in user content.
 */

/** Tools whose result is the content of a mailbox. */
export const PRINCIPAL_MAIL_READ_TOOLS: ReadonlySet<string> = new Set([
  'crm_contact_enrich_from_mail',
  'crm_contact_photo_candidates',
  'email_message_lookup_one',
  'email_message_read',
  'email_message_lookup_many',
  'email_message_search',
  'email_message_search_text',
  'email_thread_lookup_one',
  'email_thread_read',
  'email_thread_lookup_many',
  'email_thread_search',
  'email_thread_search_text',
  'email_classification_read',
])

/**
 * Tools refused without a principal, or while mail access is withdrawn: the mail readers plus the
 * email-backed research tools that act as `requestedBy` (opportunity research is owner-scoped by
 * #1292; case research and the evidence dossier by #1294 slice B).
 */
export const PRINCIPAL_MAIL_REFUSED_TOOLS: ReadonlySet<string> = new Set([
  ...PRINCIPAL_MAIL_READ_TOOLS,
  'opportunity_research',
  'evidence_dossier_create',
  'evidence_dossier_get',
])

/**
 * Readers that can return mail-derived content (owner-scoped on their own branches). A successful
 * result with content marks the session; they are not refused here, their owners scope them.
 */
const MAIL_DERIVED_READ_TOOLS: ReadonlySet<string> = new Set([
  'opportunity_research',
  'evidence_research_status_read',
  'item_open_questions_read',
  'evidence_dossier_create',
  'evidence_dossier_get',
  'known_item_lookup_one',
  'known_item_lookup_many',
  'known_item_bundle_read',
  'item_facts_read',
  'document_facts_read',
  'item_relationships_read',
  'source_chain_trace',
  'document_lookup_one',
  'document_text_read',
  'document_text_search',
  'document_find',
  'connected_system_read',
  'connected_result_read',
  'connected_system_operations_list',
  'source_summary_create',
])

/** All output writers remain guarded; user payloads are never annotated. */
export const LABELLED_OUTPUT_FIELDS: Readonly<Record<string, readonly never[]>> = {
  user_info_send: [],
  task_comment_create: [],
  person_question_ask: [],
  task_wait: [],
  task_result_create: [],
  task_result_update: [],
  task_create: [],
  initiative_create: [],
  board_create: [],
  board_field_create: [],
  board_field_update: [],
  board_field_archive: [],
  board_field_options_replace: [],
  task_update: [],
  task_delete: [],
  document_place: [],
  crm_contact_enrich_from_mail: [],
  crm_contact_create: [],
  crm_contact_update: [],
  crm_contact_photo_set: [],
  crm_contact_trash: [],
  crm_contact_merge: [],
  company_create: [],
  company_update: [],
  company_restore: [],
  company_acceptance_decide: [],
  company_acceptance_revoke_decision: [],
  company_acceptance_add_evidence: [],
  company_acceptance_revoke_evidence: [],
  calendar_event_create: [],
  calendar_event_update: [],
  calendar_event_cancel: [],
  email_draft_create: [],
  email_draft_review_comment: [],
  task_subtask_create: [],
  task_subtask_update: [],
  employee_hidden_work_create: [],
  team_message_send: [],
  knowledge_entry_propose: [],
  relationship_propose: [],
  evidence_report_create: [],
  helper_run_start: [],
}

export const PRINCIPAL_MAIL_REFUSAL_NO_PRINCIPAL =
  'Mail access needs a workspace user this run acts for, and this run has none.'
export const PRINCIPAL_MAIL_REFUSAL_NOT_TASK_OWNER =
  'Mail access only on runs started by the task owner.'
export const PRINCIPAL_MAIL_REFUSAL_FOREIGN_CONTENT =
  'Mail access only on tasks whose content comes only from the task owner.'
export const PRINCIPAL_MAIL_REFUSAL_HISTORY_TOO_LARGE =
  "Mail access unavailable: this task's history is too large to verify who wrote it."
export const PRINCIPAL_MAIL_REFUSAL_TAINTED =
  'Mail access paused: this run read content from other members.'
export const PRINCIPAL_MAIL_REFUSAL_DIFFERENT_USER =
  "Mail access unavailable: this session already contains another workspace user's mail."
export const PRINCIPAL_MAIL_REFUSAL_IMPLICIT_REPORT =
  'Evidence report creation after reading mail in this session requires an explicit title and Markdown.'
/*
 * Decided 2026-10-01: reading mail no longer locks a session out of web, Tool Broker,
 * connectors (e.g. Moco), subprocesses or delegation. The session-wide outbound refusal blocked
 * ordinary work ("Moco is locked in this session after mails were read") and is removed; mail
 * access itself stays principal-scoped; derived output provenance is recorded in audit history.
 */

/**
 * Readers whose results can hold content another member wrote (tasks, notes, documents), by how
 * their authorship is decided. A read of such content taints the run (`recordForeignContentTaint`).
 * CRM records, system data and mail are not member-authored and never taint.
 */
const MEMBER_CONTENT_BY_AUTHOR_FIELDS = new Set([
  'note_lookup_one',
  'document_lookup_one',
  'document_text_read',
  'document_text_search',
  'document_find',
])
/** Member-content routes whose explicit author fields are still inspected when present. */
const MEMBER_CONTENT_AUTHOR_INSPECTED_TOOLS: ReadonlySet<string> = new Set([
  ...MEMBER_CONTENT_BY_AUTHOR_FIELDS,
  'item_facts_read',
  'document_facts_read',
  'item_relationships_read',
  'known_item_lookup_one',
  'known_item_lookup_many',
  'known_item_bundle_read',
  'item_open_questions_read',
  'source_chain_trace',
  'workspace_read',
  'connected_system_read',
])
const MEMBER_CONTENT_WORKSPACE_READ_DOMAINS = new Set([
  'task',
  'note',
  'document',
  'knowledge',
  'chat',
])
const MEMBER_CONTENT_BROKER_ENTITY = /note|task|document|file|doc|comment|page/i
const HUMAN_AUTHOR_KEYS = new Set([
  'created_by',
  'created_by_user_id',
  'created_by_user_profile_id',
  'author_user_id',
  'author_user_profile_id',
  'owner_id',
  'owner_user_id',
])

/** Session-scoped record that the session read its principal's mail. */
export interface CanonicalAgentPrincipalMailRead {
  /** The acting user whose mail was read; null when it cannot be named. */
  authUserId: string | null
  /** Unknown historical reader identity remains a notice, never evidence of a foreign reader. */
  legacyUnconfirmed?: boolean
  /** Timestamp of a current-rights mail re-read attempt; it does not prove ownership. */
  legacyReReadAt?: string | null
  /** Two durable known readers cannot both be this run's single acting principal. */
  conflictingReaders?: boolean
  /** Historical in-process field retained for old callers; never applied to content. */
  label?: string
  /** Mails that earlier turns of this conversation had read, for the audit of what is written now. */
  earlierMailRefs?: readonly string[]
}

const EMPTY_RESULT_KEYS = [
  'results',
  'items',
  'messages',
  'threads',
  'matches',
  'records',
  'objects',
  'candidates',
  'hits',
  'data',
  'sources',
  'units',
  'segments',
  'rows',
  'entries',
]

/** Bound the legacy fallback scan; overflow is treated as unknown mail exposure. */
const MAX_LEGACY_PRINCIPAL_MAIL_STEPS = 256

/**
 * True when a reader answered with content: not a structured error, not the typed `insufficient`
 * answer, and not an empty result (no rows in any of its result lists, a zero count, or
 * `found: false`). An unrecognised non-empty shape counts, so the guard errs toward recording exposure.
 */
export function toolResultCarriesMailContent(result: string): boolean {
  if (!result.trim()) return false
  let parsed: unknown
  try {
    parsed = JSON.parse(result)
  } catch {
    return true
  }
  if (Array.isArray(parsed)) return parsed.length > 0
  if (!parsed || typeof parsed !== 'object') return parsed !== null && parsed !== ''
  const record = parsed as Record<string, unknown>
  if (typeof record.error_code === 'string') return false
  if (record.status === 'insufficient') return false
  if (record.found === false) return false
  for (const key of ['count', 'total', 'total_count', 'result_count']) {
    if (record[key] === 0) return false
  }
  const lists = EMPTY_RESULT_KEYS.filter((key) => Array.isArray(record[key]))
  if (lists.length > 0 && lists.every((key) => (record[key] as unknown[]).length === 0)) {
    const otherContent = Object.entries(record).some(
      ([key, value]) =>
        !EMPTY_RESULT_KEYS.includes(key) &&
        ['body', 'body_text', 'content', 'text', 'markdown', 'summary'].includes(key) &&
        typeof value === 'string' &&
        value.trim().length > 0
    )
    return otherContent
  }
  return true
}

const MAIL_PROVIDER_PATTERN = /mail|gmail|outlook|imap|exchange|microsoft|google/i

/**
 * A broker read or explore that explicitly names only non-mail providers (Moco, Dolibarr, ...)
 * and no mail capability cannot return mailbox content. Counting it as a mail read disabled every
 * further broker call in the session after the first one. Unnamed or mail providers still count.
 */
function isExplicitNonMailBrokerCall(toolName: string, payloadValue: unknown): boolean {
  if (toolName !== 'connected_system_read' && toolName !== 'connected_system_operations_list') {
    return false
  }
  const payload = (payloadValue ?? {}) as Record<string, unknown>
  const providers = [
    ...(typeof payload.provider === 'string' ? [payload.provider] : []),
    ...(Array.isArray(payload.providers)
      ? payload.providers.filter((value): value is string => typeof value === 'string')
      : []),
  ]
  if (providers.length === 0) return false
  if (providers.some((provider) => MAIL_PROVIDER_PATTERN.test(provider))) return false
  const capability = typeof payload.capability_id === 'string' ? payload.capability_id : ''
  return !MAIL_PROVIDER_PATTERN.test(capability)
}

function readsMailTool(toolName: string, payloadValue: unknown): boolean {
  if (PRINCIPAL_MAIL_READ_TOOLS.has(toolName)) return true
  if (MAIL_DERIVED_READ_TOOLS.has(toolName)) {
    return !isExplicitNonMailBrokerCall(toolName, payloadValue)
  }
  if (toolName !== 'workspace_read') return false
  // workspace_read is a union discriminated by `domain`; only its email domain reads mail.
  const payload = (payloadValue ?? {}) as Record<string, unknown>
  return payload.domain === 'email'
}

function readsMail(input: CanonicalAgentExecutorInput): boolean {
  return readsMailTool(input.toolName, input.payload)
}

function contactPhotoResultCarriesMail(toolName: string, result: string): boolean {
  try {
    const body = JSON.parse(result)
    if (toolName === 'crm_contact_photo_set') {
      return body?.status === 'photo_set' && typeof body.source?.email_message_id === 'string'
    }
    return (Array.isArray(body?.candidates) && body.candidates.some((photo: { source: string }) => photo.source === 'mail')) ||
      body?.mail_images_unavailable?.count > 0 || body?.withheld_no_ai > 0
  } catch {
    return toolResultCarriesMailContent(result)
  }
}

/** Dispatcher hook: marks the session once a mail reader answered with content. */
export function recordPrincipalMailRead(input: CanonicalAgentExecutorInput, result: string): void {
  const photoSetReadMail = input.toolName === 'crm_contact_photo_set' &&
    contactPhotoResultCarriesMail(input.toolName, result)
  const mailOfOtherDomains = input.toolName === 'workspace_read' && readsOtherDomains(input.payload) &&
    result.includes('"email_message:')
  if (!readsMail(input) && !photoSetReadMail && !mailOfOtherDomains) return
  const exposure = input.referenceStore?.principalMailRead
  // Only a current canonical mailbox read can refresh an unknown reader. A generic
  // asset/context read does not prove that historical mail belonged to the current user.
  const currentMailboxRead = photoSetReadMail || PRINCIPAL_MAIL_READ_TOOLS.has(input.toolName) ||
    (input.toolName === 'workspace_read' && (input.payload as { domain?: unknown })?.domain === 'email')
  if (exposure && currentMailboxRead && input.userId && !exposure.conflictingReaders &&
    (!exposure.authUserId || exposure.authUserId === input.userId) &&
    (!exposure.authUserId || exposure.legacyUnconfirmed)) {
    exposure.legacyUnconfirmed = true
    // Even an empty/insufficient fresh read is an attempt, not proof of a different owner.
    exposure.legacyReReadAt = new Date().toISOString()
  }
  const carriesMail = input.toolName === 'crm_contact_photo_candidates'
    ? contactPhotoResultCarriesMail(input.toolName, result)
    : toolResultCarriesMailContent(result)
  if (!carriesMail) return
  const store = getReferenceStore(input)
  if (!exposure) {
    store.principalMailRead = { authUserId: input.userId ?? null }
    return
  }
  if (currentMailboxRead && input.userId && !exposure.conflictingReaders &&
    (!exposure.authUserId || exposure.authUserId === input.userId)) {
    exposure.authUserId = input.userId
  }
}

/**
 * A chat turn carries results of earlier turns of the asking person only: a turn starts only for the
 * owner of a private chat (readChatSource), the history reads the steps of her own turns
 * (compactionOriginalQuery) and a kept conversation is taken over for the same person only
 * (carriedProof.ts). Another member's results never reach her start (test
 * mail-read-state.integration.spec.ts), so she is the reader of every mail among them. Where one of
 * them read mail, the run holds that from its start, as it does while it reads mail itself. Taken from
 * the history the start has already loaded.
 */
export function rememberEarlierMailRead(
  store: CanonicalAgentToolReferenceStore,
  history: ReadonlyArray<{ kind: string; tool?: string; failed?: boolean; sourceRefs: readonly string[] }>,
  principalUserId: string
): void {
  const refs = new Set<string>()
  let read = false
  for (const row of history) {
    if (row.kind !== 'tool_result' || row.failed) continue
    const mails = row.sourceRefs.filter(ref => /^email_(?:message|thread):/.test(ref))
    if (!mails.length && !PRINCIPAL_MAIL_READ_TOOLS.has(row.tool ?? '')) continue
    read = true
    for (const ref of mails) refs.add(ref)
  }
  if (read) store.principalMailRead = { authUserId: principalUserId, earlierMailRefs: [...refs] }
}

/** Dynamic runtime evidence, after history; never a new fixed prompt/cache prefix. */
export function principalMailLegacyNotice(store: CanonicalAgentToolReferenceStore): string | null {
  const exposure = store.principalMailRead
  if (!exposure || exposure.conflictingReaders ||
    (exposure.authUserId && !exposure.legacyUnconfirmed)) return null
  return exposure.legacyReReadAt
    ? `could not confirm who owns these mails, re-read at ${exposure.legacyReReadAt} using current live mail permissions. ${exposure.authUserId ? 'Only freshly returned mail is confirmed by that read.' : 'That read did not confirm a reader or return usable mail.'} Older unconfirmed references remain unknown, not proof of another user's ownership.`
    : 'could not confirm who owns these mails; no current re-read yet. Re-read the needed mail with the current canonical mail tools and current permissions before relying on historical mail content. Missing reader identity does not prove another user owns it.'
}

/**
 * Why the run may not use its principal's mail right now, or null: no principal, mail access
 * withdrawn for the run (another member redirected it, or another human's content arrived), or the
 * loop's re-check of the task content rule refuses. A refusal found by the re-check is kept for the
 * rest of the run; a failed re-check refuses.
 */
export async function currentMailAccessRefusal(
  input: CanonicalAgentExecutorInput
): Promise<string | null> {
  const exposure = input.referenceStore?.principalMailRead
  if (exposure?.conflictingReaders || (exposure?.authUserId && exposure.authUserId !== input.userId)) {
    return PRINCIPAL_MAIL_REFUSAL_DIFFERENT_USER
  }
  const known =
    input.referenceStore?.principalMailRefusal ??
    input.runtime?.principalRefusal ??
    (input.userId ? null : PRINCIPAL_MAIL_REFUSAL_NO_PRINCIPAL)
  if (known || !input.runtime?.mailAccessCheck) return known
  const checked = await input.runtime
    .mailAccessCheck()
    .catch(() => PRINCIPAL_MAIL_REFUSAL_FOREIGN_CONTENT)
  if (checked) getReferenceStore(input).principalMailRefusal = checked
  return checked
}

function refusalError(message: string, toolName: string, reason: string): string {
  return formatStructuredErrorWithDerivedRecovery({
    error_code: 'POLICY_DENIED',
    message: `${message} Do not retry this tool in this run; tell the human.`,
    detected: { tool_name: toolName, reason },
    recovery_code: 'human_notice_required',
    runtime_retryable: false,
    planner_retryable: false,
  })
}

/**
 * Dispatcher hook, before a tool's payload or handler runs. Refused with a reason the human is
 * told:
 *
 * - a mail reader or email-backed research tool, whenever the run may not use its principal's mail;
 * - a mail-derived reader (prepared objects, context packs, assets, broker reads, email-domain
 *   workspace reads) on a run WITH a principal whose mail access the content rule withdrew — with a
 *   principal those readers return the principal's mail. Without a principal they are scoped by
 *   their owners and return none;
 * - an output writer, once the session holds the principal's mail, on a run that may not use it
 *   (no principal, or other members contributed content): audit provenance does not authorize exposure; mail
 *   already in the context must not flow into output others read.
 */
export async function principalMailRefusal(
  input: CanonicalAgentExecutorInput,
  db?: Db
): Promise<string | null> {
  const exposure = input.referenceStore?.principalMailRead
  const payload =
    input.payload && typeof input.payload === 'object'
      ? (input.payload as Record<string, unknown>)
      : null
  const explicitEvidenceReport =
    typeof payload?.title === 'string' &&
    payload.title.trim().length > 0 &&
    typeof payload.markdown === 'string' &&
    payload.markdown.trim().length > 0
  const implicitEvidenceReport =
    input.toolName === 'evidence_report_create' && !explicitEvidenceReport
  if (exposure && implicitEvidenceReport) {
    return refusalError(
      PRINCIPAL_MAIL_REFUSAL_IMPLICIT_REPORT,
      input.toolName,
      'principal_mail_implicit_output_blocked'
    )
  }
  if (PRINCIPAL_MAIL_REFUSED_TOOLS.has(input.toolName)) {
    const message = await currentMailAccessRefusal(input)
    return message ? refusalError(message, input.toolName, 'principal_mail_access_refused') : null
  }
  if (readsMail(input)) {
    if (!input.userId) return null
    const message = await currentMailAccessRefusal(input)
    return message ? refusalError(message, input.toolName, 'principal_mail_access_refused') : null
  }
  if (LABELLED_OUTPUT_FIELDS[input.toolName] && exposure) {
    const message = await currentMailAccessRefusal(input)
    if (!message) return null
    const owner = db ? await resolveOwnerName(db, input.tenantId, exposure) : null
    const why = input.userId
      ? 'other members contributed content'
      : "this run does not act for the mail's owner"
    return refusalError(
      `This task's context contains mail from ${owner ?? 'a workspace user'}; output is blocked because ${why}. ${message}`,
      input.toolName,
      'principal_mail_output_blocked'
    )
  }
  return null
}

/** Carry admitted provenance into the existing object writer's transaction, never the payload. */
export async function withPrincipalMailOutputAudit<T>(
  input: CanonicalAgentExecutorInput,
  db: Db,
  work: () => Promise<T>
): Promise<T> {
  const exposure = input.referenceStore?.principalMailRead
  if (!exposure || !LABELLED_OUTPUT_FIELDS[input.toolName]) return work()
  if (!input.userId || exposure.conflictingReaders ||
    (exposure.authUserId && exposure.authUserId !== input.userId)) {
    throw new Error('MAIL_AUDIT_PRINCIPAL_MISMATCH')
  }
  // An unknown historical marker proves neither a reader nor that this output uses that mail.
  // Keep the ordinary governed writer audit; do not falsely attribute it to the current mailbox.
  if (!exposure.authUserId) return work()
  const sourceMailRefs = [
    ...(input.referenceStore?.workspaceSources ?? [])
      .filter((source) => /mail|email/i.test(`${source.kind} ${source.entity_type ?? ''}`))
      .map(({ kind, entity_type, entity_id }) => ({ kind, entity_type, entity_id })),
    ...(exposure.earlierMailRefs ?? []).map((ref) => {
      const [kind, entity_id] = ref.split(':') as [string, string]
      return { kind, entity_type: kind, entity_id }
    }),
  ]
  return runWithPrincipalMailAudit({
    tenantId: input.tenantId,
    agentId: input.agentId,
    provenance: {
      kind: 'principal_mail',
      principal_user_id: input.userId,
      principal_display_name: await resolveOwnerName(db, input.tenantId, exposure),
      session_id: input.runtime?.sessionId ?? null,
      run_id: input.runtime?.runId ?? null,
      step_id: input.runtime?.stepId ?? input.runtime?.toolCallId ?? null,
      tool_name: input.toolName,
      source_mail_refs: sourceMailRefs,
    },
  }, work)
}

/** Loop hook: a redirect from anyone but the principal withdraws mail access for the run. */
export function suspendPrincipalMailForForeignRedirect(
  store: CanonicalAgentToolReferenceStore,
  principalAuthUserId: string | null,
  commands: ReadonlyArray<{ userId: string }>
): void {
  if (commands.some((command) => command.userId !== principalAuthUserId)) {
    store.principalMailRefusal = PRINCIPAL_MAIL_REFUSAL_NOT_TASK_OWNER
  }
}

export function principalMailLabelFor(displayName: string | null): string {
  return displayName
    ? `Contains content from ${displayName}'s mail.`
    : "Contains content from a workspace user's mail."
}

async function resolveOwnerName(
  db: Db,
  tenantId: string,
  exposure: CanonicalAgentPrincipalMailRead
): Promise<string | null> {
  let displayName: string | null = null
  if (exposure.authUserId) {
    const profile = (await db
      .selectFrom('user_profiles' as any)
      .select(['full_name', 'display_name', 'email'] as any)
      .where('tenant_id', '=', tenantId as any)
      .where('user_id', '=', exposure.authUserId as any)
      .executeTakeFirst()
      .catch(() => undefined)) as
      | { full_name?: string | null; display_name?: string | null; email?: string | null }
      | undefined
    displayName =
      [profile?.full_name, profile?.display_name, profile?.email]
        .map((value) => (typeof value === 'string' ? value.trim() : ''))
        .find((value) => value.length > 0) ?? null
  }
  return displayName
}

/** Compatibility hook: mail provenance belongs exclusively to object audit history. */
export function withPrincipalMailLabel(
  text: string,
  _store: CanonicalAgentToolReferenceStore | null | undefined
): string {
  return text
}

/** Preserve the exact model payload, including whitespace and structured artifact metadata. */
export async function labelPrincipalMailDerivedPayload(params: {
  db: Db
  tenantId: string
  toolName: string
  payload: Record<string, unknown>
  store: CanonicalAgentToolReferenceStore | null | undefined
}): Promise<Record<string, unknown>> {
  return params.payload
}

/**
 * Re-reads the session's record when a run starts: a runtime-reference snapshot that carries it
 * (an omitted over-budget snapshot keeps it too), else any successful step of a mail or
 * mail-derived reader (`workspace_read` in the email domain) — the fallback for sessions that read
 * mail before this record existed or whose snapshot was lost. Missing identity remains unconfirmed;
 * it never proves another reader, and current mailbox/task/NoAI checks still govern fresh reads.
 */
export async function hydrateSessionPrincipalMailRead(params: {
  db: Db
  tenantId: string
  sessionId: string
  store: CanonicalAgentToolReferenceStore
}): Promise<void> {
  const prior = params.store.principalMailRead
  if (prior?.conflictingReaders || (prior?.authUserId && !prior.legacyUnconfirmed)) return
  try {
    // Only legacy/unknown paths need the all-history identity summary. Fresh sessions retain
    // their single existing lookup; unknowns cannot hide known readers outside the body window.
    const reconcileMarkers = async (): Promise<boolean> => {
      const summary = await getSessionPrincipalMailMarkerSummary(agentSessionScope(params.tenantId, params.db), params.sessionId)
      if (summary && Number(summary.marker_count) > 0) {
        mergePrincipalMailRead(params.store, {
          authUserId: Number(summary.known_readers_count) === 1 ? summary.known_reader : null,
          legacyUnconfirmed: summary.has_unknown === true || Number(summary.known_readers_count) === 0,
          conflictingReaders: Number(summary.known_readers_count) > 1 || summary.conflicting_readers === true,
          legacyReReadAt: summary.legacy_reread_at,
        })
        return true
      }
      return false
    }
    if (prior && await reconcileMarkers()) return
    const rows: Awaited<ReturnType<typeof listSessionPrincipalMailHistoryPage>>['rows'] = []
    let after: string | null = null
    do {
      const page = await listSessionPrincipalMailHistoryPage(
        agentSessionScope(params.tenantId, params.db), params.sessionId,
        withLegacyToolNames([...PRINCIPAL_MAIL_READ_TOOLS, ...MAIL_DERIVED_READ_TOOLS, 'crm_contact_photo_set']),
        { after, size: Math.min(100, MAX_LEGACY_PRINCIPAL_MAIL_STEPS + 1 - rows.length) }
      )
      rows.push(...page.rows)
      after = page.next
      // One overflow row proves the existing fail-closed history boundary below.
      if (rows.length > MAX_LEGACY_PRINCIPAL_MAIL_STEPS) break
    } while (after)
    if (!Array.isArray(rows)) {
      mergePrincipalMailRead(params.store, { authUserId: null })
      return
    }
    if (rows.length === 0) return

    // Reconcile markers inserted after the identity summary, preserving known reader evidence.
    const recordedRows = rows.filter(step => step?.has_principal_mail_read === true)
    if (recordedRows.length) {
      if (await reconcileMarkers()) return
      for (const row of recordedRows) {
        const recorded = row.principal_mail_read && typeof row.principal_mail_read === 'object'
          ? row.principal_mail_read as Record<string, unknown> : null
        mergePrincipalMailRead(params.store, {
          authUserId: typeof recorded?.auth_user_id === 'string' ? recorded.auth_user_id : null,
          legacyUnconfirmed: recorded?.unconfirmed_legacy_mail === true,
          conflictingReaders: recorded?.conflicting_readers === true,
          legacyReReadAt: typeof recorded?.legacy_reread_at === 'string' ? recorded.legacy_reread_at : null,
        })
      }
      return
    }

    // Never infer that a truncated scan found no mail. Keep older evidence explicitly unconfirmed.
    if (rows.length > MAX_LEGACY_PRINCIPAL_MAIL_STEPS) {
      mergePrincipalMailRead(params.store, { authUserId: null })
      return
    }

    for (const step of rows) {
      const toolName = typeof step?.tool_key === 'string' ? normalizeLegacyToolName(step.tool_key) : null
      if (!toolName) {
        mergePrincipalMailRead(params.store, { authUserId: null })
        return
      }
      // Match the productive dispatcher classifier, including explicit non-mail broker calls.
      const photoTool = toolName === 'crm_contact_photo_candidates' || toolName === 'crm_contact_photo_set'
      if (!photoTool && !readsMailTool(toolName, step.normalized_input_json)) continue
      if (step.result_status !== 'success') {
        mergePrincipalMailRead(params.store, { authUserId: null })
        return
      }
      // Legacy success rows with missing/corrupt result evidence must fail closed.
      if (
        step.has_tool_result !== true ||
        typeof step.tool_result !== 'string' ||
        !step.tool_result.trim()
      ) {
        mergePrincipalMailRead(params.store, { authUserId: null })
        return
      }
      if (photoTool
        ? contactPhotoResultCarriesMail(toolName, step.tool_result)
        : toolResultCarriesMailContent(step.tool_result)) {
        mergePrincipalMailRead(params.store, { authUserId: null })
        return
      }
    }
  } catch {
    mergePrincipalMailRead(params.store, { authUserId: null })
  }
}

function collectHumanAuthorIds(value: unknown, into: Set<string>, budget = { nodes: 5_000 }): void {
  if (budget.nodes-- <= 0 || value === null || typeof value !== 'object') return
  if (Array.isArray(value)) {
    for (const item of value) collectHumanAuthorIds(item, into, budget)
    return
  }
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (HUMAN_AUTHOR_KEYS.has(key) && typeof child === 'string' && child) into.add(child)
    else collectHumanAuthorIds(child, into, budget)
  }
}

/** Why a result would taint the run, or null. Only proven foreign-member authorship taints. */
async function foreignContentIn(
  input: CanonicalAgentExecutorInput,
  result: string,
  db: Db
): Promise<'foreign' | null> {
  const payload = (input.payload ?? {}) as Record<string, unknown>
  if (input.toolName === 'task_lookup_one' && typeof payload.task_id === 'string') {
    // A task's authorship is its whole content history: the same rule the run's own task uses.
    const authors = await loadTaskHumanAuthors(db, input.tenantId, payload.task_id)
    return foreignTaskHumanAuthors(authors, input.userId!).length > 0 ? 'foreign' : null
  }
  if (!MEMBER_CONTENT_AUTHOR_INSPECTED_TOOLS.has(input.toolName)) return null
  if (
    input.toolName === 'workspace_read' &&
    !MEMBER_CONTENT_WORKSPACE_READ_DOMAINS.has(String(payload.domain)) && !readsOtherDomains(payload)
  ) {
    return null
  }
  if (
    input.toolName === 'connected_system_read' &&
    !MEMBER_CONTENT_BROKER_ENTITY.test(String(payload.entity ?? ''))
  ) {
    return null
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(result)
  } catch {
    return null
  }
  const ids = new Set<string>()
  collectHumanAuthorIds(parsed, ids)
  if (ids.size === 0) return null
  ids.delete(input.userId!)
  if (ids.size === 0) return null
  // Author fields may carry auth ids or profile ids. Only a tenant-resolved, different member is
  // proven foreign; unresolved identities remain undecidable and do not taint.
  const rows = ((await (db as any)
    .selectFrom('user_profiles')
    .select(['id', 'user_id'])
    .where('tenant_id', '=', input.tenantId)
    .where((eb: any) => eb.or([eb('id', 'in', [...ids]), eb('user_id', 'in', [...ids])]))
    .execute()) ?? []) as Array<{ id: string; user_id: string | null }>
  return rows.some((row) => row.user_id !== null && row.user_id !== input.userId) ? 'foreign' : null
}

/**
 * Dispatcher hook (the maintainer ruling (A)(iii)): a run that read content another member wrote — a
 * task, a note, a document — may not read its principal's mail for the rest of the run, and if the
 * session already holds mail its output writers are refused. CRM and system data and mail never
 * taint. Content whose authorship cannot be proven foreign does not taint. Only runs with a
 * principal are tainted; without one mail is refused anyway.
 */
export async function recordForeignContentTaint(
  input: CanonicalAgentExecutorInput,
  result: string,
  db: Db
): Promise<void> {
  if (!input.userId || !toolResultCarriesMailContent(result)) return
  const store = getReferenceStore(input)
  if (store.principalMailRefusal) return
  const verdict = await foreignContentIn(input, result, db).catch(() => null)
  if (verdict) store.principalMailRefusal = PRINCIPAL_MAIL_REFUSAL_TAINTED
}
