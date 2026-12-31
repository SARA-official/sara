import { getProviderBudgetSource } from '../../ai-runtime/usage/budget/ProviderBudgetSourceContext'
import { createHash } from 'crypto'
import { Kysely, sql } from 'kysely'
import type { Database } from '../../config/database'
import {
  AccountedProviderCallError,
  ProviderAttemptAccounting,
} from '../../ai-runtime/usage/ProviderAttemptAccounting'
import { conservativeTextTokenReservation } from '../../ai-runtime/usage/budget'
import { getAIWorkloadDefinition } from '../../ai-runtime/workloads/catalog'
import { modelRuntimeAccessor } from '../../ai-runtime/ModelRuntimeAccessor'
import { getDatabaseTenantContext } from '../DatabaseTenantContext'
import { assertPreparedSourceCurrent, readPreparedEmailSpeakerGeneration, preparedChunkGenerationMatches } from './PreparedChunkService'
import { providerFetch, type ProviderEndpointPolicy } from '../providerEgress'
import { cachedQueryEmbedding, queryEmbeddingReuseKey, rememberQueryEmbedding } from './queryEmbeddingReuse'

const BATCH_SIZE = 32
const REQUEST_TIMEOUT_MS = 60_000

export const EMAIL_SOURCE_EMBEDDING_VERSION = 2

interface EmbeddingResponse {
  data?: Array<{ index?: number; embedding?: number[] }>
  usage?: { prompt_tokens?: number; total_tokens?: number }
  model?: string
}

export interface PreparedEmbeddingRuntime {
  provider: string
  model: string
  baseUrl: string
  apiKey: string
  version: number
  credentialId?: string
  actorUserId?: string
}

export interface PreparedEmbeddingResult {
  embeddingCount: number
  dimensions: number
  tokenCount: number
  outputFingerprint: string
  provider: string
  model: string
}

export interface PreparedRepresentationEmbeddingResult {
  ragChunkId: string
  vectorHash: string
  dimensions: number
  tokenCount: number
  provider: string
  model: string
  runtime: string
  version: number
}

export interface PreparedQueryEmbeddingResult {
  vector: number[]
  dimensions: number
  tokenCount: number
  provider: string
  model: string
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

export function resolvePreparedEmbeddingRuntime(
  source: NodeJS.ProcessEnv = process.env
): PreparedEmbeddingRuntime {
  const baseUrl = source.LOCAL_EMBEDDING_BASE_URL?.trim().replace(/\/+$/, '')
  const model = source.LOCAL_EMBEDDING_MODEL?.trim()
  if (!baseUrl || !model) throw new Error('UNSUPPORTED_EMBEDDING_RUNTIME')
  return {
    provider: 'jina',
    model,
    baseUrl,
    apiKey: source.LOCAL_EMBEDDING_API_KEY?.trim() || 'sara-local-embedding',
    version: 1,
  }
}

export interface PreparedEmbeddingStaleInvalidationScope {
  tenantId: string
  objectRefId: string
  sourceHash: string
  provider: string
  model: string
  now: Date
  /**
   * Default-off fence for the `au5.representations.v1` cell. Atomic Unit representation
   * embeddings share the lineage `object_ref_id` with their source object but carry the owner
   * generation hash as `source_hash`, so an unfenced source re-prepare would sweep them into
   * `stale` on the `source_hash <> :sourceHash` arm below.
   *
   * The fence itself reads `rag_chunk.owner_kind`, which only exists once
   * `20260904..._atomic_unit_representation_ownership_v1.sql` has been applied. `prepare()` is a
   * live, always-on path that runs for every tenant on every prepared-object refresh, so the
   * predicate must never be emitted before the cell that also guarantees the migration. With the
   * cell off the compiled statement is byte-identical to the pre-C9 one.
   */
  representationFenceEnabled?: boolean
  embeddingVersion?: number
}

/**
 * Builds the source-readiness invalidation for `prepare()`. Extracted so the default-off
 * equivalence spec can compile it without a database and compare the SQL byte for byte.
 */
export function buildPreparedEmbeddingStaleInvalidation(
  db: Kysely<Database>,
  scope: PreparedEmbeddingStaleInvalidationScope
) {
  const query = db
    .updateTable('prepared_chunk_embedding')
    .set({
      status: 'stale',
      is_current: false,
      invalidated_at: scope.now,
      updated_at: scope.now,
    })
    .where('tenant_id', '=', scope.tenantId)
    .where('object_ref_id', '=', scope.objectRefId)
    .where('is_current', '=', true)
  const fenced = scope.representationFenceEnabled
    ? query.where('rag_chunk_id', 'in', (eb) =>
        eb
          .selectFrom('rag_chunk')
          .select('id')
          .where('tenant_id', '=', scope.tenantId)
          .where('object_ref_id', '=', scope.objectRefId)
          .where('owner_kind', '=', 'source')
      )
    : query
  return fenced.where((eb) =>
    eb.or([
      eb('source_hash', '!=', scope.sourceHash),
      eb('embedding_provider', '!=', scope.provider),
      eb('embedding_model', '!=', scope.model),
      ...(scope.embeddingVersion === undefined
        ? [] : [eb('embedding_version', '!=', scope.embeddingVersion)]),
    ])
  )
}

export class PreparedEmbeddingService {
  private readonly accounting: ProviderAttemptAccounting

