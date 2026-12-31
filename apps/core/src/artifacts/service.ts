import { agentSessionScope, getArtifactCausativeRunSnapshot, getArtifactCausativeStep, lockArtifactCausativeRun, lockArtifactCausativeStep } from '../db/repositories/agentSession'
/**
 * CanonicalArtifactService — PPW-102/103 Core write path for owner-private artifact identity
 * (slice S1). DDL authority: V20260928180000 (instance/revision), V20260928180140 (output/
 * relation), V20260928180320 (render operation); the cross-slice seam is ./ports. Main's binding
 * corrections (2026-09-28) are reflected throughout: the seal side travels K2/K3/K5 exactly
 * (ready = four byte bindings atomically, failed = all four NULL with the diagnosis in
 * evidence_json only), first-revision creation atomically persists a render operation for
 * requested outputs, while append exports use the exact-revision export request. The render
 * worker owns operation discovery/claims; asset bytes come through the ordinary AssetService
 * version API, and only artifact_instance carries a public_id — the revision reference is its uuid
 * primary key (identity-§1 clarification by Main).
 *
 * Shape mirrors the established services of this layer: constructor-injected Kysely with a
 * `getDatabase()` default (AssetService.ts:629-633), module singleton (AssetService.ts:5275),
 * one `db.transaction().execute` per durable sequence (ppw-103 §6: no external I/O inside), and
 * every statement carrying its own tenant+owner predicate because Core — not RLS — is the
 * authority that turns a missing owner into OWNER_CONTEXT_REQUIRED (identity §5, spec/02:51).
 */

import {pruneSavedTodayArtifact} from '../services/today/TestObjectRegistryProjection'
import { randomUUID } from 'node:crypto'
import { sql, type Kysely } from 'kysely'
import { getDatabase } from '../config/database'
import type { Database } from '../config/database'
import { assetService } from '../services/AssetService'
import type { BResultReceipt } from '../services/BResultService'
import { notificationService } from '../services/NotificationService'
import { canonicalJcs, sha256Digest, sha256DigestOfCanonical } from './canonicalization'
import type {
  ArtifactCtx,
  ArtifactInstanceView,
  ArtifactOutputBytes,
  ArtifactOutputSlot,
  ArtifactPagePreviewInput,
  ArtifactReadPort,
  ArtifactSealPort,
} from './ports'
import { generatePublicId } from './public-id'
import type {
  AppendRevisionOptions,
  ArtifactDatabase,
  ArtifactDeliveryBinding,
  ArtifactExecutor,
  ArtifactFailOutputInput,
  ArtifactInstanceRow,
  ArtifactOperationDbState,
  ArtifactOutputDbState,
  ArtifactOutputReceiptState,
  ArtifactOutputRow,
  ArtifactReceipt,
  ArtifactReadCoverage,
  ArtifactReceiptOutput,
  ArtifactRelationRow,
  ArtifactRenderOperationRow,
  ArtifactRenderSettlementAuthority,
  ArtifactRevisionRow,
  ArtifactSealOutputInput,
  ArtifactSourceRequestFields,
  ArtifactType,
  CreateArtifactInput,
  OutputFormat,
} from './types'
import { ArtifactError } from './types'
import { createArtifactRenderOperation } from './worker/renderPersistence'
import { ArtifactRenderFenceError } from './worker/renderOutbox'

/** The DDL `artifact_instance_type_check` vocabulary; doubling as the default rollout state. */
const ALL_ARTIFACT_TYPES: Record<ArtifactType, true> = {
  chart: true,
  diagram: true,
  document: true,
  presentation: true,
  page: true,
}

/** The DDL `artifact_revision_source_kind_check` vocabulary (mirrors object_ref.source_kind). */
const SOURCE_KIND_VOCABULARY: Record<string, true> = {
  user_created: true,
  provider_synced: true,
  system_created: true,
  agent_created: true,
  imported: true,
  unknown: true,
}

/** ppw-103 §2 format table: per-type exportable formats; a request outside it is a hard error. */
export const SUPPORTED_OUTPUT_FORMATS: Record<ArtifactType, readonly OutputFormat[]> = {
  chart: ['svg', 'png'],
  diagram: ['svg', 'png'],
  document: ['pdf', 'docx', 'xlsx'],
  presentation: ['pdf', 'pptx'],
  page: [],
}

/** The DDL `artifact_output_format_check` vocabulary. */
const OUTPUT_FORMAT_VOCABULARY: Record<OutputFormat, true> = {
  svg: true,
  png: true,
  pdf: true,
  docx: true,
  pptx: true,
  xlsx: true,
}

/** The one slot role the creation path fills; thumbnail/preview roles stay open (DDL comment). */
export const OUTPUT_ROLE_PRIMARY = 'primary'

/** Ceiling on the canonicalized source payload — §S1 pins 1 MiB, error carries size + correction. */
export const ARTIFACT_SOURCE_MAX_BYTES = 1024 * 1024

/** identity §1: "Kollisions-Retry 3×" on UNIQUE (tenant_id, public_id). */
const PUBLIC_ID_COLLISION_RETRIES = 3

/** DDL bounds: V20260928180000:184-191/262-267, V20260928180140:125-133/170, V20260928180320:169-170. */
const SHA256_HEX_PATTERN = /^[a-f0-9]{64}$/
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const TITLE_MAX_LENGTH = 500
const SUMMARY_MAX_LENGTH = 2000
const ROLE_MAX_LENGTH = 80
/** The derived slide-page preview role shape (G1): `slide-page-001`, lexical order == page order. */
const DECK_PAGE_ROLE_PATTERN = /^slide-page-[0-9]{3}$/
const PIN_MAX_LENGTH = 200
const LOCALE_MAX_LENGTH = 35
const IDEMPOTENCY_KEY_MAX_LENGTH = 256
const MAX_REQUESTED_FORMATS = 5

/** The message-part dedupe edge of ppw-102 identity §3/§4; the relation vocabulary is open by DDL design. */
const RELATION_TYPE_ATTACHED_TO = 'attached_to'

const CAUSAL_STEP_DEFERRED_WARNING = {
  code: 'CAUSAL_STEP_DEFERRED',
  message:
    'The causative step is not durable yet; the revision persists session and run provenance, and the step link is recorded when the loop stores this tool call.',
}

export const DIGEST_MEMBER = '$digest'

interface NormalizedCausative {
  causative_session_id: string | null
  causative_run_id: string | null
  causative_step_id: string | null
}

/** Everything normalizeArtifactRequest persists into the revision/slots/relation rows. */
interface NormalizedArtifactRequest {
  digest: string
  manifest: Record<string, unknown>
  sourceKind: string
  sourceSchemaVersion: number
  profilePin: string | null
  templatePin: string | null
  locale: string | null
  causative: NormalizedCausative
  warnings: ArtifactReceipt['warnings']
  requestedOutputs: OutputFormat[]
  idempotencyKey: string | null
  requestFingerprint: string | null
  deliveryBinding: ArtifactDeliveryBinding | null
}

/** The caller-side facts a replay must match against the persisted request (identity §6). */
interface RequestFacts {
  type: ArtifactType
  title: string
  digest: string
  outputs: readonly OutputFormat[]
}

/** Postgres constraint surface, narrowed structurally — never through `any`. */
interface DriverConstraintError {
  code?: unknown
  constraint?: unknown
}

function constraintViolation(error: unknown): { code: string; constraint: string | null } | null {
  if (typeof error !== 'object' || error === null) return null
  const candidate = error as DriverConstraintError
  return typeof candidate.code === 'string'
    ? {
        code: candidate.code,
        constraint: typeof candidate.constraint === 'string' ? candidate.constraint : null,
      }
    : null
}

/**
 * Asset bytes reader, injected so the read path stays testable without storage. The default is
 * the ordinary immutable-version read (AssetService.readPersistedVersion — Main's binding:
 * the AssetService API, no hand-written asset_versions access in this service).
 */
export type ArtifactAssetBytesReader = (input: {
  tenantId: string
  assetVersionId: string
}) => Promise<{ bytes: Buffer; checksum: string | null } | null>

export class CanonicalArtifactService {
  /**
   * `enabledTypes` is the Core-side rollout seam for "do not expose unsupported types before
   * their milestone is active" (ppw-103 §1); S2 owns the chat-scope registration, the governed
   * core keeps the switch so a milestone flip never needs a new code path.
   */
  constructor(
    private readonly db: Kysely<ArtifactDatabase> = getDatabase() as unknown as Kysely<ArtifactDatabase>,
    private readonly enabledTypes: Readonly<
      Partial<Record<ArtifactType, true>>
    > = ALL_ARTIFACT_TYPES,
    private readonly assetBytes: ArtifactAssetBytesReader = (input) =>
      assetService.readPersistedVersion(input)
  ) {}

  /** Wake the existing dispatcher after commit; it alone discovers, fence-claims and queues. */
  private async wakeCommittedRenderOperation(): Promise<void> {
    try {
      const { createHeartbeatHealthStore } = await import('../heartbeat/healthStore')
      const tick = await createHeartbeatHealthStore(this.db as unknown as Kysely<Database>)
        .getLatestTick()
      // API/chat producers have their own scheduler disabled. Bind the hint to the real
      // background tick, as prepared retrieval arrivals do; never bypass the worker's gates.
      if (!tick || tick.config.enabled !== true ||
          !Array.isArray(tick.config.enabled_lanes) ||
          !tick.config.enabled_lanes.includes('artifact.render')) return
      const { enqueueHeartbeatDispatchTask } = await import('../heartbeat/tickJob')
      await enqueueHeartbeatDispatchTask({
        worker_id: tick.worker_id,
        tick_number: tick.tick_number,
        tick_started_at: tick.started_at.toISOString(),
        task: 'artifact.render',
        trigger: 'executor_capacity_refill',
      })
    } catch {
      // The operation is already durable. Queue outages leave it to the periodic discovery;
      // a failed wakeup must neither roll back the artifact nor start another render path.
      console.warn('[artifact.render] Immediate wakeup unavailable; the heartbeat tick will recover')
    }
  }

