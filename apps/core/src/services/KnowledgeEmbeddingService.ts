import { createHash, randomUUID } from 'crypto'
import { sql, type Kysely } from 'kysely'
import { getDatabase, type Database } from '../config/database'
import {
  AccountedProviderCallError,
  ProviderAttemptAccounting,
  type AccountedProviderExecution,
} from '../ai-runtime/usage/ProviderAttemptAccounting'
import { conservativeTextTokenReservation } from '../ai-runtime/usage/budget'
import { tenantApiKeyService } from './TenantApiKeyService'
import { TenantEffectiveAISettingsResolver } from './TenantEffectiveAISettingsResolver'
import {
  providerFetch,
  type ProviderEndpointPolicy,
  type ProviderFetchOptions,
} from './providerEgress'
import { providerEgressPolicyService } from './ProviderEgressPolicyService'
import { tenantVisibleKnowledgeRecordSql } from './KnowledgeMailScope'

export interface EmbeddingRuntimeAuth {
  apiKey: string
  baseURL?: string
  keyId: string
  providerName: string
  providerType: string
}

export interface KnowledgeEmbeddingRuntime {
  tenantId: string
  auth: EmbeddingRuntimeAuth
  provider: string
  model: string
  supportsBatch: boolean
  tier: 'primary' | 'detail'
}

export interface StoredKnowledgeEmbedding {
  id: string
  knowledgeRecordId: string
  chunkIndex: number
  model: string
  dimensions: number
  textProjectionHash: string
}

interface LocalEmbeddingResponse {
  data?: Array<{
    embedding?: number[]
  }>
  usage?: Record<string, unknown>
  model?: string
}

const CHUNK_TARGET_CHARS = 1800
const CHUNK_OVERLAP_CHARS = 280
const EMBEDDING_TIMEOUT_MS = 60_000

export interface KnowledgeEmbeddingRuntimeSettings {
  enabled: boolean
  providerName: string | null
  model: string | null
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

function chunkText(text: string): string[] {
  const normalized = text.trim()
  if (!normalized) return []
  if (normalized.length <= CHUNK_TARGET_CHARS) return [normalized]

  const chunks: string[] = []
  let start = 0
  while (start < normalized.length) {
    const end = Math.min(normalized.length, start + CHUNK_TARGET_CHARS)
    const slice = normalized.slice(start, end).trim()
    if (slice) chunks.push(slice)
    if (end >= normalized.length) break
    start = Math.max(end - CHUNK_OVERLAP_CHARS, start + 1)
  }
  return chunks
}

function normalizeProviderName(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const normalized = value.trim().toLowerCase()
  return normalized.length > 0 ? normalized : null
}

function normalizeModel(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const normalized = value.trim()
  return normalized.length > 0 ? normalized : null
}

function isOpenAIOfficial(auth: EmbeddingRuntimeAuth): boolean {
  const base = auth.baseURL?.trim().toLowerCase()
  if (!base) return true
  return base.includes('api.openai.com')
}

export class KnowledgeEmbeddingService {
  private readonly db: Kysely<Database>
  private readonly settingsResolver: TenantEffectiveAISettingsResolver
  private readonly accounting: Pick<ProviderAttemptAccounting, 'execute'>
  private readonly fetchProvider: (
    url: string,
    init: RequestInit,
    options?: ProviderFetchOptions
  ) => Promise<Response>
  private readonly policyResolver: {
    resolveForTenant(tenantId: string, rawUrl: string): Promise<ProviderEndpointPolicy | null>
  }

  constructor(
    db?: Kysely<Database>,
    settingsResolver?: TenantEffectiveAISettingsResolver,
    dependencies: {
      accounting?: Pick<ProviderAttemptAccounting, 'execute'>
      fetchProvider?: (
        url: string,
        init: RequestInit,
        options?: ProviderFetchOptions
      ) => Promise<Response>
      policyResolver?: {
        resolveForTenant(tenantId: string, rawUrl: string): Promise<ProviderEndpointPolicy | null>
      }
    } = {}
  ) {
    this.db = db ?? getDatabase()
    this.settingsResolver =
      settingsResolver ?? TenantEffectiveAISettingsResolver.forDatabase(this.db)
    this.accounting = dependencies.accounting ?? new ProviderAttemptAccounting(this.db)
    this.fetchProvider = dependencies.fetchProvider ?? providerFetch
    this.policyResolver = dependencies.policyResolver ?? providerEgressPolicyService
  }

