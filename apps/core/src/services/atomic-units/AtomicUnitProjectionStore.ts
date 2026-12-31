import { sql, type Kysely, type Transaction } from 'kysely'
import { z } from 'zod'

import { wikiRecordVisibleToActor } from '../../db/repositories/atomicUnitProjectionLineage'

import {
  AtomicUnitProjectionContentRowCodec,
  AtomicUnitProjectionContentRowError,
  ProjectionSensitivitySchema,
  readProjectionContentShape,
  requiresProjectionContentEncryption,
  resolveProjectionSensitivity,
} from './AtomicUnitProjectionContentRowCodec'
import type { AtomicUnitProjectionPayloadAdapter } from './AtomicUnitProjectionPayloadAdapter'
import type {
  AtomicUnitProjectionCurrentRecord,
  AtomicUnitProjectionHeadCommitResult,
  AtomicUnitProjectionRecordPersistence,
  AtomicUnitProjectionRecordTransaction,
  ObjectProjectionRecord,
  ObjectWikiRestoreAudit,
  ObjectProjectionRecordInput,
  ObjectProjectionSourceAdmissionCertificationInput,
  ObjectProjectionSourceAdmissionState,
} from './AtomicUnitProjectionContracts'
import {
  lockCurrentProjectionSelection,
  type AtomicUnitProjectionDatabase,
} from './AtomicUnitProjectionSelectionStore'
import type {
  AtomicUnitProjectionHead,
  AtomicUnitProjectionPersistInput,
  AtomicUnitProjectionRequest,
  AtomicUnitProjectionTransaction,
  AtomicUnitProjectionTransitionInput,
} from './AtomicUnitProjectionService'
import {
  parseProjectionHead,
  parseProjectionUnitRows,
  parseProjectionWriterControl,
} from './AtomicUnitProjectionStoreRows'

const ProjectionRowSchema = z
  .object({
    id: z.string().uuid(),
    tenant_id: z.string().uuid(),
    workspace_key: z.string().uuid(),
    record_type: z.string().min(1).max(160),
    content_schema: z.string().min(1).max(200),
    schema_version: z.coerce.number().int().positive().safe(),
    sensitivity: ProjectionSensitivitySchema,
    content_json: z.unknown().nullable(),
    content_ciphertext: z.unknown().nullable(),
    content_nonce: z.unknown().nullable(),
    content_tag: z.unknown().nullable(),
    content_key_version: z.unknown().nullable(),
  })
  .strict()

const OBJECT_PROJECTION_SCHEMA_VERSION = 1

const ProjectionRecordRowSchema = z
  .object({
    id: z.string().uuid(),
    tenant_id: z.string().uuid(),
    workspace_key: z.string().uuid(),
    object_ref_id: z.string().uuid(),
    projection_type: z.string().min(1).max(160),
    language: z.string().min(1).max(32),
    record_type: z.string().min(1).max(160),
    content_schema: z.string().min(1).max(200),
    schema_version: z.coerce.number().int().positive().safe(),
    content_json: z.unknown().nullable(),
    content_ciphertext: z.unknown().nullable(),
    content_nonce: z.unknown().nullable(),
    content_tag: z.unknown().nullable(),
    content_key_version: z.unknown().nullable(),
    unit_set_hash: z.string().regex(/^[a-f0-9]{64}$/),
    selection_revision: z.string().min(1).max(200),
    staleness_json: z.unknown(),
    coverage_json: z.unknown(),
    renderer_version: z.string().min(1).max(200),
    prompt_version: z.string().nullable(),
    model_provider: z.string().nullable(),
    model_name: z.string().nullable(),
    generated_at: z.union([z.date(), z.string()]),
    writer_decision_id: z.string().uuid(),
    writer_decision_revision: z.string().min(1).max(200),
  })
  .strict()

const CREDENTIAL_PURGE_TOMBSTONE_SCHEMA = 'sara.credential-purge.redacted.v1'
const CredentialPurgeTombstoneContentSchema = z
  .object({
    schema: z.literal(CREDENTIAL_PURGE_TOMBSTONE_SCHEMA),
    status: z.literal('stale'),
  })
  .strict()

const ProjectionHeadCommitRowSchema = z
  .object({
    commit_status: z.enum([
      'committed',
      'exact_retry',
      'head_conflict',
      'admission_epoch_conflict',
    ]),
    resulting_head_version: z.coerce.number().int().nonnegative().safe(),
  })
  .strict()

const ProjectionSourceAdmissionStateRowSchema = z
  .object({
    current_epoch: z.coerce.number().int().positive().safe(),
    certified: z.boolean(),
    refresh_pending: z.boolean(),
  })
  .strict()

const ProjectionSourceAdmissionCommitRowSchema = z
  .object({
    certification_status: z.enum([
      'certified',
      'admission_epoch_conflict',
      'head_conflict',
    ]),
  })
  .strict()

