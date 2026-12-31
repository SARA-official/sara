import { createHash } from 'crypto'
import { sql, type Kysely } from 'kysely'

import type { EvidenceClaimStatus, EvidenceClaimType } from './EvidenceSynthesizerService'

export const EVIDENCE_DOSSIER_SCHEMA = 'sara.evidence-dossier.v1'

export type EvidenceDossierStatus = 'partial' | 'completed'
export type EvidenceBudgetProfile =
  | 'fast'
  | 'balanced'
  | 'deep'
  | 'forensic'
  | 'background_exhaustive'

export type JsonPrimitive = string | number | boolean | null
export type SafeJsonValue = JsonPrimitive | SafeJsonValue[] | { [key: string]: SafeJsonValue }
export type SafeJsonObject = { [key: string]: SafeJsonValue }

export interface EvidenceSourceSnapshot {
  source_ref: string
  source_hash: string
  source_version: string
}

export interface EvidenceDossierClaimInput {
  claim_key: string
  claim_type: EvidenceClaimType
  claim_text: string
  status: EvidenceClaimStatus
  confidence_score?: number | null
  contradiction_state?: 'none' | 'possible' | 'confirmed' | 'resolved'
  visual_verification_status?:
    | 'not_requested'
    | 'pending'
    | 'verified'
    | 'not_applicable'
    | 'unavailable'
    | 'blocked_by_policy'
  evidence_refs?: string[]
  contradiction_refs?: string[]
  visual_page_refs?: string[]
  limitations?: string[]
  metadata?: SafeJsonObject
}

export interface EvidenceDossierChainInput {
  chain_key: string
  root_ref: string
  status?: 'active' | 'stale' | 'unavailable' | 'blocked_by_policy'
  chain_quality: 'complete' | 'partial' | 'metadata_only'
  source_refs: string[]
  steps?: Array<{ operation: string; source_ref?: string }>
  missing_steps?: string[]
  coverage?: SafeJsonObject
  limitations?: string[]
  reproduction?: SafeJsonObject
}

export interface EvidenceDossierFileInput {
  file_key: string
  source_ref: string
  display_name?: string | null
  relevance?: 'primary' | 'supporting' | 'context' | 'excluded'
  verification_status?: 'verified' | 'partial' | 'metadata_only' | 'unavailable'
  media_type?: string | null
  content_hash?: string | null
  evidence_refs?: string[]
  visual_page_refs?: string[]
  metadata?: SafeJsonObject
  limitations?: string[]
}

export interface EvidenceDossierContactInput {
  person_key: string
  source_ref?: string | null
  display_name: string
  role_text?: string | null
  relevance?: 'primary' | 'supporting' | 'context' | 'excluded'
  evidence_scope?: string[]
  evidence_refs?: string[]
  metadata?: SafeJsonObject
}

export interface EvidenceDossierFalsePositiveInput {
  candidate_ref: string
  candidate_label: string
  disposition?: 'excluded' | 'demoted'
  strength_score?: number | null
  exclusion_reason: string
  evidence_refs?: string[]
  metadata?: SafeJsonObject
}

export interface EvidenceDossierLimitationInput {
  limitation_key: string
  category: string
  severity?: 'low' | 'medium' | 'high'
  statement: string
  coverage?: SafeJsonObject
  source_refs?: string[]
  metadata?: SafeJsonObject
}

export interface EvidenceDossierReproductionStepInput {
  step_number: number
  operation_key: string
  instruction: string
  status?: 'pending' | 'completed' | 'failed' | 'blocked' | 'skipped'
  input_refs?: string[]
  parameters?: SafeJsonObject
  expected_result?: SafeJsonObject
  outcome?: SafeJsonObject | null
}

export interface CreateEvidenceDossierInput {
  tenant_id: string
  requested_by?: string | null
  workplanner_run_id?: string | null
  generated_from_dossier_id?: string | null
  dossier_key: string
  dossier_version?: string
  case_type: string
  goal: string
  status: EvidenceDossierStatus
  budget_profile?: EvidenceBudgetProfile
  trust_score?: number | null
  freshness_status?: 'current' | 'stale' | 'mixed' | 'unknown'
  contradiction_status?: 'none' | 'present' | 'unresolved' | 'unknown'
  summary?: SafeJsonObject
  coverage?: SafeJsonObject
  coverage_limits?: SafeJsonObject
  trust?: SafeJsonObject
  freshness?: SafeJsonObject
  contradiction?: SafeJsonObject
  generation_metadata?: SafeJsonObject
  recommended_next_actions?: SafeJsonValue[]
  source_snapshots: EvidenceSourceSnapshot[]
  started_at?: Date | null
  completed_at?: Date | null
  claims?: EvidenceDossierClaimInput[]
  chains?: EvidenceDossierChainInput[]
  files?: EvidenceDossierFileInput[]
  people?: EvidenceDossierContactInput[]
  false_positives?: EvidenceDossierFalsePositiveInput[]
  limitations?: EvidenceDossierLimitationInput[]
  reproduction_steps?: EvidenceDossierReproductionStepInput[]
}

export interface EvidenceDossierCreateResult {
  id: string
  dossier_ref: string
  status: EvidenceDossierStatus
  created: boolean
}

export interface EvidenceDossierReadPolicy {
  can_access_source(snapshot: EvidenceSourceSnapshot): boolean | Promise<boolean>
}

export interface EvidenceDossierRecord {
  id: string
  dossier_ref: string
  dossier_version: string
  case_type: string
  goal: string
  status: EvidenceDossierStatus
  budget_profile: EvidenceBudgetProfile
  trust_score: number | null
  freshness_status: 'current' | 'stale' | 'mixed' | 'unknown'
  contradiction_status: 'none' | 'present' | 'unresolved' | 'unknown'
  summary: SafeJsonObject
  coverage: SafeJsonObject
  coverage_limits: SafeJsonObject
  trust: SafeJsonObject
  freshness: SafeJsonObject
  contradiction: SafeJsonObject
  generation_metadata: SafeJsonObject
  recommended_next_actions: SafeJsonValue[]
  source_snapshots: EvidenceSourceSnapshot[]
  hidden_source_count: number
  claims: Array<EvidenceDossierClaimInput & { id: string }>
  chains: Array<EvidenceDossierChainInput & { id: string }>
  files: Array<EvidenceDossierFileInput & { id: string }>
  people: Array<EvidenceDossierContactInput & { id: string }>
  false_positives: Array<EvidenceDossierFalsePositiveInput & { id: string }>
  limitations: Array<EvidenceDossierLimitationInput & { id: string }>
  reproduction_steps: Array<EvidenceDossierReproductionStepInput & { id: string }>
  created_at: Date
  updated_at: Date
}

