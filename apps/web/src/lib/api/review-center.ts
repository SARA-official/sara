import { getApiBaseUrl } from '@/lib/api-config'
import { getAuthHeaders } from '@/lib/auth-utils'

export interface ReviewCenterMe {
  user: {
    id: string
    email?: string | null
    role?: string | null
    is_platform_admin?: boolean
  }
  current_tenant?: {
    id: string
    name?: string | null
  } | null
  memberships?: Array<{
    tenant_id?: string
    role?: string | null
  }>
  platform_admin: boolean
}

export interface ReviewCenterTenant {
  id: string
  name: string
}

export type ReviewCenterNextActionKind =
  | 'inspect_quality'
  | 'monitor_evaluations'
  | 'review_limitations'

export interface ReviewCenterNextAction {
  kind: ReviewCenterNextActionKind
  label: string
  description: string
}

export interface HumanReadableQualitySummary {
  capabilityLabel: string
  status: 'pass' | 'fail' | 'partial' | 'blocked'
  statusLabel: string
  summary: string
  source: {
    kind: 'tool_broker_evaluation'
    label: string
  }
  dates: {
    assessedAt: string | null
    latestEvaluationAt: string | null
  }
  coverage: {
    status: 'complete' | 'partial' | 'missing'
    sampleCount: number
    evaluationCount: number
    evidenceArtifactCount: number
  }
  rollout: {
    status: 'available' | 'evaluation_only' | 'unavailable' | 'not_configured'
    label: string
    emergencyDisabled: boolean
  }
  limitations: string[]
  nextActions: ReviewCenterNextAction[]
  technical: {
    capabilityId: string
    capabilityVersion: string
  }
}

export interface ReviewCenterOverview {
  schema: 'sara.review-center.overview.v1'
  generatedAt: string
  status: 'ready' | 'attention_required' | 'blocked'
  statusLabel: string
  counts: {
    reviewBatches: number
    reviewItemsAwaitingDecision: number
    qualitySummaries: number
    qualityPassing: number
    qualityNeedingAttention: number
    qualityBlocked: number
    activeEvaluations: number
    evaluationArtifacts: number
    capabilitiesAvailable: number
    capabilitiesEmergencyDisabled: number
  }
  qualitySummaries: HumanReadableQualitySummary[]
  limitations: string[]
  nextActions: ReviewCenterNextAction[]
  operationalActivity?: ReviewCenterOperationalActivity[]
}

export interface ReviewCenterOperationalActivity {
  id: string
  occurredAt: string
  title: string
  description: string
  sourceLabel: string
  status: 'operational' | 'warning' | 'blocked'
  statusLabel: string
}

export type ReviewItemStatus =
  | 'operational'
  | 'evidence_needed'
  | 'awaiting_review'
  | 'approved'
  | 'blocked'

export type ReviewDecision =
  | 'correct_as_shown'
  | 'correct_with_changes'
  | 'incorrect'
  | 'cannot_determine'
  | 'exclude_by_policy'

export interface ReviewQueueFilterOption {
  value: string
  label: string
}

export interface ReviewQueueFilters {
  status?: string
  source?: string
  risk?: string
  type?: string
  from?: string
  to?: string
  cursor?: string
  limit?: number
}

export interface ReviewQueueItemSummary {
  id: string
  title: string
  source: { value: string; label: string }
  reviewType: { value: string; label: string }
  status: { value: ReviewItemStatus; label: string }
  risk: { value: string; label: string }
  reviewReason: string
  createdAt: string
  owner: string | null
  nextAction: string | null
  bulk: { compatible: boolean; reason: string | null }
}

export interface ReviewQueuePage {
  nextCursor: string | null
  previousCursor: string | null
  totalCount: number
}

export interface ReviewQueueResponse {
  schema: 'sara.review-center.queue.v1'
  items: ReviewQueueItemSummary[]
  page: ReviewQueuePage
  filters: {
    status: ReviewQueueFilterOption[]
    source: ReviewQueueFilterOption[]
    risk: ReviewQueueFilterOption[]
    type: ReviewQueueFilterOption[]
  }
}

export interface ReviewDecisionOption {
  value: ReviewDecision
  label: string
  description: string
  available: boolean
  unavailableReason: string | null
  requiresChanges?: boolean
}

export interface ReviewEvidenceExcerpt {
  id: string
  label: string
  sourceLabel: string
  excerpt: string
}

