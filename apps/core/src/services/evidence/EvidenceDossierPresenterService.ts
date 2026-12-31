import { createHash } from 'node:crypto'

import { redactSensitiveText } from '../logging/SensitiveLogRedaction'
import type { EvidenceDossierRecord, EvidenceSourceSnapshot } from './EvidenceDossierService'
import type { EvidenceClaimStatus } from './EvidenceSynthesizerService'

export const EVIDENCE_DOSSIER_CHAT_PROJECTION_SCHEMA = 'sara.evidence-dossier-chat-projection.v1'
export const EVIDENCE_DOSSIER_AUDIT_PROJECTION_SCHEMA = 'sara.evidence-dossier-audit-projection.v1'
export const EVIDENCE_DOSSIER_BOUNDED_EXPORT_SCHEMA =
  'sara.evidence-dossier-bounded-audit-export.v1'

export const DEFAULT_EVIDENCE_DOSSIER_EXPORT_PAGE_BYTES = 64 * 1024
export const DEFAULT_EVIDENCE_DOSSIER_EXPORT_TOTAL_BYTES = 4 * 1024 * 1024

type CountMap = Record<string, number>

export interface EvidenceDossierSourceVisibilityProjection {
  visible_count: number
  hidden_count: number
  total_count: number
}

export interface EvidenceDossierClaimProjection {
  claim_key: string
  claim_type: string
  claim_text: string
  status: EvidenceClaimStatus
  confidence_score: number | null
  contradiction_state: 'none' | 'possible' | 'confirmed' | 'resolved'
  visual_verification_status:
    | 'not_requested'
    | 'pending'
    | 'verified'
    | 'not_applicable'
    | 'unavailable'
    | 'blocked_by_policy'
  evidence_refs: string[]
  contradiction_refs: string[]
  visual_page_refs: string[]
  limitations: string[]
}

export interface EvidenceDossierFileProjection {
  file_key: string
  source_ref: string
  display_name: string | null
  relevance: 'primary' | 'supporting' | 'context' | 'excluded'
  verification_status: 'verified' | 'partial' | 'metadata_only' | 'unavailable'
  media_type: string | null
  content_hash: string | null
  evidence_refs: string[]
  visual_page_refs: string[]
  limitations: string[]
}

export interface EvidenceDossierContactProjection {
  person_key: string
  source_ref: string | null
  display_name: string
  role_text: string | null
  relevance: 'primary' | 'supporting' | 'context' | 'excluded'
  evidence_scope: string[]
  evidence_refs: string[]
}

export interface EvidenceDossierFalsePositiveProjection {
  candidate_ref: string
  candidate_label: string
  disposition: 'excluded' | 'demoted'
  strength_score: number | null
  exclusion_reason: string
  evidence_refs: string[]
}

export interface EvidenceDossierLimitationProjection {
  limitation_key: string
  category: string
  severity: 'low' | 'medium' | 'high'
  statement: string
  source_refs: string[]
}

export interface EvidenceDossierReproductionStepProjection {
  step_number: number
  operation_key: string
  instruction: string
  status: 'pending' | 'completed' | 'failed' | 'blocked' | 'skipped'
  input_refs: string[]
}

export interface EvidenceDossierCoverageProjection {
  sources: EvidenceDossierSourceVisibilityProjection
  claims: { total: number; by_status: CountMap }
  chains: { total: number; by_quality: CountMap; by_status: CountMap }
  files: { total: number; by_verification_status: CountMap; by_relevance: CountMap }
  people: { total: number; by_relevance: CountMap }
  false_positives: { total: number; by_disposition: CountMap }
  limitations: { total: number; by_severity: CountMap }
  reproduction_steps: { total: number; by_status: CountMap }
}

export interface EvidenceDossierFreshnessProjection {
  status: EvidenceDossierRecord['freshness_status']
  created_at: string
  updated_at: string
}

export interface EvidenceDossierContradictionProjection {
  status: EvidenceDossierRecord['contradiction_status']
  contradicted_claim_count: number
  contradiction_reference_count: number
}

