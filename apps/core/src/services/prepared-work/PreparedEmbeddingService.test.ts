import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createRecordingKysely } from '../../tests/recording-kysely'
import { runWithDatabaseTenantContext } from '../DatabaseTenantContext'
import type { ProviderAttemptAccounting } from '../../ai-runtime/usage/ProviderAttemptAccounting'
import { PreparedEmbeddingService, type PreparedEmbeddingRuntime } from './PreparedEmbeddingService'

const { providerFetchMock, resolveEmbeddingMock, resolvePolicyMock, assertSourceMock, speakerGenerationMock, chunkGenerationMatchesMock } = vi.hoisted(() => ({
  providerFetchMock: vi.fn(), resolveEmbeddingMock: vi.fn(), resolvePolicyMock: vi.fn(), assertSourceMock: vi.fn(), speakerGenerationMock: vi.fn(), chunkGenerationMatchesMock: vi.fn(),
}))
vi.mock('../../ai-runtime/ModelRuntimeAccessor', () => ({
  modelRuntimeAccessor: { resolveEmbedding: resolveEmbeddingMock, resolveEndpointPolicy: resolvePolicyMock },
}))
vi.mock('./PreparedChunkService', () => ({ assertPreparedSourceCurrent: assertSourceMock, readPreparedEmailSpeakerGeneration: speakerGenerationMock, preparedChunkGenerationMatches: chunkGenerationMatchesMock }))

beforeEach(() => { vi.resetAllMocks(); resolvePolicyMock.mockResolvedValue(null) })

vi.mock('../providerEgress', () => ({ providerFetch: providerFetchMock }))

describe('PreparedEmbeddingService provider budget admission', () => {
  it('reserves a complete input-token estimate and forwards the one-use attempt admission', async () => {
    const runtime: PreparedEmbeddingRuntime = {
      provider: 'jina',
      model: 'jina-embeddings-v3',
      baseUrl: 'https://embedding.example/v1',
      apiKey: 'test-key',
      version: 1,
    }
    const attemptId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const providerBudgetAdmission = { kind: 'test-provider-budget-admission' }
    const accounting = {
      execute: vi.fn(
        async (attempt: any) =>
          (
            await attempt.execute({
              attemptId,
              tenantId: attempt.tenantId,
              providerBudgetAdmission,
            })
          ).value
      ),
    }
    const service = new PreparedEmbeddingService(
      {} as never,
      runtime,
      accounting as unknown as ProviderAttemptAccounting
    )
    providerFetchMock.mockResolvedValue(
      new Response(JSON.stringify({ data: [{ index: 0, embedding: [0.1, 0.2] }] }), {
        status: 200,
      })
    )

    await expect(
      service.embedQuery({ tenantId: 'tenant-a', query: 'budgeted query' })
    ).resolves.toMatchObject({
      vector: [0.1, 0.2],
      dimensions: 2,
    })

    const requestBody = JSON.stringify({ model: runtime.model, input: ['budgeted query'] })
    expect(accounting.execute).toHaveBeenCalledWith(
      expect.objectContaining({
        reservationEstimate: {
          sku: 'input_tokens',
          unit: 'token',
          quantity: BigInt(Buffer.byteLength(requestBody, 'utf8')),
          complete: true,
        },
      })
    )
    expect(providerFetchMock).toHaveBeenCalledWith(
      `${runtime.baseUrl}/embeddings`,
      expect.objectContaining({ body: requestBody }),
      expect.objectContaining({
        tenantId: 'tenant-a',
        attemptId,
        providerBudgetAdmission,
      })
    )
  })
})


