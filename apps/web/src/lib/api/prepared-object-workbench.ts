import { getApiBaseUrl } from '@/lib/api-config'
import { getAuthHeaders } from '@/lib/auth-utils'
import {
  RequestTimeoutError,
  runWithRequestDeadline,
  type RequestDeadlineContext,
  type RequestDeadlineOptions,
} from './request-deadline'

const WORKBENCH_OBJECTS_PATH = '/api/prepared-objects/admin/workbench/objects'
const WORKBENCH_OBJECT_TYPES_PATH = '/api/prepared-objects/admin/workbench/object-types'
const WORKBENCH_REQUEST_TIMEOUT_MS = 5_000
const WORKBENCH_OBJECTS_TIMEOUT_MESSAGE =
  'Suche läuft noch. Es liegt noch kein Ergebnis vor. Bitte versuche es erneut.'
const WORKBENCH_OBJECT_TYPES_TIMEOUT_MESSAGE =
  'Die Objekttypen konnten noch nicht geladen werden. Bitte versuche es erneut.'

export interface PreparedObjectWorkbenchRow {
  object_ref_id: string
  object_type: string
  object_id: string
  source_kind: string
  title: string | null
  safe_to_answer_from_metadata: boolean
  detail_required: boolean
  raw_source_required: boolean
  metadata_status: string
  ai_enrichment_state: string
  confidence_score: number
  missing_tool: boolean
  missing_tool_mappings: unknown[]
  last_job_at: string | null
  updated_at: string
}

export interface PreparedObjectWorkbenchPage {
  objects: PreparedObjectWorkbenchRow[]
  paging: {
    limit: number
    offset: number
    has_more: boolean
  }
  generated_at: string
}

export interface ListPreparedObjectWorkbenchObjectsInput {
  objectType?: string
  query?: string
  limit?: number
  offset?: number
}

