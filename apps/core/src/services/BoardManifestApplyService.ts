import { createHash } from 'node:crypto'
import { sql, type Kysely, type Transaction } from 'kysely'
import {
  BOARD_MANIFEST_V1_HASH_INPUT_VERSION,
  BoardManifestApplyResponseSchema,
  BoardManifestDryRunInstallBinding,
  safeNormalizeBoardManifestV1,
  type BoardManifestApplyResponse,
  type BoardManifestApplyTargetResult,
  type BoardManifestDryRunDiagnostic,
  type BoardManifestDryRunManifestSummary,
  type BoardManifestDryRunTarget,
  type CanonicalBoardManifestV1,
  stableStringifyPortable,
} from '@sara/contracts'

import { type Database, getDatabase } from '../config/database'
import { OperationError } from '../utils/errors'
import { boardService } from './BoardService'
import type { EntitySchemaActor } from './EntitySchemaService'
import { entitySchemaService } from './EntitySchemaService'
import type { BoardViewPrincipalContext } from './BoardViewConfigService'
import { boardViewConfigService } from './BoardViewConfigService'
import { entityValueService } from './EntityValueService'
import { auditLogService } from './logging/AuditLogService'

type InstallBindingRow = {
  tenant_id: string
  source: string
  portable_board_key: string
  board_id: string
  manifest_contract: string
  hash_input_version: string
  source_revision: string | null
  normalized_hash: string
  managed_snapshot: unknown
  binding_revision: number | string | bigint
  applied_by: string
}

type ManagedRecord = {
  record_id: string
  object_ref_id: string
  board_membership_id: string
}
type ManagedResources = {
  version: 1
  board_id: string | null
  entity_type_id: string | null
  field_ids: string[]
  view_ids: string[]
  records: ManagedRecord[]
  fingerprint: string
}

export interface BoardManifestApplyInput {
  readonly tenantId: string
  readonly actor: EntitySchemaActor
  readonly principal: BoardViewPrincipalContext
  readonly traceId: string
  readonly target: BoardManifestDryRunTarget
  readonly manifest: unknown
  readonly expectedCurrentHash: string | null
}

export interface BoardManifestTargetAuthorityInput {
  readonly tenantId: string
  readonly principal: BoardViewPrincipalContext
  readonly target: BoardManifestDryRunTarget
  readonly manifest: unknown
}

export interface BoardManifestDryRunBindingInput {
  readonly tenantId: string
  readonly target: BoardManifestDryRunTarget
  readonly manifest: CanonicalBoardManifestV1
  readonly hashInput: string
}

/** Internal read-only projection consumed by the canonical manifest dry-run service. */
export interface BoardManifestDryRunBindingResult {
  readonly install_binding: BoardManifestDryRunInstallBinding
  readonly diagnostics: readonly BoardManifestDryRunDiagnostic[]
  readonly boardId: string | null
  readonly allowOwnedFieldReuse: boolean
  readonly ownedFieldIds: readonly string[]
}

type BoardServicePort = Pick<
  typeof boardService,
  'createWithinTransaction' | 'getForShareWithinTransaction' | 'get'
>
type EntitySchemaServicePort = Pick<
  typeof entitySchemaService,
  'createEntityTypeWithinTransaction' | 'createFieldWithinTransaction'
>
type EntityValueServicePort = Pick<typeof entityValueService, 'createRecordWithinTransaction'>
type BoardViewConfigServicePort = Pick<typeof boardViewConfigService, 'createViewWithinTransaction'>
type AuditLogServicePort = Pick<typeof auditLogService, 'logMutation'>

interface BoardManifestInstallStore {
  read(
    trx: Transaction<Database>,
    input: { tenantId: string; source: string; boardKey: string },
    lock: 'none' | 'share' | 'update'
  ): Promise<InstallBindingRow | null>
  readByBoard(
    trx: Transaction<Database>,
    tenantId: string,
    boardId: string,
    lock: 'none' | 'share' | 'update'
  ): Promise<InstallBindingRow | null>
  insert(
    trx: Transaction<Database>,
    row: {
      tenantId: string
      source: string
      boardKey: string
      boardId: string
      sourceRevision: string | null
      normalizedHash: string
      snapshot: ManagedResources
      appliedBy: string
    }
  ): Promise<void>
}

interface BoardManifestApplyDependencies {
  readonly db: Kysely<Database>
  readonly boards: BoardServicePort
  readonly schema: EntitySchemaServicePort
  readonly values: EntityValueServicePort
  readonly views: BoardViewConfigServicePort
  readonly audit: AuditLogServicePort
  readonly store: BoardManifestInstallStore
}

const applyStore: BoardManifestInstallStore = {
  async read(trx, input, lock) {
    const result =
      lock === 'update'
        ? await sql<InstallBindingRow>`select tenant_id, source, portable_board_key, board_id,
            manifest_contract, hash_input_version, source_revision, normalized_hash,
            managed_snapshot, binding_revision, applied_by
          from public.board_manifest_install
          where tenant_id = ${input.tenantId}
            and source_sha256 = ${sourceDigest(input.source)}
            and portable_board_key = ${input.boardKey}
          for update`.execute(trx)
        : lock === 'share'
          ? await sql<InstallBindingRow>`select tenant_id, source, portable_board_key, board_id,
            manifest_contract, hash_input_version, source_revision, normalized_hash,
            managed_snapshot, binding_revision, applied_by
          from public.board_manifest_install
          where tenant_id = ${input.tenantId}
            and source_sha256 = ${sourceDigest(input.source)}
            and portable_board_key = ${input.boardKey}
          for share`.execute(trx)
          : await sql<InstallBindingRow>`select tenant_id, source, portable_board_key, board_id,
            manifest_contract, hash_input_version, source_revision, normalized_hash,
            managed_snapshot, binding_revision, applied_by
          from public.board_manifest_install
          where tenant_id = ${input.tenantId}
            and source_sha256 = ${sourceDigest(input.source)}
            and portable_board_key = ${input.boardKey}`.execute(trx)
    return result.rows[0] ?? null
  },
  async readByBoard(trx, tenantId, boardId, lock) {
    const result =
      lock === 'update'
        ? await sql<InstallBindingRow>`select tenant_id, source, portable_board_key, board_id,
            manifest_contract, hash_input_version, source_revision, normalized_hash,
            managed_snapshot, binding_revision, applied_by
          from public.board_manifest_install
          where tenant_id = ${tenantId} and board_id = ${boardId}
          limit 1 for update`.execute(trx)
        : lock === 'share'
          ? await sql<InstallBindingRow>`select tenant_id, source, portable_board_key, board_id,
            manifest_contract, hash_input_version, source_revision, normalized_hash,
            managed_snapshot, binding_revision, applied_by
          from public.board_manifest_install
          where tenant_id = ${tenantId} and board_id = ${boardId}
            limit 1 for share`.execute(trx)
          : await sql<InstallBindingRow>`select tenant_id, source, portable_board_key, board_id,
            manifest_contract, hash_input_version, source_revision, normalized_hash,
            managed_snapshot, binding_revision, applied_by
          from public.board_manifest_install
          where tenant_id = ${tenantId} and board_id = ${boardId}
            limit 1`.execute(trx)
    return result.rows[0] ?? null
  },
  async insert(trx, row) {
    await sql`insert into public.board_manifest_install
        (tenant_id, source, source_sha256, portable_board_key, board_id, manifest_contract,
         hash_input_version, source_revision, normalized_hash, managed_snapshot,
         binding_revision, applied_by, applied_at)
      values (${row.tenantId}, ${row.source}, ${sourceDigest(row.source)}, ${row.boardKey}, ${row.boardId},
        'board-manifest.v1', ${BOARD_MANIFEST_V1_HASH_INPUT_VERSION},
        ${row.sourceRevision}, ${row.normalizedHash},
        cast(${JSON.stringify(row.snapshot)} as jsonb), 1, ${row.appliedBy}, now())`.execute(trx)
  },
}

