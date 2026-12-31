/** Reads and writes of single boards; their list is in `board-directory.ts`. */

import { getApiBaseUrl } from '../api-config'
import { getAuthHeaders } from '../auth-utils'
import {
  BoardManifestApplyRequestSchema,
  BoardManifestApplyResponseSchema,
  BoardEntitySchemaReadSchema,
  BoardManifestDryRunResponseSchema,
  type BoardManifestApplyRequest,
  type BoardManifestApplyResponse,
  type BoardManifestDryRunRequest,
  type BoardManifestDryRunResponse,
} from '@sara/contracts'
import { BoardListApiRequestError, failureKind, isRecord, type BoardDirectoryEntry, type ReadBoardsOptions } from './board-directory'

export { BoardListApiRequestError, readBoards, type BoardDirectoryEntry, type BoardListFailureKind, type ReadBoardsOptions } from './board-directory'

/** The identity binding from the authenticated canonical Board read. */
export interface BoardPrimaryEntity {
  readonly id: string
  readonly primaryEntityTypeId: string | null
}

export type BoardScopeType = 'initiative' | 'goal'
export type BoardScopeMode = 'include' | 'exclude'

export interface BoardSettingsScope {
  readonly id: string
  readonly scopeType: BoardScopeType
  readonly mode: BoardScopeMode
  readonly scopeObjectId: string
  readonly includeDescendants: boolean
  readonly isDefaultCreationContext: boolean
  readonly sortOrder: number
}

/** The canonical Board fields supported by the existing update, scope-replace and archive routes. */
export interface BoardSettings {
  readonly id: string
  readonly name: string
  readonly description: string | null
  readonly primaryEntityTypeId: string | null
  readonly defaultViewId: string | null
  readonly archivedAt: string | null
  readonly scopes: readonly BoardSettingsScope[]
}

export interface BoardSettingsScopeInput {
  readonly scopeType: BoardScopeType
  readonly scopeObjectId: string
  readonly mode: BoardScopeMode
  readonly includeDescendants: boolean
  readonly isDefaultCreationContext: boolean
  readonly sortOrder: number
}

export interface BoardScopeTargetOptions {
  readonly initiatives: readonly {
    readonly id: string
    readonly name: string
    readonly status: string
  }[]
  readonly goals: readonly {
    readonly id: string
    readonly title: string
    readonly initiativeId: string
    readonly initiativeName: string
    readonly status: string
  }[]
}

export type BoardSettingsFailureKind =
  | 'unauthorized'
  | 'forbidden'
  | 'invalid'
  | 'not_found'
  | 'conflict'
  | 'unavailable'
  | 'server'
  | 'network'
  | 'contract_invalid'

export class BoardSettingsApiRequestError extends Error {
  constructor(
    message: string,
    readonly kind: BoardSettingsFailureKind,
    readonly status: number
  ) {
    super(message)
    this.name = 'BoardSettingsApiRequestError'
  }
}

function settingsFailureKind(status: number): BoardSettingsFailureKind {
  if (status === 401) return 'unauthorized'
  if (status === 403) return 'forbidden'
  if (status === 400 || status === 422) return 'invalid'
  if (status === 404) return 'not_found'
  if (status === 409) return 'conflict'
  if (status === 503) return 'unavailable'
  return 'server'
}

function settingsErrorMessage(payload: unknown, fallback: string): string {
  if (!isRecord(payload) || !isRecord(payload.error)) return fallback
  return typeof payload.error.message === 'string' ? payload.error.message : fallback
}