export interface EvidenceSourceDriftInput {
  tenant_id: string
  source_ref: string
  observed_source_hash?: string | null
  observed_source_version?: string | null
  reason?: 'source_changed' | 'source_deleted' | 'retention_expired' | 'policy_invalidated'
}

export interface EvidenceSourceDriftResult {
  dossier_count: number
  claim_count: number
}

const FORBIDDEN_KEYS = new Set([
  'authorization',
  'api_key',
  'body',
  'cookie',
  'cookies',
  'credentials',
  'file_bytes',
  'file_buffer',
  'html_body',
  'headers',
  'object_path',
  'password',
  'provider_payload',
  'raw_body',
  'raw_headers',
  'request_body',
  'request_headers',
  'response_body',
  'response_headers',
  'secret',
  'set_cookie',
  'storage_path',
  'text_body',
  'token',
  'tokens',
  'access_token',
  'refresh_token',
  'id_token',
])

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const SOURCE_REF_PATTERN = /^[a-z][a-z0-9_]{1,100}:[^\s]+$/i
const JWT_PATTERN = /^[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}$/
const STORAGE_PATH_PATTERN =
  /^(?:s3|gs|file):\/\/|^\/(?:root|var|home|tmp)\/|\/storage\/v1\/object\//i

function fail(message: string): never {
  throw new Error(`EVIDENCE_DOSSIER_VALIDATION_ERROR: ${message}`)
}

function normalizedKey(key: string): string {
  return key
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[^a-zA-Z0-9]+/g, '_')
    .toLowerCase()
    .replace(/^_+|_+$/g, '')
}

function unique(values: readonly string[] | undefined): string[] {
  return [...new Set((values ?? []).map((value) => value.trim()).filter(Boolean))]
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`
  if (value && typeof value === 'object' && !(value instanceof Date)) {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, child]) => `${JSON.stringify(key)}:${stableJson(child)}`)
      .join(',')}}`
  }
  return JSON.stringify(value)
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

function deterministicUuid(scope: string): string {
  const hex = sha256(scope).slice(0, 32).split('')
  hex[12] = '5'
  hex[16] = ((Number.parseInt(hex[16], 16) & 0x3) | 0x8).toString(16)
  return `${hex.slice(0, 8).join('')}-${hex.slice(8, 12).join('')}-${hex
    .slice(12, 16)
    .join('')}-${hex.slice(16, 20).join('')}-${hex.slice(20).join('')}`
}

export function deriveEvidenceDossierIdentity(
  tenantId: string,
  dossierKey: string
): {
  id: string
  dossier_ref: string
} {
  const normalizedTenant = tenantId.trim()
  const normalizedDossierKey = dossierKey.trim()
  if (!normalizedTenant || !normalizedDossierKey) fail('tenant_id and dossier_key are required')
  const id = deterministicUuid(
    `${EVIDENCE_DOSSIER_SCHEMA}:${normalizedTenant}:${normalizedDossierKey}`
  )
  return { id, dossier_ref: `evidence_dossier:${id}` }
}

export function evidenceDossierRef(id: string): string {
  return `evidence_dossier:${id}`
}

function assertSafeJson(value: unknown, path: string, allowSourceRefs = false): void {
  if (value === undefined) fail(`${path} contains undefined`)
  if (typeof Buffer !== 'undefined' && Buffer.isBuffer(value)) fail(`${path} contains file bytes`)
  if (value instanceof Uint8Array) fail(`${path} contains file bytes`)
  if (value === null || typeof value === 'number' || typeof value === 'boolean') return
  if (typeof value === 'string') {
    if (/-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/.test(value)) {
      fail(`${path} contains a private key`)
    }
    if (/^Bearer\s+\S+/i.test(value) || JWT_PATTERN.test(value)) fail(`${path} contains a token`)
    if (/^data:[^;,]+;base64,/i.test(value)) fail(`${path} contains encoded file bytes`)
    if (STORAGE_PATH_PATTERN.test(value)) fail(`${path} contains a storage path`)
    if (!allowSourceRefs && SOURCE_REF_PATTERN.test(value)) {
      fail(`${path} must use a dedicated source reference field`)
    }
    return
  }
  if (Array.isArray(value)) {
    value.forEach((child, index) => assertSafeJson(child, `${path}[${index}]`, allowSourceRefs))
    return
  }
  if (typeof value !== 'object' || value instanceof Date) fail(`${path} is not JSON-safe`)
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    const normalized = normalizedKey(key)
    if (
      FORBIDDEN_KEYS.has(normalized) ||
      normalized.endsWith('_headers') ||
      normalized.endsWith('_body') ||
      normalized.endsWith('_storage_path') ||
      normalized.endsWith('_object_path') ||
      normalized.endsWith('_file_bytes') ||
      normalized.endsWith('_token') ||
      normalized.endsWith('_tokens') ||
      normalized.endsWith('_secret') ||
      normalized.endsWith('_api_key')
    ) {
      fail(`${path}.${key} is forbidden`)
    }
    assertSafeJson(child, `${path}.${key}`, allowSourceRefs)
  }
}

function assertText(value: string, path: string): void {
  if (!value?.trim()) fail(`${path} is required`)
}

function assertScore(value: number | null | undefined, path: string): void {
  if (value != null && (!Number.isFinite(value) || value < 0 || value > 1)) {
    fail(`${path} must be between 0 and 1`)
  }
}

function allInputRefs(input: CreateEvidenceDossierInput): string[] {
  return unique([
    ...(input.claims ?? []).flatMap((claim) => [
      ...(claim.evidence_refs ?? []),
      ...(claim.contradiction_refs ?? []),
      ...(claim.visual_page_refs ?? []),
    ]),
    ...(input.chains ?? []).flatMap((chain) => [
      chain.root_ref,
      ...chain.source_refs,
      ...(chain.steps ?? []).flatMap((step) => (step.source_ref ? [step.source_ref] : [])),
    ]),
    ...(input.files ?? []).flatMap((file) => [
      file.source_ref,
      ...(file.evidence_refs ?? []),
      ...(file.visual_page_refs ?? []),
    ]),
    ...(input.people ?? []).flatMap((person) => [
      ...(person.source_ref ? [person.source_ref] : []),
      ...(person.evidence_refs ?? []),
    ]),
    ...(input.false_positives ?? []).flatMap((item) => [
      item.candidate_ref,
      ...(item.evidence_refs ?? []),
    ]),
    ...(input.limitations ?? []).flatMap((item) => item.source_refs ?? []),
    ...(input.reproduction_steps ?? []).flatMap((step) => step.input_refs ?? []),
  ])
}