function diagnostic(
  kind: BoardManifestDryRunDiagnostic['kind'],
  code: string,
  path: readonly (string | number)[],
  message: string
): BoardManifestDryRunDiagnostic {
  return { kind, code, path: [...path], message }
}

function summary(
  manifest: CanonicalBoardManifestV1,
  hashInput: string
): BoardManifestDryRunManifestSummary {
  return {
    board_key: manifest.board.key,
    name: manifest.board.name,
    primary_entity_type_key: manifest.board.primary_entity_type_key,
    manifest_hash: createHash('sha256').update(hashInput, 'utf8').digest('hex'),
    source: manifest.sync.source,
    revision: manifest.sync.revision,
    counts: {
      entity_types: manifest.entity_types.length,
      fields: manifest.fields.length,
      views: manifest.views.length,
      relations: manifest.relations.length,
      formulas: manifest.formulas.length,
      templates: manifest.templates.length,
      seed_records: manifest.seed_records.length,
    },
  }
}

function sourceDigest(source: string): string {
  return createHash('sha256').update(source, 'utf8').digest('hex')
}

function response(
  status: BoardManifestApplyResponse['status'],
  target: BoardManifestApplyTargetResult | null,
  manifest: BoardManifestApplyResponse['manifest'],
  diagnostics: readonly BoardManifestDryRunDiagnostic[]
): BoardManifestApplyResponse {
  return BoardManifestApplyResponseSchema.parse({
    contract: 'board-manifest-apply.v1',
    status,
    target,
    manifest,
    diagnostics: diagnostics.slice(0, 100),
  })
}

class ApplyRefusal extends Error {
  constructor(readonly result: BoardManifestApplyResponse) {
    super('Manifest Apply was refused; the caller-owned transaction must roll back')
    this.name = 'ApplyRefusal'
  }
}

function refuse(
  status: 'conflict' | 'unavailable',
  target: BoardManifestApplyTargetResult | null,
  manifest: BoardManifestApplyResponse['manifest'],
  code: string,
  path: readonly (string | number)[],
  message: string
): never {
  throw new ApplyRefusal(
    response(status, target, manifest, [diagnostic(status, code, path, message)])
  )
}

function stableSnapshot(value: unknown): string {
  const normalize = (member: unknown): unknown => {
    if (member instanceof Date) return member.toISOString()
    if (typeof member === 'bigint') return String(member)
    if (Array.isArray(member)) return member.map(normalize)
    if (member !== null && typeof member === 'object') {
      return Object.fromEntries(
        Object.entries(member as Record<string, unknown>)
          .filter(([, nested]) => nested !== undefined)
          .sort(([left], [right]) => left.localeCompare(right))
          .map(([key, nested]) => [key, normalize(nested)])
      )
    }
    return member
  }
  return stableStringifyPortable(normalize(value))
}

function readManagedResources(value: unknown): ManagedResources | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const candidate = value as Partial<ManagedResources>
  if (
    candidate.version !== 1 ||
    !(candidate.board_id === null || typeof candidate.board_id === 'string') ||
    !(candidate.entity_type_id === null || typeof candidate.entity_type_id === 'string') ||
    !Array.isArray(candidate.field_ids) ||
    !candidate.field_ids.every((id) => typeof id === 'string') ||
    !Array.isArray(candidate.view_ids) ||
    !candidate.view_ids.every((id) => typeof id === 'string') ||
    !Array.isArray(candidate.records) ||
    !candidate.records.every(
      (record) =>
        !!record &&
        typeof record.record_id === 'string' &&
        typeof record.object_ref_id === 'string' &&
        typeof record.board_membership_id === 'string'
    ) ||
    typeof candidate.fingerprint !== 'string'
  ) {
    return null
  }
  return candidate as ManagedResources
}

function missingBindingTable(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const candidate = error as { code?: unknown; message?: unknown; cause?: unknown }
  if (
    candidate.code === '42P01' &&
    typeof candidate.message === 'string' &&
    candidate.message.includes('board_manifest_install')
  ) {
    return true
  }
  return candidate.cause !== undefined && missingBindingTable(candidate.cause)
}

function bindingContractDiagnostic(
  binding: InstallBindingRow
): { readonly status: 'conflict'; readonly diagnostic: BoardManifestDryRunDiagnostic } | null {
  return binding.manifest_contract === 'board-manifest.v1' &&
    binding.hash_input_version === BOARD_MANIFEST_V1_HASH_INPUT_VERSION
    ? null
    : {
        status: 'conflict',
        diagnostic: diagnostic(
          'conflict',
          'manifest_contract_mismatch',
          ['sync'],
          'The installed manifest binding uses an unsupported contract or hash version.'
        ),
      }
}

function changedRevisionDiagnostic(
  binding: InstallBindingRow,
  manifestHash: string,
  manifestRevision: string | null
): {
  readonly status: 'conflict' | 'unavailable'
  readonly diagnostic: BoardManifestDryRunDiagnostic
} | null {
  if (binding.normalized_hash === manifestHash) return null
  return binding.source_revision !== null && binding.source_revision === manifestRevision
    ? {
        status: 'conflict',
        diagnostic: diagnostic(
          'conflict',
          'source_revision_reused',
          ['sync', 'revision'],
          'Changed content cannot reuse the installed non-null source revision.'
        ),
      }
    : {
        status: 'unavailable',
        diagnostic: diagnostic(
          'unavailable',
          'owned_resource_updates_unavailable',
          ['sync'],
          'Changed-resource updates are not mapped to canonical transaction writers in this Apply slice.'
        ),
      }
}

