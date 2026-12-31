import { buildEmailMailContext } from './EmailAtomicUnitMailContext'
import { stripHtml } from '../EmailMessageNormalizationService'
import { EmailMessageSpeakerViewService, emailSpeakerSourceHashSql } from '../EmailMessageSpeakerViewService'
import { validateEmailSpeakerView } from '../EmailMessageSpeakerView'
import { EMAIL_SEGMENTS_VERSION, segmentEmail } from '../EmailThreadSegmenter'
import { mapEmailSpeakerAtomicUnitSource } from './EmailSpeakerAtomicUnitSource'
import { loadCanonicalPromptPreferences } from '../../ai-employees/canonical/promptContext'
import { SemanticSourceDataError, semanticSourceDataCode, semanticSourceInfrastructureCode } from '../semantic-memory/admission/SemanticSourceFailure'
import { PreparedObjectRegistrationService } from '../prepared-metadata/PreparedObjectRegistrationService'
import type { EmailThreadContextSnapshot } from './PreparedAtomicUnitEmailMaterializationPipelineService'
import { emailAtomicUnitPolicyCompatible } from './EmailAtomicUnitSettingsPolicyCompatibility'
import { emailMessageCorrespondencePredicate } from '../MailIdentityService'
import { EmailSemanticMetadataHandoffService } from '../atomic-units/EmailSemanticMetadataHandoffService'
import { EMAIL_KNOWLEDGE_NOT_PRECHECKED, KyselyEmailInboundGateVerdictReader } from '../atomic-units/EmailInboundGateVerdictReader'
import { EffectiveSettingsService } from '../../settings/EffectiveSettingsService'
import { SEMANTIC_MEMORY_SOURCES_SETTING_KEY, semanticMemorySourceSettingsSchema } from '../../settings/semantic-memory/contracts'
import { mailKnowledgeSettingsPermit, preparedMailKnowledgeSource } from './PreparedWorkAdmissionService'
import { selectEmailAtomicUnitSemanticPromptBases } from './EmailAtomicUnitSemanticPromptBasis'
import { contactMailEnrichmentActivation } from '../atomic-units/ContactMailEnrichmentContracts'
import { redactSensitiveText } from '../logging/SensitiveLogRedaction'
import { createHash } from 'node:crypto'

import { sql, type Kysely } from 'kysely'

import type { Database } from '../../config/database'
import {
  readSignatureVisualInspection,
  SIGNATURE_VISUAL_INSPECTION_SCHEMA,
} from '../evidence/SignatureStatusVerificationService'
import { createSemanticSourceAdmissionService } from '../semantic-memory/admission/SemanticSourceAdmissionService'
import {
  deriveEmailThreadIndependenceGroupId,
  EmailSemanticSourceGenerationSchema,
  EmailSourceContinuationSchema,
  type EmailSemanticSourceFamily,
  type EmailSemanticSourceGeneration,
  type EmailSourceContinuation,
} from '../semantic-memory/sources/EmailSemanticSourceContracts'
import {
  EMAIL_ATOMIC_UNIT_MATERIALIZATION_PROFILE_BY_FAMILY,
  EMAIL_ATOMIC_UNIT_PROCESSING_REVISION,
} from '../semantic-memory/sources/EmailSemanticSourceAdmissionTrigger'
import { KyselyEmailMessageSemanticSourceRepository } from '../semantic-memory/sources/KyselyEmailMessageSemanticSourceRepository'
import { PreparedAssetReadinessService } from './PreparedAssetReadinessService'
import { PREPARATION_LANE_REGISTRY_HASH } from './PreparationLaneRegistry'
import type {
  PreparedAssetReadinessPort,
  PreparedAtomicUnitEmailClaimPort,
  PreparedAtomicUnitEmailCurrentFence,
  PreparedAtomicUnitEmailMaterializationClaim,
  PreparedAtomicUnitEmailMaterializationLease,
  PreparedEmailAttachmentReadiness,
  PreparedEmailLaneBridgePort,
  PreparedEmailLaneMaterializationResult,
  PreparedEmailMaterializationSource,
} from './PreparedAtomicUnitEmailMaterializationPipelineService'
import { KyselyPreparedAtomicUnitEmailParticipantRepository } from './KyselyPreparedAtomicUnitEmailParticipantRepository'
import {
  contentSafeEmailSourceError,
  mapEmailAuthorship,
  mapEmailSourceGenerationParticipants,
} from './PreparedAtomicUnitEmailSourceMapping'

const MAX_EVIDENCE_BASES = 64
type ClaimRow = Awaited<ReturnType<KyselyPreparedAtomicUnitEmailSourceRepository['readClaimRow']>>

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

/**
 * Canonical read owner for a claimed email Atomic Unit job. All reads are tenant-bound and reuse
 * current Prepared Work, object_ref, admission, email, asset, and prepared-evidence owners.
 */