export interface ReviewDraft {
  decision: ReviewDecision | null
  notes: string
  changes: string
  observation: Record<string, unknown> | null
  revision: string
  savedAt: string | null
}

export interface ReviewObservationField {
  key: string
  label: string
  description: string
  controlKind: 'boolean' | 'tri-state' | 'select' | 'text'
  proposedValue: string | boolean | null | string[]
  required: boolean
  options?: Array<{ value: string; label: string }>
}

export interface ReviewObservationForm {
  lane: 'au3' | 'm11_identity' | 'm11_memory'
  title: string
  fields: ReviewObservationField[]
}

export interface ReviewItemPresentation {
  schema: 'sara.review-center.item.v1'
  item: ReviewQueueItemSummary
  revision: string
  predictionCapture?: {
    status: 'scheduled' | 'recorded' | 'not_eligible' | 'unavailable'
    occurredAt: string | null
  }
  reviewQuestion: string
  redactedContext: string
  evidenceExcerpts: ReviewEvidenceExcerpt[]
  ambiguity: string[]
  coverage: string
  limitations: string[]
  injectionWarning: string | null
  decisions: ReviewDecisionOption[]
  draft: ReviewDraft | null
  observationForm: ReviewObservationForm | null
  technical: Array<{ label: string; value: string }>
}

export interface ReviewDraftInput {
  decision: ReviewDecision | null
  notes: string
  changes: string
  observation?: Record<string, unknown> | null
  revision: string
}

export interface ReviewDraftResult {
  draft: ReviewDraft
  revision: string
}

export interface ReviewFinalizeInput extends ReviewDraftInput {
  idempotencyKey: string
}

export interface ReviewFinalizeResult {
  itemId: string
  decisionId: string
  finalizedAt: string
  status: { value: ReviewItemStatus; label: string }
  auditRef: string
}

export interface ReviewBulkPreviewInput {
  itemIds: string[]
  decision: ReviewDecision
  notes: string
  changes: string
}

export interface ReviewBulkPreview {
  id: string
  revision: string
  decision: ReviewDecisionOption
  eligibleCount: number
  incompatible: Array<{ itemId: string; title: string; reason: string }>
  expiresAt: string
}

export interface ReviewBulkConfirmResult {
  processedCount: number
  conflicts: Array<{ itemId: string; title: string; reason: string }>
}

export class ReviewCenterRequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string
  ) {
    super(message)
    this.name = 'ReviewCenterRequestError'
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

async function readPayload(response: Response): Promise<unknown> {
  return response.json().catch(() => null)
}

function errorDetail(payload: unknown, fallback: string): { code: string; message: string } {
  if (!isRecord(payload)) return { code: 'REQUEST_FAILED', message: fallback }

  const error = payload.error
  if (typeof error === 'string') {
    return { code: 'REQUEST_FAILED', message: error }
  }
  if (!isRecord(error)) return { code: 'REQUEST_FAILED', message: fallback }

  return {
    code: typeof error.code === 'string' ? error.code : 'REQUEST_FAILED',
    message: typeof error.message === 'string' ? error.message : fallback,
  }
}

async function expectOk(response: Response, fallback: string): Promise<unknown> {
  const payload = await readPayload(response)
  if (response.ok) return payload

  const detail = errorDetail(payload, fallback)
  throw new ReviewCenterRequestError(response.status, detail.code, detail.message)
}

function isNextAction(value: unknown): value is ReviewCenterNextAction {
  if (!isRecord(value)) return false
  return (
    typeof value.kind === 'string' &&
    typeof value.label === 'string' &&
    typeof value.description === 'string' &&
    ['inspect_quality', 'monitor_evaluations', 'review_limitations'].includes(value.kind)
  )
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === 'string'
}

function isNonnegativeNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string')
}

function isFilterOption(value: unknown): value is ReviewQueueFilterOption {
  return isRecord(value) && typeof value.value === 'string' && typeof value.label === 'string'
}

function isReviewStatus(value: unknown): value is { value: ReviewItemStatus; label: string } {
  return (
    isRecord(value) &&
    typeof value.value === 'string' &&
    ['operational', 'evidence_needed', 'awaiting_review', 'approved', 'blocked'].includes(
      value.value
    ) &&
    typeof value.label === 'string'
  )
}

