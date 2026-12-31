import { createHash } from 'node:crypto'
import {
  lockAtomicRepresentationOwner,
  readAtomicCorrectionActor,
  readAtomicRepresentationBindingCas,
  readAtomicRepresentationGeneration,
  readAtomicRepresentationOwnersPage,
  readDevelopmentRepresentationGeneration,
  readDevelopmentRepresentationOwner,
  readDevelopmentRepresentationOwnersPage,
  requireKnowledgeDoorMembership,
  type DevelopmentRepresentationOwnerRow,
  type OwnerRow,
} from '../../db/repositories/atomicUnitPrepared'
import { sql, type Kysely } from 'kysely'
import type { Database } from '../../config/database'
import type { KeysetPage } from '../../db/paging'
import { getDatabaseTenantContext, runWithDatabaseTenantContext } from '../DatabaseTenantContext'
import {
  createAtomicContextService,
  type AtomicContextResponseV2,
} from '../atomic-units/AtomicContextService'

import {
  AtomicUnitRepresentationStore,
  KyselyAtomicUnitRepresentationPersistence,
  createPreparedEmbeddingRepresentationEmbedder,
  type AtomicUnitRepresentationBindingLookup,
  type AtomicUnitRepresentationBindingPatch,
  type AtomicUnitRepresentationBindingRow,
} from '../atomic-units/AtomicUnitRepresentationStore'
import { atomicUnitRepresentationUnitContentSchema } from '../atomic-units/AtomicUnitRepresentationRenderer'
import { assertPreparedSourceCurrent } from './PreparedChunkService'
import { isWorkerDrainRequested } from '../../workers/workerDrainControl'
import { PreparedEmbeddingService, type PreparedEmbeddingRuntime } from './PreparedEmbeddingService'
import { currentExplicitCorrection, currentCorrectionSource } from './PreparedAtomicUnitCorrectionRepresentation'

export const ATOMIC_REPRESENTATION_JOB_VERSION = 'prepared.atomic-representation.v1'

export const PREPARED_WORKER_DRAIN_YIELD = 'PREPARED_WORKER_DRAIN_YIELD'

/**
 * Thrown at a check point while this worker generation is being drained. Finished Units are
 * already stored one by one, so the job goes back to the queue and resumes from them.
 */
export class PreparedWorkerDrainYield extends Error {
  constructor(readonly indexedCount: number) {
    super(PREPARED_WORKER_DRAIN_YIELD)
    this.name = 'PreparedWorkerDrainYield'
  }
}

export function isPreparedWorkerDrainYield(error: unknown): error is PreparedWorkerDrainYield {
  return error instanceof PreparedWorkerDrainYield ||
    (error instanceof Error && error.message === PREPARED_WORKER_DRAIN_YIELD)
}

type CurrentEntry = AtomicContextResponseV2['current']['units'][number]

interface RepresentationUnit {
  content: unknown
  semanticFingerprint: string
  canonicalMeaningHash: string
  sourceVersion: string | null
}

function developmentRepresentationUnit(owner: DevelopmentRepresentationOwnerRow): RepresentationUnit {
  return {
    content: {
      label_key: owner.label_key,
      unit_type: owner.unit_type,
      sensitivity: owner.sensitivity,
      value_json: owner.value_json,
    },
    semanticFingerprint: owner.semantic_fingerprint,
    canonicalMeaningHash: owner.canonical_meaning_hash,
    sourceVersion: owner.source_version,
  }
}

export interface PreparedAtomicRepresentationInput {
  tenantId: string
  objectRefId: string
  sourceHash?: string
  expectedGeneration?: string
  expectedSourceIdentity?: string | null
  /** Original server-verified actor retained by a durable representation delivery. */
  expectedActorUserId?: string
  expectedRuntime?: { provider: string; model: string; version: number }
  correctionUnitId?: string
  language?: string
  signal?: AbortSignal
  onProgress?: (db?: Kysely<Database>) => Promise<void>
}

/** Indexes existing admitted Units through their heads or Ledger lineage. */
export class PreparedAtomicUnitRepresentationService {
  constructor(private readonly db: Kysely<Database>) {}