  /**
   * Output-bearing creates atomically persist slots and a worker-discoverable operation. The
   * operation idempotency key arbitrates concurrent replays; outputless keyed creates lock the
   * durable agent run and replay inside that transaction.
   */
  async createWithFirstRevision(
    input: CreateArtifactInput,
    ctx: ArtifactCtx
  ): Promise<ArtifactReceipt> {
    const owner = this.requireOwnerContext(ctx)
    if (ALL_ARTIFACT_TYPES[input.type] !== true) {
      throw new ArtifactError(
        'SOURCE_INVALID',
        'The artifact type is outside the DDL vocabulary.',
        {
          type: input.type,
        }
      )
    }
    if (this.enabledTypes[input.type] !== true) {
      throw new ArtifactError(
        'TYPE_DISABLED',
        `${input.type} artifacts are not enabled for this deployment scope yet.`,
        { type: input.type }
      )
    }
    const title = input.title.trim()
    if (title.length === 0 || title.length > TITLE_MAX_LENGTH) {
      throw new ArtifactError('SOURCE_INVALID', 'The artifact title must be 1-500 characters.', {
        length: input.title.length,
      })
    }
    if (input.summary !== undefined && input.summary.length > SUMMARY_MAX_LENGTH) {
      throw new ArtifactError('SOURCE_INVALID', 'The artifact summary exceeds 2000 characters.', {
        length: input.summary.length,
      })
    }
    const request = this.normalizeArtifactRequest(input, ctx)
    const outputs = this.validateOutputs(input.type, request.requestedOutputs)
    const operationIdempotencyKey = request.idempotencyKey
    if (outputs.length > 0 && operationIdempotencyKey === null) {
      throw new ArtifactError(
        'IDEMPOTENCY_CONFLICT',
        'An output-bearing artifact create requires a durable idempotency key.'
      )
    }
    const facts: RequestFacts = {
      type: input.type,
      title,
      digest: request.digest,
      outputs,
    }
    if (outputs.length > 0) {
      const replay = await this.probeIdempotency(this.db, ctx, request, facts)
      if (replay) return replay
    }
    for (let attempt = 0; ; attempt += 1) {
      try {
        const { receipt, bResultReceipt } = await this.db.transaction().execute(async (trx) => {
          if (outputs.length === 0 && request.idempotencyKey !== null) {
            const causal = request.causative
            if (causal.causative_session_id === null || causal.causative_run_id === null) {
              throw new ArtifactError(
                'IDEMPOTENCY_CONFLICT',
                'An outputless keyed create requires a durable agent run identity.',
                { idempotency_key: request.idempotencyKey }
              )
            }
            const runRow = await lockArtifactCausativeRun(agentSessionScope(ctx.tenant_id, trx), { sessionId: causal.causative_session_id, runId: causal.causative_run_id })
            if (!runRow) {
              throw new ArtifactError(
                'IDEMPOTENCY_CONFLICT',
                'The outputless create run is not durable, so its retry cannot be serialized safely.',
                { idempotency_key: request.idempotencyKey }
              )
            }
            const stepRow =
              causal.causative_step_id === null
                ? undefined
                : await lockArtifactCausativeStep(agentSessionScope(ctx.tenant_id, trx), { runId: causal.causative_run_id, stepId: causal.causative_step_id })
            const replay = await this.probeIdempotency(trx, ctx, request, facts)
            if (replay) return { receipt: replay, bResultReceipt: null }
            if (!stepRow && request.deliveryBinding === null) {
              throw new ArtifactError(
                'IDEMPOTENCY_CONFLICT',
                'The outputless create has neither a durable causal step nor a message/tool-call binding for replay.',
                { idempotency_key: request.idempotencyKey }
              )
            }
          }
          const now = new Date()
          const instance = await trx
            .insertInto('artifact_instance')
            .values({
              id: randomUUID(),
              tenant_id: ctx.tenant_id,
              public_id: generatePublicId('art'),
              owner_user_id: owner,
              artifact_type: input.type,
              title,
              summary: input.summary ?? null,
              current_revision_id: null, // deferred FK: set by the pointer update below
              created_by_agent_id: ctx.agent_id ?? null,
              deleted_at: null,
              created_at: now,
              updated_at: now,
            })
            .returningAll()
            .executeTakeFirstOrThrow()
          const revision = await this.insertRevision(
            trx,
            ctx,
            request,
            instance.id,
            randomUUID(),
            1,
            now
          )
          await trx
            .updateTable('artifact_instance')
            .set({ current_revision_id: revision.id, updated_at: now })
            .where('tenant_id', '=', ctx.tenant_id)
            .where('id', '=', instance.id)
            .execute()
          await this.persistPendingSlots(trx, ctx, outputs, revision.id, now)
          const operation =
            outputs.length === 0
              ? null
              : await createArtifactRenderOperation(trx as unknown as Kysely<Database>, {
                  tenantId: ctx.tenant_id,
                  artifactId: instance.id,
                  revisionId: revision.id,
                  formats: outputs,
                  idempotencyKey: operationIdempotencyKey!,
                  causative: {
                    session_id: request.causative.causative_session_id,
                    run_id: request.causative.causative_run_id,
                    step_id: request.causative.causative_step_id,
                  },
                  createdByUserId: owner,
                  createdByAgentId: ctx.agent_id ?? null,
                  now,
                })
          if (
            operation &&
            (operation.artifact_id !== instance.id || operation.revision_id !== revision.id)
          ) {
            throw new ArtifactError(
              'IDEMPOTENCY_CONFLICT',
              'The render idempotency key was concurrently created for a different artifact.',
              { idempotency_key: operationIdempotencyKey, operation_ref: operation.id }
            )
          }
          await this.persistDeliveryBinding(trx, ctx, request, revision.id, now)
          const bResultReceipt = outputs.length === 0
            ? await this.storeArtifactLedgerResult(trx, ctx, owner, instance, revision)
            : null
          const receipt = creationReceipt(
            instance.public_id,
            revision.id,
            outputs,
            request.warnings,
            operation?.id ?? null,
            projectArtifactReadCoverage(revision.source_manifest)
          )
          return { receipt, bResultReceipt }
        })
        if (receipt.operation_ref) await this.wakeCommittedRenderOperation()
        await this.checkCreatedArtifactResult(ctx, owner, bResultReceipt)
        return receipt
      } catch (error) {
        if (
          error instanceof ArtifactError &&
          error.code === 'IDEMPOTENCY_CONFLICT' &&
          outputs.length > 0
        ) {
          const replay = await this.probeIdempotency(this.db, ctx, request, facts)
          if (replay) return replay
        }
        const retryable =
          constraintViolation(error)?.constraint === 'artifact_instance_tenant_public_id_unique'
        if (!retryable || attempt >= PUBLIC_ID_COLLISION_RETRIES) throw this.mapDriverError(error)
      }
    }
  }

  /**
   * identity §2: append-only history, pinned flat signature. The instance row is locked FOR
   * UPDATE so the max+1 reservation and the revision insert share one transaction; an If-Match
   * `expected_revision_ref` against the current pointer answers SOURCE_VERSION_CONFLICT, never a
   * silent overwrite. Append revisions remain operation-free; their exports are enqueued through
   * the exact-revision request, so their creation receipt has no operation_ref.
   * artifact_ref accepts the `art_` public id or the instance uuid.
   */
  async appendRevision(
    artifact_ref: string,
    source: unknown,
    source_kind: string,
    source_schema_version: number,
    ctx: ArtifactCtx,
    options: AppendRevisionOptions = {}
  ): Promise<ArtifactReceipt> {
    const owner = this.requireOwnerContext(ctx)
    const request = this.normalizeArtifactRequest(
      {
        source,
        source_kind,
        source_schema_version,
        outputs: options.outputs,
        idempotency_key: options.idempotency_key,
        request_fingerprint: options.request_fingerprint,
        delivery_binding: options.delivery_binding,
        profile_pin: options.profile_pin,
        template_pin: options.template_pin,
        locale: options.locale,
      },
      ctx
    )
    try {
      const { receipt, bResultReceipt } = await this.db.transaction().execute(async (trx) => {
        const found = await this.selectOwnedInstance(trx, artifact_ref.trim(), owner, ctx, true)
        if (!found) throw this.notAccessible(artifact_ref)
        if (
          !options.enqueue_render && options.expected_revision_ref !== undefined &&
          found.current_revision_id !== options.expected_revision_ref
        ) {
          throw new ArtifactError(
            'SOURCE_VERSION_CONFLICT',
            'The artifact no longer carries the revision this append was promised against.',
            {
              artifact_ref: found.public_id,
              expected_revision_ref: options.expected_revision_ref,
              current_revision_ref: found.current_revision_id,
            }
          )
        }
        const outputs = this.validateOutputs(found.artifact_type, request.requestedOutputs)
        const replay = await this.probeIdempotency(trx, ctx, request, {
          type: found.artifact_type,
          title: found.title,
          digest: request.digest,
          outputs,
        })
        if (replay) return { receipt: replay, bResultReceipt: null }
        if (options.enqueue_render && options.expected_revision_ref !== undefined && found.current_revision_id !== options.expected_revision_ref)
          throw new ArtifactError('SOURCE_VERSION_CONFLICT', 'The artifact changed before this edit was committed.')
        const latest = await trx
          .selectFrom('artifact_revision')
          .select('revision_number')
          .where('tenant_id', '=', ctx.tenant_id)
          .where('artifact_id', '=', found.id)
          .orderBy('revision_number', 'desc')
          .limit(1)
          .executeTakeFirst()
        const nextNumber = latest ? Number(latest.revision_number) + 1 : 2
        const now = new Date()
        const revision = await this.insertRevision(
          trx,
          ctx,
          request,
          found.id,
          randomUUID(),
          nextNumber,
          now
        )
        await trx
          .updateTable('artifact_instance')
          .set({ current_revision_id: revision.id, updated_at: now })
          .where('tenant_id', '=', ctx.tenant_id)
          .where('id', '=', found.id)
          .execute()
        await this.persistPendingSlots(trx, ctx, outputs, revision.id, now)
        let editOperation: Awaited<ReturnType<typeof createArtifactRenderOperation>> | null = null
        if (options.enqueue_render) {
          if (outputs.length !== 1 || !request.idempotencyKey) throw new ArtifactError('SOURCE_INVALID', 'An edited revision requires one output and an idempotency key.')
          editOperation = await createArtifactRenderOperation(trx as unknown as Kysely<Database>, {
            tenantId: ctx.tenant_id, artifactId: found.id, revisionId: revision.id, formats: outputs,
            idempotencyKey: request.idempotencyKey, createdByUserId: owner,
            createdByAgentId: ctx.agent_id ?? null, now,
          })
        }
        await this.persistDeliveryBinding(trx, ctx, request, revision.id, now)
        const bResultReceipt = outputs.length === 0
          ? await this.storeArtifactLedgerResult(trx, ctx, owner, found, revision)
          : null
        const receipt = creationReceipt(
          found.public_id, revision.id, outputs, request.warnings, editOperation?.id ?? null,
          projectArtifactReadCoverage(revision.source_manifest)
        )
        return { receipt, bResultReceipt }
      })
      if (options.enqueue_render) await this.wakeCommittedRenderOperation()
      await this.checkCreatedArtifactResult(ctx, owner, bResultReceipt)
      return receipt
    } catch (error) {
      throw this.mapDriverError(error)
    }
  }