export interface EvidenceDossierChatProjection {
  schema: typeof EVIDENCE_DOSSIER_CHAT_PROJECTION_SCHEMA
  projection: 'agent_chat_summary'
  dossier: {
    dossier_ref: string
    dossier_version: string
    case_type: string
    goal: string
    status: EvidenceDossierRecord['status']
    budget_profile: EvidenceDossierRecord['budget_profile']
    trust_score: number | null
  }
  source_visibility: EvidenceDossierSourceVisibilityProjection
  coverage: EvidenceDossierCoverageProjection
  freshness: EvidenceDossierFreshnessProjection
  contradictions: EvidenceDossierContradictionProjection
  results: {
    claims: EvidenceDossierClaimProjection[]
    files: EvidenceDossierFileProjection[]
    people: EvidenceDossierContactProjection[]
    omitted: { claims: number; files: number; people: number }
  }
  exclusions: {
    false_positives: EvidenceDossierFalsePositiveProjection[]
    omitted: number
  }
  limitations: {
    dossier: EvidenceDossierLimitationProjection[]
    omitted: number
  }
  reproduction: {
    steps: EvidenceDossierReproductionStepProjection[]
    omitted: number
  }
}

export interface EvidenceDossierAuditProjection {
  schema: typeof EVIDENCE_DOSSIER_AUDIT_PROJECTION_SCHEMA
  projection: 'audit_export'
  dossier: EvidenceDossierChatProjection['dossier'] & {
    created_at: string
    updated_at: string
  }
  source_visibility: EvidenceDossierSourceVisibilityProjection
  visible_sources: EvidenceSourceSnapshot[]
  coverage: EvidenceDossierCoverageProjection
  freshness: EvidenceDossierFreshnessProjection
  contradictions: EvidenceDossierContradictionProjection
  results: {
    claims: EvidenceDossierClaimProjection[]
    chains: Array<{
      chain_key: string
      root_ref: string
      status: 'active' | 'stale' | 'unavailable' | 'blocked_by_policy'
      chain_quality: 'complete' | 'partial' | 'metadata_only'
      source_refs: string[]
      steps: Array<{ operation: string; source_ref?: string }>
      missing_steps: string[]
      limitations: string[]
    }>
    files: EvidenceDossierFileProjection[]
    people: EvidenceDossierContactProjection[]
  }
  exclusions: { false_positives: EvidenceDossierFalsePositiveProjection[] }
  limitations: { dossier: EvidenceDossierLimitationProjection[] }
  reproduction: { steps: EvidenceDossierReproductionStepProjection[] }
}

export interface EvidenceDossierChatProjectionOptions {
  max_claims?: number
  max_files?: number
  max_people?: number
  max_false_positives?: number
  max_limitations?: number
  max_reproduction_steps?: number
}

export interface EvidenceDossierAuditExportOptions {
  max_page_bytes?: number
  max_total_bytes?: number
}

export interface EvidenceDossierAuditExportPage {
  schema: typeof EVIDENCE_DOSSIER_BOUNDED_EXPORT_SCHEMA
  projection_schema: typeof EVIDENCE_DOSSIER_AUDIT_PROJECTION_SCHEMA
  dossier_ref: string
  dossier_version: string
  content_sha256: string
  content_bytes: number
  page_number: number
  page_count: number
  encoding: 'base64-json'
  content_chunk: string
}

const DEFAULT_CHAT_LIMITS: Required<EvidenceDossierChatProjectionOptions> = {
  max_claims: 12,
  max_files: 8,
  max_people: 8,
  max_false_positives: 6,
  max_limitations: 8,
  max_reproduction_steps: 6,
}

function countBy(values: readonly (string | null | undefined)[]): CountMap {
  const counts: CountMap = {}
  for (const value of values) {
    const key = value ?? 'unknown'
    counts[key] = (counts[key] ?? 0) + 1
  }
  return counts
}

function uniqueVisibleRefs(refs: readonly string[] | undefined, visible: Set<string>): string[] {
  return [...new Set(refs ?? [])].filter((ref) => visible.has(ref))
}

