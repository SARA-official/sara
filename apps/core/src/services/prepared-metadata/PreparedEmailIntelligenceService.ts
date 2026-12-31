import { createHash } from 'node:crypto'
import { sql, type Kysely, type RawBuilder, type Selectable } from 'kysely'
import { getDatabase, type Database } from '../../config/database'
import { emailMessageCorrespondencePredicate, emailMessageVisibleCountPredicate, effectiveEmailMessageKind } from '../MailIdentityService'
import { emailReplyEvidenceSql, type EmailReplyEvidence } from '../EmailReplyEvidence'
import { mailboxProcessingSourcePredicate } from '../MailboxReadAccess'
import { ownIdentityService, type OwnIdentityAddressRole } from '../OwnIdentityService'
import type { PreparedObjectMetadataJob } from './PreparedMetadataDeterministicService'
import { PreparedEmailCoverageStateService } from './PreparedEmailCoverageStateService'
import {
  ensurePreparedEmailSignalRefresh,
  invalidatePreparedEmailSignals,
} from '../prepared-work/PreparedEmailSignalRefreshSchedule'

export const PREPARED_EMAIL_INTELLIGENCE_SIGNAL_VERSION = 'prepared-email-intelligence.v2'
const SIGNAL_VERSION = PREPARED_EMAIL_INTELLIGENCE_SIGNAL_VERSION

export const EMAIL_INTELLIGENCE_SIGNAL_KEYS = [
  'email.noise_profile',
  'email.mailbox_identity',
  'email.reply_state',
  'email.semantic_intent',
] as const

export type EmailIntelligenceSignalKey = (typeof EMAIL_INTELLIGENCE_SIGNAL_KEYS)[number]

export type EmailReplyState =
  | 'replied_after_confirmed'
  | 'no_reply_detected'
  | 'no_reply_detected_high_coverage'
  | 'unknown_insufficient_coverage'
  | 'partial_cross_account_coverage'
  | 'ambiguous_thread'
  | 'provider_threading_unreliable'
  | 'reply_outside_thread_possible'
  | 'not_applicable'

export type EmailNoiseLevel = 'low' | 'medium' | 'high' | 'unknown'

type EmailMessageRow = Selectable<Database['email_message']>
type EmailSemanticRow = Selectable<Database['email_semantic']>
type EmailLaneDResultRow = Selectable<Database['email_lane_d_result']>
type ObjectRefRow = Selectable<Database['object_ref']>

export interface PreparedEmailIntelligenceSignal {
  signal_key: EmailIntelligenceSignalKey
  signal_version: string
  source_hash: string
  status: 'active' | 'partial' | 'blocked_by_policy'
  confidence_kind: 'deterministic' | 'model_hint' | 'heuristic'
  confidence_score: number | null
  value: Record<string, unknown>
  source_refs: string[]
  dependency_refs: string[]
  coverage: Record<string, unknown>
  prepared_at: string
  materialized: boolean
}

export interface PreparedEmailIntelligenceResult {
  schema: 'sara.prepared-email-intelligence.v1'
  message_id: string
  object_ref_id: string | null
  policy: {
    status: 'allowed' | 'blocked_by_no_ai_usage' | 'unregistered_source'
    raw_body_inspected: false
    model_classification_executed: false
  }
  materialization: {
    status: 'current' | 'stale_or_unmaterialized' | 'not_available'
    schema_ready: boolean
  }
  signals: PreparedEmailIntelligenceSignal[]
  coverage: Record<string, unknown>
}

export interface PreparedEmailSignalMaterializationPlan {
  message_id: string
  object_ref_id: string
  object_source_hash: string
  dependency_fingerprint: string
  expected_signal_hashes: Record<EmailIntelligenceSignalKey, string>
  signal_count: number
  blocked_by_policy: boolean
}

export interface EmailIntelligenceCoverageSnapshot {
  schema: 'sara.email-intelligence.coverage.v1'
  available: boolean
  /** Additive for v1 callers; producers always emit it and consumers fail closed when absent. */
  measurement_status?: 'measured' | 'undetermined'
  message_count: number | null
  rspamd_scanned_count: number | null
  gate_completed_count: number | null
  semantic_completed_count: number | null
  prepared_signal_count: number | null
  configured_mailbox_count: number | null
  active_owned_reply_identity_count: number | null
  reply_search_coverage_status?: string
  observed_window_negative_claim_allowed?: boolean
  absolute_negative_claim_allowed?: false
  unavailable_reason: string | null
}

export interface MailboxIdentityProfileInput {
  tenantId: string
  identityEmail: string
  sourceAccountId?: string | null
  identityRole: Selectable<Database['mailbox_identity_profile']>['identity_role']
  isOwnedReplyIdentity?: boolean
  metadata?: Record<string, unknown>
}

interface EffectiveMailboxIdentity {
  identity_email: string
  source_account_id: string | null
  source_provider: string | null
  account_label: string | null
  account_status: string | null
  identity_role: Selectable<Database['mailbox_identity_profile']>['identity_role']
  role_source: Selectable<Database['mailbox_identity_profile']>['role_source']
  is_owned_reply_identity: boolean
  last_sync_at: Date | null
  source_ref: string
  source_updated_at: Date | null
}

