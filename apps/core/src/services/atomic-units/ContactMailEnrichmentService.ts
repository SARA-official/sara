import { randomUUID } from 'node:crypto'
import { admittedSpeakerSource, EmailMessageSpeakerViewService } from '../EmailMessageSpeakerViewService'
import { emailHtmlToText, segmentEmail } from '../EmailThreadSegmenter'
import { EmailRetrievalGatewayService, ProcessingEmailRetrievalGatewayService } from '../retrieval/EmailRetrievalGatewayService'
import type { ContactMailEvidenceContext, ContactMailEvidenceReference } from './ContactMailEnrichmentContracts'
import { sql, type Kysely, type Transaction } from 'kysely'
import type { Database } from '../../config/database'
import { connectorContactAiVisibilityPredicate } from '../../connectors/ConnectorSourceAuthorization'
import { getKnowledgeJobService } from '../KnowledgeJobService'
import { preparedObjectRegistrationService } from '../prepared-metadata'
import { getDatabaseTenantContext } from '../DatabaseTenantContext'
import { mailboxProcessingAccountPredicate, mailboxProcessingSourcePredicate } from '../MailboxReadAccess'
import { KyselyEmailInboundGateVerdictReader } from './EmailInboundGateVerdictReader'
import { extractLegacyChannels } from '../contacts/channels/legacy'
import { SYSTEM_ACTOR_ID, type RequestActorContext } from '../logging/types'
import { createSemanticSourceAdmissionService } from '../semantic-memory/admission/SemanticSourceAdmissionService'
import { KyselyEmailMessageSemanticSourceRepository } from '../semantic-memory/sources/KyselyEmailMessageSemanticSourceRepository'
import type {
  PreparedAtomicUnitEmailMaterializationClaim,
  PreparedEmailMaterializationSource,
} from '../prepared-work/PreparedAtomicUnitEmailMaterializationPipelineService'
import {
  ContactMailFieldCandidateSchema, ContactMailFieldSelectionSchema, contactMailEnrichmentActivation,
  type ContactMailFieldSelection,
  type ContactMailFieldCandidate, type ContactMailEnrichmentResult,
  type ContactMailExtractionCandidate,
} from './ContactMailEnrichmentContracts'

export * from './ContactMailEnrichmentContracts'

// A canonical fill call cannot turn caller-provided provenance into write authority. The token
// exists only during this writer's call and is bound to the exact validated transaction/scope.
const authorizedCandidates = new WeakMap<object, {
  executor: Transaction<Database>; tenantId: string; contactId: string; principalUserId: string; digest: string
}>()

export function assertContactMailCandidateAuthorized(
  candidate: ContactMailFieldCandidate, executor: Transaction<Database>,
  tenantId: string, contactId: string, principalUserId: string | null | undefined
): void {
  const scope = candidate && typeof candidate === 'object' ? authorizedCandidates.get(candidate) : undefined
  if (!scope || scope.executor !== executor || scope.tenantId !== tenantId || scope.contactId !== contactId ||
      scope.principalUserId !== principalUserId || scope.digest !== JSON.stringify(candidate)) {
    throw new Error('CONTACT_ENRICHMENT_VALIDATED_CANDIDATE_REQUIRED')
  }
}

/** Implemented by the contacts owner; all persisted contact/audit/channel effects stay there. */
export interface ContactMailCanonicalFillPort {
  fillMissingFields(input: {
    tenantId: string
    contactId: string
    actorContext: RequestActorContext
    candidates: ContactMailFieldCandidate[]
  }, executor?: Transaction<Database>): Promise<Omit<ContactMailEnrichmentResult, 'examinedMailIds'>>
}

/** Reuses the canonical contact update hooks only after the owning transaction commits. */
export function refreshEnrichedContacts(tenantId: string, contactIds: readonly string[]): void {
  for (const contactId of new Set(contactIds)) {
    void getKnowledgeJobService().enqueueEntityRefresh({tenantId, entityType: 'contact', entityId: contactId,
      source: 'contact_service.mail_enrichment'}).catch(error =>
        console.error('[ContactMailEnrichment] Contact refresh failed', error))
    void preparedObjectRegistrationService.registerContactById(tenantId, contactId)
  }
}

export interface ContactMailEnrichmentInput {
  tenantId: string
  contactId: string
  actorContext: RequestActorContext
  candidates: ContactMailFieldCandidate[]
}