function assertUniqueKeys(values: string[], path: string): void {
  if (new Set(values).size !== values.length) fail(`${path} contains duplicate keys`)
}

export function validateEvidenceDossierInput(input: CreateEvidenceDossierInput): void {
  assertText(input.tenant_id, 'tenant_id')
  assertText(input.dossier_key, 'dossier_key')
  if (input.dossier_key !== input.dossier_key.trim()) {
    fail('dossier_key cannot have leading or trailing whitespace')
  }
  assertText(input.case_type, 'case_type')
  assertText(input.goal, 'goal')
  if (input.status !== 'partial' && input.status !== 'completed') {
    fail('status must be partial or completed')
  }
  assertScore(input.trust_score, 'trust_score')

  assertSafeJson(input.summary ?? {}, 'summary')
  assertSafeJson(input.coverage ?? {}, 'coverage')
  assertSafeJson(input.coverage_limits ?? {}, 'coverage_limits')
  assertSafeJson(input.trust ?? {}, 'trust')
  assertSafeJson(input.freshness ?? {}, 'freshness')
  assertSafeJson(input.contradiction ?? {}, 'contradiction')
  assertSafeJson(input.generation_metadata ?? {}, 'generation_metadata')
  assertSafeJson(input.recommended_next_actions ?? [], 'recommended_next_actions')

  const snapshots = input.source_snapshots ?? []
  const snapshotRefs = snapshots.map((snapshot) => snapshot.source_ref.trim())
  assertUniqueKeys(snapshotRefs, 'source_snapshots')
  for (const [index, snapshot] of snapshots.entries()) {
    assertText(snapshot.source_ref, `source_snapshots[${index}].source_ref`)
    assertText(snapshot.source_hash, `source_snapshots[${index}].source_hash`)
    assertText(snapshot.source_version, `source_snapshots[${index}].source_version`)
    if (!SOURCE_REF_PATTERN.test(snapshot.source_ref)) {
      fail(`source_snapshots[${index}].source_ref is not a structured source ref`)
    }
    assertSafeJson(snapshot.source_hash, `source_snapshots[${index}].source_hash`, true)
    assertSafeJson(snapshot.source_version, `source_snapshots[${index}].source_version`, true)
  }

  const claims = input.claims ?? []
  assertUniqueKeys(
    claims.map((claim) => claim.claim_key),
    'claims'
  )
  for (const [index, claim] of claims.entries()) {
    assertText(claim.claim_key, `claims[${index}].claim_key`)
    assertText(claim.claim_text, `claims[${index}].claim_text`)
    assertScore(claim.confidence_score, `claims[${index}].confidence_score`)
    const evidenceRefs = unique(claim.evidence_refs)
    const visualRefs = unique(claim.visual_page_refs)
    if (claim.status === 'supported' && evidenceRefs.length === 0) {
      fail(`claims[${index}] cannot be supported without evidence refs`)
    }
    if (
      claim.status === 'supported' &&
      (claim.claim_type === 'visual_signature' || claim.claim_type === 'visual_stamp') &&
      visualRefs.length === 0
    ) {
      fail(`claims[${index}] cannot be a supported visual claim without visual page refs`)
    }
    assertSafeJson(claim.limitations ?? [], `claims[${index}].limitations`)
    assertSafeJson(claim.metadata ?? {}, `claims[${index}].metadata`)
  }

  assertUniqueKeys(
    (input.chains ?? []).map((item) => item.chain_key),
    'chains'
  )
  assertUniqueKeys(
    (input.files ?? []).map((item) => item.file_key),
    'files'
  )
  assertUniqueKeys(
    (input.people ?? []).map((item) => item.person_key),
    'people'
  )
  assertUniqueKeys(
    (input.false_positives ?? []).map((item) => item.candidate_ref),
    'false_positives'
  )
  assertUniqueKeys(
    (input.limitations ?? []).map((item) => item.limitation_key),
    'limitations'
  )
  assertUniqueKeys(
    (input.reproduction_steps ?? []).map((item) => String(item.step_number)),
    'reproduction_steps'
  )

  for (const [index, chain] of (input.chains ?? []).entries()) {
    assertSafeJson(chain.steps ?? [], `chains[${index}].steps`, true)
    assertSafeJson(chain.missing_steps ?? [], `chains[${index}].missing_steps`)
    assertSafeJson(chain.coverage ?? {}, `chains[${index}].coverage`)
    assertSafeJson(chain.limitations ?? [], `chains[${index}].limitations`)
    assertSafeJson(chain.reproduction ?? {}, `chains[${index}].reproduction`)
  }
  for (const [index, file] of (input.files ?? []).entries()) {
    assertSafeJson(file.metadata ?? {}, `files[${index}].metadata`)
    assertSafeJson(file.limitations ?? [], `files[${index}].limitations`)
  }
  for (const [index, person] of (input.people ?? []).entries()) {
    assertSafeJson(person.evidence_scope ?? [], `people[${index}].evidence_scope`)
    assertSafeJson(person.metadata ?? {}, `people[${index}].metadata`)
  }
  for (const [index, item] of (input.false_positives ?? []).entries()) {
    assertSafeJson(item.metadata ?? {}, `false_positives[${index}].metadata`)
  }
  for (const [index, item] of (input.limitations ?? []).entries()) {
    assertSafeJson(item.coverage ?? {}, `limitations[${index}].coverage`)
    assertSafeJson(item.metadata ?? {}, `limitations[${index}].metadata`)
  }
  for (const [index, step] of (input.reproduction_steps ?? []).entries()) {
    if (!Number.isInteger(step.step_number) || step.step_number < 1) {
      fail(`reproduction_steps[${index}].step_number must be a positive integer`)
    }
    assertSafeJson(step.parameters ?? {}, `reproduction_steps[${index}].parameters`)
    assertSafeJson(step.expected_result ?? {}, `reproduction_steps[${index}].expected_result`)
    if (step.outcome != null) assertSafeJson(step.outcome, `reproduction_steps[${index}].outcome`)
  }

  const snapshotSet = new Set(snapshotRefs)
  for (const ref of allInputRefs(input)) {
    if (!SOURCE_REF_PATTERN.test(ref)) fail(`invalid source ref: ${ref}`)
    if (!snapshotSet.has(ref)) fail(`source ref has no immutable hash/version snapshot: ${ref}`)
  }
}