export const PROJECTION_RECORD_COLUMNS = sql.raw(
  [
    'projection.id::text AS id',
    'projection.tenant_id::text AS tenant_id',
    'projection.workspace_key::text AS workspace_key',
    'projection.object_ref_id::text AS object_ref_id',
    'projection.projection_type',
    'projection.language',
    'projection.record_type',
    'projection.content_schema',
    'projection.schema_version',
    'projection.content_json',
    'projection.content_ciphertext',
    'projection.content_nonce',
    'projection.content_tag',
    'projection.content_key_version',
    "encode(projection.unit_set_hash, 'hex') AS unit_set_hash",
    'projection.selection_revision',
    'projection.staleness_json',
    'projection.coverage_json',
    'projection.renderer_version',
    'projection.prompt_version',
    'projection.model_provider',
    'projection.model_name',
    'projection.generated_at',
    'projection.writer_decision_id::text AS writer_decision_id',
    'projection.writer_decision_revision',
  ].join(', ')
)

const hex = (value: string): Buffer => Buffer.from(value, 'hex')
const uuidArray = (values: readonly string[]) =>
  values.length === 0
    ? sql`ARRAY[]::uuid[]`
    : sql`ARRAY[${sql.join(values.map((value) => sql`${value}::uuid`))}]`
const RETRYABLE_POSTGRES_CODES = new Set(['23505', '40001', '40P01', '55P03'])

function projectionWritesDisabledForRuntime(
  allowDemoWorkerObjectWikiRegeneration: boolean
): boolean {
  const processName = process.env.SARA_PROCESS_NAME?.trim()
  if (process.env.SARA_OBJECT_PROJECTION_WRITES_ENABLED === 'false') return true
  if (processName === 'sara-core-demo') return true
  if (processName !== 'sara-core-worker-demo') return false
  // Only the canonical Wiki regeneration runner supplies this instance flag. The worker identity
  // and Demo release context must also match; every other projection store remains denied.
  return !(
    allowDemoWorkerObjectWikiRegeneration &&
    process.env.SARA_RUNTIME_ENVIRONMENT === 'demo' &&
    process.env.SARA_WORKER_PROCESS_ENABLED === 'true' &&
    process.env.SARA_WORKER_RELEASE_CHANNEL === 'demo' &&
    process.env.SARA_WORKTREE_KEY === 'demo'
  )
}

function postgresErrorCode(error: unknown): string | null {
  if (!error || typeof error !== 'object' || !('code' in error)) return null
  return typeof error.code === 'string' ? error.code : null
}

async function waitForRetry(attempt: number): Promise<void> {
  const baseDelayMs = Math.min(25 * 2 ** attempt, 250)
  const jitterMs = Math.floor(Math.random() * 20)
  await new Promise((resolve) => setTimeout(resolve, baseDelayMs + jitterMs))
}

export class KyselyAtomicUnitProjectionPersistence implements AtomicUnitProjectionRecordPersistence {
  private readonly contentCodec: AtomicUnitProjectionContentRowCodec

  constructor(
    private readonly db: Kysely<AtomicUnitProjectionDatabase>,
    private readonly payloadAdapter?: AtomicUnitProjectionPayloadAdapter,
    private readonly allowDemoWorkerObjectWikiRegeneration = false
  ) {
    this.contentCodec = new AtomicUnitProjectionContentRowCodec(payloadAdapter)
  }

  transaction<T>(work: (transaction: AtomicUnitProjectionTransaction) => Promise<T>): Promise<T> {
    return this.run(work)
  }

  recordTransaction<T>(
    work: (transaction: AtomicUnitProjectionRecordTransaction) => Promise<T>
  ): Promise<T> {
    return this.run(work)
  }

  async readProjectionRecordVersion(input: {
    readonly tenantId: string; readonly workspaceKey: string; readonly objectRefId: string
    readonly language: string; readonly projectionId: string
  }): Promise<ObjectProjectionRecord | null> {
    const result = await sql<unknown>`
      SELECT ${PROJECTION_RECORD_COLUMNS}, ${wikiRecordVisibleToActor} AS actor_visible FROM public.object_projection AS projection
      WHERE projection.tenant_id = ${input.tenantId}::uuid
        AND projection.workspace_key = ${input.workspaceKey}::uuid
        AND projection.object_ref_id = ${input.objectRefId}::uuid
        AND projection.language = ${input.language}
        AND projection.id = ${input.projectionId}::uuid
    `.execute(this.db)
    return decodeSelectedProjectionRecord(result.rows[0], input, this.payloadAdapter)
  }