async function boardSettingsRequest(
  boardId: string,
  path: string,
  method: 'GET' | 'PATCH' | 'PUT' | 'POST',
  body?: unknown,
  signal?: AbortSignal
): Promise<unknown> {
  let response: Response
  try {
    response = await fetch(`${getApiBaseUrl()}/api/boards/${encodeURIComponent(boardId)}${path}`, {
      method,
      headers: {
        ...(await getAuthHeaders()),
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      cache: 'no-store',
      ...(signal ? { signal } : {}),
    })
  } catch (error) {
    if (signal?.aborted) throw error
    throw new BoardSettingsApiRequestError(
      'The Board settings request could not be sent.',
      'network',
      0
    )
  }

  let payload: unknown
  try {
    payload = await response.json()
  } catch {
    payload = null
  }
  if (!response.ok) {
    throw new BoardSettingsApiRequestError(
      settingsErrorMessage(payload, `Board settings request failed with status ${response.status}`),
      settingsFailureKind(response.status),
      response.status
    )
  }
  return payload
}

function parseBoardSettingsScope(value: unknown): BoardSettingsScope | null {
  if (
    !isRecord(value) ||
    typeof value.id !== 'string' ||
    (value.scope_type !== 'initiative' && value.scope_type !== 'goal') ||
    (value.mode !== 'include' && value.mode !== 'exclude') ||
    typeof value.scope_object_id !== 'string' ||
    typeof value.include_descendants !== 'boolean' ||
    typeof value.is_default_creation_context !== 'boolean' ||
    typeof value.sort_order !== 'number' ||
    !Number.isSafeInteger(value.sort_order) ||
    value.sort_order < 0
  ) {
    return null
  }
  return {
    id: value.id,
    scopeType: value.scope_type,
    mode: value.mode,
    scopeObjectId: value.scope_object_id,
    includeDescendants: value.include_descendants,
    isDefaultCreationContext: value.is_default_creation_context,
    sortOrder: value.sort_order,
  }
}

function parseBoardSettings(value: unknown, boardId: string): BoardSettings {
  if (
    !isRecord(value) ||
    value.id !== boardId ||
    typeof value.name !== 'string' ||
    (value.description !== null && typeof value.description !== 'string') ||
    !('primary_entity_type_id' in value) ||
    (value.primary_entity_type_id !== null && typeof value.primary_entity_type_id !== 'string') ||
    !('default_view_id' in value) ||
    (value.default_view_id !== null && typeof value.default_view_id !== 'string') ||
    !('archived_at' in value) ||
    (value.archived_at !== null && typeof value.archived_at !== 'string') ||
    !Array.isArray(value.scopes)
  ) {
    throw new BoardSettingsApiRequestError(
      'The canonical Board settings response was invalid.',
      'contract_invalid',
      200
    )
  }
  const scopes = value.scopes.map(parseBoardSettingsScope)
  if (scopes.some((scope) => scope === null)) {
    throw new BoardSettingsApiRequestError(
      'The canonical Board scope response was invalid.',
      'contract_invalid',
      200
    )
  }
  return {
    id: boardId,
    name: value.name,
    description: value.description as string | null,
    primaryEntityTypeId: value.primary_entity_type_id as string | null,
    defaultViewId: value.default_view_id as string | null,
    archivedAt: value.archived_at as string | null,
    scopes: scopes as BoardSettingsScope[],
  }
}

/** Read the canonical Board settings and scope projection from Core. */
export async function readBoardSettings(
  boardId: string,
  options: ReadBoardsOptions = {}
): Promise<BoardSettings> {
  return parseBoardSettings(
    await boardSettingsRequest(boardId, '', 'GET', undefined, options.signal),
    boardId
  )
}

/** Read scope targets from the existing tenant-scoped canonical owner-options route. */
export async function readBoardScopeTargetOptions(
  options: ReadBoardsOptions = {}
): Promise<BoardScopeTargetOptions> {
  let response: Response
  try {
    response = await fetch(`${getApiBaseUrl()}/api/boards/owner-options`, {
      method: 'GET',
      headers: await getAuthHeaders(),
      cache: 'no-store',
      ...(options.signal ? { signal: options.signal } : {}),
    })
  } catch (error) {
    if (options.signal?.aborted) throw error
    throw new BoardSettingsApiRequestError('Board scope targets could not be read.', 'network', 0)
  }
  if (!response.ok) {
    throw new BoardSettingsApiRequestError(
      `Board scope targets could not be read (status ${response.status}).`,
      settingsFailureKind(response.status),
      response.status
    )
  }
  let payload: unknown
  try {
    payload = await response.json()
  } catch {
    payload = null
  }
  if (!isRecord(payload) || !Array.isArray(payload.initiatives) || !Array.isArray(payload.goals)) {
    throw new BoardSettingsApiRequestError(
      'Board scope targets were invalid.',
      'contract_invalid',
      200
    )
  }
  const initiatives = payload.initiatives.map((entry) =>
    isRecord(entry) &&
    typeof entry.id === 'string' &&
    typeof entry.name === 'string' &&
    typeof entry.status === 'string'
      ? { id: entry.id, name: entry.name, status: entry.status }
      : null
  )
  const goals = payload.goals.map((entry) =>
    isRecord(entry) &&
    typeof entry.id === 'string' &&
    typeof entry.title === 'string' &&
    typeof entry.initiative_id === 'string' &&
    typeof entry.initiative_name === 'string' &&
    typeof entry.status === 'string'
      ? {
          id: entry.id,
          title: entry.title,
          initiativeId: entry.initiative_id,
          initiativeName: entry.initiative_name,
          status: entry.status,
        }
      : null
  )
  if (initiatives.some((entry) => entry === null) || goals.some((entry) => entry === null)) {
    throw new BoardSettingsApiRequestError(
      'Board scope targets were invalid.',
      'contract_invalid',
      200
    )
  }
  return {
    initiatives: initiatives as BoardScopeTargetOptions['initiatives'],
    goals: goals as BoardScopeTargetOptions['goals'],
  }
}

/** Save only the supported General fields; primary type and arbitrary metadata are not accepted. */
export async function updateBoardSettings(
  boardId: string,
  input: { readonly name: string; readonly description: string }
): Promise<BoardSettings> {
  const name = input.name.trim()
  if (!name) throw new BoardSettingsApiRequestError('Board name is required.', 'invalid', 400)
  return parseBoardSettings(
    await boardSettingsRequest(boardId, '', 'PATCH', {
      name,
      description: input.description.trim() || null,
    }),
    boardId
  )
}

/** Replace the complete supported scope set through the canonical scopes owner. */
export async function replaceBoardScopes(
  boardId: string,
  scopes: readonly BoardSettingsScopeInput[]
): Promise<BoardSettings> {
  return parseBoardSettings(
    await boardSettingsRequest(boardId, '/scopes', 'PUT', {
      scopes: scopes.map((scope, index) => ({
        scope_type: scope.scopeType,
        mode: scope.mode,
        scope_object_id: scope.scopeObjectId,
        include_descendants: scope.includeDescendants,
        is_default_creation_context: scope.isDefaultCreationContext,
        sort_order: index,
      })),
    }),
    boardId
  )
}

export interface BoardScopePreview {
  readonly keep: string
  readonly add: string
  readonly remove: string
}

/** What replacing the scope set would do to the Board's entries; nothing is written. Exact decimal strings. */
export async function previewBoardScopes(
  boardId: string,
  scopes: readonly BoardSettingsScopeInput[],
  signal?: AbortSignal
): Promise<BoardScopePreview> {
  const payload = await boardSettingsRequest(
    boardId,
    '/scopes/preview',
    'POST',
    {
      scopes: scopes.map((scope, index) => ({
        scope_type: scope.scopeType,
        mode: scope.mode,
        scope_object_id: scope.scopeObjectId,
        include_descendants: scope.includeDescendants,
        is_default_creation_context: scope.isDefaultCreationContext,
        sort_order: index,
      })),
    },
    signal
  )
  const value = payload as Record<string, unknown> | null
  const decimal = (entry: unknown): entry is string => typeof entry === 'string' && /^\d+$/.test(entry)
  if (!value || !decimal(value.keep) || !decimal(value.add) || !decimal(value.remove)) {
    throw new BoardSettingsApiRequestError('The scope preview was invalid.', 'server', 200)
  }
  return { keep: value.keep, add: value.add, remove: value.remove }
}

/** Archive only the Board through Core; records remain owned by their canonical record services. */
export async function archiveBoard(boardId: string): Promise<BoardSettings> {
  const board = parseBoardSettings(await boardSettingsRequest(boardId, '/archive', 'POST'), boardId)
  if (board.archivedAt === null) {
    throw new BoardSettingsApiRequestError(
      'The Board archive response did not confirm its archived state.',
      'contract_invalid',
      200
    )
  }
  return board
}

/** Read one Board's server-bound primary type; the client never chooses a query type from a URL. */
export async function readBoardPrimaryEntity(
  boardId: string,
  options: ReadBoardsOptions = {}
): Promise<BoardPrimaryEntity> {
  let response: Response
  try {
    response = await fetch(`${getApiBaseUrl()}/api/boards/${encodeURIComponent(boardId)}`, {
      method: 'GET',
      headers: await getAuthHeaders(),
      cache: 'no-store',
      ...(options.signal ? { signal: options.signal } : {}),
    })
  } catch (error) {
    if (options.signal?.aborted) throw error
    throw new BoardListApiRequestError('The Board could not be read.', 'network', 0)
  }
  if (!response.ok) {
    throw new BoardListApiRequestError(
      `Board read failed with status ${response.status}`,
      failureKind(response.status),
      response.status
    )
  }
  let payload: unknown
  try {
    payload = await response.json()
  } catch {
    payload = null
  }
  if (
    !isRecord(payload) ||
    payload.id !== boardId ||
    !('primary_entity_type_id' in payload) ||
    (payload.primary_entity_type_id !== null &&
      (typeof payload.primary_entity_type_id !== 'string' || !payload.primary_entity_type_id))
  ) {
    throw new BoardListApiRequestError(
      'The Board primary entity response did not match the canonical contract.',
      'contract_invalid',
      response.status
    )
  }
  return { id: boardId, primaryEntityTypeId: payload.primary_entity_type_id as string | null }
}

export interface BoardTypeChoice {
  readonly id: string
  readonly name: string
  /** The stable entity-type key a Board query is scoped by. */
  readonly key: string
}

export type BoardCreateFailureKind =
  | 'unauthorized'
  | 'forbidden'
  | 'invalid'
  | 'not_found'
  | 'conflict'
  | 'unavailable'
  | 'server'
  | 'network'
  | 'contract_invalid'

export class BoardCreateApiRequestError extends Error {
  constructor(
    message: string,
    readonly kind: BoardCreateFailureKind,
    readonly status: number
  ) {
    super(message)
    this.name = 'BoardCreateApiRequestError'
  }
}

function createFailureKind(status: number): BoardCreateFailureKind {
  if (status === 401) return 'unauthorized'
  if (status === 403) return 'forbidden'
  if (status === 400 || status === 422) return 'invalid'
  if (status === 404) return 'not_found'
  if (status === 409) return 'conflict'
  if (status === 503) return 'unavailable'
  return 'server'
}

/** The tenant-scoped schema disclosure is the authority for custom type choices. */
export async function readBoardTypeChoices(): Promise<BoardTypeChoice[]> {
  let response: Response
  try {
    response = await fetch(`${getApiBaseUrl()}/api/boards/entity-schema`, {
      method: 'GET',
      headers: await getAuthHeaders(),
      cache: 'no-store',
    })
  } catch {
    throw new BoardCreateApiRequestError('Board types could not be read.', 'network', 0)
  }
  if (!response.ok) {
    throw new BoardCreateApiRequestError(
      'Board types could not be read.',
      createFailureKind(response.status),
      response.status
    )
  }
  let payload: unknown
  try {
    payload = await response.json()
  } catch {
    payload = null
  }
  const parsed = BoardEntitySchemaReadSchema.safeParse(payload)
  if (!parsed.success) {
    throw new BoardCreateApiRequestError('Invalid Board types response.', 'contract_invalid', 200)
  }
  if (parsed.data.read_state !== 'loaded' || parsed.data.storage_state !== 'present') {
    throw new BoardCreateApiRequestError('Board types are unavailable.', 'unavailable', 200)
  }
  return parsed.data.data.entity_types
    .filter(
      ({ entity_type, disclosure }) =>
        entity_type.entity_kind === 'custom' &&
        entity_type.status === 'active' &&
        entity_type.archived_at === null &&
        disclosure.resolved
    )
    .map(({ entity_type }) => ({
      id: entity_type.id,
      name: entity_type.name_plural,
      key: entity_type.key,
    }))
}

export interface CreateBoardInput {
  readonly name: string
  readonly description?: string
  /** Omitted for the native Task default; Core resolves and binds that default. */
  readonly primaryEntityTypeId?: string
  /** Content rules created together with the Board (the existing create route accepts them). */
  readonly scopes?: readonly BoardSettingsScopeInput[]
}

/** Create through the canonical Board route; tenant identity comes from authentication. */
export async function createBoard(input: CreateBoardInput): Promise<BoardDirectoryEntry> {
  let response: Response
  try {
    response = await fetch(`${getApiBaseUrl()}/api/boards`, {
      method: 'POST',
      headers: { ...(await getAuthHeaders()), 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: input.name.trim(),
        description: input.description?.trim() || null,
        ...(input.primaryEntityTypeId ? { primary_entity_type_id: input.primaryEntityTypeId } : {}),
        ...(input.scopes && input.scopes.length > 0
          ? {
              scopes: input.scopes.map((scope, index) => ({
                scope_type: scope.scopeType,
                mode: scope.mode,
                scope_object_id: scope.scopeObjectId,
                include_descendants: scope.includeDescendants,
                is_default_creation_context: scope.isDefaultCreationContext,
                sort_order: index,
              })),
            }
          : {}),
      }),
    })
  } catch {
    throw new BoardCreateApiRequestError('Board creation could not be sent.', 'network', 0)
  }
  if (!response.ok) {
    throw new BoardCreateApiRequestError(
      `Board creation failed with status ${response.status}`,
      createFailureKind(response.status),
      response.status
    )
  }
  let payload: unknown
  try {
    payload = await response.json()
  } catch {
    payload = null
  }
  if (
    response.status !== 201 ||
    !isRecord(payload) ||
    typeof payload.id !== 'string' ||
    !payload.id ||
    typeof payload.name !== 'string' ||
    !payload.name
  ) {
    throw new BoardCreateApiRequestError(
      'Invalid Board creation response.',
      'contract_invalid',
      response.status
    )
  }
  return {
    id: payload.id,
    name: payload.name,
    ...(typeof payload.is_task_board === 'boolean' ? { isTaskBoard: payload.is_task_board } : {}),
  }
}


