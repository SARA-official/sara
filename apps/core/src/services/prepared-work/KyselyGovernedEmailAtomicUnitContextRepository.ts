import { emailAtomicUnitPolicyCompatible } from './EmailAtomicUnitSettingsPolicyCompatibility'
import { createHash } from 'node:crypto'

import { sql, type Kysely, type Transaction } from 'kysely'

import type { Database } from '../../config/database'
import { readSignatureVisualInspection } from '../evidence/SignatureStatusVerificationService'
import type { ResolvedAtomicUnitSourceContext } from '../atomic-units/AtomicUnitCandidateRecordFactory'
import type {
  AtomicObjectRef,
  AtomicUnitCandidateRecord,
  AtomicUnitOriginFence,
  AtomicUnitSourceAddress,
  SourcePolicySnapshot,
} from '../atomic-units/AtomicUnitStore'
import type {
  AtomicEvidenceRefV1,
  AtomicUnitCandidateV1,
  ObjectRef,
} from '../atomic-units/AtomicUnitTypes'
import { createSemanticSourceAdmissionService } from '../semantic-memory/admission/SemanticSourceAdmissionService'
import type { EmailSemanticSourceGeneration } from '../semantic-memory/sources/EmailSemanticSourceContracts'
import { KyselyEmailMessageSemanticSourceRepository } from '../semantic-memory/sources/KyselyEmailMessageSemanticSourceRepository'
import { KyselyEmailThreadSemanticSourceRepository } from '../semantic-memory/sources/KyselyEmailThreadSemanticSourceRepository'
import {
  admittedSpeakerSource,
  EmailMessageSpeakerViewService,
  emailSpeakerSourceHashSql,
  type EmailSpeakerOriginalLookup,
} from '../EmailMessageSpeakerViewService'
import { validateEmailSpeakerView, type EmailMessageSpeakerView } from '../EmailMessageSpeakerView'
import { segmentEmail, type EmailThreadSegment } from '../EmailThreadSegmenter'

type RuntimeDatabase = Kysely<Database> | Transaction<Database>

interface TerminalProvenanceAddress {
  readonly tenantId: string
  readonly runId: string
  readonly attemptId: string
  readonly terminalObjectRefId?: string
}

interface TerminalProvenanceRow {
  readonly tenant_id: string
  readonly attempt_id: string
  readonly job_id: string | null
  readonly terminal_status: string
  readonly ended_at: Date
  readonly run_ref_tenant_id: string
  readonly run_object_type: string
  readonly run_object_id: string
  readonly run_deleted_at: Date | null
  readonly run_no_ai_usage: boolean
  readonly terminal_ref_tenant_id: string
  readonly terminal_object_ref_id: string
  readonly terminal_object_type: string
  readonly terminal_object_id: string
  readonly terminal_deleted_at: Date | null
  readonly terminal_no_ai_usage: boolean
}

const UUID_PATTERN = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i

interface EmailAtomicUnitPolicySnapshot extends Readonly<Record<string, unknown>> {
  readonly schema: 'sara.email-atomic-unit-source-policy.v1'
  readonly kind:
    | 'email_source'
    | 'current_email_message'
    | 'current_clean_text_span'
    | 'current_speaker_view_span'
    | 'current_message_field'
    | 'current_visual_page'
  readonly email_source_object_ref_id: string
  readonly email_source_object_type: string
  readonly email_source_object_id: string
  readonly email_source_version: string
  readonly email_source_hash: string
  readonly admission_policy_revision: string
  readonly admission_policy_hash: string
  readonly object_ref_id: string
  readonly page_object_ref_id?: string
  readonly page_object_id?: string
  readonly asset_version_id?: string
  readonly visual_status?: 'visibly_signed' | 'visibly_stamped'
  readonly message_object_ref_id?: string
  readonly message_object_id?: string
  readonly message_source_version?: string
  readonly message_source_hash?: string
  readonly thread_object_id?: string
  readonly segment_id?: string
  readonly segment_text_hash?: string
  readonly segment_start_char?: number
  readonly segment_end_char?: number
  readonly locator_start_offset?: number
  readonly locator_end_offset?: number
  readonly field_name?: 'subject'
  readonly field_hash?: string
  readonly body_hash?: string
  readonly speaker_view_id?: string
  readonly speaker_view_hash?: string
  readonly speaker_view_source_hash?: string
  readonly speaker_segments_version?: number
  readonly speaker_segments_hash?: string
  readonly speaker_attribution_hash?: string
}

/** Current canonical object, admission, and prepared-page context for governed email candidates. */
export class KyselyGovernedEmailAtomicUnitContextRepository {
  constructor(private readonly db: Kysely<Database>) {}

  async resolveObjectRef(ref: ObjectRef): Promise<AtomicObjectRef | undefined> {
    if (ref.object_type === 'email_message_segment') {
      const current = await readSpeakerSegment(this.db, ref.tenant_id, ref.object_id)
      return current
        ? {
            objectRefId: current.segment.id,
            objectType: 'email_message_segment',
            objectId: current.segment.id,
          }
        : undefined
    }
    if (ref.object_type === 'source_text_segment') {
      const segment = await this.db
        .selectFrom('source_text_segment as segment')
        .innerJoin('object_ref as owner', (join) =>
          join
            .onRef('owner.tenant_id', '=', 'segment.tenant_id')
            .onRef('owner.id', '=', 'segment.object_ref_id')
        )
        .select('segment.id')
        .where('segment.tenant_id', '=', ref.tenant_id)
        .where('segment.id', '=', ref.object_id)
        .where('owner.deleted_at', 'is', null)
        .where('owner.no_ai_usage', '=', false)
        .executeTakeFirst()
      return segment
        ? { objectRefId: segment.id, objectType: 'source_text_segment', objectId: segment.id }
        : undefined
    }
    const row = await this.db
      .selectFrom('object_ref')
      .select(['id', 'object_type', 'object_id'])
      .where('tenant_id', '=', ref.tenant_id)
      .where('object_type', '=', ref.object_type)
      .where('object_id', '=', ref.object_id)
      .where('deleted_at', 'is', null)
      .where('no_ai_usage', '=', false)
      .executeTakeFirst()
    return row && row.object_type === ref.object_type && row.object_id === ref.object_id
      ? { objectRefId: row.id, objectType: ref.object_type, objectId: ref.object_id }
      : undefined
  }