  /**
   * ArtifactReadPort.resolve. Resolves an `art_` public id or instance uuid to the owner's view
   * (head or an explicitly pinned revision + its output slots). Foreign owner, foreign tenant,
   * soft-deleted or pointer-less instances all answer the same REFERENCE_NOT_ACCESSIBLE; a missing owner context
   * answers OWNER_CONTEXT_REQUIRED, never an agent fallback (identity §5, spec/02:51).
   */
  async resolve(
    artifactRef: string,
    ctx: ArtifactCtx,
    revisionRef?: string
  ): Promise<ArtifactInstanceView> {
    const owner = this.requireOwnerContext(ctx)
    const trimmed = artifactRef.trim()
    if (trimmed.length === 0) throw this.notAccessible(artifactRef)
    const instance = await this.selectOwnedInstance(this.db, trimmed, owner, ctx, false)
    if (!instance || !instance.current_revision_id) throw this.notAccessible(trimmed)
    const selectedRevision =
      revisionRef === undefined ? instance.current_revision_id : revisionRef.trim()
    if (!UUID_PATTERN.test(selectedRevision)) throw this.notAccessible(trimmed)
    const revision = await this.db
      .selectFrom('artifact_revision')
      .selectAll()
      .where('tenant_id', '=', ctx.tenant_id)
      .where('artifact_id', '=', instance.id)
      .where('id', '=', selectedRevision)
      .executeTakeFirst()
    if (!revision) throw this.notAccessible(trimmed)
    const slots = await this.selectRevisionSlots(this.db, ctx.tenant_id, revision.id)
    return this.projectInstanceView(instance, revision, slots)
  }

  /**
   * ArtifactReadPort.loadOutputBytes — Main's binding shape {bytes, mime, size_bytes}. Bytes of
   * one SEALED (ready) output slot, read through the ordinary AssetService version API (no
   * hand-written asset_versions access in this service); the slot's persisted byte_sha256 must
   * match the stored checksum, so a silent byte swap can never render as the sealed revision.
   * Non-ready, foreign or unverifiable → REFERENCE_NOT_ACCESSIBLE (ppw-103 §9, no path leak).
   */
  async loadOutputBytes(outputId: string, ctx: ArtifactCtx): Promise<ArtifactOutputBytes> {
    const owner = this.requireOwnerContext(ctx)
    const slot = await this.db
      .selectFrom('artifact_output')
      .selectAll()
      .where('tenant_id', '=', ctx.tenant_id)
      .where('id', '=', outputId.trim())
      .executeTakeFirst()
    if (
      !slot ||
      slot.state !== 'ready' ||
      !slot.asset_version_id ||
      !slot.byte_sha256 ||
      !slot.mime ||
      slot.size_bytes === null
    ) {
      throw this.notAccessible(outputId)
    }
    const revision = await this.db
      .selectFrom('artifact_revision')
      .selectAll()
      .where('tenant_id', '=', ctx.tenant_id)
      .where('id', '=', slot.revision_id)
      .executeTakeFirst()
    if (!revision) throw this.notAccessible(outputId)
    const instance = await this.db
      .selectFrom('artifact_instance')
      .selectAll()
      .where('tenant_id', '=', ctx.tenant_id)
      .where('id', '=', revision.artifact_id)
      .where('owner_user_id', '=', owner)
      .where('deleted_at', 'is', null)
      .executeTakeFirst()
    if (!instance) throw this.notAccessible(outputId)
    const persisted = await this.assetBytes({
      tenantId: ctx.tenant_id,
      assetVersionId: slot.asset_version_id,
    })
    if (!persisted) throw this.notAccessible(outputId)
    const storedChecksum = persisted.checksum?.toLowerCase().replace(/^sha256[-:]/, '') ?? null
    if (storedChecksum !== null && storedChecksum !== slot.byte_sha256) {
      throw new ArtifactError(
        'REFERENCE_NOT_ACCESSIBLE',
        'The stored bytes do not match the sealed digest of this output slot.',
        { output_ref: slot.id }
      )
    }
    return { bytes: persisted.bytes, mime: slot.mime, size_bytes: Number(slot.size_bytes) }
  }

  /**
   * ArtifactSealPort.sealOutput — the ready branch (K2): one UPDATE of the existing slot row
   * through the granted columns only (K3: state, asset_version_id, byte_sha256, mime,
   * size_bytes, evidence_json, updated_at); identity columns are never touched and a row is
   * never re-created ("a byte swap retires -> re-binds the SAME slot row", V20260928180140:300-301).
   */
  async sealOutput(
    input: ArtifactSealOutputInput,
    ctx: ArtifactCtx,
    authority: ArtifactRenderSettlementAuthority
  ): Promise<ArtifactOutputSlot> {
    const owner = this.requireOwnerContext(ctx)
    if (!SHA256_HEX_PATTERN.test(input.byte_sha256)) {
      throw new ArtifactError(
        'SOURCE_INVALID',
        'byte_sha256 must be 64 lowercase hex characters (DDL artifact_output_byte_sha256_check).',
        { byte_sha256_length: input.byte_sha256.length }
      )
    }
    const mime = input.mime.trim()
    if (mime.length === 0 || mime.length > PIN_MAX_LENGTH) {
      throw new ArtifactError('SOURCE_INVALID', 'mime must be trimmed, non-empty and <=200 chars.')
    }
    if (!Number.isInteger(input.size_bytes) || input.size_bytes <= 0) {
      throw new ArtifactError('SOURCE_INVALID', 'size_bytes must be a positive integer.')
    }
    if (!UUID_PATTERN.test(input.asset_version_id)) {
      throw new ArtifactError('SOURCE_INVALID', 'asset_version_id must be a uuid (weak reference).')
    }
    return this.settleSlot(
      {
        revision_ref: input.revision_ref,
        format: input.format,
        role: input.role,
        asset_version_id: input.asset_version_id,
        byte_sha256: input.byte_sha256,
        mime,
        size_bytes: input.size_bytes,
      },
      ctx,
      owner,
      'ready',
      input.evidence ?? {},
      authority
    )
  }

  /**
   * ArtifactSealPort.failOutput — the failed branch (K5): the DDL state-shape CHECK forces
   * asset_version_id, byte_sha256, mime and size_bytes NULL while failed; the diagnosis travels
   * exclusively in evidence_json (jsonb-object CHECK), never in a byte column.
   */
  async failOutput(
    input: ArtifactFailOutputInput,
    ctx: ArtifactCtx,
    authority: ArtifactRenderSettlementAuthority
  ): Promise<ArtifactOutputSlot> {
    const owner = this.requireOwnerContext(ctx)
    if (canonicalObjectOrNull(input.evidence) === null) {
      throw new ArtifactError(
        'SOURCE_INVALID',
        'evidence must be a plain JSON object; the DDL admits no other jsonb shape.'
      )
    }
    return this.settleSlot(
      {
        revision_ref: input.revision_ref,
        format: input.format,
        role: input.role,
        asset_version_id: null,
        byte_sha256: null,
        mime: null,
        size_bytes: null,
      },
      ctx,
      owner,
      'failed',
      input.evidence,
      authority
    )
  }

  /**
   * Derived slide-page preview of a presentation deck (G1) — the narrow sibling of `sealOutput`.
   *
   * Why not `sealOutput`: that path settles a slot the CREATION path persisted for a format the
   * caller requested, and it enforces exactly that (`requested_formats_json.includes(format)` and
   * `SUPPORTED_OUTPUT_FORMATS[type]`). A page preview is neither requested nor an export format of
   * a presentation (`['pdf','pptx']`), and its page count is unknown until the PDF exists, so its
   * slot cannot be pre-persisted. Both of those checks stay untouched; this method is narrower
   * instead of wider — it accepts ONE format (`png`), ONE artifact type (`presentation`) and ONE
   * role shape (`slide-page-<NNN>`), and it refuses everything else.
   *
   * Same trust discipline as `settleSlot`: owner+tenant scope, instance row locked FOR UPDATE, the
   * exact operation id at the exact running fence, all four byte bindings written atomically, and
   * only the seven granted UPDATE columns (schema.sql:86574-86623 — SELECT/INSERT plus
   * state/asset_version_id/byte_sha256/mime/size_bytes/evidence_json/updated_at). The slot is
   * INSERTed when absent (ON CONFLICT DO NOTHING on `artifact_output_revision_slot_unique`) because
   * the runtime grant carries no DELETE and a re-run must not fabricate a second row.
   */
  async sealPagePreviewOutput(
    input: ArtifactPagePreviewInput,
    ctx: ArtifactCtx,
    authority: ArtifactRenderSettlementAuthority
  ): Promise<ArtifactOutputSlot> {
    return this.sealSupplementalPresentationOutput(input, ctx, authority, 'png')
  }

  async sealNativeFallbackPptxOutput(
    input: ArtifactSealOutputInput, ctx: ArtifactCtx, authority: ArtifactRenderSettlementAuthority
  ): Promise<ArtifactOutputSlot> {
    if (input.format !== 'pptx') throw new ArtifactError('OUTPUT_UNSUPPORTED', 'Native conversion recovery supplies PPTX only.')
    return this.sealSupplementalPresentationOutput({ ...input, role: input.role ?? 'primary' }, ctx, authority, 'pptx')
  }

