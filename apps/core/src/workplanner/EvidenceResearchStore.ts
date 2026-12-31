import * as agentSessionRepository from '../db/repositories/agentSession'
import { readStoredResearchContactObservations } from '../services/contacts/auto-create/ResearchContactObservation'
import { assertSafeWorkPlannerPersistedValue, workPlannerNodeScopeRevision } from './WorkPlannerService'
import { loadResearchMailSourceIdentities } from '../services/MailIdentityService'
import { createHash, randomUUID } from 'node:crypto'
import { sql, type Kysely } from 'kysely'

import { getDatabase, type Database } from '../config/database'
import { resolveEvidenceSources } from './EvidenceSourceResolution'
import { PreparedObjectRegistrationService } from '../services/prepared-metadata/PreparedObjectRegistrationService'
import { EmailMessageSemanticSourceAdapterError } from '../services/semantic-memory/sources/EmailMessageSemanticSourceAdapter'
import type { EvidenceResearchCoverageGoal } from './EvidenceResearchPlanBuilder'
import type { WorkPlannerRunStatus } from './types'

export {
  EvidenceReopenError,
  reopenEvidence,
  type EvidenceBackingState,
  type EvidenceReopenDescriptor,
  type EvidenceReopenPort,
} from './EvidenceReopen'

export const EVIDENCE_RESEARCH_INTERIM_SCHEMA = 'sara.evidence-research.interim.v2'
export const EVIDENCE_RESEARCH_COVERAGE_SUMMARY_SCHEMA = 'sara.evidence-research.coverage-summary.v1'

const EVIDENCE_RESEARCH_WRITE_ALLOWED_PLANNER_STATUSES = new Set<WorkPlannerRunStatus>([
  'queued',
  'planning',
  'running',
  'waiting_for_background',
  'waiting_for_user',
])

/**
 * Node types produced by dynamic evidence expansion. Coverage derivation and the
 * delivery-deadline seal use this same complete set. A candidate-only seal
 * preserves evaluation of already stored candidates, with frontier work disabled.
 */
export const EVIDENCE_EXPANSION_NODE_TYPES = [
  'candidate_discovery',
  'participant_verification',
  'attachment_discovery',
  'document_retrieval',
  'evidence_evaluation',
  'extraction_job_start',
  'extraction_job_wait',
] as const

export type EvidenceResearchSourceKind =
  | 'email_message'
  | 'attachment'
  | 'asset'
  | 'document'
  | 'document_segment'
export type EvidenceResearchFindingKind =
  | 'fact'
  | 'claim'
  | 'limitation'
  | 'contradiction'
  | 'coverage'
export type EvidenceResearchClaimStatus =
  | 'supported'
  | 'partially_supported'
  | 'unknown'
  | 'contradicted'

export interface EvidenceResearchCandidateInput {
  candidate_key: string
  source_kind: EvidenceResearchSourceKind
  source_ref: string
  partition_key?: string | null
  ordinal?: number | null
  metadata?: Record<string, unknown>
}

export interface EvidenceResearchFindingInput {
  candidate_id?: string | null
  finding_key: string
  finding_kind: EvidenceResearchFindingKind
  claim_status?: EvidenceResearchClaimStatus | null
  summary_text?: string | null
  source_refs?: string[]
  metadata?: Record<string, unknown>
}

export interface EvidenceResearchCandidateSnapshot {
  id: string
  candidate_key: string
  source_kind: EvidenceResearchSourceKind
  source_ref: string
  partition_key: string | null
  ordinal: number | null
  metadata: Record<string, unknown>
}

export interface EvidenceResearchWriteFence {
  workPlannerRunId: string
  nodeId: string
  leaseOwner: string
  leaseGeneration: string | number | bigint
  researchRunId?: string
  scopeRevision?: number
}

function jsonb(value: unknown) {
  return sql`${JSON.stringify(value ?? null)}::jsonb`
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

/** Translate only the canonical governor receipt, never arbitrary exception text. */
function evidenceEvaluationUnavailableReason(error: unknown, pending: boolean): string {
  const failure = record(error)
  if (failure.code === 'RECALL_BUDGET_EXHAUSTED') {
    const message = typeof failure.message === 'string' ? failure.message : ''
    const deadline = /^Evidence expansion stopped after the ([1-9][0-9]*)-minute delivery deadline for the (?:deep|forensic|background_exhaustive) budget\. Remaining leads were not examined\.$/.exec(message)
    if (deadline) return `nicht geprüft: Die Recherche hat ihre Zeitgrenze von ${deadline[1]} Minuten erreicht; für diese Mail ist keine abgeschlossene Bewertung belegt.`
    const candidates = /^Evidence expansion stopped after ([0-9]+) candidates reached the (?:deep|forensic|background_exhaustive) operation budget of ([0-9]+)\. Remaining leads were not examined\.$/.exec(message)
    if (candidates) return `nicht geprüft: Die Recherche hat mit ${candidates[1]} gesammelten Kandidaten ihre Grenze von ${candidates[2]} Kandidaten erreicht; für diese Mail ist keine abgeschlossene Bewertung belegt.`
    return 'nicht geprüft: Die Recherche hat eine Suchgrenze erreicht; für diese Mail ist keine abgeschlossene Bewertung belegt.'
  }
  if (failure.code === 'NODE_TIMEOUT') return pending
    ? 'nicht geprüft: Die Bewertung dieser Mail wurde wegen Zeitüberschreitung nicht abgeschlossen.'
    : 'nicht geprüft: Nach der Zeitüberschreitung ist für diese Mail keine abgeschlossene Bewertung belegt.'
  return 'nicht geprüft: Die Bewertung dieser Mail ist fehlgeschlagen.'
}

/** Keep the existing bounded DB metadata column distinct from the complete canonical projection. */
function persistedCoverage(coverage: Record<string, unknown>, runId: string) {
  assertSafeWorkPlannerPersistedValue(coverage, 'evidence_research.coverage')
  const buckets = Object.fromEntries(['completed', 'pending', 'blocked', 'uncovered'].map(key => {
    const bucket = record(coverage[key])
    return [key, { count: Number(bucket.count ?? 0), scopes: [] }]
  }))
  const detailCounts = Object.fromEntries([
    ...['completed', 'pending', 'blocked', 'uncovered'].map(key => {
      const scopes = record(coverage[key]).scopes
      return [key, Array.isArray(scopes) ? scopes.length : 0]
    }),
    ...['next_cursors', 'limitations', 'searched_sources', 'skipped_sources'].map(key => {
      const details = coverage[key]
      return [key, Array.isArray(details) ? details.length : 0]
    }),
  ])
  const summary = {
    schema: EVIDENCE_RESEARCH_COVERAGE_SUMMARY_SCHEMA,
    requested_goal: coverage.requested_goal,
    status: coverage.status,
    ...buckets,
    candidates: coverage.candidates,
    findings: coverage.findings,
    source_counts: Object.fromEntries(Object.keys(CANDIDATE_METADATA_SCALAR_KEYS).flatMap(key => {
      const count = record(coverage.source_counts)[key]
      return typeof count === 'number' ? [[key, count]] : []
    })),
    source_labels_available: coverage.source_labels_available === true,
    source_projection_available: false,
    empty_scope_confirmed: coverage.empty_scope_confirmed === true,
    coverage_details: { ref: `evidence_research_run:${runId}`,
      path: `/api/evidence-research/runs/${runId}`, omitted_from_stored_summary: detailCounts },
    limitations: ['Diese gespeicherte Übersicht enthält nur Summen. Die vollständigen Quellen, Lücken und Fortsetzungen stehen im aktuellen Rechercheabruf.'],
  }
  // Measure PostgreSQL's actual jsonb text representation inside the existing write, not a
  // JS serialization estimate. The unchanged constraint still validates the selected value.
  return sql`(SELECT CASE WHEN octet_length(full_coverage::text) <= 131072
    THEN full_coverage ELSE ${jsonb(summary)} END
    FROM (SELECT ${jsonb(coverage)} AS full_coverage) AS coverage_value)`
}

export function evidenceResearchScopeRevision(value: unknown): number {
  const revision = record(value)._scope_revision
  if (revision === undefined) return 0
  if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0) {
    throw new Error('EVIDENCE_RESEARCH_SCOPE_REVISION_INVALID')
  }
  return revision
}

function evidenceResearchScopedKey(key: string, revision: number): string {
  if (revision === 0) return key.slice(0, 256)
  return `scope:${revision}:${createHash('sha256').update(key).digest('hex')}`
}

function evidenceResearchMetadataForScope(
  value: unknown,
  revision: number
): Record<string, unknown> {
  const sanitized = record(value)
  return revision === 0 ? sanitized : { ...sanitized, _scope_revision: revision }
}

function currentEvidenceRevisionPredicate(
  column: 'metadata_json' | 'finding.metadata_json' | 'candidate.metadata_json' | 'evidence_research_candidate.metadata_json',
  revision: number
) {
  const typedRevision = sql.ref(column.replace('metadata_json', 'scope_revision'))
  // Old rows remain NULL after the metadata-only migration. Preserve their exact legacy
  // interpretation while new/materialized rows can use the typed revision index.
  return sql<boolean>`(${typedRevision} = ${revision} OR (${typedRevision} IS NULL AND CASE
    WHEN ${sql.ref(column)} ->> '_scope_revision' ~ '^[0-9]+$'
      THEN (${sql.ref(column)} ->> '_scope_revision')::bigint = ${revision}
    ELSE ${revision} = 0
  END))`
}

function hasCurrentEvidenceResearchCounts(run: Record<string, unknown>, revision: number): boolean {
  return run.counts_scope_revision !== null && run.counts_scope_revision !== undefined &&
    run.candidate_source_counts !== null && run.candidate_source_counts !== undefined &&
    run.finding_count !== null && run.finding_count !== undefined &&
    Number(run.counts_scope_revision) === revision
}