function sourceVisibility(
  record: EvidenceDossierRecord
): EvidenceDossierSourceVisibilityProjection {
  const visibleCount = record.source_snapshots.length
  const hiddenCount = Math.max(0, record.hidden_source_count)
  return {
    visible_count: visibleCount,
    hidden_count: hiddenCount,
    total_count: visibleCount + hiddenCount,
  }
}

function claimProjection(
  record: EvidenceDossierRecord,
  visible: Set<string>
): EvidenceDossierClaimProjection[] {
  return record.claims.map((claim) => ({
    claim_key: claim.claim_key,
    claim_type: claim.claim_type,
    claim_text: redactSensitiveText(claim.claim_text),
    status: claim.status,
    confidence_score: claim.confidence_score ?? null,
    contradiction_state: claim.contradiction_state ?? 'none',
    visual_verification_status: claim.visual_verification_status ?? 'not_requested',
    evidence_refs: uniqueVisibleRefs(claim.evidence_refs, visible),
    contradiction_refs: uniqueVisibleRefs(claim.contradiction_refs, visible),
    visual_page_refs: uniqueVisibleRefs(claim.visual_page_refs, visible),
    limitations: [...new Set(claim.limitations ?? [])].map(redactSensitiveText),
  }))
}

function fileProjection(
  record: EvidenceDossierRecord,
  visible: Set<string>
): EvidenceDossierFileProjection[] {
  return record.files
    .filter((file) => visible.has(file.source_ref))
    .map((file) => ({
      file_key: file.file_key,
      source_ref: file.source_ref,
      display_name: file.display_name ? redactSensitiveText(file.display_name) : null,
      relevance: file.relevance ?? 'supporting',
      verification_status: file.verification_status ?? 'metadata_only',
      media_type: file.media_type ?? null,
      content_hash: file.content_hash ?? null,
      evidence_refs: uniqueVisibleRefs(file.evidence_refs, visible),
      visual_page_refs: uniqueVisibleRefs(file.visual_page_refs, visible),
      limitations: [...new Set(file.limitations ?? [])].map(redactSensitiveText),
    }))
}

function peopleProjection(
  record: EvidenceDossierRecord,
  visible: Set<string>
): EvidenceDossierContactProjection[] {
  return record.people
    .filter((person) => !person.source_ref || visible.has(person.source_ref))
    .map((person) => ({
      person_key: person.person_key,
      source_ref: person.source_ref && visible.has(person.source_ref) ? person.source_ref : null,
      display_name: redactSensitiveText(person.display_name),
      role_text: person.role_text ? redactSensitiveText(person.role_text) : null,
      relevance: person.relevance ?? 'supporting',
      evidence_scope: [...new Set(person.evidence_scope ?? [])],
      evidence_refs: uniqueVisibleRefs(person.evidence_refs, visible),
    }))
}

function falsePositiveProjection(
  record: EvidenceDossierRecord,
  visible: Set<string>
): EvidenceDossierFalsePositiveProjection[] {
  return record.false_positives
    .filter((candidate) => visible.has(candidate.candidate_ref))
    .map((candidate) => ({
      candidate_ref: candidate.candidate_ref,
      candidate_label: redactSensitiveText(candidate.candidate_label),
      disposition: candidate.disposition ?? 'excluded',
      strength_score: candidate.strength_score ?? null,
      exclusion_reason: redactSensitiveText(candidate.exclusion_reason),
      evidence_refs: uniqueVisibleRefs(candidate.evidence_refs, visible),
    }))
}

function limitationProjection(
  record: EvidenceDossierRecord,
  visible: Set<string>
): EvidenceDossierLimitationProjection[] {
  return record.limitations.map((limitation) => ({
    limitation_key: limitation.limitation_key,
    category: redactSensitiveText(limitation.category),
    severity: limitation.severity ?? 'medium',
    statement: redactSensitiveText(limitation.statement),
    source_refs: uniqueVisibleRefs(limitation.source_refs, visible),
  }))
}

function reproductionProjection(
  record: EvidenceDossierRecord,
  visible: Set<string>
): EvidenceDossierReproductionStepProjection[] {
  return record.reproduction_steps.map((step) => ({
    step_number: step.step_number,
    operation_key: step.operation_key,
    instruction: redactSensitiveText(step.instruction),
    status: step.status ?? 'pending',
    input_refs: uniqueVisibleRefs(step.input_refs, visible),
  }))
}

