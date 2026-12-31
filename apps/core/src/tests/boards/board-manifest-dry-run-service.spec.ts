import { createHash } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import {
  BoardManifestDryRunService,
  type BoardManifestDryRunDependencies,
  type BoardManifestDryRunSnapshot,
} from '../../services/BoardManifestDryRunService'

type BindingPreviewResult = Awaited<
  ReturnType<BoardManifestDryRunDependencies['inspectInstallBinding']>
>

const tenantId = '11111111-1111-4111-8111-111111111111'
const otherTenantId = '33333333-3333-4333-8333-333333333333'
const principalId = '22222222-2222-4222-8222-222222222222'
const boardId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const entityTypeId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const titleFieldId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const noteFieldId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'

function manifest() {
  return {
    schema: 'board-manifest.v1',
    board: { key: 'qa_template', name: 'QA Template' },
    primary_entity_key: 'qa_item',
    scopes: [],
    entity_types: [
      {
        key: 'qa_item',
        name: 'Item',
        title_field_key: 'title',
        config: { entity_kind: 'custom' },
      },
    ],
    fields: [
      {
        key: 'title',
        entity_key: 'qa_item',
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
    sync: { source: 'sara.template.qa', revision: 'r1' },
  }
}

function snapshot(
  overrides: Partial<BoardManifestDryRunSnapshot> = {}
): BoardManifestDryRunSnapshot {
  return {
    storage_present: true,
    entity_types: [],
    fields: [],
    options: [],
    native_adapters: {
      measured_at: '2026-10-05T08:00:00.000Z',
      status: 'complete',
      counts: { present: 0, absent: 0, unknown: 0, deferred: 1 },
      adapters: [],
      deferred: [],
    },
    ...overrides,
  }
}

function existingType() {
  return {
    id: entityTypeId,
    key: 'qa_item',
    name_singular: 'Item',
    name_plural: 'Item',
    description: null,
    entity_kind: 'custom',
    backing_type: 'generic_record',
    backing_object_type: null,
    backing_table: null,
    status: 'active',
  }
}

function titleField() {
  return {
    id: titleFieldId,
    entity_type_id: entityTypeId,
    board_id: null,
    key: 'title',
    name: 'Title',
    description: null,
    field_type: 'text',
    scope: 'object',
    is_system: false,
    native_column: null,
    is_required: true,
    is_unique: false,
    default_value: null,
    validation_json: {},
    config_json: {},
    retired_in_schema_version: null,
    archived_at: null,
  }
}

function noteField() {
  return {
    id: noteFieldId,
    entity_type_id: entityTypeId,
    board_id: null,
    key: 'note',
    name: 'Note',
    description: null,
    field_type: 'text',
    scope: 'object',
    is_system: false,
    native_column: null,
    is_required: false,
    is_unique: false,
    default_value: null,
    validation_json: {},
    config_json: {},
    retired_in_schema_version: null,
    archived_at: null,
  }
}

function bindingPreview(
  input: Parameters<BoardManifestDryRunDependencies['inspectInstallBinding']>[0],
  overrides: Partial<BindingPreviewResult> = {}
): BindingPreviewResult {
  return {
    install_binding: { state: 'unbound' },
    diagnostics: [],
    boardId: input.target.mode === 'existing' ? input.target.board_id : null,
    allowOwnedFieldReuse: false,
    ownedFieldIds: [],
    ...overrides,
  }
}

describe('BoardManifestDryRunService', () => {
  it('allows a tenant-visible existing unbound Board with the matching primary type', async () => {
    const getBoard = vi.fn(async (id: string, tenant: string) =>
      id === boardId && tenant === tenantId
        ? ({
            id: boardId,
            name: 'QA Template',
            primary_entity_type_id: entityTypeId,
            archived_at: null,
          } as never)
        : null
    )
    const readSnapshot = vi.fn(async () =>
      snapshot({ entity_types: [existingType()], fields: [titleField()] })
    )
    const service = new BoardManifestDryRunService({
      boardService: { get: getBoard } as never,
      inspectInstallBinding: vi.fn(async (input) => bindingPreview(input)),
      readSnapshot,
    })

    const result = await service.dryRun({
      tenantId,
      principalId,
      target: { mode: 'existing', board_id: boardId },
      manifest: manifest(),
    })

    expect(getBoard).toHaveBeenCalledWith(boardId, tenantId, {
      canonical: true,
      includeArchived: true,
    })
    expect(readSnapshot).toHaveBeenCalledWith({
      tenantId,
      boardId,
      entityTypeKeys: ['qa_item'],
    })
    expect(result).toMatchObject({
      contract: 'board-manifest-dry-run.v1',
      status: 'ready',
      target: { mode: 'existing', board_id: boardId, name: 'QA Template' },
      manifest: {
        board_key: 'qa_template',
        source: 'sara.template.qa',
        revision: 'r1',
        counts: { entity_types: 1, fields: 1 },
      },
      diagnostics: [],
      install_binding: { state: 'unbound' },
    })
  })

  it('returns a new-target preview when current schema has no key collisions', async () => {
    const getBoard = vi.fn()
    const service = new BoardManifestDryRunService({
      boardService: { get: getBoard } as never,
      inspectInstallBinding: vi.fn(async (input) => bindingPreview(input)),
      readSnapshot: vi.fn(async () => snapshot()),
    })

    const result = await service.dryRun({
      tenantId,
      principalId,
      target: { mode: 'new' },
      manifest: manifest(),
    })

    expect(getBoard).not.toHaveBeenCalled()
    expect(result).toMatchObject({
      status: 'ready',
      target: {
        mode: 'new',
        board_key: 'qa_template',
        name: 'QA Template',
        primary_entity_type_key: 'qa_item',
      },
      diagnostics: [],
      install_binding: { state: 'unbound' },
    })
    expect(result.manifest?.manifest_hash).toMatch(/^[0-9a-f]{64}$/)
  })

  it('returns the owned Board and current hash for an exact bound new-target repeat', async () => {
    const installedManifest = {
      ...manifest(),
      fields: [
        ...manifest().fields,
        {
          key: 'note',
          entity_key: 'qa_item',
          name: 'Note',
          field_type: 'text',
          scope: 'object',
          config: {},
        },
      ],
    }
    const getBoard = vi.fn(async (id: string, tenant: string) =>
      id === boardId && tenant === tenantId
        ? ({
            id: boardId,
            name: 'QA Template',
            primary_entity_type_id: entityTypeId,
            archived_at: null,
          } as never)
        : null
    )
    const service = new BoardManifestDryRunService({
      boardService: { get: getBoard } as never,
      inspectInstallBinding: vi.fn(async (input) =>
        bindingPreview(input, {
          install_binding: {
            state: 'bound',
            board_id: boardId,
            current_hash: createHash('sha256').update(input.hashInput, 'utf8').digest('hex'),
          },
          boardId,
          allowOwnedFieldReuse: true,
          ownedFieldIds: [titleFieldId, noteFieldId],
        })
      ),
      readSnapshot: vi.fn(async () =>
        snapshot({ entity_types: [existingType()], fields: [titleField(), noteField()] })
      ),
    })

    const result = await service.dryRun({
      tenantId,
      principalId,
      target: { mode: 'new' },
      manifest: installedManifest,
    })

    expect(getBoard).toHaveBeenCalledWith(boardId, tenantId, {
      canonical: true,
      includeArchived: true,
    })
    expect(result.status).toBe('ready')
    expect(result.install_binding).toEqual({
      state: 'bound',
      board_id: boardId,
      current_hash: result.manifest?.manifest_hash,
    })
    expect(result.diagnostics).toEqual([])
  })

  it('blocks an unbound existing Board when a non-title field key is already present', async () => {
    const installedManifest = {
      ...manifest(),
      fields: [
        ...manifest().fields,
        {
          key: 'note',
          entity_key: 'qa_item',
          name: 'Note',
          field_type: 'text',
          scope: 'object',
          config: {},
        },
      ],
    }
    const service = new BoardManifestDryRunService({
      boardService: {
        get: vi.fn(
          async () =>
            ({
              id: boardId,
              name: 'QA Template',
              primary_entity_type_id: entityTypeId,
              archived_at: null,
            }) as never
        ),
      } as never,
      inspectInstallBinding: vi.fn(async (input) => bindingPreview(input)),
      readSnapshot: vi.fn(async () =>
        snapshot({ entity_types: [existingType()], fields: [titleField(), noteField()] })
      ),
    })

    const result = await service.dryRun({
      tenantId,
      principalId,
      target: { mode: 'existing', board_id: boardId },
      manifest: installedManifest,
    })

    expect(result.status).toBe('blocked')
    expect(result.diagnostics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: 'conflict', code: 'field_key_already_present' }),
      ])
    )
  })

  it('denies an existing Board outside the authenticated tenant with the same not-found response', async () => {
    const getBoard = vi.fn(async (_id: string, tenant: string) =>
      tenant === otherTenantId
        ? ({ id: boardId, tenant_id: otherTenantId, name: 'Foreign' } as never)
        : null
    )
    const service = new BoardManifestDryRunService({
      boardService: { get: getBoard } as never,
      inspectInstallBinding: vi.fn(async (input) => bindingPreview(input)),
      readSnapshot: vi.fn(async () => snapshot()),
    })

    await expect(
      service.dryRun({
        tenantId,
        principalId,
        target: { mode: 'existing', board_id: boardId },
        manifest: manifest(),
      })
    ).rejects.toMatchObject({ code: 'NOT_FOUND', statusCode: 404 })
    expect(getBoard).toHaveBeenCalledWith(boardId, tenantId, {
      canonical: true,
      includeArchived: true,
    })
  })

  it('blocks a field-key collision with a different stored definition', async () => {
    const service = new BoardManifestDryRunService({
      boardService: {
        get: vi.fn(
          async () =>
            ({
              id: boardId,
              name: 'QA Template',
              primary_entity_type_id: entityTypeId,
              archived_at: null,
            }) as never
        ),
      } as never,
      inspectInstallBinding: vi.fn(async (input) => bindingPreview(input)),
      readSnapshot: vi.fn(async () =>
        snapshot({
          entity_types: [existingType()],
          fields: [
            {
              id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
              entity_type_id: entityTypeId,
              board_id: null,
              key: 'title',
              name: 'Title',
              description: null,
              field_type: 'checkbox',
              scope: 'object',
              is_system: false,
              native_column: null,
              is_required: true,
              is_unique: false,
              default_value: null,
              validation_json: {},
              config_json: {},
              retired_in_schema_version: null,
              archived_at: null,
            },
          ],
        })
      ),
    })

    const result = await service.dryRun({
      tenantId,
      principalId,
      target: { mode: 'existing', board_id: boardId },
      manifest: manifest(),
    })

    expect(result.status).toBe('blocked')
    expect(result.diagnostics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: 'conflict', code: 'field_definition_conflict' }),
      ])
    )
  })

  it('checks native entity fields against the canonical adapter registry', async () => {
    const nativeManifest = {
      ...manifest(),
      board: { key: 'qa_native', name: 'QA Native' },
      primary_entity_key: 'task',
      entity_types: [
        {
          key: 'task',
          name: 'Task',
          config: { entity_kind: 'system', backing_object_type: 'task' },
        },
      ],
      fields: [
        {
          key: 'title',
          entity_key: 'task',
          name: 'Not the registry title',
          field_type: 'text',
          scope: 'object',
          config: { native_projection: true },
        },
      ],
    }
    const service = new BoardManifestDryRunService({
      boardService: { get: vi.fn(async () => null) } as never,
      inspectInstallBinding: vi.fn(async (input) => bindingPreview(input)),
      readSnapshot: vi.fn(async () =>
        snapshot({
          entity_types: [
            {
              id: entityTypeId,
              key: 'task',
              name_singular: 'Task',
              name_plural: 'Tasks',
              description: null,
              entity_kind: 'system',
              backing_type: 'native_table',
              backing_object_type: 'task',
              backing_table: 'task',
              status: 'active',
            },
          ],
          fields: [
            {
              id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
              entity_type_id: entityTypeId,
              board_id: null,
              key: 'title',
              name: 'Conflicting title',
              description: null,
              field_type: 'text',
              scope: 'object',
              is_system: true,
              native_column: 'title',
              is_required: false,
              is_unique: false,
              default_value: null,
              validation_json: {},
              config_json: {},
              retired_in_schema_version: null,
              archived_at: null,
            },
          ],
          native_adapters: {
            measured_at: '2026-10-05T08:00:00.000Z',
            status: 'complete',
            counts: { present: 1, absent: 0, unknown: 0, deferred: 1 },
            adapters: [
              {
                object_type: 'task',
                entity_type_key: 'task',
                backing_table: 'task',
                title_column: 'title',
                native_field_count: 6,
                table_presence: 'present',
                unmeasured_reason: null,
              },
            ],
            deferred: [],
          },
        })
      ),
    })

    const result = await service.dryRun({
      tenantId,
      principalId,
      target: { mode: 'new' },
      manifest: nativeManifest,
    })

    expect(result.status).toBe('blocked')
    expect(result.diagnostics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: 'conflict', code: 'native_field_definition_conflict' }),
      ])
    )
  })

  it('compares stored options by their canonical order instead of query iteration order', async () => {
    const optionsManifest = {
      ...manifest(),
      fields: [
        ...manifest().fields,
        {
          key: 'stage',
          entity_key: 'qa_item',
          name: 'Stage',
          field_type: 'select',
          scope: 'object',
          config: {
            options: [
              { key: 'alpha', label: 'Alpha', is_default: true },
              { key: 'beta', label: 'Beta' },
            ],
          },
        },
      ],
    }
    const service = new BoardManifestDryRunService({
      boardService: {
        get: vi.fn(
          async () =>
            ({
              id: boardId,
              name: 'QA Template',
              primary_entity_type_id: entityTypeId,
              archived_at: null,
            }) as never
        ),
      } as never,
      inspectInstallBinding: vi.fn(async (input) =>
        bindingPreview(input, {
          install_binding: {
            state: 'bound',
            board_id: boardId,
            current_hash: createHash('sha256').update(input.hashInput, 'utf8').digest('hex'),
          },
          boardId,
          allowOwnedFieldReuse: true,
          ownedFieldIds: ['cccccccc-cccc-4ccc-8ccc-cccccccccccc'],
        })
      ),
      readSnapshot: vi.fn(async () =>
        snapshot({
          entity_types: [existingType()],
          fields: [
            {
              id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
              entity_type_id: entityTypeId,
              board_id: null,
              key: 'stage',
              name: 'Stage',
              description: null,
              field_type: 'select',
              scope: 'object',
              is_system: false,
              native_column: null,
              is_required: false,
              is_unique: false,
              default_value: { option_key: 'alpha' },
              validation_json: {},
              config_json: {},
              retired_in_schema_version: null,
              archived_at: null,
            },
          ],
          options: [
            {
              field_definition_id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
              key: 'beta',
              label: 'Beta',
              color: null,
              sort_order: 1,
              is_default: false,
            },
            {
              field_definition_id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
              key: 'alpha',
              label: 'Alpha',
              color: null,
              sort_order: 0,
              is_default: true,
            },
          ],
        })
      ),
    })

    const result = await service.dryRun({
      tenantId,
      principalId,
      target: { mode: 'existing', board_id: boardId },
      manifest: optionsManifest,
    })

    expect(result.diagnostics).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: 'field_options_conflict' }),
        expect.objectContaining({ code: 'field_default_conflict' }),
      ])
    )
  })
})
