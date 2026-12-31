/** Transport for a custom record included on one Board, including explicit recovery reads. */
import {
  BoardEntityValuesReadSchema,
  BoardEntityRelationTargetSchema,
  BoardEntityFieldTypeSchema,
  BoardEntitySchemaModeSchema,
  BoardFieldScopeSchema,
  BoardFieldValueInputSchema,
  BoardRecordCreatedByTypeSchema,
  type BoardFieldScope,
  type BoardFieldValueInput,
} from '@sara/contracts'
import { z } from 'zod'

import { getApiBaseUrl } from '../api-config'
import { getAuthHeaders } from '../auth-utils'

export const boardRecordDetailSchema = z.object({
  // Read-only mail intake provenance; never a record field or write input.
  mail_inquiry_sources: z.array(z.object({
    label: z.string().min(1),
    href: z.string().min(1),
    jev_confidence: z.number().min(0).max(1).nullable(),
  })).optional(),
  record: z.object({
    id: z.string().uuid(),
    entity_type_id: z.string().uuid(),
    title: z.string(),
    canonical_key: z.string().nullable(),
    created_by_type: BoardRecordCreatedByTypeSchema,
    created_by_id: z.string().nullable(),
    record_version: z.string().regex(/^[1-9][0-9]{0,17}$/),
    archived_at: z.string().datetime().nullable(),
  }),
  board_id: z.string().uuid(),
  board_membership_id: z.string().uuid(),
  object_ref_present: z.literal(true),
  object_ref_id: z.string().uuid(),
  storage_present: z.literal(true),
  mode: BoardEntitySchemaModeSchema,
  relation_targets: z
    .array(
      z.object({
        field_id: z.string().uuid(),
        unresolved_target_count: z.number().int().nonnegative().optional(),
        targets: z.array(
          BoardEntityRelationTargetSchema.and(z.object({ label: z.string().min(1) }))
        ),
      })
    )
    .optional(),
  editable_cells: z
    .array(
      z.object({
        field_id: z.string().uuid(),
        scope: BoardFieldScopeSchema,
        field_type: BoardEntityFieldTypeSchema,
        value: BoardFieldValueInputSchema.nullable(),
        token: z
          .object({
            value_id: z.string().uuid(),
            value_revision: z.string().regex(/^[1-9][0-9]{0,17}$/),
          })
          .nullable(),
      })
    )
    .optional(),
  history: z
    .object({
      entries: z
        .array(
          z.object({
            id: z.string().uuid(),
            kind: z.enum([
              'created',
              'record_updated',
              'archived',
              'restored',
              'field_set',
              'field_cleared',
              'relation_changed',
            ]),
            actor: z.enum(['user', 'agent', 'system', 'automation', 'import']),
            occurred_at: z.string().datetime(),
            field_label: z.string().nullable(),
          })
        )
        .max(25),
      next_cursor: z.string().max(80).nullable(),
    })
    .optional(),
})

const boardRecordAssetSchema = z
  .object({
    id: z.string().uuid(),
    title: z.string().nullable(),
    original_filename: z.string().min(1),
    mime: z.string().min(1),
    status: z.string().min(1),
  })
  .passthrough()