  /**
   * Non-locking read of the head and the record it currently exposes. Used by readers that decide
   * staleness from the persisted fingerprint before opening a write transaction at all.
   */
  async readCurrentProjectionRecord(input: {
    readonly tenantId: string
    readonly workspaceKey: string
    readonly headKeyHash: string
  }): Promise<AtomicUnitProjectionCurrentRecord | null> {
    const headResult = await sql<unknown>`
      SELECT current_projection_id::text, exposure_state, head_version, selection_revision,
             object_ref_id::text AS object_ref_id
      FROM public.object_projection_head
      WHERE tenant_id = ${input.tenantId}::uuid
        AND workspace_key = ${input.workspaceKey}::uuid
        AND head_key_hash = ${hex(input.headKeyHash)}
    `.execute(this.db)
    const headRow = headResult.rows[0] as
      | (Record<string, unknown> & { object_ref_id: string })
      | undefined
    if (!headRow) return null
    const head = parseProjectionHead({
      current_projection_id: headRow.current_projection_id,
      exposure_state: headRow.exposure_state,
      head_version: headRow.head_version,
      selection_revision: headRow.selection_revision,
    })
    if (!head.projectionId) return { head, record: null }
    const recordResult = await sql<unknown>`
      SELECT ${PROJECTION_RECORD_COLUMNS}, ${wikiRecordVisibleToActor} AS actor_visible
      FROM public.object_projection AS projection
      WHERE projection.tenant_id = ${input.tenantId}::uuid
        AND projection.workspace_key = ${input.workspaceKey}::uuid
        AND projection.object_ref_id = ${headRow.object_ref_id}::uuid
        AND projection.id = ${head.projectionId}::uuid
    `.execute(this.db)
    const recordRow = recordResult.rows[0]
    return {
      head,
      record: decodeSelectedProjectionRecord(recordRow, input, this.payloadAdapter),
    }
  }

  /**
   * The record a READER should be served for a head: the exposed one when the head still points at
   * something, the newest one otherwise.
   *
   * Same query budget as `readCurrentProjectionRecord` -- one head row, one record row -- because
   * that budget is the whole point. Measured on dev 2026-09-05: both selects plan on their indexes
   * (`object_projection_head_hash_unique`, `idx_object_projection_object_time`) and cost 0.08-0.18 ms
   * as `postgres`, but 95-162 ms and 144-472 ms as `sara_app`. The whole difference is the RLS
   * predicate `object_projection_visible_v1`, which re-derives the projection's entire unit lineage
   * per candidate row -- ~145 ms each (a separate fix). So the cost here is
   * counted in ROWS EXAMINED, not in queries planned, and a fallback that re-read the head would
   * have added another RLS evaluation to exactly the case that needs it most.
   *
   * The branch matters and is not "newest wins": a revert deliberately re-points the head at an
   * OLDER record, and serving the newest there would silently undo it. The newest record is served
   * only when the head points at nothing at all, which is what the projection lifecycle trigger
   * leaves behind. An exact credential-purge tombstone is the terminal newest row: it is reported
   * as absent so the existing regeneration path runs, without falling back to an older payload.
   * `exposureState` rides along unchanged, so the caller can see which it got.
   */
  async readServableProjectionRecord(input: {
    readonly tenantId: string
    readonly workspaceKey: string
    readonly headKeyHash: string
  }): Promise<AtomicUnitProjectionCurrentRecord | null> {
    const headResult = await sql<unknown>`
      SELECT current_projection_id::text, exposure_state, head_version, selection_revision,
             object_ref_id::text AS object_ref_id, projection_type, language
      FROM public.object_projection_head
      WHERE tenant_id = ${input.tenantId}::uuid
        AND workspace_key = ${input.workspaceKey}::uuid
        AND head_key_hash = ${hex(input.headKeyHash)}
    `.execute(this.db)
    const headRow = headResult.rows[0] as
      | (Record<string, unknown> & {
          object_ref_id: string
          projection_type: string
          language: string
        })
      | undefined
    if (!headRow) return null
    // `parseProjectionHead` parses strictly, so the three location columns this query adds are
    // handed to the record lookup below and kept out of the head parse.
    const head = parseProjectionHead({
      current_projection_id: headRow.current_projection_id,
      exposure_state: headRow.exposure_state,
      head_version: headRow.head_version,
      selection_revision: headRow.selection_revision,
    })
    const recordResult = head.projectionId
      ? await sql<unknown>`
          SELECT ${PROJECTION_RECORD_COLUMNS}, ${wikiRecordVisibleToActor} AS actor_visible
          FROM public.object_projection AS projection
          WHERE projection.tenant_id = ${input.tenantId}::uuid
            AND projection.workspace_key = ${input.workspaceKey}::uuid
            AND projection.object_ref_id = ${headRow.object_ref_id}::uuid
            AND projection.id = ${head.projectionId}::uuid
        `.execute(this.db)
      : // Index-only descend on idx_object_projection_object_time
        // (tenant_id, workspace_key, object_ref_id, projection_type, language, generated_at DESC, id).
        await sql<unknown>`
          SELECT ${PROJECTION_RECORD_COLUMNS}, ${wikiRecordVisibleToActor} AS actor_visible
          FROM public.object_projection AS projection
          WHERE projection.tenant_id = ${input.tenantId}::uuid
            AND projection.workspace_key = ${input.workspaceKey}::uuid
            AND projection.object_ref_id = ${headRow.object_ref_id}::uuid
            AND projection.projection_type = ${headRow.projection_type}
            AND projection.language = ${headRow.language}
          ORDER BY projection.generated_at DESC, projection.id DESC
          LIMIT 1
        `.execute(this.db)
    const recordRow = recordResult.rows[0]
    return {
      head,
      record: decodeSelectedProjectionRecord(recordRow, input, this.payloadAdapter),
    }
  }