  private async sealSupplementalPresentationOutput(
    input: ArtifactPagePreviewInput, ctx: ArtifactCtx, authority: ArtifactRenderSettlementAuthority,
    format: 'png' | 'pptx'
  ): Promise<ArtifactOutputSlot> {
    const owner = this.requireOwnerContext(ctx)
    if (format === 'png' ? !DECK_PAGE_ROLE_PATTERN.test(input.role) : input.role !== 'primary') {
      throw new ArtifactError(
        'SOURCE_INVALID',
        'A slide-page preview role must be slide-page-<NNN> (1-based, zero-padded to three digits).',
        { role: input.role }
      )
    }
    if (!SHA256_HEX_PATTERN.test(input.byte_sha256)) {
      throw new ArtifactError(
        'SOURCE_INVALID',
        'byte_sha256 must be 64 lowercase hex characters (DDL artifact_output_byte_sha256_check).',
        { byte_sha256_length: input.byte_sha256.length }
      )
    }
    const mime = input.mime.trim()
    if (mime.length === 0 || mime.length > PIN_MAX_LENGTH) {
      throw new ArtifactError('SOURCE_INVALID', 'mime must be trimmed, non-empty and <=200 chars.')
    }
    if (!Number.isInteger(input.size_bytes) || input.size_bytes <= 0) {
      throw new ArtifactError('SOURCE_INVALID', 'size_bytes must be a positive integer.')
    }
    if (!UUID_PATTERN.test(input.asset_version_id)) {
      throw new ArtifactError('SOURCE_INVALID', 'asset_version_id must be a uuid (weak reference).')
    }
    const revisionRef = input.revision_ref.trim()
    if (!UUID_PATTERN.test(revisionRef)) throw this.notAccessible(input.revision_ref)
    if (
      !authority ||
      !UUID_PATTERN.test(authority.operation_id) ||
      !Number.isSafeInteger(authority.expected_fence) ||
      authority.expected_fence < 1
    ) {
      throw new ArtifactRenderFenceError(
        'output settlement requires the exact operation id and claim fence'
      )
    }
    const evidence = input.evidence ?? {}
    const settled = await this.db.transaction().execute(async (trx) => {
      const revision = await trx
        .selectFrom('artifact_revision')
        .selectAll()
        .where('tenant_id', '=', ctx.tenant_id)
        .where('id', '=', revisionRef)
        .executeTakeFirst()
      if (!revision) throw this.notAccessible(revisionRef)
      const instance = await trx
        .selectFrom('artifact_instance')
        .selectAll()
        .where('tenant_id', '=', ctx.tenant_id)
        .where('id', '=', revision.artifact_id)
        .where('owner_user_id', '=', owner)
        .where('deleted_at', 'is', null)
        .forUpdate()
        .executeTakeFirst()
      if (!instance) throw this.notAccessible(revisionRef)
      // A document carries its first-page preview (`slide-page-001`) only; pptx stays presentation-only.
      const documentFirstPage =
        instance.artifact_type === 'document' && format === 'png' && input.role === 'slide-page-001'
      if (instance.artifact_type !== 'presentation' && !documentFirstPage) {
        throw new ArtifactError(
          'OUTPUT_UNSUPPORTED',
          `Only a presentation carries slide-page previews; a ${instance.artifact_type} does not.`,
          { type: instance.artifact_type, format: 'png' }
        )
      }
      const operation = await trx
        .selectFrom('artifact_render_operation')
        .selectAll()
        .where('tenant_id', '=', ctx.tenant_id)
        .where('id', '=', authority.operation_id)
        .where('artifact_id', '=', instance.id)
        .where('revision_id', '=', revision.id)
        .where('state', '=', 'running')
        .where('fence', '=', String(authority.expected_fence))
        .forUpdate()
        .executeTakeFirst()
      if (!operation) {
        throw new ArtifactRenderFenceError(
          'output settlement lost the render claim or exact revision binding'
        )
      }
      if (format === 'pptx') {
        const source = revision.source_manifest as { spec?: { slides?: Array<{ native?: unknown }> }; slides?: Array<{ native?: unknown }> }
        const slides = source.spec?.slides ?? source.slides
        const failedPdf = await trx.selectFrom('artifact_output').select(['state', 'evidence_json'])
          .where('tenant_id', '=', ctx.tenant_id).where('revision_id', '=', revision.id)
          .where('format', '=', 'pdf').where('role', '=', 'primary').executeTakeFirst()
        if (!operation.requested_formats_json.includes('pdf') ||
            !slides?.length || !slides.every(slide => slide.native) ||
            failedPdf?.state !== 'failed' ||
            (failedPdf.evidence_json as Record<string, unknown>)?.code !== 'NATIVE_PRESENTATION_PDF_FAILED') {
          throw new ArtifactError('OUTPUT_UNSUPPORTED', 'A supplemental PPTX requires this native revision’s failed requested PDF conversion.')
        }
      }
      const now = new Date()
      await trx
        .insertInto('artifact_output')
        .values({
          id: randomUUID(),
          tenant_id: ctx.tenant_id,
          revision_id: revision.id,
          format,
          role: input.role,
          state: 'pending',
          asset_version_id: null,
          byte_sha256: null,
          mime: null,
          size_bytes: null,
          evidence_json: {},
          created_at: now,
          updated_at: now,
        })
        .onConflict((oc) =>
          oc.columns(['tenant_id', 'revision_id', 'format', 'role']).doNothing()
        )
        .execute()
      const updated = await trx
        .updateTable('artifact_output')
        .set({
          state: 'ready',
          asset_version_id: input.asset_version_id,
          byte_sha256: input.byte_sha256,
          mime,
          size_bytes: input.size_bytes,
          evidence_json: evidence,
          updated_at: new Date(),
        })
        .where('tenant_id', '=', ctx.tenant_id)
        .where('revision_id', '=', revision.id)
        .where('format', '=', format)
        .where('role', '=', input.role)
        .executeTakeFirst()
      if (Number(updated?.numUpdatedRows ?? 0) !== 1) {
        throw this.notAccessible(`${input.revision_ref}/png/${input.role}`)
      }
      const row = await trx
        .selectFrom('artifact_output')
        .selectAll()
        .where('tenant_id', '=', ctx.tenant_id)
        .where('revision_id', '=', revision.id)
        .where('format', '=', format)
        .where('role', '=', input.role)
        .executeTakeFirstOrThrow()
      const bResultReceipt = format === 'pptx'
        ? await this.storeSettledArtifactLedgerResult(
          trx, ctx, owner, instance, revision, operation.requested_formats_json
        )
        : null
      return { slot: projectSlot(row), instance, revision, requestedFormats: operation.requested_formats_json, bResultReceipt }
    })
    if (format === 'pptx') {
      await this.notifySettledResult(ctx, owner, settled.instance, settled.revision,
        settled.requestedFormats, settled.bResultReceipt?.id ?? null)
        .finally(() => this.checkCreatedArtifactResult(ctx, owner, settled.bResultReceipt))
    }
    return settled.slot
  }

  /**
   * Governed tombstone (ppw-103 §8 DELETE surface): owner/tenant-scoped lookup, then one UPDATE
   * of deleted_at plus exact-ref saved Today pruning, atomically — the route never touches artifact_* directly. A foreign, already-retired or
   * unknown reference answers the same REFERENCE_NOT_ACCESSIBLE, so a double delete never
   * reveals prior existence.
   */
  async retire(artifactRef: string, ctx: ArtifactCtx): Promise<void> {
    const owner = this.requireOwnerContext(ctx)
    await this.db.transaction().execute(async (trx) => {
      const instance = await this.selectOwnedInstance(trx, artifactRef.trim(), owner, ctx, true)
      if (!instance) throw this.notAccessible(artifactRef)
      const updated = await trx
        .updateTable('artifact_instance')
        .set({ deleted_at: new Date(), updated_at: new Date() })
        .where('tenant_id', '=', ctx.tenant_id)
        .where('owner_user_id', '=', owner)
        .where('id', '=', instance.id)
        .where('deleted_at', 'is', null)
        .executeTakeFirst()
      if (Number(updated?.numUpdatedRows ?? 0) !== 1) throw this.notAccessible(artifactRef)
      const revisions = await trx.selectFrom('artifact_revision').select('id')
        .where('tenant_id', '=', ctx.tenant_id).where('artifact_id', '=', instance.id).execute()
      const retiredRefs = [`artifact_instance:${instance.id}`, `artifact:${instance.id}`,
        ...revisions.map(revision => `artifact_revision:${revision.id}`)]
      // Lock the owner's existing saved carrier; the dirty fence also blocks an in-flight rebuild
      // from restoring a title read before this tombstone. Unrelated last-good content stays.
      const saved = trx as unknown as Kysely<Database>
      const rows = await saved.selectFrom('lagebild_section').select(['id', 'payload', 'source_refs'])
        .where('tenant_id', '=', ctx.tenant_id).where('user_id', '=', owner).where('section', '=', 'today')
        .forUpdate().execute()
      for (const row of rows) {
        const pruned = pruneSavedTodayArtifact(row.payload, retiredRefs)
        const removed = new Set([...retiredRefs, ...pruned.removed_refs])
        const sourceRefs = (row.source_refs ?? []).filter(ref => !removed.has(ref))
        if (!pruned.changed && sourceRefs.length === (row.source_refs ?? []).length) continue
        await saved.updateTable('lagebild_section').set({payload: pruned.payload, source_refs: sourceRefs,
          stale_since: sql`coalesce(stale_since,clock_timestamp())`, dirty_version: sql`dirty_version+1`})
          .where('tenant_id', '=', ctx.tenant_id).where('user_id', '=', owner).where('section', '=', 'today')
          .where('id', '=', row.id).execute()
      }
    })
  }

  // --- internals ---------------------------------------------------------------------------

  private requireOwnerContext(ctx: ArtifactCtx): string {
    if (!ctx.tenant_id || ctx.owner_user_id === null || ctx.owner_user_id === '') {
      throw new ArtifactError(
        'OWNER_CONTEXT_REQUIRED',
        'An artifact action needs a resolved owner uid inside the tenant; the agent identity is never a fallback.',
        { agent_id: ctx.agent_id ?? null }
      )
    }
    return ctx.owner_user_id
  }

  private notAccessible(ref: string): ArtifactError {
    return new ArtifactError(
      'REFERENCE_NOT_ACCESSIBLE',
      'The reference does not resolve to an artifact of this owner in this tenant.',
      { ref }
    )
  }

