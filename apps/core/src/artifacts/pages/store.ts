/**
 * S9-owned durable store for the artifact transport API and page composition (contract 2 §S9:
 * routes/artifacts.ts + artifacts/pages/**).
 *
 * The Train-13 artifact tables are the DDL authority
 * (V20260928180000__artifact_identity_instance_and_revision_v1.sql,
 * V20260928180140__artifact_output_binding_and_relation_v1.sql,
 * V20260928180320__artifact_render_operation_v1.sql); the row shapes below mirror them
 * column-for-column for the subset S9 reads and writes, the same module-local-schema pattern
 * CanonicalArtifactService already uses (`getDatabase() as unknown as Kysely<ArtifactDatabase>`)
 * so the global Kysely type in config/database.ts stays S4's property.
 *
 * Authorization is RLS, never this code: every query filters the trusted tenant and runs inside
 * the route's database-tenant scope, where the owner-private policies
 * (`owner_user_id = public.app_current_user_id()`, children over the parent chain) make foreign
 * rows simply invisible. Column grants confine runtime UPDATEs to the status/binding columns;
 * the identity of a request (formats, idempotency key, causal refs) is immutable here as in the
 * DDL (V20260928180320:227-233). Parent reads are separate single-table queries — the FK chain
 * (output → revision → instance) makes an orphan answer null instead of a partial projection.
 */

import { randomUUID } from 'node:crypto'
import { sql, type ColumnType, type Kysely, type Selectable } from 'kysely'
import { getDatabase } from '../../config/database'
import type { ArtifactOperationDbState, ArtifactOutputDbState, OutputFormat } from '../types'

/** `artifact_relation_*_kind_check` vocabulary (V20260928180140:167-170). */
export type RelationEndKind = 'artifact_revision' | 'message_part' | 'task_result'

export interface ArtifactRelationRow {
  id: string
  tenant_id: string
  from_kind: RelationEndKind
  from_id: string
  to_kind: RelationEndKind
  to_id: string
  causative_tool_call_id: string | null
  relation_type: string
  created_at: Date
}

/** Revision columns S9 touches; `revision_number` is bigint and arrives as a decimal string. */
export interface PagesRevisionRow {
  id: string
  tenant_id: string
  artifact_id: string
  revision_number: string
  source_schema_version: number
  source_kind: string
  source_manifest: Record<string, unknown>
  source_sha256: string
  /** The revision's stored template pin (`<key>@<version>`); NULL for a source with no template. */
  template_pin: string | null
  created_at: Date
}

/** Output slot columns as persisted (weak asset_version_id reference, V20260928180140:15-22). */
export interface PagesOutputTable {
  id: string
  tenant_id: string
  revision_id: string
  format: OutputFormat
  role: string
  state: ArtifactOutputDbState
  asset_version_id: string | null
  byte_sha256: string | null
  mime: string | null
  /** bigint; selected as a decimal string, S9 never writes it (the seal belongs to S1/S4). */
  size_bytes: ColumnType<string | null, string | number | null, never>
  evidence_json: Record<string, unknown>
  created_at: Date
  updated_at: Date
}

/** An output slot as selected: `size_bytes` resolves to its select type (decimal string | null). */
export type PagesOutputRow = Selectable<PagesOutputTable>

/** Render-operation columns S9 reads and writes, DDL-faithful; `fence` is the bigint CAS token. */
export interface PagesRenderOperationTable {
  id: string
  tenant_id: string
  artifact_id: string
  revision_id: string
  requested_formats_json: OutputFormat[]
  state: ArtifactOperationDbState
  fence: ColumnType<string, string | number, string | number>
  attempt: number
  max_attempts: number
  next_attempt_at: Date
  lease_owner: string | null
  lease_generation: number
  lease_until: Date | null
  outbox_state: 'pending' | 'delivering' | 'delivered' | 'delivery_blocked'
  blocked_reason: string | null
  last_error: Record<string, unknown> | null
  idempotency_key: string
  causative_session_id: string | null
  causative_run_id: string | null
  causative_step_id: string | null
  created_by_user_id: string | null
  created_by_agent_id: string | null
  created_at: Date
  started_at: Date | null
  completed_at: Date | null
  delivered_at: Date | null
  updated_at: Date
}

/** A render operation as selected: `fence` resolves to its select type (decimal string). */
export type PagesRenderOperationRow = Selectable<PagesRenderOperationTable>

export interface PagesInstanceRow {
  id: string
  tenant_id: string
  public_id: string
  artifact_type: string
  title: string
  summary: string | null
  current_revision_id: string | null
  deleted_at: Date | null
}

export interface PagesDatabase {
  artifact_relation: ArtifactRelationRow
  artifact_revision: PagesRevisionRow
  artifact_output: PagesOutputTable
  artifact_render_operation: PagesRenderOperationTable
  artifact_instance: PagesInstanceRow
}