  async readProjectionSourceAdmissionState(input: {
    readonly tenantId: string
    readonly workspaceKey: string
    readonly projectionId: string
    readonly contractRevision: string
  }): Promise<ObjectProjectionSourceAdmissionState> {
    const result = await sql<unknown>`
      SELECT COALESCE(epoch.epoch, 1)::text AS current_epoch,
             COALESCE(
               certification.admission_valid
               AND certification.contract_revision = ${input.contractRevision},
               FALSE
             ) AS certified,
             COALESCE(
               certification.certified_refresh_version <> certification.refresh_version,
               FALSE
             ) AS refresh_pending
      FROM (VALUES (1)) AS seed(singleton)
      LEFT JOIN public.object_wiki_admission_epoch AS epoch
        ON epoch.tenant_id = ${input.tenantId}::uuid
      LEFT JOIN public.object_wiki_projection_certification AS certification
        ON certification.tenant_id = ${input.tenantId}::uuid
       AND certification.workspace_key = ${input.workspaceKey}::uuid
       AND certification.projection_id = ${input.projectionId}::uuid
    `.execute(this.db)
    const row = ProjectionSourceAdmissionStateRowSchema.parse(result.rows[0])
    return {
      currentEpoch: row.current_epoch,
      certified: row.certified,
      refreshPending: row.refresh_pending,
    }
  }

  async beginProjectionSourceAdmission(tenantId: string): Promise<number> {
    const result = await sql<{ epoch: string }>`
      SELECT public.object_wiki_admission_begin_v1(${tenantId}::uuid)::text AS epoch
    `.execute(this.db)
    const epoch = Number(result.rows[0]?.epoch)
    if (!Number.isSafeInteger(epoch) || epoch < 1) {
      throw new Error('OBJECT_WIKI_ADMISSION_EPOCH_UNAVAILABLE')
    }
    return epoch
  }

  certifyCurrentProjectionSourceAdmission(
    input: ObjectProjectionSourceAdmissionCertificationInput
  ): Promise<'certified' | 'admission_epoch_conflict' | 'head_conflict'> {
    return this.run((transaction) =>
      transaction.certifyCurrentProjectionSourceAdmission(input)
    )
  }

  private async run<T>(
    work: (transaction: KyselyAtomicUnitProjectionTransaction) => Promise<T>
  ): Promise<T> {
    if (projectionWritesDisabledForRuntime(this.allowDemoWorkerObjectWikiRegeneration)) {
      throw new Error('Atomic Unit projection writes are disabled for this runtime.')
    }
    // A profile restore reads its complete Unit set and advances the head in the runner's
    // single SERIALIZABLE transaction. Never open a second transaction beneath that snapshot.
    if (this.db.isTransaction) {
      const isolation = await sql<{ isolation: string }>`
        SELECT current_setting('transaction_isolation') AS isolation
      `.execute(this.db)
      if (isolation.rows[0]?.isolation !== 'serializable') {
        throw new Error('OBJECT_WIKI_RESTORE_SERIALIZABLE_REQUIRED')
      }
      return work(new KyselyAtomicUnitProjectionTransaction(
        this.db as Transaction<AtomicUnitProjectionDatabase>, this.contentCodec, this.payloadAdapter
      ))
    }
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        return await this.db.transaction().execute(async (transaction) => {
          await sql.raw('SET TRANSACTION ISOLATION LEVEL SERIALIZABLE').execute(transaction)
          await sql.raw("set local lock_timeout = '500ms'").execute(transaction)
          await sql.raw("set local statement_timeout = '3000ms'").execute(transaction)
          return work(
            new KyselyAtomicUnitProjectionTransaction(
              transaction,
              this.contentCodec,
              this.payloadAdapter
            )
          )
        })
      } catch (error) {
        if (attempt === 4 || !RETRYABLE_POSTGRES_CODES.has(postgresErrorCode(error) ?? '')) {
          throw error
        }
        await waitForRetry(attempt)
      }
    }
    throw new Error('Atomic Unit projection transaction exhausted its retry budget.')
  }
}

function decodeSelectedProjectionRecord(
  row: unknown,
  context: { readonly tenantId: string; readonly workspaceKey: string },
  payloadAdapter: AtomicUnitProjectionPayloadAdapter | undefined
): ObjectProjectionRecord | null {
  if (!row || typeof row !== 'object' || !('actor_visible' in row)) return null
  const { actor_visible, ...record } = row
  if (actor_visible !== true || isCredentialPurgeTombstone(record, context)) return null
  return decodeProjectionRecord(record, context.tenantId, context.workspaceKey, payloadAdapter)
}

function isCredentialPurgeTombstone(
  row: unknown,
  context: { readonly tenantId: string; readonly workspaceKey: string }
): boolean {
  const parsed = ProjectionRecordRowSchema.safeParse(row)
  if (!parsed.success) return false
  const record = parsed.data
  return (
    record.tenant_id === context.tenantId &&
    record.workspace_key === context.workspaceKey &&
    record.content_schema === CREDENTIAL_PURGE_TOMBSTONE_SCHEMA &&
    CredentialPurgeTombstoneContentSchema.safeParse(record.content_json).success &&
    record.content_ciphertext === null &&
    record.content_nonce === null &&
    record.content_tag === null &&
    record.content_key_version === null
  )
}