function jsonb(value: unknown) {
  return sql`${JSON.stringify(value)}::jsonb`
}

function parseJson<T>(value: unknown, fallback: T): T {
  if (value == null) return fallback
  if (typeof value === 'string') {
    try {
      return JSON.parse(value) as T
    } catch {
      return fallback
    }
  }
  return value as T
}

function inputFingerprint(input: CreateEvidenceDossierInput): string {
  return sha256(
    stableJson({
      ...input,
      started_at: input.started_at?.toISOString() ?? null,
      completed_at: input.completed_at?.toISOString() ?? null,
    })
  )
}

function generationEnvelope(
  input: CreateEvidenceDossierInput,
  fingerprint: string
): SafeJsonObject {
  return {
    schema: EVIDENCE_DOSSIER_SCHEMA,
    input_fingerprint: fingerprint,
    source_snapshots: input.source_snapshots.map((snapshot) => ({ ...snapshot })),
    metadata: input.generation_metadata ?? {},
  }
}

function fingerprintFromRow(row: any): string | null {
  const generation = parseJson<Record<string, unknown>>(row.generation_metadata_json, {})
  return typeof generation.input_fingerprint === 'string' ? generation.input_fingerprint : null
}

function normalizeClaimForDrift(claim: any, sourceRef: string): EvidenceClaimStatus {
  const evidenceRefs = parseJson<string[]>(claim.evidence_refs_json, [])
  const visualRefs = parseJson<string[]>(claim.visual_page_refs_json, [])
  const contradiction = parseJson<{ evidence_refs?: string[] }>(claim.contradiction_json, {})
  const contradictionRefs = contradiction.evidence_refs ?? []
  const affected = [...evidenceRefs, ...visualRefs, ...contradictionRefs].includes(sourceRef)
  if (!affected || claim.status === 'unknown') return claim.status as EvidenceClaimStatus

  const remainingEvidence = evidenceRefs.filter((ref) => ref !== sourceRef)
  const remainingVisual = visualRefs.filter((ref) => ref !== sourceRef)
  const remainingContradictions = contradictionRefs.filter((ref) => ref !== sourceRef)
  const visualClaim = claim.claim_type === 'visual_signature' || claim.claim_type === 'visual_stamp'
  if (remainingEvidence.length === 0 && remainingContradictions.length === 0) {
    return 'unknown'
  }
  if (visualClaim && remainingVisual.length === 0) return 'partially_supported'
  return 'partially_supported'
}

export function downgradeClaimForSourceDrift(
  claim: Pick<
    EvidenceDossierClaimInput,
    'claim_type' | 'status' | 'evidence_refs' | 'visual_page_refs' | 'contradiction_refs'
  >,
  sourceRef: string
): EvidenceClaimStatus {
  return normalizeClaimForDrift(
    {
      claim_type: claim.claim_type,
      status: claim.status,
      evidence_refs_json: claim.evidence_refs ?? [],
      visual_page_refs_json: claim.visual_page_refs ?? [],
      contradiction_json: { evidence_refs: claim.contradiction_refs ?? [] },
    },
    sourceRef
  )
}

function sourceSnapshotsFromRow(row: any): EvidenceSourceSnapshot[] {
  const generation = parseJson<{ source_snapshots?: EvidenceSourceSnapshot[] }>(
    row.generation_metadata_json,
    {}
  )
  return Array.isArray(generation.source_snapshots) ? generation.source_snapshots : []
}

function isSameSnapshot(
  snapshot: EvidenceSourceSnapshot,
  input: EvidenceSourceDriftInput
): boolean {
  if (input.reason === 'policy_invalidated') return false
  return (
    input.observed_source_hash != null &&
    input.observed_source_version != null &&
    snapshot.source_hash === input.observed_source_hash &&
    snapshot.source_version === input.observed_source_version
  )
}

async function insertChildren(
  trx: any,
  input: CreateEvidenceDossierInput,
  dossierId: string
): Promise<void> {
  const base = { tenant_id: input.tenant_id, dossier_id: dossierId }

  if (input.claims?.length) {
    await trx
      .insertInto('evidence_dossier_claim')
      .values(
        input.claims.map((claim) => ({
          ...base,
          claim_key: claim.claim_key,
          claim_type: claim.claim_type,
          claim_text: claim.claim_text,
          status: claim.status,
          confidence_score: claim.confidence_score ?? null,
          contradiction_state: claim.contradiction_state ?? 'none',
          visual_verification_status: claim.visual_verification_status ?? 'not_requested',
          evidence_refs_json: jsonb(unique(claim.evidence_refs)),
          visual_page_refs_json: jsonb(unique(claim.visual_page_refs)),
          limitations_json: jsonb(unique(claim.limitations)),
          contradiction_json: jsonb({ evidence_refs: unique(claim.contradiction_refs) }),
          source_drift_json: jsonb({ events: [] }),
          metadata_json: jsonb(claim.metadata ?? {}),
        }))
      )
      .execute()
  }

  if (input.chains?.length) {
    await trx
      .insertInto('evidence_dossier_chain')
      .values(
        input.chains.map((chain) => ({
          ...base,
          chain_key: chain.chain_key,
          root_ref: chain.root_ref,
          status: chain.status ?? 'active',
          chain_quality: chain.chain_quality,
          source_refs_json: jsonb(unique(chain.source_refs)),
          steps_json: jsonb(chain.steps ?? []),
          missing_steps_json: jsonb(unique(chain.missing_steps)),
          coverage_json: jsonb(chain.coverage ?? {}),
          limitations_json: jsonb(unique(chain.limitations)),
          reproduction_json: jsonb(chain.reproduction ?? {}),
        }))
      )
      .execute()
  }

  if (input.files?.length) {
    await trx
      .insertInto('evidence_dossier_file')
      .values(
        input.files.map((file) => ({
          ...base,
          file_key: file.file_key,
          source_ref: file.source_ref,
          display_name: file.display_name ?? null,
          relevance: file.relevance ?? 'context',
          verification_status: file.verification_status ?? 'metadata_only',
          media_type: file.media_type ?? null,
          content_hash: file.content_hash ?? null,
          evidence_refs_json: jsonb(unique(file.evidence_refs)),
          visual_page_refs_json: jsonb(unique(file.visual_page_refs)),
          metadata_json: jsonb(file.metadata ?? {}),
          limitations_json: jsonb(unique(file.limitations)),
        }))
      )
      .execute()
  }

  if (input.people?.length) {
    await trx
      .insertInto('evidence_dossier_person')
      .values(
        input.people.map((person) => ({
          ...base,
          person_key: person.person_key,
          source_ref: person.source_ref ?? null,
          display_name: person.display_name,
          role_text: person.role_text ?? null,
          relevance: person.relevance ?? 'context',
          evidence_scope_json: jsonb(unique(person.evidence_scope)),
          evidence_refs_json: jsonb(unique(person.evidence_refs)),
          metadata_json: jsonb(person.metadata ?? {}),
        }))
      )
      .execute()
  }

  if (input.false_positives?.length) {
    await trx
      .insertInto('evidence_dossier_false_positive')
      .values(
        input.false_positives.map((item) => ({
          ...base,
          candidate_ref: item.candidate_ref,
          candidate_label: item.candidate_label,
          disposition: item.disposition ?? 'excluded',
          strength_score: item.strength_score ?? null,
          exclusion_reason: item.exclusion_reason,
          evidence_refs_json: jsonb(unique(item.evidence_refs)),
          metadata_json: jsonb(item.metadata ?? {}),
        }))
      )
      .execute()
  }

  if (input.limitations?.length) {
    await trx
      .insertInto('evidence_dossier_limitation')
      .values(
        input.limitations.map((item) => ({
          ...base,
          limitation_key: item.limitation_key,
          category: item.category,
          severity: item.severity ?? 'medium',
          statement: item.statement,
          coverage_json: jsonb(item.coverage ?? {}),
          source_refs_json: jsonb(unique(item.source_refs)),
          metadata_json: jsonb(item.metadata ?? {}),
        }))
      )
      .execute()
  }

  if (input.reproduction_steps?.length) {
    await trx
      .insertInto('evidence_dossier_reproduction_step')
      .values(
        input.reproduction_steps.map((step) => ({
          ...base,
          step_number: step.step_number,
          operation_key: step.operation_key,
          instruction: step.instruction,
          status: step.status ?? 'pending',
          input_refs_json: jsonb(unique(step.input_refs)),
          parameters_json: jsonb(step.parameters ?? {}),
          expected_result_json: jsonb(step.expected_result ?? {}),
          outcome_json: step.outcome == null ? null : jsonb(step.outcome),
        }))
      )
      .execute()
  }
}

