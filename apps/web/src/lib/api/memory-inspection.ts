/**
 * Client for the Settings "Memory" inspection routes (`/api/knowledge/memory/...`).
 *
 * Read-only: per-type overview, objects-with-units listing, and one object's unit list through
 * the AU4 read path. Failures carry the server's machine code out loud, following the object-wiki
 * client: an unreachable or denied read renders as an error or a rollout notice, never as an
 * empty page.
 */

import { getApiBaseUrl } from '../api-config'
import { getAuthHeaders } from '../auth-utils'

export const MEMORY_OBJECT_TYPES = [
  'user',
  'tenant',
  'contact',
  'company',
  'initiative',
  'chat_thread',
  'email_thread',
] as const

export type MemoryObjectType = (typeof MEMORY_OBJECT_TYPES)[number]

export function isMemoryObjectType(value: string): value is MemoryObjectType {
  return (MEMORY_OBJECT_TYPES as readonly string[]).includes(value)
}

export interface MemoryOverviewRow {
  object_type: MemoryObjectType
  object_count: number
  unit_count: number
  latest_observed_at: string | null
  wiki_available: boolean
}

export interface MemoryObjectRow {
  object_type: MemoryObjectType
  object_id: string
  object_ref_id: string
  display_name: string
  unit_count: number
  latest_observed_at: string
  label_keys: string[]
}

export interface MemoryObjectPage {
  total: number
  limit: number
  offset: number
  objects: MemoryObjectRow[]
  stale: boolean
  computed_at: string | null
}

export interface MemoryUnit {
  kind?: string
  provenance?: MemoryProvenance
  unit_id: string
  unit_type: string
  label_key: string
  value_type: string
  value: unknown
  qualifiers: unknown
  subject_assignment?: { at: string; origin: 'chat' | 'relink' | 'merge' }
  observed_at: string
  valid_from: string | null
  valid_until: string | null
  head_version: number
  head_updated_at: string
  exposure_state: 'active' | 'contested'
  contested: boolean
  contradiction_group_id: string | null
  support_state: string
  confirmation_state: string
  origin_kind: string
  origin_ref: string
  sources: Array<{ object_type: string; object_id: string; role: string; observed_at: string }>
  evidence: Array<{
    provenance?: MemoryProvenance
    object_type: string
    object_id: string
    locator_type: string
    trust_tier: string
    observed_at: string
  }>
  excluded_from_wiki: boolean
}

export interface MemoryProvenance {
  source: 'owner' | 'mail' | 'document' | 'web' | 'record' | 'tool' | 'sara' | null
  object_type?: string
  form: 'literal' | 'summarized' | 'inferred' | null
  origin: 'chat' | 'background_run' | 'proactive_wake' | 'mail_pipeline' | 'document_pipeline' | null
}

export interface MemoryUnitsResult {
  subject: {
    object_type: MemoryObjectType
    object_id: string
    object_ref_id: string
    display_name: string
    wiki_available: boolean
  }
  context_status: 'success' | 'partial' | 'unknown'
  freshness_state: 'current' | 'stale' | 'mixed' | 'unknown'
  units: MemoryUnit[]
  excluded_count: number
  omitted_count: number
  limitations: string[]
  continuation_ref: string | null
}

export type MemoryApiFailureKind = 'disabled' | 'forbidden' | 'not_found' | 'error'

export class MemoryInspectionApiError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly status: number,
    readonly kind: MemoryApiFailureKind
  ) {
    super(message)
    this.name = 'MemoryInspectionApiError'
  }
}

function failureKind(code: string, status: number): MemoryApiFailureKind {
  if (code === 'ATOMIC_CONTEXT_DISABLED') return 'disabled'
  if (code === 'AUTH_REQUIRED' || status === 401 || status === 403) return 'forbidden'
  if (code === 'MEMORY_SUBJECT_NOT_FOUND' || status === 404) return 'not_found'
  return 'error'
}