function coverageProjection(
  record: EvidenceDossierRecord,
  claims: EvidenceDossierClaimProjection[],
  files: EvidenceDossierFileProjection[],
  people: EvidenceDossierContactProjection[],
  falsePositives: EvidenceDossierFalsePositiveProjection[],
  limitations: EvidenceDossierLimitationProjection[],
  reproductionSteps: EvidenceDossierReproductionStepProjection[]
): EvidenceDossierCoverageProjection {
  return {
    sources: sourceVisibility(record),
    claims: { total: claims.length, by_status: countBy(claims.map((claim) => claim.status)) },
    chains: {
      total: record.chains.length,
      by_quality: countBy(record.chains.map((chain) => chain.chain_quality)),
      by_status: countBy(record.chains.map((chain) => chain.status ?? 'active')),
    },
    files: {
      total: files.length,
      by_verification_status: countBy(files.map((file) => file.verification_status)),
      by_relevance: countBy(files.map((file) => file.relevance)),
    },
    people: {
      total: people.length,
      by_relevance: countBy(people.map((person) => person.relevance)),
    },
    false_positives: {
      total: falsePositives.length,
      by_disposition: countBy(falsePositives.map((candidate) => candidate.disposition)),
    },
    limitations: {
      total: limitations.length,
      by_severity: countBy(limitations.map((limitation) => limitation.severity)),
    },
    reproduction_steps: {
      total: reproductionSteps.length,
      by_status: countBy(reproductionSteps.map((step) => step.status)),
    },
  }
}

function freshnessProjection(record: EvidenceDossierRecord): EvidenceDossierFreshnessProjection {
  return {
    status: record.freshness_status,
    created_at: record.created_at.toISOString(),
    updated_at: record.updated_at.toISOString(),
  }
}

function contradictionProjection(
  record: EvidenceDossierRecord,
  claims: EvidenceDossierClaimProjection[]
): EvidenceDossierContradictionProjection {
  return {
    status: record.contradiction_status,
    contradicted_claim_count: claims.filter((claim) => claim.status === 'contradicted').length,
    contradiction_reference_count: claims.reduce(
      (count, claim) => count + claim.contradiction_refs.length,
      0
    ),
  }
}

function dossierProjection(
  record: EvidenceDossierRecord
): EvidenceDossierChatProjection['dossier'] {
  return {
    dossier_ref: record.dossier_ref,
    dossier_version: record.dossier_version,
    case_type: record.case_type,
    goal: redactSensitiveText(record.goal),
    status: record.status,
    budget_profile: record.budget_profile,
    trust_score: record.trust_score,
  }
}

function boundedLimit(value: number | undefined, fallback: number): number {
  if (!Number.isFinite(value)) return fallback
  return Math.max(0, Math.min(100, Math.floor(value ?? fallback)))
}

function boundedBytes(value: number | undefined, fallback: number, maximum: number): number {
  if (!Number.isFinite(value)) return fallback
  return Math.max(2_048, Math.min(maximum, Math.floor(value ?? fallback)))
}

function sha256(value: Buffer): string {
  return createHash('sha256').update(value).digest('hex')
}