  /** Metadata-only generation for an untracked prepared.embedding job. */
  async generation(
    input: Pick<
      PreparedAtomicRepresentationInput,
      'tenantId' | 'objectRefId' | 'sourceHash' | 'expectedSourceIdentity' | 'expectedActorUserId' | 'correctionUnitId'
    >,
    db: Kysely<Database> = this.db
  ) {
    const source = await assertPreparedSourceCurrent(db, { ...input, use: 'processing' })
    const context = getDatabaseTenantContext()
    const userId = await this.representationActor(input, source, db)
    const result = await runWithDatabaseTenantContext(
      { ...context, tenantId: input.tenantId, userId,
        ...(input.expectedActorUserId ? { accessFacts: null } : {}) },
      () => source.object_type === 'dev_ledger_event' && !input.correctionUnitId
        ? readDevelopmentRepresentationGeneration(db, input)
        : readAtomicRepresentationGeneration(db, input, source.source_hash)
    )
    return {
      source,
      generation: result.rows[0]?.generation ?? '',
      hasCurrentHeads: Boolean(result.rows[0] && result.rows[0].count !== '0'),
    }
  }

  async prepare(
    input: PreparedAtomicRepresentationInput
  ): Promise<{ indexedCount: number; unavailable: boolean }> {
    const context = getDatabaseTenantContext()
    const initial = await this.generation(input)
    if (input.expectedGeneration && initial.generation !== input.expectedGeneration)
      throw new Error('ATOMIC_REPRESENTATION_GENERATION_CHANGED')
    const source = await assertPreparedSourceCurrent(this.db, { ...input, use: 'processing' })
    if (!initial.hasCurrentHeads) return { indexedCount: 0, unavailable: false }
    const development = source.object_type === 'dev_ledger_event' && !input.correctionUnitId
    const userId = await this.representationActor(input, source)
    return runWithDatabaseTenantContext(
      { ...context, tenantId: input.tenantId, userId,
        ...(input.expectedActorUserId ? { accessFacts: null } : {}) },
      async () => {
        const profile = await this.db
          .selectFrom('user_profiles')
          .select('user_id')
          .where('tenant_id', '=', input.tenantId)
          .where('user_id', '=', userId)
          .executeTakeFirst()
        if (!profile) throw new Error('ATOMIC_REPRESENTATION_ACTOR_UNAVAILABLE')
        const embeddings = new PreparedEmbeddingService(this.db)
        const runtime = await embeddings.resolveRuntimeForObject({
          tenantId: input.tenantId,
          objectRefId: input.objectRefId,
        })
        if (input.expectedRuntime && (
          runtime.provider !== input.expectedRuntime.provider ||
          runtime.model !== input.expectedRuntime.model ||
          runtime.version !== input.expectedRuntime.version
        )) throw new Error('ATOMIC_REPRESENTATION_GENERATION_CHANGED')
        let after: string | null = null,
          indexedCount = 0,
          unavailable = false
        // The same switch as the mail import. A running provider call is never cut short;
        // the check comes after it.
        const yieldForDrain = () => {
          if (isWorkerDrainRequested()) throw new PreparedWorkerDrainYield(indexedCount)
        }
        for (;;) {
          input.signal?.throwIfAborted()
          yieldForDrain()
          await input.onProgress?.()
          await assertPreparedSourceCurrent(this.db, { use: 'processing',
            ...input,
            expectedSourceIdentity: source.source_identity,
          })
          const rows: KeysetPage<OwnerRow | DevelopmentRepresentationOwnerRow> = development
            ? await readDevelopmentRepresentationOwnersPage(this.db, input, source.source_hash, userId, after)
            : await readAtomicRepresentationOwnersPage(this.db, input, source.source_hash, after)
          if (!rows.rows.length) break
          for (const owner of rows.rows) {
            input.signal?.throwIfAborted()
            yieldForDrain()
            await input.onProgress?.()
            const unit = 'label_key' in owner
              ? developmentRepresentationUnit(owner)
              : await this.currentRepresentationUnit(input, source.source_hash, userId, owner)
            const version = Number(unit?.sourceVersion)
            const headVersion = owner.head_version === null ? null : Number(owner.head_version)
            const content = atomicUnitRepresentationUnitContentSchema.safeParse(unit?.content)
            if (
              !unit ||
              !Number.isSafeInteger(version) ||
              version < 1 ||
              (headVersion !== null && (!Number.isSafeInteger(headVersion) || headVersion < 1)) ||
              !content.success
            ) {
              unavailable = true
              continue
            }
            const assertCurrent = async (db: Kysely<Database> = this.db) => {
              input.signal?.throwIfAborted()
              yieldForDrain()
              if (db === this.db) await input.onProgress?.(db)
              if (input.expectedActorUserId) {
                // Door deliveries retain their author, never an old positive access decision.
                await requireKnowledgeDoorMembership(db, input.tenantId, userId)
                const profile = await db.selectFrom('user_profiles').select('user_id')
                  .where('tenant_id', '=', input.tenantId).where('user_id', '=', userId)
                  .executeTakeFirst()
                if (!profile)
                  throw new Error('ATOMIC_REPRESENTATION_ACTOR_UNAVAILABLE')
                if ((await this.generation(input, db)).generation !== initial.generation)
                  throw new Error('ATOMIC_REPRESENTATION_GENERATION_CHANGED')
              }
              await assertPreparedSourceCurrent(db, { use: 'processing',
                ...input,
                expectedSourceIdentity: source.source_identity,
              })
              if (input.correctionUnitId) {
                const proof = await sql<{ allowed: boolean }>`SELECT
                  (${currentExplicitCorrection(sql`${input.tenantId}::uuid`, sql`${input.correctionUnitId}`)}
                    AND ${currentCorrectionSource(sql`${input.tenantId}::uuid`, sql`${input.correctionUnitId}`,
                      sql`${input.objectRefId}::uuid`, sql`${source.source_hash}`)}) AS allowed
                `.execute(db)
                if (!proof.rows[0]?.allowed) throw new Error('ATOMIC_REPRESENTATION_OWNER_CHANGED')
              }
              const current = 'label_key' in owner
                ? await this.currentDevelopmentUnit(db, input, source.source_hash, userId, owner)
                : await this.currentRepresentationUnit(input, source.source_hash, userId, owner, db)
              if (
                !current ||
                current.semanticFingerprint !== unit.semanticFingerprint ||
                current.canonicalMeaningHash !== unit.canonicalMeaningHash ||
                current.sourceVersion !== unit.sourceVersion
              )
                throw new Error('ATOMIC_REPRESENTATION_OWNER_CHANGED')
              const currentRuntime = await new PreparedEmbeddingService(db).resolveRuntimeForObject(
                {
                  tenantId: input.tenantId,
                  objectRefId: input.objectRefId,
                }
              )
              if (!sameRuntime(runtime, currentRuntime))
                throw new Error('ATOMIC_REPRESENTATION_RUNTIME_CHANGED')
            }
            await assertCurrent()
            const persistence = new CurrentRepresentationPersistence(
              this.db,
              owner,
              runtime,
              assertCurrent,
              { objectRefId: source.id, sourceHash: source.source_hash },
              Boolean(input.expectedActorUserId)
            )
            const delegate = createPreparedEmbeddingRepresentationEmbedder(embeddings)
            let embeddingFailure: unknown
            const store = new AtomicUnitRepresentationStore({
              persistence,
              embedder: {
                embed: async (value) => {
                  try {
                    await assertCurrent()
                    const result = await delegate.embed(value)
                    await assertCurrent()
                    if (result.provider !== runtime.provider || result.model !== runtime.model)
                      throw new Error('ATOMIC_REPRESENTATION_RUNTIME_CHANGED')
                    return result
                  } catch (error) {
                    embeddingFailure = error
                    throw error
                  }
                },
              },
            })
            const result = await store.materialize({
              owner: {
                schema: 'sara.atomic-retrieval-representation-owner.v1',
                kind: 'stored_unit',
                tenant_id: input.tenantId,
                workspace_key: owner.workspace_key,
                atomic_unit_id: owner.unit_id,
                head_key: owner.head_key,
                head_version: headVersion,
                semantic_fingerprint: unit.semanticFingerprint,
                canonical_meaning_hash: unit.canonicalMeaningHash,
              },
              language: input.language ?? 'und',
              lineage: {
                object_ref_id: input.objectRefId,
                source_version: version,
                source_hash: source.source_hash,
              },
              unit: content.data,
              operation_id: createHash('sha256')
                .update(
                  JSON.stringify([
                    ATOMIC_REPRESENTATION_JOB_VERSION,
                    owner.unit_id,
                    owner.head_key,
                    owner.head_version,
                    runtime.provider,
                    runtime.model,
                    runtime.version,
                    input.language ?? 'und',
                  ])
                )
                .digest('hex'),
            })
            if (result.outcome === 'embedding_failed')
              throw embeddingFailure ?? new Error('ATOMIC_REPRESENTATION_EMBEDDING_FAILED')
            if (result.outcome === 'active' || result.outcome === 'unchanged') indexedCount++
            else unavailable = true
            await assertCurrent()
          }
          after = rows.next
          if (!after) break
        }
        if ((await this.generation(input)).generation !== initial.generation)
          throw new Error('ATOMIC_REPRESENTATION_GENERATION_CHANGED')
        return { indexedCount, unavailable }
      }
    )
  }