describe('PreparedEmbeddingService shared runtime accessor', () => {
  const tenantId = '00000000-0000-4000-8000-000000000001'
  const actorId = '84485db2-0c69-411a-bb35-39eeb31349f1'
  const runtime = {
    provider: 'openai', model: 'text-embedding-3-small', baseUrl: 'https://api.openai.com/v1',
    apiKey: 'test-in-memory-only', credentialId: '11111111-1111-4111-8111-111111111111',
    actorUserId: actorId, endpointPolicy: null,
  }
  const makeAccounting = () => ({ execute: vi.fn(async (attempt: any) =>
    (await attempt.execute({ attemptId: 'test-attempt', tenantId,
      providerBudgetAdmission: { kind: 'test-admission' } })).value) })

  it('uses the shared query runtime and checks the current policy through the same accessor', async () => {
    const db = {} as never, accounting = makeAccounting()
    resolveEmbeddingMock.mockResolvedValue(runtime)
    providerFetchMock.mockResolvedValue(new Response(JSON.stringify({ data: [{ index: 0, embedding: [0.2, 0.3] }] })))

    await new PreparedEmbeddingService(db, undefined, accounting as never)
      .embedQuery({ tenantId, userId: actorId, query: 'meaning' })
    expect(resolveEmbeddingMock).toHaveBeenCalledWith({ db, tenantId, userId: actorId,
      runtimeKey: 'prepared.embedding.query', sourceType: 'prepared-retrieval', endpointPath: '/embeddings' })
    expect(resolvePolicyMock).toHaveBeenCalledWith({ db, tenantId, endpoint: 'https://api.openai.com/v1/embeddings' })
    expect(providerFetchMock).toHaveBeenCalledWith('https://api.openai.com/v1/embeddings',
      expect.objectContaining({ headers: expect.objectContaining({ Authorization: 'Bearer test-in-memory-only' }) }),
      expect.objectContaining({ tenantId, policy: undefined, providerBudgetAdmission: { kind: 'test-admission' } }))
  })

  it('passes an accessor-resolved endpoint policy to the existing egress authority', async () => {
    const policy = { id: 'policy-test', tenantId, scheme: 'https:', hostname: 'api.openai.com',
      port: '443', pathPrefix: '/v1', allowPrivateNetwork: false, forwardCredentials: true,
      expiresAt: '2100-01-01T00:00:00.000Z' }
    resolveEmbeddingMock.mockResolvedValue({ ...runtime, endpointPolicy: null })
    resolvePolicyMock.mockResolvedValue(policy)
    providerFetchMock.mockResolvedValue(new Response(JSON.stringify({ data: [{ index: 0, embedding: [0.2] }] })))
    await new PreparedEmbeddingService({} as never, undefined, makeAccounting() as never)
      .embedQuery({ tenantId, userId: actorId, query: 'meaning' })
    expect(providerFetchMock).toHaveBeenCalledWith(expect.any(String), expect.any(Object),
      expect.objectContaining({ policy }))
  })

  it('resolves chunk bindings using the current canonical source owner when no request actor exists', async () => {
    assertSourceMock.mockResolvedValue({ owner_user_id: actorId, creator_user_id: null })
    resolveEmbeddingMock.mockResolvedValue(runtime)
    const db = {} as never
    await new PreparedEmbeddingService(db).resolveRuntimeForObject({ tenantId,
      objectRefId: '22222222-2222-4222-8222-222222222222', sourceHash: 'source-current' })
    expect(resolveEmbeddingMock).toHaveBeenCalledWith({ db, tenantId, userId: actorId,
      runtimeKey: 'prepared.embedding.chunk', sourceType: 'prepared-retrieval', endpointPath: '/embeddings' })
    expect(providerFetchMock).not.toHaveBeenCalled()
  })

  it.each(['No valid embedding runtime binding for prepared.embedding.query.',
    'EMBEDDING_PROVIDER_CREDENTIAL_MISSING', 'EMBEDDING_PROVIDER_CREDENTIAL_CHANGED',
    'EMBEDDING_PROVIDER_ENDPOINT_UNAVAILABLE', 'POLICY_DENIED'])(
    'preserves the shared accessor failure %s without provider egress', async message => {
      resolveEmbeddingMock.mockRejectedValue(new Error(message))
      const accounting = makeAccounting()
      await expect(new PreparedEmbeddingService({} as never, undefined, accounting as never)
        .embedQuery({ tenantId, userId: actorId, query: 'meaning' })).rejects.toThrow(message)
      expect(accounting.execute).not.toHaveBeenCalled()
      expect(providerFetchMock).not.toHaveBeenCalled()
    })

  it('rejects a different tenant context before consulting the cache', async () => {
    await expect(runWithDatabaseTenantContext({ tenantId: 'different-tenant', userId: actorId }, () =>
      new PreparedEmbeddingService({} as never).embedQuery({ tenantId, userId: actorId, query: 'meaning' })))
      .rejects.toThrow('POLICY_TENANT_MISMATCH')
    expect(resolveEmbeddingMock).not.toHaveBeenCalled()
    expect(providerFetchMock).not.toHaveBeenCalled()
  })

  it('keeps explicit runtime overrides out of the cached accessor', async () => {
    providerFetchMock.mockResolvedValue(new Response(JSON.stringify({ data: [{ index: 0, embedding: [0.1] }] })))
    await new PreparedEmbeddingService({} as never, { provider: 'jina', model: 'local-model',
      baseUrl: 'http://127.0.0.1:38010', apiKey: 'test-local', version: 1 }, makeAccounting() as never)
      .embedQuery({ tenantId, query: 'local query' })
    expect(resolveEmbeddingMock).not.toHaveBeenCalled()
    expect(resolvePolicyMock).not.toHaveBeenCalled()
  })

  it('rechecks policy for each batch even when the runtime was already resolved', async () => {
    const service = new PreparedEmbeddingService({} as never, undefined, makeAccounting() as never)
    const policy = { id: 'previous-policy', tenantId, scheme: 'https:', hostname: 'api.openai.com',
      port: '443', pathPrefix: '/v1', allowPrivateNetwork: false, forwardCredentials: true,
      expiresAt: '2100-01-01T00:00:00.000Z' }
    resolvePolicyMock.mockResolvedValueOnce(policy).mockRejectedValueOnce(new Error('POLICY_DENIED'))
    providerFetchMock.mockResolvedValue(new Response(JSON.stringify({ data: [{ index: 0, embedding: [0.1] }] })))
    const send = () => (service as any).requestEmbeddings({ tenantId, runtime,
      values: ['batch'], signal: new AbortController().signal, itemCount: 1,
      workload: 'prepared.chunk_embedding', runtimeKey: 'prepared.embedding.chunk' })
    await send()
    await expect(send()).rejects.toThrow('POLICY_DENIED')
    expect(resolvePolicyMock).toHaveBeenCalledTimes(2)
    expect(providerFetchMock).toHaveBeenCalledTimes(1)
  })
})