interface ReplyCoverageInput {
  has_thread: boolean
  thread_confidence: string | null
  exact_reply_found: boolean
  cross_account_candidate_found: boolean
  source_account_covered: boolean
  all_owned_identities_covered: boolean
  configured_identity_count: number
  active_owned_identity_count: number
  accounts_missing_coverage: number
  outbound_probe_truncated: boolean
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function normalizeText(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const normalized = value.trim()
  return normalized || null
}

function normalizeEmail(value: unknown): string | null {
  return normalizeText(value)?.toLowerCase() ?? null
}

function toIso(value: Date | string | null | undefined): string | null {
  if (!value) return null
  const date = value instanceof Date ? value : new Date(value)
  return Number.isFinite(date.getTime()) ? date.toISOString() : null
}

function timestampOf(value: {
  received_at?: Date | null
  sent_at?: Date | null
  ingested_at?: Date | null
}): Date | null {
  return value.received_at ?? value.sent_at ?? value.ingested_at ?? null
}

function hash(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

function jsonb<Value>(value: Value): RawBuilder<Value> {
  return sql<Value>`${JSON.stringify(value ?? {})}::jsonb`
}

function clampScore(value: unknown): number | null {
  const parsed = Number(value)
  if (!Number.isFinite(parsed)) return null
  const normalized = parsed > 1 ? parsed / 100 : parsed
  return Math.max(0, Math.min(1, normalized))
}

function hasHeader(headers: unknown, headerName: string): boolean {
  const normalized = headerName.toLowerCase()
  const record = asRecord(headers)
  return Object.keys(record).some((key) => key.trim().toLowerCase() === normalized)
}

function headerIsBulk(headers: unknown): boolean {
  const record = asRecord(headers)
  return Object.entries(record).some(([key, value]) => {
    const normalizedKey = key.trim().toLowerCase()
    const normalizedValue = normalizeText(value)?.toLowerCase() ?? ''
    return (
      normalizedKey === 'list-unsubscribe' ||
      normalizedKey === 'list-id' ||
      (normalizedKey === 'precedence' && normalizedValue.includes('bulk'))
    )
  })
}

export function deriveNoiseProfile(input: {
  direction?: string | null
  spam_state: string | null
  rspamd_score: number | null
  rspamd_required_score: number | null
  rspamd_action: string | null
  rspamd_scanned_at: Date | null
  is_auto_generated: boolean | null
  raw_headers: unknown
  gate_decision: string | null
}): {
  noise_level: EmailNoiseLevel
  classification: 'spam_like' | 'bulk_like' | 'auto_generated_like' | 'low_noise' | 'unknown'
  policy_recommendation: {
    opportunity_research: 'demote' | 'retain'
    forensic_research: 'retain_as_possible_false_positive'
  }
  reasons: string[]
  coverage: Record<string, unknown>
  confidence_score: number
} {
  const action = normalizeText(input.rspamd_action)?.toLowerCase() ?? null
  const scoreAboveThreshold =
    input.rspamd_score != null &&
    input.rspamd_required_score != null &&
    input.rspamd_score >= input.rspamd_required_score
  // Sent copies can lack the inbound transport/authentication context used by Rspamd.
  // An annotation action alone is insufficient to demote them as high retrieval noise;
  // strong actions and the stored score threshold remain authoritative in either direction.
  const highRspamdAction =
    ['reject', 'soft reject', 'discard'].includes(action ?? '') ||
    (action === 'add header' && input.direction !== 'outbound')
  const listHeadersPresent = headerIsBulk(input.raw_headers)
  const autoGenerated =
    input.is_auto_generated === true || hasHeader(input.raw_headers, 'auto-submitted')
  const reasons = [
    ...(highRspamdAction ? [`rspamd_action:${action}`] : []),
    ...(scoreAboveThreshold ? ['rspamd_score_at_or_above_required_score'] : []),
    ...(listHeadersPresent ? ['mailing_list_or_bulk_header_present'] : []),
    ...(autoGenerated ? ['auto_generated_signal_present'] : []),
    ...(input.gate_decision ? [`email_gate:${input.gate_decision}`] : []),
  ]

  const noiseLevel: EmailNoiseLevel =
    highRspamdAction || scoreAboveThreshold
      ? 'high'
      : listHeadersPresent || autoGenerated
        ? 'medium'
        : input.rspamd_scanned_at
          ? 'low'
          : 'unknown'
  const classification =
    noiseLevel === 'high'
      ? 'spam_like'
      : listHeadersPresent
        ? 'bulk_like'
        : autoGenerated
          ? 'auto_generated_like'
          : noiseLevel === 'low'
            ? 'low_noise'
            : 'unknown'
  const confidenceScore = input.rspamd_scanned_at
    ? 0.95
    : listHeadersPresent || autoGenerated
      ? 0.82
      : 0.5

  return {
    noise_level: noiseLevel,
    classification,
    policy_recommendation: {
      opportunity_research:
        noiseLevel === 'high' || classification === 'bulk_like' ? 'demote' : 'retain',
      forensic_research: 'retain_as_possible_false_positive',
    },
    reasons,
    coverage: {
      direction: input.direction ?? null,
      spam_state: input.spam_state,
      rspamd_scanned_at: toIso(input.rspamd_scanned_at),
      rspamd_score_known: input.rspamd_score != null,
      rspamd_required_score_known: input.rspamd_required_score != null,
      list_headers_present: listHeadersPresent,
      auto_generated_signal_present: autoGenerated,
    },
    confidence_score: confidenceScore,
  }
}

export function deriveReplyState(input: ReplyCoverageInput): {
  state: EmailReplyState
  confidence_score: number
  negative_claim_allowed: boolean
  caveats: string[]
} {
  if (input.exact_reply_found) {
    return {
      state: 'replied_after_confirmed',
      confidence_score: 0.99,
      negative_claim_allowed: false,
      caveats: [],
    }
  }

  if (input.cross_account_candidate_found) {
    return {
      state: 'reply_outside_thread_possible',
      confidence_score: 0.5,
      negative_claim_allowed: false,
      caveats: [
        'A later outbound message to the sender exists but is not linked by a confirmed thread/header edge.',
      ],
    }
  }

  if (!input.has_thread) {
    return {
      state: 'ambiguous_thread',
      confidence_score: 0.25,
      negative_claim_allowed: false,
      caveats: ['The source message has no canonical thread relation.'],
    }
  }

  if (['heuristic', 'low', 'medium'].includes(input.thread_confidence ?? '')) {
    return {
      state: 'provider_threading_unreliable',
      confidence_score: 0.35,
      negative_claim_allowed: false,
      caveats: ['The available thread relation is not provider/header high confidence.'],
    }
  }

  if (
    input.active_owned_identity_count > 0 &&
    input.all_owned_identities_covered &&
    !input.outbound_probe_truncated
  ) {
    return {
      state: 'no_reply_detected_high_coverage',
      confidence_score: 0.9,
      negative_claim_allowed: true,
      caveats: [],
    }
  }

  if (input.source_account_covered) {
    return {
      state: 'partial_cross_account_coverage',
      confidence_score: 0.55,
      negative_claim_allowed: false,
      caveats: [
        `${input.accounts_missing_coverage} configured owned identity or account coverage entries are incomplete.`,
      ],
    }
  }

  return {
    state: 'unknown_insufficient_coverage',
    confidence_score: 0.2,
    negative_claim_allowed: false,
    caveats: [
      `No complete outbound coverage is available across ${input.configured_identity_count} configured identities.`,
    ],
  }
}

export class PreparedEmailIntelligenceService {
  private schemaReadyPromise: Promise<boolean> | null = null

  private readonly coverageState: PreparedEmailCoverageStateService

  constructor(private readonly db: Kysely<Database> = getDatabase()) {
    this.coverageState = new PreparedEmailCoverageStateService(db)
  }

  async isSchemaReady(): Promise<boolean> {
    if (!this.schemaReadyPromise) {
      this.schemaReadyPromise = sql<{ ready: boolean }>`
        SELECT
          to_regclass('public.prepared_object_signal') IS NOT NULL
          AND to_regclass('public.mailbox_identity_profile') IS NOT NULL AS ready
      `
        .execute(this.db)
        .then((result) => Boolean(result.rows[0]?.ready))
        .catch(() => false)
    }
    return this.schemaReadyPromise
  }

  async getCoverageSnapshot(tenantId: string): Promise<EmailIntelligenceCoverageSnapshot> {
    const schemaReady = await this.isSchemaReady()
    if (!schemaReady) {
      return {
        schema: 'sara.email-intelligence.coverage.v1',
        available: false,
        measurement_status: 'undetermined',
        message_count: null,
        rspamd_scanned_count: null,
        gate_completed_count: null,
        semantic_completed_count: null,
        prepared_signal_count: null,
        configured_mailbox_count: null,
        active_owned_reply_identity_count: null,
        unavailable_reason: 'The prepared email-intelligence schema is not available yet.',
      }
    }

    const [messages, qualifications, semantics, signals, identities] = await Promise.all([
      this.db
        .selectFrom('email_message')
        .where(emailMessageVisibleCountPredicate('email_message'))
        .select(({ fn }) => [
          fn.countAll<string>().as('message_count'),
          fn.count<string>('rspamd_scanned_at').as('rspamd_scanned_count'),
        ])
        .where('tenant_id', '=', tenantId)
        .where('deleted_at', 'is', null)
        .executeTakeFirst(),
      this.db
        .selectFrom('email_qualification')
        .select(({ fn }) => fn.countAll<string>().as('gate_completed_count'))
        .where('tenant_id', '=', tenantId)
        .executeTakeFirst(),
      this.db
        .selectFrom('email_semantic')
        .select(({ fn }) => fn.countAll<string>().as('semantic_completed_count'))
        .where('tenant_id', '=', tenantId)
        .where('semantic_status', '=', 'complete')
        .executeTakeFirst(),
      this.db
        .selectFrom('prepared_object_signal')
        .select(({ fn }) => fn.countAll<string>().as('prepared_signal_count'))
        .where('tenant_id', '=', tenantId)
        .where('status', '=', 'active')
        .executeTakeFirst(),
      this.loadEffectiveMailboxIdentities(tenantId),
    ])

    const replyCoverage = await this.coverageState.getTenantCoverage({ tenantId })
    return {
      schema: 'sara.email-intelligence.coverage.v1',
      available: true,
      measurement_status: 'measured',
      message_count: Number(messages?.message_count ?? 0),
      rspamd_scanned_count: Number(messages?.rspamd_scanned_count ?? 0),
      gate_completed_count: Number(qualifications?.gate_completed_count ?? 0),
      semantic_completed_count: Number(semantics?.semantic_completed_count ?? 0),
      prepared_signal_count: Number(signals?.prepared_signal_count ?? 0),
      configured_mailbox_count: identities.length,
      active_owned_reply_identity_count: identities.filter(
        (identity) => identity.is_owned_reply_identity && identity.account_status === 'active'
      ).length,
      reply_search_coverage_status: replyCoverage.status,
      observed_window_negative_claim_allowed: replyCoverage.observed_window_negative_claim_allowed,
      absolute_negative_claim_allowed: false,
      unavailable_reason: null,
    }
  }

  async saveMailboxIdentityProfile(input: MailboxIdentityProfileInput): Promise<void> {
    const schemaReady = await this.isSchemaReady()
    if (!schemaReady) throw new Error('Prepared email-intelligence schema is unavailable.')
    const identityEmail = normalizeEmail(input.identityEmail)
    if (!identityEmail) throw new Error('Mailbox identity email is required.')
    const metadata = input.metadata ?? {}
    const sourceHash = hash({
      identity_email: identityEmail,
      source_account_id: input.sourceAccountId ?? null,
      identity_role: input.identityRole,
      is_owned_reply_identity: input.isOwnedReplyIdentity ?? true,
      metadata,
    })

    await this.db
      .insertInto('mailbox_identity_profile')
      .values({
        tenant_id: input.tenantId,
        source_account_id: input.sourceAccountId ?? null,
        identity_email: identityEmail,
        identity_email_norm: identityEmail,
        identity_role: input.identityRole,
        role_source: 'user_configured',
        is_owned_reply_identity: input.isOwnedReplyIdentity ?? true,
        source_hash: sourceHash,
        metadata_json: jsonb(metadata),
      })
      .onConflict((oc) =>
        oc.columns(['tenant_id', 'identity_email_norm']).doUpdateSet({
          source_account_id: input.sourceAccountId ?? null,
          identity_email: identityEmail,
          identity_role: input.identityRole,
          role_source: 'user_configured',
          is_owned_reply_identity: input.isOwnedReplyIdentity ?? true,
          source_hash: sourceHash,
          metadata_json: jsonb(metadata),
          updated_at: new Date(),
        })
      )
      .execute()

    await invalidatePreparedEmailSignals({
      db: this.db,
      tenantId: input.tenantId,
      reason: 'MAILBOX_IDENTITY_PROFILE_CHANGED',
      signalKeys: ['email.mailbox_identity', 'email.reply_state'],
    })
    await ensurePreparedEmailSignalRefresh({
      db: this.db,
      tenantId: input.tenantId,
      reason: 'mailbox_identity_profile_changed',
      dependencyRevision: sourceHash,
      priorityClass: 'p3',
    })
  }

  async lookupMessage(input: {
    tenantId: string
    messageId: string
    /**
     * Restricts the lookup to a message in this user's own mailboxes. Opportunity research always
     * passes it; a message of another member then reads as absent rather than being enriched.
     */
    mailboxOwnerUserId?: string
  }): Promise<PreparedEmailIntelligenceResult | null> {
    const schemaReady = await this.isSchemaReady()
    if (!schemaReady) return null

    const bundle = await this.buildMessageSignals(
      input.tenantId,
      input.messageId,
      input.mailboxOwnerUserId
    )
    if (!bundle) return null
    if (bundle.objectRef?.no_ai_usage) {
      return {
        schema: 'sara.prepared-email-intelligence.v1',
        message_id: input.messageId,
        object_ref_id: bundle.objectRef.id,
        policy: {
          status: 'blocked_by_no_ai_usage',
          raw_body_inspected: false,
          model_classification_executed: false,
        },
        materialization: { status: 'not_available', schema_ready: true },
        signals: [],
        coverage: { reason: 'no_ai_usage' },
      }
    }

    const materializedRows = bundle.objectRef
      ? await this.db
          .selectFrom('prepared_object_signal')
          .select(['signal_key', 'signal_version', 'source_hash'])
          .where('tenant_id', '=', input.tenantId)
          .where('object_ref_id', '=', bundle.objectRef.id)
          .where('signal_version', '=', SIGNAL_VERSION)
          .where('status', '=', 'active')
          .execute()
      : []
    const materializedByKey = new Map(
      materializedRows.map((row) => [`${row.signal_key}:${row.signal_version}`, row.source_hash])
    )
    const signals = bundle.signals.map((signal) => ({
      ...signal,
      materialized:
        materializedByKey.get(`${signal.signal_key}:${signal.signal_version}`) ===
        signal.source_hash,
    }))
    const allCurrent = signals.length > 0 && signals.every((signal) => signal.materialized)

    return {
      schema: 'sara.prepared-email-intelligence.v1',
      message_id: input.messageId,
      object_ref_id: bundle.objectRef?.id ?? null,
      policy: {
        status: bundle.objectRef ? 'allowed' : 'unregistered_source',
        raw_body_inspected: false,
        model_classification_executed: false,
      },
      materialization: {
        status: bundle.objectRef
          ? allCurrent
            ? 'current'
            : 'stale_or_unmaterialized'
          : 'not_available',
        schema_ready: true,
      },
      signals,
      coverage: bundle.coverage,
    }
  }

  async getMaterializationPlan(input: {
    tenantId: string
    messageId: string
  }): Promise<PreparedEmailSignalMaterializationPlan | null> {
    if (!(await this.isSchemaReady())) return null
    const bundle = await this.buildMessageSignals(input.tenantId, input.messageId)
    if (!bundle?.objectRef) return null
    const expectedSignalHashes = Object.fromEntries(
      bundle.signals.map((signal) => [signal.signal_key, signal.source_hash])
    ) as Record<EmailIntelligenceSignalKey, string>
    return {
      message_id: input.messageId,
      object_ref_id: bundle.objectRef.id,
      object_source_hash: bundle.objectRef.source_hash,
      dependency_fingerprint: hash({
        signal_version: SIGNAL_VERSION,
        expected_signal_hashes: expectedSignalHashes,
      }),
      expected_signal_hashes: expectedSignalHashes,
      signal_count: bundle.signals.length,
      blocked_by_policy: bundle.objectRef.no_ai_usage,
    }
  }

  async materializeForPreparedObject(
    job: PreparedObjectMetadataJob
  ): Promise<{ materialized: boolean; signal_count: number; reason?: string }> {
    if (job.object_type !== 'email_message') {
      return { materialized: false, signal_count: 0, reason: 'not_email_message' }
    }
    if (!(await this.isSchemaReady())) {
      return { materialized: false, signal_count: 0, reason: 'schema_unavailable' }
    }

    const bundle = await this.buildMessageSignals(job.tenant_id, job.object_id)
    if (!bundle) return { materialized: false, signal_count: 0, reason: 'message_not_found' }
    if (!bundle.objectRef || bundle.objectRef.id !== job.object_ref_id) {
      return { materialized: false, signal_count: 0, reason: 'object_ref_not_found' }
    }
    if (bundle.objectRef.no_ai_usage) {
      await this.markBlockedByPolicy(job.tenant_id, bundle.objectRef.id)
      return { materialized: false, signal_count: 0, reason: 'no_ai_usage' }
    }

    await this.db.transaction().execute(async (trx) => {
      await trx
        .updateTable('prepared_object_signal')
        .set({ status: 'stale', invalidated_at: new Date(), updated_at: new Date() })
        .where('tenant_id', '=', job.tenant_id)
        .where('object_ref_id', '=', bundle.objectRef!.id)
        .where('status', '=', 'active')
        .where((eb) =>
          eb.or([
            eb('signal_version', '<>', SIGNAL_VERSION),
            eb(
              'signal_key',
              'not in',
              bundle.signals.map((signal) => signal.signal_key)
            ),
          ])
        )
        .execute()
      for (const signal of bundle.signals) {
        await trx
          .insertInto('prepared_object_signal')
          .values({
            tenant_id: job.tenant_id,
            object_ref_id: bundle.objectRef!.id,
            object_type: 'email_message',
            object_id: job.object_id,
            signal_key: signal.signal_key,
            signal_version: signal.signal_version,
            source_hash: signal.source_hash,
            status: 'active',
            confidence_kind: signal.confidence_kind,
            confidence_score: signal.confidence_score,
            value_json: jsonb(signal.value),
            source_refs_json: jsonb(signal.source_refs),
            dependency_refs_json: jsonb(signal.dependency_refs),
            coverage_json: jsonb(signal.coverage),
            prepared_at: new Date(signal.prepared_at),
            invalidated_at: null,
          })
          .onConflict((oc) =>
            oc.columns(['tenant_id', 'object_ref_id', 'signal_key', 'signal_version']).doUpdateSet({
              source_hash: signal.source_hash,
              status: 'active',
              confidence_kind: signal.confidence_kind,
              confidence_score: signal.confidence_score,
              value_json: jsonb(signal.value),
              source_refs_json: jsonb(signal.source_refs),
              dependency_refs_json: jsonb(signal.dependency_refs),
              coverage_json: jsonb(signal.coverage),
              prepared_at: new Date(signal.prepared_at),
              invalidated_at: null,
              updated_at: new Date(),
            })
          )
          .execute()
      }
    })

    return { materialized: true, signal_count: bundle.signals.length }
  }

  private async markBlockedByPolicy(tenantId: string, objectRefId: string): Promise<void> {
    await this.db
      .updateTable('prepared_object_signal')
      .set({ status: 'blocked_by_policy', invalidated_at: new Date(), updated_at: new Date() })
      .where('tenant_id', '=', tenantId)
      .where('object_ref_id', '=', objectRefId)
      .where('status', '=', 'active')
      .execute()
  }

  private async buildMessageSignals(
    tenantId: string,
    messageId: string,
    mailboxOwnerUserId?: string
  ): Promise<{
    objectRef: Pick<
      ObjectRefRow,
      'id' | 'no_ai_usage' | 'source_hash' | 'source_version' | 'updated_at'
    > | null
    signals: PreparedEmailIntelligenceSignal[]
    coverage: Record<string, unknown>
  } | null> {
    const { findPreparedIntelligenceMessage } = await import('../../db/repositories/emailMessage')
    const storedMessage = await findPreparedIntelligenceMessage({ tenantId, trx: this.db }, messageId, mailboxOwnerUserId)
    if (!storedMessage) return null
    const effectiveKind=effectiveEmailMessageKind(storedMessage)
    const message:EmailMessageRow={...storedMessage,
      direction:effectiveKind==='received'?'inbound':effectiveKind==='sent'?'outbound':null}


    const [objectRef, thread, qualification, semantic, laneD, identities] = await Promise.all([
      this.db
        .selectFrom('object_ref')
        .select(['id', 'no_ai_usage', 'source_hash', 'source_version', 'updated_at'])
        .where('tenant_id', '=', tenantId)
        .where('object_type', '=', 'email_message')
        .where('object_id', '=', messageId)
        .where('deleted_at', 'is', null)
        .executeTakeFirst(),
      message.thread_id
        ? this.db
            .selectFrom('email_thread')
            .selectAll()
            .where('tenant_id', '=', tenantId)
            .where('id', '=', message.thread_id)
            .where('deleted_at', 'is', null)
            .executeTakeFirst()
        : Promise.resolve(null),
      this.db
        .selectFrom('email_qualification')
        .selectAll()
        .where('tenant_id', '=', tenantId)
        .where('email_id', '=', messageId)
        .orderBy('processed_at', 'desc')
        .orderBy('created_at', 'desc')
        .executeTakeFirst(),
      this.db
        .selectFrom('email_semantic')
        .selectAll()
        .where('tenant_id', '=', tenantId)
        .where('email_id', '=', messageId)
        .orderBy('processed_at', 'desc')
        .orderBy('created_at', 'desc')
        .executeTakeFirst(),
      this.db
        .selectFrom('email_lane_d_result')
        .selectAll()
        .where('tenant_id', '=', tenantId)
        .where('email_id', '=', messageId)
        .orderBy('processed_at', 'desc')
        .orderBy('created_at', 'desc')
        .limit(1)
        .executeTakeFirst(),
      this.loadEffectiveMailboxIdentities(tenantId,message.user_id),
    ])

    const reply = await this.buildReplySignal({
      tenantId,
      message,
      thread: thread ?? null,
      identities,
    })
    const preparedAt = new Date().toISOString()
    const commonDependencies = [
      `email_message:${message.id}:${toIso(message.updated_at) ?? 'unknown'}`,
      ...(thread ? [`email_thread:${thread.id}:${toIso(thread.updated_at) ?? 'unknown'}`] : []),
      ...(qualification
        ? [
            `email_qualification:${qualification.id}:${toIso(qualification.updated_at) ?? 'unknown'}`,
          ]
        : []),
      ...(semantic
        ? [`email_semantic:${semantic.id}:${toIso(semantic.updated_at) ?? 'unknown'}`]
        : []),
      ...(laneD ? [`email_lane_d_result:${laneD.id}:${toIso(laneD.updated_at) ?? 'unknown'}`] : []),
      ...identities.map(
        (identity) => `${identity.source_ref}:${toIso(identity.source_updated_at) ?? 'unknown'}`
      ),
    ]
    const sourceBase = {
      message_id: message.id,
      message_updated_at: toIso(message.updated_at),
      thread_id: message.thread_id,
      thread_updated_at: toIso(thread?.updated_at),
      qualification_id: qualification?.id ?? null,
      qualification_updated_at: toIso(qualification?.updated_at),
      semantic_id: semantic?.id ?? null,
      semantic_updated_at: toIso(semantic?.updated_at),
      lane_d_id: laneD?.id ?? null,
      lane_d_updated_at: toIso(laneD?.updated_at),
      identity_sources: identities.map((identity) => ({
        source_ref: identity.source_ref,
        updated_at: toIso(identity.source_updated_at),
        last_sync_at: toIso(identity.last_sync_at),
        role: identity.identity_role,
        role_source: identity.role_source,
      })),
      reply_dependency: reply.dependency,
    }

    const noise = deriveNoiseProfile({
      direction: message.direction,
      spam_state: message.spam_state,
      rspamd_score: message.rspamd_score,
      rspamd_required_score: message.rspamd_required_score,
      rspamd_action: message.rspamd_action ?? qualification?.rspamd_action ?? null,
      rspamd_scanned_at: message.rspamd_scanned_at,
      is_auto_generated: message.is_auto_generated,
      raw_headers: message.raw_headers,
      gate_decision: qualification?.gate_decision ?? null,
    })
    const sourceRefs = [
      `email_message:${message.id}`,
      ...(qualification ? [`email_qualification:${qualification.id}`] : []),
    ]
    const signals: PreparedEmailIntelligenceSignal[] = [
      {
        signal_key: 'email.noise_profile',
        signal_version: SIGNAL_VERSION,
        source_hash: hash({ sourceBase, noise }),
        status: noise.noise_level === 'unknown' ? 'partial' : 'active',
        confidence_kind: 'deterministic',
        confidence_score: noise.confidence_score,
        value: noise,
        source_refs: sourceRefs,
        dependency_refs: commonDependencies,
        coverage: noise.coverage,
        prepared_at: preparedAt,
        materialized: false,
      },
      this.buildMailboxSignal({ message, identities, sourceBase, commonDependencies, preparedAt }),
      {
        signal_key: 'email.reply_state',
        signal_version: SIGNAL_VERSION,
        source_hash: hash({ sourceBase, reply }),
        status: reply.state === 'unknown_insufficient_coverage' ? 'partial' : 'active',
        confidence_kind: 'deterministic',
        confidence_score: reply.confidence_score,
        value: {
          state: reply.state,
          reply_evidence:reply.evidence,
          negative_claim_allowed: reply.negative_claim_allowed,
          caveats: reply.caveats,
          statement_boundary: reply.negative_claim_allowed
            ? 'No later outbound reply was detected in the covered owned identities.'
            : 'No absolute no-reply claim is supported by this state.',
        },
        source_refs: reply.source_refs,
        dependency_refs: [...commonDependencies, ...reply.dependency_refs],
        coverage: reply.coverage,
        prepared_at: preparedAt,
        materialized: false,
      },
      this.buildSemanticSignal({
        semantic,
        laneD,
        message,
        sourceBase,
        commonDependencies,
        preparedAt,
      }),
    ]

    return {
      objectRef: objectRef ?? null,
      signals,
      coverage: {
        source_message_available: true,
        canonical_thread_available: Boolean(thread),
        object_ref_available: Boolean(objectRef),
        identity_count: identities.length,
        source_account_id: message.source_account_id,
        raw_body_inspected: false,
      },
    }
  }

  private buildMailboxSignal(input: {
    message: EmailMessageRow
    identities: EffectiveMailboxIdentity[]
    sourceBase: Record<string, unknown>
    commonDependencies: string[]
    preparedAt: string
  }): PreparedEmailIntelligenceSignal {
    const sourceIdentity = input.identities.find(
      (identity) => identity.source_account_id === input.message.source_account_id
    )
    const activeOwnedIdentityCount = input.identities.filter(
      (identity) => identity.is_owned_reply_identity && identity.account_status === 'active'
    ).length
    const value = {
      source_account_id: input.message.source_account_id,
      source_identity_email: sourceIdentity?.identity_email ?? null,
      identity_role: sourceIdentity?.identity_role ?? 'unclassified',
      role_source: sourceIdentity?.role_source ?? 'unclassified',
      is_owned_reply_identity: sourceIdentity?.is_owned_reply_identity ?? false,
      configured_owned_identity_count: input.identities.filter(
        (identity) => identity.is_owned_reply_identity
      ).length,
      active_owned_reply_identity_count: activeOwnedIdentityCount,
      role_boundary:
        'Unclassified mailbox roles remain unclassified until a user or provider profile supplies a role; no address-pattern inference is applied.',
    }
    return {
      signal_key: 'email.mailbox_identity',
      signal_version: SIGNAL_VERSION,
      source_hash: hash({ sourceBase: input.sourceBase, value }),
      status: sourceIdentity ? 'active' : 'partial',
      confidence_kind: 'deterministic',
      confidence_score: sourceIdentity ? 0.95 : 0.4,
      value,
      source_refs: [
        `email_message:${input.message.id}`,
        ...(sourceIdentity ? [sourceIdentity.source_ref] : []),
      ],
      dependency_refs: input.commonDependencies,
      coverage: {
        source_account_profile_found: Boolean(sourceIdentity),
        configured_identity_count: input.identities.length,
        active_owned_reply_identity_count: activeOwnedIdentityCount,
      },
      prepared_at: input.preparedAt,
      materialized: false,
    }
  }

  private buildSemanticSignal(input: {
    semantic: EmailSemanticRow | undefined
    laneD: EmailLaneDResultRow | undefined
    message: EmailMessageRow
    sourceBase: Record<string, unknown>
    commonDependencies: string[]
    preparedAt: string
  }): PreparedEmailIntelligenceSignal {
    const semanticTags = asRecord(input.semantic?.semantic_tags_json)
    const features = Object.entries(semanticTags)
      .filter(([, value]) => value !== false && value != null)
      .map(([key, value]) => ({ key, value }))
      .slice(0, 24)
    const value = {
      semantic_status: input.semantic?.semantic_status ?? 'unavailable',
      route_decision: input.semantic?.route_decision ?? null,
      semantic_relevance_score: input.semantic?.semantic_relevance_score ?? null,
      semantic_features: features,
      buyer_intent: { state: 'not_promoted', score: null },
      seller_intent: { state: 'not_promoted', score: null },
      decision_support: {
        urgency_band: input.laneD?.urgency_band ?? null,
        importance_band: input.laneD?.importance_band ?? null,
      },
      interpretation_boundary:
        'Semantic features are model-assisted hints. They are not a final buyer, seller, opportunity, or project-request classification.',
    }
    return {
      signal_key: 'email.semantic_intent',
      signal_version: SIGNAL_VERSION,
      source_hash: hash({ sourceBase: input.sourceBase, value }),
      status: input.semantic?.semantic_status === 'complete' ? 'active' : 'partial',
      confidence_kind: 'model_hint',
      confidence_score: clampScore(input.semantic?.semantic_relevance_score) ?? 0.35,
      value,
      source_refs: [
        `email_message:${input.message.id}`,
        ...(input.semantic ? [`email_semantic:${input.semantic.id}`] : []),
        ...(input.laneD ? [`email_lane_d_result:${input.laneD.id}`] : []),
      ],
      dependency_refs: input.commonDependencies,
      coverage: {
        semantic_status: input.semantic?.semantic_status ?? 'unavailable',
        semantic_processed_at: toIso(input.semantic?.processed_at),
        lane_d_available: Boolean(input.laneD),
      },
      prepared_at: input.preparedAt,
      materialized: false,
    }
  }

  private async buildReplySignal(input: {
    tenantId: string
    message: EmailMessageRow
    thread: Database['email_thread'] | null
    identities: EffectiveMailboxIdentity[]
  }): Promise<{
    state: EmailReplyState
    evidence: EmailReplyEvidence | null
    confidence_score: number
    negative_claim_allowed: boolean
    caveats: string[]
    source_refs: string[]
    dependency_refs: string[]
    coverage: Record<string, unknown>
    dependency: Record<string, unknown>
  }> {
    const preparedCoverage = await this.coverageState.getTenantCoverage({
      tenantId:input.tenantId,baselineAt:timestampOf(input.message),
    })
    const complete = preparedCoverage.status==='complete_for_observed_window'
      && preparedCoverage.configured_owned_identity_count>0
    const authorized = sql`SELECT reply.* FROM public.email_message reply
      WHERE reply.tenant_id=${input.tenantId}::uuid AND reply.user_id=${input.message.user_id}::uuid
        AND ${emailMessageCorrespondencePredicate('reply')}
        AND ${mailboxProcessingSourcePredicate({tenantId:'reply.tenant_id',ownerUserId:'reply.user_id',
          sourceAccountId:'reply.source_account_id'}, input.message.user_id, false)}
        AND NOT EXISTS (SELECT 1 FROM public.object_ref policy WHERE policy.tenant_id=reply.tenant_id
          AND policy.object_type='email_message' AND policy.object_id=reply.id
          AND (policy.no_ai_usage OR policy.deleted_at IS NOT NULL))`
    const evaluated = await sql<{evidence:EmailReplyEvidence}>`
      SELECT ${emailReplyEvidenceSql({messageAlias:'em',authorizedMessages:authorized,coverageComplete:complete})} AS evidence
      FROM public.email_message em WHERE em.tenant_id=${input.tenantId}::uuid
        AND em.id=${input.message.id}::uuid AND em.user_id=${input.message.user_id}::uuid
        AND ${emailMessageCorrespondencePredicate('em')}
    `.execute(this.db)
    const evidence = evaluated.rows[0]?.evidence??null
    const state:EmailReplyState = evidence?.state==='confirmed'?'replied_after_confirmed'
      :evidence?.state==='not_applicable'?'not_applicable'
      :evidence?.state==='no_evidence'&&complete?'no_reply_detected_high_coverage'
      :evidence?.state==='no_evidence'&&evidence.judgment_state==='required'?'no_reply_detected'
      :'unknown_insufficient_coverage'
    return {state,evidence,confidence_score:evidence?.state==='confirmed'?1:0,
      negative_claim_allowed:evidence?.state==='no_evidence'&&complete,
      caveats:[evidence?.reason??'Current correspondence source is unavailable.',
        'Only an RFC Message-ID chain or provider answered flag proves an answer. Probable and forwarded are distinct; missing assessment is not an obligation.'],
      source_refs:[`email_message:${input.message.id}`,
        ...(evidence?.reply_message_ref?[evidence.reply_message_ref]:[]),...preparedCoverage.source_refs],
      dependency_refs:[...preparedCoverage.dependency_refs,
        `prepared_email_coverage:${preparedCoverage.source_revision}:${preparedCoverage.dependency_revision}`],
      coverage:{...evidence?.coverage,prepared_coverage_status:preparedCoverage.status,
        prepared_coverage_from_at:preparedCoverage.covered_from_at,
        prepared_coverage_through_at:preparedCoverage.covered_through_at,
        prepared_coverage_limitations:preparedCoverage.limitations},
      dependency:{evidence,coverage_source_revision:preparedCoverage.source_revision,
        coverage_dependency_revision:preparedCoverage.dependency_revision},
    }
  }

  private async loadEffectiveMailboxIdentities(
    tenantId: string,
    ownerUserId?: string
  ): Promise<EffectiveMailboxIdentity[]> {
    let accountsQuery=this.db.selectFrom('integration_account').select([
      'id','user_id','provider','account_email','account_label','status',
      'last_full_sync_at','last_delta_sync_at','updated_at',
    ]).where('tenant_id','=',tenantId)
      .where('provider','in',['google','microsoft','imap'] as any)
      .where('account_email','is not',null)
    if(ownerUserId!==undefined)accountsQuery=accountsQuery.where('user_id','=',ownerUserId)
    const accounts=await accountsQuery.execute()
    let profilesQuery=this.db.selectFrom('mailbox_identity_profile').selectAll().where('tenant_id','=',tenantId)
    if(ownerUserId!==undefined) {
      // Profiles with no account are legacy explicit workspace metadata. Keep those rows, but
      // their effective ownership is still decided by the current actor's canonical address map.
      const accountIds=accounts.map(account=>account.id)
      profilesQuery=profilesQuery.where(eb=>accountIds.length
        ?eb.or([eb('source_account_id','is',null),eb('source_account_id','in',accountIds)])
        :eb('source_account_id','is',null))
    }
    const profiles=await profilesQuery.execute()
    const owners=[...new Set([...accounts.map(account=>account.user_id),ownerUserId]
      .filter((id):id is string=>typeof id==='string'&&id.length>0))]
    const rolesByOwner=new Map<string,Map<string,OwnIdentityAddressRole>>(await Promise.all(
      owners.map(async owner=>[owner,await ownIdentityService.getAddressRoles(tenantId,owner)] as const)))
    const rolesFor=(owner:string|null|undefined,email:string):boolean=>!!owner
      && rolesByOwner.get(owner)?.get(email)==='own'
    const profileKey=(accountId:string|null,email:string)=>`${accountId??''}:${email}`
    const profilesByAccountAndEmail=new Map(profiles.map(profile=>[
      profileKey(profile.source_account_id,profile.identity_email_norm),profile,
    ]))
    const accountsById=new Map(accounts.map(account=>[account.id,account]))
    const rows:EffectiveMailboxIdentity[]=[]
    const consumedProfiles=new Set<string>()
    for(const account of accounts) {
      const email=normalizeEmail(account.account_email)
      if(!email)continue
      const profile=profilesByAccountAndEmail.get(profileKey(account.id,email))
        ??profilesByAccountAndEmail.get(profileKey(null,email))
      if(profile)consumedProfiles.add(profile.id)
      rows.push({identity_email:email,source_account_id:account.id,source_provider:account.provider,
        account_label:account.account_label,account_status:account.status,
        identity_role:profile?.identity_role??'unclassified',role_source:profile?.role_source??'unclassified',
        is_owned_reply_identity:rolesFor(account.user_id,email),
        last_sync_at:account.last_delta_sync_at??account.last_full_sync_at??null,
        source_ref:profile?`mailbox_identity_profile:${profile.id}`:`integration_account:${account.id}`,
        source_updated_at:profile?.updated_at??account.updated_at})
    }
    for(const profile of profiles) {
      if(consumedProfiles.has(profile.id))continue
      const owner=profile.source_account_id?accountsById.get(profile.source_account_id)?.user_id:ownerUserId
      rows.push({identity_email:profile.identity_email_norm,source_account_id:profile.source_account_id,
        source_provider:null,account_label:null,account_status:profile.source_account_id?'unknown':null,
        identity_role:profile.identity_role,role_source:profile.role_source,
        is_owned_reply_identity:profile.source_account_id||ownerUserId!==undefined
          ?rolesFor(owner,profile.identity_email_norm)
          :[...rolesByOwner.values()].some(roles=>roles.get(profile.identity_email_norm)==='own'),
        last_sync_at:null,source_ref:`mailbox_identity_profile:${profile.id}`,source_updated_at:profile.updated_at})
    }
    return rows.sort((left,right)=>left.identity_email.localeCompare(right.identity_email))
  }

}

export const preparedEmailIntelligenceService = new PreparedEmailIntelligenceService()