export function boundedEvidenceResearchText(value: unknown, maximum: number): string | null {
  if (typeof value !== 'string') return null
  const normalized = value
    .replace(/\p{Cc}+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return normalized ? normalized.slice(0, maximum) : null
}

// Kind is readable off the ref prefix without touching the database, so a failed
// lookup still tells the reader what class of evidence a citation points at.
function sourceKindFromRef(
  ref: string
): 'email_message' | 'email_attachment' | 'asset_version' | 'unknown' {
  const kind = ref.split(':')[0]
  if (kind === 'email_message' || kind === 'email_attachment' || kind === 'asset_version') {
    return kind
  }
  return 'unknown'
}

function boundedStrings(value: unknown, maximum: number, itemMaximum = 1_024): string[] {
  if (!Array.isArray(value)) return []
  return [
    ...new Set(
      value
        .filter((item): item is string => typeof item === 'string')
        .map((item) => item.trim().slice(0, itemMaximum))
        .filter(Boolean)
    ),
  ].slice(0, maximum)
}

function safeScalarRecord(
  value: unknown,
  maximum = 24
): Record<string, string | number | boolean | null> {
  return Object.fromEntries(
    Object.entries(record(value))
      .filter(([, item]) => item === null || ['string', 'number', 'boolean'].includes(typeof item))
      .slice(0, maximum)
      .map(([key, item]) => [
        key.slice(0, 96),
        typeof item === 'string' ? item.slice(0, 2_000) : item,
      ])
  ) as Record<string, string | number | boolean | null>
}

const CANDIDATE_METADATA_SCALAR_KEYS: Record<EvidenceResearchSourceKind, ReadonlySet<string>> = {
  email_message: new Set([
    'message_id',
    'thread_id',
    'thread_enumerated',
    'attachments_enumerated',
    'source_read_complete',
    'source_unavailable_reason',
    'source_account_id',
    'subject',
    'direction',
    'effective_timestamp',
    'has_attachments',
  ]),
  attachment: new Set([
    'message_id', 'thread_id', 'effective_timestamp',
    'attachment_id',
    'email_message_id',
    'filename',
    'mime_type',
    'size_bytes',
    'asset_id',
    'asset_version_id',
    'preparation_status',
    'source_unavailable_reason',
  ]),
  asset: new Set(['asset_id', 'asset_version_id', 'filename', 'content_hash']),
  document: new Set([
    'message_id', 'thread_id', 'effective_timestamp',
    'asset_id',
    'asset_version_id',
    'attachment_candidate_id',
    'filename',
    'char_count',
    'source_read_complete',
    'source_unavailable_reason',
    'coverage_status',
    'web_source', 'title', 'url', 'requested_url', 'revision', 'source_scope', 'backing_state',
    'content_hash',
  ]),
  document_segment: new Set([
    'segment_id',
    'asset_id',
    'asset_version_id',
    'attachment_candidate_id',
    'segment_index',
    'char_start',
    'char_end',
    'page_number',
    'content_hash',
    'extraction_version',
    'source_read_complete',
    'source_unavailable_reason',
  ]),
}

const FINDING_METADATA_SCALAR_KEYS = new Set([
  'thread_id',
  'message_id',
  'source_read_complete',
  'body_source',
  'read_limitation',
  'source_page_key',
  'participant_count',
  'attachment_candidate_id',
  'effective_timestamp',
  'asset_version_id',
  'segment_index',
  'page_number',
  // Citation identity. evidenceCitationLabel renders "<subject or filename> ·
  // <date>" from these; without them every citation degrades to "Source 3",
  // which a reader cannot resolve to a document (KNO-004, UI-004). All 23,264
  // findings across the 2026-07-27/28 runs carried neither, so every citation
  // fell back.
  'subject',
  'filename',
  'document_name',
  'sent_at',
  'received_at',
])

function allowlistedMetadata(
  value: unknown,
  scalarKeys: ReadonlySet<string>,
  arrayKeys: ReadonlySet<string>
): Record<string, unknown> {
  const source = record(value)
  const output: Record<string, unknown> = {}
  for (const key of scalarKeys) {
    const item = source[key]
    if (item === null || ['string', 'number', 'boolean'].includes(typeof item)) {
      output[key] = typeof item === 'string' ? item.slice(0, 2_000) : item
    }
  }
  for (const key of arrayKeys) {
    if (Array.isArray(source[key])) {
      output[key] = boundedStrings(source[key], key === 'participants' ? 32 : 64, 1_024)
    }
  }
  return output
}

export function sanitizeEvidenceResearchCandidateMetadata(
  sourceKind: EvidenceResearchSourceKind,
  value: unknown
): Record<string, unknown> {
  return allowlistedMetadata(
    value,
    CANDIDATE_METADATA_SCALAR_KEYS[sourceKind],
    new Set(sourceKind === 'email_message' ? ['participants', 'same_message_copies'] : ['evidence_refs', 'limitations'])
  )
}

export function sanitizeEvidenceResearchFindingMetadata(value: unknown): Record<string, unknown> {
  const output = allowlistedMetadata(value, FINDING_METADATA_SCALAR_KEYS, new Set())
  const source = record(value)
  const crmEntities = readStoredResearchContactObservations(source.crm_entities)
  if (crmEntities.length && source.crm_observation_contract === 'sara.research-contact-observation.v1') {
    output.crm_entities = crmEntities
    output.crm_observation_contract = source.crm_observation_contract
  }
  if (Array.isArray(source.crm_entity_rejections))
    output.crm_entity_rejections = source.crm_entity_rejections.filter((value): value is string => typeof value === 'string')
  for (const key of [
    'thread_ids',
    'message_ids',
    'supporting_finding_keys',
    'body_sources',
    'read_limitations',
  ]) {
    if (Array.isArray(source[key]))
      output[key] = [
        ...new Set(source[key].filter((item): item is string => typeof item === 'string')),
      ]
  }
  const entry = record(source.report_entry)
  if (Object.keys(entry).length) {
    if (
      !(entry.date === null || typeof entry.date === 'string') ||
      !['activity', 'service_type', 'relevance', 'classification'].every(
        (key) => typeof entry[key] === 'string'
      ) ||
      !['participants', 'topics'].every(
        (key) =>
          Array.isArray(entry[key]) && entry[key].every((item: unknown) => typeof item === 'string')
      )
    ) {
      throw new Error('Evidence research report entry has an invalid persisted shape.')
    }
    output.report_entry = Object.fromEntries(
      [
        'date',
        'participants',
        'topics',
        'activity',
        'service_type',
        'relevance',
        'classification',
      ].map((key) => [key, entry[key]])
    )
  }
  if (output.crm_entities && Buffer.byteLength(JSON.stringify(output), 'utf8') > 32_000) {
    delete output.crm_entities
    output.crm_entity_rejections = [...new Set([
      ...(Array.isArray(output.crm_entity_rejections) ? output.crm_entity_rejections : []),
      'crm_entities_budget_exceeded',
    ])]
  }
  // The existing V1 metadata column has a real 32 KiB boundary. Fail visibly;
  // cutting a report entry or its provenance would invent complete coverage.
  if (Buffer.byteLength(JSON.stringify(output), 'utf8') > 32_000)
    throw new Error(
      'Evidence report entry exceeds the existing metadata size; split the source evaluation batch.'
    )
  return output
}

function safeCheckpoint(value: unknown): Record<string, unknown> {
  const source = record(value)
  const output: Record<string, unknown> = safeScalarRecord(source)
  for (const key of ['cursor', 'segment_cursor']) {
    if (source[key] && typeof source[key] === 'object' && !Array.isArray(source[key])) {
      output[key] = safeScalarRecord(source[key], 12)
    }
  }
  for (const key of ['waiting_asset_version_ids', 'active_partition_keys']) {
    if (Array.isArray(source[key])) output[key] = boundedStrings(source[key], 64, 256)
  }
  return output
}

export function stableEvidenceResearchKey(prefix: string, ...parts: unknown[]): string {
  return `${prefix}:${createHash('sha256')
    .update(parts.map((part) => String(part ?? '')).join('\0'))
    .digest('hex')}`
}

export function projectEvidenceResearchStatus(status: WorkPlannerRunStatus): {
  status:
    | 'queued'
    | 'running'
    | 'waiting_for_user'
    | 'completed'
    | 'completed_with_warnings'
    | 'failed'
    | 'cancelled'
  coverage_status: 'not_started' | 'in_progress' | 'complete' | 'partial' | 'blocked'
  terminal: boolean
} {
  if (status === 'completed') {
    return { status: 'completed', coverage_status: 'complete', terminal: true }
  }
  if (status === 'partial') {
    return { status: 'completed_with_warnings', coverage_status: 'partial', terminal: true }
  }
  if (status === 'failed' || status === 'timed_out') {
    return { status: 'failed', coverage_status: 'blocked', terminal: true }
  }
  if (status === 'cancelled') {
    return { status: 'cancelled', coverage_status: 'partial', terminal: true }
  }
  if (status === 'waiting_for_user') {
    return { status: 'waiting_for_user', coverage_status: 'blocked', terminal: false }
  }
  if (status === 'queued' || status === 'planning') {
    return { status: 'queued', coverage_status: 'not_started', terminal: false }
  }
  return { status: 'running', coverage_status: 'in_progress', terminal: false }
}

function completeCoverageStrings(value: unknown): string[] {
  return Array.isArray(value) ? [...new Set(value.filter((item): item is string => typeof item === 'string' && Boolean(item.trim())))] : []
}

function coverageBuckets(input: {
  status: string
  completedCount?: number
  pendingCount?: number
  blockedCount?: number
  uncoveredCount?: number
  completedScopes?: string[]
  pendingScopes?: string[]
  blockedScopes?: string[]
  uncoveredScopes?: string[]
}) {
  return {
    completed: {
      count: input.completedCount ?? 0,
      scopes: completeCoverageStrings(input.completedScopes),
    },
    pending: {
      count: input.pendingCount ?? 0,
      scopes: completeCoverageStrings(input.pendingScopes),
    },
    blocked: {
      count: input.blockedCount ?? 0,
      scopes: completeCoverageStrings(input.blockedScopes),
    },
    uncovered: {
      count: input.uncoveredCount ?? 0,
      scopes: completeCoverageStrings(input.uncoveredScopes),
    },
    status: input.status,
  }
}

export interface EvidenceResearchCoverageProjection {
  requested_goal: EvidenceResearchCoverageGoal
  status: 'not_started' | 'in_progress' | 'complete' | 'partial' | 'blocked'
  completed: { count: number; scopes: string[] }
  pending: { count: number; scopes: string[] }
  blocked: { count: number; scopes: string[] }
  uncovered: { count: number; scopes: string[] }
  next_cursors: Array<{ node_key: string; checkpoint: Record<string, unknown> }>
  limitations?: string[]
  source_labels_available?: boolean
  source_projection_available?: boolean
  empty_scope_confirmed?: boolean
  searched_sources?: Array<{ source: string; source_ref: string; detail: string }>
  skipped_sources?: Array<{ source: string; source_ref: string; reason: string }>
}

/** Pure presentation of the canonical coverage; never schedules/reconciles research on read. */
export function evidenceResearchReadableStatus(run: {
  workplanner_metrics_ref?: string
  workplanner_liveness?: unknown
  status?: string
  coverage_json?: unknown
  result_json?: unknown
  interim_result_json?: unknown
}) {
  const coverage = record(run.coverage_json)
  const searched = Array.isArray(coverage.searched_sources) ? coverage.searched_sources : []
  const skipped = Array.isArray(coverage.skipped_sources) ? coverage.skipped_sources : []
  const finished = ['completed', 'completed_with_warnings', 'failed', 'cancelled'].includes(run.status ?? '')
  // Running progress is newer than a retained final/result snapshot. At the end,
  // the canonical result owns the final counters. Never expose the raw ID ledger.
  const snapshots = finished
    ? [record(run.result_json), record(run.interim_result_json)]
    : [record(run.interim_result_json), record(run.result_json)]
  const reviewSnapshot = snapshots.find(snapshot => Object.hasOwn(snapshot, 'source_review'))
  const review = record(reviewSnapshot?.source_review)
  const reviewBucket = (value: unknown) => {
    const bucket = record(value)
    const count = (key: string): number | null =>
      Number.isSafeInteger(bucket[key]) && Number(bucket[key]) >= 0 ? Number(bucket[key]) : null
    return { discovered: count('discovered'), reviewed: count('reviewed'),
      pending: count('pending'), unavailable: count('unavailable') }
  }
  const sourceReview = reviewSnapshot ? {
    threads: reviewBucket(review.threads),
    mails: reviewBucket(review.mails),
    attachments: reviewBucket(review.attachments),
    total_scope_known: typeof review.total_scope_known === 'boolean' ? review.total_scope_known : null,
  } : null
  const sourceReviewComplete = !sourceReview || (sourceReview.total_scope_known === true &&
    [sourceReview.threads, sourceReview.mails, sourceReview.attachments].every(bucket =>
      bucket.pending === 0 && bucket.unavailable === 0 && bucket.reviewed !== null &&
      bucket.reviewed === bucket.discovered))
  const empty = record(run.result_json).empty_results_confirmed === true
  const complete = ['completed', 'completed_with_warnings'].includes(run.status ?? '') &&
    coverage.status === 'complete' && coverage.source_labels_available === true &&
    coverage.source_projection_available === true && Number(record(coverage.pending).count) === 0 &&
    Number(record(coverage.blocked).count) === 0 && Number(record(coverage.uncovered).count) === 0 &&
    sourceReviewComplete
  return {
    ...(Array.isArray(run.workplanner_liveness) ? { workplanner_liveness: run.workplanner_liveness,
      workplanner_metrics_ref: run.workplanner_metrics_ref ?? null } : {}),
    ...(sourceReview ? {
      source_review: sourceReview,
      source_review_summary: [
        ...(['threads', 'mails', 'attachments'] as const).map((key) => {
          const bucket = sourceReview[key]
          const label = { threads: 'Verläufe', mails: 'Mails', attachments: 'Anhänge' }[key]
          return `${label}: ${bucket.reviewed ?? 'unbekannt'} geprüft, ${bucket.pending ?? 'unbekannt'} noch nicht vollständig geprüft, ${bucket.unavailable ?? 'unbekannt'} nicht verfügbar`
        }),
        sourceReview.total_scope_known === true
          ? 'Der Gesamtumfang ist bekannt.'
          : 'Der Gesamtumfang ist noch nicht bekannt; die Zähler beziehen sich auf die bisher erfassten Quellen.',
      ].join(' · '),
    } : {}),
    status_label: run.status === 'completed_with_warnings' ? 'abgeschlossen, mit Lücken'
      : run.status === 'completed' ? complete ? 'abgeschlossen' : 'abgeschlossen, mit Lücken'
        : run.status === 'running' ? 'läuft'
          : run.status === 'queued' ? 'wartet auf den Start'
            : run.status === 'waiting_for_user' ? 'wartet auf deine Antwort'
              : run.status === 'cancelled' ? 'abgebrochen'
                : run.status === 'failed' ? 'fehlgeschlagen' : 'Stand nicht verlässlich verfügbar',
    searched_sources: [...new Set(searched.flatMap(value => {
      const source = record(value).source
      return typeof source === 'string' ? [source] : []
    }))],
    // Keep source identities stable while exposing the scope of their query progress.
    searched_source_details: searched.flatMap(value => {
      const entry = record(value)
      if (typeof entry.source !== 'string') return []
      return [{
        source: entry.source,
        source_ref: typeof entry.source_ref === 'string' ? entry.source_ref : null,
        query_progress: typeof entry.detail === 'string' ? entry.detail : 'Der Stand der Suchabfrage ist für diese Quelle nicht belegt.',
        coverage_scope: complete
          ? 'Der dokumentierte angefragte Suchbereich ist abgearbeitet; das belegt keine vollständige Prüfung des gesamten Quelleninhalts oder aller Anhänge.'
          : 'Eine vollständige Prüfung dieser Quelle einschließlich aller Anhänge ist nicht belegt.',
      }]
    }),
    skipped_sources: [...new Map(skipped.flatMap(value => {
      const entry = record(value)
      return typeof entry.source === 'string' && typeof entry.reason === 'string'
        ? [[`${typeof entry.source_ref === 'string' ? entry.source_ref : entry.source}\0${entry.reason}`,
            { source: entry.source, reason: entry.reason, ...(typeof entry.source_ref === 'string' ? { source_ref: entry.source_ref } : {}) }] as const] : []
    })).values()],
    next_step: run.status === 'waiting_for_user' ? 'Beantworte die offene Rückfrage, damit die Recherche weitergehen kann.'
      : run.status === 'cancelled' ? 'Die Recherche ist abgebrochen; es läuft keine weitere Suche.'
      : run.status === 'failed' ? 'Die Recherche wurde wegen eines Fehlers gestoppt. Prüfe die genannten Lücken, bevor du sie neu startest.'
      : finished ? empty ? 'Im durchsuchten Bereich wurde nichts gefunden; es läuft keine weitere Recherche.'
        : skipped.length ? 'Die Recherche ist mit den genannten Lücken beendet; es läuft keine weitere Suche.'
          : 'Die Recherche ist beendet; es läuft keine weitere Suche.'
        : run.status === 'queued' ? 'Die Recherche wartet auf ihren Start; die Quellen sind noch nicht fertig durchsucht.'
          : run.status === 'running' ? 'Die Recherche läuft noch; die verbleibenden Quellen werden im Hintergrund durchsucht.'
            : 'Der aktuelle Recherchestand ist nicht verlässlich verfügbar; ein laufender Suchvorgang ist nicht bestätigt.',
    source_coverage_complete: complete,
    coverage_summary: complete ? 'Der dokumentierte Suchumfang ist vollständig abgearbeitet.'
      : 'Die vollständige Abdeckung ist nicht belegt; der Abschluss einzelner Suchzweige bedeutet nicht, dass alle relevanten Quellen durchsucht wurden.',
    limitations: completeCoverageStrings(coverage.limitations),
  }
}

/**
 * The one line the user reads while a research run is working.
 *
 * It used to be one of two fixed strings, so a 27-minute run showed "Evidence
 * research is continuing" throughout and was indistinguishable from a hung one —
 * while the counts and coverage below were already computed and discarded. State
 * the operation is allowed to keep to itself is state the user cannot act on.
 *
 * Bounded to the 160 characters the card renders, most specific fact first.
 */
export function evidenceResearchProgressLabel(input: {
  coverageStatus: string
  counts: { candidates: number; findings: number; source_counts: Record<string, number> }
  coverage: { completed: { count: number }; pending: { count: number }; blocked: { count: number } }
}): string {
  const { counts, coverage } = input
  const scopesTotal = coverage.completed.count + coverage.pending.count + coverage.blocked.count
  const parts: string[] = []

  if (input.coverageStatus === 'complete') {
    parts.push('Evidence coverage complete')
  } else if (scopesTotal > 0) {
    parts.push(`Searching ${coverage.completed.count} of ${scopesTotal} sources`)
  } else {
    parts.push('Planning evidence research')
  }

  if (counts.candidates > 0) {
    parts.push(`${counts.candidates.toLocaleString('en-US')} candidates`)
  }
  if (counts.findings > 0) {
    parts.push(`${counts.findings.toLocaleString('en-US')} findings`)
  }
  const documents = counts.source_counts.document ?? 0
  if (documents > 0) parts.push(`${documents.toLocaleString('en-US')} documents`)
  // Blocked scopes are the part a user most needs to see, so never drop them.
  if (coverage.blocked.count > 0) parts.push(`${coverage.blocked.count} blocked`)

  return parts.join(' · ').slice(0, 160)
}

export function evidenceResearchProgressDisplay(input: {
  coverageStatus: string
  counts: { candidates: number; findings: number; source_counts: Record<string, number> }
  coverage: { completed: { count: number }; pending: { count: number }; blocked: { count: number } }
}) {
  const total =
    input.coverage.completed.count + input.coverage.pending.count + input.coverage.blocked.count
  return {
    progress_label: evidenceResearchProgressLabel(input),
    progress_label_key: 'chat.research.progress.coverage',
    progress_label_params: {
      coverageStatus: input.coverageStatus,
      completed: input.coverage.completed.count,
      total,
      candidates: input.counts.candidates,
      findings: input.counts.findings,
      documents: input.counts.source_counts.document ?? 0,
      blocked: input.coverage.blocked.count,
    },
  } as const
}

export function workPlannerEvidenceResearchProgressDisplay(status: WorkPlannerRunStatus) {
  return {
    progress_label: `Evidence research ${status.replaceAll('_', ' ')}`,
    progress_label_key: 'chat.research.progress.workPlannerStatus',
    progress_label_params: { status },
  } as const
}

export function evidenceResearchResultReadyDisplay() {
  return {
    progress_label: 'Evidence research result is ready',
    progress_label_key: 'chat.research.progress.resultReady',
    progress_label_params: {},
  } as const
}

export function evidenceResearchInterimOutput<Payload extends Record<string, unknown>>(
  persistedPayload: Payload,
  display: ReturnType<typeof evidenceResearchProgressDisplay>
): Payload & ReturnType<typeof evidenceResearchProgressDisplay> {
  return { ...persistedPayload, ...display }
}

/** Only source-local registration defects are report gaps; authorization/DB errors still fail closed. */
function isReportEmailSourceGap(error: unknown): boolean {
  return (error instanceof Error && error.message === 'EMAIL_SOURCE_UNAVAILABLE') ||
    (error instanceof EmailMessageSemanticSourceAdapterError &&
      error.code === 'EMAIL_MESSAGE_DISCOVERY_CANDIDATE_INVALID')
}

/** Isolate an unavailable canonical source without hiding authorization or database errors. */
export async function registerResolvableReportEmailRefs(
  refs: string[], register: (refs: string[]) => Promise<unknown>
): Promise<string[]> {
  try { await register(refs); return [] } catch (error) {
    if (!isReportEmailSourceGap(error)) throw error
  }
  const unavailable: string[] = []
  for (const ref of refs) {
    try { await register([ref]) } catch (error) {
      if (!isReportEmailSourceGap(error)) throw error
      unavailable.push(ref)
    }
  }
  return unavailable
}

export class EvidenceResearchStore {
  constructor(private readonly db: Kysely<Database> = getDatabase()) {}

  /**
   * Mirrors one admitted narration into the canonical chat runtime inbox when
   * the Evidence Research run still owns a live background chat turn.
   *
   * The entire causal chain is resolved from durable server-side rows under
   * the caller's tenant context. Any absent or inconsistent link is a no-op;
   * no identifier supplied by a client is accepted as authority.
   */
  private async mirrorBackgroundChatProgress(input: {
    tenantId: string
    runId: string
    nodeId: string
    label: string
    detail?: string | null
  }): Promise<void> {
    const nodeId = input.nodeId.trim()
    if (!nodeId) return

    await this.db.transaction().execute(async (transaction) => {
      const lockIdentity = `evidence-research-chat-progress:${input.tenantId}:${input.runId}:${nodeId}`
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${lockIdentity}, 0))`.execute(
        transaction
      )

      const correlation = await agentSessionRepository.getBrokerBackgroundProgressCorrelation({ tenantId: input.tenantId, trx: transaction as never }, { runId: input.runId })

      if (!correlation?.session_id || !correlation.origin_run_id || !correlation.thread_id) return

      const dedupeKey =
        `chat.progress:workplanner_runtime:${correlation.origin_run_id}:` +
        `${input.runId}:${nodeId}`
      const existing = await (transaction as any)
        .selectFrom('agent_session_pending_event')
        .select('id')
        .where('tenant_id', '=', input.tenantId)
        .where('session_id', '=', correlation.session_id)
        .where('dedupe_key', '=', dedupeKey)
        // Processed events still prove that this material node was mirrored.
        .executeTakeFirst()
      if (existing) return

      await (transaction as any)
        .insertInto('agent_session_progress_event')
        .values({
          id: randomUUID(),
          session_id: correlation.session_id,
          tenant_id: input.tenantId,
          event_type: 'chat.progress',
          dedupe_key: dedupeKey,
          merge_key: 'chat.progress',
          event_payload: {
            thread_id: correlation.thread_id,
            session_id: correlation.session_id,
            run_id: correlation.origin_run_id,
            step_index: 0,
            tool_name: 'workplanner_runtime',
            presentation_scope: 'primary',
            label: input.label,
            detail: input.detail ?? null,
            phase: 'started',
            status: 'running',
            error: null,
            progress_key: 'chat.research.progress.coverage',
          },
          created_at: new Date(),
          processed_at: null,
        })
        .onConflict((conflict: any) => conflict.columns(['tenant_id', 'session_id', 'dedupe_key']).doNothing())
        .execute()
    })
  }

  private async withActiveLease<T>(
    tenantId: string,
    fence: EvidenceResearchWriteFence,
    write: (transaction: Kysely<Database>) => Promise<T>,
    expectedResearchRunId?: string
  ): Promise<T> {
    return this.db.transaction().execute(async (transaction) => {
      const plannerRun = await (transaction as any)
        .selectFrom('workplanner_run')
        .select(['id', 'status'])
        .where('tenant_id', '=', tenantId)
        .where('id', '=', fence.workPlannerRunId)
        .forUpdate()
        .executeTakeFirst()
      if (
        !plannerRun ||
        !EVIDENCE_RESEARCH_WRITE_ALLOWED_PLANNER_STATUSES.has(
          plannerRun.status as WorkPlannerRunStatus
        )
      ) {
        throw new Error('EVIDENCE_RESEARCH_NODE_LEASE_LOST')
      }

      const active = await (transaction as any)
        .selectFrom('workplanner_node')
        .select('id')
        .where('tenant_id', '=', tenantId)
        .where('run_id', '=', fence.workPlannerRunId)
        .where('id', '=', fence.nodeId)
        .where('status', 'in', ['running', 'dispatched'])
        .where('lease_owner', '=', fence.leaseOwner)
        .where('lease_generation', '=', fence.leaseGeneration)
        .where('lease_until', '>', sql<Date>`clock_timestamp()`)
        .forUpdate()
        .executeTakeFirst()
      if (!active) {
        throw new Error('EVIDENCE_RESEARCH_NODE_LEASE_LOST')
      }
      const researchRunId = expectedResearchRunId ?? fence.researchRunId
      if (researchRunId) {
        if (fence.researchRunId && fence.researchRunId !== researchRunId) {
          throw new Error('EVIDENCE_RESEARCH_NODE_LEASE_LOST')
        }
        const researchRun = await (transaction as any)
          .selectFrom('evidence_research_run')
          .select(['id', 'workplanner_run_id', 'input_json', 'counts_scope_revision', 'candidate_source_counts', 'finding_count'])
          .where('tenant_id', '=', tenantId)
          .where('id', '=', researchRunId)
          .forUpdate()
          .executeTakeFirst()
        const activeRevision = evidenceResearchScopeRevision(researchRun?.input_json)
        if (
          !researchRun ||
          researchRun.workplanner_run_id !== fence.workPlannerRunId ||
          activeRevision !== (fence.scopeRevision ?? 0)
        ) {
          throw new Error('EVIDENCE_RESEARCH_NODE_LEASE_LOST')
        }
        if (!hasCurrentEvidenceResearchCounts(researchRun, activeRevision)) {
          // Initialize before the material statement while the existing run fence is held.
          // An AFTER-row recount could see later rows of one bulk statement and double count.
          const counts = await this.countScopeRows(transaction, tenantId, researchRunId, activeRevision)
          await (transaction as any).updateTable('evidence_research_run').set({
            counts_scope_revision: activeRevision,
            candidate_source_counts: jsonb(counts.source_counts),
            finding_count: counts.findings,
          }).where('tenant_id', '=', tenantId).where('id', '=', researchRunId).execute()
        }
      } else if ((fence.scopeRevision ?? 0) !== 0) {
        throw new Error('EVIDENCE_RESEARCH_NODE_LEASE_LOST')
      }
      return write(transaction)
    })
  }

  async upsertCandidates(input: {
    tenantId: string
    runId: string
    fence: EvidenceResearchWriteFence
    candidates: EvidenceResearchCandidateInput[]
  }): Promise<EvidenceResearchCandidateSnapshot[]> {
    return this.withActiveLease(
      input.tenantId,
      input.fence,
      async (transaction) => {
        const snapshots: EvidenceResearchCandidateSnapshot[] = []
        const revision = input.fence.scopeRevision ?? 0
        // Parallel frontier partitions often rediscover the same records. Always
        // acquire candidate-row locks in one deterministic order so overlapping
        // upserts cannot deadlock by visiting the same keys in opposite orders.
        for (const candidate of [...input.candidates].sort((left, right) =>
          left.candidate_key.localeCompare(right.candidate_key)
        )) {
          const row = await (transaction as any)
            .insertInto('evidence_research_candidate')
            .values({
              tenant_id: input.tenantId,
              run_id: input.runId,
              scope_revision: revision,
              candidate_key: evidenceResearchScopedKey(candidate.candidate_key, revision),
              source_kind: candidate.source_kind,
              source_ref: candidate.source_ref.slice(0, 1_024),
              partition_key: candidate.partition_key?.slice(0, 256) ?? null,
              ordinal: candidate.ordinal ?? null,
              metadata_json: jsonb(
                evidenceResearchMetadataForScope(
                  sanitizeEvidenceResearchCandidateMetadata(
                    candidate.source_kind,
                    candidate.metadata
                  ),
                  revision
                )
              ),
            })
            .onConflict((conflict: any) =>
              conflict.columns(['tenant_id', 'run_id', 'candidate_key']).doUpdateSet({
                scope_revision: revision,
                source_ref: candidate.source_ref.slice(0, 1_024),
                partition_key: candidate.partition_key?.slice(0, 256) ?? null,
                ordinal: candidate.ordinal ?? null,
                metadata_json: sql`${jsonb(
                  evidenceResearchMetadataForScope(
                    sanitizeEvidenceResearchCandidateMetadata(candidate.source_kind, candidate.metadata), revision
                  )
                )} || CASE WHEN evidence_research_candidate.source_ref = ${candidate.source_ref.slice(0, 1_024)}
                  AND ${currentEvidenceRevisionPredicate('evidence_research_candidate.metadata_json', revision)}
                  THEN (SELECT COALESCE(jsonb_object_agg(key, value), '{}'::jsonb)
                    FROM jsonb_each(evidence_research_candidate.metadata_json)
                    WHERE key IN ('evidence_evaluation_completed', 'thread_enumerated', 'attachments_enumerated', 'source_read_complete', 'source_unavailable_reason'))
                  ELSE '{}'::jsonb END`,
              })
            )
            .returningAll()
            .executeTakeFirstOrThrow()
          snapshots.push({
            id: row.id,
            candidate_key: row.candidate_key,
            source_kind: row.source_kind,
            source_ref: row.source_ref,
            partition_key: row.partition_key,
            ordinal: row.ordinal,
            metadata: record(row.metadata_json),
          })
        }
        return snapshots
      },
      input.runId
    )
  }

  async upsertFindings(input: {
    tenantId: string
    runId: string
    fence: EvidenceResearchWriteFence
    findings: EvidenceResearchFindingInput[]
    evaluatedCandidates?: Array<{ id: string; source_ref: string }>
    sourceRead?: {
      candidateId: string
      sourceRef: string
      complete: boolean
      unavailableReason: string | null
      checkpoint: Record<string, unknown>
    }
    sourceReads?: Array<{
      candidateId: string
      sourceRef: string
      complete: boolean
      unavailableReason: string | null
      checkpoint: Record<string, unknown>
    }>
  }): Promise<number> {
    const persisted = await this.withActiveLease(
      input.tenantId,
      input.fence,
      async (transaction) => {
        let persisted = 0
        const revision = input.fence.scopeRevision ?? 0
        for (const finding of [...input.findings].sort((left, right) =>
          left.finding_key.localeCompare(right.finding_key)
        )) {
          const row = await (transaction as any)
            .insertInto('evidence_research_finding')
            .values({
              tenant_id: input.tenantId,
              run_id: input.runId,
              scope_revision: revision,
              candidate_id: finding.candidate_id ?? null,
              finding_key: evidenceResearchScopedKey(finding.finding_key, revision),
              finding_kind: finding.finding_kind,
              claim_status: finding.claim_status ?? null,
              summary_text: boundedEvidenceResearchText(finding.summary_text, 4_000),
              source_refs_json: jsonb(boundedStrings(finding.source_refs, 64)),
              metadata_json: jsonb(
                evidenceResearchMetadataForScope(
                  sanitizeEvidenceResearchFindingMetadata(finding.metadata),
                  revision
                )
              ),
            })
            .onConflict((conflict: any) =>
              conflict.columns(['tenant_id', 'run_id', 'finding_key']).doUpdateSet({
                scope_revision: revision,
                candidate_id: finding.candidate_id ?? null,
                finding_kind: finding.finding_kind,
                claim_status: finding.claim_status ?? null,
                summary_text: boundedEvidenceResearchText(finding.summary_text, 4_000),
                source_refs_json: jsonb(boundedStrings(finding.source_refs, 64)),
                metadata_json: jsonb(
                  evidenceResearchMetadataForScope(
                    sanitizeEvidenceResearchFindingMetadata(finding.metadata),
                    revision
                  )
                ),
              })
            )
            .returning('id')
            .executeTakeFirst()
          if (row) persisted += 1
        }
        if (input.evaluatedCandidates !== undefined) {
          assertSafeWorkPlannerPersistedValue(input.evaluatedCandidates, 'evidence_evaluation.reviewed_candidates')
          if (input.evaluatedCandidates.length) {
            // Cross-partition rediscovery must not turn a successfully reviewed
            // mail back into an unchecked one. No semantic fact is invented.
            await (transaction as any).updateTable('evidence_research_candidate').set({
              metadata_json: sql`COALESCE(metadata_json, '{}'::jsonb) || '{"evidence_evaluation_completed":true}'::jsonb`,
            }).where('tenant_id', '=', input.tenantId).where('run_id', '=', input.runId)
              .where((eb: any) => eb.or(input.evaluatedCandidates!.map(candidate => eb.and([
                eb('id', '=', candidate.id), eb('source_ref', '=', candidate.source_ref),
              ]))))
              .where(currentEvidenceRevisionPredicate('metadata_json', revision), '=', true).execute()
          }
          // The existing active-lease transaction owns facts and the review receipt.
          // Cursor advancement stays at the original end, after frontier work.
          // Valid zero-findings results commit too; invalid model contracts never reach this call.
          await (transaction as any)
            .updateTable('workplanner_node')
            .set({
              checkpoint_json: sql`COALESCE(checkpoint_json, '{}'::jsonb) || ${jsonb({
                evaluation_pending_mail_candidate_ids: [],
              })}`,
            })
            .where('tenant_id', '=', input.tenantId)
            .where('run_id', '=', input.fence.workPlannerRunId)
            .where('id', '=', input.fence.nodeId)
            .execute()
        }
        const sourceReads = input.sourceReads ?? (input.sourceRead ? [input.sourceRead] : [])
        for (const receipt of sourceReads) {
          assertSafeWorkPlannerPersistedValue(
            receipt.checkpoint,
            'evidence_evaluation.source_checkpoint'
          )
          await (transaction as any)
            .updateTable('evidence_research_candidate')
            .set({
              metadata_json: sql`metadata_json || ${jsonb({
                source_read_complete: receipt.complete,
                source_unavailable_reason: receipt.unavailableReason,
              })}`,
            })
            .where('tenant_id', '=', input.tenantId)
            .where('run_id', '=', input.runId)
            .where('id', '=', receipt.candidateId)
            .where('source_ref', '=', receipt.sourceRef)
            .where(currentEvidenceRevisionPredicate('metadata_json', revision), '=', true)
            .execute()
        }
        const lastRead = sourceReads.at(-1)
        if (lastRead) {
          // Commit the batch and its next position once under the same lease.
          // A lost worker resumes unread work without repeating this batch.
          await (transaction as any)
            .updateTable('workplanner_node')
            .set({ checkpoint_json: jsonb(lastRead.checkpoint) })
            .where('tenant_id', '=', input.tenantId)
            .where('run_id', '=', input.fence.workPlannerRunId)
            .where('id', '=', input.fence.nodeId)
            .execute()
        }
        return persisted
      },
      input.runId
    )
    if (input.findings.some(finding => readStoredResearchContactObservations(finding.metadata?.crm_entities).length)) {
      // The worker lease transaction is finished before source preparation or CRM writes begin.
      try {
        const { capturePersistedResearchContacts } = await import('../services/contacts/auto-create/ResearchAutoContactRuntime')
        await capturePersistedResearchContacts(this.db, { tenantId: input.tenantId, runId: input.runId,
          findingKeys: input.findings.map(finding => evidenceResearchScopedKey(finding.finding_key, input.fence.scopeRevision ?? 0)) })
      } catch (error) {
        console.warn('[research] Optional CRM capture failed after findings persisted', {
          runId: input.runId, code: 'RESEARCH_CRM_CAPTURE_FAILED', error: error instanceof Error ? error.name : 'UnknownError' })
      }
    }
    return persisted
  }

  private async currentScopeRevision(tenantId: string, runId: string): Promise<number> {
    const run = await (this.db as any)
      .selectFrom('evidence_research_run')
      .select('input_json')
      .where('tenant_id', '=', tenantId)
      .where('id', '=', runId)
      .executeTakeFirst()
    if (!run) throw new Error('EVIDENCE_RESEARCH_RUN_NOT_FOUND')
    return evidenceResearchScopeRevision(run.input_json)
  }

  /** Current-revision persisted total, independent of pagination/restarts or other partitions. */
  async countPartitionEmailCandidates(tenantId: string, runId: string, partitionKey: string): Promise<number> {
    const revision = await this.currentScopeRevision(tenantId, runId)
    const row = await (this.db as any).selectFrom('evidence_research_candidate')
      .select(sql<number>`count(*)::int`.as('count'))
      .where('tenant_id', '=', tenantId).where('run_id', '=', runId)
      .where('partition_key', '=', partitionKey).where('source_kind', '=', 'email_message')
      .where(currentEvidenceRevisionPredicate('metadata_json', revision), '=', true).executeTakeFirst()
    return Number(row?.count ?? 0)
  }

  async listCandidates(input: {
    tenantId: string
    runId: string
    partitionKey?: string | null
    sourceKinds?: EvidenceResearchSourceKind[]
    afterCandidateKey?: string | null
    pendingSourceReads?: boolean
    pendingThreadExpansion?: boolean
    priorityTerms?: string[]
    sourceCandidateKey?: string | null
    sourceCandidateId?: string | null
    evaluationShard?: number | null
    limit?: number
  }): Promise<EvidenceResearchCandidateSnapshot[]> {
    const revision = await this.currentScopeRevision(input.tenantId, input.runId)
    let query = (this.db as any)
      .selectFrom('evidence_research_candidate')
      .select(['id', 'candidate_key', 'source_kind', 'source_ref', 'partition_key', 'ordinal', 'metadata_json'])
      .where('tenant_id', '=', input.tenantId)
      .where('run_id', '=', input.runId)
      .where(currentEvidenceRevisionPredicate('metadata_json', revision), '=', true)
    if (input.partitionKey !== undefined) {
      query =
        input.partitionKey === null
          ? query.where('partition_key', 'is', null)
          : query.where('partition_key', '=', input.partitionKey)
    }
    if (input.sourceKinds?.length) query = query.where('source_kind', 'in', input.sourceKinds)
    if (input.sourceCandidateKey) {
      query = query.where('candidate_key', '=', input.sourceCandidateKey)
    } else if (input.sourceCandidateId) {
      query = query.where('id', '=', input.sourceCandidateId)
    } else if (input.pendingSourceReads || input.pendingThreadExpansion) {
      // Read receipts, rather than a lexicographic high-water mark, own this
      // worklist. Rediscovery and late inserts may sort behind any old cursor.
      let ranked = query
      if (input.priorityTerms?.length) {
        // Vocabulary comes from the existing model plan. Include reviewed
        // members, so a thread keeps its rank after its matching mail is read.
        const score = sql<number>`(SELECT count(*) FROM unnest(${input.priorityTerms}::text[]) AS term(value)
          WHERE strpos(lower(COALESCE(metadata_json->>'subject', '') || ' ' ||
            COALESCE((metadata_json->'participants')::text, '')), lower(term.value)) > 0)`
        ranked = ranked.select(sql`max(${score}) OVER (PARTITION BY
          COALESCE(NULLIF(metadata_json->>'thread_id', ''), source_ref))`.as('evaluation_thread_rank'))
      }
      if (input.pendingThreadExpansion) {
        // One pending representative per actual thread, before the batch limit.
        // Already enumerated members cannot hide a newly discovered reply.
        ranked = ranked.select(sql`row_number() OVER (PARTITION BY
          COALESCE(NULLIF(metadata_json->>'thread_id', ''), source_ref)
          ORDER BY (COALESCE(metadata_json->>'thread_enumerated', 'false') = 'true') ASC,
            candidate_key ASC)`.as('evaluation_thread_member'))
      }
      if (input.priorityTerms?.length || input.pendingThreadExpansion) {
        query = (this.db as any).selectFrom(ranked.as('candidate_thread_order')).selectAll()
      }
      if (input.priorityTerms?.length) query = query.orderBy('evaluation_thread_rank', 'desc')
      query = input.pendingThreadExpansion
        ? query.where('evaluation_thread_member', '=', 1)
            .where(sql<boolean>`COALESCE(metadata_json->>'thread_enumerated', 'false') <> 'true'`)
        : query
            .where(sql<boolean>`COALESCE(metadata_json->>'source_read_complete', 'false') <> 'true'`)
            .where(sql<boolean>`NULLIF(metadata_json->>'source_unavailable_reason', '') IS NULL`)
      if (input.evaluationShard === 0 || input.evaluationShard === 1) {
        query = query.where(sql<boolean>`mod(('x' || substr(md5(
          COALESCE(NULLIF(metadata_json->>'thread_id', ''), source_ref)), 1, 8))::bit(32)::bigint, 2) = ${input.evaluationShard}`)
      }
      query = query
        .orderBy(sql`COALESCE(NULLIF(metadata_json->>'thread_id', ''), source_ref)`, 'asc')
        .orderBy(sql`metadata_json->>'effective_timestamp'`, 'asc')
    } else if (input.afterCandidateKey) {
      query = query.where('candidate_key', '>', input.afterCandidateKey)
    }
    const rows = await query
      .orderBy('candidate_key', 'asc')
      .limit(Math.min(Math.max(Math.floor(input.limit ?? 100), 1), 500))
      .execute()
    return rows.map((row: any) => ({
      id: row.id,
      candidate_key: row.candidate_key,
      source_kind: row.source_kind,
      source_ref: row.source_ref,
      partition_key: row.partition_key,
      ordinal: row.ordinal,
      metadata: record(row.metadata_json),
    }))
  }

  async listUnexpandedThreads(input: {
    tenantId: string
    runId: string
    partitionKey: string
    priorityTerms?: string[]
  }) {
    const candidates = await this.listCandidates({
      ...input,
      sourceKinds: ['email_message'],
      pendingThreadExpansion: true,
      limit: 50,
    })
    return candidates
  }

  async markSourceReadState(input: {
    tenantId: string
    runId: string
    fence: EvidenceResearchWriteFence
    candidateIds: string[]
    metadata: {
      thread_enumerated?: boolean
      attachments_enumerated?: boolean
      source_read_complete?: boolean
      source_unavailable_reason?: string | null
    }
  }) {
    if (!input.candidateIds.length) return
    await this.withActiveLease(
      input.tenantId,
      input.fence,
      async (transaction) => {
        await (transaction as any)
          .updateTable('evidence_research_candidate')
          .set({ metadata_json: sql`metadata_json || ${jsonb(input.metadata)}` })
          .where('tenant_id', '=', input.tenantId)
          .where('run_id', '=', input.runId)
          .where('id', 'in', input.candidateIds)
          .where(
            currentEvidenceRevisionPredicate('metadata_json', input.fence.scopeRevision ?? 0),
            '=',
            true
          )
          .execute()
      },
      input.runId
    )
  }

  async sourceReviewProgress(tenantId: string, runId: string) {
    const revision = await this.currentScopeRevision(tenantId, runId)
    const rows = await (this.db as any)
      .selectFrom('evidence_research_candidate')
      .select(['id', 'source_ref', 'source_kind', 'metadata_json'])
      .where('tenant_id', '=', tenantId)
      .where('run_id', '=', runId)
      .where(currentEvidenceRevisionPredicate('metadata_json', revision), '=', true)
      .execute()
    const candidates = rows.map((row: any) => ({ ...row, metadata: record(row.metadata_json) }))
    const mails = candidates.filter((row: any) => row.source_kind === 'email_message')
    const attachments = candidates.filter((row: any) => row.source_kind === 'attachment')
    const documents = candidates.filter((row: any) =>
      ['document', 'document_segment'].includes(row.source_kind)
    )
    // Build complete relationship indexes once; all candidate rows and output order are retained.
    const groupBy = (values: any[], key: (row: any) => unknown) => {
      const groups = new Map<unknown, any[]>()
      for (const row of values) {
        const id = key(row)
        const group = groups.get(id) ?? []
        group.push(row)
        groups.set(id, group)
      }
      return groups
    }
    const documentsByAttachment = groupBy(documents.filter((row: any) => row.source_kind === 'document'), (row) => row.metadata.attachment_candidate_id)
    const allDocumentsByAttachment = groupBy(documents, (row) => row.metadata.attachment_candidate_id)
    const attachmentsByMessage = groupBy(attachments, (row) => row.metadata.email_message_id)
    const mailsByThread = groupBy(mails, (row) => row.metadata.thread_id)
    const attachmentReviewed = (attachment: any) => {
      const children = documentsByAttachment.get(attachment.id) ?? []
      return (
        children.length > 0 &&
        children.every((row: any) => row.metadata.source_read_complete === true)
      )
    }
    const threadIds = [
      ...new Set(
        mails.flatMap((row: any) =>
          typeof row.metadata.thread_id === 'string' ? [row.metadata.thread_id] : []
        )
      ),
    ] as string[]
    const reviewedMails = mails.filter((row: any) => row.metadata.source_read_complete === true)
    const reviewedAttachments = attachments.filter(attachmentReviewed)
    const reviewedThreads = threadIds.filter((threadId) => {
      const messages = mailsByThread.get(threadId) ?? []
      return messages.every(
        (mail: any) =>
          mail.metadata.thread_enumerated === true &&
          mail.metadata.attachments_enumerated === true &&
          mail.metadata.source_read_complete === true &&
          (attachmentsByMessage.get(mail.metadata.message_id) ?? []).every(attachmentReviewed)
      )
    })
    const unavailable = candidates
      .filter((row: any) => typeof row.metadata.source_unavailable_reason === 'string')
      .map((row: any) => ({
        source_ref: row.source_ref,
        reason: row.metadata.source_unavailable_reason,
      }))
    const unavailableRefs = new Set(unavailable.map((row: any) => row.source_ref))
    for (const attachment of attachments) {
      if (unavailableRefs.has(attachment.source_ref)) continue
      const failedText = (allDocumentsByAttachment.get(attachment.id) ?? []).find(
        (row: any) => typeof row.metadata.source_unavailable_reason === 'string'
      )
      if (failedText) {
        unavailableRefs.add(attachment.source_ref)
        unavailable.push({
          source_ref: attachment.source_ref,
          reason: failedText.metadata.source_unavailable_reason,
        })
      }
    }
    const unavailableMailIds = new Set(unavailable.map((row: any) => row.source_ref))
    const unavailableThreads = threadIds.filter((threadId) =>
      (mailsByThread.get(threadId) ?? []).some(
        (mail: any) =>
          (unavailableMailIds.has(mail.source_ref) ||
            (attachmentsByMessage.get(mail.metadata.message_id) ?? []).some(
              (attachment: any) =>
                unavailableMailIds.has(attachment.source_ref)
            ))
      )
    )
    const bucket = (discovered: number, reviewed: number, unavailableCount: number) => ({
      discovered,
      reviewed,
      pending: Math.max(0, discovered - reviewed - unavailableCount),
      unavailable: unavailableCount,
    })
    return {
      threads: bucket(threadIds.length, reviewedThreads.length, unavailableThreads.length),
      mails: bucket(
        mails.length,
        reviewedMails.length,
        mails.filter((row: any) => unavailableMailIds.has(row.source_ref)).length
      ),
      attachments: bucket(
        attachments.length,
        reviewedAttachments.length,
        attachments.filter((row: any) => unavailableMailIds.has(row.source_ref)).length
      ),
      reviewed_thread_ids: reviewedThreads,
      reviewed_source_refs: [
        ...reviewedMails,
        ...reviewedAttachments,
        ...documents.filter((row: any) => row.metadata.source_read_complete === true),
      ].map((row: any) => row.source_ref),
      unavailable,
      pending_sources: [
        ...mails
          .filter(
            (row: any) =>
              row.metadata.source_read_complete !== true && !unavailableMailIds.has(row.source_ref)
          )
          .map((row: any) => ({
            source_ref: row.source_ref,
            reason:
              row.metadata.thread_enumerated !== true
                ? 'Thread enumeration is pending.'
                : row.metadata.attachments_enumerated !== true
                  ? 'Attachment enumeration is pending.'
                  : 'Complete source evaluation is pending.',
          })),
        ...attachments
          .filter((row: any) => !attachmentReviewed(row) && !unavailableMailIds.has(row.source_ref))
          .map((row: any) => ({
            source_ref: row.source_ref,
            reason: 'Complete attachment text evaluation is pending.',
          })),
      ],
      total_scope_known: false,
    }
  }

  async counts(
    tenantId: string,
    runId: string
  ): Promise<{
    candidates: number
    findings: number
    source_counts: Record<string, number>
  }> {
    const run = await (this.db as any)
      .selectFrom('evidence_research_run')
      .select(['input_json', 'counts_scope_revision', 'candidate_source_counts', 'finding_count'])
      .where('tenant_id', '=', tenantId)
      .where('id', '=', runId)
      .executeTakeFirst()
    if (!run) throw new Error('EVIDENCE_RESEARCH_RUN_NOT_FOUND')
    const revision = evidenceResearchScopeRevision(run.input_json)
    if (hasCurrentEvidenceResearchCounts(run, revision)) {
      const sourceCounts: Record<string, number> = Object.fromEntries(Object.entries(record(run.candidate_source_counts))
        .map(([kind, count]) => [kind, Number(count)]))
      return {
        candidates: Object.values(sourceCounts).reduce((sum, count) => sum + count, 0),
        findings: Number(run.finding_count),
        source_counts: sourceCounts,
      }
    }
    // A scope amendment keeps historical rows and advances input_json before its first material
    // write. Until the existing write transaction initializes that revision's counters, read the
    // exact new scope, including legacy NULL-revision rows. Unknown/new scope must never reuse old totals.
    return this.countScopeRows(this.db, tenantId, runId, revision)
  }

  private async countScopeRows(
    database: Kysely<Database>, tenantId: string, runId: string, revision: number
  ): Promise<Awaited<ReturnType<EvidenceResearchStore['counts']>>> {
    const [candidateRows, findingRow] = await Promise.all([
      (database as any)
        .selectFrom(sql`(
          SELECT tenant_id, run_id, source_kind, metadata_json, scope_revision
          FROM evidence_research_candidate
          UNION ALL
          SELECT tenant_id, run_id, source_kind, metadata_json, scope_revision
          FROM evidence_research_candidate_archive
        )`.as('candidate'))
        .select(['source_kind', sql<number>`count(*)::int`.as('count')])
        .where('tenant_id', '=', tenantId)
        .where('run_id', '=', runId)
        .where(currentEvidenceRevisionPredicate('metadata_json', revision), '=', true)
        .groupBy('source_kind')
        .execute(),
      (database as any)
        .selectFrom(sql`(
          SELECT tenant_id, run_id, metadata_json, scope_revision
          FROM evidence_research_finding
          UNION ALL
          SELECT tenant_id, run_id, metadata_json, scope_revision
          FROM evidence_research_finding_archive
        )`.as('finding'))
        .select(sql<number>`count(*)::int`.as('count'))
        .where('tenant_id', '=', tenantId)
        .where('run_id', '=', runId)
        .where(currentEvidenceRevisionPredicate('metadata_json', revision), '=', true)
        .executeTakeFirst(),
    ])
    const sourceCounts = Object.fromEntries(
      candidateRows.map((row: any) => [row.source_kind, Number(row.count)])
    )
    return {
      candidates: Object.values(sourceCounts).reduce((sum, count) => sum + Number(count), 0),
      findings: Number(findingRow?.count ?? 0),
      source_counts: sourceCounts,
    }
  }

  async listSynthesisFindings(input: {
    tenantId: string
    runId: string
    offset?: number
    limit?: number
  }): Promise<
    Array<{
      finding_kind: string
      claim_status: string | null
      summary_text: string | null
      source_refs_json: unknown
      finding_metadata_json: unknown
      source_kind: string | null
      source_ref: string | null
      candidate_metadata_json: unknown
    }>
  > {
    const revision = await this.currentScopeRevision(input.tenantId, input.runId)
    let query = (this.db as any)
      .selectFrom(sql`(
        SELECT id, tenant_id, run_id, candidate_id, finding_kind, claim_status,
          summary_text, source_refs_json, metadata_json, scope_revision
        FROM evidence_research_finding
        UNION ALL
        SELECT id, tenant_id, run_id, candidate_id, finding_kind, claim_status,
          summary_text, source_refs_json, metadata_json, scope_revision
        FROM evidence_research_finding_archive
      )`.as('finding'))
      .leftJoin(sql`(
        SELECT id, tenant_id, run_id, source_kind, source_ref, metadata_json, scope_revision
        FROM evidence_research_candidate
        UNION ALL
        SELECT id, tenant_id, run_id, source_kind, source_ref, metadata_json, scope_revision
        FROM evidence_research_candidate_archive
      )`.as('candidate'), (join: any) =>
        join
          .onRef('candidate.id', '=', 'finding.candidate_id')
          .onRef('candidate.tenant_id', '=', 'finding.tenant_id')
          .onRef('candidate.run_id', '=', 'finding.run_id')
          .on(currentEvidenceRevisionPredicate('candidate.metadata_json', revision), '=', true)
      )
      .select([
        'finding.finding_kind',
        'finding.claim_status',
        'finding.summary_text',
        'finding.source_refs_json',
        'finding.metadata_json as finding_metadata_json',
        'candidate.source_kind',
        'candidate.source_ref',
        'candidate.metadata_json as candidate_metadata_json',
      ])
      .where('finding.tenant_id', '=', input.tenantId)
      .where('finding.run_id', '=', input.runId)
      .where(currentEvidenceRevisionPredicate('finding.metadata_json', revision), '=', true)
      .orderBy('finding.id', 'asc')
    if (input.offset !== undefined) query = query.offset(input.offset)
    if (input.limit !== undefined) query = query.limit(input.limit)
    return query.execute()
  }

  async areWorkPlannerNodesTerminal(input: {
    tenantId: string
    workPlannerRunId: string
    nodeKeys: string[]
  }): Promise<{ allTerminal: boolean; terminalCount: number; terminalNodeKeys: string[]; completedNodeKeys: string[]; presentNodeKeys: string[] }> {
    if (input.nodeKeys.length === 0) {
      return { allTerminal: true, terminalCount: 0, terminalNodeKeys: [], completedNodeKeys: [], presentNodeKeys: [] }
    }
    const rows = await (this.db as any)
      .selectFrom('workplanner_node')
      .select(['node_key', 'status'])
      .where('tenant_id', '=', input.tenantId)
      .where('run_id', '=', input.workPlannerRunId)
      .where('node_key', 'in', input.nodeKeys)
      .execute()
    const terminal = new Set(['completed', 'failed', 'cancelled', 'skipped'])
    const terminalRows = rows.filter((row: { status: string }) => terminal.has(row.status))
    return {
      allTerminal: rows.length === input.nodeKeys.length && terminalRows.length === rows.length,
      terminalCount: terminalRows.length,
      terminalNodeKeys: terminalRows.map((row: { node_key: string }) => row.node_key),
      completedNodeKeys: rows.filter((row: { status: string }) => row.status === 'completed')
        .map((row: { node_key: string }) => row.node_key),
      presentNodeKeys: rows.map((row: { node_key: string }) => row.node_key),
    }
  }

  /**
   * Terminalizes still-scheduled evidence expansion so the run can synthesize
   * what it already has.
   *
   * Both 2026-07-28 canaries examined more evidence than any run that ever
   * succeeded and delivered nothing, because `dossier_reduction`,
   * `answer_synthesis` and `chat_delivery` never became claimable: expansion
   * kept scheduling more work. Every dynamically expanded node is created
   * `required: false`, and `claimReadyNodes` treats `failed && !required` as a
   * satisfied dependency, so settling them releases the terminal chain without
   * a skip cascade.
   *
   * Deliberately `failed`, never `completed`: `deriveCoverage` maps `failed` to
   * blocked/uncovered and flips the run to `partial`, which is what makes the
   * delivered answer disclose its own incompleteness (CHAT-012). Sealing as
   * `completed` would report false completeness.
   *
   * `running` and `dispatched` nodes are left alone to finish their slice; the
   * seal is idempotent and the next cycle settles whatever they scheduled.
   */
  async sealExpansionForRecallBudget(input: {
    tenantId: string
    fence: EvidenceResearchWriteFence
    reason: string
    exhaustedReason: 'candidate_budget' | 'delivery_deadline'
  }): Promise<{ sealed_node_count: number }> {
    return this.withActiveLease(input.tenantId, input.fence, async (transaction) => {
      if (input.exhaustedReason === 'candidate_budget') {
        // Evaluate already stored candidates, but do not produce new frontier work.
        await (transaction as any)
          .updateTable('workplanner_node')
          .set({ input_json: sql`input_json || '{"candidate_budget_exhausted":true}'::jsonb` })
          .where('tenant_id', '=', input.tenantId)
          .where('run_id', '=', input.fence.workPlannerRunId)
          .where('node_type', '=', 'evidence_evaluation')
          .where('required', '=', false)
          .where('status', 'in', ['queued', 'retry_scheduled', 'waiting_for_background'])
          .execute()
      }
      const sealedNodeTypes: string[] = EVIDENCE_EXPANSION_NODE_TYPES.filter(
        (nodeType) => input.exhaustedReason !== 'candidate_budget' || nodeType !== 'evidence_evaluation'
      )
      // Frontier expansion uses source_partition too. The required root governor
      // is protected by required=false below; optional frontier work must stop.
      if (input.exhaustedReason === 'delivery_deadline') sealedNodeTypes.push('source_partition')
      const sealed = await (transaction as any)
        .updateTable('workplanner_node')
        .set({
          status: 'failed',
          lease_owner: null,
          lease_until: null,
          dispatched_at: null,
          finished_at: new Date(),
          error_json: jsonb({
            code: 'RECALL_BUDGET_EXHAUSTED',
            message: input.reason,
            retryable: false,
          }),
        })
        .where('tenant_id', '=', input.tenantId)
        .where('run_id', '=', input.fence.workPlannerRunId)
        .where('node_type', 'in', sealedNodeTypes)
        .where('required', '=', false)
        .where('status', 'in', ['queued', 'retry_scheduled', 'waiting_for_background'])
        .returning(['id'])
        .execute()
      return { sealed_node_count: sealed.length }
    })
  }

  async deriveCoverage(input: {
    tenantId: string
    runId: string
    coverageGoal: EvidenceResearchCoverageGoal
  }): Promise<EvidenceResearchCoverageProjection> {
    const run = await (this.db as any)
      .selectFrom('evidence_research_run')
      .select(['workplanner_run_id', 'input_json', 'user_id'])
      .where('tenant_id', '=', input.tenantId)
      .where('id', '=', input.runId)
      .executeTakeFirst()
    if (!run?.workplanner_run_id) {
      return {
        requested_goal: input.coverageGoal,
        status: 'not_started',
        completed: { count: 0, scopes: [] },
        pending: { count: 1, scopes: ['workplanner_operation'] },
        blocked: { count: 0, scopes: [] },
        uncovered: { count: 1, scopes: ['workplanner_operation'] },
        next_cursors: [],
      }
    }
    const revision = evidenceResearchScopeRevision(run.input_json)
    const [planner, identities] = await Promise.all([
      (this.db as any).selectFrom('workplanner_run').select('coverage_json')
        .where('tenant_id', '=', input.tenantId).where('id', '=', run.workplanner_run_id).executeTakeFirst(),
      loadResearchMailSourceIdentities(input.tenantId, run.user_id, this.db)
        .then(identities => ({ available: true, identities }), () => ({ available: false, identities: [] })),
    ])
    const labels = new Map(identities.identities.map(identity => [identity.source_account_id, identity]))
    let labelsAvailable = identities.available
    const sourceLabel = (id: unknown) => {
      if (typeof id !== 'string') return 'Verknüpfter Dokument- oder Recherchezweig'
      const identity = labels.get(id)
      if (identity?.account_email) return identity.account_email
      labelsAvailable = false
      // Keep the actual provider/connection identity; never invent numbered mailboxes.
      return identity
        ? `${identity.provider}: ${identity.account_label || identity.source_account_id} (Adresse nicht verfügbar)`
        : `Mailverbindung ${id}: Name und Adresse nicht verfügbar`
    }
    const searchedSources = new Map<string, { source: string; source_ref: string; detail: string }>()
    const skippedSources = new Map<string, { source: string; source_ref: string; reason: string }>()
    const rows = await (this.db as any)
      .selectFrom('workplanner_node')
      .select([
        'node_key',
        'node_type',
        'parent_node_id',
        'status',
        'input_json',
        'output_json',
        'checkpoint_json',
        'error_json',
      ])
      .where('tenant_id', '=', input.tenantId)
      .where('run_id', '=', run.workplanner_run_id)
      .execute()
    const currentRows = rows.filter((row: any) => workPlannerNodeScopeRevision(row.input_json) === revision)
    const evidenceNodeTypes = new Set<string>(EVIDENCE_EXPANSION_NODE_TYPES)
    const nodes = currentRows.filter((row: any) => evidenceNodeTypes.has(row.node_type))
    const completedScopes: string[] = []
    const pendingScopes: string[] = []
    const blockedScopes: string[] = []
    const uncoveredScopes: string[] = []
    const nextCursors: EvidenceResearchCoverageProjection['next_cursors'] = []
    const policy = record(record(planner?.coverage_json).execution_policy)
    const sourceProjectionAvailable = policy.fanout_budget_exhausted !== true ||
      (Number.isSafeInteger(policy.fanout_budget_scope_revision) && Array.isArray(policy.refused_sources))
    for (const value of Array.isArray(policy.refused_sources) ? policy.refused_sources : []) {
      const refused = record(value)
      if (refused.scope_revision !== revision) continue
      const ref = typeof refused.source_ref === 'string' ? refused.source_ref : 'research_branch'
      const reason = typeof refused.reason === 'string' ? refused.reason : 'Dieser Suchzweig wurde nicht geöffnet, weil die Recherchegrenze erreicht wurde.'
      skippedSources.set(ref, { source: sourceLabel(refused.source_account_id), source_ref: ref, reason })
      uncoveredScopes.push(`${sourceLabel(refused.source_account_id)}: ${reason}`)
    }
    for (const row of currentRows) {
      const output = record(row.output_json)
      if (output.stop_reason === 'subject_terms_zero') {
        const scope = 'subject_terms_zero'
        skippedSources.set(scope, { source: 'Mail-Volltextsuche', source_ref: scope,
          reason: completeCoverageStrings(output.scope_limitations).join(' ') })
        uncoveredScopes.push(scope)
      }
      for (const id of Array.isArray(output.empty_source_account_ids) ? output.empty_source_account_ids : []) {
        if (typeof id !== 'string') continue
        skippedSources.set(`mailbox:${id}:empty`, { source: sourceLabel(id), source_ref: `mailbox:${id}`,
          reason: 'In diesem eigenen Postfach sind keine lesbaren Mails vorhanden; dafür wurde kein Suchzweig geöffnet.' })
      }
    }
    for (const node of nodes) {
      const scope = `node:${node.node_key}`
      const output = record(node.output_json)
      const checkpoint = record(node.checkpoint_json)
      const accountId = record(record(node.input_json).partition).source_account_id
      const webPartition = record(record(node.input_json).partition).partition_key === 'web'
      const source = webPartition ? 'Öffentliches Netz' : sourceLabel(accountId)
      if (webPartition) {
        for (const limitation of completeCoverageStrings(output.scope_limitations)) {
          const limitationScope = `web:${stableEvidenceResearchKey('limitation', limitation)}`
          if (!skippedSources.has(limitationScope)) {
            uncoveredScopes.push(limitationScope)
            blockedScopes.push(limitationScope)
            skippedSources.set(limitationScope, { source, source_ref: limitationScope, reason: limitation })
          }
        }
      }
      const sourceRef = typeof accountId === 'string' ? `mailbox:${accountId}` : scope
      if (node.node_type === 'candidate_discovery' &&
          (node.status === 'completed' || typeof checkpoint.discovered_count === 'number')) {
        searchedSources.set(sourceRef, { source, source_ref: sourceRef,
          detail: node.status === 'completed' ? 'Die Suchabfrage in dieser Quelle ist beendet; das belegt keine vollständige Prüfung des gesamten Quelleninhalts oder aller Anhänge.' : 'Ein Teil dieser Quelle wurde durchsucht; weitere Schritte stehen noch aus.' })
      }
      if (['failed', 'cancelled', 'skipped', 'waiting_for_user'].includes(node.status)) {
        const reason = policy.fanout_budget_scope_revision === revision &&
          typeof policy.fanout_budget_readable_reason === 'string' && node.status === 'skipped'
          ? policy.fanout_budget_readable_reason : node.status === 'waiting_for_user'
            ? 'Dieser Suchzweig wartet auf deine Antwort.'
            : node.status === 'cancelled' ? 'Dieser Suchzweig wurde abgebrochen und nicht vollständig durchsucht.'
              : node.status === 'failed' ? 'Die Suche in diesem Zweig ist fehlgeschlagen; seine Quellen sind nicht vollständig abgedeckt.'
                : 'Dieser Suchzweig wurde nicht ausgeführt, weil ein vorheriger Schritt nicht abgeschlossen wurde.'
        skippedSources.set(scope, { source, source_ref: scope, reason })
      }
      if (node.node_type === 'evidence_evaluation' && (node.status === 'failed' || output.budget_exhausted === true)) {
        const partitionKey = record(record(node.input_json).partition).partition_key
        const completeSources = record(record(node.input_json).request).report_format === 'chronological_activity'
        // Chronological batches use read receipts, not a key high-water mark.
        // Their unreviewed lower-key tail must also appear in failure coverage.
        const after = completeSources
          ? null
          : typeof checkpoint.after_candidate_key === 'string' ? checkpoint.after_candidate_key : null
        const pendingIds = Array.isArray(checkpoint.evaluation_pending_mail_candidate_ids)
          ? checkpoint.evaluation_pending_mail_candidate_ids.filter((id): id is string => typeof id === 'string') : []
        if (typeof partitionKey === 'string') {
          const mails = await (this.db as any).selectFrom(sql`(
            SELECT id, tenant_id, run_id, source_kind, source_ref, metadata_json,
              scope_revision, partition_key, candidate_key
            FROM evidence_research_candidate
            UNION ALL
            SELECT id, tenant_id, run_id, source_kind, source_ref, metadata_json,
              scope_revision, partition_key, candidate_key
            FROM evidence_research_candidate_archive
          )`.as('candidate'))
            .select(['id', 'source_ref', 'metadata_json'])
            .where('tenant_id', '=', input.tenantId).where('run_id', '=', input.runId)
            .where('source_kind', '=', 'email_message')
            .where(currentEvidenceRevisionPredicate('metadata_json', revision), '=', true)
            .where(sql<boolean>`COALESCE(metadata_json->>'evidence_evaluation_completed', 'false') <> 'true'`)
            .where((eb: any) => eb.or([
              eb.and([eb('partition_key', '=', partitionKey), ...(after ? [eb('candidate_key', '>', after)] : [])]),
              ...(pendingIds.length ? [eb('id', 'in', pendingIds)] : []),
            ])).orderBy('candidate_key', 'asc').execute()
          for (const mail of mails) {
            const metadata = record(mail.metadata_json)
            const title = typeof metadata.subject === 'string' && metadata.subject.trim() ? metadata.subject : mail.source_ref
            const date = typeof metadata.effective_timestamp === 'string' ? metadata.effective_timestamp.slice(0, 10) : null
            const identity = [sourceLabel(metadata.source_account_id ?? accountId), title, date].filter(Boolean).join(' · ')
            const reason = evidenceEvaluationUnavailableReason(output.budget_exhausted === true
              ? { code: 'RECALL_BUDGET_EXHAUSTED', message: completeCoverageStrings(output.scope_limitations)[0] }
              : node.error_json, pendingIds.includes(mail.id))
            skippedSources.set(`unreviewed:${mail.source_ref}`, { source: identity, source_ref: mail.source_ref, reason })
          }
        }
      }
      if (node.status === 'completed' && output.budget_exhausted === true) {
        const reason = completeCoverageStrings(output.scope_limitations).join(' ')
        blockedScopes.push(scope)
        uncoveredScopes.push(scope)
        skippedSources.set(scope, { source, source_ref: scope, reason })
        continue
      }
      if (node.status === 'completed') {
        completedScopes.push(scope)
        const blockedCount = Number(output.blocked_attachment_count ?? 0)
        if (blockedCount > 0) {
          const blockedScope = `${scope}:blocked_attachments:${blockedCount}`
          blockedScopes.push(blockedScope)
          uncoveredScopes.push(blockedScope)
          skippedSources.set(blockedScope, { source, source_ref: blockedScope,
            reason: `Nicht gelesene Anhänge: ${blockedCount}. Ihre Inhalte sind nicht abgedeckt.` })
        }
        continue
      }
      if (['failed', 'cancelled', 'skipped', 'waiting_for_user'].includes(node.status)) {
        const errorCode = boundedEvidenceResearchText(record(node.error_json).code, 96)
        const blockedScope = errorCode ? `${scope}:${errorCode}` : scope
        blockedScopes.push(blockedScope)
        uncoveredScopes.push(blockedScope)
      } else {
        pendingScopes.push(scope)
        uncoveredScopes.push(scope)
      }
      if (Object.keys(checkpoint).length > 0) {
        nextCursors.push({ node_key: node.node_key, checkpoint: safeCheckpoint(checkpoint) })
      }
    }
    const deadlineExhausted = currentRows.some((row: any) => record(row.output_json).budget_exhausted === true)
    const status =
      deadlineExhausted || !sourceProjectionAvailable || blockedScopes.length > 0 || uncoveredScopes.length > pendingScopes.length
        ? 'partial'
        : nodes.length === 0
          ? 'not_started'
          : pendingScopes.length > 0
            ? 'in_progress'
            : 'complete'
    return {
      requested_goal: input.coverageGoal,
      status,
      completed: { count: completedScopes.length, scopes: completedScopes },
      pending: { count: pendingScopes.length, scopes: pendingScopes },
      blocked: { count: blockedScopes.length, scopes: blockedScopes },
      uncovered: { count: uncoveredScopes.length, scopes: uncoveredScopes },
      next_cursors: nextCursors,
      limitations: [...new Set([
        ...currentRows.flatMap((row: any) => completeCoverageStrings(record(row.output_json).scope_limitations)),
        ...(!labelsAvailable ? ['Die Postfachadressen konnten nicht vollständig gelesen werden; die Quellenübersicht ist insoweit unvollständig.'] : []),
        ...(!sourceProjectionAvailable ? ['Eine frühere Recherchegrenze ist keinem nachweisbaren Suchumfang zugeordnet; die aktuelle Abdeckung ist insoweit nicht vollständig belegbar.'] : []),
      ])],
      source_labels_available: labelsAvailable, source_projection_available: sourceProjectionAvailable,
      empty_scope_confirmed: currentRows.some((row: any) => record(row.output_json).empty_scope_confirmed === true),
      searched_sources: [...searchedSources.values()],
      skipped_sources: [...skippedSources.values()],
    }
  }

  /**
   * Records one user-facing research step.
   *
   * Deliberately not lease-fenced: narration describes work that already
   * happened, and losing a lease must not cost the user the record of it. It is
   * also never allowed to fail the step it describes — callers swallow errors.
   */
  async appendEvent(input: {
    tenantId: string
    runId: string
    nodeId: string
    eventType: string
    progressKey: string
    label: string
    status: string
    detail?: string | null
    payload?: Record<string, unknown>
  }): Promise<void> {
    await (this.db as any)
      .insertInto('evidence_research_event')
      .values({
        tenant_id: input.tenantId,
        run_id: input.runId,
        event_type: boundedEvidenceResearchText(input.eventType, 128),
        progress_key: boundedEvidenceResearchText(input.progressKey, 64),
        label: boundedEvidenceResearchText(input.label, 200) ?? 'Research step',
        status: boundedEvidenceResearchText(input.status, 32) ?? 'completed',
        detail: boundedEvidenceResearchText(input.detail, 500),
        payload_json: jsonb(input.payload ?? {}),
        created_at: new Date(),
      })
      .execute()

    try {
      await this.mirrorBackgroundChatProgress(input)
    } catch (error: unknown) {
      // The evidence event above is canonical and must survive a chat transport
      // failure. Identifiers and the bounded error only; labels/details are
      // tenant content and must never enter logs.
      console.error(
        '[evidence-research] background chat progress mirror failed:',
        JSON.stringify({
          run_id: input.runId,
          node_id: input.nodeId,
          error: error instanceof Error ? error.message.slice(0, 300) : 'unknown',
        })
      )
    }
  }

  /** Exact current-scope audit and preview counts, shared by the writer and authorized read DTO. */
  async findingAuditCounts(tenantId: string, runId: string, scopeRevision: number): Promise<{
    scope_revision: number
    messages_checked: number
    messages_with_indexed_participants: number
    messages_without_indexed_participants: number
    result_findings: number
  }> {
    if (!Number.isSafeInteger(scopeRevision) || scopeRevision < 0) {
      throw new Error('EVIDENCE_RESEARCH_SCOPE_REVISION_INVALID')
    }
    const row = await (this.db as any)
      .selectFrom('evidence_research_finding')
      .select([
        sql<number>`count(*) FILTER (WHERE finding_kind = 'coverage')::int`.as('messages_checked'),
        sql<number>`count(*) FILTER (WHERE finding_kind = 'coverage' AND claim_status = 'supported')::int`.as('messages_with_indexed_participants'),
        sql<number>`count(*) FILTER (WHERE finding_kind = 'coverage' AND claim_status = 'unknown')::int`.as('messages_without_indexed_participants'),
        sql<number>`count(*) FILTER (WHERE finding_kind <> 'coverage')::int`.as('result_findings'),
      ])
      .where('tenant_id', '=', tenantId)
      .where('run_id', '=', runId)
      .where(currentEvidenceRevisionPredicate('metadata_json', scopeRevision), '=', true)
      .executeTakeFirst()
    if (!row) throw new Error('EVIDENCE_RESEARCH_AUDIT_COUNTS_UNAVAILABLE')
    return {
      scope_revision: scopeRevision,
      messages_checked: Number(row.messages_checked ?? 0),
      messages_with_indexed_participants: Number(row.messages_with_indexed_participants ?? 0),
      messages_without_indexed_participants: Number(row.messages_without_indexed_participants ?? 0),
      result_findings: Number(row.result_findings ?? 0),
    }
  }

  async persistInterim(input: {
    measureStage?: <T>(stage: string, operation: () => Promise<T>) => Promise<T>
    tenantId: string
    runId: string
    fence: EvidenceResearchWriteFence
    coverageGoal: EvidenceResearchCoverageGoal
    /** Same-step snapshot, supplied when the caller already read the current-scope totals. */
    counts?: Awaited<ReturnType<EvidenceResearchStore['counts']>>
    reportFormat?: 'chronological_activity'
    coverageStatus?:
      | 'not_started'
      | 'in_progress'
      | 'sufficient'
      | 'complete'
      | 'partial'
      | 'blocked'
    nextCursor?: Record<string, unknown> | null
    limitation?: string | null
  }): Promise<Record<string, unknown>> {
    const measure =
      input.measureStage ?? (async <T>(_stage: string, operation: () => Promise<T>) => operation())
    const revision = input.fence.scopeRevision ?? 0
    const [counts, findings, derivedCoverage, auditCounts] = await measure(
      'interim_counts_findings_coverage',
      () =>
        Promise.all([
          input.counts ?? this.counts(input.tenantId, input.runId),
          (this.db as any)
            .selectFrom('evidence_research_finding')
            .select([
              'finding_key',
              'finding_kind',
              'claim_status',
              'summary_text',
              'source_refs_json',
            ])
            .where('tenant_id', '=', input.tenantId)
            .where('run_id', '=', input.runId)
            .where(currentEvidenceRevisionPredicate('metadata_json', revision), '=', true)
            // Participant-index checks are audit data, not research claims. They remain
            // stored in full and are counted below independently of this bounded preview.
            .where('finding_kind', '!=', 'coverage')
            .orderBy(
              sql<number>`CASE
            WHEN source_refs_json::text LIKE '%asset_version:%' THEN 0
            WHEN summary_text ILIKE 'Date:%Matching content:%' THEN 1
            WHEN summary_text ILIKE 'Verified % indexed participant%' THEN 5
            WHEN finding_kind = 'fact' THEN 2
            WHEN finding_kind = 'limitation' THEN 4
            ELSE 6
          END`,
              'asc'
            )
            .orderBy('created_at', 'asc')
            .limit(64)
            .execute(),
          this.deriveCoverage({
            tenantId: input.tenantId,
            runId: input.runId,
            coverageGoal: input.coverageGoal,
          }),
          this.findingAuditCounts(input.tenantId, input.runId, revision),
        ])
    )
    const sourceReview =
      input.reportFormat === 'chronological_activity'
        ? await measure('interim_source_review', () =>
            this.sourceReviewProgress(input.tenantId, input.runId)
          )
        : null
    const requestedStatus = input.coverageStatus ?? 'in_progress'
    const coverageStatus =
      requestedStatus === 'partial' || requestedStatus === 'blocked'
        ? requestedStatus
        : derivedCoverage.status
    const completedScopes = derivedCoverage.completed.count
    const pendingScopes = derivedCoverage.pending.count
    const blockedScopes = derivedCoverage.blocked.count
    // Uncovered scopes overlap pending/blocked; do not add them to the denominator.
    const scopeCount = completedScopes + pendingScopes + blockedScopes
    const coverageAudit = {
      scope_revision: revision,
      messages_checked: Number(auditCounts?.messages_checked ?? 0),
      messages_with_indexed_participants: Number(auditCounts?.messages_with_indexed_participants ?? 0),
      messages_without_indexed_participants: Number(auditCounts?.messages_without_indexed_participants ?? 0),
    }
    const limitations = [
      ...(input.limitation ? [input.limitation.slice(0, 2_000)] : []),
      ...(coverageStatus !== 'complete'
        ? [`${completedScopes} von ${scopeCount} erfassten Suchbereichen abgeschlossen; ${pendingScopes} offen, ${blockedScopes} blockiert. ${derivedCoverage.uncovered.count} Bereiche sind nicht vollständig abgedeckt. Ein fehlender Befund belegt nicht, dass es keine passenden Inhalte gibt.`]
        : []),
    ]
    const progressDisplay = evidenceResearchProgressDisplay({
      coverageStatus,
      counts,
      coverage: derivedCoverage,
    })
    if (sourceReview) {
      progressDisplay.progress_label = [
        `Verläufe: ${sourceReview.threads.reviewed} geprüft, ${sourceReview.threads.pending} offen, ${sourceReview.threads.unavailable} nicht verfügbar (${sourceReview.threads.discovered} gefunden)`,
        `Mails: ${sourceReview.mails.reviewed} geprüft, ${sourceReview.mails.pending} offen, ${sourceReview.mails.unavailable} nicht verfügbar`,
        `Anhänge: ${sourceReview.attachments.reviewed} geprüft, ${sourceReview.attachments.pending} offen, ${sourceReview.attachments.unavailable} nicht verfügbar`,
      ].join(' · ')
    }
    const interim = {
      schema: EVIDENCE_RESEARCH_INTERIM_SCHEMA,
      ...(sourceReview
        ? {
            source_review: {
              threads: sourceReview.threads,
              mails: sourceReview.mails,
              attachments: sourceReview.attachments,
              total_scope_known: sourceReview.total_scope_known,
              full_source_access: {
                research_run_ref: `evidence_research_run:${input.runId}`,
                report_available_after_generation: true,
              },
            },
          }
        : {}),
      coverage_goal: input.coverageGoal,
      coverage_status: coverageStatus,
      counts,
      findings: findings.map((finding: any) => ({
        finding_key: finding.finding_key,
        finding_kind: finding.finding_kind,
        claim_status: finding.claim_status,
        summary: boundedEvidenceResearchText(finding.summary_text, 2_000),
        source_refs: boundedStrings(finding.source_refs_json, 24),
      })),
      coverage_audit: coverageAudit,
      finding_count_omitted: Math.max(0,
        Number(auditCounts?.result_findings ?? counts.findings - coverageAudit.messages_checked) - findings.length),
      limitations: boundedStrings(limitations, 16, 2_000),
    }
    await measure('interim_fenced_update', () =>
      this.withActiveLease(
        input.tenantId,
        input.fence,
        async (transaction) => {
          await (transaction as any)
            .updateTable('evidence_research_run')
            .set({
              status: 'running',
              status_message: 'Evidence research is continuing in WorkPlanner.',
              interim_result_json: sql`${jsonb(interim)} || (SELECT coalesce(jsonb_object_agg(key, value), '{}'::jsonb)
                FROM jsonb_each(coalesce(interim_result_json, '{}'::jsonb))
                WHERE key IN ('chat_report', 'chat_report_delivery'))`,
              ...(sourceReview
                ? {
                    result_json: jsonb({
                      schema: EVIDENCE_RESEARCH_INTERIM_SCHEMA,
                      source_review: sourceReview,
                    }),
                  }
                : {}),
              coverage_goal: input.coverageGoal,
              coverage_status: coverageStatus,
              coverage_json: persistedCoverage(
                {
                  ...derivedCoverage,
                  status: coverageStatus,
                  ...counts,
                  limitations: interim.limitations,
                },
                input.runId
              ),
              next_cursor_json: input.nextCursor ? jsonb(input.nextCursor) : null,
              progress_key: 'workplanner',
              progress_label: progressDisplay.progress_label,
              updated_at: new Date(),
            })
            .where('tenant_id', '=', input.tenantId)
            .where('id', '=', input.runId)
            .where('execution_strategy', '=', 'workplanner_v2')
            .where('status', 'not in', [
              'completed',
              'completed_with_warnings',
              'failed',
              'cancelled',
            ])
            .execute()
        },
        input.runId
      )
    )
    return evidenceResearchInterimOutput(interim, progressDisplay)
  }

  /** The active research/node/scope fence owns the report; delivery remains the Chat handoff's job. */
  async persistReviewedChatReport(input: {
    tenantId: string
    runId: string
    fence: EvidenceResearchWriteFence
    report: Record<string, unknown>
  }): Promise<boolean> {
    const report = input.report
    if (report.schema !== 'sara.evidence-research.final-pack.v2' ||
        !['interim', 'closing', 'addendum'].includes(String(report.report_kind)) ||
        !Number.isSafeInteger(report.report_revision) || Number(report.report_revision) < 1 ||
        report.report_scope_revision !== (input.fence.scopeRevision ?? 0) ||
        typeof report.answer !== 'string' || !report.answer.trim() ||
        !Array.isArray(report.evidence_refs) || report.evidence_refs.some(ref => typeof ref !== 'string' || !ref.trim())) {
      throw new Error('EVIDENCE_RESEARCH_CHAT_REPORT_INVALID')
    }
    return this.withActiveLease(input.tenantId, input.fence, async (transaction) => {
      const run = await (transaction as any).selectFrom('evidence_research_run')
        .select(['interim_result_json', 'user_id', 'report_markdown', 'report_note_id',
          'report_pdf_asset_id', 'sources_json', 'result_json']).where('tenant_id', '=', input.tenantId)
        .where('id', '=', input.runId).executeTakeFirstOrThrow()
      const interim = record(run.interim_result_json)
      const previous = record(interim.chat_report)
      if (Number(previous.report_revision) >= Number(report.report_revision)) return true
      const delivered = record(interim.chat_report_delivery)
      if (previous.report_scope_revision === report.report_scope_revision && previous.answer &&
          (delivered.report_kind !== previous.report_kind || delivered.report_revision !== previous.report_revision)) return false
      const refs = report.evidence_refs as string[]
      if (refs.length && typeof run.user_id !== 'string') throw new Error('EVIDENCE_RESEARCH_REPORT_REQUESTER_CHANGED')
      // The reviewed report is the first public projection, before finalizeProjection.
      // Prepare mail refs through the existing owner-bound registrar before checking
      // them; missing prepared metadata is not evidence that the mail was revoked.
      const mailRefs = refs.filter(ref => ref.startsWith('email_message:') || ref.startsWith('email_attachment:'))
      if (mailRefs.length) {
        await new PreparedObjectRegistrationService(transaction).registerEvidenceResearchFinalPackEmailRefs({
          tenantId: input.tenantId, requesterUserId: run.user_id, refs: mailRefs,
        })
      }
      // Recheck every citation under the persisted requester in the same fenced
      // transaction. Revoked, NoAI or foreign sources still refuse publication.
      const sources = refs.length ? await resolveEvidenceSources(transaction, {
        tenantId: input.tenantId, userId: run.user_id, refs,
      }) : []
      const readableRefs = new Set(sources.filter(source => source.source_scope &&
        source.backing_state !== 'unavailable' && !source.resolution_failed).map(source => source.ref))
      if (refs.some(ref => !readableRefs.has(ref))) throw new Error('EVIDENCE_RESEARCH_REPORT_SOURCE_CHANGED')
      const fullReport = run.report_note_id && run.report_pdf_asset_id && run.report_markdown &&
        record(record(run.result_json).report_manifest).scope_revision === (input.fence.scopeRevision ?? 0)
      await (transaction as any).updateTable('evidence_research_run')
        .set({ interim_result_json: sql`coalesce(interim_result_json, '{}'::jsonb) ||
          jsonb_build_object('chat_report', ${jsonb(report)})`,
          // Do not replace a complete chronological document with its chat summary.
          report_markdown: fullReport ? run.report_markdown : report.answer,
          sources_json: fullReport ? jsonb(run.sources_json ?? []) : jsonb(sources),
          updated_at: new Date() })
        .where('tenant_id', '=', input.tenantId).where('id', '=', input.runId).execute()
      return true
    }, input.runId)
  }

  async loadReviewedNodeChatReport(tenantId: string, runId: string, nodeId: string): Promise<Record<string, unknown>> {
    const node = await (this.db as any).selectFrom('workplanner_node').select('output_json')
      .where('tenant_id', '=', tenantId).where('run_id', '=', runId).where('id', '=', nodeId)
      .executeTakeFirst()
    return record(record(node?.output_json).reviewed_chat_report)
  }

  async loadInterim(tenantId: string, runId: string): Promise<Record<string, unknown>> {
    const row = await (this.db as any)
      .selectFrom('evidence_research_run')
      .select(['interim_result_json', 'final_message_id'])
      .where('tenant_id', '=', tenantId)
      .where('id', '=', runId)
      .executeTakeFirst()
    return { ...record(row?.interim_result_json), ...(row?.final_message_id ? { origin_answer_delivered: true } : {}) }
  }

  async projectWorkPlannerRun(input: {
    tenantId: string
    runId: string
    plannerStatus: WorkPlannerRunStatus
    statusMessage?: string | null
    coverage?: Record<string, unknown>
    partialResult?: Record<string, unknown> | null
    finalResult?: Record<string, unknown> | null
    preserveCanonicalFinal?: boolean
  }) {
    const projected = projectEvidenceResearchStatus(input.plannerStatus)
    const retainTerminalFinal = input.preserveCanonicalFinal && ['completed', 'partial'].includes(input.plannerStatus)
    const progressDisplay = workPlannerEvidenceResearchProgressDisplay(input.plannerStatus)
    const now = new Date()
    const plannerCoverage = record(input.coverage)
    const completedCount = Number(plannerCoverage.completed_nodes ?? 0)
    const failedCount = Number(plannerCoverage.failed_nodes ?? 0)
    const gaps = completeCoverageStrings(plannerCoverage.coverage_gaps)
    const canonicalCoverage = {
      ...plannerCoverage,
      ...coverageBuckets({
        status: projected.coverage_status,
        completedCount,
        pendingCount: projected.terminal ? 0 : 1,
        blockedCount: failedCount,
        uncoveredCount: gaps.length,
        completedScopes: completedCount > 0 ? ['workplanner_completed_nodes'] : [],
        pendingScopes: projected.terminal ? [] : ['workplanner_active_nodes'],
        blockedScopes: failedCount > 0 ? ['workplanner_failed_nodes'] : [],
        uncoveredScopes: gaps,
      }),
    }
    await (this.db as any)
      .updateTable('evidence_research_run')
      .set({
        status: retainTerminalFinal ? undefined : projected.status,
        status_message: retainTerminalFinal
          ? undefined
          : (input.statusMessage ?? `WorkPlanner is ${input.plannerStatus}.`),
        progress_key: retainTerminalFinal ? undefined : !projected.terminal
          ? sql`CASE WHEN result_json ? 'source_review' OR result_json ? 'report_preparation'
              THEN progress_key ELSE ${`workplanner.${input.plannerStatus}`} END`
          : `workplanner.${input.plannerStatus}`,
        progress_label: retainTerminalFinal ? undefined : !projected.terminal
          ? sql`CASE WHEN result_json ? 'source_review' OR result_json ? 'report_preparation'
              THEN progress_label ELSE ${progressDisplay.progress_label} END`
          : progressDisplay.progress_label,
        coverage_status: input.preserveCanonicalFinal ? undefined : projected.coverage_status,
        coverage_json: input.preserveCanonicalFinal ? undefined : persistedCoverage(canonicalCoverage, input.runId),
        result_json: input.preserveCanonicalFinal
          ? undefined
          : sql`CASE WHEN result_json ? 'source_review' OR result_json ? 'report_preparation'
              OR result_json ? 'report_manifest' OR result_json ? 'report_artifact_error'
              THEN result_json ELSE ${jsonb(input.finalResult ?? input.partialResult ?? null)} END`,
        started_at:
          input.plannerStatus === 'queued' || input.plannerStatus === 'planning'
            ? undefined
            : sql<Date>`coalesce(started_at, ${now})`,
        completed_at: projected.terminal ? sql<Date>`coalesce(completed_at, ${now})` : null,
        cancelled_at:
          input.plannerStatus === 'cancelled' ? sql<Date>`coalesce(cancelled_at, ${now})` : null,
        updated_at: now,
      })
      .where('tenant_id', '=', input.tenantId)
      .where('id', '=', input.runId)
      .where('execution_strategy', '=', 'workplanner_v2')
      .execute()
    return progressDisplay
  }

  /** Reuse the report's current actor-scoped registration and source resolver for every report phase. */
  async resolveReadableReportSources(input: {
    tenantId: string; runId: string; actorUserId: string
    fence: EvidenceResearchWriteFence; refs: string[]; signal: AbortSignal
  }) {
    return this.withActiveLease(input.tenantId, input.fence, async (transaction) => {
      input.signal.throwIfAborted()
      const registration = new PreparedObjectRegistrationService(transaction)
      const unavailable = await registerResolvableReportEmailRefs(
        input.refs.filter((ref) => ref.startsWith('email_message:') || ref.startsWith('email_attachment:')),
        (refs) => registration.registerEvidenceResearchFinalPackEmailRefs({
          tenantId: input.tenantId, requesterUserId: input.actorUserId, refs,
        })
      )
      const sources = await resolveEvidenceSources(transaction, {
        tenantId: input.tenantId, userId: input.actorUserId,
        refs: input.refs,
      })
      // Resolve the same current, actor-authorized envelope even when native
      // registration is incomplete, so the report can name the missing source.
      // Registration failure remains an evidence deny, never a readable citation.
      return { unavailable, sources: sources.map(source => unavailable.includes(source.ref)
        ? { ...source, backing_state: 'unavailable' as const, resolution_failed: true }
        : source) }
    }, input.runId)
  }

  async prepareChronologicalReport(input: {
    tenantId: string
    runId: string
    actorUserId: string
    agentId?: string
    fence: EvidenceResearchWriteFence
    title: string
    language?: string
    limitations: string[]
    sourceCoverageComplete: boolean
    signal: AbortSignal
  }): Promise<{
    pending: boolean
    document?: Record<string, unknown>
    checkpoint?: Record<string, unknown>
  }> {
    input.signal.throwIfAborted()
    const run = await this.withActiveLease(
      input.tenantId,
      input.fence,
      async (transaction) => {
        const row = await (transaction as any)
          .selectFrom('evidence_research_run')
          .select([
            'user_id',
            'result_json',
            'sources_json',
            'report_markdown',
            'report_note_id',
            'report_pdf_asset_id',
          ])
          .where('tenant_id', '=', input.tenantId)
          .where('id', '=', input.runId)
          .executeTakeFirstOrThrow()
        if (row.user_id !== input.actorUserId)
          throw new Error('EVIDENCE_RESEARCH_REPORT_REQUESTER_CHANGED')
        return row
      },
      input.runId
    )
    const existing = record(run.result_json)
    const revision = input.fence.scopeRevision ?? 0
    if (
      record(existing.report_manifest).scope_revision === revision &&
      run.report_note_id &&
      run.report_pdf_asset_id &&
      run.report_markdown
    ) {
      return { pending: false, document: record(existing.report_document) }
    }
    const rows: Awaited<ReturnType<EvidenceResearchStore['listSynthesisFindings']>> = []
    for (let offset = 0; ; offset += 250) {
      input.signal.throwIfAborted()
      const page = await this.listSynthesisFindings({
        tenantId: input.tenantId,
        runId: input.runId,
        offset,
        limit: 250,
      })
      rows.push(...page)
      if (page.length < 250) break
    }
    const findings = rows.filter((row) =>
      Object.hasOwn(record(row.finding_metadata_json), 'report_entry')
    )
    const sourceReview = await this.sourceReviewProgress(input.tenantId, input.runId)
    const refs = [
      ...new Set([
        ...findings.flatMap((row) =>
          Array.isArray(row.source_refs_json)
            ? row.source_refs_json.filter((ref): ref is string => typeof ref === 'string')
            : []
        ),
        ...sourceReview.unavailable.map((gap) => gap.source_ref),
        ...sourceReview.pending_sources.map((gap) => gap.source_ref),
      ]),
    ].sort()
    const preparation = record(existing.report_preparation)
    const offset =
      preparation.scope_revision === revision
        ? Math.max(0, Number(preparation.source_offset) || 0)
        : 0
    const sources = (
      offset > 0 && Array.isArray(run.sources_json) ? run.sources_json : []
    ) as import('../services/evidence-research/evidenceSource').EvidenceSource[]
    const { evidenceAssetHref, evidenceEmailMessageHref } =
      await import('../services/evidence-research/evidenceSource')
    if (offset < refs.length) {
      const batch = refs.slice(offset, offset + 128)
      const resolved = await this.resolveReadableReportSources({
        tenantId: input.tenantId, runId: input.runId, actorUserId: input.actorUserId,
        fence: input.fence, refs: batch, signal: input.signal,
      })
      for (const source of resolved.sources) {
        // A bare/unavailable reference is not canonical current read authority.
        if (!source.source_scope || source.backing_state === 'unavailable' || source.resolution_failed) continue
        const sourceRow = rows.find((row) => row.source_ref === source.ref)
        const metadata = record(sourceRow?.candidate_metadata_json)
        const id = source.ref.split(':')[1] ?? ''
        const assetId = typeof metadata.asset_id === 'string' ? metadata.asset_id : null
        const messageId =
          source.source_kind === 'email_message'
            ? id
            : source.parent_ref?.startsWith('email_message:')
              ? source.parent_ref.slice('email_message:'.length)
              : null
        sources.push({
          title:
            source.title ??
            (typeof metadata.filename === 'string'
              ? metadata.filename
              : input.language?.startsWith('en')
                ? 'Unknown source'
                : 'Unbekannte Quelle'),
          ...(source.source_kind === 'email_message'
            ? { url: evidenceEmailMessageHref(id) }
            : { url: evidenceAssetHref(assetId) ?? evidenceEmailMessageHref(messageId) }),
          kind:
            source.source_kind === 'asset_version'
              ? 'asset'
              : source.source_kind === 'email_attachment'
                ? 'email_attachment'
                : 'email_message',
          entity_type: source.source_kind === 'asset_version' ? 'asset' : source.source_kind,
          entity_id: assetId ?? id,
          evidence_ids: [source.ref],
          purpose: 'source',
        })
      }
      const next = offset + batch.length
      await this.withActiveLease(
        input.tenantId,
        input.fence,
        async (transaction) => {
          input.signal.throwIfAborted()
          await (transaction as any)
            .updateTable('evidence_research_run')
            .set({
              sources_json: jsonb(sources),
              result_json: jsonb({
                ...existing,
                report_preparation: {
                  scope_revision: revision,
                  source_offset: next,
                  source_ref_count: refs.length,
                  unavailable_refs: [...new Set([
                    ...boundedStrings(preparation.unavailable_refs, refs.length), ...resolved.unavailable,
                  ])],
                },
              }),
              progress_key: 'workplanner.report_sources',
              progress_label: `Berichtsquellen: ${next} von ${refs.length} zugeordnet`,
              updated_at: new Date(),
            })
            .where('tenant_id', '=', input.tenantId)
            .where('id', '=', input.runId)
            .execute()
        },
        input.runId
      )
      return {
        pending: true,
        checkpoint: { phase: 'report_sources', source_offset: next, source_ref_count: refs.length },
      }
    }
    const allowedRefs = new Set(sources.flatMap((source) => source.evidence_ids))
    const readRefs = new Set(sourceReview.reviewed_source_refs)
    const reportFindings = findings
      .filter(
        (row) =>
          Array.isArray(row.source_refs_json) &&
          row.source_refs_json.every((ref) => allowedRefs.has(ref))
      )
      .map((row) => {
        const metadata = record(row.finding_metadata_json)
        const sourceRefs = row.source_refs_json as string[]
        return {
          summary_text: row.summary_text,
          source_refs: sourceRefs,
          metadata: {
            ...metadata,
            source_read_complete: sourceRefs.every((ref) => readRefs.has(ref)),
          },
        }
      })
    const namedGaps = [...sourceReview.unavailable, ...sourceReview.pending_sources].map((gap) => {
      const source = sources.find((item) => item.evidence_ids.includes(gap.source_ref))
      const germanReasons: Record<string, string> = {
        'Thread enumeration is pending.': 'Der Verlauf wurde noch nicht vollständig erfasst.',
        'Attachment enumeration is pending.': 'Die Anhänge wurden noch nicht vollständig erfasst.',
        'Complete source evaluation is pending.':
          'Der Inhalt wurde noch nicht vollständig geprüft.',
        'Complete attachment text evaluation is pending.':
          'Der Anhang wurde noch nicht vollständig geprüft.',
        'Attachment text is unavailable or unsupported for the exact stored asset version.':
          'Für diesen Anhang ist kein lesbarer Text verfügbar oder das Format wird nicht unterstützt.',
        'No readable extracted text was returned for this exact source version.':
          'Für diese Dokumentfassung ist kein lesbarer extrahierter Text verfügbar.',
        'The stored extraction does not cover the complete attachment; the available text was reviewed.':
          'Der verfügbare Text wurde geprüft; die Extraktion deckt den Anhang jedoch nicht vollständig ab.',
      }
      const reason = input.language?.startsWith('en')
        ? gap.reason
        : (germanReasons[gap.reason] ??
          'Der Quelleninhalt konnte nicht vollständig gelesen werden.')
      return `${source?.title ?? (input.language?.startsWith('en') ? 'Source unavailable' : 'Quelle nicht verfügbar')}: ${reason}`
    })
    const omittedFindingGaps = findings.flatMap((row, index) =>
      Array.isArray(row.source_refs_json) &&
      row.source_refs_json.every((ref) => allowedRefs.has(ref))
        ? []
        : [
            input.language?.startsWith('en')
              ? `Retained research entry ${index + 1} was not included because its sources are not currently authorized or resolvable.`
              : `Rechercheeintrag ${index + 1} wurde nicht aufgenommen, weil seine Quellen derzeit nicht freigegeben oder auflösbar sind.`,
          ]
    )
    const { assembleEvidenceResearchReport, evidenceReportService } =
      await import('../services/EvidenceReportService')
    const assembled = assembleEvidenceResearchReport({
      title: input.title,
      language: input.language,
      findings: reportFindings,
      sources,
      limitations: [
        ...input.limitations,
        ...namedGaps,
        ...omittedFindingGaps,
        ...(Array.isArray(preparation.unavailable_refs) && preparation.unavailable_refs.length > 0
          ? [input.language?.startsWith('en')
            ? `${preparation.unavailable_refs.length} source references could not be registered as current readable sources and are excluded from the report evidence.`
            : `${preparation.unavailable_refs.length} Quellen konnten nicht als aktuell lesbare Quellen zugeordnet werden und sind nicht als Belege im Bericht enthalten.`] : []),
        ...(findings.length > reportFindings.length
          ? [
              input.language?.startsWith('en')
                ? `${findings.length - reportFindings.length} retained entries could not be included because their sources are not currently authorized or resolvable.`
                : `${findings.length - reportFindings.length} überlieferte Einträge konnten nicht aufgenommen werden, weil ihre Quellen derzeit nicht freigegeben oder auflösbar sind.`,
            ]
          : []),
      ],
    })
    input.signal.throwIfAborted()
    let artifacts: import('../services/EvidenceReportService').EvidenceReportCreateResult
    try {
      artifacts = await this.withActiveLease(
        input.tenantId,
        input.fence,
        async () => {
          input.signal.throwIfAborted()
          return evidenceReportService.create({
            tenantId: input.tenantId,
            agentId: input.agentId ?? input.actorUserId,
            userId: input.actorUserId,
            title: input.title,
            markdown: assembled.markdown,
            formats: ['markdown', 'pdf'],
            sources,
            status: 'final',
          })
        },
        input.runId
      )
      if (!artifacts.report.note_id || !artifacts.report.pdf_asset_id || !artifacts.report.pdf_url)
        throw new Error('EVIDENCE_REPORT_ARTIFACT_MISSING')
    } catch (error) {
      input.signal.throwIfAborted()
      if (error instanceof Error && /LEASE_LOST|REQUESTER_CHANGED/.test(error.message)) throw error
      const { redactSensitiveErrorMessage } =
        await import('../services/logging/SensitiveLogRedaction')
      const reason = redactSensitiveErrorMessage(
        error instanceof Error ? error : new Error(String(error))
      )
      const code =
        typeof record(error).code === 'string'
          ? String(record(error).code)
          : 'ARTIFACT_GENERATION_FAILED'
      await this.withActiveLease(
        input.tenantId,
        input.fence,
        async (transaction) => {
          await (transaction as any)
            .updateTable('evidence_research_run')
            .set({
              coverage_status: 'blocked',
              progress_key: 'workplanner.report_artifacts',
              progress_label: input.language?.startsWith('en')
                ? 'Report and PDF generation is incomplete.'
                : 'Bericht und PDF konnten nicht vollständig erstellt werden.',
              status_message: reason,
              result_json: jsonb({ ...existing, report_artifact_error: { code, reason } }),
              next_cursor_json: jsonb({ phase: 'report_artifacts', code, reason }),
              updated_at: new Date(),
            })
            .where('tenant_id', '=', input.tenantId)
            .where('id', '=', input.runId)
            .execute()
        },
        input.runId
      )
      // The existing WorkPlanner attempt/backoff policy is the only retry owner.
      // Permanent policy/validation errors remain visible failures with their cause.
      throw error
    }
    input.signal.throwIfAborted()
    const reviewedThreads = new Set(sourceReview.reviewed_thread_ids)
    const manifest = {
      scope_revision: revision,
      source_refs: refs,
      thread_ids: assembled.thread_ids,
      reviewed_thread_ids: assembled.reviewed_thread_ids.filter((id) => reviewedThreads.has(id)),
      message_ids: assembled.message_ids,
      entry_count: assembled.entry_count,
      limitations: assembled.limitations,
    }
    const omittedEntries = findings.length - reportFindings.length
    const sourceCoverageComplete =
      input.sourceCoverageComplete &&
      sourceReview.total_scope_known === true &&
      omittedEntries === 0 &&
      [sourceReview.threads, sourceReview.mails, sourceReview.attachments].every(
        (counts) => counts.pending === 0 && counts.unavailable === 0
      )
    const document = {
      title: artifacts.report.title,
      note_id: artifacts.report.note_id,
      note_url: artifacts.report.note_url,
      pdf_asset_id: artifacts.report.pdf_asset_id,
      pdf_url: artifacts.report.pdf_url,
      entry_count: assembled.entry_count,
      source_ref_count: refs.length,
      source_review: {
        threads: sourceReview.threads,
        mails: sourceReview.mails,
        attachments: sourceReview.attachments,
        total_scope_known: sourceReview.total_scope_known,
      },
      source_coverage_complete: sourceCoverageComplete,
      source_entries_omitted: omittedEntries,
      gap_count: assembled.limitations.length,
      gaps_preview: assembled.limitations.slice(0, 16),
      gaps_preview_omitted_count: Math.max(0, assembled.limitations.length - 16),
      gap_details_url: artifacts.report.note_url,
    }
    await this.withActiveLease(
      input.tenantId,
      input.fence,
      async (transaction) => {
        input.signal.throwIfAborted()
        await (transaction as any)
          .updateTable('evidence_research_run')
          .set({
            report_markdown: assembled.markdown,
            report_note_id: artifacts.report.note_id,
            report_pdf_asset_id: artifacts.report.pdf_asset_id,
            sources_json: jsonb(artifacts.sources),
            result_json: jsonb({
              ...existing,
              report_document: document,
              report_manifest: manifest,
              source_review: sourceReview,
            }),
            next_cursor_json: null,
            updated_at: new Date(),
          })
          .where('tenant_id', '=', input.tenantId)
          .where('id', '=', input.runId)
          .execute()
      },
      input.runId
    )
    return { pending: false, document }
  }

  async finalizeProjection(input: {
    tenantId: string
    runId: string
    fence: EvidenceResearchWriteFence
    finalPack: Record<string, unknown>
    partial: boolean
  }) {
    const now = new Date()
    const progressDisplay = evidenceResearchResultReadyDisplay()
    const evidenceRefs = input.finalPack.report_format === 'chronological_activity' ? [] : boundedStrings(input.finalPack.evidence_refs, 128)
    const answer = boundedEvidenceResearchText(input.finalPack.answer, 24_000)
    const finalCoverageStatus = record(input.finalPack.coverage).status
    const persistedCoverageStatus =
      typeof finalCoverageStatus === 'string' &&
      ['not_started', 'in_progress', 'sufficient', 'complete', 'partial', 'blocked'].includes(
        finalCoverageStatus
      )
        ? finalCoverageStatus
        : undefined
    const coverageStatus =
      persistedCoverageStatus === undefined
        ? input.partial
          ? 'partial'
          : 'complete'
        : input.partial && persistedCoverageStatus === 'complete'
          ? 'partial'
          : persistedCoverageStatus
    // Every read web page remains in the source index, including uncited pages.
    const webCandidates = await this.listCandidates({ tenantId: input.tenantId, runId: input.runId,
      partitionKey: 'web', sourceKinds: ['document'], limit: 500 })
    const requester = await (this.db as any).selectFrom('evidence_research_run').select('user_id')
      .where('tenant_id', '=', input.tenantId).where('id', '=', input.runId).executeTakeFirst()
    const sourceRefs = [...new Set([...evidenceRefs, ...webCandidates.map(candidate => candidate.source_ref)])].slice(0, 256)
    const mailRefs = sourceRefs.filter(
      (ref) => ref.startsWith('email_message:') || ref.startsWith('email_attachment:')
    )
    const nonMailRefs = sourceRefs.filter((ref) => !mailRefs.includes(ref))
    const failedSources = (refs: string[]) =>
      refs.map((ref) => ({
        ref: ref.slice(0, 1_024),
        kind: 'evidence_ref' as const,
        source_kind: sourceKindFromRef(ref),
        title: null,
        occurred_at: null,
        sender: null,
        recipients: [] as string[],
        parent_ref: null,
        backing_state: 'unavailable' as const,
        resolution_failed: true,
      }))
    // Non-mail references remain outside the lease. Mail metadata is intentionally
    // never resolved tenant-wide: it is bound to the persisted requester below.
    const resolvedNonMailSources = await resolveEvidenceSources(this.db, {
      tenantId: input.tenantId,
      userId: requester?.user_id ?? null,
      refs: nonMailRefs,
    }).catch((error: unknown) => {
      // Never silently. The 2026-07-28 canary shipped 23 sources with null title
      // and no source_kind — the fallback shape — and nothing recorded why, so the
      // dossier was unauditable and the cause was unrecoverable after the fact.
      // Message and counts only: refs and subjects are tenant content (SEC-001).
      console.error(
        '[evidence-research] source resolution failed, shipping bare refs:',
        JSON.stringify({
          run_id: input.runId,
          ref_count: nonMailRefs.length,
          error: error instanceof Error ? error.message.slice(0, 300) : 'unknown',
        })
      )
      return failedSources(nonMailRefs)
    })
    await this.withActiveLease(
      input.tenantId,
      input.fence,
      async (transaction) => {
        let resolvedMailSources: Awaited<ReturnType<typeof resolveEvidenceSources>> = []
        if (mailRefs.length > 0) {
          // Kysely's Transaction does not expose a callback savepoint API. Use a fixed
          // internal PostgreSQL savepoint so optional registration/read failure does not
          // poison the active-lease transaction that persists the final answer.
          await sql`SAVEPOINT evidence_research_mail_sources`.execute(transaction)
          try {
            const researchRun = await (transaction as any)
              .selectFrom('evidence_research_run')
              .select('user_id')
              .where('tenant_id', '=', input.tenantId)
              .where('id', '=', input.runId)
              .executeTakeFirst()
            const requesterUserId =
              typeof researchRun?.user_id === 'string' ? researchRun.user_id : null
            const registration = new PreparedObjectRegistrationService(transaction)
            await registration.registerEvidenceResearchFinalPackEmailRefs({
              tenantId: input.tenantId,
              requesterUserId,
              refs: mailRefs,
            })
            resolvedMailSources = await resolveEvidenceSources(transaction, {
              tenantId: input.tenantId,
              userId: requesterUserId,
              refs: mailRefs,
            })
            await sql`RELEASE SAVEPOINT evidence_research_mail_sources`.execute(transaction)
          } catch (error: unknown) {
            await sql`ROLLBACK TO SAVEPOINT evidence_research_mail_sources`.execute(transaction)
            await sql`RELEASE SAVEPOINT evidence_research_mail_sources`.execute(transaction)
            // Registration and the owner-bound projection are optional appendix work.
            // The savepoint rolls back only this work; the final answer still persists
            // under the original active lease, with no complete email claim.
            console.error(
              '[evidence-research] mail source materialization failed, shipping unavailable refs:',
              JSON.stringify({
                run_id: input.runId,
                ref_count: mailRefs.length,
                error_class:
                  error instanceof Error ? error.constructor.name.slice(0, 80) : 'unknown',
              })
            )
            resolvedMailSources = failedSources(mailRefs)
          }
        }
        const resolvedByRef = new Map(
          [...resolvedNonMailSources, ...resolvedMailSources].map((source) => [source.ref, source])
        )
        const preparedReport = input.finalPack.report_format === 'chronological_activity'
          ? await (transaction as any).selectFrom('evidence_research_run')
            .select(['report_markdown', 'report_note_id', 'report_pdf_asset_id', 'sources_json', 'result_json'])
            .where('tenant_id', '=', input.tenantId).where('id', '=', input.runId).executeTakeFirstOrThrow()
          : null
        if (preparedReport && (!preparedReport.report_note_id || !preparedReport.report_pdf_asset_id || !preparedReport.report_markdown)) throw new Error('EVIDENCE_RESEARCH_REPORT_ARTIFACTS_NOT_READY')
        const webByRef = new Map(webCandidates.map(candidate => [candidate.source_ref, candidate]))
        const resolvedSources = sourceRefs.map((ref) => {
          const source = resolvedByRef.get(ref) ?? failedSources([ref])[0]!
          const webCandidate = webByRef.get(ref)
          return record(source).source_scope === 'web' && webCandidate
            ? { ...source, limitations: completeCoverageStrings(webCandidate.metadata.limitations) }
            : source
        })
        await (transaction as any)
          .updateTable('evidence_research_run')
          .set({
            status: input.partial ? 'completed_with_warnings' : 'completed',
            status_message: input.finalPack.empty_results_confirmed === true
              ? record(input.finalPack.coverage).empty_scope_confirmed === true
                ? 'Nothing found: the selected mailboxes contain no readable mail.'
                : 'Nothing found in the searched sources.' : input.partial
              ? 'Evidence research completed with explicit limitations.'
              : 'Evidence research completed.',
            progress_key: 'workplanner.final_pack',
            progress_label: progressDisplay.progress_label,
            coverage_status: coverageStatus,
            coverage_json: persistedCoverage(record(input.finalPack.coverage), input.runId),
            result_json: jsonb(preparedReport ? { ...record(preparedReport.result_json), ...input.finalPack } : input.finalPack),
            sources_json: preparedReport ? jsonb(preparedReport.sources_json) : jsonb(resolvedSources),
            report_markdown: preparedReport ? preparedReport.report_markdown : answer,
            next_cursor_json: null,
            completed_at: now,
            updated_at: now,
          })
          .where('tenant_id', '=', input.tenantId)
          .where('id', '=', input.runId)
          .where('execution_strategy', '=', 'workplanner_v2')
          .where('status', 'not in', ['cancelled'])
          .execute()
      },
      input.runId
    )
    return progressDisplay
  }
}