  private async representationActor(
    input: Pick<PreparedAtomicRepresentationInput, 'tenantId' | 'correctionUnitId' | 'expectedActorUserId'>,
    source: { owner_user_id: string | null; creator_user_id: string | null },
    db: Kysely<Database> = this.db
  ): Promise<string> {
    const context = getDatabaseTenantContext()
    const userId = input.correctionUnitId
      ? (await readAtomicCorrectionActor(db, input)).rows[0]?.user_id
      : context?.userId ?? source.owner_user_id ?? source.creator_user_id
    if (!userId) throw new Error('ATOMIC_REPRESENTATION_ACTOR_UNAVAILABLE')
    if (input.expectedActorUserId && userId !== input.expectedActorUserId)
      throw new Error('ATOMIC_REPRESENTATION_ACTOR_CHANGED')
    if (input.correctionUnitId && context?.userId && context.userId !== userId)
      throw new Error('POLICY_CORRECTION_ACTOR_MISMATCH')
    return userId
  }

  private async currentDevelopmentUnit(
    db: Kysely<Database>,
    input: PreparedAtomicRepresentationInput,
    sourceHash: string,
    userId: string,
    owner: DevelopmentRepresentationOwnerRow
  ): Promise<RepresentationUnit | null> {
    const current = await readDevelopmentRepresentationOwner(db, input, sourceHash, userId, owner.unit_id)
    if (!current || current.head_key !== owner.head_key || current.head_version !== owner.head_version) return null
    return developmentRepresentationUnit(current)
  }

