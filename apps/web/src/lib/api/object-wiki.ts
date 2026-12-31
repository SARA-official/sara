/**
 * Client for the object wiki route family ("What SARA knows about X").
 *
 * Every failure is mapped to an explicit kind and carried out with its server reason. There is no
 * silent fallback: an unreachable, denied, or contract-breaking response becomes an error the panel
 * renders as an error, never an empty page.
 */

import { getApiBaseUrl } from '../api-config'
import { getAuthHeaders } from '../auth-utils'
import { runWithRequestDeadline, type RequestDeadlineOptions } from './request-deadline'
import {
  OBJECT_WIKI_PAGE_SCHEMA,
  type ObjectWikiObjectType,
  type ObjectWikiOverviewResponse,
  type ObjectWikiPage,
  type ObjectWikiPageResponse,
  type ObjectWikiSemanticReview,
  type WikiChangeReport,
  type WikiItemAction,
  type WikiItemActionRequest,
  type WikiItemActionResponse,
  type WikiLanguage,
  type WikiRevision,
} from '@sara/contracts'

/**
 * How the UI has to behave, derived from the wire error. `disabled` and `forbidden` are terminal
 * for the read; `conflict` means the page the user acted on is no longer the current one.
 */
export type ObjectWikiFailureKind =
  | 'disabled'
  | 'forbidden'
  | 'not_found'
  | 'conflict'
  | 'pending'
  | 'error'

export class ObjectWikiApiError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly status: number,
    readonly kind: ObjectWikiFailureKind,
    readonly current?: { projection_id: string; head_version: number }
  ) {
    super(message)
    this.name = 'ObjectWikiApiError'
  }
}

const DISABLED_CODES = new Set([
  'WIKI_DISABLED',
  'WIKI_ROLLOUT_DENIED',
  'WIKI_ACTIONS_DISABLED',
  'AU7_DECISION_MISSING',
])
const CONFLICT_CODES = new Set([
  'WIKI_STALE_HEAD',
  'AU7_STALE_PRECONDITION',
  'AU7_IDEMPOTENCY_CONFLICT',
])

export function objectWikiFailureKind(code: string, status: number): ObjectWikiFailureKind {
  if (status === 425) return 'pending'
  if (DISABLED_CODES.has(code)) return 'disabled'
  if (CONFLICT_CODES.has(code) || status === 409) return 'conflict'
  if (code === 'AUTH_REQUIRED' || status === 401 || status === 403) return 'forbidden'
  if (code === 'WIKI_SUBJECT_NOT_FOUND' || status === 404) return 'not_found'
  return 'error'
}

interface WireError {
  code?: unknown
  message?: unknown
  current?: { projection_id?: unknown; head_version?: unknown }
}

function readWireError(
  body: { error?: WireError } | null,
  status: number,
  fallbackCode: string,
  fallbackMessage: string
): ObjectWikiApiError {
  const code = typeof body?.error?.code === 'string' ? body.error.code : fallbackCode
  const message = typeof body?.error?.message === 'string' ? body.error.message : fallbackMessage
  const rawCurrent = body?.error?.current
  const current =
    typeof rawCurrent?.projection_id === 'string' && typeof rawCurrent.head_version === 'number'
      ? { projection_id: rawCurrent.projection_id, head_version: rawCurrent.head_version }
      : undefined
  return new ObjectWikiApiError(message, code, status, objectWikiFailureKind(code, status), current)
}

async function readJson(response: Response): Promise<Record<string, unknown> | null> {
  return (await response.json().catch(() => null)) as Record<string, unknown> | null
}

function wikiPath(objectType: ObjectWikiObjectType, objectId: string): string {
  return `${getApiBaseUrl()}/api/knowledge/wiki/${encodeURIComponent(objectType)}/${encodeURIComponent(objectId)}`
}

export interface GetObjectWikiPageInput {
  objectType: ObjectWikiObjectType
  objectId: string
  language?: WikiLanguage
}

export function readObjectWikiSemanticReview(
  page: ObjectWikiPage
): ObjectWikiSemanticReview | null {
  return page.generation.semantic_review ?? null
}

export async function getObjectWikiPage(
  input: GetObjectWikiPageInput,
  options: RequestDeadlineOptions = {}
): Promise<ObjectWikiPage> {
  return runWithRequestDeadline(
    {
      ...options,
      timeoutMessage: 'Das Laden von SARAs Wissen dauert zu lange. Bitte versuche es erneut.',
    },
    async ({ signal, guard }) => {
      const query = input.language ? `?language=${encodeURIComponent(input.language)}` : ''
      const headers = await guard(getAuthHeaders())
      const response = await guard(
        fetch(`${wikiPath(input.objectType, input.objectId)}${query}`, {
          headers,
          cache: 'no-store',
          signal,
        })
      )
      const body = (await guard(readJson(response))) as ObjectWikiPageResponse | null

      if (!response.ok || body?.status === 'error') {
        throw readWireError(
          body as { error?: WireError } | null,
          response.status,
          'WIKI_READ_FAILED',
          'Die Seite konnte nicht geladen werden.'
        )
      }
      if (body?.status !== 'ok' || body.page?.schema !== OBJECT_WIKI_PAGE_SCHEMA) {
        throw new ObjectWikiApiError(
          'Die Antwort für diese Seite konnte nicht gelesen werden.',
          'WIKI_CONTRACT_FAILED',
          500,
          'error'
        )
      }
      return body.page
    }
  )
}

