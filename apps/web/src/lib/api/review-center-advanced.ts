import { getApiBaseUrl } from '@/lib/api-config'
import { getAuthHeaders } from '@/lib/auth-utils'

export type ReviewEvidenceState = 'pass' | 'fail' | 'partial' | 'blocked'
export type CapabilityStage =
  | 'unconfigured'
  | 'disabled'
  | 'shadow'
  | 'canary'
  | 'preferred'
  | 'default'
export type RolloutTargetStage = Exclude<CapabilityStage, 'unconfigured' | 'disabled'>
export type CapabilityChangeKind =
  | 'stage_change'
  | 'emergency_disable'
  | 'emergency_restore'
  | 'fallback_retirement'
  | 'fallback_restore'

export interface HumanLabel<T extends string = string> {
  value: T
  label: string
}

export type HumanStatus = HumanLabel<ReviewEvidenceState>

export interface TechnicalDetail {
  label: string
  value: string
}

export interface MissingEvidence {
  label: string
  impact: string
  nextAction: string
}

export interface QualityLifecycleMetric {
  label: string
  value: string
}

export interface QualityLifecycleDimension {
  label: string
  status: HumanStatus
  summary: string
  metrics: QualityLifecycleMetric[]
  missingEvidence: MissingEvidence[]
}

export interface QualityLifecycleDetail {
  schema: 'sara.review-center.quality-detail.v1'
  capability: {
    label: string
    sourceLabel: string
    assessedAt: string | null
  }
  status: HumanStatus
  summary: string
  coverage: {
    label: string
    reviewed: number
    expected: number | null
    abstained: number
  }
  dimensions: QualityLifecycleDimension[]
  missingEvidence: MissingEvidence[]
  nextAction: string | null
  artifactDownloadUrl: string | null
  technical: TechnicalDetail[]
}

export interface QualitySummarySelector {
  reference: string
  label: string
  sourceLabel: string
  status: HumanStatus
}

export interface QualitySummarySelectorResponse {
  schema: 'sara.review-center.quality-list.v1'
  items: QualitySummarySelector[]
  limitations: string[]
}

export interface AtomicUnitObjectSummary {
  name: string
  type: HumanLabel
  description: string | null
  assertionCount: number
  freshness: HumanLabel
  visibility: HumanLabel
  updatedAt: string | null
}

export interface AtomicUnitListItem extends AtomicUnitObjectSummary {
  reference: string
}

export interface AtomicUnitListResponse {
  schema: 'sara.review-center.atomic-units.v1'
  items: AtomicUnitListItem[]
  page: { nextCursor: string | null; limit: number }
  limitations: string[]
}

export interface PermittedGovernedAction {
  value: string
  label: string
  description: string
  available: boolean
  unavailableReason: string | null
  targetReference?: string
}

export interface AtomicAssertionValue {
  text: string
  kind: HumanLabel
}

export interface AtomicSupport {
  state: HumanLabel
  confirmation: HumanLabel
  authority: HumanLabel
  confidence: { kind: HumanLabel; score: number | null }
}

export interface AtomicFreshness {
  state: HumanLabel
  observedAt: string | null
  headUpdatedAt: string | null
  validFrom: string | null
  validUntil: string | null
}

export interface AtomicEvidence {
  label: string
  source: { name: string; type: HumanLabel }
  role: HumanLabel
  observedAt: string | null
  visibility: HumanLabel
  trust: HumanLabel
  locator: string | null
}

export interface AtomicTransition {
  transition: HumanLabel
  from: HumanLabel | null
  to: HumanLabel
  reason: string
  actor: string
  effectiveAt: string | null
}

export interface AtomicContradiction {
  assertion: AtomicAssertionValue
  support: AtomicSupport
  evidence: AtomicEvidence[]
  limitations: string[]
}

export interface AtomicAssertion {
  label: HumanLabel
  state: HumanLabel
  assertion: AtomicAssertionValue | null
  support: AtomicSupport | null
  freshness: AtomicFreshness
  evidence: AtomicEvidence[]
  contradictions: AtomicContradiction[]
  transitions: AtomicTransition[]
  visibility: HumanLabel
  limitations: string[]
  actions: PermittedGovernedAction[]
  technical?: TechnicalDetail[]
}

export interface AtomicRelationCandidate {
  relation: HumanLabel
  source: { name: string; type: HumanLabel }
  target: { name: string; type: HumanLabel }
  state: HumanLabel
  support: { confidence: number; source: HumanLabel; policy: HumanLabel }
  freshness: { updatedAt: string | null; expiresAt: string | null }
  evidence: AtomicEvidence[]
  contradictions: string[]
  transitions: AtomicTransition[]
  visibility: HumanLabel
  limitations: string[]
  actions: PermittedGovernedAction[]
  technical?: TechnicalDetail[]
}