  /** Owner+tenant scope for one instance by public_id or (uuid-form only) row id, un-deleted. */
  private async selectOwnedInstance(
    executor: ArtifactExecutor,
    ref: string,
    owner: string,
    ctx: ArtifactCtx,
    forUpdate: boolean
  ): Promise<ArtifactInstanceRow | undefined> {
    const scoped = (column: 'public_id' | 'id') => {
      const query = executor
        .selectFrom('artifact_instance')
        .selectAll()
        .where('tenant_id', '=', ctx.tenant_id)
        .where('owner_user_id', '=', owner)
        .where(column, '=', ref)
        .where('deleted_at', 'is', null)
      return forUpdate ? query.forUpdate().executeTakeFirst() : query.executeTakeFirst()
    }
    const byPublic = await scoped('public_id')
    if (byPublic) return byPublic
    if (!UUID_PATTERN.test(ref)) return undefined
    return scoped('id')
  }

  private async selectRevisionSlots(
    executor: ArtifactExecutor,
    tenantId: string,
    revisionId: string
  ): Promise<ArtifactOutputRow[]> {
    return executor
      .selectFrom('artifact_output')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('revision_id', '=', revisionId)
      .orderBy('format')
      .orderBy('role')
      .execute()
  }

  private async insertRevision(
    trx: ArtifactExecutor,
    ctx: ArtifactCtx,
    request: NormalizedArtifactRequest,
    instanceId: string,
    revisionId: string,
    revisionNumber: number,
    now: Date
  ): Promise<ArtifactRevisionRow> {
    let causative = request.causative
    if (causative.causative_step_id !== null && causative.causative_run_id !== null) {
      // The step row of the CURRENT tool call is only persisted when the loop records its
      // result — a create inside its own turn would violate the (tenant, run, id) FK and lose
      // the whole artifact to a false REFERENCE_NOT_ACCESSIBLE. Degrade to session+run (the
      // DDL shape admits it) and surface the deferral on the receipt instead.
      const stepRow = await getArtifactCausativeStep(agentSessionScope(ctx.tenant_id, trx), { runId: causative.causative_run_id, stepId: causative.causative_step_id })
      if (!stepRow) {
        causative = { ...causative, causative_step_id: null }
        request.warnings.push({ ...CAUSAL_STEP_DEFERRED_WARNING })
      }
    }
    return await trx
      .insertInto('artifact_revision')
      .values({
        id: revisionId,
        tenant_id: ctx.tenant_id,
        artifact_id: instanceId,
        revision_number: revisionNumber,
        source_schema_version: request.sourceSchemaVersion,
        source_kind: request.sourceKind,
        source_manifest: request.manifest,
        source_sha256: request.digest,
        profile_pin: request.profilePin,
        template_pin: request.templatePin,
        locale: request.locale,
        ...causative,
        created_by_user_id: ctx.owner_user_id,
        created_by_agent_id: ctx.agent_id ?? null,
        created_at: now,
      })
      .returningAll()
      .executeTakeFirstOrThrow()
  }

  /** Every request-side check that does not need the database, run before the transaction. */
  private normalizeArtifactRequest(
    input: ArtifactSourceRequestFields,
    ctx: ArtifactCtx
  ): NormalizedArtifactRequest {
    if (SOURCE_KIND_VOCABULARY[input.source_kind] !== true) {
      throw new ArtifactError(
        'SOURCE_INVALID',
        `source_kind must be one of: ${Object.keys(SOURCE_KIND_VOCABULARY).join(', ')}.`,
        { source_kind: input.source_kind }
      )
    }
    if (!Number.isInteger(input.source_schema_version) || input.source_schema_version <= 0) {
      throw new ArtifactError(
        'SOURCE_INVALID',
        'source_schema_version must be a positive integer (DDL revision_source_schema_positive_check).',
        { source_schema_version: input.source_schema_version }
      )
    }
    let canonical: string
    try {
      canonical = canonicalJcs(input.source)
    } catch {
      throw new ArtifactError(
        'SOURCE_INVALID',
        'The typed source is not JSON: cycles, non-finite numbers or non-plain objects fail closed.'
      )
    }
    const canonicalBytes = Buffer.byteLength(canonical, 'utf8')
    if (canonicalBytes > ARTIFACT_SOURCE_MAX_BYTES) {
      throw new ArtifactError(
        'PAYLOAD_LIMIT',
        `The canonicalized source is ${canonicalBytes} bytes, over the ${ARTIFACT_SOURCE_MAX_BYTES}-byte bound; reduce the specification or split it into a smaller revision.`,
        { limit_bytes: ARTIFACT_SOURCE_MAX_BYTES, actual_bytes: canonicalBytes }
      )
    }
    const parsed = JSON.parse(canonical) as unknown
    const sourceIsPlainRecord =
      typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
    if (
      sourceIsPlainRecord &&
      (DIGEST_MEMBER in (parsed as Record<string, unknown>) ||
        'coverage' in (parsed as Record<string, unknown>))
    ) {
      throw new ArtifactError(
        'SOURCE_INVALID',
        `The source must not carry reserved '${DIGEST_MEMBER}' or 'coverage' members; the service owns them.`
      )
    }
    const digest = sha256DigestOfCanonical(canonical)
    const manifest: Record<string, unknown> = sourceIsPlainRecord
      ? { ...(parsed as Record<string, unknown>), [DIGEST_MEMBER]: digest }
      : { source: parsed, [DIGEST_MEMBER]: digest }
    // Coverage is server operational metadata, like $digest. source_sha256 continues to
    // identify exactly the authored source; a later read/retry cannot change that identity.
    manifest.coverage = normalizeReadCoverage(input.read_coverage, ctx)
    // Reuse the existing operational envelope: authored-source hashes, renderers and
    // model source reads already exclude it. Freeze lineage with this exact revision.
    if (ctx.session_reader_sources && ctx.session_reader_sources.session_id === ctx.causative?.session_id) {
      manifest.coverage = { ...(manifest.coverage as Record<string, unknown>), session_reader_sources: ctx.session_reader_sources }
    }
    for (const [field, value, bound] of [
      ['profile_pin', input.profile_pin, PIN_MAX_LENGTH],
      ['template_pin', input.template_pin, PIN_MAX_LENGTH],
      ['locale', input.locale, LOCALE_MAX_LENGTH],
    ] as const) {
      if (
        value !== undefined &&
        (value !== value.trim() || value.length === 0 || value.length > bound)
      ) {
        throw new ArtifactError(
          'SOURCE_INVALID',
          `${field} must be trimmed, non-empty and bounded.`,
          {
            field,
          }
        )
      }
    }
    const requestedOutputs = input.outputs ?? []
    if (requestedOutputs.length > MAX_REQUESTED_FORMATS) {
      throw new ArtifactError(
        'SOURCE_INVALID',
        'At most 5 output formats may be requested (DDL requested_formats_json cardinality).',
        { requested: requestedOutputs.length }
      )
    }
    const idempotencyKey = input.idempotency_key?.trim() ?? ''
    if (idempotencyKey.length > IDEMPOTENCY_KEY_MAX_LENGTH) {
      throw new ArtifactError('SOURCE_INVALID', 'The idempotency key exceeds 256 characters.')
    }
    if (input.delivery_binding !== undefined) {
      const { message_part_id, causative_tool_call_id } = input.delivery_binding
      if (!UUID_PATTERN.test(message_part_id) || !UUID_PATTERN.test(causative_tool_call_id)) {
        throw new ArtifactError(
          'SOURCE_INVALID',
          'delivery_binding ids must be uuids (message part and causative tool call).'
        )
      }
    }
    const fingerprint = input.request_fingerprint ?? null
    if (fingerprint !== null && !SHA256_HEX_PATTERN.test(fingerprint)) {
      throw new ArtifactError('SOURCE_INVALID', 'request_fingerprint must be 64 lowercase hex.')
    }
    const { causative, warnings } = normalizeCausative(ctx)
    return {
      digest,
      manifest,
      sourceKind: input.source_kind,
      sourceSchemaVersion: input.source_schema_version,
      profilePin: input.profile_pin ?? null,
      templatePin: input.template_pin ?? null,
      locale: input.locale ?? null,
      causative,
      warnings,
      requestedOutputs,
      idempotencyKey: idempotencyKey.length > 0 ? idempotencyKey : null,
      requestFingerprint: fingerprint,
      deliveryBinding: input.delivery_binding ?? null,
    }
  }

  /** ppw-103 §2: an unsupported requested format is a hard OUTPUT_UNSUPPORTED, never silent. */
  private validateOutputs(type: ArtifactType, requested: readonly OutputFormat[]): OutputFormat[] {
    const supported = SUPPORTED_OUTPUT_FORMATS[type]
    const deduped: OutputFormat[] = []
    for (const format of requested) {
      if (OUTPUT_FORMAT_VOCABULARY[format] !== true) {
        throw new ArtifactError(
          'OUTPUT_UNSUPPORTED',
          `${format} is not an artifact output format.`,
          {
            format,
          }
        )
      }
      if (!supported.includes(format)) {
        throw new ArtifactError(
          'OUTPUT_UNSUPPORTED',
          `A ${type} renders to ${supported.join(', ') || 'nothing'}; ${format} was requested.`,
          { type, format, supported }
        )
      }
      if (!deduped.includes(format)) deduped.push(format)
    }
    return deduped
  }