function buildExportPages(input: {
  projection: EvidenceDossierAuditProjection
  maxPageBytes: number
  maxTotalBytes: number
}): EvidenceDossierAuditExportPage[] {
  const content = Buffer.from(JSON.stringify(input.projection), 'utf8')
  if (content.byteLength > input.maxTotalBytes) {
    throw new Error(
      `EVIDENCE_DOSSIER_EXPORT_TOO_LARGE: ${content.byteLength} bytes exceeds ${input.maxTotalBytes}`
    )
  }

  const contentHash = sha256(content)
  let chunkBytes = Math.max(1, Math.floor((input.maxPageBytes - 1_024) * 0.7))
  while (chunkBytes > 0) {
    const chunks: Buffer[] = []
    for (let offset = 0; offset < content.byteLength; offset += chunkBytes) {
      chunks.push(content.subarray(offset, Math.min(content.byteLength, offset + chunkBytes)))
    }
    if (chunks.length === 0) chunks.push(Buffer.alloc(0))
    const pages = chunks.map(
      (chunk, index): EvidenceDossierAuditExportPage => ({
        schema: EVIDENCE_DOSSIER_BOUNDED_EXPORT_SCHEMA,
        projection_schema: EVIDENCE_DOSSIER_AUDIT_PROJECTION_SCHEMA,
        dossier_ref: input.projection.dossier.dossier_ref,
        dossier_version: input.projection.dossier.dossier_version,
        content_sha256: contentHash,
        content_bytes: content.byteLength,
        page_number: index + 1,
        page_count: chunks.length,
        encoding: 'base64-json',
        content_chunk: chunk.toString('base64'),
      })
    )
    if (
      pages.every((page) => Buffer.byteLength(JSON.stringify(page), 'utf8') <= input.maxPageBytes)
    ) {
      return pages
    }
    chunkBytes = Math.floor(chunkBytes * 0.8)
  }
  throw new Error('EVIDENCE_DOSSIER_EXPORT_PAGE_BUDGET_TOO_SMALL')
}

export function restoreEvidenceDossierAuditExport(
  pages: readonly EvidenceDossierAuditExportPage[]
): EvidenceDossierAuditProjection {
  if (pages.length === 0) throw new Error('EVIDENCE_DOSSIER_EXPORT_EMPTY')
  const ordered = [...pages].sort((left, right) => left.page_number - right.page_number)
  const first = ordered[0]
  if (
    ordered.length !== first.page_count ||
    ordered.some(
      (page, index) =>
        page.schema !== EVIDENCE_DOSSIER_BOUNDED_EXPORT_SCHEMA ||
        page.projection_schema !== EVIDENCE_DOSSIER_AUDIT_PROJECTION_SCHEMA ||
        page.page_number !== index + 1 ||
        page.page_count !== first.page_count ||
        page.dossier_ref !== first.dossier_ref ||
        page.dossier_version !== first.dossier_version ||
        page.content_sha256 !== first.content_sha256 ||
        page.content_bytes !== first.content_bytes
    )
  ) {
    throw new Error('EVIDENCE_DOSSIER_EXPORT_INCOMPLETE_OR_MIXED')
  }
  const content = Buffer.concat(ordered.map((page) => Buffer.from(page.content_chunk, 'base64')))
  if (content.byteLength !== first.content_bytes || sha256(content) !== first.content_sha256) {
    throw new Error('EVIDENCE_DOSSIER_EXPORT_INTEGRITY_ERROR')
  }
  return JSON.parse(content.toString('utf8')) as EvidenceDossierAuditProjection
}

export class EvidenceDossierPresenterService {
  toChatProjection(
    record: EvidenceDossierRecord,
    options: EvidenceDossierChatProjectionOptions = {}
  ): EvidenceDossierChatProjection {
    const visible = new Set(record.source_snapshots.map((snapshot) => snapshot.source_ref))
    const claims = claimProjection(record, visible)
    const files = fileProjection(record, visible)
    const people = peopleProjection(record, visible)
    const falsePositives = falsePositiveProjection(record, visible)
    const limitations = limitationProjection(record, visible)
    const reproductionSteps = reproductionProjection(record, visible)
    const coverage = coverageProjection(
      record,
      claims,
      files,
      people,
      falsePositives,
      limitations,
      reproductionSteps
    )
    const limits = {
      max_claims: boundedLimit(options.max_claims, DEFAULT_CHAT_LIMITS.max_claims),
      max_files: boundedLimit(options.max_files, DEFAULT_CHAT_LIMITS.max_files),
      max_people: boundedLimit(options.max_people, DEFAULT_CHAT_LIMITS.max_people),
      max_false_positives: boundedLimit(
        options.max_false_positives,
        DEFAULT_CHAT_LIMITS.max_false_positives
      ),
      max_limitations: boundedLimit(options.max_limitations, DEFAULT_CHAT_LIMITS.max_limitations),
      max_reproduction_steps: boundedLimit(
        options.max_reproduction_steps,
        DEFAULT_CHAT_LIMITS.max_reproduction_steps
      ),
    }

    return {
      schema: EVIDENCE_DOSSIER_CHAT_PROJECTION_SCHEMA,
      projection: 'agent_chat_summary',
      dossier: dossierProjection(record),
      source_visibility: coverage.sources,
      coverage,
      freshness: freshnessProjection(record),
      contradictions: contradictionProjection(record, claims),
      results: {
        claims: claims.slice(0, limits.max_claims),
        files: files.slice(0, limits.max_files),
        people: people.slice(0, limits.max_people),
        omitted: {
          claims: Math.max(0, claims.length - limits.max_claims),
          files: Math.max(0, files.length - limits.max_files),
          people: Math.max(0, people.length - limits.max_people),
        },
      },
      exclusions: {
        false_positives: falsePositives.slice(0, limits.max_false_positives),
        omitted: Math.max(0, falsePositives.length - limits.max_false_positives),
      },
      limitations: {
        dossier: limitations.slice(0, limits.max_limitations),
        omitted: Math.max(0, limitations.length - limits.max_limitations),
      },
      reproduction: {
        steps: reproductionSteps.slice(0, limits.max_reproduction_steps),
        omitted: Math.max(0, reproductionSteps.length - limits.max_reproduction_steps),
      },
    }
  }

