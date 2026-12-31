import { getApiBaseUrl } from '@/lib/api-config'
import { getAuthHeaders } from '@/lib/auth-utils'

export interface ReviewCenterAdminContact {
  id: string
  name: string | null
  email: string | null
}

export interface ReviewCenterAdminMe {
  user: ReviewCenterAdminContact
  platformAdmin: boolean
}

export interface ReviewerKeyMetadata {
  id: string
  reviewerUserId: string
  keyId: string
  keyVersion: number
  algorithm: 'ed25519'
  publicKeyFingerprint: string
  createdAt: string
  revokedAt: string | null
  revocationReason: string | null
}

export interface ReviewerCandidate {
  id: string
  label: string
  email: string | null
  role: 'admin' | 'user' | 'viewer'
}

export interface ReviewWorkMaterializationResult {
  discoveredCount: number
  registeredCount: number
  alreadyPresentCount: number
  failedCount: number
  failures: Array<{
    sourceRef: string
    code: string
    message: string
  }>
  limitations: string[]
}

export type EvaluationHandoffStatus =
  | 'pending'
  | 'processing'
  | 'materialized'
  | 'blocked'
  | 'error'

export interface EvaluationHandoffSummary {
  schema: 'sara.review-center.evaluation-handoff-summary.v1'
  counts: Record<EvaluationHandoffStatus | 'total', number>
  issues: Array<{
    sourceLabel: string
    status: Exclude<EvaluationHandoffStatus, 'materialized'>
    message: string
    updatedAt: string
    retryable: boolean
  }>
}

export interface EvaluationHandoffProcessResult {
  processedCount: number
  materializedCount: number
  blockedCount: number
  errorCount: number
  summary: EvaluationHandoffSummary
}

export class ReviewCenterAdminRequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string
  ) {
    super(message)
    this.name = 'ReviewCenterAdminRequestError'
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === 'string'
}

function isBoundedCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 100
}

function isSafeCount(value: unknown): value is number {
  return Number.isSafeInteger(value) && Number(value) >= 0
}

async function readPayload(response: Response): Promise<unknown> {
  return response.json().catch(() => null)
}

function errorDetail(payload: unknown, fallback: string): { code: string; message: string } {
  if (!isRecord(payload) || !isRecord(payload.error)) {
    return { code: 'REQUEST_FAILED', message: fallback }
  }

  return {
    code: typeof payload.error.code === 'string' ? payload.error.code : 'REQUEST_FAILED',
    message: typeof payload.error.message === 'string' ? payload.error.message : fallback,
  }
}

async function expectOk(response: Response, fallback: string): Promise<unknown> {
  const payload = await readPayload(response)
  if (response.ok) return payload

  const detail = errorDetail(payload, fallback)
  throw new ReviewCenterAdminRequestError(response.status, detail.code, detail.message)
}

function withTenantHeaders(headers: Headers, tenantId: string): Headers {
  const normalizedTenantId = tenantId.trim()
  if (!normalizedTenantId) {
    throw new ReviewCenterAdminRequestError(
      400,
      'TENANT_REQUIRED',
      'Select an authorized workspace before continuing.'
    )
  }
  headers.set('x-sara-tenant-id', normalizedTenantId)
  return headers
}

async function request(
  path: string,
  options: {
    method?: 'GET' | 'POST'
    tenantId?: string
    body?: unknown
    signal?: AbortSignal
  } = {}
): Promise<unknown> {
  const headers = new Headers(await getAuthHeaders())
  if (options.tenantId !== undefined) withTenantHeaders(headers, options.tenantId)
  if (options.body !== undefined) headers.set('content-type', 'application/json')

  const response = await fetch(`${getApiBaseUrl()}${path}`, {
    method: options.method ?? 'GET',
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
    cache: 'no-store',
    signal: options.signal,
  })

  return expectOk(response, 'The Review Center administration request could not be completed.')
}

function isAdminMe(value: unknown): value is {
  user: ReviewCenterAdminContact
  platform_admin: boolean
} {
  if (!isRecord(value) || !isRecord(value.user)) return false
  return (
    typeof value.user.id === 'string' &&
    isNullableString(value.user.email) &&
    (value.user.name === undefined || isNullableString(value.user.name)) &&
    typeof value.platform_admin === 'boolean'
  )
}