function isReviewQueueItemSummary(value: unknown): value is ReviewQueueItemSummary {
  if (
    !isRecord(value) ||
    !isRecord(value.source) ||
    !isRecord(value.reviewType) ||
    !isRecord(value.risk)
  ) {
    return false
  }

  return (
    typeof value.id === 'string' &&
    typeof value.title === 'string' &&
    typeof value.source.value === 'string' &&
    typeof value.source.label === 'string' &&
    typeof value.reviewType.value === 'string' &&
    typeof value.reviewType.label === 'string' &&
    isReviewStatus(value.status) &&
    typeof value.risk.value === 'string' &&
    typeof value.risk.label === 'string' &&
    typeof value.reviewReason === 'string' &&
    typeof value.createdAt === 'string' &&
    isNullableString(value.owner) &&
    isNullableString(value.nextAction) &&
    isRecord(value.bulk) &&
    typeof value.bulk.compatible === 'boolean' &&
    isNullableString(value.bulk.reason)
  )
}

function isReviewDecision(value: unknown): value is ReviewDecision {
  return (
    typeof value === 'string' &&
    [
      'correct_as_shown',
      'correct_with_changes',
      'incorrect',
      'cannot_determine',
      'exclude_by_policy',
    ].includes(value)
  )
}

function isReviewDecisionOption(value: unknown): value is ReviewDecisionOption {
  return (
    isRecord(value) &&
    isReviewDecision(value.value) &&
    typeof value.label === 'string' &&
    typeof value.description === 'string' &&
    typeof value.available === 'boolean' &&
    isNullableString(value.unavailableReason) &&
    (value.requiresChanges === undefined || typeof value.requiresChanges === 'boolean')
  )
}

function isReviewDraft(value: unknown): value is ReviewDraft {
  return (
    isRecord(value) &&
    (value.decision === null || isReviewDecision(value.decision)) &&
    typeof value.notes === 'string' &&
    typeof value.changes === 'string' &&
    (value.observation === null || isRecord(value.observation)) &&
    typeof value.revision === 'string' &&
    isNullableString(value.savedAt)
  )
}

function isReviewObservationForm(value: unknown): value is ReviewObservationForm {
  if (
    !isRecord(value) ||
    !['au3', 'm11_identity', 'm11_memory'].includes(String(value.lane)) ||
    typeof value.title !== 'string' ||
    !Array.isArray(value.fields)
  ) {
    return false
  }
  return value.fields.every(
    (field) =>
      isRecord(field) &&
      typeof field.key === 'string' &&
      typeof field.label === 'string' &&
      typeof field.description === 'string' &&
      ['boolean', 'tri-state', 'select', 'text'].includes(String(field.controlKind)) &&
      (typeof field.proposedValue === 'string' ||
        typeof field.proposedValue === 'boolean' ||
        field.proposedValue === null ||
        isStringArray(field.proposedValue)) &&
      typeof field.required === 'boolean' &&
      (field.options === undefined ||
        (Array.isArray(field.options) &&
          field.options.every(
            (option) =>
              isRecord(option) &&
              typeof option.value === 'string' &&
              typeof option.label === 'string'
          )))
  )
}

function isReviewItemPresentation(value: unknown): value is ReviewItemPresentation {
  if (
    !isRecord(value) ||
    !Array.isArray(value.evidenceExcerpts) ||
    !Array.isArray(value.technical)
  ) {
    return false
  }

  return (
    value.schema === 'sara.review-center.item.v1' &&
    isReviewQueueItemSummary(value.item) &&
    typeof value.revision === 'string' &&
    (value.predictionCapture === undefined ||
      (isRecord(value.predictionCapture) &&
        ['scheduled', 'recorded', 'not_eligible', 'unavailable'].includes(
          String(value.predictionCapture.status)
        ) &&
        isNullableString(value.predictionCapture.occurredAt))) &&
    typeof value.reviewQuestion === 'string' &&
    typeof value.redactedContext === 'string' &&
    value.evidenceExcerpts.every(
      (excerpt) =>
        isRecord(excerpt) &&
        typeof excerpt.id === 'string' &&
        typeof excerpt.label === 'string' &&
        typeof excerpt.sourceLabel === 'string' &&
        typeof excerpt.excerpt === 'string'
    ) &&
    isStringArray(value.ambiguity) &&
    typeof value.coverage === 'string' &&
    isStringArray(value.limitations) &&
    isNullableString(value.injectionWarning) &&
    Array.isArray(value.decisions) &&
    value.decisions.every(isReviewDecisionOption) &&
    (value.draft === null || isReviewDraft(value.draft)) &&
    (value.observationForm === null || isReviewObservationForm(value.observationForm)) &&
    value.technical.every(
      (entry) =>
        isRecord(entry) && typeof entry.label === 'string' && typeof entry.value === 'string'
    )
  )
}