/** Match address formatting only; the returned value is always literal source text. */
function sourceLiteralAddressValue(value: string, excerpt: string): string | null {
  const trimmed = value.trim()
  if (excerpt.includes(trimmed)) return trimmed
  // Keep periods, slashes, dashes and attached punctuation literal. A comma/semicolon
  // is a separator only when followed by whitespace, between unchanged address parts.
  const parts = trimmed.split(/(?:\s*[,;]\s+|\s+)/u)
  if (parts.length < 2) return null
  const pattern = parts.map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('(?:\\s*[,;]\\s+|\\s+)')
  // Normalization must not shorten an attached word or punctuation-bearing part.
  return excerpt.match(new RegExp('(?<!\\S)' + pattern + '(?!\\S)', 'u'))?.[0] ?? null
}

/** Reconcile whitespace only, retaining the unchanged span of the current source. */
function sourceLiteralExcerpt(excerpt: string, body: string): string | null {
  if (body.includes(excerpt)) return excerpt
  // Unicode White_Space excludes zero-width joiners and BOM characters.
  const parts = excerpt.split(/\p{White_Space}+/u).filter(Boolean)
  if (!parts.length) return null
  const pattern = parts.map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\p{White_Space}+')
  return body.match(new RegExp('(?<!\\P{White_Space})' + pattern + '(?!\\P{White_Space})', 'u'))?.[0] ?? null
}

/** One evidence-validating entry point for explicit chat and genuinely new admitted mail. */
export class ContactMailEnrichmentService {
  constructor(private readonly db: Kysely<Database>, private readonly contacts: ContactMailCanonicalFillPort,
    private readonly mailReader: Pick<EmailRetrievalGatewayService, 'contactSentRecency'> = new ProcessingEmailRetrievalGatewayService(db)) {}