function isReviewerKey(value: unknown): value is ReviewerKeyMetadata {
  return (
    isRecord(value) &&
    typeof value.id === 'string' &&
    typeof value.reviewerUserId === 'string' &&
    typeof value.keyId === 'string' &&
    typeof value.keyVersion === 'number' &&
    Number.isInteger(value.keyVersion) &&
    value.keyVersion > 0 &&
    value.algorithm === 'ed25519' &&
    typeof value.publicKeyFingerprint === 'string' &&
    typeof value.createdAt === 'string' &&
    isNullableString(value.revokedAt) &&
    isNullableString(value.revocationReason)
  )
}

function isReviewerCandidate(value: unknown): value is ReviewerCandidate {
  return (
    isRecord(value) &&
    typeof value.id === 'string' &&
    typeof value.label === 'string' &&
    value.label.trim().length > 0 &&
    isNullableString(value.email) &&
    (value.role === 'admin' || value.role === 'user' || value.role === 'viewer')
  )
}

function isMaterializationResult(value: unknown): value is ReviewWorkMaterializationResult {
  return (
    isRecord(value) &&
    isBoundedCount(value.discoveredCount) &&
    isBoundedCount(value.registeredCount) &&
    isBoundedCount(value.alreadyPresentCount) &&
    isBoundedCount(value.failedCount) &&
    Array.isArray(value.failures) &&
    value.failures.length <= 100 &&
    value.failures.every(
      (failure) =>
        isRecord(failure) &&
        typeof failure.sourceRef === 'string' &&
        typeof failure.code === 'string' &&
        typeof failure.message === 'string'
    ) &&
    Array.isArray(value.limitations) &&
    value.limitations.length <= 20 &&
    value.limitations.every((limitation) => typeof limitation === 'string') &&
    value.discoveredCount === value.registeredCount + value.alreadyPresentCount + value.failedCount
  )
}

function isEvaluationHandoffSummary(value: unknown): value is EvaluationHandoffSummary {
  if (!isRecord(value) || !isRecord(value.counts) || !Array.isArray(value.issues)) return false
  const counts = value.counts
  const statuses = ['pending', 'processing', 'materialized', 'blocked', 'error'] as const
  return (
    value.schema === 'sara.review-center.evaluation-handoff-summary.v1' &&
    ['total', ...statuses].every((key) => isSafeCount(counts[key])) &&
    value.issues.length <= 20 &&
    value.issues.every(
      (issue) =>
        isRecord(issue) &&
        typeof issue.sourceLabel === 'string' &&
        ['pending', 'processing', 'blocked', 'error'].includes(String(issue.status)) &&
        typeof issue.message === 'string' &&
        typeof issue.updatedAt === 'string' &&
        typeof issue.retryable === 'boolean'
    )
  )
}

function isEvaluationHandoffProcessResult(value: unknown): value is EvaluationHandoffProcessResult {
  return (
    isRecord(value) &&
    isSafeCount(value.processedCount) &&
    isSafeCount(value.materializedCount) &&
    isSafeCount(value.blockedCount) &&
    isSafeCount(value.errorCount) &&
    isEvaluationHandoffSummary(value.summary)
  )
}

export async function getReviewCenterAdminMe(signal?: AbortSignal): Promise<ReviewCenterAdminMe> {
  const payload = await request('/api/me', { signal })
  if (!isAdminMe(payload)) {
    throw new ReviewCenterAdminRequestError(
      502,
      'INVALID_ME_RESPONSE',
      'The current account returned an invalid authorization response.'
    )
  }

  return {
    user: {
      id: payload.user.id,
      name: typeof payload.user.name === 'string' ? payload.user.name : null,
      email: payload.user.email,
    },
    platformAdmin: payload.platform_admin,
  }
}

export async function listReviewerKeys(
  tenantId: string,
  signal?: AbortSignal
): Promise<ReviewerKeyMetadata[]> {
  const payload = await request('/api/review-center/reviewer-keys', { tenantId, signal })
  if (!Array.isArray(payload) || !payload.every(isReviewerKey)) {
    throw new ReviewCenterAdminRequestError(
      502,
      'INVALID_REVIEWER_KEYS_RESPONSE',
      'Reviewer key information could not be read safely.'
    )
  }
  return payload
}

export async function listReviewerCandidates(
  tenantId: string,
  signal?: AbortSignal
): Promise<ReviewerCandidate[]> {
  const payload = await request('/api/admin/review-center/reviewer-candidates', {
    tenantId,
    signal,
  })
  if (!Array.isArray(payload) || !payload.every(isReviewerCandidate)) {
    throw new ReviewCenterAdminRequestError(
      502,
      'INVALID_REVIEWER_CANDIDATES_RESPONSE',
      'Eligible tenant reviewers could not be read safely.'
    )
  }
  return payload
}

