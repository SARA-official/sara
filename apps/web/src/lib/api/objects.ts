import { z } from 'zod'
import {
  BoardEntityFieldSchema,
  BoardEntitySchemaModeSchema,
  BoardEntitySchemaReadSchema,
  BoardEntityTypeDisclosureSchema,
  BoardEntityTypeSchema,
  BoardQueryResultReadSchema,
  BoardFieldValueInputSchema,
  type BoardEntitySchemaRead,
  type BoardFieldValueInput,
  type BoardQuery,
  type BoardQueryResultRead,
} from '@sara/contracts'
import { getApiBaseUrl } from '../api-config'
import { getAuthHeaders } from '../auth-utils'
import type {
  BoardFieldOptionInput,
  CreateBoardFieldInput,
  UpdateBoardFieldInput,
} from './board-fields'
import type { CreateBoardEntityTypeInput } from './board-entity-types'
import {
  boardRecordDetailSchema,
  boardRecordWriteResultSchema,
  boardRecordAssetsSchema,
  boardRecordCommentsSchema,
  boardRecordCommentCreateResultSchema,
  boardRecordAssetLinkResultSchema,
  boardRelationTargetSearchSchema,
} from './board-records'

const objectRecordDetailSchema = boardRecordDetailSchema.omit({
  board_id: true,
  board_membership_id: true,
})
export type ObjectRecordDetail = z.infer<typeof objectRecordDetailSchema>
export type ObjectRecordWriteResult = z.infer<typeof boardRecordWriteResultSchema>

const definitionResultSchema = z.object({
  entity_type: BoardEntityTypeSchema,
  fields: z.array(BoardEntityFieldSchema),
  disclosure: BoardEntityTypeDisclosureSchema,
  storage_present: z.boolean(),
  mode: BoardEntitySchemaModeSchema,
})

export type ObjectDefinitionWriteResult = z.infer<typeof definitionResultSchema>

const objectRecordCreatedSchema = z
  .object({
    record: z.object({ id: z.string().uuid(), title: z.string() }).passthrough(),
    object_ref_present: z.literal(true),
    object_ref_id: z.string().uuid(),
    storage_present: z.literal(true),
    mode: BoardEntitySchemaModeSchema,
  })
  .passthrough()

export interface ObjectRecordCreateInput {
  readonly title: string
  readonly expected_schema_version: number
  readonly initial_values?: readonly {
    readonly field: { readonly scope: 'object'; readonly field_id: string }
    readonly value: BoardFieldValueInput
  }[]
}

export class ObjectApiRequestError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string | null = null,
    readonly currentRecordVersion: string | null = null
  ) {
    super(message)
    this.name = 'ObjectApiRequestError'
  }
}

async function request(
  path: string,
  method: 'GET' | 'POST' | 'PATCH' | 'PUT',
  body?: Record<string, unknown>,
  signal?: AbortSignal,
  idempotencyKey?: string,
  confirmed = false
): Promise<unknown> {
  const response = await fetch(`${getApiBaseUrl()}/api/objects${path}`, {
    method,
    headers: {
      ...(await getAuthHeaders()),
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
    },
    ...(body
      ? { body: JSON.stringify({ ...body, ...(confirmed ? { confirmed: true } : {}) }) }
      : {}),
    cache: 'no-store',
    signal,
  })
  const payload: unknown = await response.json().catch(() => null)
  if (!response.ok) {
    const error =
      payload && typeof payload === 'object' && 'error' in payload
        ? (payload as { error?: { message?: unknown; code?: unknown } }).error
        : undefined
    throw new ObjectApiRequestError(
      typeof error?.message === 'string'
        ? error.message
        : `Object request failed (${response.status})`,
      response.status,
      typeof error?.code === 'string' ? error.code : null,
      payload &&
        typeof payload === 'object' &&
        'current_record_version' in payload &&
        typeof payload.current_record_version === 'string'
        ? payload.current_record_version
        : null
    )
  }
  return payload
}

function definitionResult(payload: unknown): ObjectDefinitionWriteResult {
  const parsed = definitionResultSchema.safeParse(payload)
  if (!parsed.success) throw new ObjectApiRequestError('Invalid object definition response', 200)
  return parsed.data
}