function supportedManifest(manifest: CanonicalBoardManifestV1): BoardManifestApplyResponse | null {
  const diagnostics: BoardManifestDryRunDiagnostic[] = []
  const add = (path: string, code: string, message: string) =>
    diagnostics.push(diagnostic('unavailable', code, [path], message))

  if (
    manifest.entity_types.length !== 1 ||
    manifest.entity_types[0]?.key !== manifest.board.primary_entity_type_key ||
    manifest.entity_types[0]?.disposition !== 'create' ||
    manifest.entity_types[0]?.entity_kind !== 'custom' ||
    !manifest.entity_types[0]?.title_field_key
  ) {
    add(
      'entity_types',
      'entity_type_mapping_unavailable',
      'This Apply slice supports one custom primary entity type created through the canonical schema writer.'
    )
  }
  if (manifest.scopes.length > 0) {
    add(
      'scopes',
      'scope_mapping_unavailable',
      'Portable Board scopes are not mapped in this Apply slice.'
    )
  }
  if (manifest.relations.length > 0 || manifest.fields.some((field) => field.relation !== null)) {
    add(
      'relations',
      'relation_mapping_unavailable',
      'Portable relations are not mapped in this Apply slice.'
    )
  }
  if (manifest.formulas.length > 0) {
    add(
      'formulas',
      'formula_mapping_unavailable',
      'Portable formulas are not mapped in this Apply slice.'
    )
  }
  if (manifest.templates.length > 0) {
    add(
      'templates',
      'template_mapping_unavailable',
      'Template resources are not mapped in this Apply slice.'
    )
  }
  if (manifest.permissions !== null || manifest.sync.projection !== null) {
    add(
      'permissions',
      'policy_mapping_unavailable',
      'Portable permissions and external projections are not mapped in this Apply slice.'
    )
  }
  if (manifest.views.some((view) => view.state !== 'active' || view.saved_view === null)) {
    add(
      'views',
      'view_mapping_unavailable',
      'Only active views with a validated saved configuration are mapped in this Apply slice.'
    )
  }
  if (manifest.board.default_view_key !== null || manifest.views.some((view) => view.is_default)) {
    add(
      'views',
      'default_view_mapping_unavailable',
      'Default-view replacement is not available through the current canonical transaction writer.'
    )
  }
  if (manifest.fields.some((field) => field.is_read_only)) {
    add(
      'fields',
      'readonly_field_mapping_unavailable',
      'Derived and read-only fields are not mapped.'
    )
  }
  if (
    manifest.fields.some(
      (field) => field.entity_type_key !== manifest.board.primary_entity_type_key
    )
  ) {
    add(
      'fields',
      'field_type_mapping_unavailable',
      'Fields outside the primary type are not mapped in this Apply slice.'
    )
  }
  if (
    manifest.seed_records.some(
      (record) => record.entity_type_key !== manifest.board.primary_entity_type_key
    )
  ) {
    add(
      'seed_records',
      'seed_type_mapping_unavailable',
      'Only primary-type seed records are mapped.'
    )
  }
  return diagnostics.length === 0 ? null : response('unavailable', null, null, diagnostics)
}

function targetResult(
  target: BoardManifestDryRunTarget,
  boardId: string,
  boardName: string
): BoardManifestApplyTargetResult {
  return { mode: target.mode, board_id: boardId, name: boardName }
}

export class BoardManifestApplyService {
  constructor(
    private readonly dependencies: BoardManifestApplyDependencies = {
      db: getDatabase(),
      boards: boardService,
      schema: entitySchemaService,
      values: entityValueService,
      views: boardViewConfigService,
      audit: auditLogService,
      store: applyStore,
    }
  ) {}

  /**
   * Project the canonical current install binding for preview without taking row locks. This is
   * the single binding authority used by dry-run; Apply repeats the same checks under its write
   * transaction before changing any schema or Board state.
   */
  async inspectBindingForDryRun(
    input: BoardManifestDryRunBindingInput
  ): Promise<BoardManifestDryRunBindingResult> {
    if (!input.tenantId) {
      throw new OperationError('Authenticated tenant is required', 'UNAUTHORIZED', 401)
    }
    const manifestHash = summary(input.manifest, input.hashInput).manifest_hash
    try {
      return await this.dependencies.db
        .transaction()
        .setAccessMode('read only')
        .execute(async (trx) => {
          const binding = await this.dependencies.store.read(
            trx,
            {
              tenantId: input.tenantId,
              source: input.manifest.sync.source,
              boardKey: input.manifest.board.key,
            },
            'none'
          )
          const diagnostics: BoardManifestDryRunDiagnostic[] = []
          const result = (
            installBinding: BoardManifestDryRunInstallBinding,
            boardId: string | null,
            allowOwnedFieldReuse = false,
            ownedFieldIds: readonly string[] = []
          ): BoardManifestDryRunBindingResult => ({
            install_binding: installBinding,
            diagnostics: diagnostics.slice(0, 100),
            boardId,
            allowOwnedFieldReuse,
            ownedFieldIds,
          })

          if (binding && binding.source !== input.manifest.sync.source) {
            diagnostics.push(
              diagnostic(
                'conflict',
                'source_digest_collision',
                ['sync', 'source'],
                'The manifest source digest identifies a different stored source; Apply is refused.'
              )
            )
            return result({ state: 'unavailable' }, null)
          }

          const targetBoardId =
            input.target.mode === 'existing' ? input.target.board_id : (binding?.board_id ?? null)
          const selectedBoard = targetBoardId
            ? await this.dependencies.boards.get(targetBoardId, input.tenantId, {
                canonical: true,
                includeArchived: true,
              })
            : null
          if (input.target.mode === 'existing' && !selectedBoard) {
            throw new OperationError('Board not found', 'NOT_FOUND', 404)
          }
          if (binding && !selectedBoard) {
            diagnostics.push(
              diagnostic(
                'conflict',
                'bound_board_unavailable',
                ['target'],
                'The installed Board binding is not available in the current tenant.'
              )
            )
          }
          if (selectedBoard?.archived_at !== null && selectedBoard) {
            diagnostics.push(
              diagnostic(
                'conflict',
                'target_archived',
                ['target', 'board_id'],
                'The selected or installed Board is archived.'
              )
            )
          }

          const bindingForTargetBoard =
            input.target.mode === 'existing'
              ? await this.dependencies.store.readByBoard(
                  trx,
                  input.tenantId,
                  input.target.board_id,
                  'none'
                )
              : null
          if (
            bindingForTargetBoard &&
            (bindingForTargetBoard.source !== input.manifest.sync.source ||
              bindingForTargetBoard.portable_board_key !== input.manifest.board.key)
          ) {
            diagnostics.push(
              diagnostic(
                'conflict',
                'board_already_bound',
                ['target'],
                'The selected Board is already owned by another manifest binding.'
              )
            )
          }
          if (
            binding &&
            input.target.mode === 'existing' &&
            binding.board_id !== input.target.board_id
          ) {
            diagnostics.push(
              diagnostic(
                'conflict',
                'binding_target_mismatch',
                ['target', 'board_id'],
                'The manifest is already bound to a different Board.'
              )
            )
          }

          if (!binding) {
            return result(
              { state: 'unbound' },
              input.target.mode === 'existing' ? input.target.board_id : null
            )
          }

          const contractDiagnostic = bindingContractDiagnostic(binding)
          if (contractDiagnostic) diagnostics.push(contractDiagnostic.diagnostic)

          const snapshot = readManagedResources(binding.managed_snapshot)
          if (
            !snapshot ||
            (await this.fingerprintResources(trx, input.tenantId, snapshot)) !==
              snapshot.fingerprint
          ) {
            diagnostics.push(
              diagnostic(
                'conflict',
                'managed_resource_drift',
                [],
                'A resource owned by this manifest install has changed or is unavailable.'
              )
            )
          }
          const contentDiagnostic = changedRevisionDiagnostic(
            binding,
            manifestHash,
            input.manifest.sync.revision
          )
          if (contentDiagnostic) diagnostics.push(contentDiagnostic.diagnostic)

          const canReuseOwnedFields =
            binding.source === input.manifest.sync.source &&
            (input.target.mode === 'new' || binding.board_id === input.target.board_id) &&
            bindingContractDiagnostic(binding) === null &&
            changedRevisionDiagnostic(binding, manifestHash, input.manifest.sync.revision) ===
              null &&
            binding.normalized_hash === manifestHash &&
            Boolean(snapshot) &&
            diagnostics.length === 0
          return result(
            {
              state: 'bound',
              board_id: binding.board_id,
              current_hash: binding.normalized_hash,
            },
            input.target.mode === 'existing' ? input.target.board_id : binding.board_id,
            canReuseOwnedFields,
            canReuseOwnedFields ? (snapshot?.field_ids ?? []) : []
          )
        })
    } catch (error) {
      if (missingBindingTable(error)) {
        return {
          install_binding: { state: 'unavailable' },
          diagnostics: [
            diagnostic(
              'unavailable',
              'install_storage_unavailable',
              ['sync'],
              'The canonical manifest install binding table is not installed.'
            ),
          ],
          boardId: input.target.mode === 'existing' ? input.target.board_id : null,
          allowOwnedFieldReuse: false,
          ownedFieldIds: [],
        }
      }
      return {
        install_binding: { state: 'unavailable' },
        diagnostics: [
          diagnostic(
            'unavailable',
            'install_binding_unavailable',
            ['sync'],
            'The current manifest install binding could not be read.'
          ),
        ],
        boardId: input.target.mode === 'existing' ? input.target.board_id : null,
        allowOwnedFieldReuse: false,
        ownedFieldIds: [],
      }
    }
  }