/** One provenance/dedup edge; `causative_tool_call_id` is set exactly on message_part ends (DDL check :177-181). */
export interface RelationEdgeInput {
  tenant_id: string
  from_kind: RelationEndKind
  from_id: string
  to_kind: RelationEndKind
  to_id: string
  causative_tool_call_id?: string | null
  relation_type: string
}

/** The immutable request of one render operation, plus the formats whose slots must exist together with it. */
export interface RenderRequestInsert {
  tenant_id: string
  artifact_id: string
  revision_id: string
  formats: OutputFormat[]
  idempotency_key: string
  created_by_user_id: string
  created_by_agent_id: string | null
  causative: { session_id: string | null; run_id: string | null; step_id: string | null }
}

export type RenderRequestResult =
  | { kind: 'inserted'; operation_id: string }
  | { kind: 'conflict'; existing: PagesRenderOperationRow }

/** Operation row read paired with its owning instance (the artifact_ref of every projection). */
export interface OperationProjection {
  operation: PagesRenderOperationRow
  instance: PagesInstanceRow
}

export interface OutputWithParents {
  output: PagesOutputRow
  revision: PagesRevisionRow
  instance: PagesInstanceRow
}

export interface RevisionWithInstance {
  revision: PagesRevisionRow
  instance: PagesInstanceRow
}

export interface ArtifactPagesStore {
  /** Membership proof used by composition and POST outputs: the revision exists under THIS artifact in this tenant. */
  findOwnedRevision(
    tenantId: string,
    artifactId: string,
    revisionId: string
  ): Promise<{ id: string; revision_number: string } | null>
  /** Dedup-safe edge write: the DDL UNIQUE (tenant, from, to, causative_tool_call) absorbs replays. */
  insertRelationEdge(edge: RelationEdgeInput): Promise<void>
  findOperationByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string
  ): Promise<PagesRenderOperationRow | null>
  /** One transaction: operation row + pending slot rows (spec/05 durable sequence, TX half). */
  insertRenderRequest(input: RenderRequestInsert): Promise<RenderRequestResult>
  findOperationWithInstance(
    tenantId: string,
    operationId: string
  ): Promise<OperationProjection | null>
  findOutputWithParents(tenantId: string, outputId: string): Promise<OutputWithParents | null>
  findRevisionWithInstance(
    tenantId: string,
    revisionId: string
  ): Promise<RevisionWithInstance | null>
  listOutputSlots(tenantId: string, revisionId: string): Promise<PagesOutputRow[]>
  /** The newest operation bound to a revision — the K5 projection input for a receipt. */
  findLatestOperationForRevision(
    tenantId: string,
    revisionId: string
  ): Promise<PagesRenderOperationRow | null>
  /** Cancel: only queued|running leaves; returns the row as observed after the attempt. */
  cancelOperation(tenantId: string, operationId: string): Promise<PagesRenderOperationRow | null>
  /** Retry: failed|cancelled re-enter the queue as a fresh attempt of the SAME operation. */
  retryOperation(tenantId: string, operationId: string): Promise<PagesRenderOperationRow | null>
}

const operationColumns = [
  'id',
  'tenant_id',
  'artifact_id',
  'revision_id',
  'requested_formats_json',
  'state',
  'fence',
  'attempt',
  'max_attempts',
  'next_attempt_at',
  'lease_owner',
  'lease_generation',
  'lease_until',
  'outbox_state',
  'blocked_reason',
  'last_error',
  'idempotency_key',
  'causative_session_id',
  'causative_run_id',
  'causative_step_id',
  'created_by_user_id',
  'created_by_agent_id',
  'created_at',
  'started_at',
  'completed_at',
  'delivered_at',
  'updated_at',
] as const

const instanceColumns = [
  'id',
  'tenant_id',
  'public_id',
  'artifact_type',
  'title',
  'summary',
  'current_revision_id',
  'deleted_at',
] as const

const revisionColumns = [
  'id',
  'tenant_id',
  'artifact_id',
  'revision_number',
  'source_schema_version',
  'source_kind',
  'source_manifest',
  'source_sha256',
  'template_pin',
  'created_at',
] as const

const outputColumns = [
  'id',
  'tenant_id',
  'revision_id',
  'format',
  'role',
  'state',
  'asset_version_id',
  'byte_sha256',
  'mime',
  'size_bytes',
  'evidence_json',
  'created_at',
  'updated_at',
] as const

/** The DDL causal_shape_check admits all-null or session+run(+step); a partial triple is dropped whole. */
function normalizedCausative(causative: RenderRequestInsert['causative']) {
  if (causative.session_id && causative.run_id) {
    return {
      causative_session_id: causative.session_id,
      causative_run_id: causative.run_id,
      causative_step_id: causative.step_id ?? null,
    }
  }
  return { causative_session_id: null, causative_run_id: null, causative_step_id: null }
}