describe('email speaker generation provider race', () => {
  it('rejects a changed speaker generation after provider return before any vector becomes ready', async () => {
    const tenantId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const actorId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    const objectRefId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
    assertSourceMock.mockResolvedValue({ object_type: 'email_message', object_id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
      owner_user_id: actorId, source_identity: 'native-email' })
    speakerGenerationMock.mockResolvedValue('generation-before')
    chunkGenerationMatchesMock.mockImplementation((_type, chunk, generation) => chunk.speaker_generation === generation)
    const fixture = createRecordingKysely((index) => fixture.queries[index].sql.includes('from "rag_chunk" as "chunk"')
      ? [{ id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', chunk_index: 0, chunk_text: 'Synthetischer Inhalt', chunk_hash: 'chunk-hash',
          token_count: 6, chunker: 'prepared-chunker.v3.email-speakers', speaker_generation: 'generation-before',
          native_source_identity: 'native-email', vector_hash: null, embedding_dim: null }] : [])
    providerFetchMock.mockImplementation(async () => {
      speakerGenerationMock.mockResolvedValue('generation-after')
      return new Response(JSON.stringify({ data: [{ index: 0, embedding: [0.1, 0.2] }] }))
    })
    const accounting = { execute: vi.fn(async (attempt: any) => (await attempt.execute({ attemptId: 'test-attempt',
      tenantId, providerBudgetAdmission: { kind: 'test-admission' } })).value) }
    const service = new PreparedEmbeddingService(fixture.db, { provider: 'jina', model: 'test-model',
      baseUrl: 'https://embed.invalid/v1', apiKey: 'synthetic', version: 1 }, accounting as never)
    await expect(runWithDatabaseTenantContext({ tenantId, userId: actorId }, () => service.prepare({
      tenantId, objectRefId, sourceHash: 'unchanged-legacy-source' }))).rejects.toThrow('STALE_EMAIL_SPEAKER_VIEW')
    expect(providerFetchMock).toHaveBeenCalledOnce()
    expect(fixture.queries.some((query) => query.sql.includes('INSERT INTO public.prepared_chunk_embedding'))).toBe(false)
  })
})