  async resolveEmbeddingRuntimeSettings(
    tenantId: string
  ): Promise<KnowledgeEmbeddingRuntimeSettings> {
    const runtime = await this.settingsResolver.resolveAIRuntimeSettings(tenantId)

    return {
      enabled: runtime.knowledgeEmbeddingsEnabled,
      providerName: normalizeProviderName(runtime.knowledgeEmbeddingProviderName),
      model: normalizeModel(runtime.knowledgeEmbeddingModel),
    }
  }

  private getDetailRuntimeSpec() {
    return {
      provider: 'openai',
      supportsBatch: false,
      tier: 'detail' as const,
    }
  }

  private async listActiveEmbeddingKeys(tenantId: string): Promise<EmbeddingRuntimeAuth[]> {
    const typedRows = (await tenantApiKeyService.listTenantApiKeys(tenantId)).filter(
      (row) => row.is_active
    )
    if (!typedRows.length) return []

    const auths: EmbeddingRuntimeAuth[] = []
    for (const row of typedRows) {
      if ((row.provider_type || '').toLowerCase() !== 'openai') continue
      const decrypted = await tenantApiKeyService.getTenantApiKey(tenantId, row.id)
      auths.push({
        apiKey: decrypted.apiKey,
        baseURL: decrypted.baseUrl || undefined,
        keyId: row.id,
        providerName: (row.provider_name || row.provider_type || 'openai').toLowerCase(),
        providerType: (row.provider_type || 'openai').toLowerCase(),
      })
    }

    return auths
  }

  async resolveOpenAIAuth(tenantId: string): Promise<EmbeddingRuntimeAuth | null> {
    const auths = await this.listActiveEmbeddingKeys(tenantId)
    return auths.find((auth) => auth.providerName === 'openai' && isOpenAIOfficial(auth)) || null
  }

  async resolveEmbeddingRuntime(input: {
    tenantId: string
    tier?: 'primary' | 'detail'
  }): Promise<KnowledgeEmbeddingRuntime | null> {
    const tenantId = input.tenantId?.trim()
    if (!tenantId) throw new Error('Tenant context is required to resolve embedding runtime')
    const tier = input.tier ?? 'primary'
    const settings = await this.resolveEmbeddingRuntimeSettings(tenantId)
    if (!settings.enabled) return null
    const model = normalizeModel(settings.model)
    if (!model) return null

    if (tier === 'detail') {
      if (settings.providerName && settings.providerName !== 'openai') return null
      const auth = await this.resolveOpenAIAuth(tenantId)
      if (!auth) return null
      const spec = this.getDetailRuntimeSpec()
      return {
        tenantId,
        auth,
        provider: spec.provider,
        model,
        supportsBatch: spec.supportsBatch,
        tier,
      }
    }

    if (!settings.providerName) return null
    const auths = await this.listActiveEmbeddingKeys(tenantId)
    if (auths.length === 0) return null
    const auth = auths.find((row) => row.providerName === settings.providerName)
    if (!auth) return null
    return {
      tenantId,
      auth,
      provider: settings.providerName,
      model,
      supportsBatch: auth.providerName === 'openai' && isOpenAIOfficial(auth),
      tier,
    }
  }