/**
 * `requestedBy` restricts the read to the user the dossier was built for (`requested_by`). A
 * dossier persisted before that column was written has no owner and is not returned: it may carry
 * metadata from other members' mailboxes, so it fails closed rather than falling back to its run.
 */
async function loadRows(
  db: any,
  tenantId: string,
  dossierId: string,
  requestedBy?: string
): Promise<any | null> {
  let dossierQuery = db
    .selectFrom('evidence_dossier')
    .selectAll()
    .where('tenant_id', '=', tenantId)
    .where('id', '=', dossierId)
  if (requestedBy !== undefined) {
    dossierQuery = dossierQuery.where('requested_by', '=', requestedBy)
  }
  const dossier = await dossierQuery.executeTakeFirst()
  if (!dossier) return null

  const [claims, chains, files, people, falsePositives, limitations, reproductionSteps] =
    await Promise.all([
      db
        .selectFrom('evidence_dossier_claim')
        .selectAll()
        .where('tenant_id', '=', tenantId)
        .where('dossier_id', '=', dossierId)
        .orderBy('created_at', 'asc')
        .execute(),
      db
        .selectFrom('evidence_dossier_chain')
        .selectAll()
        .where('tenant_id', '=', tenantId)
        .where('dossier_id', '=', dossierId)
        .orderBy('created_at', 'asc')
        .execute(),
      db
        .selectFrom('evidence_dossier_file')
        .selectAll()
        .where('tenant_id', '=', tenantId)
        .where('dossier_id', '=', dossierId)
        .orderBy('created_at', 'asc')
        .execute(),
      db
        .selectFrom('evidence_dossier_person')
        .selectAll()
        .where('tenant_id', '=', tenantId)
        .where('dossier_id', '=', dossierId)
        .orderBy('created_at', 'asc')
        .execute(),
      db
        .selectFrom('evidence_dossier_false_positive')
        .selectAll()
        .where('tenant_id', '=', tenantId)
        .where('dossier_id', '=', dossierId)
        .orderBy('created_at', 'asc')
        .execute(),
      db
        .selectFrom('evidence_dossier_limitation')
        .selectAll()
        .where('tenant_id', '=', tenantId)
        .where('dossier_id', '=', dossierId)
        .orderBy('created_at', 'asc')
        .execute(),
      db
        .selectFrom('evidence_dossier_reproduction_step')
        .selectAll()
        .where('tenant_id', '=', tenantId)
        .where('dossier_id', '=', dossierId)
        .orderBy('step_number', 'asc')
        .execute(),
    ])

  return { dossier, claims, chains, files, people, falsePositives, limitations, reproductionSteps }
}

async function visibleSourceRefs(
  snapshots: EvidenceSourceSnapshot[],
  policy: EvidenceDossierReadPolicy
): Promise<Set<string>> {
  const visible = new Set<string>()
  await Promise.all(
    snapshots.map(async (snapshot) => {
      try {
        if (await policy.can_access_source({ ...snapshot })) visible.add(snapshot.source_ref)
      } catch {
        // A policy lookup failure is a deny, not a reason to expose stale evidence.
      }
    })
  )
  return visible
}

function filterRefs(value: unknown, visible: Set<string>): string[] {
  return unique(parseJson<string[]>(value, [])).filter((ref) => visible.has(ref))
}

