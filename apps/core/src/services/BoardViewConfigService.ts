import { randomUUID } from 'node:crypto'

import {
  BoardViewConfigSchema,
  BoardViewInvalidReadSchema,
  BoardViewReadSchema,
  type BoardViewCreate,
  type BoardViewConfig,
  type BoardViewFieldRef,
  type BoardViewRead,
  type BoardViewListEntry,
  type BoardViewPatch,
  type BoardViewRevision,
  type BoardViewSave,
  type BoardQueryFilter,
  boardFieldValueColumns,
} from '@sara/contracts'
import { type Kysely, sql, type Transaction } from 'kysely'

import { type Database, getDatabase } from '../config/database'
import { OperationError } from '../utils/errors'
import { boardService, type BoardTransactionIdentity } from './BoardService'
import { BOARD_NATIVE_ENTITY_ADAPTERS_V1 } from './BoardNativeEntityAdapters'
import { BOARD_QUERY_GROUPABLE_NATIVE_TEXT_COLUMNS_V1 } from './BoardQueryCompiler'
import { boardQueryService, type BoardQueryPrincipalContext } from './BoardQueryService'
import { boardEntityFieldCapabilities } from './EntitySchemaService'

const BOARD_VIEW_UNNAMED = 'Saved view'

type TenantRole = 'admin' | 'user' | 'viewer' | 'platform_admin'

export interface BoardViewPrincipalContext {
  /** Authenticated server subject. Client payloads never supply this value. */
  readonly id: string
  readonly tenantRole: TenantRole
  readonly isPlatformAdmin: boolean
}

export interface BoardViewServiceContext {
  readonly tenantId: string
  readonly principal: BoardViewPrincipalContext
}

export interface ListBoardViewsInput extends BoardViewServiceContext {
  readonly boardId: string
  readonly principal: BoardQueryPrincipalContext
  /** Existing request log; repair metadata never contains stored filter values. */
  readonly logRepair?: (details: Record<string, unknown>) => void
}

export interface CreateBoardViewInput extends BoardViewServiceContext {
  readonly boardId: string
  readonly view: BoardViewCreate
}

/** Stable identity supplied only by a caller-owned portable-manifest transaction. */
export interface ManifestBoardViewIdentity {
  readonly key: string
  readonly name: string
}

interface BoardViewTarget extends BoardViewServiceContext {
  readonly boardId: string
  readonly viewId: string
}

export interface SaveBoardViewInput extends BoardViewTarget {
  readonly view: BoardViewSave
}

export interface PatchBoardViewInput extends BoardViewTarget {
  readonly view: BoardViewPatch
}

export interface ArchiveBoardViewInput extends BoardViewTarget {
  readonly expectedVersion: BoardViewRevision
}

export type SetDefaultBoardViewInput = BoardViewTarget

type BoardAccessDependency = Pick<typeof boardService, 'get' | 'getForShareWithinTransaction'>

interface StoredBoardViewConfig {
  readonly id: string
  readonly tenant_id: string
  readonly board_id: string
  readonly key: string
  readonly name: string
  readonly view_type: string
  readonly config_json: unknown
  readonly config_revision: string | number | bigint
  readonly visibility: string
  readonly owner_user_id: string | null
  readonly is_default: boolean
}

function isDatabaseError(error: unknown, code: string): boolean {
  return Boolean(error && typeof error === 'object' && (error as { code?: unknown }).code === code)
}

/** Canonical Core owner for BRD5 saved-view visibility, policy and optimistic concurrency. */
export class BoardViewConfigService {
  constructor(
    private readonly db: Kysely<Database> = getDatabase(),
    private readonly boards: BoardAccessDependency = boardService,
    private readonly queries: Pick<typeof boardQueryService, 'countSavedTaskViews'> = boardQueryService
  ) {}

  private isSharedViewAdministrator(principal: BoardViewPrincipalContext): boolean {
    return principal.tenantRole === 'admin' || principal.isPlatformAdmin
  }

  private async assertBoardAccess(tenantId: string, boardId: string): Promise<void> {
    const board = await this.boards.get(boardId, tenantId)
    if (!board) throw new OperationError('Board not found', 'NOT_FOUND', 404)
  }

  /**
   * The caller-transaction form of the same access check: a Board is visible only when it is
   * active and owned by the authenticated tenant. This is the existence predicate used by
   * `BoardService.get`; evaluating it through the supplied transaction also permits a Board
   * created earlier in that transaction to be used without bypassing tenant or archive fences.
   */
  private async assertBoardAccessWithinTransaction(
    transaction: Transaction<Database>,
    tenantId: string,
    boardId: string
  ): Promise<BoardTransactionIdentity> {
    const board = await this.boards.getForShareWithinTransaction(transaction, boardId, tenantId)
    if (!board) throw new OperationError('Board not found', 'NOT_FOUND', 404)
    return board
  }

