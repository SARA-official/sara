import { isDeepStrictEqual } from 'node:util'
import {
  BoardQueryFilterSchema,
  BoardQuerySchema,
  BoardQuerySortSchema,
  type BoardEntitySchemaResponse,
  type BoardQuery,
  type BoardQueryResultResponse,
} from '@sara/contracts'

import { readCustomRecordValues, type BoardRecordValueReader } from './BoardRecordReadValues'

import type { CanonicalBoard } from '../BoardService'
import type {
  BoardQueryPrincipalContext,
  BoardQueryService,
  RunBoardQueryInput,
} from '../BoardQueryService'
import { BoardQueryCompileError } from '../BoardQueryCompiler'
import { BoardQueryCursorError } from '../BoardQueryCursor'
import { boardNativeEntityAdapter } from '../BoardNativeEntityAdapters'
import type { EntitySchemaService } from '../EntitySchemaService'
import type { TenantAccessService, TenantContext, TenantRole } from '../TenantAccessService'
import type { BoardService } from '../BoardService'
import {
  buildReadAdapterResult,
  decodeReadOffsetCursor,
  encodeReadOffsetCursor,
  readCursorBinding,
  ReadAdapterRequestError,
  readCursorStaleError,
  type ReadAdapter,
  type ReadAdapterAuthority,
  type ReadAdapterResult,
  type WorkspaceReadInputBase,
} from './ReadAdapter'

export const BOARD_READ_DOMAIN = 'board'
export const BOARD_READ_DIRECTORY_SHAPE = 'board.list'
export const BOARD_READ_QUERY_SHAPE = 'board.query_page'
const BOARD_READ_PAGE_MAX = 100
const BOARD_NOT_FOUND_MESSAGE =
  'This Board is not visible in the selected workspace. This is not evidence that the Board or its records do not exist.'

export type BoardReadMode = 'list' | 'query_page' | 'audit' | 'schema'

export interface BoardWorkspaceReadInput extends WorkspaceReadInputBase {
  domain: typeof BOARD_READ_DOMAIN
  readMode: BoardReadMode
  boardId?: string
  name?: string
  filter?: unknown
  sort?: readonly unknown[]
  cursor?: string
  resultFits?: (result: ReadAdapterResult<Record<string, unknown>>) => boolean
}

export interface BoardReadTenantAccess {
  resolveTenantContext(input: { userId: string; requestedTenantId: string }): Promise<TenantContext>
}

export interface BoardReadDirectory {
  list(tenantId: string, options: { canonical: true; openToAi: true; boardIds?: readonly string[] }): Promise<CanonicalBoard[]>
}

export interface BoardReadSchema {
  readSchema(input: {
    tenantId: string
    boardId: string | null
    entityTypeIds?: readonly string[]
  }): Promise<BoardEntitySchemaResponse>
}

export interface BoardReadQueryService {
  runQuery(input: RunBoardQueryInput): Promise<BoardQueryResultResponse>
}

function authority(): ReadAdapterAuthority {
  return {
    entity: 'board',
    source_of_truth: 'canonical-board-service-and-board-query-service',
    tenant_scoped: true,
    read_path: 'canonical_domain_service',
  }
}

function invalid(message: string): never {
  throw new ReadAdapterRequestError('invalid_request', message)
}

function notFound(): never {
  throw new ReadAdapterRequestError('not_found', BOARD_NOT_FOUND_MESSAGE)
}

function isTenantAccessError(error: unknown): boolean {
  if (error === null || typeof error !== 'object') return false
  const candidate = error as {
    name?: unknown
    statusCode?: unknown
    constructor?: { name?: unknown }
  }
  return (
    candidate.name === 'TenantAccessError' ||
    candidate.constructor?.name === 'TenantAccessError' ||
    candidate.statusCode === 403
  )
}

function isBoardQueryUnavailableError(error: unknown): boolean {
  return (
    error !== null &&
    typeof error === 'object' &&
    (error as { code?: unknown }).code === 'BOARD_QUERY_UNAVAILABLE'
  )
}