async function readMemoryRoute<T>(path: string, fallbackMessage: string): Promise<T> {
  const response = await fetch(`${getApiBaseUrl()}${path}`, {
    headers: await getAuthHeaders(),
    cache: 'no-store',
  })
  const body = (await response.json().catch(() => null)) as
    | ({ status?: unknown; error?: { code?: unknown; message?: unknown } } & Record<
        string,
        unknown
      >)
    | null

  if (!response.ok || body?.status !== 'ok') {
    const code = typeof body?.error?.code === 'string' ? body.error.code : 'MEMORY_READ_FAILED'
    const message = typeof body?.error?.message === 'string' ? body.error.message : fallbackMessage
    throw new MemoryInspectionApiError(
      message,
      code,
      response.status,
      failureKind(code, response.status)
    )
  }
  return body as T
}

export interface MemoryOverviewSnapshot {
  object_types: MemoryOverviewRow[]
  stale: boolean
  computed_at: string | null
}

export async function getMemoryOverviewSnapshot(): Promise<MemoryOverviewSnapshot> {
  return readMemoryRoute<MemoryOverviewSnapshot>(
    '/api/knowledge/memory/overview',
    'The memory overview could not be loaded.'
  )
}

/** Other inspection entry points retain their row-only contract. */
export async function getMemoryOverview(): Promise<MemoryOverviewRow[]> {
  return (await getMemoryOverviewSnapshot()).object_types
}

export async function listMemoryObjects(input: {
  objectType: MemoryObjectType
  limit?: number
  offset?: number
}): Promise<MemoryObjectPage> {
  const params = new URLSearchParams()
  if (input.limit !== undefined) params.set('limit', String(input.limit))
  if (input.offset !== undefined) params.set('offset', String(input.offset))
  const query = params.size > 0 ? `?${params.toString()}` : ''
  return readMemoryRoute<MemoryObjectPage>(
    `/api/knowledge/memory/objects/${encodeURIComponent(input.objectType)}${query}`,
    'The object list could not be loaded.'
  )
}

export async function getMemoryUnits(input: {
  objectType: MemoryObjectType
  objectId: string
  limit?: number
  after?: string
}): Promise<MemoryUnitsResult> {
  const params = new URLSearchParams()
  if (input.limit !== undefined) params.set('limit', String(input.limit))
  if (input.after !== undefined) params.set('after', input.after)
  const query = params.size > 0 ? `?${params.toString()}` : ''
  return readMemoryRoute<MemoryUnitsResult>(
    `/api/knowledge/memory/units/${encodeURIComponent(input.objectType)}/${encodeURIComponent(
      input.objectId
    )}${query}`,
    'The unit list could not be loaded.'
  )
}

type MemoryUnitActionKind = 'correct' | 'retract' | 'restore'
export type MemoryActionSubjectType = MemoryObjectType

interface PreparedMemoryUnitAction {
  unit_id: string
  expected_head_versions: Record<string, number>
  expected_revision?: number | null
  actions_url: string
  history_preserved: true
}

