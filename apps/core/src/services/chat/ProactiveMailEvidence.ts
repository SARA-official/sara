import { getMemoryPassMailSourceBinding, listProactiveMailBrokerReceiptsPage, agentSessionScope, listProactiveMailReadReceiptsPage, listProactiveTerminalMailWakesPage, listProactiveMailWriteRejectionsPage } from '../../db/repositories/agentSession'
import { sql, type Kysely } from 'kysely'
import type { Database } from '../../config/database'
import { readProactiveWakeDetail } from '../ProactiveWakeDetail'
import type { AtomicEvidenceRefV1, ObjectRef } from '../atomic-units/AtomicUnitTypes'
import type { ResolvedAtomicUnitSourceContext } from '../atomic-units/AtomicUnitCandidateRecordFactory'
import { normalizeEmailSpeakerMessageId } from '../EmailMessageSpeakerViewService'
import { ProcessingEmailRetrievalGatewayService } from '../retrieval/EmailRetrievalGatewayService'
import { KyselyEmailMessageSemanticSourceRepository } from '../semantic-memory/sources/KyselyEmailMessageSemanticSourceRepository'
import { MAILBOX_READ_GRANTS_SETTING_KEY, mailboxProcessingAccountPredicate } from '../MailboxReadAccess'
import { emailMessageCorrespondencePredicate } from '../MailIdentityService'
import type { ChatMemoryPassAuthority } from './memory-pass/ChatMemoryPassAuthority'
import { findQuoteSpan, findRunQuoteText, runQuoteMetadataFields, workspaceQuoteNoteFields } from './RunDocumentQuoteEvidence'