  /**
   * identity §6: same key + same persisted request replays the existing operation's receipt
   * (the operation table lives with S4's render queue; a replayed tool call must never insert a
   * second artifact). The decision runs on the stored facts — type, title, source digest,
   * formats — and, when the caller names one, against the fingerprint re-derived from exactly
   * those stored facts; a caller-supplied hash alone is never trusted.
   */
  private async probeIdempotency(
    executor: ArtifactExecutor,
    ctx: ArtifactCtx,
    request: NormalizedArtifactRequest,
    facts: RequestFacts
  ): Promise<ArtifactReceipt | null> {
    if (request.idempotencyKey === null) return null
    if (facts.outputs.length === 0) {
      return this.probeOutputlessIdempotency(executor, ctx, request, facts)
    }
    const existing = await executor
      .selectFrom('artifact_render_operation')
      .selectAll()
      .where('tenant_id', '=', ctx.tenant_id)
      .where('idempotency_key', '=', request.idempotencyKey)
      .executeTakeFirst()
    if (!existing) return null
    const instance = await executor
      .selectFrom('artifact_instance')
      .selectAll()
      .where('tenant_id', '=', existing.tenant_id)
      .where('id', '=', existing.artifact_id)
      .executeTakeFirst()
    const revision = await executor
      .selectFrom('artifact_revision')
      .selectAll()
      .where('tenant_id', '=', existing.tenant_id)
      .where('id', '=', existing.revision_id)
      .executeTakeFirst()
    const matched =
      instance !== undefined &&
      revision !== undefined &&
      instance.owner_user_id === ctx.owner_user_id &&
      instance.artifact_type === facts.type &&
      instance.title === facts.title &&
      revision.source_sha256 === facts.digest &&
      formatsEqual(existing.requested_formats_json, facts.outputs) &&
      (request.requestFingerprint === null ||
        sha256Digest({
          type: instance.artifact_type,
          title: instance.title,
          source: projectArtifactSourceJson(revision.source_manifest),
          outputs: existing.requested_formats_json,
        }) === request.requestFingerprint)
    if (!matched) {
      throw new ArtifactError(
        'IDEMPOTENCY_CONFLICT',
        'An operation with this idempotency key already exists and the current request does not match its persisted type, title, source, formats or fingerprint.',
        { idempotency_key: existing.idempotency_key, operation_ref: existing.id }
      )
    }
    const slots = await this.selectRevisionSlots(executor, ctx.tenant_id, existing.revision_id)
    // The creation receipt reports the REQUESTED outputs (role 'primary'), as it always has;
    // derived slide-page previews (G1) are exposed through the read path (`resolve`), not here.
    return this.projectReceipt(
      instance.public_id,
      existing.revision_id,
      existing,
      slots.filter((slot) => slot.role === OUTPUT_ROLE_PRIMARY),
      [],
      projectArtifactReadCoverage(revision.source_manifest)
    )
  }

  /**
   * A keyed create with no render operation replays through its durable tool-call identity:
   * the attached message-part/tool-call edge, or the causal session/run/step on revision 1.
   * Without either persisted key, accepting a new outputless create would make later retries
   * indistinguishable from a second artifact request.
   */
  private async probeOutputlessIdempotency(
    executor: ArtifactExecutor,
    ctx: ArtifactCtx,
    request: NormalizedArtifactRequest,
    facts: RequestFacts
  ): Promise<ArtifactReceipt | null> {
    const revisions = new Map<string, ArtifactRevisionRow>()
    const binding = request.deliveryBinding
    if (binding !== null) {
      const edges = await executor
        .selectFrom('artifact_relation')
        .selectAll()
        .where('tenant_id', '=', ctx.tenant_id)
        .where('from_kind', '=', 'message_part')
        .where('from_id', '=', binding.message_part_id)
        .where('to_kind', '=', 'artifact_revision')
        .where('causative_tool_call_id', '=', binding.causative_tool_call_id)
        .where('relation_type', '=', RELATION_TYPE_ATTACHED_TO)
        .execute()
      for (const edge of edges) {
        const revision = await executor
          .selectFrom('artifact_revision')
          .selectAll()
          .where('tenant_id', '=', ctx.tenant_id)
          .where('id', '=', edge.to_id)
          .executeTakeFirst()
        if (revision) revisions.set(revision.id, revision)
      }
    }

    const causal = request.causative
    const hasCausalStep =
      causal.causative_session_id !== null &&
      causal.causative_run_id !== null &&
      causal.causative_step_id !== null
    if (hasCausalStep) {
      const caused = await executor
        .selectFrom('artifact_revision')
        .selectAll()
        .where('causative_session_id', '=', causal.causative_session_id)
        .where('causative_run_id', '=', causal.causative_run_id)
        .where('causative_step_id', '=', causal.causative_step_id)
        .execute()
      for (const revision of caused) revisions.set(revision.id, revision)
    }

    if (binding === null && !hasCausalStep) {
      throw new ArtifactError(
        'IDEMPOTENCY_CONFLICT',
        'An outputless create requires a durable message/tool-call binding or causal step so retries cannot create duplicate artifacts.',
        { idempotency_key: request.idempotencyKey }
      )
    }
    if (revisions.size > 1) {
      throw new ArtifactError(
        'IDEMPOTENCY_CONFLICT',
        'The durable tool-call identity is already linked to multiple artifact revisions.',
        { idempotency_key: request.idempotencyKey, revision_refs: [...revisions.keys()] }
      )
    }

    const revision = revisions.values().next().value
    if (!revision) return null
    const instance = await executor
      .selectFrom('artifact_instance')
      .selectAll()
      .where('tenant_id', '=', ctx.tenant_id)
      .where('id', '=', revision.artifact_id)
      .executeTakeFirst()
    const slots = await this.selectRevisionSlots(executor, ctx.tenant_id, revision.id)
    // Only the slots the creation path persisted (one per REQUESTED format, role 'primary') take
    // part in the identity match. Derived slide-page previews (G1, role `slide-page-<NNN>`) are
    // registered by the render worker afterwards and are not part of the requested output set, so
    // counting them here would turn a legitimate replay into a false IDEMPOTENCY_CONFLICT.
    const persistedFormats = slots
      .filter((slot) => slot.role === OUTPUT_ROLE_PRIMARY)
      .map((slot) => slot.format)
    const matched =
      instance !== undefined &&
      instance.owner_user_id === ctx.owner_user_id &&
      instance.artifact_type === facts.type &&
      instance.title === facts.title &&
      revision.source_sha256 === facts.digest &&
      formatsEqual(persistedFormats, facts.outputs) &&
      (request.requestFingerprint === null ||
        sha256Digest({
          type: instance.artifact_type,
          title: instance.title,
          source: projectArtifactSourceJson(revision.source_manifest),
          outputs: persistedFormats,
        }) === request.requestFingerprint)
    if (!matched) {
      throw new ArtifactError(
        'IDEMPOTENCY_CONFLICT',
        'The durable tool-call identity already names an artifact created from a different type, title, source, formats or fingerprint.',
        {
          idempotency_key: request.idempotencyKey,
          artifact_ref: instance?.public_id ?? null,
          revision_ref: revision.id,
        }
      )
    }
    if (request.causative.causative_step_id !== null && revision.causative_step_id === null) {
      request.warnings.push({ ...CAUSAL_STEP_DEFERRED_WARNING })
    }
    return creationReceipt(
      instance.public_id, revision.id, facts.outputs, request.warnings, null,
      projectArtifactReadCoverage(revision.source_manifest)
    )
  }

  /** One pending slot per requested format, role 'primary'. Operation rows are S4's job. */
  private async persistPendingSlots(
    trx: ArtifactExecutor,
    ctx: ArtifactCtx,
    outputs: readonly OutputFormat[],
    revisionId: string,
    now: Date
  ): Promise<void> {
    if (outputs.length === 0) return
    const slots: ArtifactOutputRow[] = outputs.map((format) => ({
      id: randomUUID(),
      tenant_id: ctx.tenant_id,
      revision_id: revisionId,
      format,
      role: OUTPUT_ROLE_PRIMARY,
      state: 'pending',
      asset_version_id: null,
      byte_sha256: null,
      mime: null,
      size_bytes: null,
      evidence_json: {},
      created_at: now,
      updated_at: now,
    }))
    await trx.insertInto('artifact_output').values(slots).execute()
  }

  /** identity §3/§4 dedupe edge (message part, tool call, revision), persisted before delivery. */
  private async persistDeliveryBinding(
    trx: ArtifactExecutor,
    ctx: ArtifactCtx,
    request: NormalizedArtifactRequest,
    revisionId: string,
    now: Date
  ): Promise<void> {
    const binding = request.deliveryBinding
    if (binding === null) return
    const row: ArtifactRelationRow = {
      id: randomUUID(),
      tenant_id: ctx.tenant_id,
      from_kind: 'message_part',
      from_id: binding.message_part_id,
      to_kind: 'artifact_revision',
      to_id: revisionId,
      causative_tool_call_id: binding.causative_tool_call_id,
      relation_type: RELATION_TYPE_ATTACHED_TO,
      created_at: now,
    }
    await trx
      .insertInto('artifact_relation')
      .values(row)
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
  }