export interface AtomicUnitDetail {
  schema: 'sara.review-center.atomic-unit.v1'
  reference: string
  object: AtomicUnitObjectSummary
  state: HumanLabel
  support: HumanLabel
  freshness: HumanLabel
  assertions: AtomicAssertion[]
  relationCandidates: AtomicRelationCandidate[]
  coverage: {
    state: HumanLabel
    returnedAssertions: number
    omittedCount: number
    nextCursor: string | null
  }
  visibility: HumanLabel
  limitations: string[]
  technical: TechnicalDetail[]
}

export interface GovernedActionPreview {
  schema: 'sara.review-center.governed-action-preview.v1'
  token: string
  title: string
  actionLabel: string
  summary: string
  affectedScope: string
  preconditions: string[]
  blockedEvidence: MissingEvidence[]
  expiresAt: string
  confirmationNoteRequired: false
}

export interface CapabilityListItem {
  reference: string
  providerLabel: string
  capabilityLabel: string
  versionLabel: string
  stage: HumanLabel<CapabilityStage>
  status: HumanStatus
  emergencyDisabled: boolean
  affectedScope: string
}

export interface CapabilityListResponse {
  schema: 'sara.review-center.capabilities.v1'
  items: CapabilityListItem[]
  limitations?: string[]
}

export interface CapabilityDetail {
  schema: 'sara.review-center.capability.v1'
  reference: string
  providerLabel: string
  capabilityLabel: string
  versionLabel: string
  stage: HumanLabel<CapabilityStage>
  status: HumanStatus
  emergencyDisabled: boolean
  scorecard: { summary: string; status: HumanStatus; representativeEvidence: string }
  criticalFailures: string[]
  affectedScope: string
  fallbackImpact: string
  rollbackPath: string
  expiresAt: string | null
  retirement: {
    lifecycle: 'active' | 'logically_retired' | 'not_registered'
    available: boolean
    unavailableReason: string | null
    blockedEvidence: MissingEvidence[]
  }
  technical: TechnicalDetail[]
}

export interface CapabilityChangePreview {
  schema: 'sara.review-center.capability-change-preview.v1'
  token: string
  revision: string
  title: string
  changeLabel: string
  summary: string
  affectedScope: string
  fallbackImpact: string
  rollbackPath: string
  expiresAt: string
  blockedEvidence: MissingEvidence[]
  confirmationAvailable?: boolean
  confirmationBlockers?: string[]
}

export class ReviewCenterAdvancedRequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string
  ) {
    super(message)
    this.name = 'ReviewCenterAdvancedRequestError'
  }
}