  private assertBoardBinding(boardId: string, inputBoardId: string): void {
    if (boardId !== inputBoardId) {
      throw new OperationError(
        'The view board_id must equal the Board id in the URL.',
        'VALIDATION_ERROR',
        400
      )
    }
  }

  private assertSupportedOrderMode(key: string, config: BoardViewCreate['config']): void {
    const isLegacy = key === 'legacy-kanban'
    if (
      isLegacy
        ? config.view_type !== 'kanban' || config.order_mode !== 'manual'
        : config.order_mode !== 'sorted'
    ) {
      throw new OperationError(
        isLegacy
          ? 'The legacy Kanban view must preserve its Kanban type and manual ordering.'
          : 'Custom saved views support query-sorted ordering only.',
        'VALIDATION_ERROR',
        400
      )
    }
  }

  /** Validate portable keys against one locked, tenant-owned Board schema before persisting. */
  private async assertConfigSchema(
    transaction: Transaction<Database>,
    tenantId: string,
    boardId: string,
    config: BoardViewConfig,
    key = 'custom',
    activeBoard?: BoardTransactionIdentity
  ): Promise<void> {
    const invalid = (): never => {
      throw new OperationError(
        'A saved view field or schema reference is unavailable for this Board.',
        'VALIDATION_ERROR',
        400
      )
    }
    if (
      !BoardViewConfigSchema.safeParse(config).success ||
      config.config_version !== 1 ||
      config.query.scope.board_id !== boardId
    )
      invalid()

    // Shared locks hold the Board binding, referenced fields and schema revision through the
    // view write. Field locks precede the entity lock, matching EntitySchemaService.updateField
    // and archiveField; those writers lock a field before bumping the owning schema version.
    // Read the expected revision before fields as well: createField can insert a new field before
    // the final entity lock, and a caller must not predict that newer revision.
    const board =
      activeBoard ??
      (await transaction
        .selectFrom('task_board')
        .select(['id', 'primary_entity_type_id'])
        .where('tenant_id', '=', tenantId)
        .where('id', '=', boardId)
        .where('archived_at', 'is', null)
        .forShare()
        .executeTakeFirst())
    if (!board || board.id !== boardId) return invalid()

    const entityIdentity = await transaction
      .selectFrom('entity_type_definition')
      .select(['id', 'schema_version'])
      .where('tenant_id', '=', tenantId)
      .where('key', '=', config.query.scope.entity_type_key)
      .where('status', '=', 'active')
      .executeTakeFirst()
    // The migration seeds fieldless legacy-kanban with schema_version=1 for every existing Board.
    // It remains usable after unrelated Task schema edits because it resolves no portable fields.
    const fieldlessLegacy =
      key === 'legacy-kanban' &&
      config.view_type === 'kanban' &&
      config.order_mode === 'manual' &&
      config.query.filter === null &&
      config.query.sort.length === 0 &&
      config.grouping === null &&
      config.metrics.length === 0 &&
      config.visible_fields.length === 0 &&
      config.card_fields.length === 0 &&
      config.column_layout.length === 0
    if (
      !entityIdentity ||
      (!fieldlessLegacy && entityIdentity.schema_version !== config.schema_version)
    )
      return invalid()
    const initialSchemaVersion = entityIdentity.schema_version

    const definitions = await transaction
      .selectFrom('entity_field_definition')
      .select([
        'id',
        'key',
        'field_type',
        'scope',
        'board_id',
        'is_system',
        'native_column',
        'archived_at',
        'retired_in_schema_version',
      ])
      .where('tenant_id', '=', tenantId)
      .where('entity_type_id', '=', entityIdentity.id)
      .forShare()
      .execute()
    const entity = await transaction
      .selectFrom('entity_type_definition')
      .select([
        'id',
        'key',
        'schema_version',
        'entity_kind',
        'backing_type',
        'backing_object_type',
        'title_field_id',
        'archived_at',
      ])
      .where('tenant_id', '=', tenantId)
      .where('id', '=', entityIdentity.id)
      .where('status', '=', 'active')
      .forShare()
      .executeTakeFirst()
    if (
      !entity ||
      entity.archived_at !== null ||
      entity.key !== config.query.scope.entity_type_key ||
      entity.schema_version !== initialSchemaVersion ||
      (board.primary_entity_type_id === null
        ? entity.key !== 'task'
        : board.primary_entity_type_id !== entity.id)
    )
      return invalid()

    const native = BOARD_NATIVE_ENTITY_ADAPTERS_V1.find(
      (adapter) =>
        adapter.entity_type_key === entity.key && adapter.object_type === entity.backing_object_type
    )
    if (
      entity.key === 'task'
        ? entity.entity_kind !== 'system' || entity.backing_type !== 'native_table' || !native
        : entity.entity_kind !== 'custom' || entity.backing_type !== 'generic_record'
    )
      invalid()
    if (entity.entity_kind === 'custom') {
      const title = definitions.find((field) => field.id === entity.title_field_id)
      if (
        !title ||
        title.field_type !== 'text' ||
        title.scope !== 'object' ||
        title.board_id !== null ||
        title.is_system ||
        title.native_column !== null ||
        !boardEntityFieldCapabilities('read_only', title).readable
      )
        invalid()
    }
    const check = (key: string, type: string, queryField: boolean, groupField = false): void => {
      const candidates = definitions.filter(
        (field) =>
          field.key === key &&
          boardEntityFieldCapabilities('read_only', field).readable &&
          (field.scope === 'object'
            ? field.board_id === null
            : !queryField && field.board_id === boardId)
      )
      // The portable ref has no scope discriminator. If an object and a Board-local field share
      // a key, accepting either would make the saved layout ambiguous after a schema edit.
      if (candidates.length !== 1) invalid()
      const field = candidates[0]
      if (field.field_type !== type) invalid()
      // A custom record may be grouped by its own Board's option-backed membership field.
      // Other custom membership references remain unavailable in portable view configs.
      const customMembershipSelectGroup =
        entity.entity_kind === 'custom' &&
        groupField &&
        field.scope === 'board_membership' &&
        field.board_id === boardId &&
        field.field_type === 'select'
      if (
        entity.entity_kind === 'custom' &&
        field.scope !== 'object' &&
        !customMembershipSelectGroup
      )
        invalid()
      if (entity.key === 'task' && field.is_system) {
        const descriptor =
          native?.native_fields.find((candidate) => candidate.key === key) ??
          native?.query_fields?.find((candidate) => candidate.key === key)
        if (
          !descriptor ||
          descriptor.field_type !== type ||
          descriptor.native_column !== field.native_column
        )
          invalid()
      } else if (field.is_system || field.native_column !== null) invalid()
      if (groupField && boardFieldValueColumns(field.field_type).includes('value_text')) {
        const boundedNativeText =
          field.is_system &&
          BOARD_QUERY_GROUPABLE_NATIVE_TEXT_COLUMNS_V1[entity.key]?.includes(
            field.native_column ?? ''
          ) === true
        if (!boundedNativeText) invalid()
      }
    }
    const walk = (filter: BoardQueryFilter | null): void => {
      if (filter === null) return
      if (filter.kind === 'group') filter.filters.forEach(walk)
      else if (filter.kind === 'not') walk(filter.filter)
      else check(filter.field_key, filter.field_type, true)
    }
    walk(config.query.filter)
    config.query.sort.forEach((sort) => check(sort.field_key, sort.field_type, true))
    if (config.grouping) {
      check(config.grouping.group_by.field_key, config.grouping.group_by.field_type, false, true)
      if (config.grouping.subgroup_by) {
        check(
          config.grouping.subgroup_by.field_key,
          config.grouping.subgroup_by.field_type,
          false,
          true
        )
      }
    }
    config.metrics.forEach((metric) => {
      if (metric.field) check(metric.field.field_key, metric.field.field_type, false)
      walk(metric.filter)
    })
    if (config.date_view?.kind === 'calendar') {
      check(config.date_view.date_field.field_key, config.date_view.date_field.field_type, false)
    } else if (config.date_view?.kind === 'timeline') {
      check(config.date_view.start_field.field_key, config.date_view.start_field.field_type, false)
      check(config.date_view.end_field.field_key, config.date_view.end_field.field_type, false)
    }
    config.visible_fields.forEach((field) => check(field.field_key, field.field_type, false))
    config.card_fields.forEach((field) => check(field.field_key, field.field_type, false))
    config.column_layout.forEach((column) =>
      check(column.field.field_key, column.field.field_type, false)
    )
  }

