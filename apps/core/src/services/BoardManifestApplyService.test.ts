import { describe, expect, it, vi } from 'vitest'
import { BOARD_MANIFEST_V1_HASH_INPUT_VERSION, safeNormalizeBoardManifestV1 } from '@sara/contracts'

import { BoardManifestApplyService } from './BoardManifestApplyService'

const tenantId = '11111111-1111-4111-8111-111111111111'
const userId = '22222222-2222-4222-8222-222222222222'
const boardId = '33333333-3333-4333-8333-333333333333'

const supportedManifest = {
  schema: 'board-manifest.v1',
  board: { key: 'deals', name: 'Deals' },
  primary_entity_key: 'deal',
  scopes: [],
  entity_types: [
    {
      key: 'deal',
      name: 'Deal',
      title_field_key: 'title',
      config: { entity_kind: 'custom' },
    },
  ],
  fields: [
    {
      key: 'title',
      entity_key: 'deal',
      name: 'Title',
      field_type: 'text',
      scope: 'object',
      config: { required: true },
    },
  ],
  relations: [],
  views: [],
  formulas: [],
  templates: [],
  canonical_records: [],
  sync: { source: 'test.source', revision: '1' },
}

const completeManifest = {
  ...supportedManifest,
  fields: [
    supportedManifest.fields[0],
    {
      key: 'priority',
      entity_key: 'deal',
      name: 'Priority',
      field_type: 'select',
      scope: 'object',
      config: { options: [{ key: 'high', label: 'High' }] },
    },
  ],
  views: [
    {
      key: 'main_table',
      name: 'Deals',
      view_type: 'table',
      config: {
        contract: 'sara.board-view-config.v1',
        state: 'active',
        saved_view: {
          view_type: 'table',
          schema_version: 1,
          config_version: 1,
          query: {
            scope: { entity_type_key: 'deal' },
            filter: {
              kind: 'group',
              operator: 'and',
              filters: [
                {
                  kind: 'condition',
                  field_key: 'title',
                  field_type: 'text',
                  operator: 'eq',
                  value: 'Sample deal',
                },
              ],
            },
            sort: [],
          },
          order_mode: 'sorted',
          grouping: null,
          visible_fields: [
            { field_key: 'title', field_type: 'text' },
            { field_key: 'priority', field_type: 'select' },
          ],
          card_fields: [],
          column_layout: [],
          density: 'comfortable',
          metrics: [],
          hidden_group_keys: [],
          show_empty_groups: true,
        },
      },
    },
  ],
  canonical_records: [
    {
      key: 'sample',
      entity_key: 'deal',
      values: {
        entries: [
          { field_key: 'title', value: { text: 'Sample deal' } },
          { field_key: 'priority', value: { option_key: 'high' } },
        ],
      },
    },
  ],
  sync: { source: 'test.source', revision: '2' },
}

function makeApplyTransaction(rowsByTable: Record<string, Record<string, unknown>[]>) {
  type FixtureQuery = {
    select: (...columns: unknown[]) => FixtureQuery
    selectAll: () => FixtureQuery
    where: (column: string, operator: string, value: unknown) => FixtureQuery
    orderBy: (...columns: unknown[]) => FixtureQuery
    forUpdate: () => FixtureQuery
    $if: (condition: boolean, callback: (builder: FixtureQuery) => FixtureQuery) => FixtureQuery
    execute: () => Promise<Record<string, unknown>[]>
    executeTakeFirst: () => Promise<Record<string, unknown> | undefined>
    executeTakeFirstOrThrow: () => Promise<Record<string, unknown>>
  }
  const trx = {
    selectFrom(table: string) {
      const predicates: { column: string; operator: string; value: unknown }[] = []
      const query: FixtureQuery = {
        select: () => query,
        selectAll: () => query,
        where: (column: string, operator: string, value: unknown) => {
          predicates.push({ column, operator, value })
          return query
        },
        orderBy: () => query,
        forUpdate: () => query,
        $if: (condition: boolean, callback: (builder: typeof query) => typeof query) =>
          condition ? callback(query) : query,
        async execute() {
          return matchingRows(table, rowsByTable, predicates)
        },
        async executeTakeFirst() {
          return matchingRows(table, rowsByTable, predicates)[0]
        },
        async executeTakeFirstOrThrow() {
          const found = matchingRows(table, rowsByTable, predicates)[0]
          if (!found) throw new Error(`No fixture row for ${table}`)
          return found
        },
      }
      return query
    },
  }
  return trx
}

