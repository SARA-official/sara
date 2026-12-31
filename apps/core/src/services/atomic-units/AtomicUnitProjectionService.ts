import { createHmac, randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'

import { AtomicUnitCompatibilityProjectionService } from './AtomicUnitCompatibilityProjectionService'
import {
  AtomicUnitProjectionRequestSchema,
  type AtomicUnitProjectionCommitResult,
  type AtomicUnitProjectionPersistence,
  type AtomicUnitProjectionPersistInput,
  type AtomicUnitProjectionRequest,
  type AtomicUnitProjectionWriterControl,
} from './AtomicUnitProjectionContracts'
import type { AtomicUnitProjectionRenderer } from './AtomicUnitProjectionRenderer'

export type {
  AtomicUnitProjectionCommitResult,
  AtomicUnitProjectionCurrentRecord,
  AtomicUnitProjectionHead,
  AtomicUnitProjectionHeadCommitResult,
  AtomicUnitProjectionHeadContext,
  AtomicUnitProjectionPersistence,
  AtomicUnitProjectionPersistInput,
  AtomicUnitProjectionRecordPersistence,
  AtomicUnitProjectionRecordTransaction,
  AtomicUnitProjectionRequest,
  AtomicUnitProjectionSelection,
  AtomicUnitProjectionTransaction,
  AtomicUnitProjectionTransitionInput,
  AtomicUnitProjectionWriterControl,
  AtomicUnitProjectionWriterStage,
  ObjectProjectionRecord,
  ObjectProjectionRecordInput,
  ObjectProjectionRecordUnit,
} from './AtomicUnitProjectionContracts'

export class AtomicUnitProjectionPersistenceError extends Error {
  readonly code:
    | 'ATOMIC_UNIT_PROJECTION_DISABLED'
    | 'ATOMIC_UNIT_PROJECTION_STALE_DECISION'
    | 'ATOMIC_UNIT_PROJECTION_STALE_SELECTION'
    | 'ATOMIC_UNIT_PROJECTION_EMPTY_SELECTION'
    | 'ATOMIC_UNIT_PROJECTION_IDEMPOTENCY_CONFLICT'
    | 'ATOMIC_UNIT_PROJECTION_HEAD_CONFLICT'

  constructor(code: AtomicUnitProjectionPersistenceError['code'], message: string) {
    super(message)
    this.name = 'AtomicUnitProjectionPersistenceError'
    this.code = code
  }
}

export class AtomicUnitProjectionService {
  private readonly projections: AtomicUnitCompatibilityProjectionService
  private readonly hashKey: Buffer

  constructor(
    private readonly persistence: AtomicUnitProjectionPersistence,
    private readonly renderer: AtomicUnitProjectionRenderer,
    hashKey: string | Buffer
  ) {
    this.hashKey = Buffer.isBuffer(hashKey) ? Buffer.from(hashKey) : Buffer.from(hashKey, 'utf8')
    this.projections = new AtomicUnitCompatibilityProjectionService(this.hashKey)
  }

  async materialize(
    request: AtomicUnitProjectionRequest
  ): Promise<AtomicUnitProjectionCommitResult> {
    const parsed = AtomicUnitProjectionRequestSchema.parse(request)
    const headKeyHash = this.hash('projection-head-v1', {
      tenant_id: parsed.tenantId,
      workspace_key: parsed.workspaceKey,
      object_ref_id: parsed.objectRefId,
      projection_type: parsed.projectionType,
      language: parsed.language,
    })

    return this.persistence.transaction(async (transaction) => {
      await transaction.lockProjection(headKeyHash)
      this.assertWriterControl(parsed, await transaction.lockWriterControl(parsed))
      const selection = await transaction.lockCurrentSelection(parsed)
      if (selection.units.length === 0) {
        throw new AtomicUnitProjectionPersistenceError(
          'ATOMIC_UNIT_PROJECTION_EMPTY_SELECTION',
          'A current projection requires at least one eligible selected unit.'
        )
      }
      const selectionRevision = this.hash(
        'projection-selection-v1',
        [...selection.heads].sort((left, right) =>
          left.headKeyHash.localeCompare(right.headKeyHash)
        )
      )
      if (
        parsed.expectedSelectionRevision &&
        parsed.expectedSelectionRevision !== selectionRevision
      ) {
        throw new AtomicUnitProjectionPersistenceError(
          'ATOMIC_UNIT_PROJECTION_STALE_SELECTION',
          'The current Atomic Unit head set changed before projection persistence.'
        )
      }

      const projection = this.projections.build(
        this.renderer.render({
          tenant_scope_hash: parsed.tenantScopeHash,
          record_type: parsed.recordType,
          object_family: parsed.objectFamily,
          primary_entity_id_hash: parsed.primaryEntityIdHash,
          projection_contract_version: parsed.projectionContractVersion,
          selection_revision: selectionRevision,
          language: parsed.language,
          label_registry_version: parsed.labelRegistryVersion,
          renderer_version: parsed.rendererVersion,
          model: parsed.model,
          prompt_version: parsed.promptVersion,
          title: parsed.title,
          coverage: parsed.coverage,
          omissions: {
            count: parsed.omissions.count,
            reasons: parsed.omissions.reasons,
            continuation_ref: parsed.omissions.continuationRef,
          },
          selected_units: selection.units,
          legacy_fallback_record_id: parsed.legacyFallbackRecordId,
        })
      )
      if (projection.projection_state !== 'shadow_ready') {
        throw new AtomicUnitProjectionPersistenceError(
          'ATOMIC_UNIT_PROJECTION_STALE_SELECTION',
          `Projection input is not current: ${projection.projection_state}.`
        )
      }
      const persistenceIdentityHash = this.hash('projection-persistence-v1', {
        projection_id: projection.projection_id,
        writer_decision_id: parsed.expectedDecisionId,
        writer_decision_revision: parsed.expectedDecisionRevision,
      })
      const existing = await transaction.findProjection(parsed, persistenceIdentityHash)
      const persisted: AtomicUnitProjectionPersistInput = existing ?? {
        id: randomUUID(),
        persistenceIdentityHash,
        request: parsed,
        projection,
        selectedUnits: selection.units,
      }
      if (
        existing &&
        (existing.projection.lineage.selection_revision !== selectionRevision ||
          !isDeepStrictEqual(
            { ...existing.projection, generated_at: projection.generated_at },
            projection
          ))
      ) {
        throw new AtomicUnitProjectionPersistenceError(
          'ATOMIC_UNIT_PROJECTION_IDEMPOTENCY_CONFLICT',
          'Projection identity resolved to unequal immutable content.'
        )
      }
      if (!existing) {
        await transaction.insertProjection(persisted)
        await transaction.insertProjectionUnits(persisted)
      }

      const prior = await transaction.lockProjectionHead(headKeyHash)
      if (
        prior?.projectionId === persisted.id &&
        prior.selectionRevision === selectionRevision &&
        prior.exposureState === 'current'
      ) {
        return {
          projectionId: persisted.id,
          headVersion: prior.headVersion,
          projection: persisted.projection,
          selectionRevision,
          exactRetry: true,
        }
      }
      const transition = {
        request: parsed,
        headKeyHash,
        projectionId: persisted.id,
        prior,
        selectionRevision,
      }
      const headCommit = await transaction.commitProjectionHead(transition)
      if (headCommit.status === 'head_conflict') {
        throw new AtomicUnitProjectionPersistenceError(
          'ATOMIC_UNIT_PROJECTION_HEAD_CONFLICT',
          'Projection head changed after the locked selection was rendered.'
        )
      }
      return {
        projectionId: persisted.id,
        headVersion: headCommit.headVersion,
        projection: persisted.projection,
        selectionRevision,
        exactRetry: headCommit.status === 'exact_retry' || Boolean(existing),
      }
    })
  }

  private hash(domain: string, value: unknown): string {
    return createHmac('sha256', this.hashKey)
      .update(domain)
      .update('\u0000')
      .update(JSON.stringify(value))
      .digest('hex')
  }

  private assertWriterControl(
    request: AtomicUnitProjectionRequest,
    control: AtomicUnitProjectionWriterControl | null
  ): void {
    if (!control || control.stage === 'legacy_primary') {
      throw new AtomicUnitProjectionPersistenceError(
        'ATOMIC_UNIT_PROJECTION_DISABLED',
        'Legacy generation remains primary for this object family.'
      )
    }
    if (
      control.objectFamily !== request.objectFamily ||
      control.capabilityId !== request.capabilityId ||
      control.capabilityVersion !== request.capabilityVersion ||
      control.decisionId !== request.expectedDecisionId ||
      control.decisionRevision !== request.expectedDecisionRevision
    ) {
      throw new AtomicUnitProjectionPersistenceError(
        'ATOMIC_UNIT_PROJECTION_STALE_DECISION',
        'Projection writer decision changed before current-head selection.'
      )
    }
    if (request.mode === 'compatibility' && control.stage === 'shadow') {
      throw new AtomicUnitProjectionPersistenceError(
        'ATOMIC_UNIT_PROJECTION_DISABLED',
        'Compatibility writing is disabled while the family remains shadow-only.'
      )
    }
  }
}