export function decodeProjectionRecord(
  row: unknown,
  tenantId: string,
  workspaceKey: string,
  payloadAdapter: AtomicUnitProjectionPayloadAdapter | undefined
): ObjectProjectionRecord {
  const parsed = ProjectionRecordRowSchema.parse(row)
  if (parsed.tenant_id !== tenantId || parsed.workspace_key !== workspaceKey) {
    throw new AtomicUnitProjectionContentRowError('AU_PROJECTION_CONTENT_CONTEXT_INVALID')
  }
  const content = readProjectionContentShape(parsed)
  if (content.kind !== 'encrypted') {
    // Records are ciphertext by contract; a plaintext row under this reader is a foreign shape.
    throw new AtomicUnitProjectionContentRowError('AU_PROJECTION_CONTENT_ROW_SHAPE_INVALID')
  }
  if (!payloadAdapter) {
    throw new AtomicUnitProjectionContentRowError('AU_PROJECTION_CONTENT_ADAPTER_REQUIRED')
  }
  const payload = payloadAdapter.decryptContent({
    tenantId,
    workspaceKey,
    projectionId: parsed.id,
    contentSchema: parsed.content_schema,
    schemaVersion: parsed.schema_version,
    envelope: content.envelope,
  })
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new AtomicUnitProjectionContentRowError('AU_PROJECTION_CONTENT_ROW_SHAPE_INVALID')
  }
  return {
    id: parsed.id,
    objectRefId: parsed.object_ref_id,
    projectionType: parsed.projection_type,
    language: parsed.language,
    recordType: parsed.record_type,
    contentSchema: parsed.content_schema,
    schemaVersion: parsed.schema_version,
    content: payload,
    unitSetHash: parsed.unit_set_hash,
    selectionRevision: parsed.selection_revision,
    stalenessJson: parsed.staleness_json,
    coverageJson: parsed.coverage_json,
    rendererVersion: parsed.renderer_version,
    promptVersion: parsed.prompt_version,
    modelProvider: parsed.model_provider,
    modelName: parsed.model_name,
    generatedAt:
      parsed.generated_at instanceof Date
        ? parsed.generated_at.toISOString()
        : new Date(parsed.generated_at).toISOString(),
    writerDecisionId: parsed.writer_decision_id,
    writerDecisionRevision: parsed.writer_decision_revision,
  }
}

class KyselyAtomicUnitProjectionTransaction implements AtomicUnitProjectionRecordTransaction {
  constructor(
    private readonly db: Transaction<AtomicUnitProjectionDatabase>,
    private readonly contentCodec: AtomicUnitProjectionContentRowCodec,
    private readonly payloadAdapter: AtomicUnitProjectionPayloadAdapter | undefined
  ) {}

  async lockProjectionSourceAdmissionEpoch(
    tenantId: string,
    expectedEpoch: number
  ): Promise<boolean> {
    const result = await sql<{ matches: boolean }>`
      SELECT public.object_wiki_admission_fence_v1(
        ${tenantId}::uuid, ${expectedEpoch}::bigint
      ) AS matches
    `.execute(this.db)
    return result.rows[0]?.matches === true
  }

  async lockObjectWikiAssessment(input: {
    readonly tenantId: string; readonly objectRefId: string; readonly language: string
    readonly preparedJobId: string; readonly leaseGeneration: number
  }): Promise<boolean> {
    const result = await sql<{ id: string }>`
      SELECT id::text FROM public.prepared_job
      WHERE tenant_id = ${input.tenantId}::uuid AND id = ${input.preparedJobId}::uuid
        AND object_ref_id = ${input.objectRefId}::uuid AND lane = 'prepared.object_wiki'
        AND source_job_id = ${`${input.objectRefId}:${input.language}`}
        AND status = 'running' AND lease_generation = ${input.leaseGeneration}
        AND lease_owner IS NOT NULL AND lease_until > NOW()
      FOR UPDATE
    `.execute(this.db)
    return result.rows.length === 1
  }

  async recordObjectWikiRestore(input: ObjectWikiRestoreAudit): Promise<void> {
    const { auditLogService } = await import('../logging/AuditLogService')
    await auditLogService.logMutation(
      this.db as unknown as import('kysely').Transaction<import('../../config/database').Database>,
      { tenantId: input.tenantId, actorType: 'user', actorId: input.userId,
        traceId: input.operationId, source: 'object-wiki.profile-restore' },
      { action: 'restore', entityType: 'contact', entityId: input.objectId,
        revisions: [{ tableName: 'object_projection_head', recordPk: input.headKeyHash, op: 'U',
          before: { projection_id: input.beforeProjectionId, head_version: input.beforeHeadVersion },
          after: { projection_id: input.projectionId, head_version: input.headVersion,
            restored_from_projection_id: input.restoredFromProjectionId,
            request_id: input.requestId, prepared_job_id: input.preparedJobId } }] }
    )
  }

  async findProjectionRecordByIdentity(
    context: { readonly tenantId: string; readonly workspaceKey: string },
    projectionIdentityHash: string
  ): Promise<ObjectProjectionRecord | null> {
    const result = await sql<unknown>`
      SELECT ${PROJECTION_RECORD_COLUMNS}
      FROM public.object_projection AS projection
      WHERE projection.tenant_id = ${context.tenantId}::uuid
        AND projection.workspace_key = ${context.workspaceKey}::uuid
        AND projection.projection_identity_hash = ${hex(projectionIdentityHash)}
    `.execute(this.db)
    const row = result.rows[0]
    return row
      ? decodeProjectionRecord(row, context.tenantId, context.workspaceKey, this.payloadAdapter)
      : null
  }

