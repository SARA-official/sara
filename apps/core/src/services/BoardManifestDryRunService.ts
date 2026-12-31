import { createHash } from 'node:crypto'
import {
  BOARD_NATIVE_ENTITY_ADAPTERS_V1,
  censusBoardNativeEntityAdapters,
  type BoardNativeAdapterCensus,
} from './BoardNativeEntityAdapters'
import { sql, type Kysely } from 'kysely'
import { type Database, getDatabase } from '../config/database'
import { boardService, type CanonicalBoard } from './BoardService'
import { hasBoardEntitySchemaStorage } from './EntitySchemaService'
import {
  boardManifestApplyService,
  type BoardManifestDryRunBindingResult,
} from './BoardManifestApplyService'
import {
  safeNormalizeBoardManifestV1,
  stableStringifyPortable,
  type CanonicalBoardManifestV1,
} from '@sara/contracts'
import type {
  BoardManifestDryRunDiagnostic,
  BoardManifestDryRunInstallBinding,
  BoardManifestDryRunResponse,
  BoardManifestDryRunTarget,
  BoardManifestDryRunTargetResult,
} from '@sara/contracts'
import { OperationError } from '../utils/errors'

type CanonicalBoardService = {
  get(
    id: string,
    tenantId: string,
    options: { includeArchived?: boolean; canonical: true }
  ): Promise<CanonicalBoard | null>
}

interface ManifestEntityTypeState {
  readonly id: string
  readonly key: string
  readonly name_singular: string
  readonly name_plural: string
  readonly description: string | null
  readonly entity_kind: string
  readonly backing_type: string
  readonly backing_object_type: string | null
  readonly backing_table: string | null
  readonly status: string
}

interface ManifestFieldState {
  readonly id: string
  readonly entity_type_id: string
  readonly board_id: string | null
  readonly key: string
  readonly name: string
  readonly description: string | null
  readonly field_type: string
  readonly scope: string
  readonly is_system: boolean
  readonly native_column: string | null
  readonly is_required: boolean
  readonly is_unique: boolean
  readonly default_value: unknown
  readonly validation_json: unknown
  readonly config_json: unknown
  readonly retired_in_schema_version: number | null
  readonly archived_at: Date | string | null
}

interface ManifestFieldOptionState {
  readonly field_definition_id: string
  readonly key: string
  readonly label: string
  readonly color: string | null
  readonly sort_order: number
  readonly is_default: boolean
}

export interface BoardManifestDryRunSnapshot {
  readonly storage_present: boolean
  readonly entity_types: readonly ManifestEntityTypeState[]
  readonly fields: readonly ManifestFieldState[]
  readonly options: readonly ManifestFieldOptionState[]
  readonly native_adapters: BoardNativeAdapterCensus
}

export interface BoardManifestDryRunInput {
  readonly tenantId: string
  readonly principalId: string
  readonly target: BoardManifestDryRunTarget
  readonly manifest: unknown
}

export interface BoardManifestDryRunDependencies {
  readonly boardService: CanonicalBoardService
  readonly inspectInstallBinding: (input: {
    readonly tenantId: string
    readonly target: BoardManifestDryRunTarget
    readonly manifest: CanonicalBoardManifestV1
    readonly hashInput: string
  }) => Promise<BoardManifestDryRunBindingResult>
  readonly readSnapshot: (input: {
    readonly tenantId: string
    readonly boardId: string | null
    readonly entityTypeKeys: readonly string[]
  }) => Promise<BoardManifestDryRunSnapshot>
}

function diagnostic(
  kind: BoardManifestDryRunDiagnostic['kind'],
  code: string,
  path: readonly (string | number)[],
  message: string
): BoardManifestDryRunDiagnostic {
  return { kind, code, path: [...path], message }
}

function response(
  status: BoardManifestDryRunResponse['status'],
  target: BoardManifestDryRunTargetResult | null,
  manifest: BoardManifestDryRunResponse['manifest'],
  diagnostics: readonly BoardManifestDryRunDiagnostic[],
  installBinding?: BoardManifestDryRunInstallBinding
): BoardManifestDryRunResponse {
  return {
    contract: 'board-manifest-dry-run.v1',
    status,
    target,
    manifest,
    diagnostics: [...diagnostics],
    ...(installBinding ? { install_binding: installBinding } : {}),
  }
}

function hashManifest(hashInput: string): string {
  return createHash('sha256').update(hashInput, 'utf8').digest('hex')
}