export class PreparedObjectWorkbenchApiError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly status: number
  ) {
    super(message)
    this.name = 'PreparedObjectWorkbenchApiError'
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

function isAbortError(value: unknown): boolean {
  return isRecord(value) && value.name === 'AbortError'
}

function workbenchClientTimeoutError(message: string): PreparedObjectWorkbenchApiError {
  return new PreparedObjectWorkbenchApiError(message, 'WORKBENCH_CLIENT_TIMEOUT', 0)
}

function workbenchClientAbortError(): PreparedObjectWorkbenchApiError {
  return new PreparedObjectWorkbenchApiError(
    'Die Anfrage wurde abgebrochen. Bitte versuche es erneut.',
    'WORKBENCH_CLIENT_ABORTED',
    0
  )
}

async function runWorkbenchRequest<T>(
  timeoutMessage: string,
  work: (context: RequestDeadlineContext) => Promise<T>,
  options: Pick<RequestDeadlineOptions, 'signal'> = {}
): Promise<T> {
  try {
    return await runWithRequestDeadline(
      { signal: options.signal, timeoutMs: WORKBENCH_REQUEST_TIMEOUT_MS, timeoutMessage },
      work
    )
  } catch (error: unknown) {
    if (error instanceof RequestTimeoutError) {
      throw workbenchClientTimeoutError(timeoutMessage)
    }
    if (isAbortError(error)) {
      throw workbenchClientAbortError()
    }
    throw error
  }
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === 'string'
}

function parseRow(value: unknown): PreparedObjectWorkbenchRow | null {
  if (!isRecord(value)) return null
  if (
    typeof value.object_ref_id !== 'string' ||
    typeof value.object_type !== 'string' ||
    typeof value.object_id !== 'string' ||
    typeof value.source_kind !== 'string' ||
    !isNullableString(value.title) ||
    typeof value.safe_to_answer_from_metadata !== 'boolean' ||
    typeof value.detail_required !== 'boolean' ||
    typeof value.raw_source_required !== 'boolean' ||
    typeof value.metadata_status !== 'string' ||
    typeof value.ai_enrichment_state !== 'string' ||
    typeof value.confidence_score !== 'number' ||
    typeof value.missing_tool !== 'boolean' ||
    !Array.isArray(value.missing_tool_mappings) ||
    !isNullableString(value.last_job_at) ||
    typeof value.updated_at !== 'string'
  ) {
    return null
  }
  return value as unknown as PreparedObjectWorkbenchRow
}

function responseError(
  body: unknown,
  status: number,
  fallback: string
): PreparedObjectWorkbenchApiError {
  const error = isRecord(body) && isRecord(body.error) ? body.error : null
  const code =
    status === 401
      ? 'WORKBENCH_UNAUTHORIZED'
      : status === 403
        ? 'WORKBENCH_FORBIDDEN'
        : isRecord(error) && typeof error.code === 'string'
          ? error.code
          : 'WORKBENCH_READ_FAILED'
  const message =
    status === 401
      ? 'Bitte melde dich erneut an, um die Objekte zu laden.'
      : status === 403
        ? 'Du hast keine Berechtigung, diese Objekte zu laden.'
        : fallback
  return new PreparedObjectWorkbenchApiError(message, code, status)
}

function parsePage(body: unknown): PreparedObjectWorkbenchPage | null {
  if (!isRecord(body) || body.status !== 'ok' || !Array.isArray(body.objects)) return null
  if (!isRecord(body.paging) || typeof body.generated_at !== 'string') return null
  const objects = body.objects.map(parseRow)
  if (objects.some((object): object is null => object === null)) return null
  if (
    typeof body.paging.limit !== 'number' ||
    typeof body.paging.offset !== 'number' ||
    typeof body.paging.has_more !== 'boolean'
  ) {
    return null
  }
  return {
    objects: objects as PreparedObjectWorkbenchRow[],
    paging: body.paging as PreparedObjectWorkbenchPage['paging'],
    generated_at: body.generated_at,
  }
}

function parseObjectTypes(body: unknown): string[] | null {
  if (!isRecord(body) || body.status !== 'ok' || !Array.isArray(body.object_types)) return null
  if (typeof body.generated_at !== 'string') return null
  if (body.object_types.some((type) => typeof type !== 'string')) return null
  return [...new Set(body.object_types as string[])].sort((left, right) =>
    left.localeCompare(right)
  )
}

async function listPreparedObjectWorkbenchObjectsWithTimeout(
  input: ListPreparedObjectWorkbenchObjectsInput = {},
  options: Pick<RequestDeadlineOptions, 'signal'> = {}
): Promise<PreparedObjectWorkbenchPage> {
  const params = new URLSearchParams()
  if (input.objectType) params.set('object_type', input.objectType)
  if (input.query?.trim()) params.set('q', input.query.trim())
  if (input.limit !== undefined) params.set('limit', String(input.limit))
  if (input.offset !== undefined) params.set('offset', String(input.offset))

  return runWorkbenchRequest(
    WORKBENCH_OBJECTS_TIMEOUT_MESSAGE,
    async ({ signal, guard }) => {
      const response = await fetch(
        `${getApiBaseUrl()}${WORKBENCH_OBJECTS_PATH}?${params.toString()}`,
        {
          headers: await guard(getAuthHeaders()),
          cache: 'no-store',
          signal,
        }
      )
      let body: unknown = null
      try {
        body = await response.json()
      } catch (error: unknown) {
        if (isAbortError(error)) throw error
      }
      if (!response.ok) {
        throw responseError(body, response.status, 'Die Objekte konnten nicht geladen werden.')
      }

      const page = parsePage(body)
      if (!page) {
        throw new PreparedObjectWorkbenchApiError(
          'Die Antwort auf die Objektsuche konnte nicht gelesen werden.',
          'INVALID_WORKBENCH_RESPONSE',
          502
        )
      }
      return page
    },
    options
  )
}

export async function listPreparedObjectWorkbenchObjects(
  input: ListPreparedObjectWorkbenchObjectsInput = {},
  options: Pick<RequestDeadlineOptions, 'signal'> = {}
): Promise<PreparedObjectWorkbenchPage> {
  return listPreparedObjectWorkbenchObjectsWithTimeout(input, options)
}

/** The type filter is derived from the server-owned object_ref rows by the dedicated type endpoint. */
export async function listPreparedObjectTypes(): Promise<string[]> {
  return runWorkbenchRequest(WORKBENCH_OBJECT_TYPES_TIMEOUT_MESSAGE, async ({ signal, guard }) => {
    const response = await fetch(`${getApiBaseUrl()}${WORKBENCH_OBJECT_TYPES_PATH}`, {
      headers: await guard(getAuthHeaders()),
      cache: 'no-store',
      signal,
    })
    let body: unknown = null
    try {
      body = await response.json()
    } catch (error: unknown) {
      if (isAbortError(error)) throw error
    }
    if (!response.ok) {
      throw responseError(body, response.status, 'Die Objekttypen konnten nicht geladen werden.')
    }

    const objectTypes = parseObjectTypes(body)
    if (!objectTypes) {
      throw new PreparedObjectWorkbenchApiError(
        'Die Antwort mit den Objekttypen konnte nicht gelesen werden.',
        'INVALID_WORKBENCH_TYPE_RESPONSE',
        502
      )
    }
    return objectTypes
  })
}