  /**
   * Shared read projection for lists and moves. Portable keys rebind to the current readable
   * field; removed fields are dropped from the projection, never written during a GET.
   */
  async computeCurrentDefault(
    transaction: Transaction<Database>,
    row: Pick<
      StoredBoardViewConfig,
      'tenant_id' | 'board_id' | 'id' | 'key' | 'view_type' | 'config_revision'
    >,
    config: BoardViewConfig,
    logRepair?: ListBoardViewsInput['logRepair']
  ): Promise<BoardViewConfig | null> {
    if (row.view_type !== config.view_type || config.config_version !== 1 ||
        config.query.scope.board_id !== row.board_id) return null
    const entity = await transaction
      .selectFrom('entity_type_definition')
      .select(['id', 'schema_version', 'entity_kind'])
      .where('tenant_id', '=', row.tenant_id)
      .where('key', '=', config.query.scope.entity_type_key)
      .where('status', '=', 'active')
      .executeTakeFirst()
    if (!entity || entity.schema_version < config.schema_version) return null

    const definitions = await transaction
      .selectFrom('entity_field_definition')
      .select([
        'key', 'field_type', 'scope', 'board_id', 'is_system', 'archived_at',
        'retired_in_schema_version',
      ])
      .where('tenant_id', '=', row.tenant_id)
      .where('entity_type_id', '=', entity.id)
      .forShare()
      .execute()
    const dropped = new Set<string>()
    let ambiguous = false
    const live = (ref: BoardViewFieldRef, queryField = false, groupField = false): boolean => {
      const candidates = definitions.filter((field) => field.key === ref.field_key &&
        boardEntityFieldCapabilities('read_only', field).readable &&
        (field.scope === 'object' ? field.board_id === null : !queryField && field.board_id === row.board_id))
      // A portable ref cannot identify which of two scopes the user meant. Do not guess or
      // silently broaden that configuration by dropping an ambiguous reference.
      if (candidates.length > 1) ambiguous = true
      const field = candidates.length === 1 ? candidates[0] : null
      const customMembershipGroup = groupField && field?.scope === 'board_membership' &&
        field.field_type === 'select' && field.board_id === row.board_id
      const valid = Boolean(field && field.field_type === ref.field_type &&
        (entity.entity_kind !== 'custom' || field.scope === 'object' || customMembershipGroup))
      if (!valid) dropped.add(ref.field_key)
      return valid
    }
    const filter = (value: BoardQueryFilter | null): BoardQueryFilter | null => {
      if (value === null) return null
      if (value.kind === 'condition') return live(value, true) ? value : null
      if (value.kind === 'not') {
        const child = filter(value.filter)
        return child ? { ...value, filter: child } : null
      }
      const children = value.filters.flatMap((child) => {
        const projected = filter(child)
        return projected ? [projected] : []
      })
      return children.length ? { ...value, filters: children } : null
    }
    const metrics = config.metrics.flatMap((metric) => {
      if (metric.field && !live(metric.field)) return []
      return [{ ...metric, filter: filter(metric.filter) }]
    })
    let grouping = config.grouping && live(config.grouping.group_by, false, true)
      ? { ...config.grouping,
          subgroup_by: config.grouping.subgroup_by && live(config.grouping.subgroup_by, false, true)
            ? config.grouping.subgroup_by : null }
      : null
    if (grouping?.group_order === 'metric' &&
        !metrics.some((metric) => metric.key === grouping?.group_metric_key)) {
      grouping = { ...grouping, group_order: 'option', group_metric_key: null }
    }
    const dateView = config.date_view
    const dateLive = !dateView || (dateView.kind === 'calendar'
      ? live(dateView.date_field)
      : [live(dateView.start_field), live(dateView.end_field)].every(Boolean))
    const computed: BoardViewConfig = {
      ...config,
      schema_version: entity.schema_version,
      query: { ...config.query, filter: filter(config.query.filter),
        sort: config.query.sort.filter((sort) => live(sort, true)) },
      grouping,
      metrics,
      visible_fields: config.visible_fields.filter((field) => live(field)),
      card_fields: config.card_fields.filter((field) => live(field)),
      column_layout: config.column_layout.filter((column) => live(column.field)),
      hidden_group_keys: config.grouping && (!grouping ||
        (config.grouping.subgroup_by && !grouping.subgroup_by)) ? [] : config.hidden_group_keys,
      // A date canvas without its date field has no usable projection. Keep the same saved
      // query and visible fields in the existing table view instead of inventing another date.
      ...(!dateLive ? { view_type: 'table', date_view: undefined } : {}),
    }
    if (ambiguous) return null
    try {
      // Recheck tenant, Board binding, native adapters, field locks and revision after resolving.
      await this.assertConfigSchema(transaction, row.tenant_id, row.board_id, computed, row.key)
      logRepair?.({
        event: 'board_saved_view_schema_repaired', tenant_id: row.tenant_id,
        board_id: row.board_id, view_id: row.id, view_revision: String(row.config_revision),
        previous_schema_version: config.schema_version, schema_version: computed.schema_version,
        dropped_field_keys: [...dropped], dropped_field_count: dropped.size, projection_only: true,
      })
      return computed
    } catch (error) {
      if (error instanceof OperationError && error.code === 'VALIDATION_ERROR') return null
      throw error
    }
  }

