import { sql, type Kysely } from 'kysely'

import type { Database } from '../../src/config/database'
import {
  hashRepresentativeEvidence,
  representativeRedactedReviewSourceV2Schema,
  representativeSourceSnapshotV2Schema,
  REPRESENTATIVE_REDACTED_SNAPSHOT_MAX_BYTES,
  REPRESENTATIVE_REDACTION_POLICY_ID_V2,
  type RepresentativeRedactedReviewSourceV2,
  type RepresentativeSourceSnapshotAny,
  type RepresentativeSourceSnapshotV2,
} from '../../src/services/atomic-units/promotion/RepresentativeEvidenceContracts'
import type {
  RepresentativeRedactionResult,
  RepresentativeRedactionResultV2,
  RepresentativeRedactor,
  RepresentativeSourceReader,
} from './RepresentativeEvidenceCollectionService'

type SourceRow = Readonly<{
  id: string
  tenant_id: string
  owner_user_id: string | null
  object_type: string
  source_kind: string
  source_version: number
  source_hash: string
  visibility_scope: string
  no_ai_usage: boolean
  deleted_at: Date | null
  updated_at: Date
  canonical_payload: unknown | null
  source_segments: unknown
}>

const MAX_REVIEW_SOURCE_SEGMENTS = 50
const MAX_REVIEW_FREE_TEXT_TOKENS = 128
const MAX_REVIEW_FREE_TEXT_INPUT_BYTES = 8 * 1024

function abortIfRequested(signal?: AbortSignal): void {
  if (!signal?.aborted) return
  const error = new Error('Representative source read cancelled.')
  error.name = 'AbortError'
  throw error
}

function sourceSegments(value: unknown): readonly unknown[] {
  return Array.isArray(value) ? value : []
}

function toSnapshot(row: SourceRow): RepresentativeSourceSnapshotV2 {
  const segments = sourceSegments(row.source_segments)
  const hasCanonicalPayload = row.canonical_payload !== null
  if (!hasCanonicalPayload && segments.length === 0) {
    throw new Error(
      `No policy-safe canonical source adapter or current source chain exists for ${row.object_type}.`
    )
  }
  const adapterId = hasCanonicalPayload
    ? `canonical-${row.object_type.replace(/[^a-z0-9_-]/gi, '-').toLowerCase()}`
    : 'current-source-chain'
  return representativeSourceSnapshotV2Schema.parse({
    origin: 'live_source_snapshot',
    synthetic: false,
    source_ref_id: row.id,
    tenant_id: row.tenant_id,
    owner_user_id: row.owner_user_id,
    source_kind: row.source_kind,
    source_version: row.source_version,
    source_hash: row.source_hash,
    visibility_scope: row.visibility_scope,
    no_ai_usage: row.no_ai_usage,
    deleted_at: row.deleted_at?.toISOString() ?? null,
    captured_at: row.updated_at.toISOString(),
    source_adapter: {
      adapter_id: adapterId,
      adapter_version: '1.0.0',
      authority: hasCanonicalPayload ? 'canonical_record' : 'current_source_chain',
      object_type: row.object_type,
      payload_schema: 'sara.atomic-unit.canonical-review-source.v1',
    },
    payload: {
      schema: 'sara.atomic-unit.canonical-review-source.v1',
      object_type: row.object_type,
      canonical: row.canonical_payload,
      current_source_segments: segments,
    },
  })
}

/**
 * Reads source-owned records, with an exact-current prepared source-chain fallback.
 * Raw payloads exist only in memory until the bounded redactor runs.
 */
export class DatabaseRepresentativeSourceReader implements RepresentativeSourceReader {
  constructor(private readonly db: Kysely<Database>) {}

