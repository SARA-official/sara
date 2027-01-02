import { afterEach, expect, it, vi } from 'vitest'
import { createRecordingKysely } from '../../tests/recording-kysely'
import { catchUpEmbeddings } from './EmbeddingCatchUp'

const resolve = vi.hoisted(() => vi.fn())
vi.mock('../../ai-runtime/ModelRuntimeAccessor', () => ({
  modelRuntimeAccessor: { resolveEmbedding: resolve },
  isEmbeddingRuntimeMissing: (error: Error) => error.message === 'EMBEDDING_PROVIDER_CREDENTIAL_MISSING',
}))
vi.mock('./PreparedSourceVisibility', () => ({
  availableEmbeddingSources: async (_db: unknown, _member: unknown, ids: string[]) => ids,
}))
vi.mock('./PreparedRetrievalPipelineService', () => ({
  PreparedRetrievalPipelineService: class {}, EMBEDDING_JOB_VERSION: 'embed',
}))
afterEach(() => { vi.unstubAllEnvs() })
it.each([['foss', true], ['foss', false], ['hosted', true], ['hosted', false]] as const)(
  'resumes only the member’s waiting reviews with a resolved runtime (%s, configured=%s)', async (mode, configured) => {
    vi.stubEnv('SARA_DEPLOYMENT_MODE', mode)
    const member = { tenantId: 'tenant', userId: 'owner', role: 'user', embeddingRuntime: null }
    if (configured) resolve.mockResolvedValueOnce({ provider: 'openai', model: 'embedding' })
    else resolve.mockRejectedValueOnce(new Error('EMBEDDING_PROVIDER_CREDENTIAL_MISSING'))
    const { db, queries } = createRecordingKysely(() => [{ units: [], ids: [], next: null }])
    await catchUpEmbeddings(db, member, undefined, () => true)
    const updates = queries.filter(q => q.sql.startsWith('update "prepared_job"'))
    if (!configured) return expect(updates).toHaveLength(0)
    expect(updates).toHaveLength(1)
    expect(updates[0]!.parameters).toEqual(expect.arrayContaining(['tenant', 'owner']))
    expect(updates[0]!.sql).toContain('missingEmbeddingKey')
    expect(updates[0]!.sql).toContain('requested_by_user_id')
  })