  private mapRow(row: StoredBoardViewConfig): BoardViewRead {
    const config = BoardViewConfigSchema.safeParse(row.config_json)
    if (!config.success || config.data.view_type !== row.view_type) {
      throw new OperationError(
        'Stored Board view configuration is invalid.',
        'BOARD_VIEW_CONFIG_INVALID',
        500
      )
    }
    return BoardViewReadSchema.parse({
      id: row.id,
      board_id: row.board_id,
      name: row.name === BOARD_VIEW_UNNAMED ? null : row.name,
      owner_user_id: row.owner_user_id,
      visibility: row.visibility,
      is_default: row.is_default,
      version: String(row.config_revision),
      config: config.data,
    })
  }

  private invalidRow(
    row: StoredBoardViewConfig,
    invalid_reason: 'stale_schema' | 'unsupported_config'
  ): BoardViewListEntry {
    return BoardViewInvalidReadSchema.parse({
      id: row.id,
      board_id: row.board_id,
      name: row.name === BOARD_VIEW_UNNAMED ? null : row.name,
      owner_user_id: row.owner_user_id,
      visibility: row.visibility,
      is_default: row.is_default,
      version: String(row.config_revision),
      config: null,
      invalid_reason,
    })
  }

  private readStoredView(row: StoredBoardViewConfig): BoardViewListEntry {
    const parsed = BoardViewConfigSchema.safeParse(row.config_json)
    if (
      !parsed.success ||
      parsed.data.view_type !== row.view_type ||
      parsed.data.config_version !== 1
    ) {
      return this.invalidRow(row, 'unsupported_config')
    }
    return this.mapRow(row)
  }

