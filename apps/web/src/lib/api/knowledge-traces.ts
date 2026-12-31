/**
 * Client for the redacted retrieval-trace surface (`GET /api/knowledge/traces`).
 *
 * The server hands back a whitelist projection: stage status and counts, coverage, errors -- never
 * the query, never a stored result payload, never a raw trace id. This client adds nothing to it,
 * and it distinguishes *why* a read failed, because the page has to say "you may not see this"
 * differently from "this broke" and differently again from "there is nothing here yet".
 */

import { getApiBaseUrl } from '../api-config'
import { getAuthHeaders } from '../auth-utils'

export const KNOWLEDGE_TRACE_LIST_SCHEMA =
  'sara.knowledge-retrieval-trace-product-projection-list.v1'

export type KnowledgeTraceStageStatus = 'available' | 'empty' | 'unavailable' | 'invalid'
export type KnowledgeTraceStageName = 'lexical' | 'vector' | 'fused' | 'selected'

export interface KnowledgeTraceStage {
  status: KnowledgeTraceStageStatus
  result_count: number
}

export interface KnowledgeTraceProjection {
  schema: string
  trace_ref: string | null
  created_at: string | null
  consumer_classification: string
  query_fingerprint: null
  query_fingerprint_status: string
  stages: Record<KnowledgeTraceStageName, KnowledgeTraceStage>
  selected_count: number
  token_estimate: number | null
  coverage: {
    status: 'complete' | 'partial' | 'unavailable'
    total_stage_count: number
    available_stage_count: number
    populated_stage_count: number
    limitations: string[]
  }
  errors: { count: number; codes: string[] }
}

export interface KnowledgeTraceListResult {
  schema: string
  traces: KnowledgeTraceProjection[]
  returned_count: number
  requested_limit: number
  truncated: boolean
  continuation_ref: string | null
}

/** `blocked` is a product state here, not an error: the trace table is manager-only by contract. */
export type KnowledgeTraceFailureKind = 'blocked' | 'unauthenticated' | 'not_wired' | 'failed'

export class KnowledgeTraceApiError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly status: number,
    readonly kind: KnowledgeTraceFailureKind
  ) {
    super(message)
    this.name = 'KnowledgeTraceApiError'
  }
}

function failureKind(status: number): KnowledgeTraceFailureKind {
  if (status === 401) return 'unauthenticated'
  if (status === 403) return 'blocked'
  // A route that is not registered in this deployment is a wiring fact, not a server fault.
  if (status === 404) return 'not_wired'
  return 'failed'
}

export async function listKnowledgeTraces(
  input: { limit?: number; before?: string; signal?: AbortSignal } = {}
): Promise<KnowledgeTraceListResult> {
  const params = new URLSearchParams()
  if (input.limit !== undefined) params.set('limit', String(input.limit))
  if (input.before !== undefined) params.set('before', input.before)
  const query = params.size > 0 ? `?${params.toString()}` : ''

  const response = await fetch(`${getApiBaseUrl()}/api/knowledge/traces${query}`, {
    headers: await getAuthHeaders(),
    cache: 'no-store',
    signal: input.signal,
  })
  const body = (await response.json().catch(() => null)) as
    | (Partial<KnowledgeTraceListResult> & { error?: unknown; code?: unknown })
    | null

  if (!response.ok) {
    const code =
      typeof body?.code === 'string' ? body.code.slice(0, 100) : 'KNOWLEDGE_TRACE_READ_FAILED'
    const message =
      typeof body?.error === 'string' ? body.error : 'The retrieval traces could not be read.'
    throw new KnowledgeTraceApiError(message, code, response.status, failureKind(response.status))
  }
  if (!body || !Array.isArray(body.traces)) {
    throw new KnowledgeTraceApiError(
      'The retrieval trace list came back in a shape this page does not understand.',
      'INVALID_KNOWLEDGE_TRACE_RESPONSE',
      502,
      'failed'
    )
  }
  return {
    schema: typeof body.schema === 'string' ? body.schema : KNOWLEDGE_TRACE_LIST_SCHEMA,
    traces: body.traces,
    returned_count: body.returned_count ?? body.traces.length,
    requested_limit: body.requested_limit ?? body.traces.length,
    truncated: body.truncated ?? false,
    continuation_ref: body.continuation_ref ?? null,
  }
}
