/**
 * Client additions for the contact dossier that are not already covered by
 * `apps/web/src/lib/api/object-wiki.ts`: the evidence-peek read
 * (`GET /api/knowledge/wiki/:objectType/:objectId/items/:itemKey/evidence`, see
 * `apps/core/src/routes/object-wiki.ts` and `WikiEvidencePeekReader`). Mirrors the error-shape
 * handling of `object-wiki.ts` exactly so a failure here renders the same way the rest of the
 * dossier does; the wire success/`unavailable` shape is returned untouched so the caller renders
 * only what the server actually said.
 */

import { getApiBaseUrl } from '../api-config'
import { getAuthHeaders } from '../auth-utils'
import { ObjectWikiApiError, objectWikiFailureKind } from './object-wiki'
import type { ObjectWikiObjectType, WikiEvidencePeekResponse, WikiLanguage } from '@sara/contracts'

export interface GetWikiEvidencePeekInput {
  objectType: ObjectWikiObjectType
  objectId: string
  itemKey: string
  projectionId: string
  sourceRef: string
  language?: WikiLanguage
}

interface WireErrorBody {
  status?: unknown
  error?: { code?: unknown; message?: unknown }
}

/**
 * Reads the authorized passage for one citation. The route only ever quotes a source already cited
 * by the named item on the named projection, so a stale or mismatched `projectionId`/`itemKey`
 * comes back as `{ status: 'unavailable' }` with a reason, never as an error.
 */
export async function getWikiEvidencePeek(
  input: GetWikiEvidencePeekInput
): Promise<WikiEvidencePeekResponse> {
  const query = new URLSearchParams({
    projection_id: input.projectionId,
    source_ref: input.sourceRef,
    ...(input.language ? { language: input.language } : {}),
  })
  const response = await fetch(
    `${getApiBaseUrl()}/api/knowledge/wiki/${encodeURIComponent(input.objectType)}/${encodeURIComponent(
      input.objectId
    )}/items/${encodeURIComponent(input.itemKey)}/evidence?${query.toString()}`,
    { headers: await getAuthHeaders(), cache: 'no-store' }
  )
  const body = (await response.json().catch(() => null)) as
    | WikiEvidencePeekResponse
    | WireErrorBody
    | null

  if (!response.ok || body?.status === 'error') {
    const errorBody = body as WireErrorBody | null
    const code =
      typeof errorBody?.error?.code === 'string' ? errorBody.error.code : 'WIKI_READ_FAILED'
    const message =
      typeof errorBody?.error?.message === 'string'
        ? errorBody.error.message
        : 'The evidence passage could not be loaded.'
    throw new ObjectWikiApiError(
      message,
      code,
      response.status,
      objectWikiFailureKind(code, response.status)
    )
  }
  if (body?.status !== 'ok' && body?.status !== 'unavailable') {
    throw new ObjectWikiApiError(
      'The server returned an evidence shape this build does not understand.',
      'WIKI_CONTRACT_FAILED',
      500,
      'error'
    )
  }
  // The status check above is the runtime guard; `WireErrorBody.status` is `unknown`, so the
  // compiler cannot narrow the union from it.
  return body as WikiEvidencePeekResponse
}