  private translateStorageError(error: unknown): never {
    if (error instanceof OperationError) throw error
    if (isDatabaseError(error, '42P01')) {
      throw new OperationError('Board view storage is unavailable.', 'BOARD_VIEW_UNAVAILABLE', 503)
    }
    if (
      isDatabaseError(error, '23505') ||
      isDatabaseError(error, '40001') ||
      isDatabaseError(error, '40P01')
    ) {
      throw new OperationError(
        'The Board view changed concurrently; reload it before saving again.',
        'BOARD_VIEW_VERSION_CONFLICT',
        409
      )
    }
    throw error
  }

  async listViews(input: ListBoardViewsInput): Promise<BoardViewListEntry[]> {
    try {
      await this.assertBoardAccess(input.tenantId, input.boardId)
      return await this.db.transaction().execute(async (transaction) => {
        const visible = await transaction
          .selectFrom('board_view_config')
          .select([
            'id',
            'tenant_id',
            'board_id',
            'key',
            'name',
            'view_type',
            'config_json',
            'config_revision',
            'visibility',
            'owner_user_id',
            'is_default',
          ])
          .where('tenant_id', '=', input.tenantId)
          .where('board_id', '=', input.boardId)
          .where('archived_at', 'is', null)
          .where((expression) =>
            expression.or([
              expression('visibility', '=', 'shared'),
              expression.and([
                expression('visibility', '=', 'private'),
                expression('owner_user_id', '=', input.principal.id),
              ]),
            ])
          )
          .orderBy('is_default', 'desc')
          .orderBy('updated_at', 'desc')
          .orderBy('id', 'asc')
          .execute()
        const views: BoardViewListEntry[] = []
        for (const row of visible) {
          const view = this.readStoredView(row)
          if (view.config === null) {
            views.push(view)
            continue
          }
          try {
            await this.assertConfigSchema(
              transaction,
              input.tenantId,
              input.boardId,
              view.config,
              row.key
            )
          } catch (error) {
            if (error instanceof OperationError && error.code === 'VALIDATION_ERROR') {
              const computed = await this.computeCurrentDefault(transaction, row, view.config, input.logRepair)
              views.push(computed
                ? { ...view, config: computed }
                : this.invalidRow(row, 'stale_schema'))
              continue
            }
            throw error
          }
          views.push(view)
        }
        const taskViews = views.flatMap(({ id, config }) =>
          config?.query.scope.entity_type_key === 'task' ? [{ id, query: config.query }] : []
        )
        if (taskViews.length === 0) return views
        const counts = await this.queries.countSavedTaskViews(transaction, {
          tenantId: input.tenantId,
          principal: input.principal,
          views: taskViews,
        })
        return views.map((view) => {
          const result_count = counts.get(view.id)
          return view.config !== null && result_count !== undefined
            ? { ...view, result_count }
            : view
        })
      })
    } catch (error) {
      return this.translateStorageError(error)
    }
  }