export interface RefreshObjectWikiPageInput extends GetObjectWikiPageInput {
  language: WikiLanguage
}

export interface RefreshObjectWikiPageAccepted {
  status: 'accepted'
  previous_projection_id: string | null
  regeneration: {
    status: 'none' | 'queued' | 'running' | 'failed'
    queued_at: string | null
    started_at: string | null
    last_error_at: string | null
    last_error_reason: string | null
  }
}

export async function refreshObjectWikiPage(
  input: RefreshObjectWikiPageInput,
  options: RequestDeadlineOptions = {}
): Promise<RefreshObjectWikiPageAccepted> {
  return runWithRequestDeadline(
    { ...options, timeoutMessage: 'Refreshing SARA’s knowledge timed out. Please try again.' },
    async ({ signal, guard }) => {
      const headers = await guard(getAuthHeaders())
      const response = await guard(fetch(wikiPath(input.objectType, input.objectId), {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'refresh', language: input.language }),
        cache: 'no-store',
        signal,
      }))
      const body = await guard(readJson(response))
      if (!response.ok) {
        throw readWireError(body as { error?: WireError } | null, response.status,
          'WIKI_REFRESH_FAILED', 'This page could not be refreshed.')
      }
      if (
        response.status !== 202 || body?.status !== 'accepted' ||
        !(body.previous_projection_id === null || typeof body.previous_projection_id === 'string') ||
        !body.regeneration || typeof body.regeneration !== 'object' ||
        !['none', 'queued', 'running', 'failed'].includes(
          String((body.regeneration as Record<string, unknown>).status)
        )
      ) {
        throw new ObjectWikiApiError(
          'The server returned a refresh response this build does not understand.',
          'WIKI_CONTRACT_FAILED', 500, 'error'
        )
      }
      const regeneration = body.regeneration as RefreshObjectWikiPageAccepted['regeneration']
      for (const field of ['queued_at', 'started_at', 'last_error_at', 'last_error_reason'] as const) {
        if (!(regeneration[field] === null || typeof regeneration[field] === 'string')) {
          throw new ObjectWikiApiError(
            'The server returned a refresh response this build does not understand.',
            'WIKI_CONTRACT_FAILED', 500, 'error'
          )
        }
      }
      return { status: 'accepted', previous_projection_id: body.previous_projection_id,
        regeneration }
    }
  )
}

export interface SubmitWikiItemActionInput {
  objectType: ObjectWikiObjectType
  objectId: string
  itemKey: string
  request: WikiItemActionRequest
}

export async function submitWikiItemAction(
  input: SubmitWikiItemActionInput
): Promise<WikiChangeReport> {
  const response = await fetch(
    `${wikiPath(input.objectType, input.objectId)}/items/${encodeURIComponent(input.itemKey)}/actions`,
    {
      method: 'POST',
      headers: { ...(await getAuthHeaders()), 'Content-Type': 'application/json' },
      body: JSON.stringify(input.request),
    }
  )
  const body = (await readJson(response)) as WikiItemActionResponse | null

  if (!response.ok || body?.status === 'error') {
    throw readWireError(
      body as { error?: WireError } | null,
      response.status,
      'WIKI_ACTION_FAILED',
      'The change could not be applied.'
    )
  }
  if (body?.status !== 'ok' || !body.report) {
    throw new ObjectWikiApiError(
      'The server returned a change report this build does not understand.',
      'WIKI_CONTRACT_FAILED',
      500,
      'error'
    )
  }
  return body.report
}

export interface RevertWikiRevisionInput {
  objectType: ObjectWikiObjectType
  objectId: string
  revisionId: string
  requestId: string
  expected: WikiItemActionRequest['expected']
}

export async function revertWikiRevision(
  input: RevertWikiRevisionInput
): Promise<WikiChangeReport> {
  const response = await fetch(
    `${wikiPath(input.objectType, input.objectId)}/revisions/${encodeURIComponent(input.revisionId)}/revert`,
    {
      method: 'POST',
      headers: { ...(await getAuthHeaders()), 'Content-Type': 'application/json' },
      body: JSON.stringify({ request_id: input.requestId, expected: input.expected }),
    }
  )
  const body = (await readJson(response)) as WikiItemActionResponse | null

  if (!response.ok || body?.status === 'error') {
    throw readWireError(
      body as { error?: WireError } | null,
      response.status,
      'WIKI_REVERT_UNAVAILABLE',
      'The change could not be reverted.'
    )
  }
  if (body?.status !== 'ok' || !body.report) {
    throw new ObjectWikiApiError(
      'The server returned a change report this build does not understand.',
      'WIKI_CONTRACT_FAILED',
      500,
      'error'
    )
  }
  return body.report
}