  toAuditProjection(record: EvidenceDossierRecord): EvidenceDossierAuditProjection {
    const visible = new Set(record.source_snapshots.map((snapshot) => snapshot.source_ref))
    const claims = claimProjection(record, visible)
    const files = fileProjection(record, visible)
    const people = peopleProjection(record, visible)
    const falsePositives = falsePositiveProjection(record, visible)
    const limitations = limitationProjection(record, visible)
    const reproductionSteps = reproductionProjection(record, visible)

    return {
      schema: EVIDENCE_DOSSIER_AUDIT_PROJECTION_SCHEMA,
      projection: 'audit_export',
      dossier: {
        ...dossierProjection(record),
        created_at: record.created_at.toISOString(),
        updated_at: record.updated_at.toISOString(),
      },
      source_visibility: sourceVisibility(record),
      visible_sources: record.source_snapshots.map((snapshot) => ({ ...snapshot })),
      coverage: coverageProjection(
        record,
        claims,
        files,
        people,
        falsePositives,
        limitations,
        reproductionSteps
      ),
      freshness: freshnessProjection(record),
      contradictions: contradictionProjection(record, claims),
      results: {
        claims,
        chains: record.chains.map((chain) => ({
          chain_key: chain.chain_key,
          root_ref: visible.has(chain.root_ref) ? chain.root_ref : '',
          status: chain.status ?? 'active',
          chain_quality: chain.chain_quality,
          source_refs: uniqueVisibleRefs(chain.source_refs, visible),
          steps: (chain.steps ?? []).filter(
            (step) => !step.source_ref || visible.has(step.source_ref)
          ),
          missing_steps: [...new Set(chain.missing_steps ?? [])],
          limitations: [...new Set(chain.limitations ?? [])],
        })),
        files,
        people,
      },
      exclusions: { false_positives: falsePositives },
      limitations: { dossier: limitations },
      reproduction: { steps: reproductionSteps },
    }
  }

  toBoundedAuditExport(
    record: EvidenceDossierRecord,
    options: EvidenceDossierAuditExportOptions = {}
  ): EvidenceDossierAuditExportPage[] {
    return buildExportPages({
      projection: this.toAuditProjection(record),
      maxPageBytes: boundedBytes(
        options.max_page_bytes,
        DEFAULT_EVIDENCE_DOSSIER_EXPORT_PAGE_BYTES,
        DEFAULT_EVIDENCE_DOSSIER_EXPORT_PAGE_BYTES
      ),
      maxTotalBytes: boundedBytes(
        options.max_total_bytes,
        DEFAULT_EVIDENCE_DOSSIER_EXPORT_TOTAL_BYTES,
        DEFAULT_EVIDENCE_DOSSIER_EXPORT_TOTAL_BYTES
      ),
    })
  }
}