export const boardRecordAssetsSchema = z.object({
  assets: z.array(boardRecordAssetSchema),
  next_cursor: z.string().max(80).nullable(),
})
const boardRecordCommentMentionSchema = z.object({
  id: z.string().uuid(),
  type: z.enum(['user', 'agent']),
  user_profile_id: z.string().uuid().nullable(),
  agent_id: z.string().uuid().nullable(),
  label: z.string(),
  avatar_url: z.string().nullable(),
  subtitle: z.string().nullable(),
})
const boardRecordCommentSchema = z.object({
  id: z.string().uuid(),
  record_id: z.string().uuid(),
  tenant_id: z.string().uuid(),
  parent_comment_id: z.string().uuid().nullable(),
  body: z.string(),
  author_type: z.enum(['user', 'agent']),
  author_user_profile_id: z.string().uuid().nullable(),
  author_agent_id: z.string().uuid().nullable(),
  author_label: z.string(),
  author_avatar_url: z.string().nullable(),
  author_subtitle: z.string().nullable(),
  mentions: z.array(boardRecordCommentMentionSchema),
  created_at: z.string().datetime(),
  updated_at: z.string().datetime(),
})
export const boardRecordCommentsSchema = z.object({ comments: z.array(boardRecordCommentSchema) })
export const boardRecordCommentCreateResultSchema = z.object({ comment: boardRecordCommentSchema })
export const boardRecordAssetLinkResultSchema = z.object({
  asset_id: z.string().uuid(),
  record_id: z.string().uuid(),
  operation: z.enum(['link', 'unlink']),
  changed: z.boolean(),
})
const boardRelationTargetChoiceSchema = z.object({
  object_ref_id: z.string().uuid(),
  entity_type_key: z.string().min(1),
  object_type: z.string().min(1),
  object_id: z.string().uuid(),
  label: z.string().min(1),
})
export const boardRelationTargetSearchSchema = z.object({
  targets: z.array(boardRelationTargetChoiceSchema),
})
export const boardRelationWriteResponseSchema = z.object({
  relation: z
    .object({
      field_id: z.string().uuid(),
      source_object_ref_id: z.string().uuid(),
      target_object_ref_ids: z.array(z.string().uuid()),
    })
    .passthrough(),
  detail: z.unknown(),
})

export type BoardRecordDetail = z.infer<typeof boardRecordDetailSchema>
export type BoardRecordAsset = z.infer<typeof boardRecordAssetSchema>
export type BoardRecordComment = z.infer<typeof boardRecordCommentSchema>
export type BoardRecordCommentMention = z.infer<typeof boardRecordCommentMentionSchema>
export type BoardRelationTargetChoice = z.infer<typeof boardRelationTargetChoiceSchema>
export type BoardRecordReadFailureKind =
  | 'unauthorized'
  | 'forbidden'
  | 'not_found'
  | 'conflict'
  | 'invalid_request'
  | 'unavailable'
  | 'server'
  | 'network'
  | 'contract_invalid'

export class BoardRecordApiRequestError extends Error {
  constructor(
    message: string,
    readonly kind: BoardRecordReadFailureKind,
    readonly status: number,
    readonly code: string | null,
    readonly currentRecordVersion: string | null = null
  ) {
    super(message)
    this.name = 'BoardRecordApiRequestError'
  }
}

function failureKind(status: number): BoardRecordReadFailureKind {
  if (status === 401) return 'unauthorized'
  if (status === 403) return 'forbidden'
  if (status === 404) return 'not_found'
  if (status === 409) return 'conflict'
  if (status === 400 || status === 422) return 'invalid_request'
  if (status === 503) return 'unavailable'
  return 'server'
}

export const boardRecordWriteResultSchema = z.object({
  record: boardRecordDetailSchema.shape.record,
  object_ref_present: z.literal(true),
  object_ref_id: z.string().uuid(),
  storage_present: z.literal(true),
  mode: BoardEntitySchemaModeSchema,
})

export type BoardRecordWriteResult = z.infer<typeof boardRecordWriteResultSchema>
const boardRecordCreateResultSchema = z.object({
  record: z.object({ id: z.string().uuid(), title: z.string() }),
})
export type BoardRecordCreateResult = z.infer<typeof boardRecordCreateResultSchema>

export interface BoardRecordCreateInput {
  readonly title: string
  readonly expected_schema_version: number
  readonly initial_values?: readonly {
    readonly field: { readonly scope: BoardFieldScope; readonly field_id: string }
    readonly value: BoardFieldValueInput
  }[]
  readonly initial_relations?: readonly {
    readonly field: { readonly scope: 'object'; readonly field_id: string }
    readonly target_object_ref_ids: readonly string[]
  }[]
}

export interface BoardRecordWriteOptions {
  readonly idempotencyKey?: string
  readonly signal?: AbortSignal
}