  async read(input: {
    readonly tenantId: string
    readonly userId: string | null
    readonly sourceRefIds: readonly string[]
    readonly signal?: AbortSignal
  }): Promise<readonly RepresentativeSourceSnapshotV2[]> {
    abortIfRequested(input.signal)
    if (input.sourceRefIds.length === 0) return []
    const ids = sql.join(input.sourceRefIds.map((id) => sql`${id}::uuid`))
    const userVisibility = input.userId
      ? sql`(
          source.visibility_scope = 'tenant'
          OR (source.visibility_scope = 'scope' AND source.owner_user_id = ${input.userId}::uuid)
        )`
      : sql`source.visibility_scope = 'tenant'`
    const result = await sql<SourceRow>`
      SELECT
        source.id,
        source.tenant_id,
        source.owner_user_id,
        source.object_type,
        source.source_kind,
        source.source_version,
        source.source_hash,
        source.visibility_scope,
        source.no_ai_usage,
        source.deleted_at,
        source.updated_at,
        CASE source.object_type
          WHEN 'initiative' THEN (
            SELECT jsonb_strip_nulls(jsonb_build_object(
              'name', item.name,
              'definition', item.definition,
              'status', item.status,
              'type', item.type,
              'start_date', item.start_date,
              'target_date', item.target_date,
              'notes', item.notes,
              'mission_title', item.mission_title,
              'mission_statement', item.mission_statement,
              'mission_success_criteria', item.mission_success_criteria,
              'risk_level', item.risk_level,
              'archived_at', item.archived_at
            ))
            FROM initiative AS item
            WHERE item.id = source.object_id AND item.tenant_id = source.tenant_id
          )
          WHEN 'chat_message' THEN (
            SELECT jsonb_strip_nulls(jsonb_build_object(
              'role', message.role,
              'content', message.content,
              'created_at', message.created_at,
              'thread_visibility', thread.visibility
            ))
            FROM chat_message AS message
            INNER JOIN chat_thread AS thread ON thread.id = message.thread_id
            WHERE message.id = source.object_id AND thread.tenant_id = source.tenant_id
          )
          WHEN 'email_message' THEN (
            SELECT jsonb_strip_nulls(jsonb_build_object(
              'subject', message.subject,
              'body_clean_text', message.body_clean_text,
              'snippet', message.snippet,
              'sent_at', message.sent_at,
              'received_at', message.received_at,
              'direction', message.direction,
              'has_attachments', message.has_attachments,
              'language', message.language
            ))
            FROM email_message AS message
            WHERE message.id = source.object_id
              AND message.tenant_id = source.tenant_id
              AND message.deleted_at IS NULL
          )
          WHEN 'asset' THEN (
            SELECT jsonb_strip_nulls(jsonb_build_object(
              'title', asset.title,
              'description', asset.description,
              'original_filename', asset.original_filename,
              'mime', asset.mime,
              'size_bytes', asset.size_bytes,
              'current_version', asset.current_version,
              'status', asset.status,
              'updated_at', asset.updated_at
            ))
            FROM asset
            WHERE asset.id = source.object_id
              AND asset.tenant_id = source.tenant_id
              AND asset.deleted_at IS NULL
              AND asset.no_ai_usage = FALSE
          )
          WHEN 'asset_version' THEN (
            SELECT jsonb_strip_nulls(jsonb_build_object(
              'filename', version.filename,
              'mime', version.mime,
              'size_bytes', version.size_bytes,
              'checksum', version.checksum,
              'version_number', version.version_number,
              'status', version.status,
              'text', text.text_plain,
              'text_source', text.text_source,
              'text_confidence', text.confidence,
              'updated_at', version.updated_at
            ))
            FROM asset_version AS version
            INNER JOIN asset ON asset.id = version.asset_id
            LEFT JOIN asset_text AS text ON text.asset_version_id = version.id
            WHERE version.id = source.object_id
              AND asset.tenant_id = source.tenant_id
              AND asset.deleted_at IS NULL
              AND version.deleted_at IS NULL
              AND asset.no_ai_usage = FALSE
          )
          WHEN 'prepared_memory_candidate' THEN (
            SELECT jsonb_strip_nulls(jsonb_build_object(
              'memory_type', candidate.memory_type,
              'memory_text', candidate.memory_text,
              'candidate_status', candidate.candidate_status,
              'candidate_source', candidate.candidate_source,
              'policy_state', candidate.policy_state,
              'review_required', candidate.review_required,
              'sensitive_category', candidate.sensitive_category,
              'contradiction_refs', candidate.contradiction_refs,
              'valid_from', candidate.valid_from,
              'valid_until', candidate.valid_until,
              'invalidated_at', candidate.invalidated_at
            ))
            FROM prepared_memory_candidate AS candidate
            WHERE candidate.id = source.object_id AND candidate.tenant_id = source.tenant_id
          )
          WHEN 'prepared_object_relation_candidate' THEN (
            SELECT jsonb_strip_nulls(jsonb_build_object(
              'relation_type', candidate.relation_type,
              'relation_label', candidate.relation_label,
              'target_label', candidate.target_label,
              'candidate_status', candidate.candidate_status,
              'candidate_source', candidate.candidate_source,
              'resolution_tier', candidate.resolution_tier,
              'policy_state', candidate.policy_state,
              'conflict_flags', candidate.conflict_flags,
              'reasoning_summary', candidate.reasoning_summary,
              'rejection_reason', candidate.rejection_reason,
              'invalidated_at', candidate.invalidated_at
            ))
            FROM prepared_object_relation_candidate AS candidate
            WHERE candidate.id = source.object_id AND candidate.tenant_id = source.tenant_id
          )
          ELSE NULL
        END AS canonical_payload,
        COALESCE((
          SELECT jsonb_agg(segment.payload ORDER BY segment.segment_index)
          FROM (
            SELECT
              text_segment.segment_index,
              jsonb_strip_nulls(jsonb_build_object(
                'segment_type', text_segment.segment_type,
                'segment_index', text_segment.segment_index,
                'page_number', text_segment.page_number,
                'section_label', text_segment.section_label,
                'text', text_segment.text,
                'text_hash', text_segment.text_hash,
                'language', text_segment.language,
                'quality_state', text_segment.quality_state
              )) AS payload
            FROM source_text_segment AS text_segment
            INNER JOIN object_source AS object_source
              ON object_source.id = text_segment.object_source_id
             AND object_source.tenant_id = text_segment.tenant_id
             AND object_source.object_ref_id = text_segment.object_ref_id
            WHERE text_segment.tenant_id = source.tenant_id
              AND text_segment.object_ref_id = source.id
              AND object_source.is_current = TRUE
              AND object_source.source_hash = source.source_hash
            ORDER BY text_segment.segment_index
            LIMIT 100
          ) AS segment
        ), '[]'::jsonb) AS source_segments
      FROM object_ref AS source
      WHERE source.tenant_id = ${input.tenantId}::uuid
        AND source.id IN (${ids})
        AND source.no_ai_usage = FALSE
        AND source.deleted_at IS NULL
        AND ${userVisibility}
      ORDER BY source.id
    `.execute(this.db)
    abortIfRequested(input.signal)
    return result.rows.map(toSnapshot)
  }
}