  async createView(input: CreateBoardViewInput): Promise<BoardViewRead> {
    try {
      return await this.db
        .transaction()
        .execute((transaction) => this.createViewWithinTransaction(transaction, input))
    } catch (error) {
      return this.translateStorageError(error)
    }
  }

  /** Create a saved view through the caller's transaction and the normal Board/schema fences. */
  async createViewWithinTransaction(
    transaction: Transaction<Database>,
    input: CreateBoardViewInput,
    manifestIdentity?: ManifestBoardViewIdentity
  ): Promise<BoardViewRead> {
    this.assertBoardBinding(input.boardId, input.view.board_id)
    const board = await this.assertBoardAccessWithinTransaction(
      transaction,
      input.tenantId,
      input.boardId
    )
    this.assertSupportedOrderMode('custom', input.view.config)
    if (input.view.visibility === 'shared' && !this.isSharedViewAdministrator(input.principal)) {
      throw new OperationError(
        'Only a tenant or platform administrator may create a shared Board view.',
        'FORBIDDEN',
        403
      )
    }
    await this.assertConfigSchema(
      transaction,
      input.tenantId,
      input.boardId,
      input.view.config,
      'custom',
      board
    )

    const id = randomUUID()
    const row = await transaction
      .insertInto('board_view_config')
      .values({
        id,
        tenant_id: input.tenantId,
        board_id: input.boardId,
        key: manifestIdentity?.key ?? `saved-${id}`,
        name: manifestIdentity?.name ?? input.view.name ?? BOARD_VIEW_UNNAMED,
        view_type: input.view.config.view_type,
        config_json: input.view.config,
        config_revision: 1n,
        visibility: input.view.visibility,
        owner_user_id: input.view.visibility === 'private' ? input.principal.id : null,
        is_default: false,
        archived_at: null,
      })
      .returning([
        'id',
        'tenant_id',
        'board_id',
        'key',
        'name',
        'view_type',
        'config_json',
        'config_revision',
        'visibility',
        'owner_user_id',
        'is_default',
      ])
      .executeTakeFirstOrThrow()
    return this.mapRow(row)
  }

  async saveView(input: SaveBoardViewInput): Promise<BoardViewRead> {
    try {
      this.assertBoardBinding(input.boardId, input.view.board_id)
      await this.assertBoardAccess(input.tenantId, input.boardId)
      const existing = await this.db
        .selectFrom('board_view_config')
        .select(['id', 'key', 'name', 'visibility', 'owner_user_id'])
        .where('tenant_id', '=', input.tenantId)
        .where('board_id', '=', input.boardId)
        .where('id', '=', input.viewId)
        .where('archived_at', 'is', null)
        .executeTakeFirst()

      if (!existing) throw new OperationError('Board view not found', 'NOT_FOUND', 404)
      if (existing.visibility === 'private') {
        if (existing.owner_user_id !== input.principal.id) {
          throw new OperationError('Board view not found', 'NOT_FOUND', 404)
        }
      } else if (!this.isSharedViewAdministrator(input.principal)) {
        throw new OperationError(
          'Only a tenant or platform administrator may update a shared Board view.',
          'FORBIDDEN',
          403
        )
      }
      this.assertSupportedOrderMode(existing.key, input.view.config)

      const updated = await this.db.transaction().execute(async (transaction) => {
        await this.assertConfigSchema(
          transaction,
          input.tenantId,
          input.boardId,
          input.view.config,
          existing.key
        )
        return transaction
          .updateTable('board_view_config')
          .set({
            view_type: input.view.config.view_type,
            config_json: input.view.config,
            config_revision: sql<string>`config_revision + 1`,
          })
          .where('tenant_id', '=', input.tenantId)
          .where('board_id', '=', input.boardId)
          .where('id', '=', input.viewId)
          .where('archived_at', 'is', null)
          .where('visibility', '=', existing.visibility)
          .where(
            'owner_user_id',
            existing.visibility === 'private' ? '=' : 'is',
            existing.owner_user_id
          )
          .where('config_revision', '=', input.view.expected_version)
          .returning([
            'id',
            'tenant_id',
            'board_id',
            'key',
            'name',
            'view_type',
            'config_json',
            'config_revision',
            'visibility',
            'owner_user_id',
            'is_default',
          ])
          .executeTakeFirst()
      })

      if (!updated) {
        throw new OperationError(
          'The Board view changed concurrently; reload it before saving again.',
          'BOARD_VIEW_VERSION_CONFLICT',
          409
        )
      }
      return this.mapRow(updated)
    } catch (error) {
      return this.translateStorageError(error)
    }
  }