function manifestSummary(normalized: CanonicalBoardManifestV1, hashInput: string) {
  return {
    board_key: normalized.board.key,
    name: normalized.board.name,
    primary_entity_type_key: normalized.board.primary_entity_type_key,
    manifest_hash: hashManifest(hashInput),
    source: normalized.sync.source,
    revision: normalized.sync.revision,
    counts: {
      entity_types: normalized.entity_types.length,
      fields: normalized.fields.length,
      views: normalized.views.length,
      relations: normalized.relations.length,
      formulas: normalized.formulas.length,
      templates: normalized.templates.length,
      seed_records: normalized.seed_records.length,
    },
  }
}

function targetResult(
  target: BoardManifestDryRunTarget,
  manifest: CanonicalBoardManifestV1,
  board: CanonicalBoard | null
): BoardManifestDryRunTargetResult {
  if (target.mode === 'new') {
    return {
      mode: 'new',
      board_key: manifest.board.key,
      name: manifest.board.name,
      primary_entity_type_key: manifest.board.primary_entity_type_key,
    }
  }
  if (!board) throw new Error('Existing target was not resolved')
  return {
    mode: 'existing',
    board_id: board.id,
    name: board.name,
    primary_entity_type_id: board.primary_entity_type_id,
  }
}

function matchingEntityType(
  snapshot: BoardManifestDryRunSnapshot,
  key: string
): ManifestEntityTypeState | undefined {
  return snapshot.entity_types.find((entityType) => entityType.key === key)
}