  private async currentRepresentationUnit(
    input: PreparedAtomicRepresentationInput,
    sourceHash: string,
    userId: string,
    owner: OwnerRow,
    db: Kysely<Database> = this.db
  ): Promise<RepresentationUnit | null> {
    const entry = await this.currentEntry(input.tenantId, userId, owner, db)
    if (!entry) return null
    const lineage = entry.assertion.lineage
    const source = lineage.sources.find(ref => ref.object_ref_id === input.objectRefId && ref.source_hash === sourceHash)
    return {
      content: {
        label_key: entry.assertion.label_key,
        unit_type: entry.assertion.unit_type,
        sensitivity: owner.sensitivity,
        value_json: entry.assertion.value,
      },
      semanticFingerprint: lineage.semantic_fingerprint,
      canonicalMeaningHash: lineage.canonical_meaning_hash,
      sourceVersion: source?.source_version ?? null,
    }
  }

  private async currentEntry(
    tenantId: string,
    userId: string,
    owner: OwnerRow,
    db: Kysely<Database> = this.db
  ): Promise<CurrentEntry | null> {
    let after: string | undefined
    const seen = new Set<string>()
    for (;;) {
      const page = await createAtomicContextService(db).readV2({
        tenant_id: tenantId,
        user_id: userId,
        object_ref_id: owner.subject_ref,
        profile: 'current',
        limit: 100,
        ...(after ? { after } : {}),
      }, {
        // Reads only this Unit's head. Tenant, user, source policy and NoAI still apply; the
        // exact scope narrows the read and grants nothing.
        tenantId,
        userId,
        exactUnitIds: [owner.unit_id],
      })
      if (!page) return null
      const entry = page.current.units.find(
        (value) =>
          value.assertion.unit_id === owner.unit_id &&
          value.head.head_key_hash === owner.head_key &&
          String(value.head.head_version) === owner.head_version &&
          value.head.exposure_state === 'active'
          // An exact scope reads every source state; the representation takes active ones only.
          && (value.assertion.source_state ?? 'active') === 'active'
      )
      if (entry) return entry
      if (!page.continuation_ref) return null
      if (seen.has(page.continuation_ref)) throw new Error('ATOMIC_REPRESENTATION_CURSOR_STALLED')
      seen.add(page.continuation_ref)
      after = page.continuation_ref
    }
  }
}