function matchingRows(
  table: string,
  rowsByTable: Record<string, Record<string, unknown>[]>,
  predicates: { column: string; operator: string; value: unknown }[]
) {
  return (rowsByTable[table] ?? []).filter((row) =>
    predicates.every(({ column, operator, value }) => {
      const actual = row[column.split('.').at(-1)!]
      if (operator === 'in') return Array.isArray(value) && value.includes(actual)
      if (operator === 'is') return actual === value
      if (operator === '=') return actual === value
      throw new Error(`Unexpected fixture predicate ${operator}`)
    })
  )
}

function makeService(options?: {
  readonly binding?: Record<string, unknown> | null
  readonly boundBoard?: { id: string; primary_entity_type_id: string | null } | null
  readonly trx?: never
}) {
  const trx = options?.trx ?? ({} as never)
  const execute = vi.fn(async (callback: (transaction: never) => unknown) => callback(trx))
  type TransactionBuilder = {
    execute: typeof execute
    setAccessMode: () => TransactionBuilder
  }
  let builder: TransactionBuilder
  builder = {
    execute,
    setAccessMode: vi.fn(() => builder) as TransactionBuilder['setAccessMode'],
  }
  const transaction = vi.fn(() => builder)
  const dependencies = {
    db: { transaction },
    boards: {
      createWithinTransaction: vi.fn(),
      getForShareWithinTransaction: vi.fn(async () => options?.boundBoard ?? null),
      get: vi.fn(async () => options?.boundBoard ?? null),
    },
    schema: {
      createEntityTypeWithinTransaction: vi.fn(),
      createFieldWithinTransaction: vi.fn(),
    },
    values: { createRecordWithinTransaction: vi.fn() },
    views: { createViewWithinTransaction: vi.fn() },
    audit: { logMutation: vi.fn() },
    store: {
      read: vi.fn(async () => options?.binding ?? null),
      readByBoard: vi.fn(async () => null),
      insert: vi.fn(
        async (
          _transaction: never,
          _row: {
            tenantId: string
            source: string
            boardKey: string
            boardId: string
            sourceRevision: string | null
            normalizedHash: string
            snapshot: unknown
            appliedBy: string
          }
        ) => undefined
      ),
    },
  }
  return {
    service: new BoardManifestApplyService(dependencies as never),
    dependencies,
    trx,
  }
}