  /**
   * Generic record insert: content is always ciphertext (the encryption CHECK only forbids
   * plaintext at sensitive/restricted; ciphertext is legal at every sensitivity) and the reverse
   * index rows are written in the same call so a record never exists without its unit citations.
   */
  async insertProjectionRecord(input: ObjectProjectionRecordInput): Promise<void> {
    if (!this.payloadAdapter) {
      throw new AtomicUnitProjectionContentRowError('AU_PROJECTION_CONTENT_ADAPTER_REQUIRED')
    }
    const envelope = this.payloadAdapter.encryptContent({
      tenantId: input.context.tenantId,
      workspaceKey: input.context.workspaceKey,
      projectionId: input.id,
      contentSchema: input.contentSchema,
      schemaVersion: OBJECT_PROJECTION_SCHEMA_VERSION,
      payload: input.content,
    })
    await this.db
      .insertInto('object_projection')
      .values({
        id: input.id,
        tenant_id: input.context.tenantId,
        workspace_key: input.context.workspaceKey,
        object_ref_id: input.context.objectRefId,
        projection_type: input.context.projectionType,
        language: input.context.language,
        record_type: input.recordType,
        content_schema: input.contentSchema,
        content_json: null,
        content_ciphertext: envelope.ciphertext,
        content_nonce: envelope.nonce,
        content_tag: envelope.tag,
        content_key_version: envelope.keyVersion,
        projection_identity_hash: hex(input.projectionIdentityHash),
        unit_set_hash: hex(input.unitSetHash),
        coverage_hash: hex(input.coverageHash),
        source_set_hash: hex(input.sourceSetHash),
        evidence_set_hash: hex(input.evidenceSetHash),
        coverage_json: JSON.stringify(input.coverageJson),
        omissions_json: JSON.stringify(input.omissionsJson),
        contradictions_json: JSON.stringify(input.contradictionsJson),
        staleness_json: JSON.stringify(input.stalenessJson),
        source_lineage_json: JSON.stringify(input.sourceLineageJson),
        selection_revision: input.selectionRevision,
        label_registry_version: input.labelRegistryVersion,
        renderer_version: input.rendererVersion,
        model_provider: input.model?.provider ?? null,
        model_name: input.model?.name ?? null,
        model_version: input.model?.version ?? null,
        prompt_version: input.promptVersion,
        sensitivity: input.sensitivity,
        stale_after: input.staleAfter ? new Date(input.staleAfter) : null,
        generation_operation_id: input.context.operationId,
        writer_decision_id: input.context.expectedDecisionId,
        writer_decision_revision: input.context.expectedDecisionRevision,
        schema_version: OBJECT_PROJECTION_SCHEMA_VERSION,
        generated_at: new Date(input.generatedAt),
      })
      .execute()
    if (input.units.length === 0) return
    await this.db
      .insertInto('object_projection_unit')
      .values(
        input.units.map((unit) => ({
          tenant_id: input.context.tenantId,
          workspace_key: input.context.workspaceKey,
          projection_id: input.id,
          unit_id: unit.unitId,
          section_key: unit.sectionKey,
          rank: unit.rank,
          inclusion_reason: unit.inclusionReason,
          semantic_fingerprint: hex(unit.semanticFingerprint),
          source_set_hash: hex(unit.sourceSetHash),
          evidence_set_hash: hex(unit.evidenceSetHash),
        }))
      )
      .execute()
  }

  async lockProjection(headKeyHash: string): Promise<void> {
    await sql`SELECT pg_advisory_xact_lock(
      hashtextextended(${`atomic-unit-projection:${headKeyHash}`}, 0)
    )`.execute(this.db)
  }

  async lockWriterControl(request: AtomicUnitProjectionRequest) {
    const result = await sql<unknown>`
      SELECT object_family, capability_id, capability_version, stage,
             decision_id::text, decision_revision, control_version
      FROM public.atomic_unit_projection_lock_writer_control_v1(
        ${request.tenantId}::uuid, ${request.objectFamily}
      )
    `.execute(this.db)
    const row = result.rows[0]
    return row ? parseProjectionWriterControl(row) : null
  }

  lockCurrentSelection(request: AtomicUnitProjectionRequest) {
    return lockCurrentProjectionSelection(this.db, request)
  }