export async function readObjectTypes(signal?: AbortSignal): Promise<BoardEntitySchemaRead> {
  const parsed = BoardEntitySchemaReadSchema.safeParse(
    await request('/types', 'GET', undefined, signal)
  )
  if (!parsed.success) throw new ObjectApiRequestError('Invalid object type response', 200)
  return parsed.data
}

export async function queryObjectType(
  typeKey: string,
  input: { readonly query: BoardQuery; readonly limit?: number; readonly cursor?: string | null }
): Promise<BoardQueryResultRead> {
  const payload = await request(`/types/${encodeURIComponent(typeKey)}/query`, 'POST', { ...input })
  const parsed = BoardQueryResultReadSchema.safeParse(payload)
  if (!parsed.success) throw new ObjectApiRequestError('Invalid object query response', 200)
  return parsed.data
}

export async function createObjectRecord(
  typeKey: string,
  input: ObjectRecordCreateInput,
  idempotencyKey: string
): Promise<z.infer<typeof objectRecordCreatedSchema>> {
  const parsed = objectRecordCreatedSchema.safeParse(
    await request(
      `/types/${encodeURIComponent(typeKey)}/records`,
      'POST',
      { ...input },
      undefined,
      idempotencyKey
    )
  )
  if (!parsed.success) throw new ObjectApiRequestError('Invalid object record create response', 201)
  return parsed.data
}

export async function readObjectRecord(
  recordId: string,
  options: {
    readonly includeArchived?: boolean
    readonly includeHistory?: boolean
    readonly historyCursor?: string
    readonly signal?: AbortSignal
  } = {}
): Promise<ObjectRecordDetail> {
  const query = new URLSearchParams()
  if (options.includeArchived) query.set('include_archived', 'true')
  if (options.includeHistory) query.set('include_history', 'true')
  if (options.historyCursor) query.set('history_cursor', options.historyCursor)
  const parsed = objectRecordDetailSchema.safeParse(
    await request(
      `/records/${encodeURIComponent(recordId)}${query.size ? `?${query}` : ''}`,
      'GET',
      undefined,
      options.signal
    )
  )
  if (
    !parsed.success ||
    parsed.data.record.id !== recordId ||
    (!options.includeArchived && parsed.data.record.archived_at !== null) ||
    (options.includeHistory && parsed.data.history === undefined) ||
    parsed.data.editable_cells?.some((cell) => cell.scope !== 'object')
  )
    throw new ObjectApiRequestError('Invalid object record detail response', 200)
  return parsed.data
}

async function writeObjectRecord(
  recordId: string,
  method: 'PATCH' | 'POST',
  suffix: '' | '/archive' | '/restore',
  body: Record<string, unknown>
): Promise<ObjectRecordWriteResult> {
  const parsed = boardRecordWriteResultSchema.safeParse(
    await request(
      `/records/${encodeURIComponent(recordId)}${suffix}`,
      method,
      body,
      undefined,
      crypto.randomUUID()
    )
  )
  if (!parsed.success || parsed.data.record.id !== recordId)
    throw new ObjectApiRequestError('Invalid object record write response', 200)
  return parsed.data
}

export function updateObjectRecord(recordId: string, title: string, expectedRecordVersion: string) {
  return writeObjectRecord(recordId, 'PATCH', '', {
    title,
    expected_record_version: expectedRecordVersion,
  })
}

export function archiveObjectRecord(recordId: string, expectedRecordVersion: string) {
  return writeObjectRecord(recordId, 'POST', '/archive', {
    expected_record_version: expectedRecordVersion,
  })
}

export function restoreObjectRecord(recordId: string, expectedRecordVersion: string) {
  return writeObjectRecord(recordId, 'POST', '/restore', {
    expected_record_version: expectedRecordVersion,
  })
}

export async function writeObjectRecordValue(
  recordId: string,
  fieldId: string,
  input: {
    readonly expected_schema_version: number
    readonly expected: { readonly value_id: string; readonly value_revision: string } | null
    readonly value: BoardFieldValueInput | null
  }
): Promise<unknown> {
  return request(
    `/records/${encodeURIComponent(recordId)}/values/${encodeURIComponent(fieldId)}`,
    'PUT',
    { ...input }
  )
}