  constructor(
    private readonly db: Kysely<Database>,
    private readonly runtimeOverride?: PreparedEmbeddingRuntime,
    accounting?: ProviderAttemptAccounting
  ) {
    this.accounting = accounting ?? new ProviderAttemptAccounting(db)
  }

  private endpointPolicy(runtime: PreparedEmbeddingRuntime): ProviderEndpointPolicy {
    const base = new URL(runtime.baseUrl)
    return {
      id: 'core.local-prepared-embedding.v1',
      tenantId: null,
      scheme: base.protocol === 'http:' ? 'http:' : 'https:',
      hostname: base.hostname,
      port: base.port || (base.protocol === 'http:' ? '80' : '443'),
      pathPrefix: base.pathname || '/',
      // This is an explicit Core-owned connector configured by platform runtime,
      // not a tenant-supplied compatible-provider exception.
      allowPrivateNetwork: true,
      forwardCredentials: true,
      expiresAt: '2100-01-01T00:00:00.000Z',
    }
  }

  private async resolveRuntime(input: {
    tenantId: string
    userId?: string | null
    workload: 'prepared.embedding.chunk' | 'prepared.embedding.query'
  }): Promise<PreparedEmbeddingRuntime> {
    if (this.runtimeOverride) return this.runtimeOverride
    const actor = getDatabaseTenantContext()
    if (actor?.tenantId && actor.tenantId !== input.tenantId)
      throw new Error('POLICY_TENANT_MISMATCH')
    const userId = input.userId ?? actor?.userId
    if (!userId) throw new Error('EMBEDDING_ACTOR_UNAVAILABLE')
    const runtime = await modelRuntimeAccessor.resolveEmbedding({
      db: this.db,
      tenantId: input.tenantId,
      userId,
      runtimeKey: input.workload,
      sourceType: 'prepared-retrieval',
      endpointPath: '/embeddings',
    })
    return {
      provider: runtime.provider,
      model: runtime.model,
      baseUrl: runtime.baseUrl,
      apiKey: runtime.apiKey,
      credentialId: runtime.credentialId,
      actorUserId: runtime.actorUserId,
      version: 1,
    }
  }

  /** Resolve identity from the current canonical source, never from model-provided ownership. */
  async resolveRuntimeForObject(input: {
    tenantId: string
    objectRefId: string
    sourceHash?: string
    /** Source mail chunks have their own input version; Atomic Unit representations do not. */
    sourceChunks?: boolean
  }): Promise<PreparedEmbeddingRuntime> {
    const object = await assertPreparedSourceCurrent(this.db, { ...input, use: 'processing' })
    const runtime = await this.resolveRuntime({
      tenantId: input.tenantId,
      userId: getDatabaseTenantContext()?.userId ?? object.owner_user_id ?? object.creator_user_id,
      workload: 'prepared.embedding.chunk',
    })
    return input.sourceChunks && object.object_type === 'email_message'
      ? { ...runtime, version: EMAIL_SOURCE_EMBEDDING_VERSION }
      : runtime
  }