export async function projectEvidenceDossierForPolicy(
  rows: any,
  policy: EvidenceDossierReadPolicy
): Promise<EvidenceDossierRecord> {
  const dossier = rows.dossier
  const snapshots = sourceSnapshotsFromRow(dossier)
  const visible = await visibleSourceRefs(snapshots, policy)
  let claimDowngraded = false

  const claims = rows.claims.map((row: any) => {
    const originalEvidence = parseJson<string[]>(row.evidence_refs_json, [])
    const originalVisual = parseJson<string[]>(row.visual_page_refs_json, [])
    const contradiction = parseJson<{ evidence_refs?: string[] }>(row.contradiction_json, {})
    const originalContradictions = contradiction.evidence_refs ?? []
    const evidenceRefs = originalEvidence.filter((ref) => visible.has(ref))
    const visualRefs = originalVisual.filter((ref) => visible.has(ref))
    const contradictionRefs = originalContradictions.filter((ref) => visible.has(ref))
    const hasHiddenClaimSource =
      evidenceRefs.length < originalEvidence.length ||
      visualRefs.length < originalVisual.length ||
      contradictionRefs.length < originalContradictions.length
    let status = row.status as EvidenceClaimStatus
    const visualClaim = row.claim_type === 'visual_signature' || row.claim_type === 'visual_stamp'

    if (status === 'supported' && evidenceRefs.length === 0) status = 'unknown'
    else if (status === 'supported' && visualClaim && visualRefs.length === 0) {
      status = 'partially_supported'
    } else if (status === 'supported' && evidenceRefs.length < originalEvidence.length) {
      status = 'partially_supported'
    } else if (status === 'contradicted' && contradictionRefs.length === 0) {
      status = evidenceRefs.length > 0 ? 'partially_supported' : 'unknown'
    } else if (status === 'partially_supported' && evidenceRefs.length === 0) {
      status = 'unknown'
    }
    if (status !== row.status) claimDowngraded = true
    const claimTextHidden = hasHiddenClaimSource

    return {
      id: row.id,
      claim_key: row.claim_key,
      claim_type: row.claim_type,
      claim_text: claimTextHidden
        ? 'The stored conclusion is unavailable under current source policy.'
        : row.claim_text,
      status,
      confidence_score: row.confidence_score,
      contradiction_state: row.contradiction_state,
      visual_verification_status:
        originalVisual.length > 0 && visualRefs.length === 0
          ? 'blocked_by_policy'
          : row.visual_verification_status,
      evidence_refs: evidenceRefs,
      contradiction_refs: contradictionRefs,
      visual_page_refs: visualRefs,
      limitations: unique([
        ...parseJson<string[]>(row.limitations_json, []),
        ...(status !== row.status
          ? ['Current policy hides evidence used by the stored claim.']
          : []),
      ]),
      metadata: hasHiddenClaimSource ? {} : parseJson<SafeJsonObject>(row.metadata_json, {}),
    }
  })

  const chains = rows.chains.map((row: any) => {
    const originalSourceRefs = parseJson<string[]>(row.source_refs_json, [])
    const sourceRefs = filterRefs(row.source_refs_json, visible)
    const rootVisible = visible.has(row.root_ref)
    const hasHiddenChainSource = !rootVisible || sourceRefs.length < originalSourceRefs.length
    return {
      id: row.id,
      chain_key: row.chain_key,
      root_ref: rootVisible ? row.root_ref : '',
      status: rootVisible ? row.status : 'blocked_by_policy',
      chain_quality: rootVisible ? row.chain_quality : 'metadata_only',
      source_refs: sourceRefs,
      steps: parseJson<Array<{ operation: string; source_ref?: string }>>(
        row.steps_json,
        []
      ).filter((step) => !step.source_ref || visible.has(step.source_ref)),
      missing_steps: parseJson<string[]>(row.missing_steps_json, []),
      coverage: hasHiddenChainSource ? {} : parseJson<SafeJsonObject>(row.coverage_json, {}),
      limitations: unique([
        ...parseJson<string[]>(row.limitations_json, []),
        ...(!rootVisible ? ['Current policy hides the source-chain root.'] : []),
      ]),
      reproduction: hasHiddenChainSource
        ? {}
        : parseJson<SafeJsonObject>(row.reproduction_json, {}),
    }
  })

  const files = rows.files
    .filter((row: any) => visible.has(row.source_ref))
    .map((row: any) => {
      const originalEvidence = parseJson<string[]>(row.evidence_refs_json, [])
      const originalVisual = parseJson<string[]>(row.visual_page_refs_json, [])
      const evidenceRefs = originalEvidence.filter((ref) => visible.has(ref))
      const visualRefs = originalVisual.filter((ref) => visible.has(ref))
      const hasHiddenFileSource =
        evidenceRefs.length < originalEvidence.length || visualRefs.length < originalVisual.length
      return {
        id: row.id,
        file_key: row.file_key,
        source_ref: row.source_ref,
        display_name: row.display_name,
        relevance: row.relevance,
        verification_status: row.verification_status,
        media_type: row.media_type,
        content_hash: row.content_hash,
        evidence_refs: evidenceRefs,
        visual_page_refs: visualRefs,
        metadata: hasHiddenFileSource ? {} : parseJson<SafeJsonObject>(row.metadata_json, {}),
        limitations: parseJson<string[]>(row.limitations_json, []),
      }
    })

  const people = rows.people
    .filter((row: any) => {
      if (row.source_ref) return visible.has(row.source_ref)
      const evidenceRefs = parseJson<string[]>(row.evidence_refs_json, [])
      return evidenceRefs.length === 0 || evidenceRefs.some((ref) => visible.has(ref))
    })
    .map((row: any) => {
      const originalEvidence = parseJson<string[]>(row.evidence_refs_json, [])
      const evidenceRefs = originalEvidence.filter((ref) => visible.has(ref))
      return {
        id: row.id,
        person_key: row.person_key,
        source_ref: row.source_ref,
        display_name: row.display_name,
        role_text: row.role_text,
        relevance: row.relevance,
        evidence_scope: parseJson<string[]>(row.evidence_scope_json, []),
        evidence_refs: evidenceRefs,
        metadata:
          evidenceRefs.length < originalEvidence.length
            ? {}
            : parseJson<SafeJsonObject>(row.metadata_json, {}),
      }
    })

  const falsePositives = rows.falsePositives
    .filter((row: any) => visible.has(row.candidate_ref))
    .map((row: any) => {
      const originalEvidence = parseJson<string[]>(row.evidence_refs_json, [])
      const evidenceRefs = originalEvidence.filter((ref) => visible.has(ref))
      return {
        id: row.id,
        candidate_ref: row.candidate_ref,
        candidate_label: row.candidate_label,
        disposition: row.disposition,
        strength_score: row.strength_score,
        exclusion_reason: row.exclusion_reason,
        evidence_refs: evidenceRefs,
        metadata:
          evidenceRefs.length < originalEvidence.length
            ? {}
            : parseJson<SafeJsonObject>(row.metadata_json, {}),
      }
    })

  const limitations = rows.limitations.map((row: any) => {
    const originalRefs = parseJson<string[]>(row.source_refs_json, [])
    const sourceRefs = originalRefs.filter((ref) => visible.has(ref))
    return {
      id: row.id,
      limitation_key: row.limitation_key,
      category: row.category,
      severity: row.severity,
      statement:
        originalRefs.length > 0 && sourceRefs.length === 0
          ? 'A stored limitation is unavailable under current source policy.'
          : row.statement,
      coverage: parseJson<SafeJsonObject>(row.coverage_json, {}),
      source_refs: sourceRefs,
      metadata:
        sourceRefs.length < originalRefs.length
          ? {}
          : parseJson<SafeJsonObject>(row.metadata_json, {}),
    }
  })

  const reproductionSteps = rows.reproductionSteps.map((row: any) => {
    const originalRefs = parseJson<string[]>(row.input_refs_json, [])
    const inputRefs = originalRefs.filter((ref) => visible.has(ref))
    const hidden = inputRefs.length < originalRefs.length
    return {
      id: row.id,
      step_number: row.step_number,
      operation_key: row.operation_key,
      instruction: hidden
        ? 'This reproduction step is unavailable under current source policy.'
        : row.instruction,
      status: hidden ? 'blocked' : row.status,
      input_refs: inputRefs,
      parameters: hidden ? {} : parseJson<SafeJsonObject>(row.parameters_json, {}),
      expected_result: hidden ? {} : parseJson<SafeJsonObject>(row.expected_result_json, {}),
      outcome: hidden ? null : parseJson<SafeJsonObject | null>(row.outcome_json, null),
    }
  })

  const generation = parseJson<{ metadata?: SafeJsonObject }>(dossier.generation_metadata_json, {})
  const freshness = parseJson<SafeJsonObject & { source_drift?: SafeJsonObject[] }>(
    dossier.freshness_json,
    {}
  )
  const policySafeFreshness: SafeJsonObject = {
    ...freshness,
    ...(Array.isArray(freshness.source_drift)
      ? {
          source_drift: freshness.source_drift.filter(
            (event) => typeof event.source_ref === 'string' && visible.has(event.source_ref)
          ),
        }
      : {}),
  }
  const hiddenSourceCount = snapshots.length - visible.size
  const hasHiddenSource = hiddenSourceCount > 0
  return {
    id: dossier.id,
    dossier_ref: evidenceDossierRef(dossier.id),
    dossier_version: dossier.dossier_version,
    case_type: dossier.case_type,
    goal: dossier.goal,
    status:
      dossier.status === 'completed' && (hiddenSourceCount > 0 || claimDowngraded)
        ? 'partial'
        : dossier.status,
    budget_profile: dossier.budget_profile,
    trust_score: dossier.trust_score,
    freshness_status: dossier.freshness_status,
    contradiction_status: dossier.contradiction_status,
    summary: hasHiddenSource
      ? {
          availability: 'partial',
          limitation: 'The stored summary is unavailable under current source policy.',
        }
      : parseJson<SafeJsonObject>(dossier.summary_json, {}),
    coverage: hasHiddenSource ? {} : parseJson<SafeJsonObject>(dossier.coverage_json, {}),
    coverage_limits: hasHiddenSource
      ? {}
      : parseJson<SafeJsonObject>(dossier.coverage_limits_json, {}),
    trust: hasHiddenSource ? {} : parseJson<SafeJsonObject>(dossier.trust_json, {}),
    freshness: policySafeFreshness,
    contradiction: hasHiddenSource ? {} : parseJson<SafeJsonObject>(dossier.contradiction_json, {}),
    generation_metadata: hasHiddenSource ? {} : (generation.metadata ?? {}),
    recommended_next_actions: hasHiddenSource
      ? []
      : parseJson<SafeJsonValue[]>(dossier.recommended_next_actions_json, []),
    source_snapshots: snapshots.filter((snapshot) => visible.has(snapshot.source_ref)),
    hidden_source_count: hiddenSourceCount,
    claims,
    chains,
    files,
    people,
    false_positives: falsePositives,
    limitations,
    reproduction_steps: reproductionSteps,
    created_at: dossier.created_at,
    updated_at: dossier.updated_at,
  }
}