  /** The one slot UPDATE through granted columns only (K3), shared by sealOutput and failOutput. */
  private async settleSlot(
    input: {
      revision_ref: string
      format: OutputFormat
      role: string
      asset_version_id: string | null
      byte_sha256: string | null
      mime: string | null
      size_bytes: number | null
    },
    ctx: ArtifactCtx,
    owner: string,
    state: Extract<ArtifactOutputDbState, 'ready' | 'failed'>,
    evidence: Record<string, unknown>,
    authority: ArtifactRenderSettlementAuthority
  ): Promise<ArtifactOutputSlot> {
    const role = input.role.trim()
    if (role.length === 0 || role.length > ROLE_MAX_LENGTH) {
      throw new ArtifactError('SOURCE_INVALID', 'The output slot role must be 1-80 characters.')
    }
    const revisionRef = input.revision_ref.trim()
    if (!UUID_PATTERN.test(revisionRef)) throw this.notAccessible(input.revision_ref)
    if (
      !authority ||
      !UUID_PATTERN.test(authority.operation_id) ||
      !Number.isSafeInteger(authority.expected_fence) ||
      authority.expected_fence < 1
    ) {
      throw new ArtifactRenderFenceError(
        'output settlement requires the exact operation id and claim fence'
      )
    }
    const settled = await this.db.transaction().execute(async (trx) => {
      const revision = await trx
        .selectFrom('artifact_revision')
        .selectAll()
        .where('tenant_id', '=', ctx.tenant_id)
        .where('id', '=', revisionRef)
        .executeTakeFirst()
      if (!revision) throw this.notAccessible(revisionRef)
      const instance = await trx
        .selectFrom('artifact_instance')
        .selectAll()
        .where('tenant_id', '=', ctx.tenant_id)
        .where('id', '=', revision.artifact_id)
        .where('owner_user_id', '=', owner)
        .where('deleted_at', 'is', null)
        .forUpdate()
        .executeTakeFirst()
      if (!instance) throw this.notAccessible(revisionRef)
      if (!SUPPORTED_OUTPUT_FORMATS[instance.artifact_type].includes(input.format)) {
        throw new ArtifactError(
          'OUTPUT_UNSUPPORTED',
          `A ${instance.artifact_type} cannot export ${input.format}; supported: ${
            SUPPORTED_OUTPUT_FORMATS[instance.artifact_type].join(', ') || 'none'
          }.`,
          { type: instance.artifact_type, format: input.format }
        )
      }
      const operation = await trx
        .selectFrom('artifact_render_operation')
        .selectAll()
        .where('tenant_id', '=', ctx.tenant_id)
        .where('id', '=', authority.operation_id)
        .where('artifact_id', '=', instance.id)
        .where('revision_id', '=', revision.id)
        .where('state', '=', 'running')
        .where('fence', '=', String(authority.expected_fence))
        .forUpdate()
        .executeTakeFirst()
      if (!operation || !operation.requested_formats_json.includes(input.format)) {
        throw new ArtifactRenderFenceError(
          'output settlement lost the render claim or exact revision binding'
        )
      }
      const updated = await trx
        .updateTable('artifact_output')
        .set({
          state,
          asset_version_id: input.asset_version_id,
          byte_sha256: input.byte_sha256,
          mime: input.mime,
          size_bytes: input.size_bytes,
          evidence_json: evidence,
          updated_at: new Date(),
        })
        .where('tenant_id', '=', ctx.tenant_id)
        .where('revision_id', '=', revision.id)
        .where('format', '=', input.format)
        .where('role', '=', role)
        .executeTakeFirst()
      if (Number(updated?.numUpdatedRows ?? 0) !== 1) {
        // Slots exist only for requested outputs (create/append persisted them); sealing a slot that
        // was never requested must not fabricate one — identity §3: update of the same row, never a
        // new line.
        throw this.notAccessible(`${input.revision_ref}/${input.format}/${role}`)
      }
      const row = await trx
        .selectFrom('artifact_output')
        .selectAll()
        .where('tenant_id', '=', ctx.tenant_id)
        .where('revision_id', '=', revision.id)
        .where('format', '=', input.format)
        .where('role', '=', role)
        .executeTakeFirstOrThrow()
      const bResultReceipt = await this.storeSettledArtifactLedgerResult(
        trx, ctx, owner, instance, revision, operation.requested_formats_json
      )
      return { slot: projectSlot(row), instance, revision, requestedFormats: operation.requested_formats_json, bResultReceipt }
    })
    await this.notifySettledResult(ctx, owner, settled.instance, settled.revision,
      settled.requestedFormats, settled.bResultReceipt?.id ?? null)
      .finally(() => this.checkCreatedArtifactResult(ctx, owner, settled.bResultReceipt))
    return settled.slot
  }

  /** The shared notification writer runs only after the output transaction committed. */
  private async notifySettledResult(
    ctx: ArtifactCtx,
    owner: string,
    instance: ArtifactInstanceRow,
    revision: ArtifactRevisionRow,
    requestedFormats: readonly OutputFormat[],
    bResultId: string | null
  ): Promise<void> {
    const outputs = (await this.selectRevisionSlots(this.db, ctx.tenant_id, revision.id))
      .filter((slot) => slot.role === OUTPUT_ROLE_PRIMARY)
    if (!outputs.some((slot) => slot.state === 'ready') ||
      !requestedFormats.every((format) => outputs.some((slot) => slot.format === format)) ||
      !outputs.every((slot) => slot.state === 'ready' || slot.state === 'failed')) return
    // The presentation job owns its terminal result, including partial outputs and explicit
    // producing-run provenance. Settling its files must not publish a second generic result.
    // The creation operation is durable before rendering is dispatched; the job's artifact
    // manifest is filled afterwards. Match the exact canonical idempotency identities, including
    // the existing automatic retry generation, rather than racing that later manifest update.
    const presentation = await sql<{ id: string }>`
      SELECT job.id FROM ai_knowledge_job job
      JOIN artifact_render_operation operation ON operation.tenant_id=job.tenant_id
        AND operation.idempotency_key IN('audio_presentation:' || job.id::text,
          'audio_presentation:' || job.id::text || ':rerun:1')
      WHERE job.tenant_id=${ctx.tenant_id}::uuid AND job.user_id=${owner}::uuid
        AND job.job_type='audio_presentation' AND operation.revision_id=${revision.id}::uuid
    `.execute(this.db)
    if (presentation.rows.length > 0) return
    const outcome = outputs.every((slot) => slot.state === 'ready') ? 'ready' : 'partial'
    const resultText = instance.summary ?? instance.title
    // The persisted creator run remains authoritative during later asynchronous settlements.
    let sourceOrigin: unknown
    if (revision.causative_run_id) {
      try {
        const creator = await getArtifactCausativeRunSnapshot(agentSessionScope(ctx.tenant_id, this.db), { runId: revision.causative_run_id })
        sourceOrigin = creator?.tool_scope_snapshot_json?.origin
      } catch {
        // Never misclassify a failed lookup as an Owner run or fail an already committed output.
        console.warn('[artifact.notification] Creator origin could not be read; output remains available')
        return
      }
    }
    const origin = sourceOrigin === 'acceptance' || sourceOrigin === 'lane_test' ? sourceOrigin : undefined
    await notificationService.notifyResultReady({
      tenantId: ctx.tenant_id, userId: owner, origin,
      entityType: 'artifact_revision', entityId: revision.id,
      title: instance.title,
      body: outcome === 'partial' ? `Teilweise bereit: ${resultText}` : resultText,
      href: '/work',
      metadata: { source: 'artifact', artifact_ref: instance.public_id,
        revision_ref: revision.id, artifact_type: instance.artifact_type,
        title: instance.title, outcome },
      ...(bResultId ? { bResultId } : {}),
    })
  }

  private async checkCreatedArtifactResult(
    ctx: ArtifactCtx, owner: string, receipt: BResultReceipt | null
  ): Promise<void> {
    if (!receipt) return
    const { BResultService } = await import('../services/BResultService')
    await new BResultService(this.db as unknown as Kysely<Database>)
      .checkCreatedResultStatements({ tenantId: ctx.tenant_id, userId: owner }, receipt)
  }

  private async storeArtifactLedgerResult(
    trx: ArtifactExecutor,
    ctx: ArtifactCtx,
    owner: string,
    instance: ArtifactInstanceRow,
    revision: ArtifactRevisionRow
  ): Promise<BResultReceipt | null> {
    const { BResultService } = await import('../services/BResultService')
    return new BResultService(trx as unknown as Kysely<Database>).storeArtifactResult({
      tenantId: ctx.tenant_id, userId: owner, artifactRef: instance.public_id,
      revisionId: revision.id, title: instance.title, originalSentence: instance.summary ?? instance.title,
      manifest: revision.source_manifest, sessionId: revision.causative_session_id,
      runId: revision.causative_run_id, stepId: revision.causative_step_id,
    })
  }

  private async storeSettledArtifactLedgerResult(
    trx: ArtifactExecutor,
    ctx: ArtifactCtx,
    owner: string,
    instance: ArtifactInstanceRow,
    revision: ArtifactRevisionRow,
    requestedFormats: readonly OutputFormat[]
  ): Promise<BResultReceipt | null> {
    const outputs = await trx.selectFrom('artifact_output').select(['format', 'state'])
      .where('tenant_id', '=', ctx.tenant_id).where('revision_id', '=', revision.id)
      .where('role', '=', OUTPUT_ROLE_PRIMARY).execute()
    if (!outputs.some((output) => output.state === 'ready') ||
        !requestedFormats.every((format) => outputs.some((output) => output.format === format)) ||
        !outputs.every((output) => output.state === 'ready' || output.state === 'failed')) return null

    // Presentation jobs publish their own result; preserve the existing notification exclusion.
    const presentation = await sql<{ id: string }>`
      SELECT job.id FROM ai_knowledge_job job
      JOIN artifact_render_operation operation ON operation.tenant_id=job.tenant_id
        AND operation.idempotency_key IN('audio_presentation:' || job.id::text,
          'audio_presentation:' || job.id::text || ':rerun:1')
      WHERE job.tenant_id=${ctx.tenant_id}::uuid AND job.user_id=${owner}::uuid
        AND job.job_type='audio_presentation' AND operation.revision_id=${revision.id}::uuid
    `.execute(trx)
    if (presentation.rows.length > 0) return null
    return this.storeArtifactLedgerResult(trx, ctx, owner, instance, revision)
  }

  private projectInstanceView(
    instance: ArtifactInstanceRow,
    revision: ArtifactRevisionRow,
    slots: readonly ArtifactOutputRow[]
  ): ArtifactInstanceView {
    return {
      id: instance.id,
      public_id: instance.public_id,
      artifact_type: instance.artifact_type,
      title: instance.title,
      summary: instance.summary,
      current_revision: {
        id: revision.id,
        // No public_id column exists on artifact_revision (DDL authority; Main's 2026-09-28
        // clarification): the persistent, uncountable uuid IS the revision's public reference.
        public_id: revision.id,
        revision_number: String(revision.revision_number),
        source_kind: revision.source_kind,
        source_schema_version: revision.source_schema_version,
        source_json: projectArtifactSourceJson(revision.source_manifest),
        read_coverage: projectArtifactReadCoverage(revision.source_manifest),
        outputs: slots.map(projectSlot),
      },
    }
  }

  // --- projection (KORRIGTUR K1/K5: receipt states live ONLY here) -----------------------------

  private projectOutputState(
    slotState: ArtifactOutputDbState,
    operationState: ArtifactOperationDbState | null
  ): ArtifactOutputReceiptState {
    switch (slotState) {
      case 'pending':
        return operationState === 'running' ? 'rendering' : 'queued'
      case 'ready':
        return 'ready'
      case 'failed':
        return 'failed'
      case 'retired':
        return 'cancelled'
    }
  }

