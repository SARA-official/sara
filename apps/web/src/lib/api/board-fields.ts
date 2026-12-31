/** Confirmed human Web transport for Board field definitions. */
import { z } from 'zod'
import {
  BoardEntityFieldSchema,
  BoardEntityTypeDisclosureSchema,
  BoardEntityTypeSchema,
  BoardEntitySchemaModeSchema,
  type BoardEntityFieldType,
  type BoardFieldScope,
} from '@sara/contracts'
import { getApiBaseUrl } from '../api-config'
import { getAuthHeaders } from '../auth-utils'

const resultSchema = z.object({
  entity_type: BoardEntityTypeSchema,
  fields: z.array(BoardEntityFieldSchema),
  disclosure: BoardEntityTypeDisclosureSchema,
  storage_present: z.boolean(),
  mode: BoardEntitySchemaModeSchema,
})
export type BoardFieldWriteResult = z.infer<typeof resultSchema>

export interface BoardFieldOptionInput {
  readonly key: string
  readonly label: string
  readonly color?: string | null
  readonly sort_order?: number
  readonly is_default?: boolean
}

export interface CreateBoardFieldInput {
  /** Copy native Task statuses and current Board cells atomically through Core. */
  readonly seed_from_task_status?: true
  readonly entity_type_id: string
  readonly key: string
  readonly name: string
  readonly field_type: BoardEntityFieldType
  readonly scope: BoardFieldScope
  readonly description?: string | null
  readonly is_required?: boolean
  readonly is_unique?: boolean
  readonly default_value?: unknown
  readonly validation_json?: Record<string, unknown>
  readonly config_json?: Record<string, unknown>
  readonly sort_order?: number
  readonly options?: readonly BoardFieldOptionInput[]
}

export type UpdateBoardFieldInput = Partial<
  Pick<
    CreateBoardFieldInput,
    | 'name'
    | 'description'
    | 'is_required'
    | 'is_unique'
    | 'default_value'
    | 'validation_json'
    | 'config_json'
    | 'sort_order'
  >
>

export type BoardFieldFailureKind =
  | 'unauthenticated'
  | 'forbidden'
  | 'not_found'
  | 'conflict'
  | 'invalid'
  | 'unavailable'
  | 'server'
  | 'network'
  | 'contract_invalid'

export class BoardFieldApiRequestError extends Error {
  constructor(
    message: string,
    readonly kind: BoardFieldFailureKind,
    readonly status: number,
    readonly code: string | null
  ) {
    super(message)
    this.name = 'BoardFieldApiRequestError'
  }
}

export function classifyBoardFieldFailure(status: number): BoardFieldFailureKind {
  if (status === 401) return 'unauthenticated'
  if (status === 403) return 'forbidden'
  if (status === 404) return 'not_found'
  if (status === 409) return 'conflict'
  if (status === 400 || status === 422) return 'invalid'
  if (status === 503) return 'unavailable'
  return 'server'
}

async function write(
  boardId: string,
  path: string,
  method: 'POST' | 'PATCH' | 'PUT',
  body: Record<string, unknown>,
  idempotencyKey: string
): Promise<BoardFieldWriteResult> {
  let response: Response
  try {
    response = await fetch(
      `${getApiBaseUrl()}/api/boards/${encodeURIComponent(boardId)}/fields${path}`,
      {
        method,
        headers: {
          ...(await getAuthHeaders()),
          'Content-Type': 'application/json',
          'Idempotency-Key': idempotencyKey,
        },
        body: JSON.stringify({ ...body, confirmed: true }),
        cache: 'no-store',
      }
    )
  } catch {
    throw new BoardFieldApiRequestError(
      'The Board field request could not be sent.',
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
    throw new BoardFieldApiRequestError(
      typeof error?.message === 'string'
        ? error.message
        : `Board field request failed with status ${response.status}`,
      classifyBoardFieldFailure(response.status),
      response.status,
      typeof error?.code === 'string' ? error.code : null
    )
  }
  const parsed = resultSchema.safeParse(payload)
  if (!parsed.success) {
    throw new BoardFieldApiRequestError(
      'The Board field response did not match the schema contract.',
      'contract_invalid',
      response.status,
      'CONTRACT_INVALID'
    )
  }
  return parsed.data
}

export function createBoardField(
  boardId: string,
  input: CreateBoardFieldInput,
  idempotencyKey = crypto.randomUUID()
) {
  return write(boardId, '', 'POST', { ...input }, idempotencyKey)
}

export function updateBoardField(
  boardId: string,
  fieldId: string,
  input: UpdateBoardFieldInput,
  idempotencyKey = crypto.randomUUID()
) {
  return write(boardId, `/${encodeURIComponent(fieldId)}`, 'PATCH', { ...input }, idempotencyKey)
}

export function archiveBoardField(
  boardId: string,
  fieldId: string,
  idempotencyKey = crypto.randomUUID()
) {
  return write(boardId, `/${encodeURIComponent(fieldId)}/archive`, 'POST', {}, idempotencyKey)
}

export function replaceBoardFieldOptions(
  boardId: string,
  fieldId: string,
  expectedSchemaVersion: number,
  options: readonly BoardFieldOptionInput[],
  idempotencyKey = crypto.randomUUID()
) {
  return write(
    boardId,
    `/${encodeURIComponent(fieldId)}/options`,
    'PUT',
    { expected_schema_version: expectedSchemaVersion, options: [...options] },
    idempotencyKey
  )
}