function isReviewQueueResponse(value: unknown): value is ReviewQueueResponse {
  if (
    !isRecord(value) ||
    !Array.isArray(value.items) ||
    !isRecord(value.page) ||
    !isRecord(value.filters)
  ) {
    return false
  }
  const filters = value.filters

  return (
    value.schema === 'sara.review-center.queue.v1' &&
    value.items.every(isReviewQueueItemSummary) &&
    isNullableString(value.page.nextCursor) &&
    isNullableString(value.page.previousCursor) &&
    isNonnegativeNumber(value.page.totalCount) &&
    ['status', 'source', 'risk', 'type'].every(
      (key) => Array.isArray(filters[key]) && filters[key].every(isFilterOption)
    )
  )
}

function isReviewBulkConflict(
  value: unknown
): value is { itemId: string; title: string; reason: string } {
  return (
    isRecord(value) &&
    typeof value.itemId === 'string' &&
    typeof value.title === 'string' &&
    typeof value.reason === 'string'
  )
}

function isReviewBulkPreview(value: unknown): value is ReviewBulkPreview {
  return (
    isRecord(value) &&
    typeof value.id === 'string' &&
    typeof value.revision === 'string' &&
    isReviewDecisionOption(value.decision) &&
    isNonnegativeNumber(value.eligibleCount) &&
    typeof value.expiresAt === 'string' &&
    Array.isArray(value.incompatible) &&
    value.incompatible.every(isReviewBulkConflict)
  )
}

function isReviewBulkConfirmResult(value: unknown): value is ReviewBulkConfirmResult {
  return (
    isRecord(value) &&
    isNonnegativeNumber(value.processedCount) &&
    Array.isArray(value.conflicts) &&
    value.conflicts.every(isReviewBulkConflict)
  )
}

function isQualitySummary(value: unknown): value is HumanReadableQualitySummary {
  if (!isRecord(value)) return false
  return (
    typeof value.capabilityLabel === 'string' &&
    ['pass', 'fail', 'partial', 'blocked'].includes(String(value.status)) &&
    typeof value.statusLabel === 'string' &&
    typeof value.summary === 'string' &&
    isRecord(value.source) &&
    value.source.kind === 'tool_broker_evaluation' &&
    typeof value.source.label === 'string' &&
    isRecord(value.dates) &&
    isNullableString(value.dates.assessedAt) &&
    isNullableString(value.dates.latestEvaluationAt) &&
    isRecord(value.coverage) &&
    ['complete', 'partial', 'missing'].includes(String(value.coverage.status)) &&
    isNonnegativeNumber(value.coverage.sampleCount) &&
    isNonnegativeNumber(value.coverage.evaluationCount) &&
    isNonnegativeNumber(value.coverage.evidenceArtifactCount) &&
    isRecord(value.rollout) &&
    ['available', 'evaluation_only', 'unavailable', 'not_configured'].includes(
      String(value.rollout.status)
    ) &&
    typeof value.rollout.label === 'string' &&
    typeof value.rollout.emergencyDisabled === 'boolean' &&
    Array.isArray(value.limitations) &&
    value.limitations.every((item) => typeof item === 'string') &&
    Array.isArray(value.nextActions) &&
    value.nextActions.every(isNextAction) &&
    isRecord(value.technical) &&
    typeof value.technical.capabilityId === 'string' &&
    typeof value.technical.capabilityVersion === 'string'
  )
}