  async embedQuery(input: {
    tenantId: string
    userId?: string
    query: string
    signal?: AbortSignal
  }): Promise<PreparedQueryEmbeddingResult> {
    input.signal?.throwIfAborted()
    const query = input.query.trim()
    // Resolve runtime before any reuse: the tenant/actor checks and provider identity still run
    // on every call, and a changed provider/model cannot be served another runtime's vector.
    const runtime = await this.resolveRuntime({ ...input, workload: 'prepared.embedding.query' })
    input.signal?.throwIfAborted()
    if (!query) throw new Error('INVALID_INPUT: embedding query is required')
    const reuseKey = queryEmbeddingReuseKey({
      tenantId: input.tenantId, userId: input.userId, query,
      runtime: [runtime.provider, runtime.model, runtime.baseUrl, runtime.version].join('|'),
    })
    const cached = cachedQueryEmbedding(reuseKey)
    if (cached) return cached
    const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    const signal = input.signal ? AbortSignal.any([input.signal, timeout]) : timeout
    const payload = await this.requestEmbeddings({
      tenantId: input.tenantId,
      runtime,
      values: [query],
      signal,
      itemCount: 1,
      workload: 'prepared.query_embedding',
      runtimeKey: getAIWorkloadDefinition('prepared.embedding.query').runtime_key,
    })
    const vector = payload.data?.find((item) => Number(item.index ?? 0) === 0)?.embedding
    if (!vector?.length || vector.some((value) => !Number.isFinite(value))) {
      throw new Error('SCHEMA_INVALID_EMBEDDING_RESPONSE')
    }
    const result = {
      vector,
      dimensions: vector.length,
      tokenCount: Number(payload.usage?.total_tokens ?? payload.usage?.prompt_tokens ?? 0),
      provider: runtime.provider,
      model: runtime.model,
    }
    rememberQueryEmbedding(reuseKey, result)
    return result
  }

  /** One governed request for all views of a search, bound to the indexed vector space. */
  async embedSearchQueries(input: {
    tenantId: string
    userId: string
    queries: string[]
    signal?: AbortSignal
    sourceMessageId?: string
  }): Promise<number[][]> {
    input.signal?.throwIfAborted()
    if (!input.queries.length || input.queries.some(query => !query.trim()))
      throw new Error('INVALID_INPUT: search queries are required')
    const runtime = await this.resolveRuntime({ ...input, workload: 'prepared.embedding.query' })
    if (runtime.provider !== 'openai' || runtime.model !== 'text-embedding-3-small')
      throw new Error('SEARCH_EMBEDDING_SPACE_MISMATCH')
    const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    const payload = await this.requestEmbeddings({
      tenantId: input.tenantId, runtime, values: input.queries,
      signal: input.signal ? AbortSignal.any([input.signal, timeout]) : timeout,
      itemCount: input.queries.length, messageId: input.sourceMessageId,
      workload: 'prepared.query_embedding',
      runtimeKey: getAIWorkloadDefinition('prepared.embedding.query').runtime_key,
    })
    if (payload.model && payload.model !== runtime.model)
      throw new Error('SEARCH_EMBEDDING_SPACE_MISMATCH')
    const ordered = [...(payload.data ?? [])].sort((a, b) => Number(a.index) - Number(b.index))
    if (ordered.length !== input.queries.length) throw new Error('SCHEMA_INVALID_EMBEDDING_RESPONSE')
    return ordered.map((item, index) => {
      if (item.index !== index || item.embedding?.length !== 1536 || !item.embedding.every(Number.isFinite))
        throw new Error('SCHEMA_INVALID_EMBEDDING_RESPONSE')
      return item.embedding
    })
  }

  /** A prepared source may itself be a chat object. The initiating chat always has precedence. */
  private async embeddingSource(tenantId: string, source: { object_type: string; object_id: string }) {
    const origin = getProviderBudgetSource(tenantId)
    if (origin?.threadId || origin?.messageId || origin?.runId) return origin
    switch (source.object_type) {
      case 'chat_message': return { messageId: source.object_id }
      case 'chat_thread': return { threadId: source.object_id }
      case 'chat_run': return { runId: source.object_id }
      case 'chat_turn': {
        const turn = await this.db.selectFrom('chat_turn').select(['thread_id', 'user_message_id'])
          .where('tenant_id', '=', tenantId).where('id', '=', source.object_id).executeTakeFirst()
        return turn ? { threadId: turn.thread_id, messageId: turn.user_message_id } : {}
      }
      default: return {}
    }
  }