  async generateAndStoreForRecord(input: {
    tenantId: string
    userId: string
    knowledgeRecordId: string
    textProjection: string
    language?: string | null
    purpose?: 'retrieval' | 'clustering' | 'dedupe'
    tier?: 'primary' | 'detail'
  }): Promise<StoredKnowledgeEmbedding[] | null> {
    const tier = input.tier ?? 'primary'
    if (!(await this.isCurrentTenantVisibleRecord(this.db, input.tenantId, input.knowledgeRecordId, input.userId))) {
      return null
    }
    const runtime = await this.resolveEmbeddingRuntime({ tenantId: input.tenantId, tier })
    if (!runtime) return null

    const chunks = chunkText(input.textProjection)
    if (chunks.length === 0) return []

    const now = new Date()
    const purpose = input.purpose ?? 'retrieval'

    return this.db.transaction().execute(async (trx) => {
      if (!(await this.isCurrentTenantVisibleRecord(trx, input.tenantId, input.knowledgeRecordId, input.userId))) {
        return null
      }
      await trx
        .updateTable('ai_knowledge_embedding')
        .set({ is_current: false })
        .where('tenant_id', '=', input.tenantId)
        .where('knowledge_record_id', '=', input.knowledgeRecordId)
        .where('embedding_purpose', '=', purpose)
        .where('embedding_tier', '=', tier)
        .execute()

      const created: StoredKnowledgeEmbedding[] = []
      for (let i = 0; i < chunks.length; i += 1) {
        if (!(await this.isCurrentTenantVisibleRecord(trx, input.tenantId, input.knowledgeRecordId, input.userId))) {
          throw new Error('Knowledge record is no longer eligible for AI embeddings.')
        }
        const chunk = chunks[i]
        const hash = sha256(chunk)
        const existing = await trx
          .selectFrom('ai_knowledge_embedding')
          .select(['id', 'embedding_model', 'embedding_dim', 'text_projection_hash'])
          .where('tenant_id', '=', input.tenantId)
          .where('knowledge_record_id', '=', input.knowledgeRecordId)
          .where('embedding_purpose', '=', purpose)
          .where('embedding_tier', '=', tier)
          .where('text_projection_hash', '=', hash)
          .where('embedding_provider', '=', runtime.provider)
          .where('embedding_model', '=', runtime.model)
          .where('chunk_index', '=', i)
          .where('is_current', '=', true)
          .executeTakeFirst()

        if (existing) {
          created.push({
            id: existing.id,
            knowledgeRecordId: input.knowledgeRecordId,
            chunkIndex: i,
            model: existing.embedding_model,
            dimensions: existing.embedding_dim,
            textProjectionHash: existing.text_projection_hash,
          })
          continue
        }

        if (!(await this.isCurrentTenantVisibleRecord(trx, input.tenantId, input.knowledgeRecordId, input.userId))) {
          throw new Error('Knowledge record is no longer eligible for AI embeddings.')
        }
        const vector = await this.generateEmbeddingVector(runtime, chunk)
        if (!vector || vector.length === 0) {
          throw new Error(
            `Embedding generation returned unexpected dimensions for ${runtime.provider}/${runtime.model}`
          )
        }
        const dimensions = vector.length

        const id = await this.insertCurrentEmbedding(trx, {
          tenantId: input.tenantId,
          knowledgeRecordId: input.knowledgeRecordId,
          chunkIndex: i,
          purpose,
          textProjection: chunk,
          textProjectionHash: hash,
          language: input.language || null,
          tier,
          provider: runtime.provider,
          model: runtime.model,
          dimensions,
          vector,
          now,
        })

        created.push({
          id,
          knowledgeRecordId: input.knowledgeRecordId,
          chunkIndex: i,
          model: runtime.model,
          dimensions: vector.length,
          textProjectionHash: hash,
        })
      }

      return created
    })
  }

  private async isCurrentTenantVisibleRecord(
    db: Kysely<Database>,
    tenantId: string,
    knowledgeRecordId: string,
    userId: string
  ): Promise<boolean> {
    const record = await db
      .selectFrom('ai_knowledge_record as record')
      .select('record.id')
      .where('record.tenant_id', '=', tenantId)
      .where('record.id', '=', knowledgeRecordId)
      .where('record.is_current', '=', true)
      .where('record.invalidated_at', 'is', null)
      .where(tenantVisibleKnowledgeRecordSql('record', tenantId, userId))
      .executeTakeFirst()
    return Boolean(record)
  }

