import { getApiBaseUrl } from '@/lib/api-config'
import { authFetch } from '@/lib/auth-utils'

/**
 * Client for the dev-control plugin's work items (PLG-L07), served by
 * `GET/POST /api/plugins/dev-control/work-items`. The workspace comes from the session; nothing
 * here names a tenant.
 *
 * Not the AI-employees work-item client (`lib/api/work-items.ts`): these items live in the
 * installed dev-control plugin's own storage.
 */

export type DevControlWorkItemStatus = 'open' | 'in_progress' | 'blocked' | 'done' | 'unknown'

export interface DevControlWorkItem {
  readonly id: string
  readonly title: string
  readonly status: DevControlWorkItemStatus
  readonly rawStatus: string
  readonly sources: readonly string[]
}

export interface DevControlCoverage {
  readonly total: number
  readonly mapped: number
  readonly unknown: number
  readonly unmappedRawStatuses: readonly string[]
}

export type DevControlWorkItemsResponse =
  | {
      readonly state: 'not_installed'
      readonly installation: { readonly installationId: string; readonly state: string } | null
    }
  | {
      readonly state: 'ok'
      readonly installationId: string
      readonly items: readonly DevControlWorkItem[]
      readonly coverage: DevControlCoverage | null
      readonly truncated: boolean
    }

export class DevControlRequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: string
  ) {
    super(`dev-control request failed (${status} ${code})`)
    this.name = 'DevControlRequestError'
  }
}

const ENDPOINT = '/api/plugins/dev-control/work-items'
const DECISIONS_ENDPOINT = '/api/plugins/dev-control/decisions'

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

async function request(
  init: RequestInit,
  signal?: AbortSignal,
  endpoint: string = ENDPOINT
): Promise<unknown> {
  let response: Response
  try {
    response = await authFetch(`${getApiBaseUrl()}${endpoint}`, {
      cache: 'no-store',
      ...init,
      signal,
    })
  } catch (error) {
    if (signal?.aborted) throw error
    throw new DevControlRequestError(0, 'DEV_CONTROL_UNREACHABLE')
  }
  const payload: unknown = await response.json().catch(() => null)
  if (!response.ok) {
    const error = isRecord(payload) && isRecord(payload.error) ? payload.error : null
    const code = error && typeof error.code === 'string' ? error.code : 'DEV_CONTROL_FAILED'
    throw new DevControlRequestError(response.status, code)
  }
  return payload
}

export async function listDevControlWorkItems(
  signal?: AbortSignal
): Promise<DevControlWorkItemsResponse> {
  const payload = await request({ method: 'GET' }, signal)
  if (
    !isRecord(payload) ||
    (payload.state !== 'not_installed' && !(payload.state === 'ok' && Array.isArray(payload.items)))
  ) {
    throw new DevControlRequestError(502, 'INVALID_DEV_CONTROL_RESPONSE')
  }
  return payload as unknown as DevControlWorkItemsResponse
}

export async function createDevControlWorkItem(input: {
  readonly title: string
  readonly status?: Exclude<DevControlWorkItemStatus, 'unknown'>
}): Promise<DevControlWorkItem | null> {
  const payload = await request({
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  })
  if (isRecord(payload) && payload.state === 'not_installed') return null
  if (!isRecord(payload) || payload.state !== 'ok' || !isRecord(payload.item)) {
    throw new DevControlRequestError(502, 'INVALID_DEV_CONTROL_RESPONSE')
  }
  return payload.item as unknown as DevControlWorkItem
}

/**
 * D3: decisions recorded by the dev-control plugin (0.4.0+), served by
 * `GET/POST /api/plugins/dev-control/decisions`. An installation on an older release answers
 * `update_required`, which is neither "not installed" nor an empty list.
 */
export type DevControlDecisionStatus = 'proposed' | 'decided' | 'superseded'