export function createArtifactPagesStore(
  db: Kysely<PagesDatabase> = getDatabase() as unknown as Kysely<PagesDatabase>
): ArtifactPagesStore {
  const selectInstance = (tenantId: string, instanceId: string): Promise<PagesInstanceRow | null> =>
    db
      .selectFrom('artifact_instance')
      .select(instanceColumns)
      .where('tenant_id', '=', tenantId)
      .where('id', '=', instanceId)
      .executeTakeFirst()
      .then((row) => row ?? null)

  const selectRevision = (tenantId: string, revisionId: string): Promise<PagesRevisionRow | null> =>
    db
      .selectFrom('artifact_revision')
      .select(revisionColumns)
      .where('tenant_id', '=', tenantId)
      .where('id', '=', revisionId)
      .executeTakeFirst()
      .then((row) => row ?? null)

  return {
    async findOwnedRevision(tenantId, artifactId, revisionId) {
      const row = await db
        .selectFrom('artifact_revision')
        .select(['id', 'revision_number'])
        .where('tenant_id', '=', tenantId)
        .where('artifact_id', '=', artifactId)
        .where('id', '=', revisionId)
        .executeTakeFirst()
      return row ? { id: row.id, revision_number: row.revision_number } : null
    },

    async insertRelationEdge(edge) {
      // ON CONFLICT targets the full edge identity (artifact_relation_edge_unique); NULL
      // causative_tool_call_id is NULLS DISTINCT in postgres, so callers additionally dedup
      // in-request — this guard only absorbs cross-request replays.
      await db
        .insertInto('artifact_relation')
        .values({
          id: randomUUID(),
          tenant_id: edge.tenant_id,
          from_kind: edge.from_kind,
          from_id: edge.from_id,
          to_kind: edge.to_kind,
          to_id: edge.to_id,
          causative_tool_call_id: edge.causative_tool_call_id ?? null,
          relation_type: edge.relation_type,
          created_at: new Date(),
        })
        .onConflict((oc) =>
          oc
            .columns([
              'tenant_id',
              'from_kind',
              'from_id',
              'to_kind',
              'to_id',
              'causative_tool_call_id',
            ])
            .doNothing()
        )
        .execute()
    },

    async findOperationByIdempotencyKey(tenantId, idempotencyKey) {
      return (
        (await db
          .selectFrom('artifact_render_operation')
          .select(operationColumns)
          .where('tenant_id', '=', tenantId)
          .where('idempotency_key', '=', idempotencyKey)
          .executeTakeFirst()) ?? null
      )
    },

    async insertRenderRequest(input) {
      const operationId = randomUUID()
      const now = new Date()
      const causative = normalizedCausative(input.causative)
      try {
        await db.transaction().execute(async (trx) => {
          await trx
            .insertInto('artifact_render_operation')
            .values({
              id: operationId,
              tenant_id: input.tenant_id,
              artifact_id: input.artifact_id,
              revision_id: input.revision_id,
              requested_formats_json: sql`${JSON.stringify(input.formats)}::jsonb`,
              state: 'queued',
              fence: '1',
              attempt: 0,
              max_attempts: 3,
              next_attempt_at: now,
              lease_owner: null,
              lease_generation: 0,
              lease_until: null,
              outbox_state: 'pending',
              blocked_reason: null,
              last_error: null,
              idempotency_key: input.idempotency_key,
              ...causative,
              created_by_user_id: input.created_by_user_id,
              created_by_agent_id: input.created_by_agent_id,
              created_at: now,
              started_at: null,
              completed_at: null,
              delivered_at: null,
              updated_at: now,
            })
            .execute()
          for (const format of input.formats) {
            await trx
              .insertInto('artifact_output')
              .values({
                id: randomUUID(),
                tenant_id: input.tenant_id,
                revision_id: input.revision_id,
                format,
                role: 'primary',
                state: 'pending',
                asset_version_id: null,
                byte_sha256: null,
                mime: null,
                size_bytes: null,
                evidence_json: {},
                created_at: now,
                updated_at: now,
              })
              // A slot already bound to bytes (or failed with evidence) is never reopened by a
              // second request: K3 keeps slot identity append-only.
              .onConflict((oc) =>
                oc.columns(['tenant_id', 'revision_id', 'format', 'role']).doNothing()
              )
              .execute()
          }
        })
        return { kind: 'inserted', operation_id: operationId }
      } catch (error) {
        // UNIQUE (tenant_id, idempotency_key): a racing twin request is resolved by re-read;
        // the route then replays or raises IDEMPOTENCY_CONFLICT against the stored request.
        if (
          typeof error === 'object' &&
          error !== null &&
          'code' in error &&
          (error as { code?: unknown }).code === '23505'
        ) {
          const existing = await this.findOperationByIdempotencyKey(
            input.tenant_id,
            input.idempotency_key
          )
          if (existing) {
            return { kind: 'conflict', existing }
          }
        }
        throw error
      }
    },

    async findOperationWithInstance(tenantId, operationId) {
      const operation =
        (await db
          .selectFrom('artifact_render_operation')
          .select(operationColumns)
          .where('tenant_id', '=', tenantId)
          .where('id', '=', operationId)
          .executeTakeFirst()) ?? null
      if (!operation) {
        return null
      }
      const instance = await selectInstance(tenantId, operation.artifact_id)
      // The composite FK guarantees the parent; a null here would be a broken tenant filter.
      if (!instance) {
        return null
      }
      return { operation, instance }
    },

    async findOutputWithParents(tenantId, outputId) {
      const output =
        (await db
          .selectFrom('artifact_output')
          .select(outputColumns)
          .where('tenant_id', '=', tenantId)
          .where('id', '=', outputId)
          .executeTakeFirst()) ?? null
      if (!output) {
        return null
      }
      const revision = await selectRevision(tenantId, output.revision_id)
      if (!revision) {
        return null
      }
      const instance = await selectInstance(tenantId, revision.artifact_id)
      if (!instance) {
        return null
      }
      return { output, revision, instance }
    },

    async findRevisionWithInstance(tenantId, revisionId) {
      const revision = await selectRevision(tenantId, revisionId)
      if (!revision) {
        return null
      }
      const instance = await selectInstance(tenantId, revision.artifact_id)
      if (!instance) {
        return null
      }
      return { revision, instance }
    },

    async listOutputSlots(tenantId, revisionId) {
      return db
        .selectFrom('artifact_output')
        .select(outputColumns)
        .where('tenant_id', '=', tenantId)
        .where('revision_id', '=', revisionId)
        .orderBy('format', 'asc')
        .orderBy('role', 'asc')
        .execute()
    },

    async findLatestOperationForRevision(tenantId, revisionId) {
      return (
        (await db
          .selectFrom('artifact_render_operation')
          .select(operationColumns)
          .where('tenant_id', '=', tenantId)
          .where('revision_id', '=', revisionId)
          .orderBy('created_at', 'desc')
          .orderBy('id', 'desc')
          .limit(1)
          .executeTakeFirst()) ?? null
      )
    },

    async cancelOperation(tenantId, operationId) {
      const transitioned = await db
        .updateTable('artifact_render_operation')
        .set({
          state: 'cancelled',
          // DDL state_shape_check: cancelled requires completed_at NOT NULL; the request half of
          // the row (formats, idempotency key, causal refs) is immutable by column grants. The
          // relative fence form keeps the write CAS-clean (S4 renderPersistence.ts:317 idiom).
          completed_at: new Date(),
          fence: sql`fence + 1`,
          updated_at: new Date(),
        })
        .where('tenant_id', '=', tenantId)
        .where('id', '=', operationId)
        .where('state', 'in', ['queued', 'running'])
        .returning(operationColumns)
        .executeTakeFirst()
      if (transitioned) {
        return transitioned
      }
      // Lost the race or terminal already: report the current truth instead of guessing.
      const current = await this.findOperationWithInstance(tenantId, operationId)
      return current ? current.operation : null
    },

    async retryOperation(tenantId, operationId) {
      const transitioned = await db
        .updateTable('artifact_render_operation')
        .set({
          state: 'queued',
          // state_shape_check for queued: started_at and completed_at must both be NULL, and the
          // attempt/backoff counters restart for the new attempt of the SAME operation.
          started_at: null,
          completed_at: null,
          last_error: null,
          attempt: 0,
          next_attempt_at: new Date(),
          fence: sql`fence + 1`,
          // The completion notice of the abandoned attempt already went out; re-arming the outbox
          // pair to pending is what lets the worker deliver the notice of the new outcome
          // (103 §7: completion updates the same operation). pending forces the lease trio and
          // delivered_at/blocked_reason to NULL — the outbox_shape_check leaves no other shape.
          outbox_state: 'pending',
          lease_owner: null,
          lease_generation: 0,
          lease_until: null,
          delivered_at: null,
          blocked_reason: null,
          updated_at: new Date(),
        })
        .where('tenant_id', '=', tenantId)
        .where('id', '=', operationId)
        .where('state', 'in', ['failed', 'cancelled'])
        .returning(operationColumns)
        .executeTakeFirst()
      if (transitioned) {
        return transitioned
      }
      const current = await this.findOperationWithInstance(tenantId, operationId)
      return current ? current.operation : null
    },
  }
}