export async function enrollReviewerKey(input: {
  tenantId: string
  reviewerUserId: string
  rotateExisting: boolean
  reason: string
}): Promise<ReviewerKeyMetadata> {
  const payload = await request('/api/review-center/reviewer-keys/enroll', {
    method: 'POST',
    tenantId: input.tenantId,
    body: {
      reviewerUserId: input.reviewerUserId,
      rotateExisting: input.rotateExisting,
      reason: input.reason,
    },
  })
  if (!isReviewerKey(payload)) {
    throw new ReviewCenterAdminRequestError(
      502,
      'INVALID_REVIEWER_KEY_RESPONSE',
      'The reviewer key enrollment response was invalid.'
    )
  }
  return payload
}

export async function revokeReviewerKey(input: {
  tenantId: string
  keyEnvelopeId: string
  reason: string
}): Promise<ReviewerKeyMetadata> {
  const payload = await request(
    `/api/review-center/reviewer-keys/${encodeURIComponent(input.keyEnvelopeId)}/revoke`,
    {
      method: 'POST',
      tenantId: input.tenantId,
      body: { reason: input.reason },
    }
  )
  if (!isReviewerKey(payload)) {
    throw new ReviewCenterAdminRequestError(
      502,
      'INVALID_REVIEWER_KEY_RESPONSE',
      'The reviewer key revocation response was invalid.'
    )
  }
  return payload
}

export async function materializeReviewWork(input: {
  tenantId?: string
  limit?: 25 | 50 | 100
  reason?: string
  signal?: AbortSignal
}): Promise<ReviewWorkMaterializationResult> {
  const platform = Boolean(input.tenantId)
  if (platform && !input.reason?.trim()) {
    throw new ReviewCenterAdminRequestError(
      400,
      'REVIEW_REASON_REQUIRED',
      'Add an operator note before changing another workspace.'
    )
  }
  const path = platform
    ? `/api/admin/review-center/tenants/${encodeURIComponent(input.tenantId!)}/materialize`
    : '/api/review-center/materialize'
  const payload = await request(path, {
    method: 'POST',
    tenantId: input.tenantId,
    body: {
      limit: input.limit ?? 25,
      ...(platform ? { reason: input.reason!.trim() } : {}),
    },
    signal: input.signal,
  })
  if (!isMaterializationResult(payload)) {
    throw new ReviewCenterAdminRequestError(
      502,
      'INVALID_MATERIALIZATION_RESPONSE',
      'The review-work discovery response was invalid.'
    )
  }
  return payload
}

export async function getEvaluationHandoffSummary(input: {
  tenantId?: string
  signal?: AbortSignal
}): Promise<EvaluationHandoffSummary> {
  const payload = await request('/api/review-center/evaluation-handoffs', {
    tenantId: input.tenantId,
    signal: input.signal,
  })
  if (!isEvaluationHandoffSummary(payload)) {
    throw new ReviewCenterAdminRequestError(
      502,
      'INVALID_HANDOFF_STATUS_RESPONSE',
      'Evaluation handoff status could not be read safely.'
    )
  }
  return payload
}

export async function processEvaluationHandoffs(input: {
  tenantId?: string
  limit?: number
  reason?: string
}): Promise<EvaluationHandoffProcessResult> {
  const platform = Boolean(input.tenantId)
  if (platform && !input.reason?.trim()) {
    throw new ReviewCenterAdminRequestError(
      400,
      'REVIEW_REASON_REQUIRED',
      'Add an operator note before changing another workspace.'
    )
  }
  const path = platform
    ? `/api/admin/review-center/tenants/${encodeURIComponent(input.tenantId!)}/evaluation-handoffs/process`
    : '/api/review-center/evaluation-handoffs/process'
  const payload = await request(path, {
    method: 'POST',
    tenantId: input.tenantId,
    body: {
      limit: input.limit ?? 10,
      ...(platform ? { reason: input.reason!.trim() } : {}),
    },
  })
  if (!isEvaluationHandoffProcessResult(payload)) {
    throw new ReviewCenterAdminRequestError(
      502,
      'INVALID_HANDOFF_PROCESS_RESPONSE',
      'Evaluation handoff processing returned an invalid response.'
    )
  }
  return payload
}