export interface BoardRelationSourceOptions {
  /** Routes an existing relation endpoint through the canonical Task object authority. */
  readonly sourceKind?: 'task'
}

async function requestBoardRecordPath(
  boardId: string,
  recordId: string,
  suffix: string,
  input: {
    method: 'GET' | 'POST'
    body?: Record<string, unknown>
    options?: BoardRecordWriteOptions
  }
): Promise<unknown> {
  let response: Response
  try {
    response = await fetch(
      `${getApiBaseUrl()}/api/boards/${encodeURIComponent(boardId)}/records/${encodeURIComponent(recordId)}${suffix}`,
      {
        method: input.method,
        headers: {
          ...(await getAuthHeaders()),
          ...(input.body ? { 'Content-Type': 'application/json' } : {}),
          ...(input.options?.idempotencyKey
            ? { 'Idempotency-Key': input.options.idempotencyKey }
            : {}),
        },
        ...(input.body ? { body: JSON.stringify(input.body) } : {}),
        cache: 'no-store',
        signal: input.options?.signal,
      }
    )
  } catch (error) {
    if (input.options?.signal?.aborted) throw error
    throw new BoardRecordApiRequestError(
      'The Board record could not be reached.',
      'network',
      0,
      'NETWORK_ERROR'
    )
  }

  let payload: unknown
  try {
    payload = await response.json()
  } catch {
    payload = null
  }
  if (!response.ok) {
    const envelope =
      payload !== null && typeof payload === 'object' ? (payload as Record<string, unknown>) : {}
    const error =
      envelope.error !== null && typeof envelope.error === 'object'
        ? (envelope.error as Record<string, unknown>)
        : {}
    throw new BoardRecordApiRequestError(
      typeof error.message === 'string'
        ? error.message
        : `Board record request failed with status ${response.status}`,
      failureKind(response.status),
      response.status,
      typeof error.code === 'string' ? error.code : null
    )
  }
  return payload
}

export async function searchBoardRelationTargets(
  boardId: string,
  recordId: string,
  fieldId: string,
  query: string,
  options: Pick<BoardRecordWriteOptions, 'signal'> & BoardRelationSourceOptions = {}
): Promise<BoardRelationTargetChoice[]> {
  const source = options.sourceKind === 'task' ? '&source_kind=task' : ''
  const suffix = `/relations/${encodeURIComponent(fieldId)}/targets?q=${encodeURIComponent(query)}${source}`
  const payload = await requestBoardRecordPath(boardId, recordId, suffix, {
    method: 'GET',
    options,
  })
  const parsed = boardRelationTargetSearchSchema.safeParse(payload)
  if (!parsed.success) {
    throw new BoardRecordApiRequestError(
      'The relation target response did not match the contract.',
      'contract_invalid',
      200,
      'CONTRACT_INVALID'
    )
  }
  return parsed.data.targets
}