  async generateEmbeddingVector(
    runtime: KnowledgeEmbeddingRuntime,
    input: string
  ): Promise<number[] | null> {
    const tenantId = runtime.tenantId?.trim()
    if (!tenantId) throw new Error('Tenant context is required for embedding egress')
    const baseURL = (runtime.auth.baseURL || 'https://api.openai.com/v1').replace(/\/+$/, '')
    const endpoint = `${baseURL}/embeddings`
    const policy = await this.policyResolver.resolveForTenant(tenantId, endpoint)
    const requestBody = JSON.stringify({ model: runtime.model, input })
    const inputEstimate = conservativeTextTokenReservation(requestBody, 0)

    return this.accounting.execute({
      tenantId,
      servicePrincipal: 'knowledge-embedding',
      workload: 'knowledge.embedding',
      runtimeKey: `knowledge.embedding.${runtime.tier}`,
      lane: 'embedding',
      provider: runtime.provider,
      model: runtime.model,
      credentialId: runtime.auth.keyId,
      protocol: 'openai_embeddings',
      endpoint,
      itemCount: 1,
      timeoutMs: EMBEDDING_TIMEOUT_MS,
      reservationEstimate: {
        sku: 'input_tokens',
        unit: 'token',
        quantity: inputEstimate.quantity,
        complete: inputEstimate.complete,
      },
      execute: async (lifecycle) => {
        const response = await this.fetchProvider(
          endpoint,
          {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${runtime.auth.apiKey}`,
              'Content-Type': 'application/json',
            },
            body: requestBody,
            signal: AbortSignal.timeout(EMBEDDING_TIMEOUT_MS),
          },
          {
            tenantId,
            attemptId: lifecycle.attemptId,
            providerBudgetAdmission: lifecycle.providerBudgetAdmission,
            policy: policy ?? undefined,
            timeoutMs: EMBEDDING_TIMEOUT_MS,
          }
        )
        if (!response.ok) {
          throw new AccountedProviderCallError(
            'PROVIDER_HTTP_ERROR',
            `Embedding provider rejected the request with status ${response.status}.`,
            response.status
          )
        }

        let payload: LocalEmbeddingResponse
        try {
          payload = (await response.json()) as LocalEmbeddingResponse
        } catch {
          throw new AccountedProviderCallError(
            'PROVIDER_RESPONSE_INVALID',
            'Embedding provider returned invalid JSON.',
            response.status
          )
        }
        const vector = payload.data?.[0]?.embedding
        if (!vector?.length || vector.some((value) => !Number.isFinite(value))) {
          throw new AccountedProviderCallError(
            'PROVIDER_RESPONSE_INVALID',
            'Embedding provider returned an invalid vector.',
            response.status
          )
        }

        return {
          value: vector,
          response,
          usagePayload: payload,
          reportedModel: payload.model ?? null,
        }
      },
    } satisfies AccountedProviderExecution<number[]>)
  }

  async storeBatchEmbeddingForRecord(input: {
    tenantId: string
    knowledgeRecordId: string
    textProjection: string
    textProjectionHash?: string
    language?: string | null
    purpose?: 'retrieval' | 'clustering' | 'dedupe'
    tier?: 'primary' | 'detail'
    provider?: string
    model?: string
    dimensions?: number
    vector: number[]
  }): Promise<StoredKnowledgeEmbedding> {
    const now = new Date()
    const purpose = input.purpose ?? 'retrieval'
    const tier = input.tier ?? 'primary'
    const hash = input.textProjectionHash || sha256(input.textProjection)
    const provider = input.provider || 'openai'
    const model = input.model?.trim() || ''
    if (!model) {
      throw new Error('Embedding model is required to store a knowledge embedding')
    }
    const dimensions = input.dimensions || input.vector.length

    return this.db.transaction().execute(async (trx) => {
      await trx
        .updateTable('ai_knowledge_embedding')
        .set({ is_current: false })
        .where('tenant_id', '=', input.tenantId)
        .where('knowledge_record_id', '=', input.knowledgeRecordId)
        .where('embedding_purpose', '=', purpose)
        .where('embedding_tier', '=', tier)
        .execute()

      const id = await this.insertCurrentEmbedding(trx, {
        tenantId: input.tenantId,
        knowledgeRecordId: input.knowledgeRecordId,
        chunkIndex: 0,
        purpose,
        textProjection: input.textProjection,
        textProjectionHash: hash,
        language: input.language || null,
        tier,
        provider,
        model,
        dimensions,
        vector: input.vector,
        now,
      })

      return {
        id,
        knowledgeRecordId: input.knowledgeRecordId,
        chunkIndex: 0,
        model,
        dimensions,
        textProjectionHash: hash,
      }
    })
  }

  private async insertCurrentEmbedding(
    trx: Kysely<Database>,
    input: {
      tenantId: string
      knowledgeRecordId: string
      chunkIndex: number
      purpose: 'retrieval' | 'clustering' | 'dedupe'
      textProjection: string
      textProjectionHash: string
      language: string | null
      tier: 'primary' | 'detail'
      provider: string
      model: string
      dimensions: number
      vector: number[]
      now: Date
    }
  ): Promise<string> {
    const id = randomUUID()
    const vectorLiteral = `[${input.vector.join(',')}]`
    await sql`
      insert into ai_knowledge_embedding (
        id,
        tenant_id,
        knowledge_record_id,
        chunk_index,
        embedding_purpose,
        embedding_tier,
        text_projection,
        text_projection_hash,
        language,
        embedding_provider,
        embedding_model,
        embedding_dim,
        embedding,
        is_current,
        generated_at,
        created_at
      )
      values (
        ${id},
        ${input.tenantId},
        ${input.knowledgeRecordId},
        ${input.chunkIndex},
        ${input.purpose},
        ${input.tier},
        ${input.textProjection},
        ${input.textProjectionHash},
        ${input.language},
        ${input.provider},
        ${input.model},
        ${input.dimensions},
        ${sql`${vectorLiteral}::vector(${sql.raw(String(input.dimensions))})`},
        true,
        ${input.now},
        ${input.now}
      )
    `.execute(trx)
    return id
  }
}

let knowledgeEmbeddingServiceInstance: KnowledgeEmbeddingService | null = null

export function getKnowledgeEmbeddingService(): KnowledgeEmbeddingService {
  if (!knowledgeEmbeddingServiceInstance) {
    knowledgeEmbeddingServiceInstance = new KnowledgeEmbeddingService()
  }
  return knowledgeEmbeddingServiceInstance
}