function boardRecord(board: CanonicalBoard): Record<string, unknown> {
  return {
    ref: `board:${board.id}`,
    entity: 'board',
    id: board.id,
    name: board.name,
    ...(typeof board.is_test === 'boolean' ? { is_test: board.is_test } : {}),
    ...(board.test_marker_reason ? { test_marker_reason: board.test_marker_reason } : {}),
    description: board.description,
    owner_type: board.owner_type,
    initiative_id: board.initiative_id,
    goal_id: board.goal_id,
    hat_id: board.hat_id,
    primary_entity_type_id: board.primary_entity_type_id,
    default_view_id: board.default_view_id,
    object_count: board.object_count,
    created_at: board.created_at,
    updated_at: board.updated_at,
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function recordTypeId(reference: string | undefined): string | null {
  return reference?.match(/^record_type:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i)?.[1] ?? null
}

function visibleCustomType(entry: BoardEntitySchemaResponse['entity_types'][number]): boolean {
  return entry.entity_type.entity_kind === 'custom' && entry.entity_type.status === 'active' &&
    entry.entity_type.archived_at === null && entry.disclosure.resolved &&
    entry.disclosure.unavailable_reason === null
}

function parseFilter(value: unknown): BoardQuery['filter'] {
  if (value === undefined || value === null) return null
  const parsed = BoardQueryFilterSchema.safeParse(value)
  if (!parsed.success) invalid('BOARD board_filter must be a valid Board Query filter AST.')
  return parsed.data
}

function parseSort(value: readonly unknown[] | undefined): BoardQuery['sort'] {
  const values: readonly unknown[] = value ?? []
  if (values.length > 5) invalid('BOARD board_sort accepts at most five sort keys.')
  const parsed: BoardQuery['sort'][number][] = []
  for (const item of values) {
    const result = BoardQuerySortSchema.safeParse(item)
    if (!result.success) invalid('BOARD board_sort must contain valid Board Query sort keys.')
    parsed.push(result.data)
  }
  return parsed
}

function roleFromContext(context: TenantContext, tenantId: string): TenantRole {
  if (context.tenantId !== tenantId || !context.tenantRole) notFound()
  return context.tenantRole
}

function principalFor(
  input: BoardWorkspaceReadInput,
  role: TenantRole,
  isPlatformAdmin: boolean
): BoardQueryPrincipalContext {
  return {
    id: input.userId,
    tenantRole: role,
    isPlatformAdmin,
    requesterKind: 'agent',
  }
}

function sourceForRecord(
  boardId: string,
  row: Record<string, unknown>,
  nativeObjectType: string | null
): { ref: string; entity: string } {
  const objectRefId = row.object_ref_id
  if (typeof objectRefId === 'string' && objectRefId.length > 0) {
    return { ref: `board_record:${boardId}:${objectRefId}`, entity: 'board_record' }
  }
  // Unprojected native Board Query rows expose the backing record's id, not object_ref.id.
  // Cite that actual native record; never relabel its id as a Board object-reference id.
  if (nativeObjectType !== null && typeof row.id === 'string' && row.id.length > 0) {
    return { ref: `${nativeObjectType}:${row.id}`, entity: nativeObjectType }
  }
  invalid(
    'Board Query returned a row without its source reference; the row cannot be cited safely.'
  )
}

function isMissingRequiredValue(value: unknown): boolean {
  if (value === null || value === undefined) return true
  if (typeof value === 'string') return value.trim().length === 0
  if (Array.isArray(value)) return value.length === 0
  if (typeof value !== 'object') return false

  const object = value as Record<string, unknown>
  if ('option_key' in object) {
    return typeof object.option_key !== 'string' || object.option_key.trim().length === 0
  }
  if ('option_keys' in object) {
    return !Array.isArray(object.option_keys) || object.option_keys.length === 0
  }

  const members = Object.values(object)
  return members.length === 0 || members.every(isMissingRequiredValue)
}

/** Read-only Board directory and bounded query pages over the canonical Board Query owner. */
export class BoardReadAdapter implements ReadAdapter<
  BoardWorkspaceReadInput,
  Record<string, unknown>
> {
  readonly entity = BOARD_READ_DOMAIN

  constructor(
    private readonly tenantAccess: BoardReadTenantAccess | TenantAccessService,
    private readonly boards: BoardReadDirectory | BoardService,
    private readonly schemas: BoardReadSchema | EntitySchemaService,
    private readonly queries: BoardReadQueryService | BoardQueryService,
    private readonly values?: BoardRecordValueReader,
    /** What to say about tasks of the workspace that are closed to AI. Rows and counts leave them out. */
    private readonly closedTasksNote: (tenantId: string) => Promise<string[]> = async () => []
  ) {}

  async read(requested: BoardWorkspaceReadInput): Promise<ReadAdapterResult<Record<string, unknown>>> {
    let input = requested
    this.validateInput(input)

    let tenantContext: TenantContext
    try {
      tenantContext = await this.tenantAccess.resolveTenantContext({
        userId: input.userId,
        requestedTenantId: input.tenantId,
      })
    } catch (error) {
      if (isTenantAccessError(error)) notFound()
      throw error
    }

    const tenantRole = roleFromContext(tenantContext, input.tenantId)
    if (input.readMode === 'list') {
      return this.readDirectory(input, await this.boards.list(input.tenantId, { canonical: true, openToAi: true }))
    }

    if (!UUID.test(input.boardId!) && recordTypeId(input.boardId) === null)
      input = { ...input, boardId: await this.resolveName(input) }
    const typeId = recordTypeId(input.boardId)
    const board = typeId === null
      ? (await this.boards.list(input.tenantId, { canonical: true, openToAi: true, boardIds: [input.boardId!] }))
          .find(item => item.id === input.boardId)
      : undefined
    const principal = principalFor(input, tenantRole, tenantContext.isPlatformAdmin)
    if (input.readMode === 'schema') return this.readFieldSchema(input, board)
    if (input.readMode === 'audit') return this.readRequiredValueAuditPage(input, board, principal)
    return this.readQueryPage(input, board, principal)
  }

  /** The exact name of one visible Board or record type. The list the name comes from is the same one. */
  private async resolveName(input: BoardWorkspaceReadInput): Promise<string> {
    const wanted = input.boardId!.normalize('NFC').toLocaleLowerCase('de')
    const same = (...names: (string | null | undefined)[]) => names.some(name => name?.normalize('NFC').toLocaleLowerCase('de') === wanted)
    const boards = (await this.boards.list(input.tenantId, { canonical: true })).filter(board => same(board.name))
    const types = await this.visibleTypes(input.tenantId).then(entries => entries.filter(type => same(type.key, type.name_plural)))
    const found = [...boards.map(board => ({ id: board.id, said: `the Board "${board.name}"` })),
      ...types.map(type => ({ id: `record_type:${type.id}`, said: `the record type "${type.name_plural}" (key ${type.key})` }))]
    if (found.length === 1) return found[0]!.id
    const how = 'board_id takes the sign of an entry of read_mode=list, for example "[56]", or its exact name.'
    if (!found.length) throw new ReadAdapterRequestError('not_found',
      `No visible Board or record type is called "${input.boardId}". ${how} Read read_mode=list first when neither is known.`)
    invalid(`"${input.boardId}" names ${found.length} entries: ${found.map(entry => entry.said).join(', ')}. ${how} Use the sign of the one you mean${types.length ? ', or the key of the record type' : ''}.`)
  }

  private async visibleTypes(tenantId: string) {
    try {
      const schema = await this.schemas.readSchema({ tenantId, boardId: null })
      return schema.storage_present ? schema.entity_types.filter(visibleCustomType).map(entry => entry.entity_type) : []
    } catch (error) {
      if ((error as { code?: string })?.code !== 'FEATURE_DISABLED') throw error
      return []
    }
  }

  private validateInput(input: BoardWorkspaceReadInput): void {
    if (!Number.isInteger(input.count) || input.count < 1 || input.count > BOARD_READ_PAGE_MAX) {
      invalid(`BOARD count must be between 1 and ${BOARD_READ_PAGE_MAX}.`)
    }
    if (input.readMode === 'list') {
      if (input.boardId !== undefined || input.filter !== undefined || input.sort !== undefined) {
        invalid('BOARD read_mode=list does not accept board_id, board_filter or board_sort.')
      }
      return
    }
    if (input.name) invalid('Search Board names with read_mode=list, for example {read_mode:"list",name:"Sales"}.')
    if (!['query_page', 'audit', 'schema'].includes(input.readMode) || !input.boardId) {
      invalid(`BOARD read_mode=${input.readMode} requires board_id.`)
    }
    if (input.readMode === 'audit' || input.readMode === 'schema') {
      if (input.filter !== undefined || input.sort !== undefined) {
        invalid(`BOARD read_mode=${input.readMode} does not accept board_filter or board_sort.`)
      }
      return
    }
    parseFilter(input.filter)
    parseSort(input.sort)
  }

  private async readFieldSchema(
    input: BoardWorkspaceReadInput,
    board: CanonicalBoard | undefined
  ): Promise<ReadAdapterResult<Record<string, unknown>>> {
    const typeId = recordTypeId(input.boardId)
    if (!board && !typeId) notFound()
    const schema = await this.schemas.readSchema({ tenantId: input.tenantId, boardId: board?.id ?? null,
      entityTypeIds: typeId ? [typeId] : board!.primary_entity_type_id === null ? undefined : [board!.primary_entity_type_id!] })
    const entityTypes = schema.entity_types.filter(entry => typeId
      ? entry.entity_type.id === typeId && visibleCustomType(entry)
      : board!.primary_entity_type_id === null
        ? entry.entity_type.key === 'task' : entry.entity_type.id === board!.primary_entity_type_id)
    if (!schema.storage_present || entityTypes.length === 0 || entityTypes.some(entry =>
      !entry.disclosure.resolved || entry.disclosure.unavailable_reason !== null)) notFound()
    // Read field definitions independently of records, including on an empty Board. The same
    // canonical schema service owns field visibility; never resolve a name into a write here.
    const fields = entityTypes.flatMap(entry => entry.fields.map(field => ({
      ...field, ref: `board_field:${field.id}`, entity: 'board_field',
      entity_type_key: entry.entity_type.key,
    })))
    const shape = 'board.schema'
    const binding = readCursorBinding({ boardId: input.boardId, count: input.count })
    const revision = readCursorBinding(schema)
    const position = input.cursor ? decodeReadOffsetCursor({
      scope: { tenantId: input.tenantId, actorId: input.userId }, adapter: BOARD_READ_DOMAIN,
      shape, binding, revision, token: input.cursor, field: 'board_cursor',
    }) : { offset: 0, character: 0 }
    if (position.character !== 0 || position.offset > fields.length) {
      throw readCursorStaleError('board_cursor', 'revision_changed')
    }
    const records = fields.slice(position.offset, position.offset + input.count)
    const nextOffset = position.offset + records.length
    const hasMore = nextOffset < fields.length
    const token = hasMore ? encodeReadOffsetCursor({
      scope: { tenantId: input.tenantId, actorId: input.userId }, adapter: BOARD_READ_DOMAIN,
      shape, binding, revision, position: { offset: nextOffset, character: 0 },
    }) : null
    return buildReadAdapterResult({
      records, sourceRefs: records.map(field => field.ref),
      examinedCount: records.length + (hasMore ? 1 : 0), hasMore,
      predicateExhausted: !hasMore && !input.cursor, negativeClaimsAllowed: !hasMore && !input.cursor,
      limitations: [
        'Field definitions, not Board records. Match the requested field by name and Board; use its exact id for field tools. Preserve ambiguity and system/archived/readable/writable flags.',
        ...(hasMore ? ['More fields remain; continue with board_cursor before claiming a complete field list.']
          : input.cursor ? ['Terminal field page; earlier pages are not repeated.'] : []),
      ],
      authority: authority(), queryShape: shape, answerContract: input.answerContract,
      continuation: { supported: true, token },
    })
  }

  private async readRequiredValueAuditPage(
    input: BoardWorkspaceReadInput,
    board: CanonicalBoard | undefined,
    principal: BoardQueryPrincipalContext
  ): Promise<ReadAdapterResult<Record<string, unknown>>> {
    if (!board) notFound()

    const entityTypeKey = board.primary_entity_type_id === null ? 'task' : null
    const schema = await this.schemas.readSchema({
      tenantId: input.tenantId,
      boardId: board.id,
      entityTypeIds:
        board.primary_entity_type_id === null ? undefined : [board.primary_entity_type_id],
    })
    const entityType = schema.entity_types.find((candidate) =>
      board.primary_entity_type_id === null
        ? candidate.entity_type.key === entityTypeKey
        : candidate.entity_type.id === board.primary_entity_type_id
    )
    if (
      !schema.storage_present ||
      !entityType ||
      !entityType.disclosure.resolved ||
      entityType.disclosure.unavailable_reason !== null
    ) {
      notFound()
    }

    const requiredFields = entityType.fields.filter(
      (field) =>
        field.is_required && field.archived_at === null && field.retired_in_schema_version === null
    )
    if (requiredFields.some((field) => !field.readable || field.scope !== 'object')) {
      invalid(
        'Board audit cannot inspect every active required field using the current read projection; no audit was completed.'
      )
    }
    if (requiredFields.length > 50) {
      invalid('Board audit supports at most 50 active required fields; no audit was completed.')
    }

    const common = {
      authority: authority(),
      queryShape: 'board.required_value_audit',
      answerContract: input.answerContract,
    }
    const baseLimitations = [
      'This read checks only missing values in active, readable required fields. It does not assess other Board integrity conditions.',
    ]

    if (requiredFields.length === 0) {
      return buildReadAdapterResult({
        ...common,
        records: [],
        sourceRefs: [],
        examinedCount: 0,
        hasMore: false,
        predicateExhausted: true,
        negativeClaimsAllowed: true,
        limitations: [
          ...baseLimitations,
          'This Board has no active required fields, so no record values needed checking.',
        ],
        continuation: { supported: true, token: null },
      })
    }

    const queryParse = BoardQuerySchema.safeParse({
      scope: { entity_type_key: entityType.entity_type.key, board_id: board.id },
      filter: null,
      sort: [],
      projection: {
        row_mode: 'projected',
        fields: requiredFields.map((field) => ({ scope: field.scope, field_id: field.id })),
      },
    })
    if (!queryParse.success) {
      invalid('Board audit could not be validated against the Board Query projection contract.')
    }

    let result: BoardQueryResultResponse
    try {
      result = await this.queries.runQuery({
        tenantId: input.tenantId,
        principal,
        query: queryParse.data,
        page: { limit: input.count, cursor: input.cursor ?? null },
      })
    } catch (error) {
      if (error instanceof BoardQueryCursorError) {
        const reason =
          error.code === 'CURSOR_EXPIRED'
            ? 'expired'
            : error.code === 'QUERY_SNAPSHOT_STALE'
              ? 'revision_changed'
              : 'malformed'
        throw readCursorStaleError('board_cursor', reason)
      }
      if (error instanceof BoardQueryCompileError) {
        if (error.code === 'entity_type_not_supported') notFound()
        invalid(
          'Board audit cannot read every active required field using the current Board Query projection.'
        )
      }
      if (isBoardQueryUnavailableError(error)) {
        invalid(
          'Board Query storage is unavailable. This is not evidence that the Board has no missing required values.'
        )
      }
      throw error
    }

    if (!result.storage_present) {
      invalid(
        'Board Query storage is unavailable. This is not evidence that the Board has no missing required values.'
      )
    }
    if (!('row_mode' in result) || result.row_mode !== 'projected') {
      invalid('Board audit received no required-field projection; no audit was completed.')
    }
    if (result.has_more && !result.next_cursor) {
      invalid(
        'Board audit found more records without a continuation cursor; this page is incomplete.'
      )
    }

    const records = result.rows.flatMap((row) => {
      const missingFields = requiredFields
        .filter((field) => {
          if (!(field.id in row.cells)) {
            invalid('Board audit omitted a required field projection; no audit was completed.')
          }
          return isMissingRequiredValue(row.cells[field.id])
        })
        .map((field) => ({ key: field.key, name: field.name }))
      if (missingFields.length === 0) return []
      return [
        {
          ref: `board_audit_finding:${board.id}:${row.object_ref_id}:required_values_missing`,
          entity: 'board_audit_finding',
          finding_code: 'required_values_missing',
          board_id: board.id,
          record_ref: `board_record:${board.id}:${row.object_ref_id}`,
          missing_required_fields: missingFields,
        },
      ]
    })
    const hasMore = result.has_more
    const continued = input.cursor !== undefined

    return buildReadAdapterResult({
      ...common,
      records,
      sourceRefs: records.map((record) => String(record.record_ref)),
      examinedCount: result.rows.length + (hasMore ? 1 : 0),
      hasMore,
      predicateExhausted: !hasMore && !continued,
      negativeClaimsAllowed: !hasMore && !continued,
      limitations: [
        ...baseLimitations,
        ...(hasMore
          ? [
              'More Board records remain; continue with board_cursor before claiming a complete audit.',
            ]
          : continued
            ? ['This is a terminal audit continuation page; earlier pages are not included.']
            : []),
      ],
      continuation: { supported: true, token: result.next_cursor },
    })
  }

  private async readDirectory(
    input: BoardWorkspaceReadInput,
    directory: readonly CanonicalBoard[]
  ): Promise<ReadAdapterResult<Record<string, unknown>>> {
    let schema: BoardEntitySchemaResponse | null = null
    try {
      schema = await this.schemas.readSchema({ tenantId: input.tenantId, boardId: null })
    } catch (error) {
      if ((error as { code?: string })?.code !== 'FEATURE_DISABLED') throw error
    }
    const unavailable = !schema?.storage_present || schema.entity_types.some(entry =>
      entry.entity_type.entity_kind === 'custom' && !visibleCustomType(entry) &&
      entry.entity_type.status === 'active' && entry.entity_type.archived_at === null)
    const directoryEntries = [
      ...directory.map(boardRecord),
      ...(schema?.entity_types ?? []).filter(visibleCustomType).map(({ entity_type: type }) => ({
        ...type, ref: `record_type:${type.id}`, entity: 'record_type', kind: 'record_type',
        name: type.name_plural,
      })),
    ]
    const name = input.name?.normalize('NFC').toLowerCase()
    const entries = name ? directoryEntries.filter(row => String(row.name).normalize('NFC').toLowerCase().includes(name)) : directoryEntries
    const shape = BOARD_READ_DIRECTORY_SHAPE
    const binding = readCursorBinding({ readMode: input.readMode, count: input.count, ...(name ? { name } : {}) })
    const revision = readCursorBinding(entries)
    const position = input.cursor
      ? decodeReadOffsetCursor({
          scope: { tenantId: input.tenantId, actorId: input.userId },
          adapter: BOARD_READ_DOMAIN,
          shape,
          binding,
          revision,
          token: input.cursor,
          field: 'board_cursor',
        })
      : { offset: 0, character: 0 }
    if (position.character !== 0 || position.offset > entries.length) {
      throw readCursorStaleError('board_cursor', 'revision_changed')
    }

    const selected = entries.slice(position.offset, position.offset + input.count)
    const nextOffset = position.offset + selected.length
    const hasMore = nextOffset < entries.length
    const token = hasMore
      ? encodeReadOffsetCursor({
          scope: { tenantId: input.tenantId, actorId: input.userId },
          adapter: BOARD_READ_DOMAIN,
          shape,
          binding,
          revision,
          position: { offset: nextOffset, character: 0 },
        })
      : null
    const records = selected
    return buildReadAdapterResult({
      records,
      sourceRefs: records.map(record => String(record.ref)),
      examinedCount: name ? entries.length - position.offset : hasMore ? records.length + 1 : records.length,
      hasMore,
      predicateExhausted: !unavailable && !hasMore && input.cursor === undefined,
      negativeClaimsAllowed: !unavailable && !hasMore && input.cursor === undefined,
      limitations: [...await this.closedTasksNote(input.tenantId), ...(unavailable ? ['Record-type schema is unavailable or unresolved; this directory does not establish that no other record types exist.'] : []), ...(hasMore
        ? [
            `The Board directory has more visible Boards than this page shows. Continue with board_cursor; the page does not establish the full directory until the initial read is exhausted.`,
          ]
        : input.cursor
          ? ['This is a terminal directory page; earlier pages are not included in this result.']
          : [])],
      authority: authority(),
      queryShape: shape,
      answerContract: input.answerContract,
      continuation: { supported: true, token },
    })
  }

  private async readQueryPage(
    input: BoardWorkspaceReadInput,
    board: CanonicalBoard | undefined,
    principal: BoardQueryPrincipalContext
  ): Promise<ReadAdapterResult<Record<string, unknown>>> {
    const typeId = recordTypeId(input.boardId)
    if (!board && !typeId) notFound()

    let customType: BoardEntitySchemaResponse['entity_types'][number] | undefined
    let entityTypeKey = 'task'
    let nativeObjectType: string | null = 'task'
    if (typeId || board!.primary_entity_type_id !== null) {
      const schema = await this.schemas.readSchema({
        tenantId: input.tenantId,
        boardId: board?.id ?? null,
        entityTypeIds: [typeId ?? board!.primary_entity_type_id!],
      })
      const entityType = schema.entity_types.find(
        (candidate) => candidate.entity_type.id === (typeId ?? board!.primary_entity_type_id)
      )
      if (
        !schema.storage_present ||
        !entityType ||
        !entityType.disclosure.resolved ||
        entityType.disclosure.unavailable_reason !== null ||
        (typeId !== null && !visibleCustomType(entityType))
      ) {
        notFound()
      }
      if (entityType.entity_type.entity_kind === 'custom') customType = entityType
      entityTypeKey = entityType.entity_type.key
      const nativeAdapter = entityType.entity_type.entity_kind === 'system' &&
        entityType.entity_type.backing_object_type !== null
        ? boardNativeEntityAdapter(entityType.entity_type.backing_object_type)
        : undefined
      nativeObjectType = nativeAdapter?.entity_type_key === entityTypeKey
        ? nativeAdapter.object_type
        : null
    }

    const queryParse = BoardQuerySchema.safeParse({
      scope: { entity_type_key: entityTypeKey, board_id: board?.id ?? null },
      ...(typeId ? { metrics: [{ key: 'total_count', operation: 'count_all', field: null, filter: null }] } : {}),
      filter: parseFilter(input.filter),
      sort: parseSort(input.sort),
    })
    if (!queryParse.success) {
      invalid('BOARD query could not be validated against the Board Query contract.')
    }

    const runPage = async (limit: number) => {
      input.signal?.throwIfAborted()
      let result: BoardQueryResultResponse
      try {
        result = await this.queries.runQuery({
          tenantId: input.tenantId,
          principal,
          query: queryParse.data,
          page: { limit, cursor: input.cursor ?? null },
          ...(limit === input.count ? {} : { cursorPageSize: input.count }),
        })
      } catch (error) {
        if (error instanceof BoardQueryCursorError) {
          const reason =
            error.code === 'CURSOR_EXPIRED'
              ? 'expired'
              : error.code === 'QUERY_SNAPSHOT_STALE'
                ? 'revision_changed'
                : 'malformed'
          throw readCursorStaleError('board_cursor', reason)
        }
        if (error instanceof BoardQueryCompileError) {
          if (error.code === 'entity_type_not_supported') notFound()
          invalid('BOARD query references a field, filter or sort this Board Query cannot serve.')
        }
        if (isBoardQueryUnavailableError(error)) {
          invalid(
            'Board Query storage is unavailable. This is not evidence that the Board has no records.'
          )
        }
        throw error
      }

      if (!result.storage_present) {
        invalid(
          'Board Query storage is unavailable. This is not evidence that the Board has no records.'
        )
      }
      if (result.has_more && !result.next_cursor) {
        invalid(
          'Board Query reported more records without a continuation cursor; this page is incomplete.'
        )
      }

      return result
    }

    const projectRows = (rows: BoardQueryResultResponse['rows']): Record<string, unknown>[] => rows.map((row) => ({
      ...row,
      ...(typeId
        ? typeof ('record_id' in row?row.record_id:row.id) === 'string' && String('record_id' in row?row.record_id:row.id).length > 0
          ? { ref: `custom_entity_record:${'record_id' in row?row.record_id:row.id}`, entity: 'custom_entity_record' }
          : invalid('Record type query returned no record identity; the row cannot be cited safely.')
        : sourceForRecord(board!.id, row, nativeObjectType)),
      board_id: board?.id ?? null,
      entity_type_key: entityTypeKey,
    }))
    const enrich = (rows: Record<string, unknown>[]) =>
      customType && this.values
        ? readCustomRecordValues({ reader: this.values, tenantId: input.tenantId,
            userId: input.userId, boardId: board?.id ?? null, type: customType, rows })
        : rows

    const closedTasks = nativeObjectType === 'task' ? await this.closedTasksNote(input.tenantId) : []
    const response = (
      result: BoardQueryResultResponse,
      records: Record<string, unknown>[],
      token = result.next_cursor,
      hasMore = result.has_more
    ) => {
      const continued = input.cursor !== undefined
      const total = result.metrics?.global.population_count
      const limitations = [
        ...closedTasks,
        ...(customType ? [this.values
          ? 'Custom object-scoped record fields include human display values, original typed values and format config, plus record_version. Each field carries changed_at, the time its stored value last changed (null when unknown); the record\'s changed_at is the latest of them. The title has no changed_at. Board-local values are not included. Relation titles are authorized visible targets only; unresolved labels remain unknown, never display an id as a name.'
          : 'Custom record value reader is unavailable; field values and record_version were not read.'] : []),
        ...(typeId ? [total !== null && total !== undefined
          ? `Exact matching record total before pagination: ${total}.`
          : 'The matching record total is unavailable; do not infer a total from this page.'] : []),
        'The Board Query applied the requested filter and sort. Its first row does not by itself prove that the sort field matches the question or that it is a population-wide extremum.',
        ...(hasMore
          ? [
              'More matching Board records remain. Continue with board_cursor before treating this as a complete list.',
            ]
          : continued
            ? ['This is a terminal continuation page; earlier pages are not included in this result.']
            : []),
        ...(result.metrics
          ? [
              'Board metrics are set-level aggregates over the full filtered population, independent of this returned row page.',
            ]
          : []),
      ]

      const read = buildReadAdapterResult({
        records,
        sourceRefs: records.map((row) => String(row.ref)),
        examinedCount: records.length + (hasMore ? 1 : 0),
        hasMore,
        predicateExhausted: !hasMore && !continued,
        negativeClaimsAllowed: !hasMore && !continued,
        limitations,
        authority: authority(),
        queryShape: BOARD_READ_QUERY_SHAPE,
        answerContract: input.answerContract,
        continuation: { supported: true, token },
      })
      if (typeId && typeof total === 'string' && /^\d+$/.test(total) && Number.isSafeInteger(Number(total))) {
        read.meta.coverage.total_count = Number(total)
      }
      return read
    }

    const first = await runPage(input.count)
    const firstRows = projectRows(first.rows)
    const records = await enrich(firstRows)
    const fullPage = response(first, records)
    const fits = input.resultFits
    if (!fits || fits(fullPage) || records.length <= 1) return fullPage

    // For nonempty prefixes with has_more fixed, the byte projection only grows as rows are
    // appended. An empty token gives a lower bound before the canonical reread can sign one.
    let low = 0
    let high = records.length - 1
    while (low < high) {
      input.signal?.throwIfAborted()
      const size = Math.floor((low + high + 1) / 2)
      if (fits(response(first, records.slice(0, size), '', true))) low = size
      else high = size - 1
    }

    for (let limit = Math.max(1, low); ; limit--) {
      const prefix = records.slice(0, limit)
      const smaller = await runPage(limit)
      const rows = projectRows(smaller.rows)
      const enriched = isDeepStrictEqual(rows, firstRows.slice(0, limit)) ? prefix : await enrich(rows)
      const page = response(smaller, enriched)
      // A single oversized record remains subject to the Broker's explicit byte-limit handling.
      if (fits(page) || limit === 1) return page
    }
  }
}