/** Existing-record inclusion uses the canonical explicit Board membership writer. */
export async function includeObjectRecordInBoard(recordId: string, boardId: string) {
  const parsed = z
    .object({
      membership: z
        .object({
          id: z.string().uuid(),
          board_id: z.string().uuid(),
          object_ref_id: z.string().uuid(),
          is_active: z.boolean(),
        })
        .nullable(),
      changed: z.boolean(),
    })
    .safeParse(
      await request(
        `/records/${encodeURIComponent(recordId)}/boards/${encodeURIComponent(boardId)}`,
        'POST'
      )
    )
  if (!parsed.success || !parsed.data.membership || parsed.data.membership.board_id !== boardId)
    throw new ObjectApiRequestError('Invalid Board inclusion response', 200)
  return parsed.data
}

export async function listObjectRecordComments(recordId: string) {
  const parsed = boardRecordCommentsSchema.safeParse(
    await request(`/records/${encodeURIComponent(recordId)}/comments`, 'GET')
  )
  if (!parsed.success || parsed.data.comments.some((comment) => comment.record_id !== recordId))
    throw new ObjectApiRequestError('Invalid object comments response', 200)
  return parsed.data.comments
}

export async function createObjectRecordComment(recordId: string, body: string) {
  const parsed = boardRecordCommentCreateResultSchema.safeParse(
    await request(
      `/records/${encodeURIComponent(recordId)}/comments`,
      'POST',
      { body },
      undefined,
      crypto.randomUUID()
    )
  )
  if (!parsed.success || parsed.data.comment.record_id !== recordId)
    throw new ObjectApiRequestError('Invalid object comment response', 201)
  return parsed.data.comment
}

export async function listObjectRecordAssets(recordId: string) {
  const parsed = boardRecordAssetsSchema.safeParse(
    await request(`/records/${encodeURIComponent(recordId)}/assets`, 'GET')
  )
  if (!parsed.success) throw new ObjectApiRequestError('Invalid object assets response', 200)
  return parsed.data
}

export async function setObjectRecordAssetLink(
  recordId: string,
  input: { asset_id: string; operation: 'link' | 'unlink' }
) {
  const parsed = boardRecordAssetLinkResultSchema.safeParse(
    await request(
      `/records/${encodeURIComponent(recordId)}/assets`,
      'POST',
      input,
      undefined,
      crypto.randomUUID()
    )
  )
  if (
    !parsed.success ||
    parsed.data.asset_id !== input.asset_id ||
    parsed.data.record_id !== recordId ||
    parsed.data.operation !== input.operation
  )
    throw new ObjectApiRequestError('Invalid object Asset link response', 200)
  return parsed.data
}

export async function searchObjectRelationTargets(
  recordId: string,
  fieldId: string,
  query: string
) {
  const search = new URLSearchParams({ q: query })
  const parsed = boardRelationTargetSearchSchema.safeParse(
    await request(
      `/records/${encodeURIComponent(recordId)}/relations/${encodeURIComponent(fieldId)}/targets?${search}`,
      'GET'
    )
  )
  if (!parsed.success)
    throw new ObjectApiRequestError('Invalid object relation target response', 200)
  return parsed.data.targets
}

export async function setObjectRelationTargets(
  recordId: string,
  fieldId: string,
  input: {
    readonly target_object_ref_ids: readonly string[]
    readonly expected_target_object_ref_ids: readonly string[]
  }
) {
  const parsed = z
    .object({
      field_id: z.string().uuid(),
      source_object_ref_id: z.string().uuid(),
      target_object_ref_ids: z.array(z.string().uuid()),
      storage_present: z.boolean(),
      mode: BoardEntitySchemaModeSchema,
    })
    .passthrough()
    .safeParse(
      await request(
        `/records/${encodeURIComponent(recordId)}/relations/${encodeURIComponent(fieldId)}`,
        'PUT',
        {
          target_object_ref_ids: [...input.target_object_ref_ids],
          expected_target_object_ref_ids: [...input.expected_target_object_ref_ids],
        },
        undefined,
        crypto.randomUUID()
      )
    )
  if (!parsed.success)
    throw new ObjectApiRequestError('Invalid object relation write response', 200)
  // The intent result carries no fresh detail snapshot; re-read the canonical record before
  // showing a linked target or offering the next expected-target CAS proposal.
  return readObjectRecord(recordId)
}