export function setBoardRelationTargets(
  boardId: string,
  recordId: string,
  fieldId: string,
  input: {
    readonly target_object_ref_ids: readonly string[]
    readonly expected_target_object_ref_ids: readonly string[]
  },
  options: BoardRecordWriteOptions & { readonly sourceKind: 'task' }
): Promise<import('@sara/contracts').BoardEntityValuesRead>
export function setBoardRelationTargets(
  boardId: string,
  recordId: string,
  fieldId: string,
  input: {
    readonly target_object_ref_ids: readonly string[]
    readonly expected_target_object_ref_ids: readonly string[]
  },
  options?: BoardRecordWriteOptions & { readonly sourceKind?: undefined }
): Promise<BoardRecordDetail>
export async function setBoardRelationTargets(
  boardId: string,
  recordId: string,
  fieldId: string,
  input: {
    readonly target_object_ref_ids: readonly string[]
    readonly expected_target_object_ref_ids: readonly string[]
  },
  options: BoardRecordWriteOptions & BoardRelationSourceOptions = {}
): Promise<BoardRecordDetail | import('@sara/contracts').BoardEntityValuesRead> {
  const source = options.sourceKind === 'task' ? '?source_kind=task' : ''
  const payload = await requestBoardRecordPath(
    boardId,
    recordId,
    `/relations/${encodeURIComponent(fieldId)}${source}`,
    {
      method: 'POST',
      body: {
        target_object_ref_ids: [...input.target_object_ref_ids],
        expected_target_object_ref_ids: [...input.expected_target_object_ref_ids],
      },
      options,
    }
  )
  const parsed = boardRelationWriteResponseSchema.safeParse(payload)
  if (!parsed.success || parsed.data.relation.field_id !== fieldId) {
    throw new BoardRecordApiRequestError(
      'The relation write response did not match the contract.',
      'contract_invalid',
      200,
      'CONTRACT_INVALID'
    )
  }
  if (options.sourceKind === 'task') {
    const detail = BoardEntityValuesReadSchema.safeParse(parsed.data.detail)
    if (!detail.success) {
      throw new BoardRecordApiRequestError(
        'The Task relation write response did not match the canonical value-read contract.',
        'contract_invalid',
        200,
        'CONTRACT_INVALID'
      )
    }
    return detail.data
  }
  const detail = boardRecordDetailSchema.safeParse(parsed.data.detail)
  if (!detail.success) {
    throw new BoardRecordApiRequestError(
      'The record relation write response did not match the canonical detail contract.',
      'contract_invalid',
      200,
      'CONTRACT_INVALID'
    )
  }
  return detail.data
}

export async function listBoardRecordAssets(
  boardId: string,
  recordId: string,
  options: Pick<BoardRecordWriteOptions, 'signal'> = {}
): Promise<{ assets: BoardRecordAsset[]; next_cursor: string | null }> {
  const payload = await requestBoardRecordPath(boardId, recordId, '/assets', {
    method: 'GET',
    options,
  })
  const parsed = boardRecordAssetsSchema.safeParse(payload)
  if (!parsed.success) {
    throw new BoardRecordApiRequestError(
      'The linked Asset response did not match the contract.',
      'contract_invalid',
      200,
      'CONTRACT_INVALID'
    )
  }
  return parsed.data
}

export async function setBoardRecordAssetLink(
  boardId: string,
  recordId: string,
  input: { asset_id: string; operation: 'link' | 'unlink' },
  options: BoardRecordWriteOptions = {}
): Promise<z.infer<typeof boardRecordAssetLinkResultSchema>> {
  const payload = await requestBoardRecordPath(boardId, recordId, '/assets', {
    method: 'POST',
    body: input,
    options,
  })
  const parsed = boardRecordAssetLinkResultSchema.safeParse(payload)
  if (
    !parsed.success ||
    parsed.data.asset_id !== input.asset_id ||
    parsed.data.record_id !== recordId ||
    parsed.data.operation !== input.operation
  ) {
    throw new BoardRecordApiRequestError(
      'The Asset link response did not match the contract.',
      'contract_invalid',
      200,
      'CONTRACT_INVALID'
    )
  }
  return parsed.data
}

export async function listBoardRecordComments(
  boardId: string,
  recordId: string,
  options: Pick<BoardRecordWriteOptions, 'signal'> = {}
): Promise<BoardRecordComment[]> {
  const payload = await requestBoardRecordPath(boardId, recordId, '/comments', {
    method: 'GET',
    options,
  })
  const parsed = boardRecordCommentsSchema.safeParse(payload)
  if (!parsed.success || parsed.data.comments.some((comment) => comment.record_id !== recordId)) {
    throw new BoardRecordApiRequestError(
      'The Board record comments response did not match the contract.',
      'contract_invalid',
      200,
      'CONTRACT_INVALID'
    )
  }
  return parsed.data.comments
}