  async prepare(input: {
    tenantId: string
    objectRefId: string
    sourceHash: string
    jobId?: string
    expectedSourceIdentity?: string | null
    onProgress?: (db?: Kysely<Database>) => Promise<void>
    /**
     * The current source producer requires the representation-ownership schema and sets this
     * storage fence so it never invalidates Atomic Unit embeddings. It does not activate AU5
     * representation materialization. Legacy injected callers retain their explicit default.
     */
    representationFenceEnabled?: boolean
  }): Promise<PreparedEmbeddingResult> {
    const runtime = await this.resolveRuntimeForObject({ ...input, sourceChunks: true })
    const objectRef = await assertPreparedSourceCurrent(this.db, { ...input, use: 'processing' })
    const sourceCheck = { ...input, expectedSourceIdentity: objectRef.source_identity }
    const origin = await this.embeddingSource(input.tenantId, objectRef)
    let embeddingHeader = ''
    if (objectRef.object_type === 'email_message') {
      const mail = await this.db.selectFrom('email_message')
        .select(['subject_raw', 'subject', 'from_name', 'from_email_norm', 'sent_at', 'received_at', 'ingested_at'])
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', objectRef.object_id)
        .where('deleted_at', 'is', null)
        .executeTakeFirstOrThrow()
      const sender = mail.from_name && mail.from_email_norm
        ? `${mail.from_name} <${mail.from_email_norm}>`
        : mail.from_email_norm ?? mail.from_name ?? ''
      const date = mail.sent_at ?? mail.received_at ?? mail.ingested_at
      embeddingHeader = `Subject: ${mail.subject_raw ?? mail.subject ?? ''}\nFrom: ${sender}\nDate: ${date.toISOString()}\n\n`
    }
    const speakerGeneration = objectRef.object_type === 'email_message'
      ? await readPreparedEmailSpeakerGeneration(this.db, { use: 'processing', tenantId: input.tenantId,
          emailId: objectRef.object_id, sourceOwnerUserId: objectRef.owner_user_id ?? objectRef.creator_user_id }) : null
    await this.db.transaction().execute(async (trx) => {
      await assertPreparedSourceCurrent(trx, { ...sourceCheck, use: 'processing' })
      await buildPreparedEmbeddingStaleInvalidation(trx, {
        ...input,
        provider: runtime.provider,
        model: runtime.model,
        now: new Date(),
        representationFenceEnabled: input.representationFenceEnabled === true,
        ...(objectRef.object_type === 'email_message' ? { embeddingVersion: runtime.version } : {}),
      }).execute()
    })

    // Page canonical chunks and persist each provider batch. A resume reuses completed vectors;
    // neither source size nor provider vectors are accumulated in one SQL insert or buffer.
    const persisted: Array<{ chunkHash: string; vectorHash: string }> = []
    let after: { index: number; id: string } | null = null
    let dimensions = 0
    let providerTokens = 0
    for (;;) {
      await input.onProgress?.()
      await assertPreparedSourceCurrent(this.db, { ...sourceCheck, use: 'processing' })
      let query = this.db
        .selectFrom('rag_chunk as chunk')
        .leftJoin('prepared_chunk_embedding as embedding', (join) =>
          join
            .onRef('embedding.tenant_id', '=', 'chunk.tenant_id')
            .onRef('embedding.rag_chunk_id', '=', 'chunk.id')
            .onRef('embedding.source_hash', '=', 'chunk.source_hash')
            .on('embedding.embedding_provider', '=', runtime.provider)
            .on('embedding.embedding_model', '=', runtime.model)
            .on('embedding.embedding_version', '=', runtime.version)
            .on('embedding.is_current', '=', true)
            .on('embedding.invalidated_at', 'is', null)
            .on('embedding.status', '=', 'ready')
        )
        .select([
          'chunk.id',
          'chunk.chunk_index',
          'chunk.chunk_text',
          'chunk.chunk_hash',
          'chunk.token_count',
          'embedding.vector_hash',
          'embedding.embedding_dim',
          sql<string | null>`chunk.metadata_json ->> 'native_source_identity'`.as(
            'native_source_identity'
          ),
          sql<string | null>`chunk.metadata_json ->> 'chunker'`.as('chunker'),
          sql<string | null>`chunk.metadata_json ->> 'speaker_generation'`.as('speaker_generation'),
        ])
        .where('chunk.tenant_id', '=', input.tenantId)
        .where('chunk.object_ref_id', '=', input.objectRefId)
        .where('chunk.source_hash', '=', input.sourceHash)
        .where('chunk.owner_kind', '=', 'source')
        .where('chunk.is_current', '=', true)
        .where('chunk.invalidated_at', 'is', null)
        .orderBy('chunk.chunk_index', 'asc')
        .orderBy('chunk.id', 'asc')
        .limit(BATCH_SIZE)
      if (after)
        query = query.where(
          sql<boolean>`(chunk.chunk_index, chunk.id) > (${after.index}, ${after.id}::uuid)`
        )
      const chunks = await query.execute()
      if (chunks.length === 0) break
      if (
        chunks.some(
          (chunk) =>
            !preparedChunkGenerationMatches(objectRef.object_type, chunk, speakerGeneration) ||
            (['email_message', 'asset', 'chat_message'].includes(objectRef.object_type) &&
              chunk.native_source_identity !== objectRef.source_identity)
        )
      ) {
        throw new Error('STALE_SOURCE_CHUNKS')
      }
      if (speakerGeneration && speakerGeneration !== await readPreparedEmailSpeakerGeneration(this.db, { use: 'processing',
        tenantId: input.tenantId, emailId: objectRef.object_id,
        sourceOwnerUserId: objectRef.owner_user_id ?? objectRef.creator_user_id,
      })) throw new Error('STALE_EMAIL_SPEAKER_VIEW')
      const missing = chunks.filter((chunk) => !chunk.vector_hash)
      const generated = new Map<string, number[]>()
      if (missing.length) {
        const payload = await this.requestEmbeddings({
          tenantId: input.tenantId,
          runtime,
          values: missing.map((chunk) => embeddingHeader + chunk.chunk_text),
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
          itemCount: missing.length,
          logicalRequestId: input.objectRefId,
          jobId: input.jobId,
          batchItemId: `${input.objectRefId}:${chunks[0].chunk_index}`,
          ...origin,
          workload: 'prepared.chunk_embedding',
          runtimeKey: getAIWorkloadDefinition('prepared.embedding.chunk').runtime_key,
        })
        const ordered = [...(payload.data ?? [])].sort(
          (left, right) => Number(left.index) - Number(right.index)
        )
        if (
          ordered.length !== missing.length ||
          ordered.some(
            (item, index) =>
              item.index !== index ||
              !item.embedding?.length ||
              item.embedding.some((value) => !Number.isFinite(value))
          )
        ) {
          throw new Error('SCHEMA_INVALID_EMBEDDING_RESPONSE')
        }
        ordered.forEach((item, index) => generated.set(missing[index].id, item.embedding!))
        providerTokens += Number(payload.usage?.total_tokens ?? payload.usage?.prompt_tokens ?? 0)
      }
      await this.db.transaction().execute(async (trx) => {
        await input.onProgress?.(trx)
        await assertPreparedSourceCurrent(trx, { ...sourceCheck, use: 'processing' })
        if (speakerGeneration && speakerGeneration !== await readPreparedEmailSpeakerGeneration(trx, { use: 'processing',
          tenantId: input.tenantId, emailId: objectRef.object_id,
          sourceOwnerUserId: objectRef.owner_user_id ?? objectRef.creator_user_id,
        })) throw new Error('STALE_EMAIL_SPEAKER_VIEW')
        for (const chunk of chunks) {
          const vector = generated.get(chunk.id)
          const size = vector?.length ?? chunk.embedding_dim ?? 0
          if (!size || (dimensions && dimensions !== size))
            throw new Error('SCHEMA_INCONSISTENT_EMBEDDING_DIMENSIONS')
          dimensions = size
          const vectorHash = vector ? sha256(JSON.stringify(vector)) : chunk.vector_hash!
          if (vector) {
            const vectorLiteral = `[${vector.join(',')}]`
            await sql`INSERT INTO public.prepared_chunk_embedding (
              tenant_id, object_ref_id, object_type, rag_chunk_id, source_hash, embedding_provider, embedding_model,
              embedding_dim, embedding_version, vector_data, vector_hash, status, token_count, cost_units,
              is_current, invalidated_at, updated_at
            ) VALUES (${input.tenantId}::uuid, ${input.objectRefId}::uuid, ${objectRef.object_type}, ${chunk.id}::uuid,
              ${input.sourceHash}, ${runtime.provider}, ${runtime.model}, ${size}, ${runtime.version},
              ${sql`${vectorLiteral}::vector(${sql.raw(String(size))})`}, ${vectorHash}, 'ready',
              ${chunk.token_count}, 0, TRUE, NULL, ${new Date()})
            ON CONFLICT (tenant_id, rag_chunk_id, embedding_provider, embedding_model, embedding_version)
            DO UPDATE SET object_type = EXCLUDED.object_type, source_hash = EXCLUDED.source_hash,
              embedding_dim = EXCLUDED.embedding_dim,
              vector_data = EXCLUDED.vector_data, vector_hash = EXCLUDED.vector_hash, status = 'ready',
              token_count = EXCLUDED.token_count, cost_units = EXCLUDED.cost_units,
              is_current = TRUE, invalidated_at = NULL, updated_at = EXCLUDED.updated_at`.execute(
              trx
            )
          }
          persisted.push({ chunkHash: chunk.chunk_hash, vectorHash })
        }
      })
      const last = chunks[chunks.length - 1]
      after = { index: last.chunk_index, id: last.id }
    }
    if (!persisted.length) throw new Error('OUTPUT_MISSING_CHUNKS')
    return {
      embeddingCount: persisted.length,
      dimensions,
      tokenCount: providerTokens,
      outputFingerprint: sha256(JSON.stringify(speakerGeneration ? [speakerGeneration, persisted] : persisted)),
      provider: runtime.provider,
      model: runtime.model,
    }
  }