  private async lockWritableView(transaction: Transaction<Database>, input: BoardViewTarget) {
    await this.assertBoardAccessWithinTransaction(transaction, input.tenantId, input.boardId)
    const existing = await transaction
      .selectFrom('board_view_config')
      .select(['id', 'key', 'name', 'visibility', 'owner_user_id'])
      .where('tenant_id', '=', input.tenantId)
      .where('board_id', '=', input.boardId)
      .where('id', '=', input.viewId)
      .where('archived_at', 'is', null)
      .forUpdate()
      .executeTakeFirst()
    if (
      !existing ||
      (existing.visibility === 'private' && existing.owner_user_id !== input.principal.id)
    ) {
      throw new OperationError('Board view not found', 'NOT_FOUND', 404)
    }
    if (existing.visibility === 'shared' && !this.isSharedViewAdministrator(input.principal)) {
      throw new OperationError(
        'Only a tenant or platform administrator may update a shared Board view.',
        'FORBIDDEN',
        403
      )
    }
    return existing
  }

  async patchView(input: PatchBoardViewInput): Promise<BoardViewListEntry> {
    try {
      this.assertBoardBinding(input.boardId, input.view.board_id)
      return await this.db.transaction().execute(async (transaction) => {
        const existing = await this.lockWritableView(transaction, input)
        const { name, visibility } = input.view
        if (visibility === 'shared' && !this.isSharedViewAdministrator(input.principal)) {
          throw new OperationError(
            'Only a tenant or platform administrator may share a Board view.',
            'FORBIDDEN',
            403
          )
        }
        const changesVisibility = visibility !== undefined && visibility !== existing.visibility
        if (changesVisibility && existing.key === 'legacy-kanban') {
          throw new OperationError(
            'The system Board view must remain shared.',
            'BOARD_VIEW_SYSTEM_VIEW',
            409
          )
        }
        const updated = await transaction
          .updateTable('board_view_config')
          .set({
            ...(name !== undefined ? { name: name || BOARD_VIEW_UNNAMED } : {}),
            ...(changesVisibility
              ? {
                  visibility,
                  owner_user_id: visibility === 'shared' ? null : input.principal.id,
                  is_default: false,
                }
              : {}),
            config_revision: sql<string>`config_revision + 1`,
          })
          .where('tenant_id', '=', input.tenantId)
          .where('board_id', '=', input.boardId)
          .where('id', '=', input.viewId)
          .where('archived_at', 'is', null)
          .where('config_revision', '=', input.view.expected_version)
          .returning([
            'id',
            'tenant_id',
            'board_id',
            'key',
            'name',
            'view_type',
            'config_json',
            'config_revision',
            'visibility',
            'owner_user_id',
            'is_default',
          ])
          .executeTakeFirst()
        if (!updated) {
          throw new OperationError(
            'The Board view changed concurrently; reload it before saving again.',
            'BOARD_VIEW_VERSION_CONFLICT',
            409
          )
        }
        return this.readStoredView(updated)
      })
    } catch (error) {
      return this.translateStorageError(error)
    }
  }

  async archiveView(input: ArchiveBoardViewInput): Promise<{ id: string; archived_at: Date }> {
    try {
      return await this.db.transaction().execute(async (transaction) => {
        const existing = await this.lockWritableView(transaction, input)
        if (existing.key === 'legacy-kanban') {
          throw new OperationError(
            'The system Board view cannot be archived.',
            'BOARD_VIEW_SYSTEM_VIEW',
            409
          )
        }
        const updated = await transaction
          .updateTable('board_view_config')
          .set({
            archived_at: sql<Date>`now()`,
            is_default: false,
            config_revision: sql<string>`config_revision + 1`,
          })
          .where('tenant_id', '=', input.tenantId)
          .where('board_id', '=', input.boardId)
          .where('id', '=', input.viewId)
          .where('archived_at', 'is', null)
          .where('config_revision', '=', input.expectedVersion)
          .returning(['id', 'name', sql<Date>`archived_at`.as('archived_at')])
          .executeTakeFirst()
        if (!updated) {
          throw new OperationError(
            'The Board view changed concurrently; reload it before saving again.',
            'BOARD_VIEW_VERSION_CONFLICT',
            409
          )
        }
        return { id: updated.id, archived_at: updated.archived_at }
      })
    } catch (error) {
      return this.translateStorageError(error)
    }
  }