  /** Read own Sent evidence for this contact; the requesting model selects formality in a subsequent call. */
  async enrichContact(input: {
    tenantId: string; contactId: string; actorContext: RequestActorContext;
    selections: ContactMailFieldSelection[]
    evidenceContext?: ContactMailEvidenceContext; formalityCursor?: string
  }): Promise<ContactMailEnrichmentResult> {
    const context = getDatabaseTenantContext()
    const userId = context?.userId
    const principal = input.actorContext.principalUserId ??
      (input.actorContext.actorType === 'user' ? input.actorContext.actorId : null)
    if (!userId || context?.tenantId !== input.tenantId || principal !== userId ||
        input.actorContext.tenantId && input.actorContext.tenantId !== input.tenantId) {
      throw new Error('CONTACT_ENRICHMENT_ACTOR_DENIED')
    }
    const selections: ContactMailFieldSelection[] = []
    const invalid: ContactMailEnrichmentResult['skipped'] = []
    for (const selection of input.selections) {
      const literalValue = selection.field === 'address' && selection.kind === 'person_signature' &&
        typeof selection.value === 'string' && typeof selection.excerpt === 'string'
        ? sourceLiteralAddressValue(selection.value, selection.excerpt) : null
      const parsed = ContactMailFieldSelectionSchema.safeParse(literalValue === null
        ? selection : {...selection, value: literalValue})
      const evidenceReason = selection.field === 'formality'
        ? 'invalid_evidence: use kind=owner_sent_formality and value=du or Sie from the requesting user\'s sent mail'
        : 'invalid_evidence: use kind=person_signature and copy value from excerpt; address permits only whitespace and comma/semicolon separators between unchanged parts'
      if (!parsed.success) {
        invalid.push({field: selection.field, reason: 'invalid_selection: ' + parsed.error.issues
          .map(issue => `${issue.path.join('.')}: ${issue.message}`).join('; ')})
        continue
      }
      const checked = parsed.data
      // Business evidence is checked here per field, even when the public schema only
      // validates typed selections so one bad field cannot block independently valid ones.
      const eligible = checked.field === 'formality'
        ? checked.kind === 'owner_sent_formality' && (checked.value === 'du' || checked.value === 'Sie')
        : checked.kind === 'person_signature' && checked.excerpt.includes(checked.value)
      if (!eligible) { invalid.push({field: checked.field, reason: evidenceReason}); continue }
      selections.push(checked)
    }
    return this.inTransaction(async trx => {
      const candidates: ContactMailFieldCandidate[] = []
      const unavailable: ContactMailEnrichmentResult['skipped'] = [...invalid]
      const observedAt = new Map<string, number>()
      // Acquire cited-source locks in stable mail order across concurrent explicit requests.
      for (const selection of [...selections].sort((left, right) => left.sourceMailId.localeCompare(right.sourceMailId))) {
        const source = await new KyselyEmailMessageSemanticSourceRepository(trx).readForContactEnrichment({
          tenantId: input.tenantId, sourceObjectId: selection.sourceMailId, actorUserId: userId,
        })
        if (!source) { unavailable.push({field: selection.field, reason: 'source_unavailable'}); continue }
        if (selection.field === 'formality') {
          const ref = selection.evidenceRef && input.evidenceContext?.references.get(selection.evidenceRef)
          if (!ref || !this.referenceMatches(ref, input, userId) || !ref.source ||
              ref.source.mailId !== selection.sourceMailId || ref.source.objectRefId !== source.objectRefId ||
              ref.source.sourceHash !== source.source_hash || ref.source.sourceVersion !== String(source.source_version) ||
              ref.source.updatedAt !== source.updated_at.toISOString() ||
              !(source.body_text ?? source.body_clean_text ?? '').includes(selection.excerpt)) {
            unavailable.push({field: selection.field, reason: 'formality_evidence_ref_invalid_or_changed: re-read current evidence with selections=[] and no cursor'}); continue
          }
        }
        observedAt.set(selection.sourceMailId, source.updated_at.getTime())
        candidates.push(ContactMailFieldCandidateSchema.parse({field: selection.field, value: selection.value,
          source: {mailId: selection.sourceMailId,
            mailDate: (source.sent_at ?? source.received_at ?? source.ingested_at).toISOString(),
            objectRefId: source.objectRefId, sourceHash: source.source_hash, sourceVersion: String(source.source_version),
            excerpt: selection.excerpt, proof: selection.proof, kind: selection.kind}}))
      }
      const result = await this.apply(trx, {...input, candidates}, userId, false, observedAt)
      result.skipped.push(...unavailable)
      result.examinedMailIds = [...new Set(selections.map(selection => selection.sourceMailId))]
      return result
    }).then(async result => {
      if (!this.db.isTransaction && result.filled.length) refreshEnrichedContacts(input.tenantId, [result.contactId])
      try {
        return await this.discoverFormality(input, userId, result)
      } catch (error) {
        // Selected fields already committed. Preserve their canonical receipts if the separate
        // evidence read becomes unavailable, rather than reporting the completed mutation failed.
        const reason = error instanceof Error && error.message.startsWith('CONTACT_ENRICHMENT_FORMALITY_CURSOR_INVALID')
          ? 'formality_cursor_invalid_or_expired' : 'formality_evidence_read_unavailable'
        result.formalityEvidence = {status: 'unavailable', sources: [], hasMore: false, nextCursor: null,
          limitations: [reason, 'Re-read current own-Sent evidence with selections=[] and no formality_cursor. Filled and skipped field receipts above remain authoritative.']}
        return result
      }
    })
  }

  private referenceMatches(ref: ContactMailEvidenceReference, input: {
    tenantId: string; contactId: string; evidenceContext?: ContactMailEvidenceContext
  }, userId: string): boolean {
    return ref.tenantId === input.tenantId && ref.actorId === userId && ref.contactId === input.contactId &&
      ref.threadId === input.evidenceContext?.threadId && ref.runId === input.evidenceContext?.runId
  }