  /**
   * Embeds one owner-tagged Atomic Unit representation chunk through the same accounted
   * provider path and the same `prepared_chunk_embedding` upsert as source chunks. It is keyed by
   * the chunk id and its own `source_hash` (the owner generation fence), so it never competes
   * with source-object readiness.
   */
  async embedRepresentationChunk(input: {
    tenantId: string
    objectRefId: string
    ragChunkId: string
    sourceHash: string
    chunkText: string
    tokenCount: number
    logicalRequestId?: string
  }): Promise<PreparedRepresentationEmbeddingResult> {
    const source = await assertPreparedSourceCurrent(this.db, { use: 'processing',
      tenantId: input.tenantId,
      objectRefId: input.objectRefId,
    })
    const runtime = await this.resolveRuntimeForObject({
      tenantId: input.tenantId,
      objectRefId: input.objectRefId,
    })
    const text = input.chunkText
    if (!text.trim()) throw new Error('INVALID_INPUT: representation text is required')
    const runtimeKey = getAIWorkloadDefinition('prepared.embedding.chunk').runtime_key
    const payload = await this.requestEmbeddings({
      tenantId: input.tenantId,
      runtime,
      values: [text],
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      itemCount: 1,
      logicalRequestId: input.logicalRequestId ?? input.ragChunkId,
      batchItemId: input.ragChunkId,
      ...await this.embeddingSource(input.tenantId, source),
      workload: 'prepared.chunk_embedding',
      runtimeKey,
    })
    const vector = payload.data?.find((item) => Number(item.index ?? 0) === 0)?.embedding
    if (!vector?.length || vector.some((value) => !Number.isFinite(value))) {
      throw new Error('SCHEMA_INVALID_EMBEDDING_RESPONSE')
    }
    await assertPreparedSourceCurrent(this.db, { use: 'processing',
      tenantId: input.tenantId,
      objectRefId: input.objectRefId,
      expectedSourceIdentity: source.source_identity,
    })
    const dimensions = vector.length
    const vectorHash = sha256(JSON.stringify(vector))
    const vectorLiteral = `[${vector.join(',')}]`
    const now = new Date()
    await sql`
      INSERT INTO public.prepared_chunk_embedding (
        tenant_id, object_ref_id, rag_chunk_id, source_hash,
        embedding_provider, embedding_model, embedding_dim,
        embedding_version, vector_data, vector_hash, status,
        token_count, cost_units, is_current, invalidated_at, updated_at
      ) VALUES (
        ${input.tenantId}::uuid,
        ${input.objectRefId}::uuid,
        ${input.ragChunkId}::uuid,
        ${input.sourceHash},
        ${runtime.provider},
        ${runtime.model},
        ${dimensions},
        ${runtime.version},
        ${sql`${vectorLiteral}::vector(${sql.raw(String(dimensions))})`},
        ${vectorHash},
        'ready',
        ${input.tokenCount},
        0,
        TRUE,
        NULL,
        ${now}
      )
      ON CONFLICT (
        tenant_id, rag_chunk_id, embedding_provider, embedding_model, embedding_version
      ) DO UPDATE SET
        source_hash = EXCLUDED.source_hash,
        embedding_dim = EXCLUDED.embedding_dim,
        vector_data = EXCLUDED.vector_data,
        vector_hash = EXCLUDED.vector_hash,
        status = 'ready',
        token_count = EXCLUDED.token_count,
        cost_units = EXCLUDED.cost_units,
        is_current = TRUE,
        invalidated_at = NULL,
        updated_at = EXCLUDED.updated_at
    `.execute(this.db)
    return {
      ragChunkId: input.ragChunkId,
      vectorHash,
      dimensions,
      tokenCount: Number(payload.usage?.total_tokens ?? payload.usage?.prompt_tokens ?? 0),
      provider: runtime.provider,
      model: runtime.model,
      runtime: runtimeKey,
      version: runtime.version,
    }
  }