export type BoardManifestDryRunFailureKind =
  | 'unauthorized'
  | 'forbidden'
  | 'invalid'
  | 'conflict'
  | 'unavailable'
  | 'server'
  | 'network'
  | 'contract_invalid'

export class BoardManifestDryRunApiRequestError extends Error {
  constructor(
    message: string,
    readonly kind: BoardManifestDryRunFailureKind,
    readonly status: number
  ) {
    super(message)
    this.name = 'BoardManifestDryRunApiRequestError'
  }
}

function manifestDryRunFailureKind(status: number): BoardManifestDryRunFailureKind {
  if (status === 401) return 'unauthorized'
  if (status === 403) return 'forbidden'
  if (status === 400 || status === 422) return 'invalid'
  if (status === 409) return 'conflict'
  if (status === 503) return 'unavailable'
  return 'server'
}

/** Ask Core's existing manifest normalizer for a read-only, target-aware preview. */
export async function dryRunBoardManifest(
  request: BoardManifestDryRunRequest,
  options: ReadBoardsOptions = {}
): Promise<BoardManifestDryRunResponse> {
  let response: Response
  try {
    response = await fetch(`${getApiBaseUrl()}/api/boards/manifest/dry-run`, {
      method: 'POST',
      headers: {
        ...(await getAuthHeaders()),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(request),
      cache: 'no-store',
      ...(options.signal ? { signal: options.signal } : {}),
    })
  } catch (error) {
    if (options.signal?.aborted) throw error
    throw new BoardManifestDryRunApiRequestError(
      'The manifest preview request could not be sent.',
      'network',
      0
    )
  }

  if (!response.ok) {
    throw new BoardManifestDryRunApiRequestError(
      `The manifest preview request failed with status ${response.status}.`,
      manifestDryRunFailureKind(response.status),
      response.status
    )
  }

  let payload: unknown
  try {
    payload = await response.json()
  } catch {
    payload = null
  }
  const parsed = BoardManifestDryRunResponseSchema.safeParse(payload)
  if (!parsed.success) {
    throw new BoardManifestDryRunApiRequestError(
      'The manifest preview response did not match the canonical contract.',
      'contract_invalid',
      response.status
    )
  }

  return parsed.data
}

export type BoardManifestApplyFailureKind = BoardManifestDryRunFailureKind

export class BoardManifestApplyApiRequestError extends Error {
  constructor(
    message: string,
    readonly kind: BoardManifestApplyFailureKind,
    readonly status: number
  ) {
    super(message)
    this.name = 'BoardManifestApplyApiRequestError'
  }
}

/** Apply the exact manifest/target pair after explicit confirmation in the dialog. */
export async function applyBoardManifest(
  request: BoardManifestApplyRequest,
  options: ReadBoardsOptions = {}
): Promise<BoardManifestApplyResponse> {
  const parsedRequest = BoardManifestApplyRequestSchema.safeParse(request)
  if (!parsedRequest.success) {
    throw new BoardManifestApplyApiRequestError(
      'The manifest apply request did not match the canonical contract.',
      'invalid',
      400
    )
  }

  let response: Response
  try {
    response = await fetch(`${getApiBaseUrl()}/api/boards/manifest/apply`, {
      method: 'POST',
      headers: {
        ...(await getAuthHeaders()),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(parsedRequest.data),
      cache: 'no-store',
      ...(options.signal ? { signal: options.signal } : {}),
    })
  } catch (error) {
    if (options.signal?.aborted) throw error
    throw new BoardManifestApplyApiRequestError(
      'The manifest apply request could not be sent.',
      'network',
      0
    )
  }

  let payload: unknown
  try {
    payload = await response.json()
  } catch {
    payload = null
  }

  // Core can return canonical conflict/unavailable outcomes with a non-2xx HTTP status.
  const parsedResponse = BoardManifestApplyResponseSchema.safeParse(payload)
  if (parsedResponse.success) return parsedResponse.data

  if (!response.ok) {
    throw new BoardManifestApplyApiRequestError(
      settingsErrorMessage(
        payload,
        `The manifest apply request failed with status ${response.status}.`
      ),
      manifestDryRunFailureKind(response.status),
      response.status
    )
  }

  throw new BoardManifestApplyApiRequestError(
    'The manifest apply response did not match the canonical contract.',
    'contract_invalid',
    response.status
  )
}