function sameRuntime(a: PreparedEmbeddingRuntime, b: PreparedEmbeddingRuntime) {
  return (
    a.provider === b.provider &&
    a.model === b.model &&
    a.version === b.version &&
    a.baseUrl === b.baseUrl &&
    a.credentialId === b.credentialId &&
    a.actorUserId === b.actorUserId
  )
}

class CurrentRepresentationPersistence extends KyselyAtomicUnitRepresentationPersistence {
  constructor(
    private readonly database: Kysely<Database>,
    private readonly owner: OwnerRow,
    private readonly runtime: PreparedEmbeddingRuntime,
    private readonly assertCurrent: (db?: Kysely<Database>) => Promise<void>,
    private readonly source: { objectRefId: string; sourceHash: string },
    private readonly recheckPublication = false
  ) {
    super(database)
  }

  override async findBinding(lookup: AtomicUnitRepresentationBindingLookup) {
    const binding = await super.findBinding(lookup)
    if (
      !binding ||
      binding.embedding_provider !== this.runtime.provider ||
      binding.embedding_model !== this.runtime.model ||
      !binding.artifact_rag_chunk_id ||
      !binding.embedding_dimensions
    )
      return null
    const ready = await this.database
      .selectFrom('prepared_chunk_embedding')
      .select('rag_chunk_id')
      .where('tenant_id', '=', lookup.tenant_id)
      .where('rag_chunk_id', '=', binding.artifact_rag_chunk_id)
      .where('source_hash', '=', binding.owner_generation_hash)
      .where('embedding_provider', '=', this.runtime.provider)
      .where('embedding_model', '=', this.runtime.model)
      .where('embedding_version', '=', this.runtime.version)
      .where('embedding_dim', '=', binding.embedding_dimensions)
      .where('status', '=', 'ready')
      .where('is_current', '=', true)
      .where('invalidated_at', 'is', null)
      .executeTakeFirst()
    return ready ? binding : null
  }