function compareManifest(
  normalized: CanonicalBoardManifestV1,
  target: BoardManifestDryRunTarget,
  board: CanonicalBoard | null,
  snapshot: BoardManifestDryRunSnapshot,
  binding: BoardManifestDryRunBindingResult
): BoardManifestDryRunDiagnostic[] {
  const diagnostics: BoardManifestDryRunDiagnostic[] = []

  if (board) {
    if (board.archived_at !== null) {
      diagnostics.push(
        diagnostic(
          'conflict',
          'target_archived',
          ['target', 'board_id'],
          'The selected Board is archived.'
        )
      )
    }
    if (board.name !== normalized.board.name) {
      diagnostics.push(
        diagnostic(
          'change',
          'target_name_mismatch',
          ['board', 'name'],
          `The selected Board remains named "${board.name}"; the manifest proposes "${normalized.board.name}". This dry-run reports the difference without renaming the Board.`
        )
      )
    }

    const primaryType = matchingEntityType(snapshot, normalized.board.primary_entity_type_key)
    if (!snapshot.storage_present) {
      diagnostics.push(
        diagnostic(
          'unavailable',
          'primary_type_unmeasured',
          ['board', 'primary_entity_type_key'],
          'Board entity schema storage is absent, so the selected Board primary type could not be compared.'
        )
      )
    } else if (!primaryType) {
      diagnostics.push(
        diagnostic(
          'conflict',
          'primary_type_unresolved',
          ['board', 'primary_entity_type_key'],
          'The manifest primary entity type is not present in the current tenant schema.'
        )
      )
    } else if (board.primary_entity_type_id !== primaryType.id) {
      diagnostics.push(
        diagnostic(
          'conflict',
          'primary_type_mismatch',
          ['board', 'primary_entity_type_key'],
          'The selected Board is bound to a different primary entity type; dry-run will not rebind it.'
        )
      )
    }
  }

  if (!snapshot.storage_present) {
    diagnostics.push(
      diagnostic(
        'unavailable',
        'schema_storage_unavailable',
        [],
        'Board entity schema storage is not present; current type and field conflicts could not be checked.'
      )
    )
    return diagnostics
  }

  for (const [index, expected] of normalized.entity_types.entries()) {
    const current = matchingEntityType(snapshot, expected.key)
    const nativeAdapter =
      expected.disposition === 'resolve_native'
        ? BOARD_NATIVE_ENTITY_ADAPTERS_V1.find(
            (candidate) =>
              candidate.entity_type_key === expected.key &&
              candidate.object_type === expected.backing_object_type
          )
        : undefined
    if (expected.disposition === 'resolve_native') {
      if (!nativeAdapter) {
        diagnostics.push(
          diagnostic(
            'conflict',
            'native_type_not_registered',
            ['entity_types', index],
            `Native entity type "${expected.key}" does not resolve through the canonical adapter registry.`
          )
        )
        continue
      }
      const census = snapshot.native_adapters.adapters.find(
        (entry) => entry.entity_type_key === nativeAdapter.entity_type_key
      )
      if (!census || census.table_presence !== 'present') {
        diagnostics.push(
          diagnostic(
            census?.table_presence === 'absent' ? 'conflict' : 'unavailable',
            census?.table_presence === 'absent'
              ? 'native_adapter_missing'
              : 'native_adapter_unmeasured',
            ['entity_types', index],
            census?.table_presence === 'absent'
              ? `Native adapter table "${nativeAdapter.backing_table}" is absent.`
              : `Native adapter availability for "${expected.key}" could not be measured.`
          )
        )
      }
      if (
        current &&
        (current.entity_kind !== 'system' ||
          current.backing_type !== 'native_table' ||
          current.backing_object_type !== nativeAdapter.object_type ||
          current.backing_table !== nativeAdapter.backing_table ||
          current.status !== 'active')
      ) {
        diagnostics.push(
          diagnostic(
            'conflict',
            'native_type_definition_conflict',
            ['entity_types', index],
            `Tenant entity type "${expected.key}" conflicts with the canonical native adapter definition.`
          )
        )
      } else if (!current) {
        diagnostics.push(
          diagnostic(
            'unavailable',
            'native_type_not_seeded',
            ['entity_types', index],
            `The tenant's current schema does not contain the active seeded native type "${expected.key}"; dry-run does not seed native schema.`
          )
        )
      }
    } else if (current) {
      const canReuseExactType =
        (target.mode === 'existing' || binding.allowOwnedFieldReuse) &&
        current.entity_kind === 'custom' &&
        current.backing_type === 'generic_record' &&
        current.name_singular === expected.name_singular &&
        current.name_plural === expected.name_plural &&
        current.description === expected.description &&
        current.status === 'active'
      if (!canReuseExactType) {
        diagnostics.push(
          diagnostic(
            'conflict',
            'entity_type_key_conflict',
            ['entity_types', index],
            `Entity type key "${expected.key}" already exists with a different target binding or definition.`
          )
        )
      }
    }

    for (const [fieldIndex, expectedField] of normalized.fields.entries()) {
      if (expectedField.entity_type_key !== expected.key) continue
      const expectedBoardId = expectedField.scope === 'object' ? null : (board?.id ?? null)
      const currentField = snapshot.fields.find(
        (field) =>
          field.entity_type_id === current?.id &&
          field.board_id === expectedBoardId &&
          field.key === expectedField.key
      )
      if (
        expectedField.scope === 'board_membership' &&
        target.mode === 'new' &&
        !binding.allowOwnedFieldReuse
      )
        continue
      if (expectedField.disposition === 'resolve_native') {
        const nativeField = nativeAdapter?.native_fields.find(
          (field) => field.key === expectedField.key
        )
        if (!nativeField) {
          diagnostics.push(
            diagnostic(
              'conflict',
              'native_field_not_registered',
              ['fields', fieldIndex],
              `Native field "${expected.key}.${expectedField.key}" does not resolve through the canonical adapter registry.`
            )
          )
          continue
        }
        if (!currentField) {
          diagnostics.push(
            diagnostic(
              'unavailable',
              'native_field_not_seeded',
              ['fields', fieldIndex],
              `The tenant's current schema does not contain native field "${expected.key}.${expectedField.key}"; dry-run does not seed native schema.`
            )
          )
          continue
        }
        if (
          currentField.field_type !== nativeField.field_type ||
          currentField.scope !== 'object' ||
          currentField.name !== nativeField.name ||
          !currentField.is_system ||
          currentField.native_column !== nativeField.native_column ||
          currentField.archived_at !== null ||
          currentField.retired_in_schema_version !== null ||
          currentField.is_required ||
          currentField.is_unique
        ) {
          diagnostics.push(
            diagnostic(
              'conflict',
              'native_field_definition_conflict',
              ['fields', fieldIndex],
              `Native field "${expected.key}.${expectedField.key}" differs from the canonical adapter definition.`
            )
          )
        }
      } else if (!currentField) {
        continue
      }

      if (!currentField) continue
      const titleFieldKey = normalized.entity_types.find(
        (entityType) => entityType.key === normalized.board.primary_entity_type_key
      )?.title_field_key
      const isCanonicalTitleField =
        expectedField.entity_type_key === normalized.board.primary_entity_type_key &&
        expectedField.key === titleFieldKey
      if (
        expectedField.disposition === 'create' &&
        !isCanonicalTitleField &&
        !binding.ownedFieldIds.includes(currentField.id)
      ) {
        diagnostics.push(
          diagnostic(
            'conflict',
            'field_key_already_present',
            ['fields', fieldIndex, 'key'],
            `Field key "${expected.key}.${expectedField.key}" is already present and is not owned by this manifest installation.`
          )
        )
        continue
      }
      if (
        expectedField.disposition === 'create' &&
        (currentField.archived_at !== null ||
          currentField.retired_in_schema_version !== null ||
          currentField.is_system ||
          currentField.field_type !== expectedField.field_type ||
          currentField.scope !== expectedField.scope ||
          currentField.name !== expectedField.name ||
          currentField.description !== expectedField.description ||
          currentField.is_required !== expectedField.is_required ||
          currentField.is_unique !== expectedField.is_unique)
      ) {
        diagnostics.push(
          diagnostic(
            'conflict',
            'field_definition_conflict',
            ['fields', fieldIndex],
            `Field "${expected.key}.${expectedField.key}" already exists with a different or retired definition; dry-run will not overwrite it.`
          )
        )
      }

      const currentOptions = [...snapshot.options]
        .filter((option) => option.field_definition_id === currentField.id)
        .sort(
          (left, right) => left.sort_order - right.sort_order || left.key.localeCompare(right.key)
        )
        .map(({ key, label, color, sort_order, is_default }) => ({
          key,
          label,
          color,
          sort_order,
          is_default,
        }))
      if (
        stableStringifyPortable(currentOptions) !== stableStringifyPortable(expectedField.options)
      ) {
        diagnostics.push(
          diagnostic(
            'conflict',
            'field_options_conflict',
            ['fields', fieldIndex, 'config', 'options'],
            `Field "${expected.key}.${expectedField.key}" has a different option set; dry-run will not overwrite it.`
          )
        )
      }
      if (
        stableStringifyPortable(currentField.default_value ?? null) !==
        stableStringifyPortable(expectedField.default_value)
      ) {
        diagnostics.push(
          diagnostic(
            'conflict',
            'field_default_conflict',
            ['fields', fieldIndex, 'config', 'default_value'],
            `Field "${expected.key}.${expectedField.key}" has a different default value; dry-run will not overwrite it.`
          )
        )
      }
      const storedConfig =
        currentField.config_json &&
        typeof currentField.config_json === 'object' &&
        !Array.isArray(currentField.config_json)
          ? currentField.config_json
          : {}
      const storedValidation =
        currentField.validation_json &&
        typeof currentField.validation_json === 'object' &&
        !Array.isArray(currentField.validation_json)
          ? currentField.validation_json
          : {}
      if (
        expectedField.relation !== null ||
        expectedField.is_read_only ||
        Object.keys(expectedField.config).length > 0 ||
        Object.keys(storedConfig).length > 0 ||
        Object.keys(storedValidation).length > 0
      ) {
        diagnostics.push(
          diagnostic(
            'unavailable',
            'field_config_not_reconciled',
            ['fields', fieldIndex, 'config'],
            `Stored validation, relation, or presentation configuration for "${expected.key}.${expectedField.key}" cannot be compared to this manifest without an import mapping.`
          )
        )
      }
    }
  }

  return diagnostics
}