  async resolveSourceContext(
    ref: AtomicEvidenceRefV1,
    kind: 'source' | 'evidence',
    generation: EmailSemanticSourceGeneration
  ): Promise<ResolvedAtomicUnitSourceContext | undefined> {
    if (!(await this.admissionMatches(this.db, generation))) return undefined
    if (kind === 'evidence' && ref.locator.type === 'document_page') {
      return this.resolveCurrentVisualPage(ref, generation)
    }
    if (
      (generation.sourceFamily === 'email_message' || generation.sourceFamily === 'email_thread') &&
      ref.object.object_type === 'email_message'
    ) {
      if (ref.object.tenant_id !== generation.tenantId) return undefined
      if (kind === 'evidence' && ref.locator.type === 'text_span') {
        if (ref.locator.segment_ref.tenant_id !== generation.tenantId) return undefined
        if (ref.locator.segment_ref.object_type === 'email_message_segment')
          return this.resolveCurrentSpeakerViewSpan(ref, generation)
        if (ref.locator.segment_ref.object_type !== 'source_text_segment') return undefined
        return this.resolveCurrentCleanTextSpan(ref, generation)
      }
      if (kind === 'evidence' && ref.locator.type === 'structured_field') {
        return this.resolveCurrentSubjectField(ref, generation)
      }
      if (kind === 'source' && ref.locator.type === 'whole_object') {
        return this.resolveCurrentSemanticMessage(ref, generation)
      }
      return undefined
    }
    const row = await this.db
      .selectFrom('object_ref')
      .selectAll()
      .where('tenant_id', '=', ref.object.tenant_id)
      .where('object_type', '=', ref.object.object_type)
      .where('object_id', '=', ref.object.object_id)
      .executeTakeFirst()
    if (!row) return undefined
    const sourceIsClaim =
      ref.object.object_type === generation.sourceObjectType &&
      ref.object.object_id === generation.sourceObjectId &&
      row.id === generation.objectRefId
    if (!sourceIsClaim) return undefined
    return {
      sourceVersion: String(row.source_version),
      sourceHash: row.source_hash.toLowerCase(),
      observedAt: row.updated_at,
      sourceRole: kind === 'source' ? 'derivation' : 'prepared_observation',
      policyVersion: 1,
      policySnapshot: policySnapshot(generation, {
        kind: 'email_source',
        objectRefId: row.id,
      }),
      exists: true,
      visible: row.deleted_at === null && !row.no_ai_usage,
      deleted: row.deleted_at !== null,
      noAiUsage: row.no_ai_usage,
      sensitivity: 'internal',
      trustTier: 'connected_provider',
      visibilityScope: visibilityScope(row.visibility_scope),
      allowedUse: ['candidate_generation', 'audit'],
    }
  }