export class KyselyPreparedAtomicUnitEmailSourceRepository
  implements
    PreparedAtomicUnitEmailClaimPort,
    PreparedEmailLaneBridgePort,
    PreparedAssetReadinessPort
{
  private readonly readiness: PreparedAssetReadinessService
  private readonly admission: ReturnType<typeof createSemanticSourceAdmissionService>
  private readonly participants: KyselyPreparedAtomicUnitEmailParticipantRepository

  constructor(private readonly db: Kysely<Database>) {
    this.readiness = new PreparedAssetReadinessService(db)
    this.admission = createSemanticSourceAdmissionService(db)
    this.participants = new KyselyPreparedAtomicUnitEmailParticipantRepository(db)
  }

  async loadClaimed(
    input: PreparedAtomicUnitEmailMaterializationLease
  ): Promise<PreparedAtomicUnitEmailMaterializationClaim | null> {
    const row = await this.readClaimRow(input, true)
    if (!row) return null
    const sourceGeneration = await this.buildGeneration(row)
    if (!sourceGeneration) throw new SemanticSourceDataError('EMAIL_SOURCE_GENERATION_CHANGED')
    // This is preparation, outside the source READ ONLY fence and outside provider execution.
    if (sourceGeneration.sourceFamily === 'email_message') {
      const current = await this.admission.read({ tenantId: input.tenantId, objectRefId: sourceGeneration.objectRefId })
      if (await emailAtomicUnitPolicyCompatible(this.db, { tenantId: input.tenantId,
        sourceFamily: 'email_message', policyRevision: sourceGeneration.admissionPolicyRevision,
        policyHash: sourceGeneration.admissionPolicyHash, current })) {
        // Every message job includes assessment; identity preparation does not admit knowledge.
        await new PreparedObjectRegistrationService(this.db).ensureEmailThreadIdentityForMessage(
          input.tenantId, sourceGeneration.sourceObjectId, 'assessment')
      }
    }
    const continuation = readClaimContinuation(row.metrics_json, sourceGeneration)
    if (continuation === undefined) return null
    const sourceContextSnapshot = readThreadContextSnapshot(row.metrics_json)
    if (sourceContextSnapshot === null) return null
    if (sourceGeneration.sourceFamily === 'email_message') {
      // A normal current-lease retry converges a missing metadata generation even after the
      // discovery cursor drained. This enqueue commits independently of later extraction.
      await new EmailSemanticMetadataHandoffService(this.db).ensure({
        tenantId: input.tenantId, objectRefId: sourceGeneration.objectRefId,
        objectId: sourceGeneration.sourceObjectId, sourceHash: sourceGeneration.sourceHash,
        sourceVersion: Number(sourceGeneration.sourceVersion),
        policyRevision: sourceGeneration.admissionPolicyRevision,
        policyHash: sourceGeneration.admissionPolicyHash, lease: input,
      })
    }
    return {
      preparedJobId: row.id,
      tenantId: row.tenant_id,
      workerId: input.workerId,
      leaseGeneration: input.leaseGeneration,
      sourceGeneration,
      continuation,
      ...(sourceContextSnapshot ? { sourceContextSnapshot } : {}),
    }
  }

  async readCurrentFence(
    input: PreparedAtomicUnitEmailMaterializationLease
  ): Promise<PreparedAtomicUnitEmailCurrentFence | null> {
    if (!this.db.isTransaction) {
      return this.db.transaction().setIsolationLevel('repeatable read').execute(async tx => {
        await sql`SET TRANSACTION READ ONLY`.execute(tx)
        return new KyselyPreparedAtomicUnitEmailSourceRepository(tx).readCurrentFence(input)
      })
    }
    const row = await this.readClaimRow(input, true)
    if (!row) return null
    const generation = await this.buildGeneration(row)
    if (!generation) return null
    const current = await this.admission.read({
      tenantId: input.tenantId,
      objectRefId: generation.objectRefId,
    })
    const admitted = Boolean(
      current?.admitted &&
      current.applicable &&
      current.sourceFamily === generation.sourceFamily &&
      current.object.objectRefId === generation.objectRefId &&
      current.object.objectType === generation.sourceObjectType &&
      current.object.objectId === generation.sourceObjectId &&
      current.object.sourceHash === generation.sourceHash &&
      current.object.sourceVersion === generation.sourceVersion &&
      current.object.deleted === generation.deleted &&
      current.object.noAiUsage === generation.noAiUsage &&
      await emailAtomicUnitPolicyCompatible(this.db, {
        tenantId: input.tenantId, sourceFamily: generation.sourceFamily,
        policyRevision: generation.admissionPolicyRevision,
        policyHash: generation.admissionPolicyHash, current,
      })
    )
    return { generation, admitted }
  }

  async buildForJob(
    input: Parameters<PreparedEmailLaneBridgePort['buildForJob']>[0]
  ): Promise<PreparedEmailLaneMaterializationResult | null> {
    // Atomic memory uses the full admitted source, not the legacy importance-qualified
    // metadata projection. The semantic extractor does not consume that projection.
    try {
      const source = await this.loadMessageOrThreadSource(input)
      return source ? { state: 'ready', lane: null, source } : null
    } catch (error) {
      if (semanticSourceInfrastructureCode(error)) throw error
      const dataCode = semanticSourceDataCode(error)
      if (dataCode) return { state: 'source_unavailable', code: dataCode }
      if (error instanceof EmailPreparedSourceGenerationDriftError) {
        return { state: 'stale_reprocess_required', code: 'EMAIL_PREPARED_SOURCE_GENERATION_DRIFT' }
      }
      return {
        state: 'failed_terminal',
        code: contentSafeEmailSourceError(error, 'EMAIL_PREPARED_SOURCE_INVALID'),
      }
    }
  }

  /** Read-only proof that canonical clean-body preparation, specifically, blocks this source. */
  async isMetadataPrerequisiteBlocking(
    input: Parameters<PreparedEmailLaneBridgePort['buildForJob']>[0]
  ): Promise<boolean> {
    try {
      await this.loadMessageOrThreadSource(input, true)
      return false
    } catch (error) {
      return error instanceof EmailMetadataPrerequisiteMissingError
    }
  }

  async resolve(
    input: Parameters<PreparedAssetReadinessPort['resolve']>[0]
  ): Promise<PreparedEmailAttachmentReadiness> {
    const versionRef = await this.db.selectFrom('object_ref').select(['deleted_at', 'no_ai_usage'])
      .where('tenant_id', '=', input.tenantId).where('object_type', '=', 'asset_version')
      .where('object_id', '=', input.assetVersionId).executeTakeFirst()
    if (!versionRef) return { state: 'blocked_unsupported', reason: 'EMAIL_ATTACHMENT_ASSET_VERSION_REF_MISSING', artifactRefs: [] }
    if (versionRef.deleted_at || versionRef.no_ai_usage) return {
      state: 'blocked_unsupported', reason: 'EMAIL_ATTACHMENT_SOURCE_POLICY_BLOCKED', artifactRefs: [] }
    const readiness = await this.readiness.resolve(input)
    if (readiness.state !== 'ready_reusable') return readiness
    try {
      const source = await this.loadAttachmentSource(
        input.tenantId,
        input.assetVersionId,
        input.claimedSource
      )
      return source
        ? { ...readiness, source }
        : { ...readiness, state: 'blocked_unsupported', reason: 'evidence_unavailable' }
    } catch (error) {
      if (semanticSourceInfrastructureCode(error)) throw error
      const code = semanticSourceDataCode(error)
      if (!code) throw error
      return { ...readiness, state: 'blocked_unsupported', reason: code }
    }
  }

  private readClaimRow(
    input: PreparedAtomicUnitEmailMaterializationLease,
    requireLiveLease: boolean
  ) {
    return this.db
      .selectFrom('prepared_job as job')
      .innerJoin('prepared_object_requirement as requirement', (join) =>
        join
          .onRef('requirement.tenant_id', '=', 'job.tenant_id')
          .onRef('requirement.id', '=', 'job.requirement_id')
      )
      .innerJoin('object_ref as object', (join) =>
        join
          .onRef('object.tenant_id', '=', 'job.tenant_id')
          .onRef('object.id', '=', 'job.object_ref_id')
      )
      .select([
        'job.id',
        'job.tenant_id',
        'job.object_ref_id',
        'job.source_job_table',
        'job.source_job_id',
        'job.source_hash',
        'job.source_version',
        'job.processing_revision',
        'job.admission_policy_revision',
        'job.admission_policy_hash',
        'job.job_version',
        'job.lane_registry_hash',
        'job.metrics_json',
        'job.created_at',
        'job.lease_until',
        'requirement.requirement_key',
        'requirement.lane_id',
        'requirement.lane_variant',
        'requirement.registry_hash as requirement_registry_hash',
        'requirement.is_current',
        'requirement.source_hash as requirement_source_hash',
        'requirement.source_version as requirement_source_version',
        'requirement.processing_revision as requirement_processing_revision',
        'requirement.admission_policy_revision as requirement_admission_policy_revision',
        'requirement.admission_policy_hash as requirement_admission_policy_hash',
        'object.object_type',
        'object.object_id',
        'object.workspace_id',
        'object.owner_user_id',
        'object.source_provider',
        'object.source_account_id',
        'object.source_hash as object_source_hash',
        'object.source_version as object_source_version',
        'object.no_ai_usage',
        'object.deleted_at',
        'object.updated_at as object_updated_at',
      ])
      .where('job.id', '=', input.preparedJobId)
      .where('job.tenant_id', '=', input.tenantId)
      .where('job.lane', '=', 'prepared.atomic_unit')
      .where('job.status', '=', 'running')
      .where('job.lease_owner', '=', input.workerId)
      .where('job.lease_generation', '=', String(input.leaseGeneration))
      .$if(requireLiveLease, (query) => query.where('job.lease_until', '>', new Date()))
      .executeTakeFirst()
  }

  private async buildGeneration(row: NonNullable<ClaimRow>) {
    if (
      !row.object_ref_id ||
      !row.source_job_id ||
      row.source_job_table !== row.object_type ||
      row.source_job_id !== row.object_id ||
      !isEmailSourceFamily(row.object_type) ||
      !row.is_current ||
      row.source_hash !== row.object_source_hash ||
      row.source_version !== row.object_source_version ||
      row.source_hash !== row.requirement_source_hash ||
      row.source_version !== row.requirement_source_version ||
      row.processing_revision !== row.requirement_processing_revision ||
      row.admission_policy_revision !== row.requirement_admission_policy_revision ||
      row.admission_policy_hash !== row.requirement_admission_policy_hash ||
      !row.processing_revision ||
      !row.admission_policy_revision ||
      !row.admission_policy_hash
    ) {
      return null
    }
    const expectedProfile = EMAIL_ATOMIC_UNIT_MATERIALIZATION_PROFILE_BY_FAMILY[row.object_type]
    if (
      row.requirement_key !== 'atomic_units' ||
      row.lane_id !== 'prepared.atomic_unit' ||
      row.lane_variant !== expectedProfile ||
      row.job_version !== expectedProfile ||
      row.lane_registry_hash !== PREPARATION_LANE_REGISTRY_HASH ||
      row.requirement_registry_hash !== PREPARATION_LANE_REGISTRY_HASH ||
      row.processing_revision !== EMAIL_ATOMIC_UNIT_PROCESSING_REVISION
    ) {
      return null
    }
    const common = {
      schema: 'sara.email-semantic-source-generation.v1' as const,
      tenantId: row.tenant_id,
      workspaceKey: row.workspace_id ?? '00000000-0000-0000-0000-000000000000',
      scopeKind: row.workspace_id ? ('workspace' as const) : ('tenant' as const),
      ownerUserId: row.workspace_id ? row.owner_user_id : null,
      objectRefId: row.object_ref_id,
      sourceHash: row.source_hash.toLowerCase(),
      sourceVersion: String(row.source_version),
      processingRevision: row.processing_revision.toLowerCase(),
      observedAt: row.object_updated_at.toISOString(),
      recordedAt: row.created_at.toISOString(),
      deleted: row.deleted_at !== null,
      noAiUsage: row.no_ai_usage,
      admissionPolicyHash: row.admission_policy_hash.toLowerCase(),
      admissionPolicyRevision: row.admission_policy_revision,
      processingOutcome: 'processing' as const,
    }
    if (row.object_type === 'email_message') {
      const message = await this.db
        .selectFrom('email_message')
      .where(emailMessageCorrespondencePredicate('email_message'))
        .select([
          'id',
          'thread_id',
          'source_account_id',
          'provider_message_id',
          'source_provider',
          'direction',
          'from_email_norm',
          'to_emails_norm',
          'cc_emails_norm',
          'bcc_emails_norm',
        ])
        .where('tenant_id', '=', row.tenant_id)
        .where('id', '=', row.object_id)
        .executeTakeFirst()
      if (!message?.thread_id || !message.provider_message_id || !message.direction) return null
      const participants = mapEmailSourceGenerationParticipants(
        row.tenant_id,
        message.source_provider,
        message
      )
      if (!participants) return null
      return EmailSemanticSourceGenerationSchema.parse({
        ...common,
        sourceFamily: 'email_message',
        sourceObjectType: 'email_message',
        sourceObjectId: message.id,
        sourceAccountId: message.source_account_id,
        providerMessageId: message.provider_message_id,
        threadObjectId: message.thread_id,
        direction: message.direction,
        sender: participants.sender,
        recipients: participants.recipients,
      })
    }
    if (row.object_type === 'email_thread') {
      const thread = await this.db
        .selectFrom('email_thread')
        .select(['id', 'source_account_id', 'provider_thread_id'])
        .where('tenant_id', '=', row.tenant_id)
        .where('id', '=', row.object_id)
        .executeTakeFirst()
      if (!thread?.provider_thread_id) return null
      return EmailSemanticSourceGenerationSchema.parse({
        ...common,
        sourceFamily: 'email_thread',
        sourceObjectType: 'email_thread',
        sourceObjectId: thread.id,
        sourceAccountId: thread.source_account_id,
        providerThreadId: thread.provider_thread_id,
      })
    }
    const attachment = await this.db
      .selectFrom('email_attachment as attachment')
      .innerJoin('email_attachment_source as source', (join) =>
        join
          .onRef('source.tenant_id', '=', 'attachment.tenant_id')
          .onRef('source.email_attachment_id', '=', 'attachment.id')
          .onRef('source.source_account_id', '=', 'attachment.source_account_id')
      )
      .innerJoin('asset_versions as version', 'version.id', 'attachment.asset_version_id')
      .innerJoin('asset_text as text', 'text.asset_version_id', 'version.id')
      .select([
        'attachment.id',
        'attachment.email_message_id',
        'version.id as version_id',
        'version.checksum',
        'text.content_hash',
        'source.provider_attachment_id',
      ])
      .where('attachment.tenant_id', '=', row.tenant_id)
      .where('attachment.id', '=', row.object_id)
      .orderBy('source.id', 'asc')
      .executeTakeFirst()
    if (!attachment?.version_id || !attachment.content_hash) return null
    return EmailSemanticSourceGenerationSchema.parse({
      ...common,
      sourceFamily: 'email_attachment',
      sourceObjectType: 'email_attachment',
      sourceObjectId: attachment.id,
      parentMessageObjectId: attachment.email_message_id,
      providerAttachmentId: attachment.provider_attachment_id,
      attachmentChecksum: attachment.checksum?.toLowerCase() ?? null,
      assetVersionObjectId: attachment.version_id,
      assetVersionTextHash: attachment.content_hash.toLowerCase(),
    })
  }

  private async loadMessageOrThreadSource(
    input: Parameters<PreparedEmailLaneBridgePort['buildForJob']>[0],
    metadataDependencyProbe = false,
    includeOptionalContext = true
  ): Promise<PreparedEmailMaterializationSource | null> {
    const messageIds =
      input.object_type === 'email_message'
        ? [input.object_id]
        : await this.db
            .selectFrom('email_message')
      .where(emailMessageCorrespondencePredicate('email_message'))
            .select('id')
            .where('tenant_id', '=', input.tenant_id)
            .where('thread_id', '=', input.object_id)
            .where('deleted_at', 'is', null)
            .orderBy(sql`COALESCE(sent_at, received_at, ingested_at)`, 'asc')
            .orderBy('id', 'asc')
            .execute()
            .then((rows) => rows.map((row) => row.id))
    if (messageIds.length === 0) {
      throw new Error('EMAIL_PREPARED_SOURCE_EVIDENCE_OVERFLOW')
    }
    const messages = await this.db
      .selectFrom('email_message as message')
      .where(emailMessageCorrespondencePredicate('message'))
      .innerJoin('object_ref as object', (join) =>
        join
          .onRef('object.tenant_id', '=', 'message.tenant_id')
          .on('object.object_type', '=', 'email_message')
          .onRef('object.object_id', '=', 'message.id')
      )
      .select([
        'message.id',
        'message.user_id',
        'message.thread_id',
        'message.source_account_id',
        'object.workspace_id as object_workspace_id',
        'object.owner_user_id as object_owner_user_id',
        'message.source_provider',
        'message.from_email_norm',
        'message.to_emails_norm',
        'message.cc_emails_norm',
        'message.bcc_emails_norm',
        'message.subject',
        'message.language',
        'message.body_clean_text',
        'message.body_text',
        'message.body_html',
        'message.from_name',
        'message.source_object_id',
        'message.in_reply_to',
        'message.references',
        'message.direction',
        'message.ingested_at',
        'message.received_at',
        'message.sent_at',
        'message.body_hash',
        'message.is_auto_generated',
        'object.id as object_ref_id',
        'object.source_hash',
        'object.source_version',
        // The SOURCE time of the mail, never the row's own bookkeeping time: `observed_at` on a
        // unit means "when the fact was observed in the world", which for an email statement is
        // when the mail was sent (— all 54 live email units carried the
        // extraction day instead). Same COALESCE order the thread message ordering uses above.
        sql<Date>`COALESCE(message.sent_at, message.received_at, message.ingested_at)`.as(
          'source_observed_at'
        ),
      ])
      .select(emailSpeakerSourceHashSql('message').as('speaker_source_hash'))
      .where('message.tenant_id', '=', input.tenant_id)
      .where('message.id', 'in', messageIds)
      .where('object.deleted_at', 'is', null)
      .where('object.no_ai_usage', '=', false)
      .execute()
    if (messages.length !== messageIds.length) return null
    // Use the same saved response-language authority as the canonical assistant.
    const ownerUserId = input.object_type === 'email_message' ? messages[0]?.user_id : null
    const ownerPreferences = ownerUserId
      ? await loadCanonicalPromptPreferences(this.db, input.tenant_id, ownerUserId)
      : null
    const ownerLanguage = ownerPreferences?.user_language.primary_language
      ?? ownerPreferences?.user_language.ui_locale ?? null
    const messagesById = new Map(messages.map((message) => [message.id, message]))
    const orderedMessages = messageIds.map((id) => messagesById.get(id)!)
    const canonicalMessages = new KyselyEmailMessageSemanticSourceRepository(this.db)
    for (const message of orderedMessages) {
      const canonical = await canonicalMessages.readCurrentIdentity({
        tenantId: input.tenant_id,
        sourceObjectId: message.id,
      })
      if (!canonical || canonical.noAiUsage || canonical.deleted) return null
      if (canonical.sourceHash !== message.source_hash.toLowerCase()) {
        throw new EmailPreparedSourceGenerationDriftError()
      }
    }
    const currentMessage = orderedMessages[0]!
    const participants = await this.participants.load(input.tenant_id, orderedMessages)
    const senderRefs = participants.find(p => p.addressNorm === currentMessage.from_email_norm)?.canonicalContactObjectRefIds ?? []
    let senderName = currentMessage.from_name?.trim() || null
    if (!senderName && senderRefs.length === 1) {
      // Reuse the participant repository's authorized, unambiguous Contact identity.
      const contact = await this.db.selectFrom('contact as person')
        .innerJoin('object_ref as ref', 'ref.object_id', 'person.id')
        .select(['person.first_name', 'person.last_name'])
        .where('person.tenant_id', '=', input.tenant_id).where('ref.tenant_id', '=', input.tenant_id)
        .where('ref.id', '=', senderRefs[0]).where('ref.object_type', '=', 'contact')
        .where('person.deleted_at', 'is', null).where('ref.deleted_at', 'is', null).where('ref.no_ai_usage', '=', false)
        .executeTakeFirst()
      senderName = contact ? `${contact.first_name} ${contact.last_name}`.trim() || null : null
    }
    const { today_local: _clock, ...dateContext } = buildEmailMailContext({
      subject: currentMessage.subject, cleanedBody: currentMessage.body_clean_text ?? '',
      profileLanguage: ownerLanguage, observedAt: currentMessage.source_observed_at,
    })
    const mailContext = { ...dateContext, sender_name: senderName ?? currentMessage.from_email_norm }
    const knowledgeReader = new KyselyEmailInboundGateVerdictReader(this.db)
    const knowledgePrechecked = (await Promise.all(orderedMessages.map(message =>
      knowledgeReader.readKnowledgePrecheck({ tenantId: input.tenant_id, messageId: message.id })))).every(Boolean)
    // The inbound gate does not precheck outbound mail. Both directions still supply
    // current-mail text for assessment; assessment-only text never admits knowledge.
    const assessmentInput = input.object_type === 'email_message'
      ? { untrustedText: redactSensitiveText(currentMessage.body_text?.trim() ||
          (currentMessage.body_html ? stripHtml(currentMessage.body_html) : '') || currentMessage.body_clean_text || '') }
      : undefined
    // Missing canonical body and machine-mail exceptions are assessment-only. No raw text
    // becomes knowledge evidence and no alternative normalization product is written.
    if (!knowledgePrechecked || (assessmentInput && !currentMessage.body_hash)) {
      const threadRef = await this.db.selectFrom('object_ref').select('id')
        .where('tenant_id', '=', input.tenant_id).where('object_type', '=', 'email_thread')
        .where('object_id', '=', currentMessage.thread_id).where('deleted_at', 'is', null)
        .where('no_ai_usage', '=', false).executeTakeFirst()
      if (!threadRef) throw new SemanticSourceDataError('EMAIL_THREAD_REFERENCE_MISSING')
      return {
        expectedIndependenceGroupId: deriveEmailThreadIndependenceGroupId({ tenantId: input.tenant_id, threadObjectRefId: threadRef.id }),
        evidenceBases: [],
        context: { sourceProvider: currentMessage.source_provider, subject: currentMessage.subject,
          participants,
          ...(assessmentInput ? { assessmentInput } : {}),
          metadata: { ...mailContext, owner_language: ownerLanguage, assessment_only: true, bounded_message_count: messages.length,
            knowledge_exclusion: !knowledgePrechecked ? EMAIL_KNOWLEDGE_NOT_PRECHECKED : 'BODY_NOT_PREPARED',
            ...(!knowledgePrechecked ? { knowledge_exclusion_reason: 'nicht vorgeprüft' } : {}) } },
      }
    }
    const cleanBodyMessages = orderedMessages.filter(
      (message) =>
        message.body_clean_text !== null &&
        /^[0-9a-f]{64}$/i.test(message.body_hash ?? '') &&
        sha256(message.body_clean_text) === message.body_hash!.toLowerCase()
    )
    if (cleanBodyMessages.length !== orderedMessages.length) {
      if (metadataDependencyProbe) throw new EmailMetadataPrerequisiteMissingError()
      return null
    }
    const speakerService = new EmailMessageSpeakerViewService({ use: 'processing', db: this.db })
    const speakerSources = new Map<string, ReturnType<typeof mapEmailSpeakerAtomicUnitSource>>()
    let speakerSegmentCount = 0
    // One batched read per mailbox (the batch takes exactly one mailbox scope) instead of one
    // loadOriginals call per message of the thread.
    const originalGroups = new Map<string, typeof orderedMessages>()
    for (const message of orderedMessages) {
      const key = `${message.user_id}:${message.source_account_id}`
      originalGroups.set(key, [...(originalGroups.get(key) ?? []), message])
    }
    const originalsByMessage = new Map<string, Awaited<ReturnType<typeof speakerService.loadOriginalsBatch>>['originalsByTarget'][number]>()
    const addressRolesByGroup = new Map<string, Awaited<ReturnType<typeof speakerService.loadOriginalsBatch>>['addressRoles']>()
    for (const [key, group] of originalGroups) {
      const first = group[0]!
      const batch = await speakerService.loadOriginalsBatch(
        { tenantId: input.tenant_id, userId: first.user_id, sourceAccountId: first.source_account_id },
        group.map(message => ({
          provider: message.source_provider, sourceObjectId: message.source_object_id,
          threadId: message.thread_id, inReplyTo: message.in_reply_to, references: message.references ?? [],
          sentAt: message.sent_at, receivedAt: message.received_at, ingestedAt: message.ingested_at })))
      addressRolesByGroup.set(key, batch.addressRoles)
      group.forEach((message, position) => originalsByMessage.set(message.id, batch.originalsByTarget[position]!))
    }
    for (const message of orderedMessages) {
      const scope = { tenantId: input.tenant_id, userId: message.user_id, sourceAccountId: message.source_account_id }
      let stored = await speakerService.readCurrent({ ...scope, emailId: message.id, segmentsVersion: EMAIL_SEGMENTS_VERSION })
      if (stored && (!validateEmailSpeakerView(stored) || stored.source_hash !== message.speaker_source_hash))
        throw new SemanticSourceDataError('EMAIL_MESSAGE_SPEAKER_VIEW_INVALID')
      const addressRoles = addressRolesByGroup.get(`${message.user_id}:${message.source_account_id}`)!
      const originals = originalsByMessage.get(message.id)!
      const projected = await speakerService.project(input.tenant_id, segmentEmail({
        bodyHtml: message.body_html, bodyText: message.body_text,
        from: { email: message.from_email_norm, name: message.from_name },
        sentAt: (message.sent_at ?? message.received_at)?.toISOString() ?? null, originals,
      }), addressRoles)
      if (!validateEmailSpeakerView(projected)) throw new SemanticSourceDataError('EMAIL_MESSAGE_SPEAKER_VIEW_INVALID')
      if (!stored || stored.segments_hash !== projected.segments_hash) {
        if (metadataDependencyProbe) throw new SemanticSourceDataError('EMAIL_MESSAGE_SPEAKER_VIEW_NOT_PREPARED')
        const saved = await speakerService.persistCurrentSource({ ...scope, emailId: message.id,
          sourceHash: message.speaker_source_hash, view: projected })
        if (!saved) throw new EmailPreparedSourceGenerationDriftError()
        stored = await speakerService.readCurrent({ ...scope, emailId: message.id, segmentsVersion: EMAIL_SEGMENTS_VERSION })
      }
      if (!stored || !validateEmailSpeakerView(stored) || stored.source_hash !== message.speaker_source_hash ||
          stored.segments_hash !== projected.segments_hash) throw new EmailPreparedSourceGenerationDriftError()
      speakerSegmentCount += stored.segments.length
      speakerSources.set(message.id, mapEmailSpeakerAtomicUnitSource({ tenantId: input.tenant_id,
        messageId: message.id, sourceProvider: message.source_provider, sourceHash: message.source_hash.toLowerCase(),
        sourceVersion: String(message.source_version), sourceObservedAt: message.source_observed_at.toISOString(),
        fromEmail: message.from_email_norm, view: stored }))
    }
    const threadId = orderedMessages[0]!.thread_id
    const threadRef = await this.db
      .selectFrom('object_ref')
      .select('id')
      .where('tenant_id', '=', input.tenant_id)
      .where('object_type', '=', 'email_thread')
      .where('object_id', '=', threadId)
      .where('deleted_at', 'is', null)
      .where('no_ai_usage', '=', false)
      .executeTakeFirst()
    if (!threadRef) throw new SemanticSourceDataError('EMAIL_THREAD_REFERENCE_MISSING')
    const activation = contactMailEnrichmentActivation()
    const contactGate = input.object_type === 'email_message' && activation
      ? await new KyselyEmailInboundGateVerdictReader(this.db).read({tenantId: input.tenant_id, messageId: input.object_id})
      : null
    const contactEnrichmentSources = orderedMessages.flatMap(message => {
      const arrivedAt = message.received_at ?? message.sent_at
      if (input.object_type !== 'email_message' || (contactGate !== 'keep' && contactGate !== 'not_applicable') || !activation || !arrivedAt || arrivedAt <= activation ||
          !message.from_email_norm || !message.direction) return []
      const nativeText = speakerSources.get(message.id)?.nativeContactText
      if (!nativeText?.trim() || redactSensitiveText(nativeText) !== nativeText) return []
      return [{
        mailId: message.id, mailDate: message.source_observed_at.toISOString(),
        objectRefId: message.object_ref_id, sourceHash: message.source_hash.toLowerCase(),
        sourceVersion: String(message.source_version), direction: message.direction,
        senderAddress: message.from_email_norm,
        recipientAddresses: Array.isArray(message.to_emails_norm) ? message.to_emails_norm : [],
        untrustedText: nativeText,
      }]
    })
    const threadContext = includeOptionalContext && !metadataDependencyProbe && input.object_type === 'email_message'
      ? await this.loadOptionalThreadContext(input, orderedMessages[0]!) : undefined
    const evidenceBases = orderedMessages.flatMap((owner) => speakerSources.get(owner.id)!.evidenceBases)
    return {
      expectedIndependenceGroupId: deriveEmailThreadIndependenceGroupId({
        tenantId: input.tenant_id,
        threadObjectRefId: threadRef.id,
      }),
      evidenceBases,
      context: {
        sourceProvider: orderedMessages[0]!.source_provider,
        subject: orderedMessages[0]!.subject,
        participants,
        ...(assessmentInput && evidenceBases.length === 0 ? { assessmentInput } : {}),
        ...(contactEnrichmentSources.length ? {contactEnrichmentSources} : {}),
        referenceOnlySpeakerContext: orderedMessages.flatMap((message) => speakerSources.get(message.id)!.referenceOnlySpeakerContext),
        ...(threadContext ? { threadContext: threadContext.messages } : {}),
        threadContextSnapshot: threadContext?.snapshot ?? {
          schema: 'sara.email-thread-context-snapshot.v1', requested: false,
          references: [], unavailable: 0, limitations: [],
        },
        metadata: {
          ...(input.object_type === 'email_message' ? { ...mailContext, owner_language: ownerLanguage } : {}),
          thread_context_snapshot: threadContext?.snapshot ?? {
            schema: 'sara.email-thread-context-snapshot.v1', requested: false,
            references: [], unavailable: 0, limitations: [],
          },
          ...(threadContext ? {
            thread_context_requested: true,
            thread_context_available_message_count: threadContext.messages.length,
            thread_context_unavailable_message_count: threadContext.unavailable,
            thread_context_complete: threadContext.unavailable === 0,
            thread_context_limitation_codes: threadContext.limitations,
          } : {}),
          bounded_message_count: messages.length,
          bounded_source_text_segment_count: speakerSegmentCount,
          email_speaker_segments_version: EMAIL_SEGMENTS_VERSION,
        },
      },
    }
  }

  /** Reuse the same source/segment verification, but never add sibling evidence to this job. */
  private async loadOptionalThreadContext(
    input: Parameters<PreparedEmailLaneBridgePort['buildForJob']>[0],
    source: {
      id: string; thread_id: string | null; source_account_id: string
      object_workspace_id: string | null; object_owner_user_id: string | null
    }
  ): Promise<{
    messages: NonNullable<PreparedEmailMaterializationSource['context']['threadContext']>
    unavailable: number | null
    limitations: string[]
    snapshot: EmailThreadContextSnapshot
  } | undefined> {
    const pinned = input.sourceContextSnapshot
    if (pinned && !pinned.requested) return undefined
    const references: Array<EmailThreadContextSnapshot['references'][number]> = []
    const result = (messages: NonNullable<PreparedEmailMaterializationSource['context']['threadContext']>,
      unavailable: number | null, limitations: string[]) => ({ messages, unavailable, limitations,
      snapshot: pinned ?? { schema: 'sara.email-thread-context-snapshot.v1' as const,
        requested: true, references, unavailable, limitations } })
    const messages: Array<NonNullable<PreparedEmailMaterializationSource['context']['threadContext']>[number]> = []
    let unavailable = 0
    const limitations = new Set<string>()
    try {
      const resolved = await new EffectiveSettingsService(this.db).resolve({
        tenantId: input.tenant_id, key: SEMANTIC_MEMORY_SOURCES_SETTING_KEY,
      })
      const settings = semanticMemorySourceSettingsSchema.parse(resolved.value)
      if (!settings.enabled || !settings.email.enabled) {
        if (pinned) throw new EmailPreparedSourceGenerationDriftError()
        return undefined
      }
      if (!pinned && !settings.email.includeThreadContext) return undefined
      if (pinned?.references.length === 0) return result(messages, pinned.unavailable, [...pinned.limitations])
      if (!source.thread_id) {
        if (pinned?.references.length) throw new EmailPreparedSourceGenerationDriftError()
        return result(messages, 0, [])
      }
      const siblings = await this.db.selectFrom('email_message as message')
        .leftJoin('object_ref as object', (join) => join
          .onRef('object.tenant_id', '=', 'message.tenant_id')
          .on('object.object_type', '=', 'email_message').onRef('object.object_id', '=', 'message.id'))
        .innerJoin('integration_account as account', (join) => join
          .onRef('account.tenant_id', '=', 'message.tenant_id')
          .onRef('account.id', '=', 'message.source_account_id'))
        .select(['message.id', 'message.from_email_norm', 'object.id as object_ref_id',
          'object.source_hash', 'object.source_version'])
        .where('message.tenant_id', '=', input.tenant_id)
        .where('message.thread_id', '=', source.thread_id)
        .where('message.source_account_id', '=', source.source_account_id)
        .where('message.id', '<>', source.id)
        .$if(Boolean(pinned), query => query.where('message.id', 'in', pinned!.references.map(ref => ref.messageId)))
        .where('message.deleted_at', 'is', null)
        .where('account.status', '=', 'active')
        .where((expression) => expression.or([
          expression('object.id', 'is', null),
          expression.and([
            expression('object.workspace_id', source.object_workspace_id === null ? 'is' : '=', source.object_workspace_id),
            expression('object.owner_user_id', source.object_owner_user_id === null ? 'is' : '=', source.object_owner_user_id),
          ]),
        ]))
        .where(emailMessageCorrespondencePredicate('message'))
        .where(mailKnowledgeSettingsPermit('message'))
        .where((expression) => expression.or([
          expression('object.id', 'is', null),
          preparedMailKnowledgeSource('object'),
        ]))
        .orderBy(sql`COALESCE(message.sent_at, message.received_at, message.ingested_at)`, 'asc')
        .orderBy('message.id', 'asc').execute()
      if (pinned && siblings.length !== pinned.references.length) throw new EmailPreparedSourceGenerationDriftError()
      for (const sibling of siblings) {
        const expected = pinned?.references.find(ref => ref.messageId === sibling.id)
        if (pinned && (!expected || expected.objectRefId !== sibling.object_ref_id ||
            expected.sourceHash !== sibling.source_hash?.toLowerCase() ||
            expected.sourceVersion !== String(sibling.source_version))) throw new EmailPreparedSourceGenerationDriftError()
        // Missing registration/preparation is a visible gap for an otherwise eligible original
        // mail in this exact mailbox. Never call admission or expose its text without a current ref.
        if (!sibling.object_ref_id || !sibling.source_hash ||
            !/^[a-f0-9]{64}$/i.test(sibling.source_hash) ||
            !Number.isSafeInteger(Number(sibling.source_version)) || Number(sibling.source_version) < 1) {
          unavailable += 1
          limitations.add('EMAIL_THREAD_CONTEXT_SOURCE_REGISTRATION_UNAVAILABLE')
          continue
        }
        try {
          const current = await this.admission.read({ tenantId: input.tenant_id, objectRefId: sibling.object_ref_id })
          // A source made invisible since the scoped query stays invisible, including in counts.
          if (current?.object.deleted || current?.object.noAiUsage) {
            if (pinned) throw new EmailPreparedSourceGenerationDriftError()
            continue
          }
          if (!current?.admitted ||
              current.object.sourceHash !== sibling.source_hash.toLowerCase() ||
              current.object.sourceVersion !== String(sibling.source_version)) {
            if (pinned) throw new EmailPreparedSourceGenerationDriftError()
            unavailable += 1
            limitations.add('EMAIL_THREAD_CONTEXT_NOT_CURRENT_OR_ADMITTED')
            continue
          }
          const prepared = await this.loadMessageOrThreadSource({
            ...input, object_type: 'email_message', object_id: sibling.id,
            object_ref_id: sibling.object_ref_id, source_hash: sibling.source_hash,
          }, false, false)
          const selected = prepared && selectEmailAtomicUnitSemanticPromptBases(prepared.evidenceBases, prepared.context.referenceOnlySpeakerContext)
          const referenceOnly = prepared?.context.referenceOnlySpeakerContext ?? []
          const onlyReferenceContext = prepared && prepared.evidenceBases.length === 0 && referenceOnly.length > 0 &&
            selected && !selected.ok && selected.code === 'EMAIL_EXTRACTION_NO_ELIGIBLE_STATEMENT'
          if (!prepared || !selected || (!selected.ok && !onlyReferenceContext)) {
            if (pinned) throw new EmailPreparedSourceGenerationDriftError()
            unavailable += 1
            limitations.add('EMAIL_THREAD_CONTEXT_PREPARED_TEXT_UNAVAILABLE')
            continue
          }
          const final = await this.admission.read({ tenantId: input.tenant_id, objectRefId: sibling.object_ref_id })
          if (final?.object.deleted || final?.object.noAiUsage) {
            if (pinned) throw new EmailPreparedSourceGenerationDriftError()
            continue
          }
          if (!final?.admitted ||
              final.object.sourceHash !== current.object.sourceHash ||
              final.object.sourceVersion !== current.object.sourceVersion) {
            if (pinned) throw new EmailPreparedSourceGenerationDriftError()
            unavailable += 1
            limitations.add('EMAIL_THREAD_CONTEXT_NOT_CURRENT_OR_ADMITTED')
            continue
          }
          // All current original segments, verified by the existing reader. No summaries,
          // extractions, new jobs or arbitrary text bounds stand in for the source text.
          references.push({ messageId: sibling.id, objectRefId: sibling.object_ref_id,
            sourceHash: sibling.source_hash.toLowerCase(), sourceVersion: String(sibling.source_version) })
          messages.push({
            senderAddressNorm: sibling.from_email_norm,
            observedAt: selected.ok ? selected.bases[0]?.observedAt ?? null : null,
            subject: prepared.context.subject ?? null,
            untrustedText: [
              ...(selected.ok ? selected.bases.filter((basis) => basis.evidence.kind === 'text_span')
                .map((basis) => `Author: ${basis.speaker?.authorEmail ?? sibling.from_email_norm ?? 'unknown'}\n${basis.promptText}`) : []),
              ...referenceOnly.map((segment) => `Reference-only ${segment.kind}; author: ${segment.authorEmail ?? 'unknown'}; confidence: ${segment.confidence}\n${segment.text}${segment.links?.length ? `\nSegment-owned links: ${JSON.stringify(segment.links)}` : ''}`),
            ].join('\n'),
          })
        } catch {
          if (pinned) throw new EmailPreparedSourceGenerationDriftError()
          unavailable += 1
          limitations.add('EMAIL_THREAD_CONTEXT_PREPARED_TEXT_UNAVAILABLE')
        }
      }
      return pinned ? result(messages, pinned.unavailable, [...pinned.limitations])
        : result(messages, unavailable, [...limitations])
    } catch {
      if (pinned) throw new EmailPreparedSourceGenerationDriftError()
      // Optional context must not fail the current mail; unknown coverage is explicit, not zero.
      return result(messages, null, ['EMAIL_THREAD_CONTEXT_READ_UNAVAILABLE'])
    }
  }

  private async loadAttachmentSource(
    tenantId: string,
    assetVersionId: string,
    claimedSource?: {
      readonly objectId: string
      readonly objectRefId: string
      readonly sourceHash: string
      readonly sourceVersion: string
    }
  ): Promise<PreparedEmailMaterializationSource | null> {
    const versionRef = await this.db.selectFrom('object_ref').select(['id', 'deleted_at', 'no_ai_usage'])
      .where('tenant_id', '=', tenantId).where('object_type', '=', 'asset_version')
      .where('object_id', '=', assetVersionId).executeTakeFirst()
    if (!versionRef) throw new SemanticSourceDataError('EMAIL_ATTACHMENT_ASSET_VERSION_REF_MISSING')
    if (versionRef.deleted_at || versionRef.no_ai_usage) throw new SemanticSourceDataError('EMAIL_ATTACHMENT_SOURCE_POLICY_BLOCKED')
    const attachment = await this.db
      .selectFrom('email_attachment as attachment')
      .innerJoin('email_message as message', (join) =>
        join
          .onRef('message.tenant_id', '=', 'attachment.tenant_id')
          .onRef('message.id', '=', 'attachment.email_message_id')
      )
      .innerJoin('object_ref as attachment_ref', (join) =>
        join
          .onRef('attachment_ref.tenant_id', '=', 'attachment.tenant_id')
          .on('attachment_ref.object_type', '=', 'email_attachment')
          .onRef('attachment_ref.object_id', '=', 'attachment.id')
      )
      .innerJoin('object_ref as version_ref', (join) =>
        join
          .onRef('version_ref.tenant_id', '=', 'attachment.tenant_id')
          .on('version_ref.object_type', '=', 'asset_version')
          .on('version_ref.object_id', '=', assetVersionId)
      )
      .innerJoin('object_ref as thread_ref', (join) =>
        join
          .onRef('thread_ref.tenant_id', '=', 'message.tenant_id')
          .on('thread_ref.object_type', '=', 'email_thread')
          .onRef('thread_ref.object_id', '=', 'message.thread_id')
      )
      .select([
        'attachment.id',
        'attachment.asset_id',
        'attachment.asset_version_id',
        'attachment.source_provider',
        'message.id as message_id',
        'message.from_email_norm',
        'message.to_emails_norm',
        'message.cc_emails_norm',
        'message.bcc_emails_norm',
        'thread_ref.id as thread_ref_id',
        'attachment_ref.id as attachment_ref_id',
        'attachment_ref.source_hash as attachment_source_hash',
        'attachment_ref.source_version as attachment_source_version',
        'version_ref.source_version as version_source_version',
      ])
      .where('attachment.tenant_id', '=', tenantId)
      .where('attachment.asset_version_id', '=', assetVersionId)
      .$if(Boolean(claimedSource), (query) =>
        query
          .where('attachment.id', '=', claimedSource!.objectId)
          .where('attachment_ref.id', '=', claimedSource!.objectRefId)
          .where('attachment_ref.source_hash', '=', claimedSource!.sourceHash)
          .where('attachment_ref.source_version', '=', Number(claimedSource!.sourceVersion))
      )
      .where('attachment.deleted_at', 'is', null)
      .where('attachment_ref.deleted_at', 'is', null)
      .where('attachment_ref.no_ai_usage', '=', false)
      .where('version_ref.deleted_at', 'is', null)
      .where('version_ref.no_ai_usage', '=', false)
      .executeTakeFirst()
    if (!attachment?.asset_id || attachment.asset_version_id !== assetVersionId) return null
    const pages = await this.db
      .selectFrom('prepared_visual_evidence_page as page')
      .innerJoin('object_ref as version_ref', (join) =>
        join
          .onRef('version_ref.tenant_id', '=', 'page.tenant_id')
          .on('version_ref.object_type', '=', 'asset_version')
          .onRef('version_ref.object_id', '=', 'page.asset_version_id')
      )
      .innerJoin('object_ref as page_ref', (join) =>
        join
          .onRef('page_ref.tenant_id', '=', 'page.tenant_id')
          .on('page_ref.object_type', '=', 'prepared_document_page')
          .onRef('page_ref.object_id', '=', 'page.id')
      )
      .select([
        'page.id',
        'page.page_number',
        'page.source_hash',
        'page.metadata_json',
        'page_ref.source_version',
        'page_ref.updated_at',
      ])
      .where('page.tenant_id', '=', tenantId)
      .where('page.asset_id', '=', attachment.asset_id)
      .where('page.asset_version_id', '=', assetVersionId)
      .where('page.status', '=', 'available')
      .where('page.invalidated_at', 'is', null)
      .whereRef('page.source_hash', '=', 'version_ref.source_hash')
      .where(
        sql<boolean>`page.metadata_json -> 'signature_visual_inspection' ->> 'schema' = ${SIGNATURE_VISUAL_INSPECTION_SCHEMA}`
      )
      .where(
        sql<boolean>`page.metadata_json -> 'signature_visual_inspection' ->> 'performed' = 'true'`
      )
      .where(
        sql<boolean>`page.metadata_json -> 'signature_visual_inspection' ->> 'scope' IN ('page', 'document_version')`
      )
      .where(
        sql<boolean>`page.metadata_json -> 'signature_visual_inspection' ->> 'status' IN ('visibly_signed', 'visibly_stamped')`
      )
      .where('page_ref.deleted_at', 'is', null)
      .where('page_ref.no_ai_usage', '=', false)
      .where('version_ref.deleted_at', 'is', null)
      .where('version_ref.no_ai_usage', '=', false)
      .orderBy('page.page_number', 'asc')
      .limit(MAX_EVIDENCE_BASES + 1)
      .execute()
    if (pages.length === 0) throw new SemanticSourceDataError('EMAIL_ATTACHMENT_NO_SIGNED_OR_STAMPED_PAGE')
    if (pages.length > MAX_EVIDENCE_BASES)
      throw new Error('EMAIL_PREPARED_SOURCE_EVIDENCE_OVERFLOW')
    const inspectedPages = pages.map((page) => {
      const inspection = readSignatureVisualInspection(page.metadata_json)
      if (
        !inspection ||
        (inspection.status !== 'visibly_signed' && inspection.status !== 'visibly_stamped')
      ) {
        throw new Error('EMAIL_ATTACHMENT_VISUAL_INSPECTION_INVALID')
      }
      return { ...page, inspection }
    })
    const authorship = mapEmailAuthorship(
      { source_provider: attachment.source_provider, from_email_norm: attachment.from_email_norm },
      tenantId
    )
    const participants = await this.participants.load(tenantId, [attachment])
    return {
      expectedIndependenceGroupId: deriveEmailThreadIndependenceGroupId({
        tenantId,
        threadObjectRefId: attachment.thread_ref_id,
      }),
      evidenceBases: inspectedPages.map((page) => ({
        evidence: {
          kind: 'page' as const,
          attachmentRef: {
            tenant_id: tenantId,
            object_type: 'email_attachment' as const,
            object_id: attachment.id,
          },
          assetVersionRef: {
            tenant_id: tenantId,
            object_type: 'asset_version' as const,
            object_id: assetVersionId,
          },
          pageRef: {
            tenant_id: tenantId,
            object_type: 'prepared_document_page' as const,
            object_id: page.id,
          },
          pageNumber: page.page_number,
          textHash: page.source_hash.toLowerCase(),
        },
        authorship,
        sourceVersions: [
          {
            object: {
              tenant_id: tenantId,
              object_type: 'email_attachment' as const,
              object_id: attachment.id,
            },
            sourceVersion: String(attachment.attachment_source_version),
          },
          {
            object: {
              tenant_id: tenantId,
              object_type: 'asset_version' as const,
              object_id: assetVersionId,
            },
            sourceVersion: String(attachment.version_source_version),
          },
          {
            object: {
              tenant_id: tenantId,
              object_type: 'prepared_document_page' as const,
              object_id: page.id,
            },
            sourceVersion: String(page.source_version),
          },
        ],
        sensitivity: 'normal' as const,
        observedAt: page.updated_at.toISOString(),
      })),
      context: {
        sourceProvider: attachment.source_provider,
        participants,
        metadata: {
          asset_version_id: assetVersionId,
          current_visual_pages: inspectedPages.map((page) => ({
            page_id: page.id,
            status: page.inspection.status,
            scope: page.inspection.scope,
            source_hash: page.source_hash.toLowerCase(),
          })),
        },
      },
    }
  }
}