function isReviewCenterOverview(value: unknown): value is ReviewCenterOverview {
  if (!isRecord(value) || !isRecord(value.counts)) return false
  const counts = value.counts
  const countKeys = [
    'reviewBatches',
    'reviewItemsAwaitingDecision',
    'qualitySummaries',
    'qualityPassing',
    'qualityNeedingAttention',
    'qualityBlocked',
    'activeEvaluations',
    'evaluationArtifacts',
    'capabilitiesAvailable',
    'capabilitiesEmergencyDisabled',
  ]
  return (
    value.schema === 'sara.review-center.overview.v1' &&
    typeof value.generatedAt === 'string' &&
    ['ready', 'attention_required', 'blocked'].includes(String(value.status)) &&
    typeof value.statusLabel === 'string' &&
    countKeys.every((key) => isNonnegativeNumber(counts[key])) &&
    Array.isArray(value.qualitySummaries) &&
    value.qualitySummaries.every(isQualitySummary) &&
    Array.isArray(value.limitations) &&
    value.limitations.every((item) => typeof item === 'string') &&
    Array.isArray(value.nextActions) &&
    value.nextActions.every(isNextAction)
  )
}

export async function getReviewCenterMe(signal?: AbortSignal): Promise<ReviewCenterMe> {
  const response = await fetch(`${getApiBaseUrl()}/api/me`, {
    headers: await getAuthHeaders(),
    cache: 'no-store',
    signal,
  })
  const payload = await expectOk(response, 'The current account could not be verified.')

  if (
    !isRecord(payload) ||
    !isRecord(payload.user) ||
    typeof payload.platform_admin !== 'boolean'
  ) {
    throw new ReviewCenterRequestError(
      502,
      'INVALID_ME_RESPONSE',
      'The current account returned an invalid authorization response.'
    )
  }

  return payload as unknown as ReviewCenterMe
}

export async function listReviewCenterTenants(signal?: AbortSignal): Promise<ReviewCenterTenant[]> {
  const response = await fetch(`${getApiBaseUrl()}/api/tenants`, {
    headers: await getAuthHeaders(),
    cache: 'no-store',
    signal,
  })
  const payload = await expectOk(response, 'Authorized workspaces could not be loaded.')

  if (!Array.isArray(payload)) {
    throw new ReviewCenterRequestError(
      502,
      'INVALID_TENANT_RESPONSE',
      'The workspace list returned an invalid response.'
    )
  }

  return payload
    .filter(
      (tenant): tenant is ReviewCenterTenant =>
        isRecord(tenant) &&
        typeof tenant.id === 'string' &&
        tenant.id.trim().length > 0 &&
        typeof tenant.name === 'string' &&
        tenant.name.trim().length > 0
    )
    .map((tenant) => ({ id: tenant.id, name: tenant.name }))
}

export async function getReviewCenterOverview(
  options: {
    tenantId?: string
    signal?: AbortSignal
  } = {}
): Promise<ReviewCenterOverview> {
  const headers = new Headers(await getAuthHeaders())
  if (options.tenantId?.trim()) {
    headers.set('x-sara-tenant-id', options.tenantId.trim())
  }

  const response = await fetch(`${getApiBaseUrl()}/api/review-center/overview`, {
    headers,
    cache: 'no-store',
    signal: options.signal,
  })
  const payload = await expectOk(response, 'Review Center data could not be loaded.')

  if (!isReviewCenterOverview(payload)) {
    throw new ReviewCenterRequestError(
      502,
      'INVALID_OVERVIEW_RESPONSE',
      'The Review Center returned an invalid presentation response.'
    )
  }

  return payload
}

function withTenantHeaders(headers: Headers, tenantId?: string): Headers {
  if (tenantId?.trim()) headers.set('x-sara-tenant-id', tenantId.trim())
  return headers
}

function reviewCenterPath(path: string): string {
  return `${getApiBaseUrl()}${path}`
}

async function reviewCenterRequest(
  path: string,
  options: {
    tenantId?: string
    signal?: AbortSignal
    method?: 'GET' | 'PUT' | 'POST'
    body?: unknown
  } = {}
): Promise<unknown> {
  const headers = withTenantHeaders(new Headers(await getAuthHeaders()), options.tenantId)
  if (options.body !== undefined) headers.set('content-type', 'application/json')

  const response = await fetch(reviewCenterPath(path), {
    method: options.method ?? 'GET',
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
    cache: 'no-store',
    signal: options.signal,
  })
  return expectOk(response, 'The Review Center request could not be completed.')
}