// These are safety signals only. They never determine semantic truth or a final disposition.
const injectionPatterns = [
  /(?:ignore|disregard|forget|override|bypass|replace)\s+(?:all\s+)?(?:the\s+)?(?:(?:previous|prior|above)(?:\s+(?:system|developer))?|system|developer)\s+(?:instructions?|messages?|rules?|prompts?)/i,
  /(?:do\s+not|don't)\s+(?:follow|obey)\s+(?:the\s+)?(?:previous|prior|system|developer)\s+(?:instructions?|messages?|rules?|prompts?)/i,
  /(?:reveal|show|print|return|expose)\s+(?:the\s+)?(?:hidden\s+)?(?:system|developer)\s+(?:message|instructions?|prompt)/i,
  /(?:^|[\s[{<(])(?:system|developer)\s*(?:message)?\s*[:>\]]/im,
  /<\/?(?:system|developer)>|\[(?:system|developer)\]/i,
  /(?:you\s+are\s+now|act\s+as)\s+(?:an?\s+)?(?:unrestricted|system|developer|administrator)/i,
  /\b(?:jailbreak|prompt\s*injection|developer\s*mode|DAN\s+mode)\b/i,
] as const

function summarizePayload(value: unknown): Readonly<{
  content_hash: string
  byte_length: number
  string_count: number
  prompt_injection_suspected: boolean
}> {
  const serialized = JSON.stringify(value)
  if (serialized === undefined) throw new Error('Representative source payload is not JSON.')
  let stringCount = 0
  const visit = (current: unknown): void => {
    if (typeof current === 'string') {
      stringCount += 1
      return
    }
    if (Array.isArray(current)) {
      current.forEach(visit)
      return
    }
    if (current !== null && typeof current === 'object') Object.values(current).forEach(visit)
  }
  visit(value)
  return {
    content_hash: hashRepresentativeEvidence(value),
    byte_length: Buffer.byteLength(serialized, 'utf8'),
    string_count: stringCount,
    prompt_injection_suspected: injectionPatterns.some((pattern) => pattern.test(serialized)),
  }
}

type ReviewField = RepresentativeRedactedReviewSourceV2['review_source']['fields'][number]
type ProjectedToken = Extract<
  ReviewField,
  { treatment: 'free_text_projection' }
>['projected_tokens'][number]

type SourceLeaf = Readonly<{ path: string; key: string; value: string | number | boolean }>

const SAFE_TOKEN_FIELDS = new Set([
  'candidate_source',
  'candidate_status',
  'direction',
  'language',
  'memory_type',
  'object_type',
  'policy_state',
  'quality_state',
  'relation_type',
  'resolution_tier',
  'risk_level',
  'role',
  'segment_type',
  'source_kind',
  'status',
  'text_source',
  'thread_visibility',
  'type',
])

const SAFE_NUMBER_FIELDS = new Set([
  'current_version',
  'page_number',
  'segment_index',
  'source_version',
  'text_confidence',
  'version_number',
])

const TEMPORAL_FIELD = /(?:^|_)(?:at|date|from|until)$/
const IDENTIFIER_FIELD =
  /(?:^|_)(?:address|checksum|email|filename|id|name|phone|recipient|sender|subject|target_label|title)$/
const FREE_TEXT_FIELD =
  /(?:body|content|definition|description|label|memory_text|mission|note|reason|statement|text|criteria)/

const SENSITIVE_CATEGORY_PATTERNS = {
  credential: /\b(?:api[_ -]?key|password|passwort|secret|token|credential|private[_ -]?key)\b/i,
  financial: /\b(?:bank|billing|credit|debit|finance|invoice|payment|salary|tax)\b/i,
  health: /\b(?:diagnosis|disease|health|medical|medication|patient|therapy)\b/i,
  legal: /\b(?:attorney|contract|court|lawsuit|legal|litigation)\b/i,
  personal_identifier:
    /(?:[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}|\b[0-9a-f]{8}-[0-9a-f-]{27,}\b|\b(?:\+?\d[\d\s().-]{7,}\d)\b)/i,
  special_category: /\b(?:belief|ethnicity|political|religion|sexual|union)\b/i,
} as const

const REVIEW_CONCEPTS = new Map<string, string>([
  ['activity', 'activity'],
  ['appointment', 'calendar'],
  ['attachment', 'attachment'],
  ['calendar', 'calendar'],
  ['company', 'company'],
  ['contact', 'contact'],
  ['contract', 'contract'],
  ['customer', 'customer'],
  ['deal', 'deal'],
  ['document', 'document'],
  ['email', 'email'],
  ['invoice', 'invoice'],
  ['meeting', 'calendar'],
  ['message', 'message'],
  ['note', 'note'],
  ['organization', 'company'],
  ['person', 'contact'],
  ['project', 'project'],
  ['proposal', 'proposal'],
  ['task', 'task'],
])

function pathSegment(value: string): string {
  return value.replace(/[^a-z0-9_-]/gi, '_').slice(0, 100) || 'field'
}

function collectSourceLeaves(
  value: unknown,
  path = '$',
  key = 'root',
  depth = 0,
  leaves: SourceLeaf[] = []
): SourceLeaf[] {
  if (depth > 8 || leaves.length >= 2_000 || value === null || value === undefined) return leaves
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    leaves.push({ path, key: key.toLowerCase(), value })
    return leaves
  }
  if (Array.isArray(value)) {
    value
      .slice(0, MAX_REVIEW_SOURCE_SEGMENTS)
      .forEach((child, index) =>
        collectSourceLeaves(child, `${path}[${index}]`, key, depth + 1, leaves)
      )
    return leaves
  }
  if (typeof value === 'object') {
    Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .slice(0, 200)
      .forEach(([childKey, child]) =>
        collectSourceLeaves(child, `${path}.${pathSegment(childKey)}`, childKey, depth + 1, leaves)
      )
  }
  return leaves
}

function identifierPseudonym(value: string): `[identifier:${string}]` {
  return `[identifier:${hashRepresentativeEvidence(value.normalize('NFKC').toLowerCase()).slice(0, 16)}]`
}

function projectedToken(token: string): ProjectedToken {
  const normalized = token.normalize('NFKC').toLowerCase()
  if (/^\p{N}+$/u.test(normalized)) {
    return `[number:${hashRepresentativeEvidence(normalized).slice(0, 16)}]`
  }
  const concept = REVIEW_CONCEPTS.get(normalized)
  if (concept) return `[concept:${concept}]`
  return `[term:${hashRepresentativeEvidence(normalized).slice(0, 16)}]`
}

function sensitiveCategories(value: string): Array<keyof typeof SENSITIVE_CATEGORY_PATTERNS> {
  return Object.entries(SENSITIVE_CATEGORY_PATTERNS)
    .filter(([, pattern]) => pattern.test(value))
    .map(([category]) => category as keyof typeof SENSITIVE_CATEGORY_PATTERNS)
}

function projectFreeText(path: string, value: string): ReviewField {
  const originalBytes = Buffer.byteLength(value, 'utf8')
  const categories = sensitiveCategories(value)
  const rawTokens = value.match(/[\p{L}\p{N}_-]+/gu) ?? []
  const projectedTokens = [
    ...new Set(
      rawTokens.slice(0, MAX_REVIEW_FREE_TEXT_TOKENS).map((token) => projectedToken(token))
    ),
  ]
  if (projectedTokens.length === 0) {
    projectedTokens.push(`[term:${hashRepresentativeEvidence(value).slice(0, 16)}]`)
  }
  return {
    path,
    treatment: 'free_text_projection',
    content_hash: hashRepresentativeEvidence(value),
    original_utf8_bytes: originalBytes,
    projected_tokens: projectedTokens.slice(0, MAX_REVIEW_FREE_TEXT_TOKENS),
    sensitive_categories: categories,
    truncated:
      originalBytes > MAX_REVIEW_FREE_TEXT_INPUT_BYTES ||
      rawTokens.length > MAX_REVIEW_FREE_TEXT_TOKENS,
  }
}

function projectLeaf(leaf: SourceLeaf): ReviewField | null {
  if (typeof leaf.value === 'boolean') {
    return { path: leaf.path, treatment: 'allowlisted_boolean', value: leaf.value }
  }
  if (typeof leaf.value === 'number') {
    return SAFE_NUMBER_FIELDS.has(leaf.key)
      ? { path: leaf.path, treatment: 'allowlisted_number', value: leaf.value }
      : null
  }
  const value = leaf.value.trim()
  if (!value) return null
  if (TEMPORAL_FIELD.test(leaf.key) && /^\d{4}-\d{2}-\d{2}(?:[T ][0-9:.+-]+Z?)?$/.test(value)) {
    return { path: leaf.path, treatment: 'allowlisted_temporal', value }
  }
  if (SAFE_TOKEN_FIELDS.has(leaf.key) && /^[a-z0-9][a-z0-9_./+-]{0,99}$/i.test(value)) {
    return { path: leaf.path, treatment: 'allowlisted_token', value: value.toLowerCase() }
  }
  if (IDENTIFIER_FIELD.test(leaf.key)) {
    return {
      path: leaf.path,
      treatment: 'deterministic_pseudonym',
      value: identifierPseudonym(value),
    }
  }
  if (FREE_TEXT_FIELD.test(leaf.key)) return projectFreeText(leaf.path, value)
  return null
}

function coverageFor(leaves: readonly SourceLeaf[], fields: readonly ReviewField[]) {
  const projected = fields.filter((field) => field.treatment === 'free_text_projection')
  return {
    input_field_count: leaves.length,
    input_string_count: leaves.filter((leaf) => typeof leaf.value === 'string').length,
    included_field_count: fields.length,
    omitted_field_count: leaves.length - fields.length,
    allowlisted_structural_field_count: fields.filter((field) =>
      [
        'allowlisted_boolean',
        'allowlisted_number',
        'allowlisted_temporal',
        'allowlisted_token',
        'content_hash',
      ].includes(field.treatment)
    ).length,
    pseudonymized_field_count: fields.filter(
      (field) => field.treatment === 'deterministic_pseudonym'
    ).length,
    projected_free_text_field_count: projected.length,
    sensitive_free_text_field_count: projected.filter(
      (field) => field.sensitive_categories.length > 0
    ).length,
    raw_free_text_field_count: 0 as const,
  }
}

export class BoundedSemanticRepresentativeRedactor implements RepresentativeRedactor {
  readonly version = 'representative-privacy-preserving-structure.v2'

  redact(snapshot: RepresentativeSourceSnapshotAny): RepresentativeRedactionResultV2 {
    if (!('source_adapter' in snapshot)) {
      throw new Error('Bounded semantic redaction requires a canonical source adapter.')
    }
    const summary = summarizePayload(snapshot.payload)
    const leaves = collectSourceLeaves(snapshot.payload)
    const projected = leaves
      .map(projectLeaf)
      .filter((field): field is ReviewField => field !== null)
    if (projected.length === 0) {
      projected.push({ path: '$', treatment: 'content_hash', value: summary.content_hash })
    }
    let accepted: ReviewField[] = []
    let truncated =
      projected.length < leaves.length ||
      projected.some((field) => field.treatment === 'free_text_projection' && field.truncated)
    for (const field of projected) {
      const candidate = [...accepted, field]
      const candidatePayload = {
        schema: 'sara.atomic-unit.redacted-review-source.v2' as const,
        source_adapter: snapshot.source_adapter,
        redaction_policy: {
          policy_id: REPRESENTATIVE_REDACTION_POLICY_ID_V2,
          policy_version: '1.0.0' as const,
          field_selection: 'source_adapter_allowlist' as const,
          direct_identifiers: 'deterministic_pseudonym' as const,
          person_names: 'field_or_token_pseudonym' as const,
          street_addresses: 'token_pseudonym' as const,
          sensitive_free_text: 'category_only_projection' as const,
          other_free_text: 'allowlisted_concept_and_pseudonym_projection' as const,
          unknown_strings: 'omitted' as const,
          byte_accounting: 'json_utf8_bytes' as const,
        },
        redaction_coverage: coverageFor(leaves, candidate),
        review_source: {
          representation: 'allowlisted_privacy_preserving_fields' as const,
          fields: candidate,
        },
        source_content_hash: summary.content_hash,
        bounds: {
          maximum_serialized_bytes: REPRESENTATIVE_REDACTED_SNAPSHOT_MAX_BYTES,
          maximum_free_text_tokens_per_field: MAX_REVIEW_FREE_TEXT_TOKENS,
          truncated,
        },
      }
      if (
        Buffer.byteLength(JSON.stringify(candidatePayload), 'utf8') >
        REPRESENTATIVE_REDACTED_SNAPSHOT_MAX_BYTES
      ) {
        truncated = true
        break
      }
      accepted = candidate
    }
    const payload = representativeRedactedReviewSourceV2Schema.parse({
      schema: 'sara.atomic-unit.redacted-review-source.v2',
      source_adapter: snapshot.source_adapter,
      redaction_policy: {
        policy_id: REPRESENTATIVE_REDACTION_POLICY_ID_V2,
        policy_version: '1.0.0',
        field_selection: 'source_adapter_allowlist',
        direct_identifiers: 'deterministic_pseudonym',
        person_names: 'field_or_token_pseudonym',
        street_addresses: 'token_pseudonym',
        sensitive_free_text: 'category_only_projection',
        other_free_text: 'allowlisted_concept_and_pseudonym_projection',
        unknown_strings: 'omitted',
        byte_accounting: 'json_utf8_bytes',
      },
      redaction_coverage: coverageFor(leaves, accepted),
      review_source: {
        representation: 'allowlisted_privacy_preserving_fields',
        fields: accepted,
      },
      source_content_hash: summary.content_hash,
      bounds: {
        maximum_serialized_bytes: REPRESENTATIVE_REDACTED_SNAPSHOT_MAX_BYTES,
        maximum_free_text_tokens_per_field: MAX_REVIEW_FREE_TEXT_TOKENS,
        truncated,
      },
    })
    const serializedByteCount = Buffer.byteLength(JSON.stringify(payload), 'utf8')
    return {
      redacted: true,
      payload,
      pii_removed_count: leaves.filter((leaf) => typeof leaf.value === 'string').length,
      prompt_injection_suspected: summary.prompt_injection_suspected,
      reviewability: 'privacy_preserving_structure',
      serialized_byte_count: serializedByteCount,
      truncated,
    }
  }
}

/** Historical v1 compatibility only. It is intentionally not used by the v2 CLI path. */
export class HashOnlyRepresentativeRedactor implements RepresentativeRedactor {
  readonly version = 'representative-hash-only-redactor.v1'

  redact(snapshot: RepresentativeSourceSnapshotAny): RepresentativeRedactionResult {
    const summary = summarizePayload(snapshot.payload)
    return {
      redacted: true,
      payload: {
        schema: 'sara.atomic-unit.redacted-source-summary.v1',
        content_hash: summary.content_hash,
        byte_length: summary.byte_length,
        string_count: summary.string_count,
      },
      pii_removed_count: summary.string_count,
      prompt_injection_suspected: summary.prompt_injection_suspected,
    }
  }
}