export async function createBoardRecordComment(
  boardId: string,
  recordId: string,
  input: { body: string; parent_comment_id?: string | null },
  options: BoardRecordWriteOptions = {}
): Promise<BoardRecordComment> {
  const payload = await requestBoardRecordPath(boardId, recordId, '/comments', {
    method: 'POST',
    body: input,
    options,
  })
  const parsed = boardRecordCommentCreateResultSchema.safeParse(payload)
  if (!parsed.success || parsed.data.comment.record_id !== recordId) {
    throw new BoardRecordApiRequestError(
      'The Board record comment response did not match the contract.',
      'contract_invalid',
      201,
      'CONTRACT_INVALID'
    )
  }
  return parsed.data.comment
}

/** Create through the Board's existing authenticated route, including initial relation/value writes. */
export async function createBoardRecord(
  boardId: string,
  input: BoardRecordCreateInput,
  options: BoardRecordWriteOptions = {}
): Promise<BoardRecordCreateResult> {
  let response: Response
  try {
    response = await fetch(`${getApiBaseUrl()}/api/boards/${encodeURIComponent(boardId)}/records`, {
      method: 'POST',
      headers: {
        ...(await getAuthHeaders()),
        'Content-Type': 'application/json',
        ...(options.idempotencyKey ? { 'Idempotency-Key': options.idempotencyKey } : {}),
      },
      body: JSON.stringify(input),
      cache: 'no-store',
      signal: options.signal,
    })
  } catch (error) {
    if (options.signal?.aborted) throw error
    throw new BoardRecordApiRequestError(
      'The Board record could not be reached.',
      'network',
      0,
      'NETWORK_ERROR'
    )
  }
  let payload: unknown
  try {
    payload = await response.json()
  } catch {
    payload = null
  }
  if (!response.ok) {
    const envelope =
      payload !== null && typeof payload === 'object' ? (payload as Record<string, unknown>) : {}
    const error =
      envelope.error !== null && typeof envelope.error === 'object'
        ? (envelope.error as Record<string, unknown>)
        : {}
    throw new BoardRecordApiRequestError(
      typeof error.message === 'string'
        ? error.message
        : `Board record request failed with status ${response.status}`,
      failureKind(response.status),
      response.status,
      typeof error.code === 'string' ? error.code : null
    )
  }
  const parsed = boardRecordCreateResultSchema.safeParse(payload)
  if (!parsed.success) {
    throw new BoardRecordApiRequestError(
      'The Board record response did not match the contract.',
      'contract_invalid',
      response.status,
      'CONTRACT_INVALID'
    )
  }
  return parsed.data
}

async function writeBoardRecord(
  boardId: string,
  recordId: string,
  method: 'PATCH' | 'POST',
  suffix: '' | '/archive' | '/restore',
  body: Record<string, unknown>,
  options: BoardRecordWriteOptions
): Promise<BoardRecordWriteResult> {
  let response: Response
  try {
    response = await fetch(
      `${getApiBaseUrl()}/api/boards/${encodeURIComponent(boardId)}/records/${encodeURIComponent(recordId)}${suffix}`,
      {
        method,
        headers: {
          ...(await getAuthHeaders()),
          'Content-Type': 'application/json',
          ...(options.idempotencyKey ? { 'Idempotency-Key': options.idempotencyKey } : {}),
        },
        body: JSON.stringify(body),
        cache: 'no-store',
        signal: options.signal,
      }
    )
  } catch (error) {
    if (options.signal?.aborted) throw error
    throw new BoardRecordApiRequestError(
      'The Board record could not be reached.',
      'network',
      0,
      'NETWORK_ERROR'
    )
  }
  let payload: unknown
  try {
    payload = await response.json()
  } catch {
    payload = null
  }
  if (!response.ok) {
    const envelope =
      payload !== null && typeof payload === 'object' ? (payload as Record<string, unknown>) : {}
    const error =
      envelope.error !== null && typeof envelope.error === 'object'
        ? (envelope.error as Record<string, unknown>)
        : {}
    const current = envelope.current_record_version
    throw new BoardRecordApiRequestError(
      typeof error.message === 'string'
        ? error.message
        : `Board record request failed with status ${response.status}`,
      failureKind(response.status),
      response.status,
      typeof error.code === 'string' ? error.code : null,
      typeof current === 'string' && /^[1-9][0-9]{0,17}$/u.test(current) ? current : null
    )
  }
  const parsed = boardRecordWriteResultSchema.safeParse(payload)
  if (!parsed.success || parsed.data.record.id !== recordId) {
    throw new BoardRecordApiRequestError(
      'The Board record response did not match the contract.',
      'contract_invalid',
      response.status,
      'CONTRACT_INVALID'
    )
  }
  return parsed.data
}