describe('BoardManifestApplyService', () => {
  it('refuses mismatched direct-human principal before opening a transaction', async () => {
    const { service, dependencies } = makeService()
    await expect(
      service.apply({
        tenantId,
        actor: { type: 'user', id: userId },
        principal: {
          id: '44444444-4444-4444-8444-444444444444',
          tenantRole: 'admin',
          isPlatformAdmin: false,
        },
        traceId: 'trace',
        target: { mode: 'new' },
        manifest: supportedManifest,
        expectedCurrentHash: null,
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN', statusCode: 403 })
    expect(dependencies.db.transaction).not.toHaveBeenCalled()
  })

  it('rechecks a replay binding against the current active tenant Board before CoreEngine replay', async () => {
    const binding = {
      tenant_id: tenantId,
      source: 'test.source',
      portable_board_key: 'deals',
      board_id: boardId,
    }
    const { service, dependencies, trx } = makeService({ binding, boundBoard: null })
    await expect(
      service.assertTargetAuthority({
        tenantId,
        principal: { id: userId, tenantRole: 'admin', isPlatformAdmin: false },
        target: { mode: 'new' },
        manifest: supportedManifest,
      })
    ).rejects.toMatchObject({ code: 'NOT_FOUND', statusCode: 404 })
    expect(dependencies.store.read).toHaveBeenCalledWith(
      trx,
      { tenantId, source: 'test.source', boardKey: 'deals' },
      'none'
    )
    expect(dependencies.boards.get).toHaveBeenCalledWith(boardId, tenantId, { canonical: true })
  })

  it('returns unavailable before writes when normalized content needs an unmapped entity type', async () => {
    const { service, dependencies } = makeService()
    const unsupported = {
      ...supportedManifest,
      entity_types: [
        ...supportedManifest.entity_types,
        {
          key: 'company',
          name: 'Company',
          config: { entity_kind: 'system', backing_object_type: 'company' },
        },
      ],
    }
    const result = await service.apply({
      tenantId,
      actor: { type: 'user', id: userId },
      principal: { id: userId, tenantRole: 'admin', isPlatformAdmin: false },
      traceId: 'trace',
      target: { mode: 'new' },
      manifest: unsupported,
      expectedCurrentHash: null,
    })
    expect(result.status).toBe('unavailable')
    expect(result.diagnostics[0]?.code).toBe('entity_type_mapping_unavailable')
    expect(dependencies.db.transaction).not.toHaveBeenCalled()
    expect(dependencies.schema.createEntityTypeWithinTransaction).not.toHaveBeenCalled()
  })

  it('throws a refusal out of the caller transaction after canonical writes have started', async () => {
    const trx = {
      selectFrom(table: string) {
        const query = {
          select: () => query,
          selectAll: () => query,
          where: () => query,
          forUpdate: () => query,
          executeTakeFirst: async () =>
            table === 'custom_entity_record' ? { id: 'duplicate' } : undefined,
          executeTakeFirstOrThrow: async () => {
            if (table === 'entity_type_definition') {
              return { id: 'type-1', schema_version: 1, title_field_id: 'title-field-1' }
            }
            if (table === 'entity_field_definition') {
              return {
                id: 'title-field-1',
                key: 'title',
                field_type: 'text',
                scope: 'object',
                is_required: true,
                is_unique: false,
                archived_at: null,
              }
            }
            throw new Error(`Unexpected required row from ${table}`)
          },
        }
        return query
      },
    }
    const { service, dependencies } = makeService()
    let committed = false
    let rolledBack = false
    dependencies.db.transaction.mockImplementation(
      () =>
        ({
          execute: async (callback: (transaction: never) => unknown) => {
            try {
              const result = await callback(trx as never)
              committed = true
              return result
            } catch (error) {
              rolledBack = true
              throw error
            }
          },
        }) as never
    )
    dependencies.schema.createEntityTypeWithinTransaction.mockResolvedValue({
      entity_type: {
        id: 'type-1',
        title_field_id: 'title-field-1',
        schema_version: 1,
      },
      fields: [{ id: 'title-field-1', key: 'title' }],
    } as never)
    dependencies.boards.createWithinTransaction.mockResolvedValue(boardId)

    const result = await service.apply({
      tenantId,
      actor: { type: 'user', id: userId },
      principal: { id: userId, tenantRole: 'admin', isPlatformAdmin: false },
      traceId: 'trace',
      target: { mode: 'new' },
      manifest: {
        ...supportedManifest,
        canonical_records: [
          {
            key: 'already-present',
            entity_key: 'deal',
            values: { entries: [{ field_key: 'title', value: { text: 'Existing' } }] },
          },
        ],
      },
      expectedCurrentHash: null,
    })

    expect(dependencies.schema.createEntityTypeWithinTransaction).toHaveBeenCalledOnce()
    expect(dependencies.boards.createWithinTransaction).toHaveBeenCalledOnce()
    expect(result.status).toBe('conflict')
    expect(result.diagnostics[0]?.code).toBe('seed_key_already_present')
    expect(rolledBack).toBe(true)
    expect(committed).toBe(false)
  })

  it('applies canonical resources once, returns exact-hash no-op, and refuses managed drift', async () => {
    const typeId = '44444444-4444-4444-8444-444444444444'
    const titleFieldId = '55555555-5555-4555-8555-555555555555'
    const priorityFieldId = '66666666-6666-4666-8666-666666666666'
    const optionId = '77777777-7777-4777-8777-777777777777'
    const viewId = '88888888-8888-4888-8888-888888888888'
    const recordId = '99999999-9999-4999-8999-999999999999'
    const objectRefId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const membershipId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    const rows: Record<string, Record<string, unknown>[]> = {
      task_board: [],
      entity_type_definition: [],
      entity_field_definition: [],
      entity_field_option: [],
      board_view_config: [],
      custom_entity_record: [],
      object_ref: [],
      board_membership: [],
      board_membership_origin: [],
      entity_field_value: [],
    }
    const trx = makeApplyTransaction(rows)
    const { service, dependencies } = makeService({ trx: trx as never })
    dependencies.schema.createEntityTypeWithinTransaction.mockImplementation(async () => {
      const titleField = {
        id: titleFieldId,
        tenant_id: tenantId,
        entity_type_id: typeId,
        key: 'title',
        name: 'Title',
        field_type: 'text',
        scope: 'object',
        is_system: false,
        native_column: null,
        is_required: true,
        is_unique: false,
        default_value: null,
        validation_json: null,
        config_json: {},
        sort_order: 0,
        introduced_in_schema_version: 1,
        retired_in_schema_version: null,
        archived_at: null,
      }
      rows.entity_type_definition.push({
        id: typeId,
        tenant_id: tenantId,
        key: 'deal',
        name_singular: 'Deal',
        name_plural: 'Deals',
        entity_kind: 'custom',
        backing_type: 'generic_record',
        backing_object_type: null,
        backing_table: null,
        title_field_id: titleFieldId,
        schema_version: 1,
        status: 'active',
        archived_at: null,
      })
      rows.entity_field_definition.push(titleField)
      return {
        entity_type: { id: typeId, title_field_id: titleFieldId, schema_version: 1 },
        fields: [titleField],
      } as never
    })
    dependencies.boards.createWithinTransaction.mockImplementation(async () => {
      rows.task_board.push({
        id: boardId,
        tenant_id: tenantId,
        name: 'Deals',
        description: null,
        primary_entity_type_id: typeId,
        archived_at: null,
      })
      rows.board_view_config.push({
        id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
        tenant_id: tenantId,
        board_id: boardId,
        key: 'default-table',
        name: 'All items',
        view_type: 'table',
        config_json: {},
        config_revision: 1,
        visibility: 'shared',
        owner_user_id: null,
        is_default: true,
        archived_at: null,
      })
      return boardId
    })
    dependencies.schema.createFieldWithinTransaction.mockImplementation(async () => {
      const priorityField = {
        id: priorityFieldId,
        tenant_id: tenantId,
        entity_type_id: typeId,
        board_id: null,
        key: 'priority',
        name: 'Priority',
        description: null,
        field_type: 'select',
        scope: 'object',
        is_system: false,
        native_column: null,
        is_required: false,
        is_unique: false,
        default_value: null,
        validation_json: null,
        config_json: { options: [{ key: 'high', label: 'High' }] },
        sort_order: 1,
        introduced_in_schema_version: 2,
        retired_in_schema_version: null,
        archived_at: null,
      }
      rows.entity_type_definition[0]!.schema_version = 2
      rows.entity_field_definition.push(priorityField)
      rows.entity_field_option.push({
        id: optionId,
        tenant_id: tenantId,
        field_definition_id: priorityFieldId,
        key: 'high',
        label: 'High',
        color: null,
        sort_order: 0,
        is_default: false,
        archived_at: null,
      })
      return {
        entity_type: { id: typeId, schema_version: 2 },
        fields: [rows.entity_field_definition[0], priorityField],
      } as never
    })
    dependencies.views.createViewWithinTransaction.mockImplementation(
      async (_trx, input, identity) => {
        rows.board_view_config.push({
          id: viewId,
          tenant_id: tenantId,
          board_id: boardId,
          key: identity!.key,
          name: identity!.name,
          view_type: input.view.config.view_type,
          config_json: input.view.config,
          config_revision: 1,
          visibility: 'private',
          owner_user_id: userId,
          is_default: false,
          archived_at: null,
        })
        return { id: viewId, board_id: boardId } as never
      }
    )
    dependencies.values.createRecordWithinTransaction.mockImplementation(async () => {
      rows.custom_entity_record.push({
        id: recordId,
        tenant_id: tenantId,
        entity_type_id: typeId,
        entity_kind: 'custom',
        title: 'Sample deal',
        canonical_key: 'sample',
        archived_at: null,
      })
      rows.object_ref.push({
        id: objectRefId,
        tenant_id: tenantId,
        object_type: 'custom_entity_record',
        object_id: recordId,
        deleted_at: null,
      })
      rows.board_membership.push({
        id: membershipId,
        tenant_id: tenantId,
        board_id: boardId,
        object_ref_id: objectRefId,
        is_active: true,
        resolved_effect: 'include',
      })
      rows.entity_field_value.push({
        id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
        tenant_id: tenantId,
        object_ref_id: objectRefId,
        field_definition_id: priorityFieldId,
        option_id: optionId,
        value_text: null,
        value_number: null,
        value_boolean: null,
        value_date: null,
        value_datetime: null,
        value_date_end: null,
        value_json: null,
        value_revision: 1,
      })
      return {
        record: { id: recordId },
        object_ref_id: objectRefId,
        initial: {
          membership: { board_id: boardId, board_membership_id: membershipId, is_active: true },
        },
      } as never
    })

    const input = {
      tenantId,
      actor: { type: 'user' as const, id: userId },
      principal: { id: userId, tenantRole: 'user' as const, isPlatformAdmin: false },
      traceId: 'apply-trace',
      target: { mode: 'new' as const },
      manifest: completeManifest,
      expectedCurrentHash: null,
    }
    const normalized = safeNormalizeBoardManifestV1(completeManifest)
    expect(normalized.success, JSON.stringify(normalized.success ? [] : normalized.issues)).toBe(
      true
    )
    const applied = await service.apply(input)

    expect(applied.status).toBe('applied')
    expect(applied.target).toEqual({ mode: 'new', board_id: boardId, name: 'Deals' })
    expect(dependencies.schema.createEntityTypeWithinTransaction).toHaveBeenCalledOnce()
    expect(dependencies.schema.createFieldWithinTransaction).toHaveBeenCalledOnce()
    expect(dependencies.views.createViewWithinTransaction).toHaveBeenCalledOnce()
    expect(dependencies.values.createRecordWithinTransaction).toHaveBeenCalledOnce()
    expect(dependencies.values.createRecordWithinTransaction).toHaveBeenCalledWith(
      trx,
      tenantId,
      expect.objectContaining({
        initial_values: [
          { field: { scope: 'object', field_id: priorityFieldId }, value: { option_key: 'high' } },
        ],
      }),
      input.actor
    )
    expect(dependencies.store.insert).toHaveBeenCalledOnce()
    expect(dependencies.audit.logMutation).toHaveBeenCalledOnce()

    if (applied.status !== 'applied') throw new Error('Apply fixture did not return applied')
    const insertCall = dependencies.store.insert.mock.calls[0]
    if (!insertCall) throw new Error('Apply fixture did not commit an install binding')
    const inserted = insertCall[1]
    const hash = applied.manifest.manifest_hash
    const binding = {
      tenant_id: tenantId,
      source: inserted.source,
      portable_board_key: inserted.boardKey,
      board_id: inserted.boardId,
      manifest_contract: 'board-manifest.v1',
      hash_input_version: BOARD_MANIFEST_V1_HASH_INPUT_VERSION,
      source_revision: inserted.sourceRevision,
      normalized_hash: inserted.normalizedHash,
      managed_snapshot: inserted.snapshot,
      binding_revision: 1,
      applied_by: userId,
    }
    const replay = makeService({
      binding,
      boundBoard: { id: boardId, primary_entity_type_id: typeId },
      trx: trx as never,
    })
    const noOp = await replay.service.apply({ ...input, expectedCurrentHash: hash })
    expect(noOp.status).toBe('no_op')
    expect(replay.dependencies.store.insert).not.toHaveBeenCalled()

    rows.entity_field_option[0]!.label = 'Priority changed outside this install'
    const drift = makeService({
      binding,
      boundBoard: { id: boardId, primary_entity_type_id: typeId },
      trx: trx as never,
    })
    const refused = await drift.service.apply({ ...input, expectedCurrentHash: hash })
    expect(refused.status).toBe('conflict')
    expect(refused.diagnostics[0]?.code).toBe('managed_resource_drift')
  })

  it('re-reads the unowned title field of an existing Board before reporting an exact-hash no-op', async () => {
    const typeId = '44444444-4444-4444-8444-444444444444'
    const titleFieldId = '55555555-5555-4555-8555-555555555555'
    const normalized = safeNormalizeBoardManifestV1(supportedManifest)
    if (!normalized.success) throw new Error('Existing-Board fixture manifest is invalid')
    const declaredType = normalized.manifest.entity_types[0]!
    const titleField: Record<string, unknown> = {
      id: titleFieldId,
      tenant_id: tenantId,
      entity_type_id: typeId,
      board_id: null,
      key: 'title',
      name: 'Title',
      field_type: 'text',
      scope: 'object',
      is_required: true,
      is_unique: false,
      archived_at: null,
    }
    const rows: Record<string, Record<string, unknown>[]> = {
      task_board: [
        {
          id: boardId,
          tenant_id: tenantId,
          name: 'Deals',
          description: null,
          primary_entity_type_id: typeId,
          archived_at: null,
        },
      ],
      entity_type_definition: [
        {
          id: typeId,
          tenant_id: tenantId,
          key: 'deal',
          name_singular: declaredType.name_singular,
          name_plural: declaredType.name_plural,
          entity_kind: 'custom',
          backing_type: 'generic_record',
          title_field_id: titleFieldId,
          schema_version: 1,
          status: 'active',
          archived_at: null,
        },
      ],
      entity_field_definition: [titleField],
    }
    const trx = makeApplyTransaction(rows)
    const boundBoard = { id: boardId, primary_entity_type_id: typeId }
    const input = {
      tenantId,
      actor: { type: 'user' as const, id: userId },
      principal: { id: userId, tenantRole: 'user' as const, isPlatformAdmin: false },
      traceId: 'apply-existing-trace',
      target: { mode: 'existing' as const, board_id: boardId },
      manifest: supportedManifest,
      expectedCurrentHash: null,
    }

    const install = makeService({ boundBoard, trx: trx as never })
    const applied = await install.service.apply(input)
    expect(applied.status, JSON.stringify(applied.diagnostics)).toBe('applied')
    const insertCall = install.dependencies.store.insert.mock.calls[0]
    if (!insertCall) throw new Error('Existing-Board fixture did not commit an install binding')
    const inserted = insertCall[1]
    // The defect's precondition: an existing-Board install owns neither the type nor its title field.
    expect(inserted.snapshot).toMatchObject({ board_id: null, entity_type_id: null, field_ids: [] })
    const binding = {
      tenant_id: tenantId,
      source: inserted.source,
      portable_board_key: inserted.boardKey,
      board_id: inserted.boardId,
      manifest_contract: 'board-manifest.v1',
      hash_input_version: BOARD_MANIFEST_V1_HASH_INPUT_VERSION,
      source_revision: inserted.sourceRevision,
      normalized_hash: inserted.normalizedHash,
      managed_snapshot: inserted.snapshot,
      binding_revision: 1,
      applied_by: userId,
    }
    const replay = async () => {
      const { service, dependencies } = makeService({ binding, boundBoard, trx: trx as never })
      const result = await service.apply({ ...input, expectedCurrentHash: inserted.normalizedHash })
      expect(dependencies.store.insert).not.toHaveBeenCalled()
      return result
    }

    expect((await replay()).status).toBe('no_op')

    titleField.archived_at = new Date('2026-10-08T00:00:00.000Z')
    const archived = await replay()
    expect(archived.status).toBe('conflict')
    expect(archived.diagnostics[0]?.code).toBe('title_field_mismatch')

    titleField.archived_at = null
    titleField.key = 'headline'
    const rekeyed = await replay()
    expect(rekeyed.status).toBe('conflict')
    expect(rekeyed.diagnostics[0]?.code).toBe('title_field_mismatch')

    titleField.key = 'title'
    expect((await replay()).status).toBe('no_op')
  })
})