  async readSourcePolicy(input: {
    readonly db: unknown
    readonly tenantId: string
    readonly source: AtomicUnitSourceAddress
  }): Promise<SourcePolicySnapshot | undefined> {
    const snapshot = parsePolicySnapshot(input.source.policySnapshot)
    if (!snapshot || input.source.object.objectRefId !== snapshot.object_ref_id) return undefined
    const db = input.db as RuntimeDatabase
    const admission = await createSemanticSourceAdmissionService(db as Kysely<Database>).read({
      tenantId: input.tenantId,
      objectRefId: snapshot.email_source_object_ref_id,
    })
    const admissionCurrent = Boolean(
      admission?.admitted &&
      admission.applicable &&
      admission.object.objectRefId === snapshot.email_source_object_ref_id &&
      admission.object.objectType === snapshot.email_source_object_type &&
      admission.object.objectId === snapshot.email_source_object_id &&
      admission.object.sourceVersion === snapshot.email_source_version &&
      admission.object.sourceHash === snapshot.email_source_hash &&
      (await emailAtomicUnitPolicyCompatible(db as Kysely<Database>, {
        tenantId: input.tenantId,
        sourceFamily: snapshot.email_source_object_type,
        policyRevision: snapshot.admission_policy_revision,
        policyHash: snapshot.admission_policy_hash,
        current: admission,
      }))
    )
    if (snapshot.kind === 'current_visual_page') {
      const row = await db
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
          'page.source_hash',
          'page.status',
          'page.invalidated_at',
          'page.metadata_json',
          'version_ref.source_version',
          'version_ref.source_hash as version_source_hash',
          'version_ref.deleted_at as version_deleted_at',
          'version_ref.no_ai_usage as version_no_ai_usage',
          'page_ref.id as page_object_ref_id',
          'page_ref.deleted_at as page_deleted_at',
          'page_ref.no_ai_usage as page_no_ai_usage',
        ])
        .where('page.tenant_id', '=', input.tenantId)
        .where('page.id', '=', snapshot.page_object_id!)
        .where('page.asset_version_id', '=', snapshot.asset_version_id!)
        .where('version_ref.id', '=', snapshot.object_ref_id)
        .where('page_ref.id', '=', snapshot.page_object_ref_id!)
        .executeTakeFirst()
      if (!row) return undefined
      const inspection = readSignatureVisualInspection(row.metadata_json)
      const deleted = row.version_deleted_at !== null || row.page_deleted_at !== null
      const noAiUsage = row.version_no_ai_usage || row.page_no_ai_usage
      const visible =
        admissionCurrent &&
        !deleted &&
        !noAiUsage &&
        row.status === 'available' &&
        row.invalidated_at === null &&
        row.source_hash === row.version_source_hash &&
        inspection?.status === snapshot.visual_status
      return {
        exists: true,
        visible,
        deleted,
        noAiUsage,
        sourceVersion: String(row.source_version),
        sourceHash: row.source_hash.toLowerCase(),
        policyVersion: 1,
      }
    }
    if (
      snapshot.kind === 'current_email_message' ||
      snapshot.kind === 'current_clean_text_span' ||
      snapshot.kind === 'current_speaker_view_span' ||
      snapshot.kind === 'current_message_field'
    ) {
      const current = await readCurrentSemanticMessage(db, input.tenantId, snapshot)
      if (!current) return undefined
      const visible =
        admissionCurrent &&
        current.visible &&
        (snapshot.kind === 'current_email_message' ||
          (snapshot.kind === 'current_speaker_view_span'
            ? await speakerSpanSnapshotMatches(db, input.tenantId, snapshot)
            : snapshot.kind === 'current_message_field'
              ? typeof current.subject === 'string' &&
                sha256(current.subject) === snapshot.field_hash
              : await cleanSpanSnapshotMatches(
                  db,
                  input.tenantId,
                  snapshot,
                  current.bodyCleanText
                )))
      return {
        exists: true,
        visible,
        deleted: current.deleted,
        noAiUsage: current.noAiUsage,
        sourceVersion: current.sourceVersion,
        sourceHash: current.sourceHash,
        policyVersion: 1,
      }
    }
    const row = await db
      .selectFrom('object_ref')
      .select(['source_version', 'source_hash', 'deleted_at', 'no_ai_usage'])
      .where('tenant_id', '=', input.tenantId)
      .where('id', '=', snapshot.object_ref_id)
      .executeTakeFirst()
    if (!row) return undefined
    return {
      exists: true,
      visible: admissionCurrent && row.deleted_at === null && !row.no_ai_usage,
      deleted: row.deleted_at !== null,
      noAiUsage: row.no_ai_usage,
      sourceVersion: String(row.source_version),
      sourceHash: row.source_hash.toLowerCase(),
      policyVersion: 1,
    }
  }

  async resolveTerminalProvenance(
    candidate: AtomicUnitCandidateV1
  ): Promise<AtomicUnitOriginFence | undefined> {
    if (candidate.origin.kind !== 'model') return undefined
    const run = candidate.origin_run
    const turn = candidate.origin_turn
    const terminal = candidate.terminal_artifact
    if (
      !run ||
      !turn ||
      !terminal ||
      run.tenant_id !== candidate.tenant_id ||
      turn.tenant_id !== candidate.tenant_id ||
      terminal.tenant_id !== candidate.tenant_id ||
      run.object_type !== 'tool_artifact' ||
      turn.object_type !== 'tool_artifact' ||
      terminal.object_type !== 'tool_artifact' ||
      turn.object_id !== terminal.object_id
    ) {
      return undefined
    }
    return this.readTerminalProvenance({
      tenantId: candidate.tenant_id,
      runId: run.object_id,
      attemptId: turn.object_id,
    })
  }

  async readOriginFence(
    candidate: AtomicUnitCandidateRecord
  ): Promise<AtomicUnitOriginFence | undefined> {
    if (candidate.extractorKind !== 'model') {
      return Object.keys(candidate.originFence).length === 0 ? undefined : candidate.originFence
    }
    if (
      !candidate.originRunId ||
      !candidate.originTurnId ||
      !candidate.terminalArtifact ||
      candidate.terminalArtifact.objectType !== 'tool_artifact' ||
      candidate.originTurnId !== candidate.terminalArtifact.objectId
    ) {
      return undefined
    }
    return this.readTerminalProvenance({
      tenantId: candidate.tenantId,
      runId: candidate.originRunId,
      attemptId: candidate.originTurnId,
      terminalObjectRefId: candidate.terminalArtifact.objectRefId,
    })
  }

  private async readTerminalProvenance(
    address: TerminalProvenanceAddress
  ): Promise<AtomicUnitOriginFence | undefined> {
    if (
      !UUID_PATTERN.test(address.tenantId) ||
      !UUID_PATTERN.test(address.runId) ||
      !UUID_PATTERN.test(address.attemptId) ||
      (address.terminalObjectRefId !== undefined && !UUID_PATTERN.test(address.terminalObjectRefId))
    ) {
      return undefined
    }
    const row = (await this.db
      .selectFrom('ai_provider_attempt as attempt')
      .innerJoin('ai_provider_attempt_outcome as outcome', (join) =>
        join
          .onRef('outcome.tenant_id', '=', 'attempt.tenant_id')
          .onRef('outcome.attempt_id', '=', 'attempt.id')
      )
      .innerJoin('object_ref as run_ref', (join) =>
        join
          .onRef('run_ref.tenant_id', '=', 'attempt.tenant_id')
          .on('run_ref.object_type', '=', 'tool_artifact')
          // `object_ref.object_id` is uuid; `ai_provider_attempt.job_id` is text (job ids from
          // other lanes are not all uuids). A bare column comparison is `uuid = text`, which
          // PostgreSQL has no operator for -- this join had never executed until the email
          // waiver reached the terminal-provenance fence for the first time.
          // Cast the uuid side, matching the `.on(sql<boolean>...)` precedent in TaskService.
          .on(sql<boolean>`run_ref.object_id::text = attempt.job_id`)
      )
      .innerJoin('object_ref as terminal_ref', (join) =>
        join
          .onRef('terminal_ref.tenant_id', '=', 'attempt.tenant_id')
          .on('terminal_ref.object_type', '=', 'tool_artifact')
          .onRef('terminal_ref.object_id', '=', 'attempt.id')
      )
      .select([
        'attempt.tenant_id',
        'attempt.id as attempt_id',
        'attempt.job_id',
        'outcome.terminal_status',
        'outcome.ended_at',
        'run_ref.tenant_id as run_ref_tenant_id',
        'run_ref.object_type as run_object_type',
        'run_ref.object_id as run_object_id',
        'run_ref.deleted_at as run_deleted_at',
        'run_ref.no_ai_usage as run_no_ai_usage',
        'terminal_ref.tenant_id as terminal_ref_tenant_id',
        'terminal_ref.id as terminal_object_ref_id',
        'terminal_ref.object_type as terminal_object_type',
        'terminal_ref.object_id as terminal_object_id',
        'terminal_ref.deleted_at as terminal_deleted_at',
        'terminal_ref.no_ai_usage as terminal_no_ai_usage',
      ])
      .where('attempt.tenant_id', '=', address.tenantId)
      .where('attempt.id', '=', address.attemptId)
      .where('attempt.job_id', '=', address.runId)
      .where('outcome.terminal_status', '=', 'succeeded')
      .where('run_ref.deleted_at', 'is', null)
      .where('run_ref.no_ai_usage', '=', false)
      .where('terminal_ref.deleted_at', 'is', null)
      .where('terminal_ref.no_ai_usage', '=', false)
      .executeTakeFirst()) as TerminalProvenanceRow | undefined
    if (
      !row ||
      row.tenant_id !== address.tenantId ||
      row.attempt_id !== address.attemptId ||
      row.job_id !== address.runId ||
      row.run_ref_tenant_id !== address.tenantId ||
      row.run_object_type !== 'tool_artifact' ||
      row.run_object_id !== address.runId ||
      row.run_deleted_at !== null ||
      row.run_no_ai_usage ||
      row.terminal_ref_tenant_id !== address.tenantId ||
      row.terminal_object_type !== 'tool_artifact' ||
      row.terminal_object_id !== address.attemptId ||
      row.terminal_deleted_at !== null ||
      row.terminal_no_ai_usage ||
      row.terminal_status !== 'succeeded' ||
      (address.terminalObjectRefId !== undefined &&
        row.terminal_object_ref_id !== address.terminalObjectRefId) ||
      !(row.ended_at instanceof Date) ||
      !Number.isFinite(row.ended_at.getTime())
    ) {
      return undefined
    }
    return {
      originRunId: address.runId,
      terminalArtifactId: row.terminal_object_ref_id,
      terminalSequence: 1,
      cancellationVersion: 0,
      ownershipEpoch: row.ended_at.getTime(),
    }
  }

  private async resolveCurrentVisualPage(
    ref: AtomicEvidenceRefV1,
    generation: EmailSemanticSourceGeneration
  ): Promise<ResolvedAtomicUnitSourceContext | undefined> {
    if (
      generation.sourceFamily !== 'email_attachment' ||
      ref.object.object_type !== 'asset_version' ||
      ref.object.object_id !== generation.assetVersionObjectId ||
      ref.locator.type !== 'document_page' ||
      ref.locator.page_ref.object_type !== 'prepared_document_page'
    ) {
      return undefined
    }
    const row = await this.db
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
        'page.source_hash',
        'page.status',
        'page.invalidated_at',
        'page.metadata_json',
        'version_ref.id as version_object_ref_id',
        'version_ref.source_version',
        'version_ref.source_hash as version_source_hash',
        'version_ref.deleted_at as version_deleted_at',
        'version_ref.no_ai_usage as version_no_ai_usage',
        'page_ref.id as page_object_ref_id',
        'page_ref.updated_at',
        'page_ref.deleted_at as page_deleted_at',
        'page_ref.no_ai_usage as page_no_ai_usage',
        'page_ref.visibility_scope',
      ])
      .where('page.tenant_id', '=', generation.tenantId)
      .where('page.id', '=', ref.locator.page_ref.object_id)
      .where('page.asset_version_id', '=', generation.assetVersionObjectId)
      .executeTakeFirst()
    if (!row) return undefined
    const inspection = readSignatureVisualInspection(row.metadata_json)
    if (
      !inspection ||
      (inspection.status !== 'visibly_signed' && inspection.status !== 'visibly_stamped') ||
      row.source_hash !== row.version_source_hash
    ) {
      return undefined
    }
    const deleted = row.version_deleted_at !== null || row.page_deleted_at !== null
    const noAiUsage = row.version_no_ai_usage || row.page_no_ai_usage
    return {
      sourceVersion: String(row.source_version),
      sourceHash: row.source_hash.toLowerCase(),
      observedAt: row.updated_at,
      sourceRole: 'prepared_observation',
      policyVersion: 1,
      policySnapshot: policySnapshot(generation, {
        kind: 'current_visual_page',
        objectRefId: row.version_object_ref_id,
        pageObjectRefId: row.page_object_ref_id,
        pageObjectId: row.id,
        assetVersionId: generation.assetVersionObjectId,
        visualStatus: inspection.status,
      }),
      exists: true,
      visible: !deleted && !noAiUsage && row.status === 'available' && row.invalidated_at === null,
      deleted,
      noAiUsage,
      sensitivity: 'internal',
      trustTier: 'connected_provider',
      visibilityScope: visibilityScope(row.visibility_scope),
      allowedUse: ['candidate_generation', 'audit'],
    }
  }

  private async resolveCurrentSubjectField(
    ref: AtomicEvidenceRefV1,
    generation: Extract<
      EmailSemanticSourceGeneration,
      { sourceFamily: 'email_message' | 'email_thread' }
    >
  ): Promise<ResolvedAtomicUnitSourceContext | undefined> {
    if (
      ref.locator.type !== 'structured_field' ||
      ref.locator.field_path.length !== 1 ||
      ref.locator.field_path[0] !== 'subject'
    )
      return undefined
    const current = await readSemanticMessage(this.db, generation.tenantId, ref.object.object_id)
    if (
      !current ||
      typeof current.subject !== 'string' ||
      !(await messageBelongsToGeneration(this.db, current, generation))
    )
      return undefined
    return semanticMessageContext(
      current,
      policySnapshot(generation, {
        kind: 'current_message_field',
        objectRefId: current.objectRefId,
        message: current,
        fieldHash: sha256(current.subject),
      }),
      'prepared_observation'
    )
  }

  private async resolveCurrentSemanticMessage(
    ref: AtomicEvidenceRefV1,
    generation: Extract<
      EmailSemanticSourceGeneration,
      { sourceFamily: 'email_message' | 'email_thread' }
    >
  ): Promise<ResolvedAtomicUnitSourceContext | undefined> {
    const current = await readSemanticMessage(this.db, generation.tenantId, ref.object.object_id)
    if (!current || !(await messageBelongsToGeneration(this.db, current, generation)))
      return undefined
    return semanticMessageContext(
      current,
      policySnapshot(generation, {
        kind: 'current_email_message',
        objectRefId: current.objectRefId,
        message: current,
      }),
      'derivation'
    )
  }

  private async resolveCurrentSpeakerViewSpan(
    ref: AtomicEvidenceRefV1,
    generation: Extract<
      EmailSemanticSourceGeneration,
      { sourceFamily: 'email_message' | 'email_thread' }
    >
  ): Promise<ResolvedAtomicUnitSourceContext | undefined> {
    if (
      ref.locator.type !== 'text_span' ||
      ref.locator.segment_ref.object_type !== 'email_message_segment'
    )
      return undefined
    const current = await readSemanticMessage(this.db, generation.tenantId, ref.object.object_id)
    if (!current || !(await messageBelongsToGeneration(this.db, current, generation)))
      return undefined
    const speaker = await readSpeakerSegment(
      this.db,
      generation.tenantId,
      ref.locator.segment_ref.object_id
    )
    if (
      !speaker ||
      speaker.messageId !== current.messageId ||
      !speakerSpanIsCurrent(speaker, ref.locator)
    )
      return undefined
    return semanticMessageContext(
      current,
      {
        ...policySnapshot(generation, {
          kind: 'current_speaker_view_span',
          objectRefId: current.objectRefId,
          message: current,
          segment: {
            id: speaker.segment.id,
            textHash: speaker.segment.text_hash,
            startChar: speaker.segment.start_char,
            endChar: speaker.segment.end_char,
            locatorStartOffset: ref.locator.start_offset,
            locatorEndOffset: ref.locator.end_offset,
          },
        }),
        speaker_view_id: speaker.view.id,
        speaker_view_hash: speaker.view.view_hash,
        speaker_view_source_hash: speaker.view.source_hash,
        speaker_segments_version: speaker.view.segments_version,
        speaker_segments_hash: speaker.view.segments_hash,
        speaker_attribution_hash: speakerAttributionHash(speaker.segment),
      },
      'prepared_observation'
    )
  }

  private async resolveCurrentCleanTextSpan(
    ref: AtomicEvidenceRefV1,
    generation: Extract<
      EmailSemanticSourceGeneration,
      { sourceFamily: 'email_message' | 'email_thread' }
    >
  ): Promise<ResolvedAtomicUnitSourceContext | undefined> {
    if (ref.locator.type !== 'text_span') return undefined
    const current = await readSemanticMessage(this.db, generation.tenantId, ref.object.object_id)
    if (!current || !(await messageBelongsToGeneration(this.db, current, generation)))
      return undefined
    const segment = await this.db
      .selectFrom('source_text_segment')
      .select([
        'id',
        'object_ref_id',
        'source_text_id',
        'text',
        'text_hash',
        'start_char',
        'end_char',
      ])
      .where('tenant_id', '=', generation.tenantId)
      .where('id', '=', ref.locator.segment_ref.object_id)
      .where('source_text_table', '=', 'email_message_clean_body')
      .where('extraction_method', '=', 'email_message_clean_body')
      .where('quality_state', 'in', ['usable', 'weak'])
      .executeTakeFirst()
    if (
      !segment ||
      segment.object_ref_id !== current.objectRefId ||
      segment.source_text_id !== current.messageId ||
      !cleanSpanIsCurrent(current.bodyCleanText, current.bodyHash, segment, ref.locator)
    ) {
      return undefined
    }
    return semanticMessageContext(
      current,
      policySnapshot(generation, {
        kind: 'current_clean_text_span',
        objectRefId: current.objectRefId,
        message: current,
        segment: {
          id: segment.id,
          textHash: segment.text_hash.toLowerCase(),
          startChar: segment.start_char!,
          endChar: segment.end_char!,
          locatorStartOffset: ref.locator.start_offset,
          locatorEndOffset: ref.locator.end_offset,
        },
      }),
      'prepared_observation'
    )
  }

  private async admissionMatches(
    db: RuntimeDatabase,
    generation: EmailSemanticSourceGeneration
  ): Promise<boolean> {
    const admission = await createSemanticSourceAdmissionService(db as Kysely<Database>).read({
      tenantId: generation.tenantId,
      objectRefId: generation.objectRefId,
    })
    return Boolean(
      admission?.admitted &&
      admission.applicable &&
      admission.sourceFamily === generation.sourceFamily &&
      admission.object.objectType === generation.sourceObjectType &&
      admission.object.objectId === generation.sourceObjectId &&
      admission.object.sourceVersion === generation.sourceVersion &&
      admission.object.sourceHash === generation.sourceHash &&
      (await emailAtomicUnitPolicyCompatible(db as Kysely<Database>, {
        tenantId: generation.tenantId,
        sourceFamily: generation.sourceFamily,
        policyRevision: generation.admissionPolicyRevision,
        policyHash: generation.admissionPolicyHash,
        current: admission,
      }))
    )
  }
}