export function updateBoardRecord(
  boardId: string,
  recordId: string,
  input: { expected_record_version: string; title?: string; canonical_key?: string | null },
  options: BoardRecordWriteOptions = {}
): Promise<BoardRecordWriteResult> {
  return writeBoardRecord(boardId, recordId, 'PATCH', '', input, options)
}

export function archiveBoardRecord(
  boardId: string,
  recordId: string,
  expectedRecordVersion: string,
  options: BoardRecordWriteOptions = {}
): Promise<BoardRecordWriteResult> {
  return writeBoardRecord(
    boardId,
    recordId,
    'POST',
    '/archive',
    { expected_record_version: expectedRecordVersion },
    options
  )
}

export function restoreBoardRecord(
  boardId: string,
  recordId: string,
  expectedRecordVersion: string,
  options: BoardRecordWriteOptions = {}
): Promise<BoardRecordWriteResult> {
  return writeBoardRecord(
    boardId,
    recordId,
    'POST',
    '/restore',
    { expected_record_version: expectedRecordVersion },
    options
  )
}

export async function readBoardRecord(
  boardId: string,
  recordId: string,
  options: {
    includeArchived?: boolean
    includeHistory?: boolean
    historyCursor?: string
    signal?: AbortSignal
  } = {}
): Promise<BoardRecordDetail> {
  let response: Response
  try {
    const query = new URLSearchParams()
    if (options.includeArchived) query.set('include_archived', 'true')
    if (options.includeHistory) query.set('include_history', 'true')
    if (options.historyCursor) query.set('history_cursor', options.historyCursor)
    response = await fetch(
      `${getApiBaseUrl()}/api/boards/${encodeURIComponent(boardId)}/records/${encodeURIComponent(recordId)}${query.size ? `?${query.toString()}` : ''}`,
      {
        method: 'GET',
        headers: await getAuthHeaders(),
        cache: 'no-store',
        signal: options.signal,
      }
    )
  } catch (error) {
    if (options.signal?.aborted) throw error
    throw new BoardRecordApiRequestError(
      'The Board record could not be reached.',
      'network',
      0,
      'NETWORK_ERROR'
    )
  }

  let payload: unknown
  try {
    payload = await response.json()
  } catch {
    payload = null
  }
  if (!response.ok) {
    const error =
      payload !== null && typeof payload === 'object' && 'error' in payload
        ? (payload as { error?: { message?: unknown; code?: unknown } }).error
        : undefined
    throw new BoardRecordApiRequestError(
      typeof error?.message === 'string'
        ? error.message
        : `Board record request failed with status ${response.status}`,
      failureKind(response.status),
      response.status,
      typeof error?.code === 'string' ? error.code : null
    )
  }

  const parsed = boardRecordDetailSchema.safeParse(payload)
  if (
    !parsed.success ||
    parsed.data.board_id !== boardId ||
    parsed.data.record.id !== recordId ||
    (!options.includeArchived && parsed.data.record.archived_at !== null) ||
    (options.includeHistory && parsed.data.history === undefined) ||
    (parsed.data.editable_cells !== undefined &&
      (parsed.data.mode !== 'schema' || parsed.data.record.archived_at !== null))
  ) {
    throw new BoardRecordApiRequestError(
      'The Board record response did not match the contract.',
      'contract_invalid',
      response.status,
      'CONTRACT_INVALID'
    )
  }
  return parsed.data
}