export class EvidenceDossierService {
  constructor(private readonly db: Kysely<any>) {}

  async discardCancelledRunArtifact(input: {
    tenantId: string
    workplannerRunId: string
  }): Promise<number> {
    const deleted = await this.db
      .deleteFrom('evidence_dossier')
      .where('tenant_id', '=', input.tenantId)
      .where('workplanner_run_id', '=', input.workplannerRunId)
      .returning('id')
      .execute()
    return deleted.length
  }

  async create(input: CreateEvidenceDossierInput): Promise<EvidenceDossierCreateResult> {
    validateEvidenceDossierInput(input)
    const identity = deriveEvidenceDossierIdentity(input.tenant_id, input.dossier_key)
    const fingerprint = inputFingerprint(input)

    return this.db.transaction().execute(async (trx) => {
      const inserted = await trx
        .insertInto('evidence_dossier')
        .values({
          id: identity.id,
          tenant_id: input.tenant_id,
          requested_by: input.requested_by ?? null,
          workplanner_run_id: input.workplanner_run_id ?? null,
          generated_from_dossier_id: input.generated_from_dossier_id ?? null,
          dossier_key: input.dossier_key,
          dossier_version: input.dossier_version ?? EVIDENCE_DOSSIER_SCHEMA,
          case_type: input.case_type,
          goal: input.goal,
          status: input.status,
          budget_profile: input.budget_profile ?? 'forensic',
          trust_score: input.trust_score ?? null,
          freshness_status: input.freshness_status ?? 'unknown',
          contradiction_status: input.contradiction_status ?? 'unknown',
          summary_json: jsonb(input.summary ?? {}),
          coverage_json: jsonb(input.coverage ?? {}),
          coverage_limits_json: jsonb(input.coverage_limits ?? {}),
          trust_json: jsonb(input.trust ?? {}),
          freshness_json: jsonb(input.freshness ?? {}),
          contradiction_json: jsonb(input.contradiction ?? {}),
          generation_metadata_json: jsonb(generationEnvelope(input, fingerprint)),
          recommended_next_actions_json: jsonb(input.recommended_next_actions ?? []),
          started_at: input.started_at ?? null,
          completed_at: input.completed_at ?? (input.status === 'completed' ? new Date() : null),
        })
        .onConflict((conflict) => conflict.columns(['tenant_id', 'dossier_key']).doNothing())
        .returning(['id', 'status'])
        .executeTakeFirst()

      if (!inserted) {
        const existing = await trx
          .selectFrom('evidence_dossier')
          .select(['id', 'status', 'generation_metadata_json'])
          .where('tenant_id', '=', input.tenant_id)
          .where('dossier_key', '=', input.dossier_key)
          .executeTakeFirstOrThrow()
        const existingFingerprint = fingerprintFromRow(existing)
        if (existingFingerprint && existingFingerprint !== fingerprint) {
          throw new Error(
            `EVIDENCE_DOSSIER_IDEMPOTENCY_CONFLICT: dossier_key ${input.dossier_key} was already used with different content`
          )
        }
        return {
          id: existing.id,
          dossier_ref: evidenceDossierRef(existing.id),
          status: existing.status as EvidenceDossierStatus,
          created: false,
        }
      }

      await insertChildren(trx, input, inserted.id)
      return {
        id: inserted.id,
        dossier_ref: evidenceDossierRef(inserted.id),
        status: inserted.status as EvidenceDossierStatus,
        created: true,
      }
    })
  }