function policySnapshot(
  generation: EmailSemanticSourceGeneration,
  input: {
    readonly kind: EmailAtomicUnitPolicySnapshot['kind']
    readonly objectRefId: string
    readonly pageObjectRefId?: string
    readonly pageObjectId?: string
    readonly assetVersionId?: string
    readonly visualStatus?: 'visibly_signed' | 'visibly_stamped'
    readonly fieldHash?: string
    readonly message?: SemanticMessage
    readonly segment?: {
      readonly id: string
      readonly textHash: string
      readonly startChar: number
      readonly endChar: number
      readonly locatorStartOffset: number
      readonly locatorEndOffset: number
    }
  }
): EmailAtomicUnitPolicySnapshot {
  return {
    schema: 'sara.email-atomic-unit-source-policy.v1',
    kind: input.kind,
    email_source_object_ref_id: generation.objectRefId,
    email_source_object_type: generation.sourceObjectType,
    email_source_object_id: generation.sourceObjectId,
    email_source_version: generation.sourceVersion,
    email_source_hash: generation.sourceHash,
    admission_policy_revision: generation.admissionPolicyRevision,
    admission_policy_hash: generation.admissionPolicyHash,
    object_ref_id: input.objectRefId,
    ...(input.pageObjectRefId ? { page_object_ref_id: input.pageObjectRefId } : {}),
    ...(input.pageObjectId ? { page_object_id: input.pageObjectId } : {}),
    ...(input.assetVersionId ? { asset_version_id: input.assetVersionId } : {}),
    ...(input.visualStatus ? { visual_status: input.visualStatus } : {}),
    ...(input.fieldHash ? { field_name: 'subject' as const, field_hash: input.fieldHash } : {}),
    ...(input.message
      ? {
          message_object_ref_id: input.message.objectRefId,
          message_object_id: input.message.messageId,
          message_source_version: input.message.sourceVersion,
          message_source_hash: input.message.sourceHash,
          thread_object_id: input.message.threadId,
          body_hash: input.message.bodyHash,
        }
      : {}),
    ...(input.segment
      ? {
          segment_id: input.segment.id,
          segment_text_hash: input.segment.textHash,
          segment_start_char: input.segment.startChar,
          segment_end_char: input.segment.endChar,
          locator_start_offset: input.segment.locatorStartOffset,
          locator_end_offset: input.segment.locatorEndOffset,
        }
      : {}),
  }
}