export async function addWikiOwnerFact(input: {
  objectType: ObjectWikiObjectType
  objectId: string
  requestId: string
  text: string
}): Promise<void> {
  const response = await fetch(`${wikiPath(input.objectType, input.objectId)}/facts`, {
    method: 'POST',
    headers: { ...(await getAuthHeaders()), 'Content-Type': 'application/json' },
    body: JSON.stringify({ request_id: input.requestId, text: input.text }),
  })
  const body = (await readJson(response)) as { status?: string; unit_id?: string; error?: WireError } | null
  if (!response.ok) {
    throw readWireError(body, response.status, 'WIKI_FACT_FAILED', 'The fact could not be saved.')
  }
  if (body?.status !== 'ok' || typeof body.unit_id !== 'string') {
    throw new ObjectWikiApiError('The server returned a fact response this build does not understand.', 'WIKI_CONTRACT_FAILED', 500, 'error')
  }
}

export interface ListWikiRevisionsInput {
  objectType: ObjectWikiObjectType
  objectId: string
  itemKey?: string
}

export interface WikiRevisionPage {
  revisions: WikiRevision[]
  total: number
  next_cursor: string | null
}

export async function listWikiRevisionPage(input: ListWikiRevisionsInput & { cursor?: string }): Promise<WikiRevisionPage> {
  const params = new URLSearchParams()
  if (input.itemKey) params.set('item_key', input.itemKey)
  if (input.cursor) params.set('cursor', input.cursor)
  const query = params.toString()
  const response = await fetch(`${wikiPath(input.objectType, input.objectId)}/revisions${query ? `?${query}` : ''}`, {
    headers: await getAuthHeaders(), cache: 'no-store',
  })
  const body = await readJson(response) as Partial<WikiRevisionPage> | null
  if (!response.ok) throw readWireError(body as { error?: WireError } | null, response.status, 'WIKI_READ_FAILED', 'The history could not be loaded.')
  if (!Array.isArray(body?.revisions) || typeof body.total !== 'number' || !(body.next_cursor === null || typeof body.next_cursor === 'string')) {
    throw new ObjectWikiApiError('The server returned a history shape this build does not understand.', 'WIKI_CONTRACT_FAILED', 500, 'error')
  }
  return { revisions: body.revisions, total: body.total, next_cursor: body.next_cursor }
}

export async function listWikiRevisions(input: ListWikiRevisionsInput): Promise<WikiRevision[]> {
  const query = input.itemKey ? `?item_key=${encodeURIComponent(input.itemKey)}` : ''
  const response = await fetch(`${wikiPath(input.objectType, input.objectId)}/revisions${query}`, {
    headers: await getAuthHeaders(),
    cache: 'no-store',
  })
  const body = (await readJson(response)) as { revisions?: WikiRevision[] } | null

  if (!response.ok) {
    throw readWireError(
      body as { error?: WireError } | null,
      response.status,
      'WIKI_READ_FAILED',
      'The history could not be loaded.'
    )
  }
  if (!Array.isArray(body?.revisions)) {
    throw new ObjectWikiApiError(
      'The server returned a history shape this build does not understand.',
      'WIKI_CONTRACT_FAILED',
      500,
      'error'
    )
  }
  return body.revisions
}

/** Idempotency key for one user gesture; the same key retried is an exact retry server-side. */
export function newWikiRequestId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return `wiki-${Date.now()}-${Math.random().toString(16).slice(2)}`
}

export type { WikiItemAction }
export type { ObjectWikiSemanticReview }

export async function listObjectWikiPages(input: { language?: WikiLanguage; limit?: number; offset?: number; q?: string } = {}): Promise<ObjectWikiOverviewResponse> {
  const query = new URLSearchParams()
  if (input.language) query.set('language', input.language)
  if (input.limit !== undefined) query.set('limit', String(input.limit))
  if (input.offset !== undefined) query.set('offset', String(input.offset))
  if (input.q !== undefined) query.set('q', input.q)
  const headers = await getAuthHeaders()
  const response = await fetch(`${getApiBaseUrl()}/api/knowledge/wiki/pages?${query}`, { headers, cache: 'no-store' })
  const body = await readJson(response)
  if (!response.ok) throw readWireError(body as { error?: WireError } | null, response.status, 'WIKI_READ_FAILED', 'The wiki overview could not be loaded.')
  if (!body || !Array.isArray(body.pages) || typeof body.total !== 'number' || typeof body.has_more !== 'boolean' || !body.summary) {
    throw new ObjectWikiApiError('The wiki overview response is invalid.', 'WIKI_CONTRACT_FAILED', 500, 'error')
  }
  return body as unknown as ObjectWikiOverviewResponse
}