  async findProjection(
    request: AtomicUnitProjectionRequest,
    projectionIdentityHash: string
  ): Promise<AtomicUnitProjectionPersistInput | null> {
    const row = await this.db
      .selectFrom('object_projection')
      .select([
        'id',
        'tenant_id',
        'workspace_key',
        'record_type',
        'content_schema',
        'schema_version',
        'sensitivity',
        'content_json',
        'content_ciphertext',
        'content_nonce',
        'content_tag',
        'content_key_version',
      ])
      .where('tenant_id', '=', request.tenantId)
      .where('workspace_key', '=', request.workspaceKey)
      .where('projection_identity_hash', '=', hex(projectionIdentityHash))
      .executeTakeFirst()
    if (!row) return null
    const parsed = ProjectionRowSchema.parse(row)
    if (parsed.tenant_id !== request.tenantId || parsed.workspace_key !== request.workspaceKey) {
      throw new AtomicUnitProjectionContentRowError('AU_PROJECTION_CONTENT_CONTEXT_INVALID')
    }
    return {
      id: parsed.id,
      persistenceIdentityHash: projectionIdentityHash,
      request,
      projection: this.contentCodec.decode(
        {
          tenantId: request.tenantId,
          workspaceKey: request.workspaceKey,
          projectionId: parsed.id,
          recordType: request.recordType,
          contentSchema: parsed.content_schema,
          schemaVersion: parsed.schema_version,
          sensitivity: parsed.sensitivity,
        },
        parsed
      ),
      selectedUnits: [],
    }
  }

  async insertProjection(input: AtomicUnitProjectionPersistInput): Promise<void> {
    const units = parseProjectionUnitRows(input.selectedUnits)
    const sensitivity = resolveProjectionSensitivity(units.map((unit) => unit.sensitivity))
    const contentColumns = this.contentCodec.encode(
      {
        tenantId: input.request.tenantId,
        workspaceKey: input.request.workspaceKey,
        projectionId: input.id,
        recordType: input.request.recordType,
        contentSchema: input.projection.schema,
        schemaVersion: OBJECT_PROJECTION_SCHEMA_VERSION,
        sensitivity,
      },
      input.projection
    )
    const protectedContent = requiresProjectionContentEncryption(sensitivity)
    await this.db
      .insertInto('object_projection')
      .values({
        id: input.id,
        tenant_id: input.request.tenantId,
        workspace_key: input.request.workspaceKey,
        object_ref_id: input.request.objectRefId,
        projection_type: input.request.projectionType,
        language: input.projection.language,
        record_type: input.projection.record_type,
        content_schema: input.projection.schema,
        ...contentColumns,
        projection_identity_hash: hex(input.persistenceIdentityHash),
        unit_set_hash: hex(input.projection.lineage.unit_set_hash),
        coverage_hash: hex(input.projection.coverage.coverage_hash),
        source_set_hash: hex(input.projection.lineage.source_set_hash),
        evidence_set_hash: hex(input.projection.lineage.evidence_set_hash),
        coverage_json: JSON.stringify(
          protectedContent
            ? {
                status: input.projection.coverage.status,
                limitation_count: input.projection.coverage.limitations.length,
              }
            : input.projection.coverage
        ),
        omissions_json: JSON.stringify(
          protectedContent
            ? {
                count: input.projection.omissions.count,
                reason_count: input.projection.omissions.reasons.length,
                has_continuation: input.projection.omissions.continuation_ref !== null,
              }
            : input.projection.omissions
        ),
        contradictions_json: JSON.stringify(
          protectedContent
            ? input.projection.contradictions.map((contradiction) => ({
                contradiction_group_id: contradiction.contradiction_group_id,
                unit_ids: contradiction.unit_ids,
                side_count: contradiction.sides.length,
              }))
            : input.projection.contradictions
        ),
        staleness_json: JSON.stringify(
          protectedContent
            ? {
                state: input.projection.staleness.state,
                has_stale_after: input.projection.staleness.stale_after !== null,
              }
            : input.projection.staleness
        ),
        source_lineage_json: JSON.stringify(
          units.map((unit) => ({
            unit_id: unit.unit_id,
            source_set_hash: unit.source_set_hash,
            evidence_set_hash: unit.evidence_set_hash,
          }))
        ),
        selection_revision: input.projection.lineage.selection_revision,
        label_registry_version: input.projection.lineage.label_registry_version,
        renderer_version: input.projection.lineage.renderer_version,
        model_provider: input.projection.lineage.model_provider,
        model_name: input.projection.lineage.model_name,
        model_version: input.projection.lineage.model_version,
        prompt_version: input.projection.lineage.prompt_version,
        sensitivity,
        stale_after: input.projection.staleness.stale_after
          ? new Date(input.projection.staleness.stale_after)
          : null,
        generation_operation_id: input.request.operationId,
        writer_decision_id: input.request.expectedDecisionId,
        writer_decision_revision: input.request.expectedDecisionRevision,
        schema_version: OBJECT_PROJECTION_SCHEMA_VERSION,
        generated_at: new Date(input.projection.generated_at),
      })
      .execute()
  }

  async insertProjectionUnits(input: AtomicUnitProjectionPersistInput): Promise<void> {
    const units = parseProjectionUnitRows(input.selectedUnits)
    const sectionByUnit = new Map(
      Object.entries(input.projection.sections).flatMap(([section, items]) =>
        items.flatMap((item) => item.unit_ids.map((unitId) => [unitId, section] as const))
      )
    )
    await this.db
      .insertInto('object_projection_unit')
      .values(
        units.map((unit, rank) => ({
          tenant_id: input.request.tenantId,
          workspace_key: input.request.workspaceKey,
          projection_id: input.id,
          unit_id: unit.unit_id,
          section_key: sectionByUnit.get(unit.unit_id) ?? 'limitation',
          rank,
          inclusion_reason: 'current_head_selection',
          semantic_fingerprint: hex(unit.semantic_fingerprint),
          source_set_hash: hex(unit.source_set_hash),
          evidence_set_hash: hex(unit.evidence_set_hash),
        }))
      )
      .execute()
  }