  private async discoverFormality(input: {
    tenantId: string; contactId: string; evidenceContext?: ContactMailEvidenceContext; formalityCursor?: string
  }, userId: string, result: ContactMailEnrichmentResult): Promise<ContactMailEnrichmentResult> {
    const context = input.evidenceContext
    if (!context) {
      result.formalityEvidence = {status: 'unavailable', sources: [], hasMore: false, nextCursor: null,
        limitations: ['Trusted chat context is unavailable for issuing model-selection evidence references. Existing explicit field receipts above remain authoritative.']}
      return result
    }
    const identity = await this.inTransaction(async trx => {
      const person = await sql<{ id: string; contacts: Record<string, unknown>; metadata: Record<string, unknown>; formality: string | null }>`
        SELECT p.id, p.contacts, p.metadata, p.formality FROM contact p
        WHERE p.tenant_id=${input.tenantId}::uuid AND p.id=${input.contactId}::uuid
          AND p.deleted_at IS NULL
          AND NOT EXISTS(SELECT 1 FROM contact_merge_redirect redirect
            WHERE redirect.tenant_id=p.tenant_id AND redirect.source_id=p.id)
          AND ${connectorContactAiVisibilityPredicate({tenantIdColumn: 'p.tenant_id', contactIdColumn: 'p.id'})}
          AND NOT EXISTS(SELECT 1 FROM object_ref r WHERE r.tenant_id=p.tenant_id
            AND r.object_type='contact' AND r.object_id=p.id AND(r.deleted_at IS NOT NULL OR r.no_ai_usage))
        FOR UPDATE OF p`.execute(trx)
      const contact = person.rows[0]
      if (!contact) {
        throw new Error('CONTACT_ENRICHMENT_CONTACT_UNAVAILABLE')
      }
      const emails = new Set(extractLegacyChannels(contact).channels.filter(c => c.type === 'email').map(c => c.normalized))
      const channels = await sql<{value_norm: string}>`SELECT point.value_norm FROM contact_channel_link link
        JOIN contact_point point ON point.tenant_id=link.tenant_id AND point.id=link.contact_point_id
        WHERE link.tenant_id=${input.tenantId}::uuid AND link.person_id=${input.contactId}::uuid
          AND link.type='email' AND link.valid_to IS NULL`.execute(trx)
      for (const channel of channels.rows) emails.add(channel.value_norm)
      return {emails: [...emails].sort(), formality: contact.formality}
    })
    const evidence: NonNullable<ContactMailEnrichmentResult['formalityEvidence']> = {
      status: 'formality selection pending', sources: [], hasMore: false, nextCursor: null, limitations: [
        'Opening and closing excerpts are bounded source text, not full mail or a semantic formality judgment. The model must decide du/Sie for this exact contact, including when other recipients are present, and submit a formality selection with evidenceRef in the next enrichment call.',
        'Only an owner-authored passage in this Sent message supports formality. Quoted earlier messages, including quoted greetings in closing excerpts, are not owner-authored proof; inspect the full body if attribution is unclear.',
        'Full current mail remains reachable through workspace_read domain=email read_mode=detail record_ref=completeBodyRef and its email_cursor continuation.',
      ],
    }
    result.formalityEvidence = evidence
    if (identity.formality === 'du' || identity.formality === 'Sie' || result.filled.some(f => f.field === 'formality')) {
      evidence.status = 'already_known'; return result
    }
    if (!identity.emails.length) { evidence.status = 'unavailable'; evidence.limitations.push('Contact has no resolved email addresses.'); return result }
    const prior = input.formalityCursor ? context.references.get(input.formalityCursor) : undefined
    if (input.formalityCursor && (!prior || !this.referenceMatches(prior, input, userId) || !prior.cursor ||
        JSON.stringify(prior.recipientAddresses) !== JSON.stringify(identity.emails))) {
      throw new Error('CONTACT_ENRICHMENT_FORMALITY_CURSOR_INVALID: re-read current evidence with selections=[] and no cursor')
    }
    const page = await this.mailReader.contactSentRecency({tenantId: input.tenantId, userId,
      recipientAddresses: identity.emails, count: 3, cursor: prior?.cursor})
    evidence.hasMore = page.coverage.has_more
    evidence.limitations.push(...page.limitations)
    for (const row of page.messages) {
      const source = await this.inTransaction(trx => new KyselyEmailMessageSemanticSourceRepository(trx)
        .readForContactEnrichment({tenantId: input.tenantId, sourceObjectId: row.message_id, actorUserId: userId}))
      // Revalidate current source visibility and owner/recipient binding before exposing any text.
      if (!source || source.user_id !== userId || source.direction !== 'outbound' ||
          !Array.isArray(source.to_emails_norm) || !source.to_emails_norm.some(address => identity.emails.includes(String(address)))) {
        evidence.limitations.push('A listed source became unavailable or changed owner/direction/recipient before its evidence read.'); continue
      }
      const account = await this.db.selectFrom('integration_account').select('account_email')
        .where('tenant_id', '=', input.tenantId).where('id', '=', source.source_account_id)
        .where(mailboxProcessingAccountPredicate('integration_account', userId, false)).executeTakeFirst()
      const aliases = await this.db.selectFrom('mailbox_identity_profile').select('identity_email_norm')
        .where('tenant_id', '=', input.tenantId).where('source_account_id', '=', source.source_account_id)
        .where('is_owned_reply_identity', '=', true).execute()
      if (!account || !source.from_email_norm || !new Set([account.account_email?.trim().toLowerCase(),
        ...aliases.map(a => a.identity_email_norm)]).has(source.from_email_norm)) {
        evidence.limitations.push('A listed source no longer has an active owned sending identity.'); continue
      }
      const body = source.body_text ?? source.body_clean_text
      if (!body) { evidence.limitations.push('A listed Sent source has no stored body.'); continue }
      // Bound mechanically by character position; the model, not a greeting regex, interprets it.
      const characters = Array.from(body)
      const excerpt = characters.slice(0, 1000).join('')
      const closingExcerpt = characters.length > 1000 ? characters.slice(Math.max(1000, characters.length - 600)).join('') : ''
      const bodyRef = `email_message:${row.message_id}`
      const ref = `${bodyRef}#${source.source_version}:${source.source_hash}`
      context.references.set(ref, {ref, tenantId: input.tenantId, actorId: userId, contactId: input.contactId,
        threadId: context.threadId, runId: context.runId, recipientAddresses: identity.emails,
        source: {mailId: row.message_id, objectRefId: source.objectRefId, sourceHash: source.source_hash,
          sourceVersion: String(source.source_version), updatedAt: source.updated_at.toISOString()}})
      evidence.sources.push({evidenceRef: ref, sourceMailId: row.message_id,
        mailDate: (source.sent_at ?? source.received_at ?? source.ingested_at).toISOString(),
        recipientAddresses: source.to_emails_norm.map(String), excerpt, closingExcerpt, excerptIsBounded: true,
        completeBodyRef: bodyRef, hasMoreBody: characters.length > 1600,
        omittedBodyCharacters: Math.max(0, characters.length - Array.from(excerpt).length - Array.from(closingExcerpt).length)})
      result.examinedMailIds.push(row.message_id)
    }
    if (page.coverage.continuation.cursor) {
      const ref = `contact_sent_page:${randomUUID()}`
      context.references.set(ref, {ref, tenantId: input.tenantId, actorId: userId, contactId: input.contactId,
        threadId: context.threadId, runId: context.runId, recipientAddresses: identity.emails,
        cursor: page.coverage.continuation.cursor})
      evidence.nextCursor = ref
      evidence.limitations.push('More own Sent messages remain. Repeat this contact enrichment call with selections=[] and formality_cursor=nextCursor to continue.')
    }
    if (!evidence.sources.length) evidence.status = 'unavailable'
    result.examinedMailIds = [...new Set(result.examinedMailIds)]
    return result
  }