export async function createObjectType(
  input: CreateBoardEntityTypeInput & {
    readonly icon?: string | null
    readonly color?: string | null
  },
  idempotencyKey = crypto.randomUUID()
): Promise<ObjectDefinitionWriteResult> {
  return definitionResult(
    await request(
      '/types',
      'POST',
      { ...input, expected_schema_version: 0 },
      undefined,
      idempotencyKey,
      true
    )
  )
}

export async function updateObjectType(
  typeId: string,
  input: {
    readonly expected_schema_version: number
    readonly name_singular?: string
    readonly name_plural?: string
    readonly description?: string | null
    readonly icon?: string | null
    readonly color?: string | null
  },
  idempotencyKey = crypto.randomUUID()
): Promise<ObjectDefinitionWriteResult> {
  return definitionResult(
    await request(
      `/types/${encodeURIComponent(typeId)}`,
      'PATCH',
      { ...input },
      undefined,
      idempotencyKey,
      true
    )
  )
}

export async function archiveObjectType(
  typeId: string,
  expectedSchemaVersion: number,
  idempotencyKey = crypto.randomUUID()
): Promise<ObjectDefinitionWriteResult> {
  return definitionResult(
    await request(
      `/types/${encodeURIComponent(typeId)}/archive`,
      'POST',
      { expected_schema_version: expectedSchemaVersion },
      undefined,
      idempotencyKey,
      true
    )
  )
}

export async function createObjectField(
  typeId: string,
  input: CreateBoardFieldInput,
  expectedSchemaVersion: number,
  idempotencyKey = crypto.randomUUID()
): Promise<ObjectDefinitionWriteResult> {
  if (input.entity_type_id !== typeId)
    throw new ObjectApiRequestError('Object field type does not match URL', 400)
  // The URL selects the canonical type; Core derives the ID and rejects redundant body identity.
  const { entity_type_id: _typeFromUrl, ...definition } = input
  return definitionResult(
    await request(
      `/types/${encodeURIComponent(typeId)}/fields`,
      'POST',
      { ...definition, scope: 'object', expected_schema_version: expectedSchemaVersion },
      undefined,
      idempotencyKey,
      true
    )
  )
}

export async function updateObjectField(
  fieldId: string,
  input: UpdateBoardFieldInput,
  expectedSchemaVersion: number,
  idempotencyKey = crypto.randomUUID()
): Promise<ObjectDefinitionWriteResult> {
  return definitionResult(
    await request(
      `/fields/${encodeURIComponent(fieldId)}`,
      'PATCH',
      { ...input, expected_schema_version: expectedSchemaVersion },
      undefined,
      idempotencyKey,
      true
    )
  )
}

export async function archiveObjectField(
  fieldId: string,
  expectedSchemaVersion: number,
  idempotencyKey = crypto.randomUUID()
): Promise<ObjectDefinitionWriteResult> {
  return definitionResult(
    await request(
      `/fields/${encodeURIComponent(fieldId)}/archive`,
      'POST',
      { expected_schema_version: expectedSchemaVersion },
      undefined,
      idempotencyKey,
      true
    )
  )
}

export async function replaceObjectFieldOptions(
  fieldId: string,
  expectedSchemaVersion: number,
  options: readonly BoardFieldOptionInput[],
  idempotencyKey = crypto.randomUUID()
): Promise<ObjectDefinitionWriteResult> {
  return definitionResult(
    await request(
      `/fields/${encodeURIComponent(fieldId)}/options`,
      'PUT',
      { expected_schema_version: expectedSchemaVersion, options: [...options] },
      undefined,
      idempotencyKey,
      true
    )
  )
}