class EmailPreparedSourceGenerationDriftError extends Error {}

function isEmailSourceFamily(value: string): value is EmailSemanticSourceFamily {
  return value === 'email_message' || value === 'email_thread' || value === 'email_attachment'
}

function readClaimContinuation(
  metrics: unknown,
  generation: EmailSemanticSourceGeneration
): EmailSourceContinuation | null | undefined {
  if (!metrics || typeof metrics !== 'object' || Array.isArray(metrics)) return null
  const raw = (metrics as Record<string, unknown>).continuation
  if (raw === undefined || raw === null) return null
  const parsed = EmailSourceContinuationSchema.safeParse(raw)
  if (!parsed.success) return undefined
  const continuation = parsed.data
  return continuation.tenantId === generation.tenantId &&
    continuation.sourceFamily === generation.sourceFamily &&
    continuation.admissionPolicyRevision === generation.admissionPolicyRevision &&
    continuation.admissionPolicyHash === generation.admissionPolicyHash &&
    continuation.processingRevision === generation.processingRevision
    ? continuation
    : undefined
}

/** Internal readiness outcome; callers retain the existing null/wait behavior. */
class EmailMetadataPrerequisiteMissingError extends Error {}

/** Old continuations without a manifest keep their existing exact input-hash fence. */
function readThreadContextSnapshot(metrics: unknown): EmailThreadContextSnapshot | undefined | null {
  if (!metrics || typeof metrics !== 'object' || Array.isArray(metrics)) return undefined
  const context = (metrics as Record<string, unknown>).source_context
  if (!context || typeof context !== 'object' || Array.isArray(context)) return undefined
  const value = (context as Record<string, unknown>).thread_context_snapshot
  if (value === undefined) return undefined
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const pin = value as Record<string, unknown>
  if (pin.schema !== 'sara.email-thread-context-snapshot.v1' || typeof pin.requested !== 'boolean' ||
      !Array.isArray(pin.references) || !Array.isArray(pin.limitations) ||
      !pin.limitations.every(code => typeof code === 'string') ||
      !(pin.unavailable === null || (Number.isSafeInteger(pin.unavailable) && Number(pin.unavailable) >= 0))) return null
  const refs = pin.references
  const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i
  for (const item of refs) {
    if (!item || typeof item !== 'object' || Array.isArray(item) ||
        typeof item.messageId !== 'string' || !uuid.test(item.messageId) ||
        typeof item.objectRefId !== 'string' || !uuid.test(item.objectRefId) ||
        typeof item.sourceHash !== 'string' || !/^[a-f0-9]{64}$/.test(item.sourceHash) ||
        typeof item.sourceVersion !== 'string' || !/^[1-9][0-9]*$/.test(item.sourceVersion)) return null
  }
  if ((!pin.requested && refs.length !== 0) || new Set(refs.map(ref => ref.messageId)).size !== refs.length) return null
  return value as EmailThreadContextSnapshot
}