  /** Replay projection: a stored operation's live state drives the receipt (K5 derivation map). */
  private projectReceipt(
    artifactRef: string,
    revisionRef: string,
    operation: ArtifactRenderOperationRow | null,
    slots: readonly ArtifactOutputRow[],
    warnings: ArtifactReceipt['warnings'],
    coverage: ArtifactReadCoverage
  ): ArtifactReceipt {
    const outputs: ArtifactReceiptOutput[] = slots.map((slot) => ({
      format: slot.format,
      state: this.projectOutputState(slot.state, operation?.state ?? null),
      output_ref: slot.id,
    }))
    let state: ArtifactReceipt['state']
    if (operation === null) {
      state = outputs.length > 0 ? 'queued' : 'ready'
    } else {
      switch (operation.state) {
        case 'queued':
          state = 'queued'
          break
        case 'running':
          state = 'rendering'
          break
        case 'succeeded':
          state =
            outputs.length > 0 && outputs.every((o) => o.state === 'ready') ? 'ready' : 'partial'
          break
        case 'failed':
          state = 'failed'
          break
        case 'cancelled':
          state = 'cancelled'
          break
      }
    }
    return {
      artifact_ref: artifactRef,
      revision_ref: revisionRef,
      operation_ref: operation?.id ?? null,
      state,
      outputs,
      warnings,
      coverage,
    }
  }

  /** Postgres constraint failures become spec codes; anything else propagates untouched. */
  private mapDriverError(error: unknown): unknown {
    if (error instanceof ArtifactError) return error
    const violation = constraintViolation(error)
    if (
      violation === null ||
      (violation.code !== '23505' && violation.code !== '23503' && violation.code !== '23514')
    ) {
      return error
    }
    const constraint = violation.constraint ?? ''
    if (violation.code === '23505') {
      if (constraint === 'artifact_instance_tenant_public_id_unique') {
        return new ArtifactError(
          'SOURCE_INVALID',
          'Could not allocate a unique artifact reference after the retry bound.',
          { retries: PUBLIC_ID_COLLISION_RETRIES }
        )
      }
      if (
        constraint === 'artifact_render_operation_tenant_idempotency_unique' ||
        constraint === 'artifact_output_revision_slot_unique'
      ) {
        return new ArtifactError(
          'IDEMPOTENCY_CONFLICT',
          'The requested operation or output slot already exists for this scope.',
          { constraint }
        )
      }
      if (constraint === 'artifact_revision_number_unique') {
        return new ArtifactError(
          'SOURCE_VERSION_CONFLICT',
          'Another revision claimed this number concurrently.',
          { constraint }
        )
      }
    }
    if (violation.code === '23503') {
      return this.notAccessible(`constraint ${constraint}`)
    }
    return new ArtifactError('SOURCE_INVALID', 'The request violates the stored artifact shape.', {
      constraint,
    })
  }
}

// --- module helpers (file-private) -----------------------------------------------------------

/**
 * Output-bearing first-revision creates include their durable operation reference. Outputless
 * creates and append receipts use null; requested output slots remain queued until worker completion.
 */
function creationReceipt(
  artifactRef: string,
  revisionRef: string,
  outputs: readonly OutputFormat[],
  warnings: ArtifactReceipt['warnings'],
  operationRef: string | null = null,
  coverage: ArtifactReadCoverage = unknownReadCoverage('ARTIFACT_READ_COVERAGE_UNAVAILABLE')
): ArtifactReceipt {
  return {
    artifact_ref: artifactRef,
    revision_ref: revisionRef,
    operation_ref: operationRef,
    state: outputs.length > 0 ? 'queued' : 'ready',
    outputs: outputs.map((format) => ({ format, state: 'queued', output_ref: null })),
    warnings,
    coverage,
  }
}

function stripDigest(manifest: Record<string, unknown>): Record<string, unknown> {
  const source = { ...manifest }
  delete source[DIGEST_MEMBER]
  return source
}

/**
 * Fingerprints, source reads and renderers share the authored-content projection. A legacy
 * source may already contain a field named coverage: only its original content digest can
 * distinguish that authored field from metadata added after canonicalization.
 */
export function projectArtifactSourceJson(manifest: Record<string, unknown>): Record<string, unknown> {
  const source = stripDigest(manifest)
  if (hasOperationalCoverage(manifest)) delete source.coverage
  return source
}

function hasOperationalCoverage(manifest: Record<string, unknown>): boolean {
  if (!Object.hasOwn(manifest, 'coverage') || typeof manifest[DIGEST_MEMBER] !== 'string') return false
  const authored = stripDigest(manifest)
  delete authored.coverage
  try {
    if (sha256Digest(authored) === manifest[DIGEST_MEMBER]) return true
    // normalizeArtifactRequest wraps non-object sources; retain that existing read shape.
    return Object.keys(authored).length === 1 && Object.hasOwn(authored, 'source') &&
      sha256Digest(authored.source) === manifest[DIGEST_MEMBER]
  } catch {
    return false
  }
}

function unknownReadCoverage(reason: string): ArtifactReadCoverage {
  return {
    schema: 'sara.artifact-read-coverage.v1',
    status: 'unknown',
    boundary: null,
    gaps: [],
    unknown_reason: reason,
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isReadCoverage(value: unknown): value is ArtifactReadCoverage {
  if (
    !isRecord(value) || value.schema !== 'sara.artifact-read-coverage.v1' ||
    !Array.isArray(value.gaps)
  ) return false
  if (value.status !== 'known' && value.status !== 'unknown') return false
  if (
    value.status === 'unknown' &&
    (typeof value.unknown_reason !== 'string' || !value.unknown_reason.trim())
  ) return false
  if (value.boundary === null) return value.status === 'unknown' && value.gaps.length === 0
  const boundary = value.boundary
  if (
    !isRecord(boundary) ||
    !['tenant_id', 'actor_user_id', 'session_id', 'turn_id', 'run_id'].every(
      (key) => typeof boundary[key] === 'string' && (boundary[key] as string).trim().length > 0
    )
  ) return false
  if (
    !Array.isArray(boundary.read_step_ids) ||
    !boundary.read_step_ids.every((id) => typeof id === 'string' && id.trim().length > 0)
  ) return false
  const readStepIds = boundary.read_step_ids as string[]
  return value.gaps.every((gap) =>
    isRecord(gap) &&
    ['step_id', 'tool', 'reason_code', 'reason'].every(
      (key) => typeof gap[key] === 'string' && (gap[key] as string).trim().length > 0
    ) && isRecord(gap.source_scope) && readStepIds.includes(gap.step_id as string)
  )
}

function normalizeReadCoverage(
  value: ArtifactReadCoverage | undefined,
  ctx: ArtifactCtx
): ArtifactReadCoverage {
  if (value === undefined) return unknownReadCoverage('ARTIFACT_READ_COVERAGE_UNAVAILABLE')
  let snapshot: unknown
  try {
    snapshot = JSON.parse(canonicalJcs(value)) as unknown
  } catch {
    throw new ArtifactError('SOURCE_INVALID', 'Internal read coverage must be JSON.')
  }
  if (!isReadCoverage(snapshot)) {
    throw new ArtifactError('SOURCE_INVALID', 'Internal read coverage has an invalid shape.')
  }
  const boundary = snapshot.boundary
  if (
    boundary && (
      boundary.tenant_id !== ctx.tenant_id || boundary.actor_user_id !== ctx.owner_user_id ||
      boundary.session_id !== ctx.causative?.session_id || boundary.run_id !== ctx.causative?.run_id
    )
  ) {
    throw new ArtifactError(
      'SOURCE_INVALID',
      'Internal read coverage does not match the trusted artifact execution scope.'
    )
  }
  return snapshot
}

export function projectArtifactReadCoverage(manifest: Record<string, unknown>): ArtifactReadCoverage {
  if (!Object.hasOwn(manifest, 'coverage')) return unknownReadCoverage('LEGACY_ARTIFACT_READ_COVERAGE_UNAVAILABLE')
  if (!hasOperationalCoverage(manifest)) return unknownReadCoverage('UNVERIFIED_ARTIFACT_READ_COVERAGE')
  if (!isReadCoverage(manifest.coverage)) return unknownReadCoverage('STORED_ARTIFACT_READ_COVERAGE_INVALID')
  // Reader identities are server lineage, never part of the model's existing coverage receipt.
  const { session_reader_sources: _readers, ...coverage } = manifest.coverage as ArtifactReadCoverage & {
    session_reader_sources?: unknown
  }
  return coverage
}

function formatsEqual(
  stored: readonly OutputFormat[],
  requested: readonly OutputFormat[]
): boolean {
  return stored.length === requested.length && stored.every((format, i) => format === requested[i])
}

function canonicalObjectOrNull(value: unknown): Record<string, unknown> | null {
  try {
    canonicalJcs(value)
  } catch {
    return null
  }
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function projectSlot(row: ArtifactOutputRow): ArtifactOutputSlot {
  return {
    id: row.id,
    format: row.format,
    role: row.role,
    state: row.state,
    asset_version_id: row.asset_version_id,
    byte_sha256: row.byte_sha256,
    mime: row.mime,
    size_bytes: row.size_bytes === null ? null : Number(row.size_bytes),
    ...((row.evidence_json as Record<string, unknown>)?.native_preview_failure ? { native_preview_failure: true } : {}),
  }
}

/** The DDL causal_shape_check admits exactly these joint shapes; partial triples drop WITH a warning. */
function normalizeCausative(ctx: ArtifactCtx): {
  causative: NormalizedCausative
  warnings: ArtifactReceipt['warnings']
} {
  const session = ctx.causative?.session_id ?? null
  const run = ctx.causative?.run_id ?? null
  const step = ctx.causative?.step_id ?? null
  if (session !== null && run !== null) {
    return {
      causative: { causative_session_id: session, causative_run_id: run, causative_step_id: step },
      warnings: [],
    }
  }
  return {
    causative: { causative_session_id: null, causative_run_id: null, causative_step_id: null },
    warnings:
      session === null && run === null && step === null
        ? []
        : [
            {
              code: 'CAUSAL_PROVENANCE_INCOMPLETE',
              message:
                'The runtime handed an incomplete causative triple; the revision persists without causal provenance (the DDL admits session+run(+step) only).',
            },
          ],
  }
}

/**
 * The seam is a compile-time fact: the exported singleton must satisfy both ports, so any drift
 * between this class and ./ports fails the build instead of surprising S4-S9 at their seams.
 */
export const canonicalArtifactService: CanonicalArtifactService &
  ArtifactReadPort &
  ArtifactSealPort = new CanonicalArtifactService()