  /**
   * Recheck the selected target before CoreEngine's idempotency lookup. A prior response is not
   * authority: the active tenant Board and any existing binding are checked again on every replay.
   */
  async assertTargetAuthority(input: BoardManifestTargetAuthorityInput): Promise<void> {
    if (!input.tenantId || !input.principal.id) {
      throw new OperationError(
        'Authenticated tenant and principal are required',
        'UNAUTHORIZED',
        401
      )
    }
    const normalized = safeNormalizeBoardManifestV1(input.manifest)
    if (!normalized.success) {
      throw new OperationError('The Board manifest is invalid', 'VALIDATION_ERROR', 400)
    }
    try {
      await this.dependencies.db
        .transaction()
        .setAccessMode('read only')
        .execute(async (trx) => {
          const binding = await this.dependencies.store.read(
            trx,
            {
              tenantId: input.tenantId,
              source: normalized.manifest.sync.source,
              boardKey: normalized.manifest.board.key,
            },
            'none'
          )
          if (binding && binding.source !== normalized.manifest.sync.source) {
            throw new OperationError(
              'The manifest source digest collides with a different installed source',
              'CONFLICT',
              409
            )
          }
          const selectedBoardId =
            input.target.mode === 'existing' ? input.target.board_id : binding?.board_id
          if (!selectedBoardId) return
          const selected = await this.dependencies.boards.get(selectedBoardId, input.tenantId, {
            canonical: true,
          })
          if (!selected) throw new OperationError('Board not found', 'NOT_FOUND', 404)
          if (!selected.primary_entity_type_id) {
            throw new OperationError(
              'The selected Board has no active primary entity type',
              'CONFLICT',
              409
            )
          }
          const primaryType = await trx
            .selectFrom('entity_type_definition')
            .select(['key', 'entity_kind', 'backing_type', 'status', 'archived_at'])
            .where('tenant_id', '=', input.tenantId)
            .where('id', '=', selected.primary_entity_type_id)
            .executeTakeFirst()
          if (
            !primaryType ||
            primaryType.status !== 'active' ||
            primaryType.archived_at !== null ||
            primaryType.key !== normalized.manifest.board.primary_entity_type_key ||
            primaryType.entity_kind !== 'custom' ||
            primaryType.backing_type !== 'generic_record'
          ) {
            throw new OperationError(
              'The selected Board primary type does not match the manifest',
              'CONFLICT',
              409
            )
          }
          if (
            input.target.mode === 'existing' &&
            binding &&
            binding.board_id !== input.target.board_id
          ) {
            throw new OperationError('The manifest is bound to a different Board', 'CONFLICT', 409)
          }
          if (input.target.mode === 'existing' && !binding) {
            const otherBinding = await this.dependencies.store.readByBoard(
              trx,
              input.tenantId,
              input.target.board_id,
              'none'
            )
            if (otherBinding) {
              throw new OperationError(
                'This Board is already owned by another manifest binding',
                'CONFLICT',
                409
              )
            }
          }
        })
    } catch (error) {
      if (missingBindingTable(error)) {
        throw new OperationError(
          'Manifest install storage is not installed',
          'FEATURE_DISABLED',
          503
        )
      }
      throw error
    }
  }