  /** Only the existing admitted 1.6 transaction calls this; there is no automatic history scan. */
  async applyForNewMail(input: {
    claim: PreparedAtomicUnitEmailMaterializationClaim
    preparedSource: PreparedEmailMaterializationSource
    candidates: readonly ContactMailExtractionCandidate[]
  }): Promise<readonly string[]> {
    const generation = input.claim.sourceGeneration
    if (!this.db.isTransaction || generation.sourceFamily !== 'email_message' ||
        generation.deleted || generation.noAiUsage || generation.tenantId !== input.claim.tenantId) {
      return []
    }
    const trx = this.db as Transaction<Database>
    // Tenant-scoped source generations deliberately have ownerUserId=null; the actual mailbox
    // source/account relationship, not that projection, supplies its owner.
    const { findContactEnrichmentMailbox } = await import('../../db/repositories/emailMessage')
    const mailbox = await findContactEnrichmentMailbox(
      { tenantId: input.claim.tenantId, trx }, generation.sourceObjectId, generation.sourceAccountId,
    )
    if (!mailbox) return []
    const ownerUserId = mailbox.user_id
    const grouped = new Map<string, ContactMailFieldCandidate[]>()
    for (const item of input.candidates) {
      if (!item || typeof item !== 'object') continue
      const checked = ContactMailFieldCandidateSchema.safeParse(item.candidate)
      if (!checked.success) continue
      const candidate = checked.data
      if (candidate.source.mailId !== generation.sourceObjectId ||
          candidate.source.objectRefId !== generation.objectRefId ||
          candidate.source.sourceHash !== generation.sourceHash ||
          candidate.source.sourceVersion !== generation.sourceVersion) continue
      const participant = input.preparedSource.context.participants.find(p => p.addressNorm === item.contactAddress)
      if (!participant || participant.canonicalContactObjectRefIds.length !== 1) continue
      const ref = await trx.selectFrom('object_ref').select('object_id')
        .where('tenant_id', '=', input.claim.tenantId).where('object_type', '=', 'contact')
        .where('id', '=', participant.canonicalContactObjectRefIds[0]!)
        .where('deleted_at', 'is', null).where('no_ai_usage', '=', false).executeTakeFirst()
      if (!ref) continue
      const candidates = grouped.get(ref.object_id) ?? []
      candidates.push(candidate)
      grouped.set(ref.object_id, candidates)
    }
    const enrichedContactIds: string[] = []
    for (const [contactId, candidates] of grouped) {
      const result = await this.apply(trx, {
        tenantId: input.claim.tenantId, contactId, candidates,
        actorContext: { tenantId: input.claim.tenantId, traceId: input.claim.preparedJobId,
          actorType: 'system', actorId: SYSTEM_ACTOR_ID,
          source: 'sara.contact_mail_enrichment.new_mail', principalUserId: ownerUserId },
      }, ownerUserId, true)
      if (result.filled.length) enrichedContactIds.push(contactId)
    }
    return enrichedContactIds
  }