  override async updateBinding(
    binding: Pick<AtomicUnitRepresentationBindingRow, 'id' | 'tenant_id'> &
      Partial<
        Pick<AtomicUnitRepresentationBindingRow, 'binding_version' | 'owner_generation_hash'>
      >,
    patch: AtomicUnitRepresentationBindingPatch
  ) {
    if (patch.exposure_state !== 'active') return super.updateBinding(binding, patch)
    // Activation touches the tenant revision row through knowledge_delivery_changed. A concurrent
    // source write invalidates a serializable snapshot even for another Unit. Keep the completed
    // provider result and retry only this rolled-back publication, as email materialization does.
    for (let attempt = 0; ; attempt += 1) {
      await this.assertCurrent()
      try {
        return await this.database
          .transaction()
          .setIsolationLevel('serializable')
          .execute(async (trx) => {
            if (this.owner.head_key !== null) {
              const head = await lockAtomicRepresentationOwner(trx, binding.tenant_id, this.owner)
              if (!head) throw new Error('ATOMIC_REPRESENTATION_OWNER_CHANGED')
            }
            // FOR SHARE makes a NoAI or delete change of this source wait for this commit.
            const source = await trx
              .selectFrom('object_ref')
              .select('source_hash')
              .where('tenant_id', '=', binding.tenant_id)
              .where('id', '=', this.source.objectRefId)
              .where('deleted_at', 'is', null)
              .where('no_ai_usage', '=', false)
              .forShare()
              .executeTakeFirst()
            if (!source) throw new Error('POLICY_SOURCE_UNAVAILABLE')
            if (source.source_hash !== this.source.sourceHash) throw new Error('STALE_SOURCE_HASH')
            if (
              !binding.owner_generation_hash ||
              binding.binding_version === undefined ||
              !patch.embedding_dimensions
            )
              throw new Error('ATOMIC_REPRESENTATION_ACTIVATION_IDENTITY_MISSING')
            const bound = await readAtomicRepresentationBindingCas(trx, binding)
            if (!bound?.artifact_rag_chunk_id) throw new Error('ATOMIC_REPRESENTATION_BINDING_CHANGED')
            const ready = await trx
              .selectFrom('prepared_chunk_embedding as embedding')
              .innerJoin('rag_chunk as chunk', (join) =>
                join
                  .onRef('chunk.tenant_id', '=', 'embedding.tenant_id')
                  .onRef('chunk.id', '=', 'embedding.rag_chunk_id')
                  .onRef('chunk.source_hash', '=', 'embedding.source_hash')
              )
              .select('embedding.rag_chunk_id')
              .where('embedding.tenant_id', '=', binding.tenant_id)
              .where('embedding.rag_chunk_id', '=', bound.artifact_rag_chunk_id)
              .where('embedding.source_hash', '=', binding.owner_generation_hash)
              .where('embedding.embedding_provider', '=', this.runtime.provider)
              .where('embedding.embedding_model', '=', this.runtime.model)
              .where('embedding.embedding_version', '=', this.runtime.version)
              .where('embedding.embedding_dim', '=', patch.embedding_dimensions)
              .where('embedding.status', '=', 'ready')
              .where('embedding.is_current', '=', true)
              .where('embedding.invalidated_at', 'is', null)
              .where('chunk.owner_kind', '=', 'stored_unit')
              .where('chunk.owner_atomic_unit_id', '=', this.owner.unit_id)
              .where('chunk.is_current', '=', true)
              .where('chunk.invalidated_at', 'is', null)
              .forShare()
              .executeTakeFirst()
            if (!ready) throw new Error('ATOMIC_REPRESENTATION_VECTOR_CHANGED')
            // Re-read permissions, all lineage, generation and runtime in the publication snapshot.
            // A revocation after the outer check must never activate an obsolete binding.
            if (this.recheckPublication) await this.assertCurrent(trx)
            // Retire only this representation artifact's old runtime generations, never source chunks.
            await trx
              .updateTable('prepared_chunk_embedding')
              .set({ is_current: false, invalidated_at: new Date() })
              .where('tenant_id', '=', binding.tenant_id)
              .where('rag_chunk_id', '=', bound.artifact_rag_chunk_id)
              .where(
                sql<boolean>`NOT (embedding_provider=${this.runtime.provider} AND embedding_model=${this.runtime.model} AND embedding_version=${this.runtime.version})`
              )
              .execute()
            return new KyselyAtomicUnitRepresentationPersistence(trx).updateBinding(binding, patch)
          })
      } catch (error) {
        if (!error || typeof error !== 'object' || !('code' in error) ||
            (error.code !== '40001' && error.code !== '40P01')) throw error
        // The connection is released after rollback. The next assertion renews the lease and
        // checks cancellation, drain, source, owner and runtime before a fresh snapshot is opened.
        await new Promise(resolve => setTimeout(resolve,
          Math.min(1000, 25 * (attempt + 1)) + Math.floor(Math.random() * 20)))
      }
    }
  }
}