  async apply(input: BoardManifestApplyInput): Promise<BoardManifestApplyResponse> {
    if (
      !input.tenantId ||
      !input.principal.id ||
      input.actor.type !== 'user' ||
      input.actor.id !== input.principal.id
    ) {
      throw new OperationError(
        'A matching authenticated human principal is required',
        'FORBIDDEN',
        403
      )
    }
    const normalized = safeNormalizeBoardManifestV1(input.manifest)
    if (!normalized.success) {
      throw new OperationError('The Board manifest is invalid', 'VALIDATION_ERROR', 400)
    }
    const manifest = normalized.manifest
    const summaryValue = summary(manifest, normalized.hash_input)
    const unsupported = supportedManifest(manifest)
    if (unsupported) return unsupported
    const titleKey = manifest.entity_types[0]!.title_field_key
    if (
      manifest.seed_records.some((seed) => {
        const title = seed.entries.find((entry) => entry.field_key === titleKey)?.value
        return !title || typeof title.text !== 'string'
      })
    ) {
      return response('conflict', null, summaryValue, [
        diagnostic(
          'conflict',
          'seed_title_missing',
          ['seed_records'],
          'Every seed record must provide a text value for the canonical title field.'
        ),
      ])
    }
    if (!/^[0-9a-f]{64}$/.test(summaryValue.manifest_hash)) {
      return response('unavailable', null, summaryValue, [
        diagnostic(
          'unavailable',
          'manifest_hash_unavailable',
          [],
          'The normalized manifest hash is unavailable.'
        ),
      ])
    }

    try {
      return await this.dependencies.db.transaction().execute(async (trx) => {
        const binding = await this.dependencies.store.read(
          trx,
          {
            tenantId: input.tenantId,
            source: manifest.sync.source,
            boardKey: manifest.board.key,
          },
          'update'
        )
        if (binding && binding.source !== manifest.sync.source) {
          refuse(
            'conflict',
            null,
            summaryValue,
            'source_digest_collision',
            ['sync', 'source'],
            'The manifest source digest identifies a different stored source; no binding was changed.'
          )
        }
        let boardId: string
        let boardName: string
        let createdBoard = false
        let createdTypeId: string | null = null
        let existingTypeId: string | null = null
        const fieldIds: string[] = []
        const viewIds: string[] = []
        const records: ManagedRecord[] = []

        if (!binding && input.expectedCurrentHash !== null) {
          refuse(
            'conflict',
            null,
            summaryValue,
            'unexpected_expected_hash',
            ['expected_current_hash'],
            'An unbound install must not claim an existing manifest hash.'
          )
        }

        if (input.target.mode === 'existing') {
          const board = await this.dependencies.boards.getForShareWithinTransaction(
            trx,
            input.target.board_id,
            input.tenantId
          )
          if (!board) throw new OperationError('Board not found', 'NOT_FOUND', 404)
          boardId = board.id
          const row = await trx
            .selectFrom('task_board')
            .select(['name', 'primary_entity_type_id'])
            .where('tenant_id', '=', input.tenantId)
            .where('id', '=', boardId)
            .where('archived_at', 'is', null)
            .executeTakeFirstOrThrow()
          boardName = row.name
          if (binding && binding.board_id !== boardId) {
            refuse(
              'conflict',
              targetResult(input.target, boardId, boardName),
              summaryValue,
              'binding_target_mismatch',
              ['target'],
              'The manifest is already bound to a different Board.'
            )
          }
          if (!binding) {
            const otherBinding = await this.dependencies.store.readByBoard(
              trx,
              input.tenantId,
              boardId,
              'update'
            )
            if (otherBinding) {
              refuse(
                'conflict',
                targetResult(input.target, boardId, boardName),
                summaryValue,
                'board_already_bound',
                ['target'],
                'The selected Board is already owned by another manifest binding.'
              )
            }
          }
          if (!row.primary_entity_type_id) {
            refuse(
              'conflict',
              targetResult(input.target, boardId, boardName),
              summaryValue,
              'primary_type_missing',
              ['target'],
              'The selected Board has no active primary entity type.'
            )
          }
          const entityType = await trx
            .selectFrom('entity_type_definition')
            .selectAll()
            .where('tenant_id', '=', input.tenantId)
            .where('id', '=', row.primary_entity_type_id)
            .where('status', '=', 'active')
            .where('archived_at', 'is', null)
            .executeTakeFirst()
          if (
            !entityType ||
            entityType.key !== manifest.board.primary_entity_type_key ||
            entityType.entity_kind !== 'custom' ||
            entityType.backing_type !== 'generic_record'
          ) {
            refuse(
              'conflict',
              targetResult(input.target, boardId, boardName),
              summaryValue,
              'primary_type_mismatch',
              ['board', 'primary_entity_type_key'],
              'The selected Board does not use the manifest primary custom type.'
            )
          }
          const declaredType = manifest.entity_types[0]!
          if (
            entityType.name_singular !== declaredType.name_singular ||
            entityType.name_plural !== declaredType.name_plural ||
            entityType.title_field_id === null
          ) {
            refuse(
              'conflict',
              targetResult(input.target, boardId, boardName),
              summaryValue,
              'primary_type_definition_mismatch',
              ['entity_types', 0],
              'The selected Board primary type differs from the manifest definition.'
            )
          }
          createdTypeId = null
          existingTypeId = entityType.id
        } else if (binding) {
          const boundBoard = await this.dependencies.boards.getForShareWithinTransaction(
            trx,
            binding.board_id,
            input.tenantId
          )
          if (!boundBoard) throw new OperationError('Board not found', 'NOT_FOUND', 404)
          const row = await trx
            .selectFrom('task_board')
            .select('name')
            .where('tenant_id', '=', input.tenantId)
            .where('id', '=', binding.board_id)
            .executeTakeFirstOrThrow()
          boardId = binding.board_id
          boardName = row.name
        } else {
          const entityType = manifest.entity_types[0]!
          const typeResult = await this.dependencies.schema.createEntityTypeWithinTransaction(
            trx,
            input.tenantId,
            {
              key: entityType.key,
              name_singular: entityType.name_singular,
              name_plural: entityType.name_plural,
              description: entityType.description,
              icon: entityType.icon,
              color: entityType.color,
              title_field: {
                key: entityType.title_field_key!,
                name:
                  manifest.fields.find((field) => field.key === entityType.title_field_key)?.name ??
                  'Title',
              },
              expected_schema_version: 0,
            },
            input.actor
          )
          createdTypeId = typeResult.entity_type.id
          const boardResult = await this.dependencies.boards.createWithinTransaction(trx, {
            tenantId: input.tenantId,
            name: manifest.board.name,
            description: manifest.board.description,
            primaryEntityTypeId: createdTypeId,
            scopes: [],
          })
          boardId = boardResult
          boardName = manifest.board.name
          createdBoard = true
          const titleField = typeResult.fields.find(
            (field) => field.id === typeResult.entity_type.title_field_id
          )
          if (titleField) fieldIds.push(titleField.id)
        }

        const resolvedTarget = targetResult(input.target, boardId, boardName)
        const declaredTitle = manifest.entity_types[0]!.title_field_key
        // The title field of a pre-existing Board type is not owned by the install, so the managed
        // snapshot fingerprint cannot see it. Every outcome that vouches for the install, the exact
        // hash no-op included, has to read it again.
        const requireTitleField = async (typeId: string) => {
          const typeRow = await trx
            .selectFrom('entity_type_definition')
            .select(['id', 'schema_version', 'title_field_id'])
            .where('tenant_id', '=', input.tenantId)
            .where('id', '=', typeId)
            .where('status', '=', 'active')
            .forUpdate()
            .executeTakeFirstOrThrow()
          if (!typeRow.title_field_id) {
            refuse(
              'conflict',
              resolvedTarget,
              summaryValue,
              'title_field_missing',
              ['entity_types', 0],
              'The primary type has no active title field.'
            )
          }
          const titleFieldRow = await trx
            .selectFrom('entity_field_definition')
            .select(['id', 'key', 'field_type', 'scope', 'is_required', 'is_unique', 'archived_at'])
            .where('tenant_id', '=', input.tenantId)
            .where('entity_type_id', '=', typeId)
            .where('id', '=', typeRow.title_field_id)
            .executeTakeFirstOrThrow()
          if (
            titleFieldRow.key !== declaredTitle ||
            titleFieldRow.field_type !== 'text' ||
            titleFieldRow.scope !== 'object' ||
            !titleFieldRow.is_required ||
            titleFieldRow.is_unique ||
            titleFieldRow.archived_at !== null
          ) {
            refuse(
              'conflict',
              resolvedTarget,
              summaryValue,
              'title_field_mismatch',
              ['entity_types', 0, 'title_field_key'],
              'The installed title field differs from the manifest title identity.'
            )
          }
          return { typeRow, titleFieldRow }
        }
        if (binding) {
          if (binding.board_id !== boardId) {
            refuse(
              'conflict',
              resolvedTarget,
              summaryValue,
              'binding_target_mismatch',
              ['target'],
              'The manifest is already bound to a different Board.'
            )
          }
          const contractDiagnostic = bindingContractDiagnostic(binding)
          if (contractDiagnostic) {
            refuse(
              'conflict',
              resolvedTarget,
              summaryValue,
              contractDiagnostic.diagnostic.code,
              contractDiagnostic.diagnostic.path,
              contractDiagnostic.diagnostic.message
            )
          }
          const snapshot = readManagedResources(binding.managed_snapshot)
          if (
            !snapshot ||
            (await this.fingerprintResources(trx, input.tenantId, snapshot)) !==
              snapshot.fingerprint
          ) {
            refuse(
              'conflict',
              resolvedTarget,
              summaryValue,
              'managed_resource_drift',
              [],
              'A resource owned by this manifest install has changed or is unavailable.'
            )
          }
          if (input.expectedCurrentHash !== binding.normalized_hash) {
            refuse(
              'conflict',
              resolvedTarget,
              summaryValue,
              'manifest_hash_mismatch',
              ['expected_current_hash'],
              'The expected installed manifest hash is missing or stale.'
            )
          }
          if (binding.normalized_hash === summaryValue.manifest_hash) {
            if (existingTypeId !== null) await requireTitleField(existingTypeId)
            return response('no_op', resolvedTarget, summaryValue, [])
          }
          const contentDiagnostic = changedRevisionDiagnostic(
            binding,
            summaryValue.manifest_hash,
            manifest.sync.revision
          )!
          refuse(
            contentDiagnostic.status,
            resolvedTarget,
            summaryValue,
            contentDiagnostic.diagnostic.code,
            contentDiagnostic.diagnostic.path,
            contentDiagnostic.diagnostic.message
          )
        } else if (input.expectedCurrentHash !== null) {
          refuse(
            'conflict',
            resolvedTarget,
            summaryValue,
            'unexpected_expected_hash',
            ['expected_current_hash'],
            'An unbound install must not claim an existing manifest hash.'
          )
        }

        const typeId =
          createdTypeId ??
          (
            await trx
              .selectFrom('entity_type_definition')
              .select(['id', 'title_field_id'])
              .where('tenant_id', '=', input.tenantId)
              .where('key', '=', manifest.board.primary_entity_type_key)
              .where('status', '=', 'active')
              .executeTakeFirstOrThrow()
          ).id
        const { typeRow, titleFieldRow } = await requireTitleField(typeId)

        const fieldsByKey = new Map<
          string,
          { id: string; scope: 'object' | 'board_membership'; field_type: string }
        >([[titleFieldRow.key, { id: titleFieldRow.id, scope: 'object', field_type: 'text' }]])
        let schemaVersion = Number(typeRow.schema_version)
        for (const [index, field] of manifest.fields.entries()) {
          if (field.entity_type_key !== manifest.board.primary_entity_type_key) {
            refuse(
              'unavailable',
              targetResult(input.target, boardId, boardName),
              summaryValue,
              'field_type_mapping_unavailable',
              ['fields', index],
              'Fields outside the primary type are not mapped in this Apply slice.'
            )
          }
          if (field.key === declaredTitle) {
            if (
              field.field_type !== 'text' ||
              field.scope !== 'object' ||
              !field.is_required ||
              field.is_unique ||
              field.default_value !== null ||
              field.options.length !== 0 ||
              Object.keys(field.config).length > 0
            ) {
              refuse(
                'conflict',
                targetResult(input.target, boardId, boardName),
                summaryValue,
                'title_field_definition_mismatch',
                ['fields', index],
                'The manifest title declaration differs from the canonical title-field contract.'
              )
            }
            continue
          }
          const duplicateQuery = trx
            .selectFrom('entity_field_definition')
            .select('id')
            .where('tenant_id', '=', input.tenantId)
            .where('entity_type_id', '=', typeId)
            .where('key', '=', field.key)
            .where('archived_at', 'is', null)
          const duplicate = await (
            field.scope === 'board_membership'
              ? duplicateQuery.where('board_id', '=', boardId)
              : duplicateQuery.where('board_id', 'is', null)
          ).executeTakeFirst()
          if (duplicate) {
            refuse(
              'conflict',
              targetResult(input.target, boardId, boardName),
              summaryValue,
              'field_key_already_present',
              ['fields', index, 'key'],
              'A field with this key already exists and is not owned by this manifest binding.'
            )
          }
          const created = await this.dependencies.schema.createFieldWithinTransaction(
            trx,
            input.tenantId,
            {
              entity_type_id: typeId,
              expected_schema_version: schemaVersion,
              board_id: field.scope === 'board_membership' ? boardId : null,
              key: field.key,
              name: field.name,
              description: field.description,
              field_type: field.field_type,
              scope: field.scope,
              is_required: field.is_required,
              is_unique: field.is_unique,
              default_value: field.default_value,
              config_json: field.config,
              options: field.options.map((option) => ({
                key: option.key,
                label: option.label,
                color: option.color,
                sort_order: option.sort_order,
                is_default: option.is_default,
              })),
            },
            input.actor
          )
          const createdField = created.fields.find((candidate) => candidate.key === field.key)
          if (!createdField)
            throw new Error('Canonical schema writer did not return the created field')
          fieldsByKey.set(field.key, {
            id: createdField.id,
            scope: createdField.scope as 'object' | 'board_membership',
            field_type: createdField.field_type,
          })
          fieldIds.push(createdField.id)
          schemaVersion = created.entity_type.schema_version
        }

        for (const [index, view] of manifest.views.entries()) {
          if (!view.saved_view) continue
          const duplicate = await trx
            .selectFrom('board_view_config')
            .select('id')
            .where('tenant_id', '=', input.tenantId)
            .where('board_id', '=', boardId)
            .where('key', '=', view.key)
            .where('archived_at', 'is', null)
            .executeTakeFirst()
          if (duplicate) {
            refuse(
              'conflict',
              targetResult(input.target, boardId, boardName),
              summaryValue,
              'view_key_already_present',
              ['views', index, 'key'],
              'A saved view with this key already exists and is not owned by this manifest binding.'
            )
          }
          const config = {
            ...view.saved_view,
            schema_version: schemaVersion,
            query: {
              ...view.saved_view.query,
              scope: {
                ...view.saved_view.query.scope,
                board_id: boardId,
              },
            },
          }
          const createdView = await this.dependencies.views.createViewWithinTransaction(
            trx,
            {
              tenantId: input.tenantId,
              principal: input.principal,
              boardId,
              view: { board_id: boardId, visibility: 'private', config },
            },
            { key: view.key, name: view.name }
          )
          const viewRow = await trx
            .selectFrom('board_view_config')
            .select('id')
            .where('tenant_id', '=', input.tenantId)
            .where('board_id', '=', boardId)
            .where('key', '=', view.key)
            .where('visibility', '=', 'private')
            .where('owner_user_id', '=', input.principal.id)
            .executeTakeFirstOrThrow()
          if (createdView.board_id !== boardId)
            throw new Error('Canonical view writer returned another Board')
          viewIds.push(viewRow.id)
        }

        for (const [index, seed] of manifest.seed_records.entries()) {
          const title = seed.entries.find((entry) => entry.field_key === declaredTitle)?.value.text
          if (typeof title !== 'string') {
            refuse(
              'conflict',
              targetResult(input.target, boardId, boardName),
              summaryValue,
              'seed_title_missing',
              ['seed_records', index, 'values'],
              'A seed record must provide its canonical title value.'
            )
          }
          const duplicate = await trx
            .selectFrom('custom_entity_record')
            .select('id')
            .where('tenant_id', '=', input.tenantId)
            .where('entity_type_id', '=', typeId)
            .where('canonical_key', '=', seed.canonical_key)
            .executeTakeFirst()
          if (duplicate) {
            refuse(
              'conflict',
              targetResult(input.target, boardId, boardName),
              summaryValue,
              'seed_key_already_present',
              ['seed_records', index, 'canonical_key'],
              'A seed record with this key already exists and is not owned by this manifest binding.'
            )
          }
          const values = seed.entries
            .filter((entry) => entry.field_key !== declaredTitle)
            .map((entry) => {
              const field = fieldsByKey.get(entry.field_key)
              if (!field)
                throw new OperationError('Seed field is unavailable', 'VALIDATION_ERROR', 400)
              return {
                field: { scope: field.scope, field_id: field.id },
                value: entry.value,
              }
            })
          const createdRecord = await this.dependencies.values.createRecordWithinTransaction(
            trx,
            input.tenantId,
            {
              entity_type_id: typeId,
              title,
              canonical_key: seed.canonical_key,
              initial_values: values,
              board_id: boardId,
              expected_schema_version: schemaVersion,
            },
            input.actor
          )
          if (!createdRecord.object_ref_id) {
            throw new OperationError(
              'Custom record object reference is unavailable',
              'FEATURE_DISABLED',
              503
            )
          }
          const membership = createdRecord.initial?.membership
          if (!membership || membership.board_id !== boardId || !membership.is_active) {
            throw new OperationError(
              'Canonical record writer did not include the seed record on the selected Board',
              'FEATURE_DISABLED',
              503
            )
          }
          records.push({
            record_id: createdRecord.record.id,
            object_ref_id: createdRecord.object_ref_id,
            board_membership_id: membership.board_membership_id,
          })
        }

        const resourcesWithoutFingerprint: Omit<ManagedResources, 'fingerprint'> = {
          version: 1,
          board_id: createdBoard ? boardId : null,
          entity_type_id: createdTypeId,
          field_ids: fieldIds,
          view_ids: viewIds,
          records,
        }
        const resources: ManagedResources = {
          ...resourcesWithoutFingerprint,
          fingerprint: await this.fingerprintResources(
            trx,
            input.tenantId,
            resourcesWithoutFingerprint
          ),
        }
        await this.dependencies.store.insert(trx, {
          tenantId: input.tenantId,
          source: manifest.sync.source,
          boardKey: manifest.board.key,
          boardId,
          sourceRevision: manifest.sync.revision,
          normalizedHash: summaryValue.manifest_hash,
          snapshot: resources,
          appliedBy: input.principal.id,
        })
        const auditRevisions: {
          tableName: string
          recordPk: string
          op: 'I'
          before: null
          after: Record<string, unknown>
        }[] = []
        if (createdBoard) {
          const boardRow = await trx
            .selectFrom('task_board')
            .selectAll()
            .where('tenant_id', '=', input.tenantId)
            .where('id', '=', boardId)
            .executeTakeFirstOrThrow()
          auditRevisions.push({
            tableName: 'task_board',
            recordPk: boardId,
            op: 'I',
            before: null,
            after: { ...boardRow },
          })
        }
        if (createdTypeId) {
          const typeAuditRow = await trx
            .selectFrom('entity_type_definition')
            .selectAll()
            .where('tenant_id', '=', input.tenantId)
            .where('id', '=', createdTypeId)
            .executeTakeFirstOrThrow()
          auditRevisions.push({
            tableName: 'entity_type_definition',
            recordPk: createdTypeId,
            op: 'I',
            before: null,
            after: { ...typeAuditRow },
          })
        }
        const fieldAuditRows =
          fieldIds.length === 0
            ? []
            : await trx
                .selectFrom('entity_field_definition')
                .selectAll()
                .where('tenant_id', '=', input.tenantId)
                .where('id', 'in', fieldIds)
                .orderBy('id', 'asc')
                .execute()
        auditRevisions.push(
          ...fieldAuditRows.map((row) => ({
            tableName: 'entity_field_definition',
            recordPk: row.id,
            op: 'I' as const,
            before: null,
            after: { ...row },
          }))
        )
        if (fieldIds.length > 0) {
          const optionRows = await trx
            .selectFrom('entity_field_option')
            .selectAll()
            .where('tenant_id', '=', input.tenantId)
            .where('field_definition_id', 'in', fieldIds)
            .orderBy('field_definition_id', 'asc')
            .orderBy('id', 'asc')
            .execute()
          auditRevisions.push(
            ...optionRows.map((row) => ({
              tableName: 'entity_field_option',
              recordPk: row.id,
              op: 'I' as const,
              before: null,
              after: { ...row },
            }))
          )
        }
        const viewAuditRows =
          createdBoard || viewIds.length > 0
            ? await trx
                .selectFrom('board_view_config')
                .selectAll()
                .where('tenant_id', '=', input.tenantId)
                .where('board_id', '=', boardId)
                .$if(!createdBoard, (query) => query.where('id', 'in', viewIds))
                .orderBy('id', 'asc')
                .execute()
            : []
        auditRevisions.push(
          ...viewAuditRows.map((row) => ({
            tableName: 'board_view_config',
            recordPk: row.id,
            op: 'I' as const,
            before: null,
            after: { ...row },
          }))
        )
        const membershipIds = records.map((record) => record.board_membership_id)
        if (membershipIds.length > 0) {
          const membershipRows = await trx
            .selectFrom('board_membership')
            .selectAll()
            .where('tenant_id', '=', input.tenantId)
            .where('id', 'in', membershipIds)
            .orderBy('id', 'asc')
            .execute()
          auditRevisions.push(
            ...membershipRows.map((row) => ({
              tableName: 'board_membership',
              recordPk: row.id,
              op: 'I' as const,
              before: null,
              after: { ...row },
            }))
          )
          const originRows = await trx
            .selectFrom('board_membership_origin')
            .selectAll()
            .where('tenant_id', '=', input.tenantId)
            .where('membership_id', 'in', membershipIds)
            .orderBy('id', 'asc')
            .execute()
          auditRevisions.push(
            ...originRows.map((row) => ({
              tableName: 'board_membership_origin',
              recordPk: row.id,
              op: 'I' as const,
              before: null,
              after: { ...row },
            }))
          )
        }
        await this.dependencies.audit.logMutation(
          trx,
          {
            tenantId: input.tenantId,
            traceId: input.traceId,
            actorType: 'user',
            actorId: input.principal.id,
            source: 'board_manifest_apply',
          },
          {
            action: 'create',
            entityType: 'board_manifest_install',
            entityId: boardId,
            revisions: [
              {
                tableName: 'board_manifest_install',
                recordPk: `${input.tenantId}:${manifest.sync.source}:${manifest.board.key}`,
                op: 'I',
                before: null,
                after: {
                  board_id: boardId,
                  manifest_contract: 'board-manifest.v1',
                  hash_input_version: BOARD_MANIFEST_V1_HASH_INPUT_VERSION,
                  source_revision: manifest.sync.revision,
                  normalized_hash: summaryValue.manifest_hash,
                  binding_revision: 1,
                  managed_snapshot: resources,
                },
              },
              ...auditRevisions,
            ],
          }
        )
        const resolved = targetResult(input.target, boardId, boardName)
        return response('applied', resolved, summaryValue, [])
      })
    } catch (error) {
      if (error instanceof ApplyRefusal) return error.result
      if (missingBindingTable(error)) {
        return response('unavailable', null, summaryValue, [
          diagnostic(
            'unavailable',
            'install_storage_unavailable',
            [],
            'The approved manifest binding storage is not installed. No import was applied.'
          ),
        ])
      }
      if (error instanceof OperationError) {
        if (error.code === 'CONFLICT' || error.code === 'BOARD_SCHEMA_VERSION_CONFLICT') {
          return response('conflict', null, summaryValue, [
            diagnostic(
              'conflict',
              'canonical_writer_conflict',
              [],
              'A canonical writer refused the manifest Apply because current state changed or conflicts.'
            ),
          ])
        }
        if (error.statusCode === 503) {
          return response('unavailable', null, summaryValue, [
            diagnostic(
              'unavailable',
              'canonical_writer_unavailable',
              [],
              'A canonical writer or authority fence is unavailable for this Apply.'
            ),
          ])
        }
      }
      throw error
    }
  }