async function readSnapshotFromDatabase(input: {
  readonly db: Kysely<Database>
  readonly tenantId: string
  readonly boardId: string | null
  readonly entityTypeKeys: readonly string[]
}): Promise<BoardManifestDryRunSnapshot> {
  const storagePresent = await hasBoardEntitySchemaStorage(input.db)
  if (!storagePresent) {
    return {
      storage_present: false,
      entity_types: [],
      fields: [],
      options: [],
      native_adapters: await censusBoardNativeEntityAdapters(input.db),
    }
  }

  const entityTypes =
    input.entityTypeKeys.length === 0
      ? []
      : await input.db
          .selectFrom('entity_type_definition')
          .select([
            'id',
            'key',
            'name_singular',
            'name_plural',
            'description',
            'entity_kind',
            'backing_type',
            'backing_object_type',
            'backing_table',
            'status',
          ])
          .where('tenant_id', '=', input.tenantId)
          .where('key', 'in', [...input.entityTypeKeys])
          .execute()
  const entityTypeIds = entityTypes.map((entityType) => entityType.id)
  let fields: ManifestFieldState[] = []
  if (entityTypeIds.length > 0) {
    let query = input.db
      .selectFrom('entity_field_definition')
      .select([
        'id',
        'entity_type_id',
        'board_id',
        'key',
        'name',
        'description',
        'field_type',
        'scope',
        'is_system',
        'native_column',
        'is_required',
        'is_unique',
        'default_value',
        'validation_json',
        'config_json',
        'retired_in_schema_version',
        'archived_at',
      ])
      .where('tenant_id', '=', input.tenantId)
      .where('entity_type_id', 'in', entityTypeIds)
    query = input.boardId
      ? query.where((eb) =>
          eb.or([eb('board_id', 'is', null), eb('board_id', '=', input.boardId!)])
        )
      : query.where('board_id', 'is', null)
    fields = await query.execute()
  }
  const fieldIds = fields.map((field) => field.id)
  const options =
    fieldIds.length === 0
      ? []
      : await input.db
          .selectFrom('entity_field_option')
          .select(['field_definition_id', 'key', 'label', 'color', 'sort_order', 'is_default'])
          .where('tenant_id', '=', input.tenantId)
          .where('field_definition_id', 'in', fieldIds)
          .orderBy('field_definition_id', 'asc')
          .orderBy('sort_order', 'asc')
          .orderBy('key', 'asc')
          .execute()
  return {
    storage_present: true,
    entity_types: entityTypes,
    fields,
    options,
    native_adapters: await censusBoardNativeEntityAdapters(input.db),
  }
}

