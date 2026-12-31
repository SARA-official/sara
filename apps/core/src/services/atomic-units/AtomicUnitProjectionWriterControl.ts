import { sql, type Kysely } from 'kysely'

import type { AtomicUnitProjectionWriterControl } from './AtomicUnitProjectionContracts'
import type { AtomicUnitProjectionDatabase } from './AtomicUnitProjectionSelectionStore'
import { parseProjectionWriterControl } from './AtomicUnitProjectionStoreRows'
import {
  AtomicUnitKnowledgeWriterFenceError,
  type AtomicUnitKnowledgeWriterFence,
  type AtomicUnitKnowledgeWriterFenceInput,
} from './AtomicUnitKnowledgeWriterOwnershipFence'

export interface AtomicUnitProjectionWriterControlReader {
  getControl(
    tenantId: string,
    objectFamily: string
  ): Promise<AtomicUnitProjectionWriterControl | null>
}

type PostgresCatalogDatabase = {
  'pg_catalog.pg_class': {
    oid: number
    relname: string
    relnamespace: number
  }
  'pg_catalog.pg_namespace': {
    oid: number
    nspname: string
  }
  'pg_catalog.pg_proc': {
    oid: number
    proname: string
    pronamespace: number
    pronargs: number
  }
}

export const ATOMIC_UNIT_WRITER_FREEZE_FENCE_FUNCTION = 'atomic_unit_compatibility_record_fence_v2'

/**
 * Whether the fence function and its control table exist is a property of the applied schema: it
 * can only change when a migration runs, which this process does not do while serving requests. So
 * the two catalog-existence probes are asked once per database handle and then remembered, turning
 * a three-round-trip `getControl` into a one-round-trip one on every call after the first.
 *
 * Only the *provisioned* answer is remembered. An absent fence or an absent control table is
 * re-probed every time, so a process that started before its migration finished never latches
 * "missing" and keeps answering with a stale absence — the failure mode a cached negative would
 * create is exactly the one this gate exists to prevent.
 *
 * Keyed by the database handle rather than globally, so a test with its own Kysely instance neither
 * sees nor seeds another one's answer.
 */
const provisionedWriterControlCatalogs = new WeakSet<object>()

export class KyselyAtomicUnitProjectionWriterControlReader implements AtomicUnitProjectionWriterControlReader {
  constructor(private readonly db: Kysely<AtomicUnitProjectionDatabase>) {}

  private async assertProvisioned(): Promise<boolean> {
    if (provisionedWriterControlCatalogs.has(this.db)) return true
    const catalog = this.db as unknown as Kysely<PostgresCatalogDatabase>
    const fence = await catalog
      .selectFrom('pg_catalog.pg_proc as fence_function')
      .innerJoin(
        'pg_catalog.pg_namespace as namespace_record',
        'namespace_record.oid',
        'fence_function.pronamespace'
      )
      .select('fence_function.oid')
      .where('namespace_record.nspname', '=', 'public')
      .where('fence_function.proname', '=', ATOMIC_UNIT_WRITER_FREEZE_FENCE_FUNCTION)
      .where('fence_function.pronargs', '=', 0)
      .executeTakeFirst()
    if (!fence) return false

    const relation = await catalog
      .selectFrom('pg_catalog.pg_class as relation_record')
      .innerJoin(
        'pg_catalog.pg_namespace as namespace_record',
        'namespace_record.oid',
        'relation_record.relnamespace'
      )
      .select('relation_record.oid')
      .where('namespace_record.nspname', '=', 'public')
      .where('relation_record.relname', '=', 'atomic_unit_projection_writer_control')
      .executeTakeFirst()
    if (!relation) {
      throw new AtomicUnitKnowledgeWriterFenceError(
        'WRITER_CONTROL_UNPROVISIONED',
        'The installed Atomic Unit writer fence has no control table.'
      )
    }
    provisionedWriterControlCatalogs.add(this.db)
    return true
  }

  async getControl(
    tenantId: string,
    objectFamily: string
  ): Promise<AtomicUnitProjectionWriterControl | null> {
    if (!(await this.assertProvisioned())) return null

    const row = await this.db
      .selectFrom(
        sql<{
          object_family: string
          capability_id: string
          capability_version: string
          stage: string
          decision_id: string
          decision_revision: string
          control_version: number | string
        }>`public.atomic_unit_projection_lock_writer_control_v1(
          ${tenantId}::uuid,
          ${objectFamily}
        )`.as('writer_control')
      )
      .select([
        'object_family',
        'capability_id',
        'capability_version',
        'stage',
        'decision_id',
        'decision_revision',
        'control_version',
      ])
      .executeTakeFirst()
    if (!row) {
      throw new AtomicUnitKnowledgeWriterFenceError(
        'WRITER_CONTROL_UNPROVISIONED',
        `Projection writer control is not provisioned for tenant ${tenantId} object family ${objectFamily}.`
      )
    }
    return parseProjectionWriterControl(row)
  }
}

export class PersistentAtomicUnitKnowledgeWriterFence implements AtomicUnitKnowledgeWriterFence {
  constructor(private readonly controls: AtomicUnitProjectionWriterControlReader) {}

  async assertWriteAllowed(input: Readonly<AtomicUnitKnowledgeWriterFenceInput>): Promise<void> {
    const objectFamily =
      input.writer.objectFamily?.trim() ||
      input.primaryEntityType?.trim() ||
      input.recordType.trim()
    if (input.primaryEntityType && objectFamily !== input.primaryEntityType) {
      throw new AtomicUnitKnowledgeWriterFenceError(
        'WRITER_FAMILY_MISMATCH',
        'Knowledge writer ownership must match the record primary entity family.'
      )
    }
    const control = await this.controls.getControl(input.tenantId, objectFamily)
    if (!control || control.stage === 'legacy_primary' || control.stage === 'shadow') {
      if (input.writer.writer === 'legacy_generation') return
      throw new AtomicUnitKnowledgeWriterFenceError(
        'COMPATIBILITY_WRITER_DISABLED',
        `Legacy generation remains primary for object family ${objectFamily}.`
      )
    }
    if (input.writer.writer === 'legacy_generation') {
      throw new AtomicUnitKnowledgeWriterFenceError(
        'LEGACY_WRITER_FROZEN',
        `Legacy generation is frozen for migrated object family ${objectFamily}.`
      )
    }
    if (
      input.writer.writer === 'compatibility_projector' &&
      (input.writer.objectFamily !== control.objectFamily ||
        input.writer.capabilityId !== control.capabilityId ||
        input.writer.capabilityVersion !== control.capabilityVersion)
    ) {
      throw new AtomicUnitKnowledgeWriterFenceError(
        'WRITER_FAMILY_MISMATCH',
        'Compatibility writer capability does not own this object family.'
      )
    }
    if (
      input.writer.expectedDecisionId !== control.decisionId ||
      input.writer.expectedDecisionRevision !== control.decisionRevision
    ) {
      throw new AtomicUnitKnowledgeWriterFenceError(
        'STALE_WRITER_DECISION',
        'Compatibility writer ownership changed after projection selection.'
      )
    }
  }
}