  async getById(input: {
    tenant_id: string
    dossier_id: string
    policy: EvidenceDossierReadPolicy
  }): Promise<EvidenceDossierRecord | null> {
    const rows = await loadRows(this.db, input.tenant_id, input.dossier_id)
    return rows ? projectEvidenceDossierForPolicy(rows, input.policy) : null
  }

  /**
   * Tenant-scoped read without an owner check. For eval harnesses only: every model-facing read
   * goes through `getByRefForRequester`.
   */
  async getByRef(input: {
    tenant_id: string
    dossier_ref: string
    policy: EvidenceDossierReadPolicy
  }): Promise<EvidenceDossierRecord | null> {
    const match = /^evidence_dossier:([0-9a-f-]{36})$/i.exec(input.dossier_ref.trim())
    if (!match) return null
    return this.getById({
      tenant_id: input.tenant_id,
      dossier_id: match[1],
      policy: input.policy,
    })
  }

  /**
   * The model-facing read: a dossier by ref, only for the user it was built for. A dossier built
   * for another workspace member answers null exactly like a missing one, because it carries
   * evidence from that member's own mailboxes. A dossier without `requested_by` (persisted before
   * it was written) answers null too.
   */
  async getByRefForRequester(input: {
    tenant_id: string
    dossier_ref: string
    requested_by: string
    policy: EvidenceDossierReadPolicy
  }): Promise<EvidenceDossierRecord | null> {
    const requestedBy = input.requested_by?.trim().toLowerCase() ?? ''
    if (!UUID_PATTERN.test(requestedBy)) {
      throw new Error('EVIDENCE_DOSSIER_REQUESTER_REQUIRED: a dossier read needs the acting user')
    }
    const match = /^evidence_dossier:([0-9a-f-]{36})$/i.exec(input.dossier_ref.trim())
    if (!match || !UUID_PATTERN.test(match[1])) return null
    const rows = await loadRows(this.db, input.tenant_id, match[1], requestedBy)
    return rows ? projectEvidenceDossierForPolicy(rows, input.policy) : null
  }

  async invalidateSourceDrift(input: EvidenceSourceDriftInput): Promise<EvidenceSourceDriftResult> {
    assertText(input.tenant_id, 'tenant_id')
    assertText(input.source_ref, 'source_ref')
    if (!SOURCE_REF_PATTERN.test(input.source_ref)) fail('source_ref is invalid')
    const detectedAt = new Date()
    const reason = input.reason ?? 'source_changed'

    return this.db.transaction().execute(async (trx) => {
      const candidates = await trx
        .selectFrom('evidence_dossier')
        .select(['id', 'status', 'freshness_json', 'generation_metadata_json'])
        .where('tenant_id', '=', input.tenant_id)
        .where(
          sql<boolean>`generation_metadata_json @> ${jsonb({
            source_snapshots: [{ source_ref: input.source_ref }],
          })}`
        )
        .forUpdate()
        .execute()

      let dossierCount = 0
      let claimCount = 0
      for (const dossier of candidates) {
        const snapshot = sourceSnapshotsFromRow(dossier).find(
          (item) => item.source_ref === input.source_ref
        )
        if (!snapshot || isSameSnapshot(snapshot, input)) continue

        const claims = await trx
          .selectFrom('evidence_dossier_claim')
          .selectAll()
          .where('tenant_id', '=', input.tenant_id)
          .where('dossier_id', '=', dossier.id)
          .execute()

        for (const claim of claims) {
          const nextStatus = normalizeClaimForDrift(claim, input.source_ref)
          const refs = [
            ...parseJson<string[]>(claim.evidence_refs_json, []),
            ...parseJson<string[]>(claim.visual_page_refs_json, []),
            ...(parseJson<{ evidence_refs?: string[] }>(claim.contradiction_json, {})
              .evidence_refs ?? []),
          ]
          if (!refs.includes(input.source_ref)) continue
          const drift = parseJson<{ events?: SafeJsonObject[] }>(claim.source_drift_json, {})
          const event: SafeJsonObject = {
            detected_at: detectedAt.toISOString(),
            reason,
            source_ref: input.source_ref,
            snapshot_hash: snapshot.source_hash,
            snapshot_version: snapshot.source_version,
            observed_hash: input.observed_source_hash ?? null,
            observed_version: input.observed_source_version ?? null,
          }
          await trx
            .updateTable('evidence_dossier_claim')
            .set({
              status: nextStatus,
              source_drift_json: jsonb({ events: [...(drift.events ?? []), event] }),
              limitations_json: jsonb(
                unique([
                  ...parseJson<string[]>(claim.limitations_json, []),
                  'A source snapshot drifted; the stored conclusion was downgraded.',
                ])
              ),
            })
            .where('tenant_id', '=', input.tenant_id)
            .where('id', '=', claim.id)
            .execute()
          claimCount += 1
        }

        const freshness = parseJson<{ source_drift?: SafeJsonObject[] }>(dossier.freshness_json, {})
        await trx
          .updateTable('evidence_dossier')
          .set({
            status: 'partial',
            freshness_status: 'stale',
            freshness_json: jsonb({
              ...freshness,
              source_drift: [
                ...(freshness.source_drift ?? []),
                {
                  detected_at: detectedAt.toISOString(),
                  reason,
                  source_ref: input.source_ref,
                  snapshot_hash: snapshot.source_hash,
                  snapshot_version: snapshot.source_version,
                  observed_hash: input.observed_source_hash ?? null,
                  observed_version: input.observed_source_version ?? null,
                },
              ],
            }),
          })
          .where('tenant_id', '=', input.tenant_id)
          .where('id', '=', dossier.id)
          .execute()
        dossierCount += 1
      }

      return { dossier_count: dossierCount, claim_count: claimCount }
    })
  }
}