export class BoardManifestDryRunService {
  constructor(
    private readonly dependencies: BoardManifestDryRunDependencies = {
      boardService,
      inspectInstallBinding: (input) => boardManifestApplyService.inspectBindingForDryRun(input),
      readSnapshot: (input) => readSnapshotFromDatabase({ db: getDatabase(), ...input }),
    }
  ) {}

  async dryRun(input: BoardManifestDryRunInput): Promise<BoardManifestDryRunResponse> {
    if (!input.tenantId || !input.principalId) {
      throw new OperationError(
        'Authenticated tenant and principal are required',
        'UNAUTHORIZED',
        401
      )
    }

    const result = safeNormalizeBoardManifestV1(input.manifest)
    if (!result.success) {
      return response(
        'invalid',
        null,
        null,
        result.issues.map((issue) => diagnostic('manifest', issue.code, issue.path, issue.message))
      )
    }

    const board =
      input.target.mode === 'existing'
        ? await this.dependencies.boardService.get(input.target.board_id, input.tenantId, {
            canonical: true,
            includeArchived: true,
          })
        : null
    if (input.target.mode === 'existing' && !board) {
      // Same response for absent and foreign-tenant IDs; do not disclose another tenant's Board.
      throw new OperationError('Board not found', 'NOT_FOUND', 404)
    }

    const summary = manifestSummary(result.manifest, result.hash_input)
    const resolvedTarget = targetResult(input.target, result.manifest, board)
    let boardForCompare = board
    const binding = await this.dependencies.inspectInstallBinding({
      tenantId: input.tenantId,
      target: input.target,
      manifest: result.manifest,
      hashInput: result.hash_input,
    })
    if (input.target.mode === 'new' && binding.boardId) {
      boardForCompare = await this.dependencies.boardService.get(binding.boardId, input.tenantId, {
        canonical: true,
        includeArchived: true,
      })
    }

    let snapshot: BoardManifestDryRunSnapshot
    try {
      snapshot = await this.dependencies.readSnapshot({
        tenantId: input.tenantId,
        boardId: boardForCompare?.id ?? null,
        entityTypeKeys: result.manifest.entity_types.map((entityType) => entityType.key),
      })
    } catch {
      return response(
        'unavailable',
        resolvedTarget,
        summary,
        [
          ...binding.diagnostics,
          diagnostic(
            'unavailable',
            'current_state_unavailable',
            [],
            'The current tenant schema could not be read; no conflict or readiness result is available.'
          ),
        ],
        binding.install_binding
      )
    }

    const diagnostics = [
      ...binding.diagnostics,
      ...compareManifest(result.manifest, input.target, boardForCompare, snapshot, binding),
    ]
    const status: BoardManifestDryRunResponse['status'] = diagnostics.some(
      (item) => item.kind === 'unavailable'
    )
      ? 'unavailable'
      : diagnostics.some((item) => item.kind === 'conflict')
        ? 'blocked'
        : 'ready'
    return response(status, resolvedTarget, summary, diagnostics, binding.install_binding)
  }
}

export const boardManifestDryRunService = new BoardManifestDryRunService()