function parsePolicySnapshot(
  value: Readonly<Record<string, unknown>>
): EmailAtomicUnitPolicySnapshot | null {
  if (
    value.schema !== 'sara.email-atomic-unit-source-policy.v1' ||
    (value.kind !== 'email_source' &&
      value.kind !== 'current_email_message' &&
      value.kind !== 'current_clean_text_span' &&
      value.kind !== 'current_speaker_view_span' &&
      value.kind !== 'current_message_field' &&
      value.kind !== 'current_visual_page') ||
    typeof value.email_source_object_ref_id !== 'string' ||
    typeof value.email_source_object_type !== 'string' ||
    typeof value.email_source_object_id !== 'string' ||
    typeof value.email_source_version !== 'string' ||
    typeof value.email_source_hash !== 'string' ||
    typeof value.admission_policy_revision !== 'string' ||
    typeof value.admission_policy_hash !== 'string' ||
    typeof value.object_ref_id !== 'string'
  ) {
    return null
  }
  if (
    value.kind === 'current_visual_page' &&
    (typeof value.page_object_ref_id !== 'string' ||
      typeof value.page_object_id !== 'string' ||
      typeof value.asset_version_id !== 'string' ||
      (value.visual_status !== 'visibly_signed' && value.visual_status !== 'visibly_stamped'))
  ) {
    return null
  }
  if (
    (value.kind === 'current_email_message' ||
      value.kind === 'current_clean_text_span' ||
      value.kind === 'current_speaker_view_span' ||
      value.kind === 'current_message_field') &&
    (typeof value.message_object_ref_id !== 'string' ||
      typeof value.message_object_id !== 'string' ||
      typeof value.message_source_version !== 'string' ||
      typeof value.message_source_hash !== 'string' ||
      typeof value.thread_object_id !== 'string' ||
      typeof value.body_hash !== 'string')
  ) {
    return null
  }
  if (
    (value.kind === 'current_clean_text_span' || value.kind === 'current_speaker_view_span') &&
    (typeof value.segment_id !== 'string' ||
      typeof value.segment_text_hash !== 'string' ||
      typeof value.segment_start_char !== 'number' ||
      typeof value.segment_end_char !== 'number' ||
      typeof value.locator_start_offset !== 'number' ||
      typeof value.locator_end_offset !== 'number')
  ) {
    return null
  }
  if (
    value.kind === 'current_speaker_view_span' &&
    (typeof value.speaker_view_id !== 'string' ||
      !UUID_PATTERN.test(value.speaker_view_id) ||
      typeof value.speaker_view_hash !== 'string' ||
      !isHash(value.speaker_view_hash) ||
      typeof value.speaker_view_source_hash !== 'string' ||
      !isHash(value.speaker_view_source_hash) ||
      !Number.isInteger(value.speaker_segments_version) ||
      Number(value.speaker_segments_version) <= 0 ||
      typeof value.speaker_segments_hash !== 'string' ||
      !isHash(value.speaker_segments_hash) ||
      typeof value.speaker_attribution_hash !== 'string' ||
      !isHash(value.speaker_attribution_hash))
  )
    return null
  if (
    value.kind === 'current_message_field' &&
    (value.field_name !== 'subject' ||
      typeof value.field_hash !== 'string' ||
      !isHash(value.field_hash))
  )
    return null
  return value as unknown as EmailAtomicUnitPolicySnapshot
}

