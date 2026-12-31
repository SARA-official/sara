import {
  SEMANTIC_MEMORY_SETTINGS_MUTATION_SCHEMA,
  semanticMemoryEffectiveSettingsResponseSchema,
  semanticMemorySettingsMutationSchema,
  semanticMemorySourceStatusAggregateSchema,
  semanticMemorySourceStatusListResponseSchema,
  type SemanticMemoryEffectiveSettingsResponse,
  type SemanticMemorySettingSource,
  type SemanticMemorySourceSettings,
  type SemanticMemorySourceStatusAggregate,
  type SemanticMemorySourceStatusEntry,
} from '@sara/contracts'

import { getApiBaseUrl } from '@/lib/api-config'
import { authFetch } from '@/lib/auth-utils'

export type {
  SemanticMemoryEffectiveSettingsResponse,
  SemanticMemoryScopeKind,
  SemanticMemoryScopeMode,
  SemanticMemorySettingSource,
  SemanticMemorySettingsMutation,
  SemanticMemorySourceSettings,
  SemanticMemorySourceStatusAggregate,
  SemanticMemorySourceStatusEntry,
  SemanticSourceAdapterState,
  SemanticSourceControlState,
  SemanticSourceCoverageState,
} from '@sara/contracts'

export class SemanticMemorySettingsRequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string
  ) {
    super(message)
    this.name = 'SemanticMemorySettingsRequestError'
  }
}