export interface DevControlDecision {
  readonly id: string
  readonly title: string
  readonly question: string
  readonly status: DevControlDecisionStatus
  readonly decision: string
  readonly decidedAt: string | null
  readonly createdAt: string
  /** PLG-L06 (0.5.0): empty / null for a decision recorded as text. */
  readonly options: readonly {
    readonly id: string
    readonly label: string
    readonly consequence?: string
  }[]
  readonly recipients: readonly {
    readonly kind: string
    readonly id: string
    readonly label: string
  }[]
  readonly answer: {
    readonly optionId: string
    readonly answeredBy: string
    readonly answeredAtMs: number
  } | null
}

/** What a write answered when it did not store anything: the page shows the matching state. */
export type DevControlDecisionWriteSkipped =
  | { readonly state: 'not_installed' }
  | { readonly state: 'update_required'; readonly requiredVersion: string }

export type DevControlDecisionsResponse =
  | {
      readonly state: 'not_installed'
      readonly installation: { readonly installationId: string; readonly state: string } | null
    }
  | {
      readonly state: 'update_required'
      readonly installationId: string
      readonly requiredVersion: string
    }
  | {
      readonly state: 'ok'
      readonly installationId: string
      readonly decisions: readonly DevControlDecision[]
      readonly truncated: boolean
    }

export async function listDevControlDecisions(
  signal?: AbortSignal
): Promise<DevControlDecisionsResponse> {
  const payload = await request({ method: 'GET' }, signal, DECISIONS_ENDPOINT)
  if (
    !isRecord(payload) ||
    (payload.state !== 'not_installed' &&
      !(payload.state === 'update_required' && typeof payload.requiredVersion === 'string') &&
      !(payload.state === 'ok' && Array.isArray(payload.decisions)))
  ) {
    throw new DevControlRequestError(502, 'INVALID_DEV_CONTROL_RESPONSE')
  }
  return payload as unknown as DevControlDecisionsResponse
}

export interface DevControlDecisionRecipientInput {
  readonly kind: 'lane' | 'plan_item' | 'pull_request' | 'host' | 'session'
  readonly id: string
  readonly label: string
}

const skippedOf = (payload: unknown): DevControlDecisionWriteSkipped | null => {
  if (!isRecord(payload)) return null
  if (payload.state === 'not_installed') return { state: 'not_installed' }
  if (payload.state === 'update_required' && typeof payload.requiredVersion === 'string') {
    return { state: 'update_required', requiredVersion: payload.requiredVersion }
  }
  return null
}

export async function createDevControlDecision(input: {
  readonly title: string
  readonly status: DevControlDecisionStatus
  readonly decision?: string
  readonly question?: string
  readonly options?: readonly { readonly label: string; readonly consequence?: string }[]
  readonly recipients?: readonly DevControlDecisionRecipientInput[]
}): Promise<DevControlDecision | DevControlDecisionWriteSkipped> {
  const payload = await request(
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    },
    undefined,
    DECISIONS_ENDPOINT
  )
  const skipped = skippedOf(payload)
  if (skipped !== null) return skipped
  if (!isRecord(payload) || payload.state !== 'ok' || !isRecord(payload.decision)) {
    throw new DevControlRequestError(502, 'INVALID_DEV_CONTROL_RESPONSE')
  }
  return payload.decision as unknown as DevControlDecision
}

/**
 * PLG-L06: answers an open decision with one of its options through
 * `POST /api/plugins/dev-control/decisions/:id/answer`. A refused answer (unknown option, already
 * answered, superseded) is a `DevControlRequestError` with code `DECISION_ANSWER_REFUSED`.
 */
export async function answerDevControlDecision(
  decisionId: string,
  optionId: string
): Promise<DevControlDecision | DevControlDecisionWriteSkipped> {
  const payload = await request(
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ optionId }),
    },
    undefined,
    `${DECISIONS_ENDPOINT}/${encodeURIComponent(decisionId)}/answer`
  )
  const skipped = skippedOf(payload)
  if (skipped !== null) return skipped
  if (!isRecord(payload) || payload.state !== 'ok' || !isRecord(payload.decision)) {
    throw new DevControlRequestError(502, 'INVALID_DEV_CONTROL_RESPONSE')
  }
  return payload.decision as unknown as DevControlDecision
}