interface SemanticMessage {
  readonly messageId: string
  readonly threadId: string
  readonly objectRefId: string
  readonly sourceVersion: string
  readonly sourceHash: string
  readonly updatedAt: Date
  readonly visibilityScope: string
  readonly deleted: boolean
  readonly noAiUsage: boolean
  readonly subject: string | null
  readonly bodyCleanText: string
  readonly bodyHash: string
}

async function readSemanticMessage(
  db: RuntimeDatabase,
  tenantId: string,
  messageId: string,
  historicalBodyEvidence = false
): Promise<SemanticMessage | undefined> {
  const row = await db
    .selectFrom('email_message as message')
    .innerJoin('object_ref as object', (join) =>
      join
        .onRef('object.tenant_id', '=', 'message.tenant_id')
        .on('object.object_type', '=', 'email_message')
        .onRef('object.object_id', '=', 'message.id')
    )
    .select([
      'message.id',
      'message.thread_id',
      'message.subject',
      'message.body_clean_text',
      'message.body_hash',
      'message.deleted_at as message_deleted_at',
      'object.id as object_ref_id',
      'object.source_version',
      'object.source_hash',
      'object.updated_at',
      'object.visibility_scope',
      'object.deleted_at as object_deleted_at',
      'object.no_ai_usage',
    ])
    .where('message.tenant_id', '=', tenantId)
    .where('message.id', '=', messageId)
    .executeTakeFirst()
  if (
    !row?.thread_id ||
    row.body_clean_text === null ||
    !isHash(row.body_hash) ||
    sha256(row.body_clean_text) !== row.body_hash.toLowerCase()
  ) {
    return undefined
  }
  const canonical = await new KyselyEmailMessageSemanticSourceRepository(
    db as Kysely<Database>
  ).readCurrentIdentity({ tenantId, sourceObjectId: messageId })
  if (
    !canonical ||
    canonical.noAiUsage ||
    canonical.deleted ||
    (canonical.sourceHash !== row.source_hash.toLowerCase() &&
      !(historicalBodyEvidence && canonical.legacyBodySourceHash === row.source_hash.toLowerCase()))
  )
    return undefined
  return {
    messageId: row.id,
    threadId: row.thread_id,
    objectRefId: row.object_ref_id,
    sourceVersion: String(row.source_version),
    sourceHash: row.source_hash.toLowerCase(),
    updatedAt: row.updated_at,
    visibilityScope: row.visibility_scope,
    deleted: row.message_deleted_at !== null || row.object_deleted_at !== null,
    noAiUsage: row.no_ai_usage,
    subject: row.subject,
    bodyCleanText: row.body_clean_text,
    bodyHash: row.body_hash.toLowerCase(),
  }
}

async function messageBelongsToGeneration(
  db: RuntimeDatabase,
  message: SemanticMessage,
  generation: Extract<
    EmailSemanticSourceGeneration,
    { sourceFamily: 'email_message' | 'email_thread' }
  >
): Promise<boolean> {
  if (generation.sourceFamily === 'email_message') {
    return messageMatchesClaim(message, {
      sourceObjectId: generation.sourceObjectId,
      objectRefId: generation.objectRefId,
      threadObjectId: generation.threadObjectId,
      sourceVersion: generation.sourceVersion,
      sourceHash: generation.sourceHash,
    })
  }
  if (message.threadId !== generation.sourceObjectId) return false
  const exact = await new KyselyEmailThreadSemanticSourceRepository(
    db as Kysely<Database>
  ).readExactCurrentGeneration({
    tenantId: generation.tenantId,
    threadObjectId: generation.sourceObjectId,
  })
  return Boolean(exact && threadGenerationContainsMessage(exact, generation, message))
}

function semanticMessageContext(
  message: SemanticMessage,
  snapshot: EmailAtomicUnitPolicySnapshot,
  sourceRole: ResolvedAtomicUnitSourceContext['sourceRole']
): ResolvedAtomicUnitSourceContext {
  return {
    sourceVersion: message.sourceVersion,
    sourceHash: message.sourceHash,
    observedAt: message.updatedAt,
    sourceRole,
    policyVersion: 1,
    policySnapshot: snapshot,
    exists: true,
    visible: !message.deleted && !message.noAiUsage,
    deleted: message.deleted,
    noAiUsage: message.noAiUsage,
    sensitivity: 'internal',
    trustTier: 'connected_provider',
    visibilityScope: visibilityScope(message.visibilityScope),
    allowedUse: ['candidate_generation', 'audit'],
  }
}