  async setDefault(input: SetDefaultBoardViewInput): Promise<BoardViewRead> {
    try {
      await this.assertBoardAccess(input.tenantId, input.boardId)

      return await this.db.transaction().execute(async (transaction) => {
        const targetIdentity = await transaction
          .selectFrom('board_view_config')
          .select(['id', 'name', 'visibility', 'owner_user_id'])
          .where('tenant_id', '=', input.tenantId)
          .where('board_id', '=', input.boardId)
          .where('id', '=', input.viewId)
          .where('archived_at', 'is', null)
          .executeTakeFirst()
        if (
          !targetIdentity ||
          (targetIdentity.visibility === 'private' &&
            targetIdentity.owner_user_id !== input.principal.id)
        ) {
          throw new OperationError('Board view not found', 'NOT_FOUND', 404)
        }
        if (
          targetIdentity.visibility === 'shared' &&
          !this.isSharedViewAdministrator(input.principal)
        ) {
          throw new OperationError(
            'Only a tenant or platform administrator may set the shared default Board view.',
            'FORBIDDEN',
            403
          )
        }
        const scopedViews = await transaction
          .selectFrom('board_view_config')
          .select([
            'id',
            'tenant_id',
            'board_id',
            'key',
            'name',
            'view_type',
            'config_json',
            'config_revision',
            'visibility',
            'owner_user_id',
            'is_default',
          ])
          .where('tenant_id', '=', input.tenantId)
          .where('board_id', '=', input.boardId)
          .where('visibility', '=', targetIdentity.visibility)
          .where(
            'owner_user_id',
            targetIdentity.visibility === 'shared' ? 'is' : '=',
            targetIdentity.owner_user_id
          )
          .where('archived_at', 'is', null)
          .orderBy('id', 'asc')
          .forUpdate()
          .execute()
        const target = scopedViews.find((view) => view.id === input.viewId)
        if (!target) throw new OperationError('Board view not found', 'NOT_FOUND', 404)
        const targetConfig = BoardViewConfigSchema.safeParse(target.config_json)
        if (
          !targetConfig.success ||
          targetConfig.data.view_type !== target.view_type ||
          targetConfig.data.config_version !== 1
        ) {
          throw new OperationError(
            'The saved Board view configuration version is unsupported.',
            'BOARD_VIEW_UNSUPPORTED_CONFIG',
            409
          )
        }
        const targetRead = this.mapRow(target)
        try {
          await this.assertConfigSchema(
            transaction,
            input.tenantId,
            input.boardId,
            targetRead.config,
            target.key
          )
        } catch (error) {
          if (error instanceof OperationError && error.code === 'VALIDATION_ERROR') {
            throw new OperationError(
              'The saved Board view references a retired or unavailable schema field.',
              'BOARD_VIEW_STALE_SCHEMA',
              409
            )
          }
          throw error
        }
        if (target.is_default) return this.mapRow(target)

        const currentDefault = scopedViews.find((view) => view.is_default)
        if (currentDefault) {
          await transaction
            .updateTable('board_view_config')
            .set({
              is_default: false,
              config_revision: sql<string>`config_revision + 1`,
            })
            .where('tenant_id', '=', input.tenantId)
            .where('board_id', '=', input.boardId)
            .where('id', '=', currentDefault.id)
            .where('visibility', '=', targetIdentity.visibility)
            .where('archived_at', 'is', null)
            .executeTakeFirstOrThrow()
        }

        const updated = await transaction
          .updateTable('board_view_config')
          .set({
            is_default: true,
            config_revision: sql<string>`config_revision + 1`,
          })
          .where('tenant_id', '=', input.tenantId)
          .where('board_id', '=', input.boardId)
          .where('id', '=', target.id)
          .where('visibility', '=', targetIdentity.visibility)
          .where('archived_at', 'is', null)
          .returning([
            'id',
            'tenant_id',
            'board_id',
            'key',
            'name',
            'view_type',
            'config_json',
            'config_revision',
            'visibility',
            'owner_user_id',
            'is_default',
          ])
          .executeTakeFirstOrThrow()
        return this.mapRow(updated)
      })
    } catch (error) {
      return this.translateStorageError(error)
    }
  }
}

export const boardViewConfigService = new BoardViewConfigService()