  async lockProjectionHead(headKeyHash: string): Promise<AtomicUnitProjectionHead | null> {
    const result = await sql<unknown>`
      SELECT current_projection_id::text, exposure_state, head_version, selection_revision
      FROM public.object_projection_head
      WHERE head_key_hash = ${hex(headKeyHash)}
      FOR UPDATE
    `.execute(this.db)
    const row = result.rows[0]
    return row ? parseProjectionHead(row) : null
  }

  async commitProjectionHead(
    input: AtomicUnitProjectionTransitionInput
  ): Promise<AtomicUnitProjectionHeadCommitResult> {
    // `prior === null` means either no head or a predecessor correctly hidden by content RLS.
    // The tenant-bound database primitive distinguishes those cases, records the true prior and
    // returns the actual resulting version without exposing the predecessor to this transaction.
    const result = await sql<unknown>`
      SELECT commit_status, resulting_head_version
      FROM public.object_projection_commit_head_v1(
        ${input.request.tenantId}::uuid,
        ${input.request.workspaceKey}::uuid,
        ${input.request.objectRefId}::uuid,
        ${input.request.projectionType},
        ${input.request.language},
        ${hex(input.headKeyHash)},
        ${input.projectionId}::uuid,
        ${input.request.operationId}::uuid,
        ${input.request.expectedDecisionId}::uuid,
        ${input.request.expectedDecisionRevision},
        ${input.selectionRevision},
        ${input.prior?.headVersion ?? null}::bigint
      )
    `.execute(this.db)
    const row = ProjectionHeadCommitRowSchema.parse(result.rows[0])
    return { status: row.commit_status, headVersion: row.resulting_head_version }
  }

  async commitObjectWikiProjectionHead(
    input: AtomicUnitProjectionTransitionInput,
    certification: ObjectProjectionSourceAdmissionCertificationInput
  ): Promise<AtomicUnitProjectionHeadCommitResult> {
    const manifest = certification.manifest
    const result = await sql<unknown>`
      SELECT commit_status, resulting_head_version
      FROM public.object_wiki_projection_commit_head_v1(
        ${input.request.tenantId}::uuid,
        ${input.request.workspaceKey}::uuid,
        ${input.request.objectRefId}::uuid,
        ${input.request.projectionType},
        ${input.request.language},
        ${hex(input.headKeyHash)},
        ${input.projectionId}::uuid,
        ${input.request.operationId}::uuid,
        ${input.request.expectedDecisionId}::uuid,
        ${input.request.expectedDecisionRevision},
        ${input.selectionRevision},
        ${input.prior?.headVersion ?? null}::bigint,
        ${certification.expectedEpoch}::bigint,
        ${certification.contractRevision},
        ${certification.objectRefId}::uuid,
        ${certification.objectType},
        ${certification.objectId}::uuid,
        ${certification.language},
        ${certification.lastAuthorizedUserId}::uuid,
        ${uuidArray(manifest.sourceObjectRefIds)},
        ${uuidArray(manifest.sourceAccountIds)},
        ${uuidArray(manifest.externalContainerIds)},
        ${uuidArray(manifest.chatMessageIds)},
        ${uuidArray(manifest.emailMessageIds)},
        ${uuidArray(manifest.emailThreadIds)},
        ${uuidArray(manifest.emailAttachmentIds)}
      )
    `.execute(this.db)
    const row = ProjectionHeadCommitRowSchema.parse(result.rows[0])
    return { status: row.commit_status, headVersion: row.resulting_head_version }
  }

  async certifyCurrentProjectionSourceAdmission(
    input: ObjectProjectionSourceAdmissionCertificationInput
  ): Promise<'certified' | 'admission_epoch_conflict' | 'head_conflict'> {
    const manifest = input.manifest
    const result = await sql<unknown>`
      SELECT certification_status
      FROM public.object_wiki_certify_current_projection_v1(
        ${input.tenantId}::uuid,
        ${input.workspaceKey}::uuid,
        ${input.projectionId}::uuid,
        ${input.expectedEpoch}::bigint,
        ${input.contractRevision},
        ${input.objectRefId}::uuid,
        ${input.objectType},
        ${input.objectId}::uuid,
        ${input.language},
        ${input.lastAuthorizedUserId}::uuid,
        ${uuidArray(manifest.sourceObjectRefIds)},
        ${uuidArray(manifest.sourceAccountIds)},
        ${uuidArray(manifest.externalContainerIds)},
        ${uuidArray(manifest.chatMessageIds)},
        ${uuidArray(manifest.emailMessageIds)},
        ${uuidArray(manifest.emailThreadIds)},
        ${uuidArray(manifest.emailAttachmentIds)}
      )
    `.execute(this.db)
    return ProjectionSourceAdmissionCommitRowSchema.parse(result.rows[0]).certification_status
  }
}