async function postMemoryUnitAction<T>(
  subjectType: MemoryActionSubjectType,
  subjectId: string,
  unitId: string,
  body: Record<string, unknown>
): Promise<T> {
  const itemKey = `atomic_unit:${unitId}`
  const response = await fetch(
    `${getApiBaseUrl()}/api/knowledge/wiki/${subjectType}/${encodeURIComponent(subjectId)}/items/${encodeURIComponent(itemKey)}/actions`,
    {
      method: 'POST',
      headers: { ...(await getAuthHeaders()), 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }
  )
  const payload = (await response.json().catch(() => null)) as
    | ({ status?: unknown; error?: { code?: unknown; message?: unknown } } & Record<
        string,
        unknown
      >)
    | null
  if (!response.ok || payload?.status !== 'ok') {
    const code =
      typeof payload?.error?.code === 'string' ? payload.error.code : 'MEMORY_ACTION_FAILED'
    const message =
      typeof payload?.error?.message === 'string'
        ? payload.error.message
        : 'The memory change could not be applied.'
    throw new MemoryInspectionApiError(
      message,
      code,
      response.status,
      failureKind(code, response.status)
    )
  }
  return payload as T
}

/** Two-phase governed change through the canonical wiki action endpoint. */
async function applyMemoryUnitAction(input: {
  subjectType: MemoryActionSubjectType
  subjectId: string
  unitId: string
  kind: MemoryUnitActionKind
  correctionText?: string
}): Promise<void> {
  const prepareAction = input.kind === 'correct' ? 'prepare_correct' : input.kind === 'restore' ? 'prepare_restore' : 'prepare_retract'
  const preparedKey = input.kind === 'correct' ? 'correction' : input.kind === 'restore' ? 'restoration' : 'retraction'
  const preparedPayload = await postMemoryUnitAction<Record<string, unknown>>(
    input.subjectType,
    input.subjectId,
    input.unitId,
    { action: prepareAction, unit_id: input.unitId }
  )
  const prepared = preparedPayload[preparedKey] as PreparedMemoryUnitAction | undefined
  if (
    !prepared ||
    prepared.unit_id !== input.unitId ||
    !prepared.expected_head_versions ||
    (Object.keys(prepared.expected_head_versions).length === 0 &&
      !(typeof prepared.expected_revision === 'number' && prepared.expected_revision > 0)) ||
    prepared.history_preserved !== true ||
    typeof prepared.actions_url !== 'string'
  ) {
    throw new MemoryInspectionApiError(
      'The server did not return a usable current-version fence.',
      'MEMORY_ACTION_PREPARE_FAILED',
      500,
      'error'
    )
  }

  const applied = await postMemoryUnitAction<{
    governed_action?: { action?: unknown; state?: unknown }
  }>(
    input.subjectType,
    input.subjectId,
    input.unitId,
    input.kind === 'correct'
      ? {
          action: 'correct_unit',
          unit_id: input.unitId,
          request_id: crypto.randomUUID(),
          expected_head_versions: prepared.expected_head_versions,
          ...(prepared.expected_revision ? { expected_revision: prepared.expected_revision } : {}),
          correction_text: input.correctionText,
        }
      : {
          action: input.kind === 'restore' ? 'restore' : 'retract',
          unit_id: input.unitId,
          request_id: crypto.randomUUID(),
          expected_head_versions: prepared.expected_head_versions,
          ...(prepared.expected_revision ? { expected_revision: prepared.expected_revision } : {}),
        }
  )
  const expectedAppliedAction = input.kind === 'restore' ? 'reinstate' : input.kind
  if (
    applied.governed_action?.action !== expectedAppliedAction ||
    applied.governed_action.state !== 'completed'
  ) {
    throw new MemoryInspectionApiError(
      'The server did not confirm the governed change.',
      'MEMORY_ACTION_APPLY_FAILED',
      500,
      'error'
    )
  }
}

export async function correctMemorySubjectUnit(input: {
  subjectType: MemoryActionSubjectType
  subjectId: string
  unitId: string
  correctionText: string
}): Promise<void> {
  return applyMemoryUnitAction({ ...input, kind: 'correct' })
}

export async function retractMemorySubjectUnit(input: {
  subjectType: MemoryActionSubjectType
  subjectId: string
  unitId: string
}): Promise<void> {
  return applyMemoryUnitAction({ ...input, kind: 'retract' })
}

/** Restores through the same fenced governed action as the deletion toast and shortcut. */
export async function restoreMemorySubjectUnit(input: {
  subjectType: MemoryActionSubjectType
  subjectId: string
  unitId: string
}): Promise<void> {
  return applyMemoryUnitAction({ ...input, kind: 'restore' })
}