async function readCurrentSemanticMessage(
  db: RuntimeDatabase,
  tenantId: string,
  snapshot: EmailAtomicUnitPolicySnapshot
): Promise<(SemanticMessage & { readonly visible: boolean }) | undefined> {
  const current = await readSemanticMessage(
    db,
    tenantId,
    snapshot.message_object_id!,
    snapshot.kind !== 'current_message_field' && snapshot.kind !== 'current_speaker_view_span'
  )
  if (!current) return undefined
  const matches =
    current.objectRefId === snapshot.message_object_ref_id &&
    current.objectRefId === snapshot.object_ref_id &&
    current.sourceVersion === snapshot.message_source_version &&
    current.sourceHash === snapshot.message_source_hash &&
    current.threadId === snapshot.thread_object_id &&
    (await snapshotGenerationMatches(db, tenantId, snapshot, current))
  return { ...current, visible: matches && !current.deleted && !current.noAiUsage }
}

async function snapshotGenerationMatches(
  db: RuntimeDatabase,
  tenantId: string,
  snapshot: EmailAtomicUnitPolicySnapshot,
  message: SemanticMessage
): Promise<boolean> {
  if (snapshot.email_source_object_type === 'email_message') {
    return (
      snapshot.email_source_object_id === message.messageId &&
      snapshot.email_source_object_ref_id === message.objectRefId &&
      snapshot.email_source_version === message.sourceVersion &&
      snapshot.email_source_hash === message.sourceHash
    )
  }
  if (snapshot.email_source_object_type !== 'email_thread') return false
  const exact = await new KyselyEmailThreadSemanticSourceRepository(
    db as Kysely<Database>
  ).readExactCurrentGeneration({
    tenantId,
    threadObjectId: snapshot.email_source_object_id,
    historicalBodyEvidence:
      snapshot.kind !== 'current_message_field' && snapshot.kind !== 'current_speaker_view_span',
  })
  return Boolean(
    exact &&
    threadGenerationContainsMessage(
      exact,
      {
        sourceHash: snapshot.email_source_hash,
        sourceVersion: snapshot.email_source_version,
      },
      message
    )
  )
}

type SpeakerView = NonNullable<Awaited<ReturnType<EmailMessageSpeakerViewService['readCurrent']>>>
type SpeakerSegment = SpeakerView['segments'][number]
interface SpeakerSegmentContext {
  readonly messageId: string
  readonly view: SpeakerView
  readonly segment: SpeakerSegment
}

/** Resolve the pinned generation, including older versions, against the current raw source. */
async function readSpeakerSegment(
  db: RuntimeDatabase,
  tenantId: string,
  segmentId: string
): Promise<SpeakerSegmentContext | undefined> {
  const address = await db
    .selectFrom('email_message_segment as segment')
    .innerJoin('email_message_speaker_view as view', (join) =>
      join
        .onRef('view.tenant_id', '=', 'segment.tenant_id')
        .onRef('view.id', '=', 'segment.view_id')
    )
    .select([
      'view.id',
      'view.email_message_id',
      'view.user_id',
      'view.source_account_id',
      'view.segments_version',
    ])
    .where('segment.tenant_id', '=', tenantId)
    .where('segment.id', '=', segmentId)
    .executeTakeFirst()
  if (!address) return undefined
  const service = new EmailMessageSpeakerViewService({ use: 'processing', db })
  const scope = { tenantId, userId: address.user_id, sourceAccountId: address.source_account_id }
  const view = await service.readCurrent({
    ...scope,
    emailId: address.email_message_id,
    segmentsVersion: address.segments_version,
    viewId: address.id,
  })
  if (!view || !validateEmailSpeakerView(view)) return undefined
  const segment = view.segments.find((s) => s.id === segmentId)
  if (!segment) return undefined
  const message = await db
    .selectFrom('email_message as message')
    .select([
      'message.id',
      'message.source_provider',
      'message.source_object_id',
      'message.thread_id',
      'message.in_reply_to',
      'message.references',
      'message.sent_at',
      'message.received_at',
      'message.ingested_at',
      'message.from_email_norm',
      'message.from_name',
      'message.body_html',
      'message.body_text',
    ])
    .where('message.tenant_id', '=', tenantId)
    .where('message.id', '=', address.email_message_id)
    .where('message.user_id', '=', address.user_id)
    .where('message.source_account_id', '=', address.source_account_id)
    .where(admittedSpeakerSource('message', address.user_id, 'processing'))
    .where(emailSpeakerSourceHashSql('message'), '=', view.source_hash)
    .executeTakeFirst()
  if (
    !message ||
    !message.from_email_norm ||
    segment.author.email?.trim().toLowerCase() !== message.from_email_norm.trim().toLowerCase()
  )
    return undefined
  const { originals } = await service.loadOriginals({
    ...scope,
    provider: message.source_provider as EmailSpeakerOriginalLookup['provider'],
    sourceObjectId: message.source_object_id,
    threadId: message.thread_id,
    inReplyTo: message.in_reply_to,
    references: message.references ?? [],
    sentAt: message.sent_at,
    receivedAt: message.received_at,
    ingestedAt: message.ingested_at,
  })
  const fresh = segmentEmail({
    bodyHtml: message.body_html,
    bodyText: message.body_text,
    from: { email: message.from_email_norm, name: message.from_name },
    sentAt: message.sent_at?.toISOString() ?? null,
    originals,
  })
  // A late/revoked original can change attribution without changing this mail's own raw hash.
  // Raw coordinates preserve valid historical locators across display/segment boundary changes.
  if (
    fresh.source_kind !== view.source_kind ||
    !speakerAttributionIsCurrent(segment, fresh.segments)
  )
    return undefined
  return { messageId: message.id, view, segment }
}

function authoredSpeakerSegment(
  segment: Pick<EmailThreadSegment, 'kind' | 'confidence' | 'quoted' | 'author'>
): boolean {
  return (
    (segment.kind === 'own_text' || segment.kind === 'inline_reply') &&
    !segment.quoted &&
    segment.confidence === 'high' &&
    Boolean(segment.author.email?.trim())
  )
}

function speakerAttributionIsCurrent(
  segment: EmailMessageSpeakerView['segments'][number],
  fresh: readonly EmailThreadSegment[]
): boolean {
  if (
    !authoredSpeakerSegment(segment) ||
    !Number.isInteger(segment.source_start) ||
    !Number.isInteger(segment.source_end) ||
    segment.source_start < 0 ||
    segment.source_end <= segment.source_start
  )
    return false
  let covered = segment.source_start
  for (const part of fresh) {
    if (part.source_end <= segment.source_start || part.source_start >= segment.source_end) continue
    if (
      part.source_start > covered ||
      !authoredSpeakerSegment(part) ||
      part.author.email?.trim().toLowerCase() !== segment.author.email?.trim().toLowerCase()
    )
      return false
    covered = Math.max(covered, part.source_end)
  }
  return covered >= segment.source_end
}