  private async requestEmbeddings(input: {
    tenantId: string
    runtime: PreparedEmbeddingRuntime
    values: string[]
    signal: AbortSignal
    itemCount: number
    logicalRequestId?: string
    jobId?: string
    batchItemId?: string
    messageId?: string | null
    threadId?: string | null
    runId?: string | null
    workload: string
    runtimeKey: string
  }): Promise<EmbeddingResponse> {
    const endpoint = `${input.runtime.baseUrl}/embeddings`
    const requestBody = JSON.stringify({ model: input.runtime.model, input: input.values })
    input.signal.throwIfAborted()
    const policy = this.runtimeOverride
      ? this.endpointPolicy(input.runtime)
      : await modelRuntimeAccessor.resolveEndpointPolicy({
          db: this.db, tenantId: input.tenantId, endpoint,
        })
    input.signal.throwIfAborted()
    const inputEstimate = conservativeTextTokenReservation(requestBody, 0)
    return this.accounting.execute({
      tenantId: input.tenantId,
      servicePrincipal: 'prepared-embedding',
      actorUserId: input.runtime.actorUserId,
      credentialId: input.runtime.credentialId,
      logicalRequestId: input.logicalRequestId,
      jobId: input.jobId,
      batchItemId: input.batchItemId,
      messageId: input.messageId,
      threadId: input.threadId,
      runId: input.runId,
      workload: input.workload,
      runtimeKey: input.runtimeKey,
      lane: 'embedding',
      provider: input.runtime.provider,
      model: input.runtime.model,
      protocol: 'openai_embeddings',
      endpoint,
      itemCount: input.itemCount,
      timeoutMs: REQUEST_TIMEOUT_MS,
      reservationEstimate: {
        sku: 'input_tokens',
        unit: 'token',
        quantity: inputEstimate.quantity,
        complete: inputEstimate.complete,
      },
      execute: async (lifecycle) => {
        const response = await providerFetch(
          endpoint,
          {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${input.runtime.apiKey}`,
              'Content-Type': 'application/json',
            },
            body: requestBody,
            signal: input.signal,
          },
          {
            tenantId: input.tenantId,
            attemptId: lifecycle.attemptId,
            providerBudgetAdmission: lifecycle.providerBudgetAdmission,
            policy: policy ?? undefined,
            timeoutMs: REQUEST_TIMEOUT_MS,
          }
        )
        if (!response.ok) {
          throw new AccountedProviderCallError(
            'PROVIDER_HTTP_ERROR',
            `Embedding provider rejected the request with status ${response.status}.`,
            response.status
          )
        }

        let payload: EmbeddingResponse
        try {
          payload = (await response.json()) as EmbeddingResponse
        } catch {
          throw new AccountedProviderCallError(
            'PROVIDER_RESPONSE_INVALID',
            'Embedding provider returned invalid JSON.',
            response.status
          )
        }

        const ordered = [...(payload.data ?? [])].sort(
          (left, right) => Number(left.index ?? 0) - Number(right.index ?? 0)
        )
        if (
          ordered.length !== input.itemCount ||
          ordered.some(
            (item) =>
              !item.embedding?.length || item.embedding.some((value) => !Number.isFinite(value))
          )
        ) {
          throw new AccountedProviderCallError(
            'PROVIDER_RESPONSE_INVALID',
            'Embedding provider returned an invalid vector set.',
            response.status
          )
        }

        return {
          value: payload,
          response,
          usagePayload: payload,
          reportedModel: payload.model ?? null,
        }
      },
    })
  }
}