  private async inTransaction<T>(run: (trx: Transaction<Database>) => Promise<T>): Promise<T> {
    if (this.db.isTransaction) return run(this.db as Transaction<Database>)
    return this.db.transaction().setIsolationLevel('serializable').execute(run)
  }

  private async apply(trx: Transaction<Database>, input: ContactMailEnrichmentInput,
    userId: string, automatic: boolean, observedAt?: ReadonlyMap<string, number>): Promise<ContactMailEnrichmentResult> {
    // Untrusted model output must be entirely well formed before any write takes place.
    const candidates = input.candidates.map(candidate => ContactMailFieldCandidateSchema.parse(candidate))
    const result: ContactMailEnrichmentResult = { contactId: input.contactId, filled: [], skipped: [], examinedMailIds: [] }
    const person = await sql<{ id: string; contacts: Record<string, unknown>; metadata: Record<string, unknown> }>`
      SELECT p.id, p.contacts, p.metadata FROM contact p
      WHERE p.tenant_id=${input.tenantId}::uuid AND p.id=${input.contactId}::uuid
        AND p.deleted_at IS NULL
        AND NOT EXISTS(SELECT 1 FROM contact_merge_redirect redirect
          WHERE redirect.tenant_id=p.tenant_id AND redirect.source_id=p.id)
        AND ${connectorContactAiVisibilityPredicate({tenantIdColumn: 'p.tenant_id', contactIdColumn: 'p.id'})}
        AND NOT EXISTS(SELECT 1 FROM object_ref r WHERE r.tenant_id=p.tenant_id
          AND r.object_type='contact' AND r.object_id=p.id AND(r.deleted_at IS NOT NULL OR r.no_ai_usage))
      FOR UPDATE OF p`.execute(trx)
    const contact = person.rows[0]
    if (!contact) {
      if (automatic) {
        result.skipped = candidates.map(candidate => ({field: candidate.field, reason: 'contact_unavailable'}))
        return result
      }
      throw new Error('CONTACT_ENRICHMENT_CONTACT_UNAVAILABLE')
    }
    const emails = new Set(extractLegacyChannels(contact).channels.filter(c => c.type === 'email').map(c => c.normalized))
    const channels = await sql<{value_norm: string}>`SELECT point.value_norm FROM contact_channel_link link
      JOIN contact_point point ON point.tenant_id=link.tenant_id AND point.id=link.contact_point_id
      WHERE link.tenant_id=${input.tenantId}::uuid AND link.person_id=${input.contactId}::uuid
        AND link.type='email' AND link.valid_to IS NULL`.execute(trx)
    for (const channel of channels.rows) emails.add(channel.value_norm)
    const admitted = createSemanticSourceAdmissionService(trx)
    const sources = new KyselyEmailMessageSemanticSourceRepository(trx)
    const accepted: ContactMailFieldCandidate[] = []
    for (const candidate of candidates) {
      const source = candidate.source
      result.examinedMailIds.push(source.mailId)
      const conflict = candidates.some(other => other.field === candidate.field && other.value !== candidate.value)
      const reject = (reason: string) => result.skipped.push({field: candidate.field, reason})
      if (conflict) { reject('conflicting_evidence'); continue }
      const message = !automatic
        ? await sources.readForContactEnrichment({tenantId: input.tenantId, sourceObjectId: source.mailId, actorUserId: userId})
        : await trx.selectFrom('email_message as message')
        .innerJoin('object_ref as ref', join => join.onRef('ref.tenant_id', '=', 'message.tenant_id')
          .on('ref.object_type', '=', 'email_message').onRef('ref.object_id', '=', 'message.id'))
        .select(['message.id', 'message.user_id', 'message.source_account_id', 'message.from_email_norm',
          'message.to_emails_norm', 'message.direction', 'message.body_text', 'message.body_clean_text',
          'message.sent_at', 'message.received_at', 'message.ingested_at', 'ref.source_hash', 'ref.source_version',
          'message.body_html', 'message.from_name', 'message.thread_id', 'message.source_provider',
          'message.source_object_id', 'message.in_reply_to', 'message.references'])
        .where('message.tenant_id', '=', input.tenantId).where('message.id', '=', source.mailId)
        .where('message.deleted_at', 'is', null).where('ref.id', '=', source.objectRefId)
        .where('ref.deleted_at', 'is', null).where('ref.no_ai_usage', '=', false)
        .where(mailboxProcessingSourcePredicate({tenantId: 'message.tenant_id', ownerUserId: 'message.user_id',
          sourceAccountId: 'message.source_account_id'}, userId, true)).executeTakeFirst()
      if (!message) { reject('source_unavailable'); continue }
      const mailDate = message.sent_at ?? message.received_at ?? message.ingested_at
      const body = message.body_text ?? message.body_clean_text ??
        (message.body_html ? emailHtmlToText(message.body_html) : null)
      if (!automatic && (!('objectRefId' in message) || message.objectRefId !== source.objectRefId ||
          !('updated_at' in message) || !(message.updated_at instanceof Date) || message.updated_at.getTime() !== observedAt?.get(source.mailId))) {
        reject('source_changed'); continue
      }
      if (message.source_hash.toLowerCase() !== source.sourceHash || String(message.source_version) !== source.sourceVersion ||
          mailDate.getTime() !== new Date(source.mailDate).getTime()) {
        reject('source_changed'); continue
      }
      if (!body) { reject('source_body_unavailable'); continue }
      const literalExcerpt = sourceLiteralExcerpt(source.excerpt, body)
      if (literalExcerpt === null) {
        reject('excerpt_not_in_current_source: copy an unchanged source excerpt; only whitespace may differ'); continue
      }
      const canonicalCandidate = ContactMailFieldCandidateSchema.safeParse({
        ...candidate, value: candidate.field === 'address'
          ? sourceLiteralAddressValue(candidate.value, literalExcerpt) ?? candidate.value : candidate.value,
        source: {...source, excerpt: literalExcerpt},
      })
      if (!canonicalCandidate.success) {
        reject('source_excerpt_or_value_invalid: choose a shorter unchanged excerpt containing the literal field value'); continue
      }
      if (automatic) {
        const identity = await sources.readCurrentIdentity({tenantId: input.tenantId, sourceObjectId: source.mailId})
        if (!identity || identity.deleted || identity.noAiUsage || identity.sourceHash !== source.sourceHash) {
          reject('source_changed_or_unavailable'); continue
        }
        const activation = contactMailEnrichmentActivation()
        const arrivedAt = message.received_at ?? message.sent_at
        if (!activation || !arrivedAt || arrivedAt <= activation || message.user_id !== userId) { reject('not_new_mail'); continue }
        const gate = await new KyselyEmailInboundGateVerdictReader(trx).read({tenantId: input.tenantId, messageId: source.mailId})
        if (gate !== 'keep' && gate !== 'not_applicable') { reject('source_gate_denied'); continue }
        const policy = await admitted.read({tenantId: input.tenantId, objectRefId: source.objectRefId})
        if (!policy?.admitted || policy.object.sourceHash !== source.sourceHash ||
            policy.object.sourceVersion !== source.sourceVersion) { reject('source_policy_denied'); continue }
      }
      const account = await trx.selectFrom('integration_account').select('account_email')
        .where('tenant_id', '=', input.tenantId).where('id', '=', message.source_account_id)
        .where('user_id', '=', message.user_id).where('status', '=', 'active').executeTakeFirst()
      const aliases = await trx.selectFrom('mailbox_identity_profile').select('identity_email_norm')
        .where('tenant_id', '=', input.tenantId).where('source_account_id', '=', message.source_account_id)
        .where('is_owned_reply_identity', '=', true).execute()
      const owned = new Set([account?.account_email?.trim().toLowerCase(), ...aliases.map(a => a.identity_email_norm)])
      const sender = message.from_email_norm
      const recipients: string[] = Array.isArray(message.to_emails_norm) ? message.to_emails_norm : []
      const directionMatches = candidate.field === 'formality'
        ? message.user_id === userId && message.direction === 'outbound' && !!sender && owned.has(sender) && recipients.some(address => emails.has(address))
        : message.direction === 'inbound' && !!sender && !owned.has(sender) && emails.has(sender)
      if (!account || !directionMatches) { reject('source_direction_or_contact_mismatch'); continue }
      // The grant-readable source was checked above for this actor. Independently require the
      // canonical speaker admission of this exact source owner/mailbox, including parent policy.
      const speakerSource = await sql<{id: string}>`SELECT source.id FROM public.email_message source
        WHERE source.tenant_id=${input.tenantId}::uuid AND source.id=${message.id}::uuid
          AND source.user_id=${message.user_id}::uuid
          AND source.source_account_id=${message.source_account_id}::uuid
          AND ${admittedSpeakerSource('source', message.user_id, 'processing')}`.execute(trx)
      if (!speakerSource.rows.length) { reject('speaker_source_policy_denied'); continue }
      // Flat canonical hashes deliberately stay stable. Speaker evidence is re-evaluated now,
      // including newly arrived originals and revoked original-source admission, before any fill.
      if (!message.body_html?.trim() && !message.body_text?.trim()) {
        reject('speaker_source_unavailable'); continue
      }
      const { originals, addressRoles } = await new EmailMessageSpeakerViewService({ use: 'processing', db: trx}).loadOriginals({
        tenantId: input.tenantId, userId: message.user_id, sourceAccountId: message.source_account_id,
        provider: message.source_provider, sourceObjectId: message.source_object_id,
        threadId: message.thread_id, inReplyTo: message.in_reply_to, references: message.references ?? [],
        sentAt: message.sent_at, receivedAt: message.received_at, ingestedAt: message.ingested_at,
      })
      const senderAddress = sender!.trim().toLowerCase()
      const senderIsOwn = addressRoles.get(senderAddress) === 'own'
      if (candidate.field === 'formality' ? !senderIsOwn : senderIsOwn) {
        reject('speaker_role_or_author_mismatch'); continue
      }
      const segmented = segmentEmail({bodyHtml: message.body_html, bodyText: message.body_text,
        from: {email: sender, name: message.from_name}, sentAt: message.sent_at?.toISOString() ?? null,
        originals})
      // Formatting can split a signature. Only adjacent, equally admitted spans may form a block;
      // a quote, another author, uncertainty or any other kind always ends it.
      const blocks: string[] = []
      let block = ''
      for (const segment of segmented.segments) {
        const kindAllowed = candidate.field === 'formality'
          ? (segment.kind === 'own_text' && !segment.quoted) || segment.kind === 'inline_reply'
          : segment.kind === 'signature' && !segment.quoted
        const allowed = kindAllowed && segment.confidence === 'high' &&
          segment.author.email?.trim().toLowerCase() === senderAddress
        if (allowed) block += segment.text
        else if (block) { blocks.push(block); block = '' }
      }
      if (block) blocks.push(block)
      if (!blocks.some(text => sourceLiteralExcerpt(literalExcerpt, text) !== null)) {
        reject('excerpt_not_in_current_authored_segment'); continue
      }
      accepted.push(canonicalCandidate.data)
    }
    result.examinedMailIds = [...new Set(result.examinedMailIds)]
    if (!accepted.length) return result
    for (const candidate of accepted) authorizedCandidates.set(candidate, {
      executor: trx, tenantId: input.tenantId, contactId: input.contactId, principalUserId: userId,
      digest: JSON.stringify(candidate),
    })
    try {
      const filled = await this.contacts.fillMissingFields({...input, candidates: accepted}, trx)
      result.filled.push(...filled.filled)
      result.skipped.push(...filled.skipped)
      return result
    } finally {
      for (const candidate of accepted) authorizedCandidates.delete(candidate)
    }
  }
}

export function createContactMailEnrichmentService(db: Kysely<Database>, contacts: ContactMailCanonicalFillPort) {
  return new ContactMailEnrichmentService(db, contacts)
}
