/** Confirmed human Web transport for tenant-owned custom Board entity types. */
import { z } from 'zod'
import {
  BoardEntityFieldSchema,
  BoardEntityTypeDisclosureSchema,
  BoardEntityTypeSchema,
  BoardEntitySchemaModeSchema,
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

export type BoardEntityTypeCreateResult = z.infer<typeof resultSchema>

export interface CreateBoardEntityTypeInput {
  readonly key: string
  readonly name_singular: string
  readonly name_plural: string
  readonly description?: string | null
  readonly title_field?: { readonly key?: string; readonly name?: string }
}

export type BoardEntityTypeFailureKind =
  | 'unauthenticated'
  | 'forbidden'
  | 'conflict'
  | 'invalid'
  | 'unavailable'
  | 'server'
  | 'network'
  | 'contract_invalid'

export class BoardEntityTypeApiRequestError extends Error {
  constructor(
    message: string,
    readonly kind: BoardEntityTypeFailureKind,
    readonly status: number,
    readonly code: string | null
  ) {
    super(message)
    this.name = 'BoardEntityTypeApiRequestError'
  }
}

function classify(status: number): BoardEntityTypeFailureKind {
  if (status === 401) return 'unauthenticated'
  if (status === 403) return 'forbidden'
  if (status === 409) return 'conflict'
  if (status === 400 || status === 422) return 'invalid'
  if (status === 503) return 'unavailable'
  return 'server'
}

export async function createBoardEntityType(
  input: CreateBoardEntityTypeInput,
  idempotencyKey: string = crypto.randomUUID()
): Promise<BoardEntityTypeCreateResult> {
  let response: Response
  try {
    response = await fetch(`${getApiBaseUrl()}/api/boards/entity-types`, {
      method: 'POST',
      headers: {
        ...(await getAuthHeaders()),
        'Content-Type': 'application/json',
        'Idempotency-Key': idempotencyKey,
      },
      body: JSON.stringify({ ...input, confirmed: true }),
      cache: 'no-store',
    })
  } catch {
    throw new BoardEntityTypeApiRequestError(
      'The entity type request could not be sent.',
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
    throw new BoardEntityTypeApiRequestError(
      typeof error?.message === 'string'
        ? error.message
        : `Entity type request failed with status ${response.status}`,
      classify(response.status),
      response.status,
      typeof error?.code === 'string' ? error.code : null
    )
  }
  const parsed = resultSchema.safeParse(payload)
  if (!parsed.success) {
    throw new BoardEntityTypeApiRequestError(
      'The entity type response did not match the schema contract.',
      'contract_invalid',
      response.status,
      'CONTRACT_INVALID'
    )
  }
  return parsed.data
}