/** The caller is authenticated but not allowed to read this surface. Drives the forbidden state. */
export function isForbidden(error: unknown): boolean {
  return (
    error instanceof SemanticMemorySettingsRequestError &&
    (error.status === 401 || error.status === 403)
  )
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function boundedMessage(value: unknown, fallback: string): string {
  return typeof value === 'string' && value.trim().length > 0
    ? value.trim().slice(0, 240)
    : fallback
}

export async function getSemanticMemorySettings(
  signal?: AbortSignal
): Promise<SemanticMemoryEffectiveSettingsResponse> {
  const response = await authFetch(`${getApiBaseUrl()}/api/settings/semantic-memory`, {
    cache: 'no-store',
    signal,
  })
  const payload: unknown = await response.json().catch(() => null)
  if (!response.ok) {
    throw new SemanticMemorySettingsRequestError(
      response.status,
      isRecord(payload) && typeof payload.code === 'string'
        ? payload.code.slice(0, 100)
        : 'SEMANTIC_MEMORY_SETTINGS_REQUEST_FAILED',
      boundedMessage(
        isRecord(payload) ? payload.error : null,
        'Unable to load Semantic Memory settings.'
      )
    )
  }

  const parsed = semanticMemoryEffectiveSettingsResponseSchema.safeParse(payload)
  if (!parsed.success) {
    throw new SemanticMemorySettingsRequestError(
      502,
      'INVALID_SEMANTIC_MEMORY_SETTINGS_RESPONSE',
      'Semantic Memory settings returned an invalid response.'
    )
  }
  return parsed.data
}

export async function updateSemanticMemorySettings(input: {
  expectedRevision: number
  mailProcessingPermission?: { allowed: boolean; expected_revision: number }
  value: SemanticMemorySourceSettings
  idempotencyKey: string
  signal?: AbortSignal
}): Promise<SemanticMemoryEffectiveSettingsResponse> {
  const mutation = semanticMemorySettingsMutationSchema.parse({
    schema: SEMANTIC_MEMORY_SETTINGS_MUTATION_SCHEMA,
    expected_revision: input.expectedRevision,
    value: input.value,
    ...(input.mailProcessingPermission ? { mail_processing_permission: input.mailProcessingPermission } : {}),
  })
  const response = await authFetch(`${getApiBaseUrl()}/api/settings/semantic-memory`, {
    method: 'PUT',
    cache: 'no-store',
    headers: {
      'Content-Type': 'application/json',
      'Idempotency-Key': input.idempotencyKey,
    },
    body: JSON.stringify(mutation),
    signal: input.signal,
  })
  const payload: unknown = await response.json().catch(() => null)
  if (!response.ok) {
    throw new SemanticMemorySettingsRequestError(
      response.status,
      isRecord(payload) && typeof payload.code === 'string'
        ? payload.code.slice(0, 100)
        : 'SEMANTIC_MEMORY_SETTINGS_UPDATE_FAILED',
      boundedMessage(
        isRecord(payload) ? payload.error : null,
        'Unable to update Semantic Memory settings.'
      )
    )
  }
  const parsed = semanticMemoryEffectiveSettingsResponseSchema.safeParse(payload)
  if (!parsed.success) {
    throw new SemanticMemorySettingsRequestError(
      502,
      'INVALID_SEMANTIC_MEMORY_SETTINGS_RESPONSE',
      'Semantic Memory settings returned an invalid response.'
    )
  }
  return parsed.data
}

/**
 * Aggregate content-safe coverage status from the existing
 * `GET /api/settings/semantic-memory/source-status` endpoint: coverage flags and bounded
 * limitation codes only, never counts, source content, or identifiers.
 */
export async function getSourceStatus(
  signal?: AbortSignal
): Promise<SemanticMemorySourceStatusAggregate> {
  const response = await authFetch(
    `${getApiBaseUrl()}/api/settings/semantic-memory/source-status`,
    {
      cache: 'no-store',
      signal,
    }
  )
  const payload: unknown = await response.json().catch(() => null)
  if (!response.ok) {
    throw new SemanticMemorySettingsRequestError(
      response.status,
      isRecord(payload) && typeof payload.code === 'string'
        ? payload.code.slice(0, 100)
        : 'SEMANTIC_SOURCE_COVERAGE_REQUEST_FAILED',
      boundedMessage(
        isRecord(payload) ? payload.error : null,
        'Unable to load Semantic Memory source status.'
      )
    )
  }
  const parsed = semanticMemorySourceStatusAggregateSchema.safeParse(payload)
  if (!parsed.success) {
    throw new SemanticMemorySettingsRequestError(
      502,
      'INVALID_SEMANTIC_SOURCE_STATUS_RESPONSE',
      'Semantic Memory source status returned an invalid response.'
    )
  }
  return parsed.data
}

/**
 * Per-family content-safe status from `GET /api/settings/semantic-memory/source-status/sources`.
 * The endpoint lands with the final C6 assembly; the client exists now so the UI slice is
 * testable against fixtures. Until the route is registered, Core answers 404 and this throws.
 */
export async function getSourceStatusPerFamily(
  signal?: AbortSignal
): Promise<readonly SemanticMemorySourceStatusEntry[]> {
  const response = await authFetch(
    `${getApiBaseUrl()}/api/settings/semantic-memory/source-status/sources`,
    { cache: 'no-store', signal }
  )
  const payload: unknown = await response.json().catch(() => null)
  if (!response.ok) {
    throw new SemanticMemorySettingsRequestError(
      response.status,
      isRecord(payload) && typeof payload.code === 'string'
        ? payload.code.slice(0, 100)
        : 'SEMANTIC_SOURCE_STATUS_SOURCES_REQUEST_FAILED',
      boundedMessage(
        isRecord(payload) ? payload.error : null,
        'Unable to load Semantic Memory per-source status.'
      )
    )
  }
  const parsed = semanticMemorySourceStatusListResponseSchema.safeParse(payload)
  if (!parsed.success) {
    throw new SemanticMemorySettingsRequestError(
      502,
      'INVALID_SEMANTIC_SOURCE_STATUS_RESPONSE',
      'Semantic Memory per-source status returned an invalid response.'
    )
  }
  return parsed.data.sources
}

export function semanticMemorySettingSourceLabel(source: SemanticMemorySettingSource): string {
  switch (source) {
    case 'tenant_override':
      return 'Workspace override'
    case 'platform_default':
      return 'Platform default'
    case 'product_default':
      return 'Product default'
  }
}