  private async fingerprintResources(
    trx: Transaction<Database>,
    tenantId: string,
    resources: Omit<ManagedResources, 'fingerprint'> | ManagedResources
  ): Promise<string> {
    const board = resources.board_id
      ? await trx
          .selectFrom('task_board')
          .select([
            'id',
            'tenant_id',
            'name',
            'description',
            'primary_entity_type_id',
            'archived_at',
          ])
          .where('tenant_id', '=', tenantId)
          .where('id', '=', resources.board_id)
          .executeTakeFirst()
      : null
    const entityType = resources.entity_type_id
      ? await trx
          .selectFrom('entity_type_definition')
          .select([
            'id',
            'tenant_id',
            'key',
            'name_singular',
            'name_plural',
            'description',
            'icon',
            'color',
            'entity_kind',
            'backing_type',
            'backing_object_type',
            'backing_table',
            'title_field_id',
            'status',
            'archived_at',
          ])
          .where('tenant_id', '=', tenantId)
          .where('id', '=', resources.entity_type_id)
          .executeTakeFirst()
      : null
    const fields =
      resources.field_ids.length === 0
        ? []
        : await trx
            .selectFrom('entity_field_definition')
            .select([
              'id',
              'tenant_id',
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
              'sort_order',
              'introduced_in_schema_version',
              'retired_in_schema_version',
              'archived_at',
            ])
            .where('tenant_id', '=', tenantId)
            .where('id', 'in', resources.field_ids)
            .orderBy('id', 'asc')
            .execute()
    const options =
      resources.field_ids.length === 0
        ? []
        : await trx
            .selectFrom('entity_field_option')
            .select([
              'field_definition_id',
              'key',
              'label',
              'color',
              'sort_order',
              'is_default',
              'archived_at',
            ])
            .where('tenant_id', '=', tenantId)
            .where('field_definition_id', 'in', resources.field_ids)
            .orderBy('field_definition_id', 'asc')
            .orderBy('sort_order', 'asc')
            .orderBy('key', 'asc')
            .execute()
    const views =
      resources.view_ids.length === 0
        ? []
        : await trx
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
              'archived_at',
            ])
            .where('tenant_id', '=', tenantId)
            .where('id', 'in', resources.view_ids)
            .orderBy('id', 'asc')
            .execute()
    const recordIds = resources.records.map((record) => record.record_id)
    const objectRefIds = resources.records.map((record) => record.object_ref_id)
    const records =
      recordIds.length === 0
        ? []
        : await trx
            .selectFrom('custom_entity_record')
            .select([
              'id',
              'tenant_id',
              'entity_type_id',
              'entity_kind',
              'title',
              'canonical_key',
              'archived_at',
            ])
            .where('tenant_id', '=', tenantId)
            .where('id', 'in', recordIds)
            .orderBy('id', 'asc')
            .execute()
    const objectRefs =
      objectRefIds.length === 0
        ? []
        : await trx
            .selectFrom('object_ref')
            .select(['id', 'tenant_id', 'object_type', 'object_id', 'deleted_at'])
            .where('tenant_id', '=', tenantId)
            .where('id', 'in', objectRefIds)
            .orderBy('id', 'asc')
            .execute()
    const membershipIds = resources.records.map((record) => record.board_membership_id)
    const memberships =
      membershipIds.length === 0
        ? []
        : await trx
            .selectFrom('board_membership')
            .select([
              'id',
              'tenant_id',
              'board_id',
              'object_ref_id',
              'is_active',
              'resolved_effect',
            ])
            .where('tenant_id', '=', tenantId)
            .where('id', 'in', membershipIds)
            .orderBy('id', 'asc')
            .execute()
    const managedObjectFieldIds = fields
      .filter((field) => field.scope === 'object')
      .map((field) => field.id)
    const managedMembershipFieldIds = fields
      .filter((field) => field.scope === 'board_membership')
      .map((field) => field.id)
    const values =
      objectRefIds.length === 0 || managedObjectFieldIds.length === 0
        ? []
        : await trx
            .selectFrom('entity_field_value')
            .select([
              'id',
              'tenant_id',
              'object_ref_id',
              'field_definition_id',
              'value_text',
              'value_number',
              'value_boolean',
              'value_date',
              'value_datetime',
              'value_date_end',
              'value_json',
              'option_id',
              'value_revision',
            ])
            .where('tenant_id', '=', tenantId)
            .where('object_ref_id', 'in', objectRefIds)
            .where('field_definition_id', 'in', managedObjectFieldIds)
            .orderBy('id', 'asc')
            .execute()
    const membershipValues =
      membershipIds.length === 0 || managedMembershipFieldIds.length === 0
        ? []
        : await trx
            .selectFrom('board_membership_field_value')
            .select([
              'id',
              'tenant_id',
              'board_id',
              'board_membership_id',
              'field_definition_id',
              'field_type',
              'field_scope',
              'field_board_id',
              'value_text',
              'value_number',
              'value_boolean',
              'value_date',
              'value_datetime',
              'value_date_end',
              'value_json',
              'option_id',
            ])
            .where('tenant_id', '=', tenantId)
            .where('board_membership_id', 'in', membershipIds)
            .where('field_definition_id', 'in', managedMembershipFieldIds)
            .orderBy('id', 'asc')
            .execute()
    const valueIds = values.map((value) => value.id)
    const valueOptions =
      valueIds.length === 0
        ? []
        : await trx
            .selectFrom('entity_field_value_option')
            .selectAll()
            .where('tenant_id', '=', tenantId)
            .where('value_id', 'in', valueIds)
            .orderBy('value_id', 'asc')
            .orderBy('sort_order', 'asc')
            .execute()
    const membershipValueIds = membershipValues.map((value) => value.id)
    const membershipValueOptions =
      membershipValueIds.length === 0
        ? []
        : await trx
            .selectFrom('board_membership_field_value_option')
            .selectAll()
            .where('tenant_id', '=', tenantId)
            .where('value_id', 'in', membershipValueIds)
            .orderBy('value_id', 'asc')
            .orderBy('sort_order', 'asc')
            .execute()
    return createHash('sha256')
      .update(
        stableSnapshot({
          board,
          entityType,
          fields,
          options,
          views,
          records,
          objectRefs,
          memberships,
          values,
          valueOptions,
          membershipValues,
          membershipValueOptions,
        }),
        'utf8'
      )
      .digest('hex')
  }
}

export const boardManifestApplyService = new BoardManifestApplyService()