export function isGovernanceCatalogUnavailable(error: unknown): boolean {
  return (
    error instanceof ReviewCenterAdvancedRequestError &&
    error.status === 409 &&
    error.code === 'GOVERNANCE_CATALOG_UNAVAILABLE'
  )
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function errorMessage(payload: unknown, fallback: string): { code: string; message: string } {
  if (!isRecord(payload)) return { code: 'REQUEST_FAILED', message: fallback }
  const error = isRecord(payload.error) ? payload.error : payload
  return {
    code: typeof error.code === 'string' ? error.code : 'REQUEST_FAILED',
    message: typeof error.message === 'string' ? error.message : fallback,
  }
}

async function request(
  path: string,
  options: { method?: 'GET' | 'POST'; body?: unknown; tenantId?: string; signal?: AbortSignal } = {}
): Promise<unknown> {
  const headers = new Headers(await getAuthHeaders())
  if (options.tenantId?.trim()) headers.set('x-sara-tenant-id', options.tenantId.trim())
  if (options.body !== undefined) headers.set('content-type', 'application/json')

  const response = await fetch(`${getApiBaseUrl()}${path}`, {
    method: options.method ?? 'GET',
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
    cache: 'no-store',
    signal: options.signal,
  })
  const payload = await response.json().catch(() => null)
  if (!response.ok) {
    const detail = errorMessage(payload, 'The Review Center request could not be completed.')
    throw new ReviewCenterAdvancedRequestError(response.status, detail.code, detail.message)
  }
  return payload
}

function invalidResponse(message: string): never {
  throw new ReviewCenterAdvancedRequestError(502, 'INVALID_PRESENTATION_RESPONSE', message)
}

function requiredTenantId(tenantId: string): string {
  const normalized = tenantId.trim()
  if (!normalized) {
    throw new ReviewCenterAdvancedRequestError(
      400,
      'TENANT_REQUIRED',
      'Select an authorized workspace before loading platform capability controls.'
    )
  }
  return normalized
}

export async function getQualityLifecycleDetail(
  capabilityReference: string,
  options: { tenantId?: string; signal?: AbortSignal } = {}
): Promise<QualityLifecycleDetail> {
  const payload = await request(
    `/api/review-center/quality/${encodeURIComponent(capabilityReference)}`,
    options
  )
  if (!isRecord(payload) || payload.schema !== 'sara.review-center.quality-detail.v1') {
    return invalidResponse('The quality detail response was invalid.')
  }
  return payload as unknown as QualityLifecycleDetail
}

export async function listQualitySummarySelectors(
  options: { tenantId?: string; signal?: AbortSignal } = {}
): Promise<QualitySummarySelectorResponse> {
  const payload = await request('/api/review-center/quality', options)
  if (
    !isRecord(payload) ||
    payload.schema !== 'sara.review-center.quality-list.v1' ||
    !Array.isArray(payload.items) ||
    !Array.isArray(payload.limitations)
  ) {
    return invalidResponse('The quality selector response was invalid.')
  }
  return payload as unknown as QualitySummarySelectorResponse
}

export async function searchAtomicUnits(
  input: { query?: string; cursor?: string; limit?: number },
  options: { tenantId?: string; signal?: AbortSignal } = {}
): Promise<AtomicUnitListResponse> {
  const query = new URLSearchParams()
  if (input.query?.trim()) query.set('query', input.query.trim())
  if (input.cursor) query.set('cursor', input.cursor)
  query.set('limit', String(input.limit ?? 25))
  const payload = await request(`/api/review-center/atomic-units?${query.toString()}`, options)
  if (
    !isRecord(payload) ||
    payload.schema !== 'sara.review-center.atomic-units.v1' ||
    !Array.isArray(payload.items) ||
    !isRecord(payload.page)
  ) {
    return invalidResponse('The Atomic Unit list response was invalid.')
  }
  return payload as unknown as AtomicUnitListResponse
}

export async function getAtomicUnitDetail(
  reference: string,
  options: { tenantId?: string; signal?: AbortSignal } = {}
): Promise<AtomicUnitDetail> {
  const payload = await request(
    `/api/review-center/atomic-units/${encodeURIComponent(reference)}`,
    options
  )
  if (!isRecord(payload) || payload.schema !== 'sara.review-center.atomic-unit.v1') {
    return invalidResponse('The Atomic Unit detail response was invalid.')
  }
  return payload as unknown as AtomicUnitDetail
}

export async function previewGovernedAction(
  input: {
    action: string
    targetReference: string
    correctionText?: string
    proposedScope?: Record<string, string>
  },
  options: { tenantId?: string; signal?: AbortSignal } = {}
): Promise<GovernedActionPreview> {
  const payload = await request('/api/review-center/atomic-units/actions/preview', {
    ...options,
    method: 'POST',
    body: input,
  })
  if (!isRecord(payload) || payload.schema !== 'sara.review-center.governed-action-preview.v1') {
    return invalidResponse('The governed action preview was invalid.')
  }
  return payload as unknown as GovernedActionPreview
}

export async function confirmGovernedAction(
  token: string,
  options: { tenantId?: string; signal?: AbortSignal } = {}
): Promise<void> {
  await request('/api/review-center/atomic-units/actions/confirm', {
    ...options,
    method: 'POST',
    body: { token },
  })
}

export async function listPlatformCapabilities(
  tenantId: string,
  signal?: AbortSignal
): Promise<CapabilityListResponse> {
  const payload = await request('/api/admin/review-center/capabilities', {
    tenantId: requiredTenantId(tenantId),
    signal,
  })
  if (
    !isRecord(payload) ||
    payload.schema !== 'sara.review-center.capabilities.v1' ||
    !Array.isArray(payload.items)
  ) {
    return invalidResponse('The capability list response was invalid.')
  }
  return payload as unknown as CapabilityListResponse
}

export async function getPlatformCapabilityDetail(
  reference: string,
  tenantId: string,
  signal?: AbortSignal
): Promise<CapabilityDetail> {
  const payload = await request(
    `/api/admin/review-center/capabilities/${encodeURIComponent(reference)}`,
    { tenantId: requiredTenantId(tenantId), signal }
  )
  if (!isRecord(payload) || payload.schema !== 'sara.review-center.capability.v1') {
    return invalidResponse('The capability detail response was invalid.')
  }
  return payload as unknown as CapabilityDetail
}

export async function previewCapabilityChange(
  reference: string,
  input: { kind: CapabilityChangeKind; targetStage?: RolloutTargetStage },
  tenantId: string,
  signal?: AbortSignal
): Promise<CapabilityChangePreview> {
  const payload = await request(
    `/api/admin/review-center/capabilities/${encodeURIComponent(reference)}/preview`,
    {
      tenantId: requiredTenantId(tenantId),
      signal,
      method: 'POST',
      body: input,
    }
  )
  if (!isRecord(payload) || payload.schema !== 'sara.review-center.capability-change-preview.v1') {
    return invalidResponse('The capability change preview was invalid.')
  }
  return payload as unknown as CapabilityChangePreview
}

export async function confirmCapabilityChange(
  token: string,
  revision: string,
  reason: string,
  tenantId: string,
  signal?: AbortSignal
): Promise<void> {
  await request('/api/admin/review-center/capabilities/confirm', {
    tenantId: requiredTenantId(tenantId),
    signal,
    method: 'POST',
    body: { token, revision, reason },
  })
}

export function isCasConflict(error: unknown): boolean {
  return (
    error instanceof ReviewCenterAdvancedRequestError &&
    (error.status === 409 ||
      error.code === 'STALE_REVISION' ||
      error.code === 'GOVERNANCE_PREVIEW_IDENTITY_MISMATCH')
  )
}