const object = (value: unknown): Record<string, any> => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, any> : {}
const mailRef = (value: unknown): value is string => typeof value === 'string' && /^email_message:[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/iu.test(value)
const mailReceiptMetadata = new Set([...runQuoteMetadataFields, ...workspaceQuoteNoteFields])
export interface ProactiveMailEvidenceScope {
  tenantId: string; userId: string; runId: string; sessionId: string; turnId?: string | null
  stepId?: string; quote?: string; selectedRefs?: readonly string[]
  /** Terminal B notes inherit actual run inputs, never UUIDs mentioned by the model. */
  observedOnly?: true
}
export interface ProactiveMailSource {
  object: ObjectRef; sourceHash: string; sourceVersion: string; createdAt: Date
  text: string; quoteStart: number; quoteEnd: number; snapshot: Record<string, unknown>
  trustTier: AtomicEvidenceRefV1['trust_tier']; senderEmail: string | null
  visibilityScope: 'scope' | 'tenant'
}
export type ProactiveMailEvidenceResult = { status: 'ok'; sources: ProactiveMailSource[] } |
  { status: 'rejected'; reason: string }
/** Why a mail source is no longer readable; the umbrella code stays in `code`. */
export type MailSourceUnavailableReason = 'not_observed_in_run' | 'hash_changed' | 'lock_failed' | 'no_ai' | 'deleted' | 'restricted'
/** The three reasons that mark a written statement instead of refusing it. */
export type MailSourceUnverifiedReason = Extract<MailSourceUnavailableReason, 'not_observed_in_run' | 'hash_changed' | 'lock_failed'>
export const MAIL_SOURCE_NOT_READABLE_OR_NOT_OBSERVED = 'MAIL_SOURCE_NOT_READABLE_OR_NOT_OBSERVED'
export interface MailSourceRevalidationFailure {
  readonly code: typeof MAIL_SOURCE_NOT_READABLE_OR_NOT_OBSERVED
  readonly reason: MailSourceUnavailableReason
}

function mailQuoteSpan(text: string, scope: ProactiveMailEvidenceScope) {
  const { quote } = scope
  if (quote === undefined) return { quote: '', startOffset: 0 }
  if (scope.stepId) return findQuoteSpan(text, quote)
  const startOffset = text.indexOf(quote)
  return startOffset >= 0 ? { quote, startOffset } : undefined
}

function mailReceiptContainsQuote(payload: Record<string, unknown>, scope: ProactiveMailEvidenceScope) {
  if (scope.quote === undefined) return true
  // Search notes can cite their step. They do not prove that the same words were read in a mail.
  return scope.stepId
    ? findRunQuoteText(payload, scope.quote, mailReceiptMetadata) !== undefined
    : JSON.stringify(payload).includes(JSON.stringify(scope.quote).slice(1, -1))
}

/** A refused mail fact must not return as a post-reply notebook entry from the same B run. */
export async function readProactiveMailWriteRejection(db: Kysely<Database>,
  scope: Pick<ProactiveMailEvidenceScope, 'tenantId' | 'userId' | 'runId' | 'sessionId' | 'turnId'>): Promise<string | undefined> {
  const rows = await (async()=>{const first=await listProactiveMailWriteRejectionsPage(agentSessionScope(scope.tenantId, db), scope);const rows=[...first.rows];let after=first.next;while(after){const page=await listProactiveMailWriteRejectionsPage(agentSessionScope(scope.tenantId, db), scope, {after});rows.push(...page.rows);after=page.next}return rows})()
  for (const row of rows) {
    let result = object(row.result_json).tool_result
    if (typeof result === 'string') {
      try { result = JSON.parse(result) } catch { continue }
    }
    const error = object(result)
    if (error.schema === 'canonical_agent_tool_error.v1' && error.status === 'rejected' && error.activated === false &&
      ['MAIL_IMPERSONATION_SUSPECT', 'MAIL_HARD_REJECTED', 'MAIL_QUARANTINED'].includes(error.error_code))
      return error.error_code
  }
  return undefined
}


async function memoryPassMailScopeBound(db: Kysely<Database>, current: ChatMemoryPassAuthority['source'],
  source: ChatMemoryPassAuthority['source']): Promise<boolean> {
  const bound = await getMemoryPassMailSourceBinding(agentSessionScope(current.tenantId, db), current, source)
  return Boolean(bound)
}

/** A pass can cover several completed MAINs. Recheck each immutable run/turn binding
 * before the existing reader selects native sources from its durable receipts. */
export async function readMemoryPassMailEvidence(db: Kysely<Database>, authority: ChatMemoryPassAuthority,
  sourceReadDb: Kysely<Database> = db): Promise<ProactiveMailEvidenceResult> {
  const current = authority.source
  const scopes = new Map([...(authority.sourceScopes ?? []), current].map(source => [source.sourceRunId, source]))
  const sources = new Map<string, ProactiveMailSource>()
  for (const source of scopes.values()) {
    if ((['tenantId', 'requestedByUserId', 'threadId', 'sessionId'] as const).some(key => source[key] !== current[key]))
      return { status: 'rejected', reason: 'MEMORY_PASS_DELTA_SOURCE_MISMATCH' }
    const bound = await memoryPassMailScopeBound(db, current, source)
    if (!bound) return { status: 'rejected', reason: 'MEMORY_PASS_DELTA_SOURCE_UNAVAILABLE' }
    const scope = { tenantId: source.tenantId, userId: source.requestedByUserId, runId: source.sourceRunId,
      sessionId: source.sessionId, turnId: source.turnId, observedOnly: true as const }
    const rejected = await readProactiveMailWriteRejection(db, scope)
    if (rejected) return { status: 'rejected', reason: rejected }
    const read = await readProactiveMailEvidence(db, scope, sourceReadDb)
    if (read.status === 'rejected') return read
    for (const mail of read.sources) {
      const prior = sources.get(mail.object.object_id)
      // One native derivation per mail, retaining every actual originating run.
      const runIds = [...new Set([...(prior?.snapshot.source_run_ids as string[] ?? []), source.sourceRunId])].sort()
      sources.set(mail.object.object_id, { ...(prior ?? mail),
        snapshot: { ...(prior ?? mail).snapshot, source_run_ids: runIds } })
    }
  }
  return { status: 'ok', sources: [...sources.values()].sort((a,b) => a.object.object_id.localeCompare(b.object.object_id)) }
}

/** Server-created evidence ticket. It cannot be reconstructed from tool arguments or JSON. */
const preparedMailEvidence = new WeakMap<object, { authorityKey: string; result: ProactiveMailEvidenceResult; verified: WeakSet<object> }>()
const preparedMailEvidenceMarker = Symbol('prepared-memory-pass-mail-evidence')
export interface PreparedMemoryPassMailEvidence { readonly [preparedMailEvidenceMarker]: true }
function memoryPassMailAuthorityKey(authority: ChatMemoryPassAuthority): string {
  const scopes = [...(authority.sourceScopes ?? []), authority.source].map(s => [s.tenantId,s.requestedByUserId,
    s.threadId,s.sessionId,s.sourceRunId,s.turnId,s.userMessageId,s.replyMessageId,s.compactionId ?? null,s.recoveryAttempt ?? null])
  return JSON.stringify([authority.preparedJobId,authority.workerId,authority.leaseGeneration,scopes])
}

/** Full receipt discovery and canonical body reads happen before the writer owns the lease row. */
export async function prepareMemoryPassMailEvidence(db: Kysely<Database>, authority: ChatMemoryPassAuthority,
  sourceReadDb: Kysely<Database> = db): Promise<PreparedMemoryPassMailEvidence> {
  if (db.isTransaction) throw new Error('MEMORY_PASS_MAIL_PREPARATION_REQUIRES_UNLOCKED_READER')
  const result = await readMemoryPassMailEvidence(db, authority, sourceReadDb)
  const ticket = Object.freeze({ [preparedMailEvidenceMarker]: true as const })
  preparedMailEvidence.set(ticket, { authorityKey: memoryPassMailAuthorityKey(authority), result: structuredClone(result),
    verified: new WeakSet<object>() })
  return ticket
}

/** Revalidate the complete pinned set under the final write locks, without replaying receipt/body reads. */
export async function revalidatePreparedMemoryPassMailEvidence(db: Kysely<Database>, authority: ChatMemoryPassAuthority,
  ticket: PreparedMemoryPassMailEvidence): Promise<ProactiveMailEvidenceResult> {
  const prepared = preparedMailEvidence.get(ticket)
  const rejected = (reason = 'MEMORY_PASS_MAIL_PREPARATION_INVALID'): ProactiveMailEvidenceResult => ({ status:'rejected', reason })
  if (!db.isTransaction || !prepared || prepared.authorityKey !== memoryPassMailAuthorityKey(authority)) return rejected()
  if (prepared.result.status === 'rejected') return prepared.result
  if (prepared.verified.has(db)) return prepared.result // Existing locks hold these identities/policies until commit.
  const current = authority.source
  const scopes = new Map([...(authority.sourceScopes ?? []), current].map(source => [source.sourceRunId, source]))
  for (const source of scopes.values()) {
    if ((['tenantId','requestedByUserId','threadId','sessionId'] as const).some(key => source[key] !== current[key]) ||
        !await memoryPassMailScopeBound(db,current,source)) return rejected('MEMORY_PASS_DELTA_SOURCE_UNAVAILABLE')
    const policyRows = (await sql<{ deleted_at: Date | null; no_ai_usage: boolean }>`/* memory_pass_mail_scope_policy_lock */
      SELECT policy.deleted_at,policy.no_ai_usage FROM object_ref policy
      WHERE policy.tenant_id=${source.tenantId}::uuid AND (
        (policy.object_type='chat_thread' AND policy.object_id=${source.threadId}::uuid) OR
        (policy.object_type='chat_turn' AND policy.object_id=${source.turnId}::uuid) OR
        (policy.object_type='chat_run' AND policy.object_id=${source.sourceRunId}::uuid) OR
        (policy.object_type='chat_message' AND policy.object_id IN (${source.userMessageId}::uuid,${source.replyMessageId}::uuid)))
      ORDER BY policy.id FOR SHARE`.execute(db)).rows
    if (policyRows.some(row => row.deleted_at || row.no_ai_usage)) return rejected('MEMORY_PASS_DELTA_SOURCE_UNAVAILABLE')
    const messages = await db.selectFrom('chat_messages').select(['id','ai_context_enabled','deleted_at','superseded_by_message_id'])
      .where('thread_id','=',source.threadId).where('id','in',[source.userMessageId,source.replyMessageId])
      .orderBy('id').forShare().execute()
    if (messages.length !== 2 || messages.some(message => message.ai_context_enabled === false || message.deleted_at || message.superseded_by_message_id))
      return rejected('MEMORY_PASS_DELTA_SOURCE_UNAVAILABLE')
  }
  for (const source of prepared.result.sources) {
    const rejection = await revalidateProactiveMailSource(db, {tenantId:current.tenantId,userId:current.requestedByUserId}, source)
    if (rejection) return rejected(rejection.code)
  }
  prepared.verified.add(db)
  return prepared.result
}

/** Recheck the selected source's identity and policy under the existing mail locks. */
export async function revalidateProactiveMailSource(db: Kysely<Database>, scope: {tenantId:string;userId:string},
  source: ProactiveMailSource): Promise<MailSourceRevalidationFailure | undefined> {
  const unavailable = (reason: MailSourceUnavailableReason): MailSourceRevalidationFailure =>
    ({ code: MAIL_SOURCE_NOT_READABLE_OR_NOT_OBSERVED, reason })
  if (!await lockProactiveMailSource(db, scope, source)) return unavailable('lock_failed')
  const identity = await new KyselyEmailMessageSemanticSourceRepository(db).readCurrentIdentity({
    tenantId:scope.tenantId,sourceObjectId:source.object.object_id })
  if (!identity || identity.deleted) return unavailable('deleted')
  if (identity.noAiUsage) return unavailable('no_ai')
  if (identity.sourceHash !== source.sourceHash) return unavailable('hash_changed')
  const qualification = await db.selectFrom('email_qualification')
    .select(['auth_summary_json','reason_codes_json','gate_decision','rspamd_action'])
    .where('tenant_id','=',scope.tenantId).where('email_id','=',source.object.object_id)
    .orderBy('processed_at','desc').orderBy('id','desc').forShare().executeTakeFirst()
  const auth = object(qualification?.auth_summary_json)
  const reasons = Array.isArray(qualification?.reason_codes_json) ? qualification.reason_codes_json : []
  const suspect = auth.impersonation_suspect === true || reasons.some((reason: unknown) => reason === 'impersonation_suspect' || object(reason).code === 'impersonation_suspect')
  if (JSON.stringify(auth) !== JSON.stringify(source.snapshot.auth_summary ?? {}) ||
      (qualification?.gate_decision ?? null) !== (source.snapshot.gate_decision ?? null) ||
      (qualification?.rspamd_action ?? null) !== (source.snapshot.rspamd_action ?? null) ||
      (suspect && source.snapshot.impersonation_suspect !== true)) return 'MAIL_SOURCE_POLICY_CHANGED'
  return undefined
}

/** Lock exactly the already-authorized native identity and its current mailbox/policy/container set. */
async function lockProactiveMailSource(db: Kysely<Database>, scope: {tenantId:string;userId:string},
  source: ProactiveMailSource): Promise<boolean> {
  const locked = (await sql<{ user_id: string }>`/* b_mail_evidence_source_lock */
    SELECT message.user_id FROM email_message message
    JOIN integration_account account ON account.tenant_id=message.tenant_id AND account.id=message.source_account_id
    JOIN object_ref policy ON policy.tenant_id=message.tenant_id AND policy.object_type='email_message' AND policy.object_id=message.id
    WHERE message.tenant_id=${scope.tenantId}::uuid AND message.id=${source.object.object_id}::uuid
      AND ${mailboxProcessingAccountPredicate('account', scope.userId, true)} AND ${emailMessageCorrespondencePredicate('message')}
      AND account.user_id=message.user_id AND account.deleted_at IS NULL
      AND message.deleted_at IS NULL AND message.sync_state<>'tombstoned'
      AND policy.deleted_at IS NULL AND NOT policy.no_ai_usage
      AND policy.source_hash=${source.sourceHash} AND policy.source_version=${Number(source.sourceVersion)}
      AND policy.visibility_scope=${source.visibilityScope}
    FOR UPDATE OF message FOR SHARE OF account,policy`.execute(db)).rows[0]
  if (!locked) return false
  if (locked.user_id !== scope.userId) {
    const grant = await db.selectFrom('tenant_settings').select('tenant_id').where('tenant_id','=',scope.tenantId)
      .where('key','=',MAILBOX_READ_GRANTS_SETTING_KEY).forShare().executeTakeFirst()
    const profiles = await db.selectFrom('user_profiles').select('user_id').where('tenant_id','=',scope.tenantId)
      .where('user_id','in',[locked.user_id,scope.userId]).orderBy('user_id').forShare().execute()
    if (!grant || profiles.length !== 2) return false
    // The first predicate can race a grant revoke before its row is share-locked.
    // Recheck only authorization after holding grant/profile locks, without rereading mail bodies.
    const stillReadable = (await sql<{ id: string }>`/* b_mail_evidence_grant_recheck */
      SELECT account.id FROM integration_account account
      JOIN email_message message ON message.tenant_id=account.tenant_id AND message.source_account_id=account.id
      WHERE message.tenant_id=${scope.tenantId}::uuid AND message.id=${source.object.object_id}::uuid
        AND account.user_id=message.user_id AND ${mailboxProcessingAccountPredicate('account', scope.userId, true)}
    `.execute(db)).rows[0]
    if (!stillReadable) return false
  }
  await db.selectFrom('email_message_container as link').innerJoin('external_container as container','container.id','link.external_container_id')
    .select('container.id').where('container.tenant_id','=',scope.tenantId).where('link.email_message_id','=',source.object.object_id)
    .orderBy('container.id').forShare(['link','container']).execute()
  return true
}

/** Only runtime mail observations and successful read receipts select candidates. Body text,
 * system prose and arbitrary UUIDs in tool output never grant access to a mail object. */
export async function collectProactiveMailObservations(db: Kysely<Database>, scope: ProactiveMailEvidenceScope) {
  const candidates = new Map<string, Record<string, any>>()
  const wakes = (await sql<{ id: string; event_payload: Record<string, any> }>`/* b_mail_evidence_wake */
    SELECT wake.id, wake.event_payload FROM agent_session_pending_event wake
    JOIN chat_turn turn ON turn.tenant_id=wake.tenant_id AND turn.agent_session_id=wake.session_id
      AND turn.id=${scope.turnId ?? null}::uuid AND turn.active_run_id=${scope.runId}::uuid
      AND turn.requested_by_user_id=${scope.userId}::uuid
    WHERE wake.tenant_id=${scope.tenantId}::uuid AND wake.session_id=${scope.sessionId}::uuid
      AND wake.event_type='proactive.wakeup' AND wake.event_payload->>'chat_turn_id'=turn.id::text
  `.execute(db)).rows
  for (const wake of wakes) {
    const info = object((await readProactiveWakeDetail(db, scope.tenantId, wake)).information)
    for (const item of [...(Array.isArray(info.mail) ? info.mail : []), ...(Array.isArray(info.idle_mail) ? info.idle_mail : [])]) {
      const observed = object(item)
      if (mailRef(observed.source_ref)) candidates.set(observed.source_ref, observed)
    }
  }
  // Completed notebooks have no active_run_id; their already authenticated source run still
  // owns its wake. The caller validates terminal note authority before using this branch.
  if (!scope.stepId && (scope.observedOnly || scope.selectedRefs?.length)) {
    const terminalWakes = await (async()=>{const first=await listProactiveTerminalMailWakesPage(agentSessionScope(scope.tenantId, db), scope);const rows=[...first.rows];let after=first.next;while(after){const page=await listProactiveTerminalMailWakesPage(agentSessionScope(scope.tenantId, db), scope, {after});rows.push(...page.rows);after=page.next}return rows})()
    for (const wake of terminalWakes) {
      const info = object((await readProactiveWakeDetail(db, scope.tenantId, wake)).information)
      for (const item of [...(Array.isArray(info.mail) ? info.mail : []), ...(Array.isArray(info.idle_mail) ? info.idle_mail : [])]) {
        const observed = object(item)
        if (mailRef(observed.source_ref)) candidates.set(observed.source_ref, observed)
      }
    }
  }
  const reads = await (async()=>{const first=await listProactiveMailReadReceiptsPage(agentSessionScope(scope.tenantId, db), scope);const rows=[...first.rows];let after=first.next;while(after){const page=await listProactiveMailReadReceiptsPage(agentSessionScope(scope.tenantId, db), scope, {after});rows.push(...page.rows);after=page.next}return rows})()
  for (const read of reads) {
    const args = object(read.args)
    const receipt = object(read.result).tool_result
    let payload = object(read.result), structured = false
    if (typeof receipt === 'string') { try { payload = object(JSON.parse(receipt)); structured = true } catch { /* Text receipts require the exact quoted text below. */ } }
    else if (receipt && typeof receipt === 'object') { payload = object(receipt); structured = true }
    const bodies = scope.stepId ? [payload, object(payload.result)] : [payload]
    for (const body of bodies) {
      if (!mailReceiptContainsQuote(body, scope)) continue
      const sourceRefs = object(body.provenance).source_refs
      const returnedRefs = [...(Array.isArray(sourceRefs) ? sourceRefs : []),
        ...(Array.isArray(body.records) ? body.records.map((record: unknown) => object(record).ref) : []), object(body.message).ref]
      for (const ref of returnedRefs) if (mailRef(ref) && !candidates.has(ref)) candidates.set(ref, {})
    }
    // For legacy text receipts both the requested object and exact returned quote are required.
    if (!structured && scope.quote && typeof receipt === 'string' &&
        (mailQuoteSpan(receipt, scope) || receipt.includes(JSON.stringify(scope.quote).slice(1, -1))))
      for (const ref of [args.record_ref, args.recordRef, args.message_ref]) if (mailRef(ref) && !candidates.has(ref)) candidates.set(ref, {})
  }
  const brokers = await (async()=>{const first=await listProactiveMailBrokerReceiptsPage(agentSessionScope(scope.tenantId, db), scope);const rows=[...first.rows];let after=first.next;while(after){const page=await listProactiveMailBrokerReceiptsPage(agentSessionScope(scope.tenantId, db), scope, {after});rows.push(...page.rows);after=page.next}return rows})()
  for (const broker of brokers) {
    const envelope = object(broker.result_json), result = Object.keys(object(envelope.result)).length ? object(envelope.result) : envelope
    const refs = object(result.provenance).source_refs
    if (mailReceiptContainsQuote(result, scope) && Array.isArray(refs))
      for (const ref of refs) if (mailRef(ref) && !candidates.has(ref)) candidates.set(ref, {})
  }
  return candidates
}

export async function readProactiveMailEvidence(db: Kysely<Database>, scope: ProactiveMailEvidenceScope,
  sourceReadDb: Kysely<Database> = db,
  observations?: ReadonlyMap<string, Record<string, unknown>>,
): Promise<ProactiveMailEvidenceResult> {
  const candidates = observations ?? await collectProactiveMailObservations(db, scope)
  // A selected UUID only narrows observed sources; it never creates a read receipt or wake input.
  const refs = scope.selectedRefs ? [...new Set(scope.selectedRefs)] : [...candidates.keys()]
  const sources: ProactiveMailSource[] = []
  for (const ref of refs.sort((left, right) => left.localeCompare(right))) {
    const observation = candidates.get(ref)
    if (!observation) continue
    const source = await readCanonicalProactiveMail(sourceReadDb, scope, ref, observation)
    if (!source) continue
    if (scope.quote !== undefined && source.quoteStart < 0) continue
    if (source.snapshot.impersonation_suspect) return { status: 'rejected', reason: 'MAIL_IMPERSONATION_SUSPECT' }
    if (source.snapshot.hard_rejected) return { status: 'rejected', reason: 'MAIL_HARD_REJECTED' }
    if (source.snapshot.quarantined) return { status: 'rejected', reason: 'MAIL_QUARANTINED' }
    // Hold the native source and its policy through the governed commit. The canonical
    // gateway is still the content/access authority; these locks confer no read grant.
    if (db.isTransaction) {
      if (!await lockProactiveMailSource(db,scope,source)) {
        if (scope.observedOnly) continue
        return { status: 'rejected', reason: 'MAIL_SOURCE_NOT_READABLE_OR_NOT_OBSERVED' }
      }
    }
    sources.push(source)
  }
  if (scope.quote !== undefined && sources.length > 1) {
    const ids = sources.map(source => source.object.object_id)
    const { rows } = await sql<{ id: string; message_id_header: string | null; internet_message_id: string | null }>`
      SELECT id, message_id_header, internet_message_id
      FROM email_message
      WHERE tenant_id = ${scope.tenantId}::uuid AND id = ANY(${ids}::uuid[])
    `.execute(db)
    const messageIds = new Map(rows.map(row => [row.id,
      normalizeEmailSpeakerMessageId(row.internet_message_id) ?? normalizeEmailSpeakerMessageId(row.message_id_header)]))
    const messageId = messageIds.get(ids[0]!)
    if (!messageId || ids.some(id => messageIds.get(id) !== messageId))
      return { status: 'rejected', reason: 'MAIL_QUOTE_SOURCE_AMBIGUOUS' }
  }
  // A note explicitly citing a mail must never silently lose that lineage.
  if (scope.selectedRefs?.some(ref => !sources.some(source => `email_message:${source.object.object_id}` === ref)))
    return { status: 'rejected', reason: 'MAIL_SOURCE_NOT_READABLE_OR_NOT_OBSERVED' }
  sources.sort((left, right) => left.object.object_id.localeCompare(right.object.object_id))
  return { status: 'ok', sources }
}

async function readCanonicalProactiveMail(db: Kysely<Database>, scope: ProactiveMailEvidenceScope,
  ref: string, observation: Record<string, any>): Promise<ProactiveMailSource | null> {
  const id = ref.slice('email_message:'.length)
  // Native source policy must exist; this path never resets a NoAI/ref policy or fabricates a hash.
  const policy = await db.selectFrom('object_ref').select(['source_hash','source_version','no_ai_usage','deleted_at','visibility_scope','updated_at'])
    .where('tenant_id','=',scope.tenantId).where('object_type','=','email_message').where('object_id','=',id).executeTakeFirst()
  if (!policy || policy.no_ai_usage || policy.deleted_at || !['scope','tenant'].includes(policy.visibility_scope)) return null
  const native = await new KyselyEmailMessageSemanticSourceRepository(db).readCurrentIdentity({tenantId:scope.tenantId,sourceObjectId:id})
  if (!native || native.noAiUsage || native.deleted || native.sourceHash !== policy.source_hash) return null
  const qualification = await db.selectFrom('email_qualification').select(['auth_summary_json','reason_codes_json','gate_decision','rspamd_action'])
    .where('tenant_id','=',scope.tenantId).where('email_id','=',id).orderBy('processed_at','desc').orderBy('id','desc').executeTakeFirst()
  const gateway = new ProcessingEmailRetrievalGatewayService(db)
  let cursor: string | undefined, text = '', message: Awaited<ReturnType<typeof gateway.messageDetail>>['message'] = null
  let span: ReturnType<typeof mailQuoteSpan>
  const seen = new Set<string>()
  do {
    const page = await gateway.messageDetail({tenantId:scope.tenantId,userId:scope.userId,messageRef:ref,continuationToken:cursor})
    if (!page.message) return null
    message ??= page.message
    // Append exact canonical body pages, without injecting metadata or separators into the quote.
    text += page.message.body_preview ?? ''
    span = mailQuoteSpan(text, scope)
    if (scope.quote === undefined || !page.message.body_truncated ||
        (span && (!scope.stepId || !/[\t-\r ]$/.test(span.quote) || span.startOffset + span.quote.length < text.length))) break
    cursor = page.continuation_token ?? undefined
    if (cursor && seen.has(cursor)) throw new Error('PROACTIVE_MAIL_EVIDENCE_CONTINUATION_INVALID')
    if (cursor) seen.add(cursor)
  } while (cursor)
  if (!message) return null
  let textBasis = 'canonical_mail_body'
  if (scope.quote && !span) {
    span = mailQuoteSpan(message.subject, scope)
    if (span) {
      text = message.subject
      textBasis = 'canonical_mail_subject'
    }
  }
  const start = span?.startOffset ?? -1
  const auth = object(qualification?.auth_summary_json)
  const verdict = ['verified','failed','unavailable'].includes(auth.verdict) ? auth.verdict : 'unavailable'
  const reasons = Array.isArray(qualification?.reason_codes_json) ? qualification.reason_codes_json : []
  const tier = observation.tier ?? observation.mail_tier ?? null
  const subclass = observation.tier_class ?? observation.subclass ?? observation.tier3_class ?? null
  const suspect = observation.impersonation_suspect === true || subclass === 'impersonation_suspect' ||
    auth.impersonation_suspect === true || reasons.some((reason: unknown) => reason === 'impersonation_suspect' || object(reason).code === 'impersonation_suspect')
  const hardRejected = qualification?.rspamd_action?.trim().toLowerCase() === 'reject' ||
    observation.hard_rejected === true || subclass === 'hard_rejected'
  const quarantined = qualification?.gate_decision === 'quarantine' ||
    observation.gate_decision === 'quarantine' || subclass === 'quarantine'
  const trustTier = verdict === 'verified' && [1,2].includes(Number(tier)) && observation.trust_tier !== 'untrusted' ? 'connected_provider' : 'untrusted'
  return { object:{tenant_id:scope.tenantId,object_type:'email_message',object_id:id},sourceHash:policy.source_hash,
    sourceVersion:String(policy.source_version),createdAt:policy.updated_at,text,quoteStart:start,
    quoteEnd:start + (span?.quote.length ?? 0),trustTier,senderEmail:message.from_email_norm,
    visibilityScope:policy.visibility_scope as 'scope' | 'tenant',
    snapshot:{schema:'sara.proactive-mail-evidence.v1',mail_id:id,run_id:scope.runId,subject:message.subject,sender_email:message.from_email_norm,
      sender_name:message.from_name ?? null,mail_date:message.sent_at ?? message.received_at ?? message.effective_at,
      tier,subclass,sender_authentication:verdict,auth_summary:auth,impersonation_suspect:suspect,
      gate_decision:qualification?.gate_decision ?? null,rspamd_action:qualification?.rspamd_action ?? null,
      hard_rejected:hardRejected,quarantined,
      trust_tier:trustTier,origin:'proactive_wake',text_basis:textBasis,body_source:message.body_source,quoted_text_removed:message.quoted_text_removed,offset_unit:'utf16'} }
}

export function proactiveMailEvidenceRef(source: ProactiveMailSource, quote?: string): AtomicEvidenceRefV1 {
  return { object:source.object,source_hash:source.sourceHash,source_version:source.sourceVersion,
    observed_at:source.createdAt.toISOString(),role:quote ? 'primary' : 'contextual',
    locator:quote ? {type:'text_span',segment_ref:source.object,start_offset:source.quoteStart,end_offset:source.quoteEnd} : {type:'whole_object'},
    ...(quote ? {quote} : {}),provenance:{source:'mail',form:quote ? 'summarized' : 'inferred',origin:'proactive_wake'},
    visibility_scope:source.visibilityScope,sensitivity:'normal',trust_tier:source.trustTier,allowed_use:['candidate_generation','context','memory'] }
}

/** Override metadata for this observation only; the canonical ref/hash and policy stay authoritative. */
export function proactiveMailSourceContext(context: ResolvedAtomicUnitSourceContext | undefined, source: ProactiveMailSource) {
  if (!context || context.sourceHash !== source.sourceHash || context.sourceVersion !== source.sourceVersion) return undefined
  return {...context,trustTier:source.trustTier,policySnapshot:{...context.policySnapshot,mail:source.snapshot},
    visible:context.visible && !context.deleted && !context.noAiUsage}
}