function speakerSpanIsCurrent(
  speaker: SpeakerSegmentContext,
  locator: Extract<AtomicEvidenceRefV1['locator'], { type: 'text_span' }>
): boolean {
  const { segment, view } = speaker
  return (
    locator.segment_ref.object_type === 'email_message_segment' &&
    locator.segment_ref.object_id === segment.id &&
    validateEmailSpeakerView(view) &&
    authoredSpeakerSegment(segment) &&
    segment.end_char > segment.start_char &&
    Number.isInteger(locator.start_offset) &&
    Number.isInteger(locator.end_offset) &&
    locator.start_offset >= 0 &&
    locator.end_offset > locator.start_offset &&
    locator.end_offset <= segment.text.length
  )
}

function speakerAttributionHash(segment: SpeakerSegment): string {
  return sha256(
    JSON.stringify([
      segment.kind,
      segment.author,
      segment.sent_at,
      segment.via,
      segment.confidence,
      segment.orig_message_id,
      segment.source_start,
      segment.source_end,
      segment.quoted,
      segment.links,
      segment.reply_to_segment,
      segment.edit,
    ])
  )
}

async function speakerSpanSnapshotMatches(
  db: RuntimeDatabase,
  tenantId: string,
  snapshot: EmailAtomicUnitPolicySnapshot
): Promise<boolean> {
  const speaker = await readSpeakerSegment(db, tenantId, snapshot.segment_id!)
  if (!speaker || speaker.messageId !== snapshot.message_object_id) return false
  const { view, segment } = speaker
  return (
    view.id === snapshot.speaker_view_id &&
    view.view_hash === snapshot.speaker_view_hash &&
    view.source_hash === snapshot.speaker_view_source_hash &&
    view.segments_version === snapshot.speaker_segments_version &&
    view.segments_hash === snapshot.speaker_segments_hash &&
    speakerAttributionHash(segment) === snapshot.speaker_attribution_hash &&
    segment.text_hash === snapshot.segment_text_hash &&
    segment.start_char === snapshot.segment_start_char &&
    segment.end_char === snapshot.segment_end_char &&
    speakerSpanIsCurrent(speaker, {
      type: 'text_span',
      segment_ref: {
        tenant_id: tenantId,
        object_type: 'email_message_segment',
        object_id: segment.id,
      },
      start_offset: snapshot.locator_start_offset!,
      end_offset: snapshot.locator_end_offset!,
    })
  )
}

async function cleanSpanSnapshotMatches(
  db: RuntimeDatabase,
  tenantId: string,
  snapshot: EmailAtomicUnitPolicySnapshot,
  bodyCleanText: string
): Promise<boolean> {
  const segment = await db
    .selectFrom('source_text_segment')
    .select(['object_ref_id', 'source_text_id', 'text', 'text_hash', 'start_char', 'end_char'])
    .where('tenant_id', '=', tenantId)
    .where('id', '=', snapshot.segment_id!)
    .where('source_text_table', '=', 'email_message_clean_body')
    .where('extraction_method', '=', 'email_message_clean_body')
    .where('quality_state', 'in', ['usable', 'weak'])
    .executeTakeFirst()
  return Boolean(
    segment &&
    segment.object_ref_id === snapshot.message_object_ref_id &&
    segment.source_text_id === snapshot.message_object_id &&
    segment.text_hash.toLowerCase() === snapshot.segment_text_hash &&
    segment.start_char === snapshot.segment_start_char &&
    segment.end_char === snapshot.segment_end_char &&
    cleanSpanIsCurrent(bodyCleanText, snapshot.body_hash!, segment, {
      type: 'text_span',
      segment_ref: {
        tenant_id: tenantId,
        object_type: 'source_text_segment',
        object_id: snapshot.segment_id!,
      },
      start_offset: snapshot.locator_start_offset!,
      end_offset: snapshot.locator_end_offset!,
    })
  )
}

function cleanSpanIsCurrent(
  body: string,
  bodyHash: string,
  segment: {
    readonly text: string
    readonly text_hash: string
    readonly start_char: number | null
    readonly end_char: number | null
  },
  locator: Extract<AtomicEvidenceRefV1['locator'], { type: 'text_span' }>
): boolean {
  return Boolean(
    isHash(bodyHash) &&
    sha256(body) === bodyHash.toLowerCase() &&
    segment.start_char !== null &&
    segment.end_char !== null &&
    segment.start_char >= 0 &&
    segment.end_char > segment.start_char &&
    segment.end_char <= body.length &&
    segment.text === body.slice(segment.start_char, segment.end_char) &&
    isHash(segment.text_hash) &&
    sha256(segment.text) === segment.text_hash.toLowerCase() &&
    locator.start_offset >= 0 &&
    locator.end_offset > locator.start_offset &&
    locator.end_offset <= segment.text.length
  )
}

function isHash(value: string | null | undefined): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/i.test(value)
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

function messageMatchesClaim(
  message: SemanticMessage,
  claim: {
    readonly sourceObjectId: string
    readonly objectRefId: string
    readonly threadObjectId: string
    readonly sourceVersion: string
    readonly sourceHash: string
  }
): boolean {
  return (
    message.messageId === claim.sourceObjectId &&
    message.objectRefId === claim.objectRefId &&
    message.threadId === claim.threadObjectId &&
    message.sourceVersion === claim.sourceVersion &&
    message.sourceHash === claim.sourceHash
  )
}

function threadGenerationContainsMessage(
  exact: {
    readonly sourceHash: string
    readonly sourceVersion: string
    readonly generation: {
      readonly orderedMessages: readonly {
        readonly messageObjectId: string
        readonly messageObjectRefId: string
        readonly sourceVersion: string
        readonly sourceHash: string
      }[]
    }
  },
  expected: { readonly sourceHash: string; readonly sourceVersion: string },
  message: SemanticMessage
): boolean {
  return (
    exact.sourceHash === expected.sourceHash &&
    exact.sourceVersion === expected.sourceVersion &&
    exact.generation.orderedMessages.some(
      (member) =>
        member.messageObjectId === message.messageId &&
        member.messageObjectRefId === message.objectRefId &&
        member.sourceVersion === message.sourceVersion &&
        member.sourceHash === message.sourceHash
    )
  )
}

export const governedEmailAtomicUnitContextInternals = {
  readSpeakerSegment,
  speakerAttributionIsCurrent,
  speakerSpanIsCurrent,
  speakerAttributionHash,
  parsePolicySnapshot,
  cleanSpanIsCurrent,
  messageMatchesClaim,
  threadGenerationContainsMessage,
}

function visibilityScope(value: string): ResolvedAtomicUnitSourceContext['visibilityScope'] {
  return value === 'scope' || value === 'tenant' || value === 'restricted' || value === 'audit_only'
    ? value
    : 'restricted'
}