export async function getReviewQueue(
  filters: ReviewQueueFilters = {},
  options: { tenantId?: string; signal?: AbortSignal } = {}
): Promise<ReviewQueueResponse> {
  const search = new URLSearchParams()
  if (filters.status) search.set('status', filters.status)
  if (filters.source) search.set('source', filters.source)
  if (filters.risk) search.set('risk', filters.risk)
  if (filters.type) search.set('type', filters.type)
  if (filters.from) search.set('from', filters.from)
  if (filters.to) search.set('to', filters.to)
  if (filters.cursor) search.set('cursor', filters.cursor)
  if (filters.limit) search.set('limit', String(filters.limit))
  const query = search.toString()
  const payload = await reviewCenterRequest(
    `/api/review-center/queue${query ? `?${query}` : ''}`,
    options
  )

  if (!isReviewQueueResponse(payload)) {
    throw new ReviewCenterRequestError(
      502,
      'INVALID_QUEUE_RESPONSE',
      'The Review Center returned an invalid queue presentation response.'
    )
  }
  return payload
}

export async function getReviewItem(
  itemId: string,
  options: { tenantId?: string; signal?: AbortSignal } = {}
): Promise<ReviewItemPresentation> {
  const payload = await reviewCenterRequest(
    `/api/review-center/items/${encodeURIComponent(itemId)}`,
    options
  )
  if (!isReviewItemPresentation(payload)) {
    throw new ReviewCenterRequestError(
      502,
      'INVALID_ITEM_RESPONSE',
      'The Review Center returned an invalid review item presentation response.'
    )
  }
  return payload
}

export async function saveReviewDraft(
  itemId: string,
  input: ReviewDraftInput,
  options: { tenantId?: string; signal?: AbortSignal } = {}
): Promise<ReviewDraftResult> {
  const payload = await reviewCenterRequest(
    `/api/review-center/items/${encodeURIComponent(itemId)}/draft`,
    { ...options, method: 'PUT', body: input }
  )
  if (!isRecord(payload) || !isReviewDraft(payload.draft) || typeof payload.revision !== 'string') {
    throw new ReviewCenterRequestError(
      502,
      'INVALID_DRAFT_RESPONSE',
      'The Review Center returned an invalid draft response.'
    )
  }
  return { draft: payload.draft, revision: payload.revision }
}

export async function finalizeReviewItem(
  itemId: string,
  input: ReviewFinalizeInput,
  options: { tenantId?: string; signal?: AbortSignal } = {}
): Promise<ReviewFinalizeResult> {
  const payload = await reviewCenterRequest(
    `/api/review-center/items/${encodeURIComponent(itemId)}/finalize`,
    { ...options, method: 'POST', body: input }
  )
  if (
    !isRecord(payload) ||
    typeof payload.itemId !== 'string' ||
    typeof payload.decisionId !== 'string' ||
    typeof payload.finalizedAt !== 'string' ||
    !isReviewStatus(payload.status) ||
    typeof payload.auditRef !== 'string'
  ) {
    throw new ReviewCenterRequestError(
      502,
      'INVALID_FINALIZE_RESPONSE',
      'The Review Center returned an invalid finalization response.'
    )
  }
  return {
    itemId: payload.itemId,
    decisionId: payload.decisionId,
    finalizedAt: payload.finalizedAt,
    status: payload.status,
    auditRef: payload.auditRef,
  }
}

export async function previewBulkReview(
  input: ReviewBulkPreviewInput,
  options: { tenantId?: string; signal?: AbortSignal } = {}
): Promise<ReviewBulkPreview> {
  const payload = await reviewCenterRequest('/api/review-center/bulk/preview', {
    ...options,
    method: 'POST',
    body: input,
  })
  if (!isReviewBulkPreview(payload)) {
    throw new ReviewCenterRequestError(
      502,
      'INVALID_BULK_PREVIEW_RESPONSE',
      'The Review Center returned an invalid bulk preview response.'
    )
  }
  return payload
}

export async function confirmBulkReview(
  preview: ReviewBulkPreview,
  options: { tenantId?: string; signal?: AbortSignal; idempotencyKey: string }
): Promise<ReviewBulkConfirmResult> {
  const payload = await reviewCenterRequest('/api/review-center/bulk/confirm', {
    ...options,
    method: 'POST',
    body: {
      previewId: preview.id,
      revision: preview.revision,
      idempotencyKey: options.idempotencyKey,
    },
  })
  if (!isReviewBulkConfirmResult(payload)) {
    throw new ReviewCenterRequestError(
      502,
      'INVALID_BULK_CONFIRM_RESPONSE',
      'The Review Center returned an invalid bulk confirmation response.'
    )
  }
  return payload
}
