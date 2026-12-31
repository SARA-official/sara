import type { Kysely } from 'kysely'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { Database } from '../../config/database'
import type { EmailAtomicUnitExtractorPort } from './PreparedAtomicUnitEmailMaterializationPipelineService'

const pipelineConstructor = vi.hoisted(() => vi.fn())
const semanticExtractorConstructor = vi.hoisted(() => vi.fn())
const productionDependencies = vi.hoisted(() => ({ governed: true }))
const assessmentPrepare = vi.hoisted(() => vi.fn())
const assessmentSave = vi.hoisted(() => vi.fn())
const readCurrentFence = vi.hoisted(() => vi.fn())
const fenceMaterialization = vi.hoisted(() => vi.fn())

vi.mock('./EmailAssessmentInfoBridge', () => ({
  EmailAssessmentInfoBridge: class {
    constructor(readonly db: unknown, readonly options: unknown = {}) {}
    prepareSource = assessmentPrepare
    saveAndNotify = assessmentSave
  },
}))

vi.mock('./PreparedAtomicUnitEmailMaterializationPipelineService', () => ({
  sameGenerationFence: (current: unknown, claimed: unknown) => current === claimed,
  PreparedAtomicUnitEmailMaterializationPipelineService: class {
    constructor(options: unknown) {
      pipelineConstructor(options)
    }
  },
}))

vi.mock('./KyselyPreparedAtomicUnitEmailSourceRepository', () => ({
  KyselyPreparedAtomicUnitEmailSourceRepository: class { readCurrentFence = readCurrentFence },
}))

vi.mock('./KyselyPreparedAtomicUnitEmailExecutionRepository', () => ({
  KyselyPreparedAtomicUnitEmailExecutionRepository: class { fenceMaterialization = fenceMaterialization },
}))

vi.mock('./GovernedEmailAtomicUnitRuntime', () => ({
  GovernedEmailAtomicUnitRuntime: class {},
}))

vi.mock('./EmailAtomicUnitSemanticExtractor', () => ({
  EmailAtomicUnitSemanticExtractor: class {
    constructor(dependencies: unknown) {
      semanticExtractorConstructor(dependencies)
    }
  },
  createProductionEmailAtomicUnitSemanticExtractorDependencies: vi.fn(() => productionDependencies),
}))

vi.mock('./DeterministicEmailAttachmentExtractor', () => ({
  DeterministicEmailAttachmentExtractor: class {},
}))

vi.mock('../memory/ObjectIdentityResolverService', () => ({
  ObjectIdentityResolverService: class {},
}))

vi.mock('../semantic-memory/sources/EmailContactAttributionService', () => ({
  EmailContactAttributionService: class {},
}))

import {
  createPreparedAtomicUnitEmailProductionPipeline,
  createPreparedAtomicUnitEmailProductionPipelineForDeterministicTest,
  unavailableProductionEmailAtomicUnitExtractor,
} from './PreparedAtomicUnitEmailProductionFactory'

const database = {} as Kysely<Database>

describe('Prepared Atomic Unit email production factory', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('composes the governed default-off production extractor', async () => {
    createPreparedAtomicUnitEmailProductionPipeline(database)

    expect(pipelineConstructor).toHaveBeenCalledOnce()
    expect(semanticExtractorConstructor).toHaveBeenCalledWith(productionDependencies)
    expect(pipelineConstructor).toHaveBeenCalledWith(
      expect.objectContaining({ extractor: expect.any(Object) })
    )
  })

  it('keeps the legacy unavailable port fail-closed for explicit callers', async () => {
    await expect(
      unavailableProductionEmailAtomicUnitExtractor.preflight({} as never)
    ).resolves.toEqual({
      available: false,
      code: 'EMAIL_EXTRACTION_CAPABILITY_UNAVAILABLE',
    })
    await expect(
      unavailableProductionEmailAtomicUnitExtractor.extract({} as never)
    ).rejects.toThrow('EMAIL_EXTRACTION_CAPABILITY_UNAVAILABLE')
  })

  it('rejects deterministic extractor injection outside tests before composing dependencies', () => {
    vi.stubEnv('NODE_ENV', 'production')
    const deterministicExtractor = {} as EmailAtomicUnitExtractorPort

    expect(() =>
      createPreparedAtomicUnitEmailProductionPipelineForDeterministicTest(
        database,
        deterministicExtractor
      )
    ).toThrow('EMAIL_DETERMINISTIC_EXTRACTOR_INJECTION_TEST_ONLY')
    expect(pipelineConstructor).not.toHaveBeenCalled()
  })

  it('allows an explicit deterministic extractor only in the test environment', () => {
    vi.stubEnv('NODE_ENV', 'test')
    const deterministicExtractor = {
      preflight: vi.fn(),
      extract: vi.fn(),
    } as unknown as EmailAtomicUnitExtractorPort

    createPreparedAtomicUnitEmailProductionPipelineForDeterministicTest(
      database,
      deterministicExtractor
    )

    expect(pipelineConstructor).toHaveBeenCalledWith(
      expect.objectContaining({ extractor: deterministicExtractor })
    )
  })


  it('commits assessment independently of candidate rollback and rejects a withdrawn source', async () => {
    const order: string[] = []
    const generation = { deleted: false, noAiUsage: false }
    const claim = { tenantId: 'tenant', preparedJobId: 'job', sourceGeneration: generation }
    assessmentPrepare.mockImplementation(async () => { order.push('eligibility'); return { identity: 'source', source: {} } })
    assessmentSave.mockImplementation(async () => { order.push('assessment'); return { status: 'complete' } })
    readCurrentFence.mockResolvedValue({ admitted: true, generation })
    fenceMaterialization.mockImplementation(async () => { order.push('fence') })
    const trx = { isTransaction: true } as Kysely<Database>
    const root: any = { isTransaction: false,
      transaction: () => ({ setIsolationLevel: () => ({ execute: async (run: any) => {
        order.push('begin')
        try { const result = await run(trx); order.push('commit'); return result }
        catch (error) { order.push('rollback'); throw error }
      } }) }) }
    createPreparedAtomicUnitEmailProductionPipeline(root)
    const deps = pipelineConstructor.mock.calls[0][0]
    await deps.emailAssessment.saveAndNotify({ claim, assessment: { status: 'unavailable' } })
    await expect(deps.materializationTransaction(async () => {
      order.push('candidate'); throw new Error('candidate rejected')
    }, claim)).rejects.toThrow('candidate rejected')
    expect(order).toEqual(['eligibility', 'begin', 'fence', 'assessment', 'commit', 'begin', 'fence', 'candidate', 'rollback'])
    readCurrentFence.mockResolvedValue({ admitted: false, generation })
    await expect(deps.emailAssessment.saveAndNotify({ claim, assessment: {} })).rejects.toThrow('EMAIL_ASSESSMENT_SOURCE_FENCE_REJECTED')
    expect(assessmentSave).toHaveBeenCalledOnce()
  })

  it('dispatches mail effects only after commit and discards them on candidate rollback', async () => {
    const order: string[] = []
    assessmentSave.mockImplementation(async function(this: { options: { afterCommit: (effect: () => Promise<void>) => void } }) {
      this.options.afterCommit(async () => { order.push('mail-dispatch') })
      return { status: 'complete' }
    })
    const trx = { isTransaction: true } as Kysely<Database>
    const root: any = { isTransaction: false,
      transaction: () => ({ setIsolationLevel: () => ({ execute: async (run: any) => {
        try { const result = await run(trx); order.push('commit'); return result }
        catch (error) { order.push('rollback'); throw error }
      } }) }) }
    createPreparedAtomicUnitEmailProductionPipeline(root)
    const deps = pipelineConstructor.mock.calls[0][0]
    const scope = { tenantId: 'tenant', preparedJobId: 'job' }
    await expect(deps.materializationTransaction(async (txDeps: any) => {
      await txDeps.emailAssessment.saveAndNotify({})
      throw new Error('reject candidate')
    }, scope)).rejects.toThrow('reject candidate')
    expect(order).toEqual(['rollback'])
    await deps.materializationTransaction(async (txDeps: any) => {
      await txDeps.emailAssessment.saveAndNotify({})
      expect(order).toEqual(['rollback'])
      return { processedUnitCount: 0 }
    }, scope)
    expect(order).toEqual(['rollback', 'commit', 'mail-dispatch'])
  })

  it('retries candidate writes with the same provider result and exact lease fence', async () => {
    const order: string[] = []
    let snapshot = 0
    assessmentPrepare.mockImplementation(async () => {
      order.push('eligibility')
      return { identity: 'bound-claim', source: { revision: ++snapshot } }
    })
    fenceMaterialization.mockImplementation(async () => { order.push('fence') })
    const trx = { isTransaction: true } as Kysely<Database>
    const root: any = {
      isTransaction: false,
      transaction: () => ({ setIsolationLevel: () => ({ execute: async (run: (db: Kysely<Database>) => unknown) => {
        order.push('begin')
        try { const result = await run(trx); order.push('commit'); return result }
        catch (error) { order.push('rollback'); throw error }
      } }) }),
      selectFrom: () => {
        const q: any = { select: () => q, where: () => q, executeTakeFirst: async () => ({ id: 'live-lease' }) }
        return q
      },
    }
    createPreparedAtomicUnitEmailProductionPipeline(root)
    const deps = pipelineConstructor.mock.calls[0][0]
    const claim = { tenantId: 'tenant', preparedJobId: 'job', sourceGeneration: {} }
    const run = vi.fn(async (scoped: any) => {
      order.push('write')
      expect(scoped.emailAssessment.db).toBe(trx)

      if (run.mock.calls.length === 1) throw Object.assign(new Error('serialization'), { code: '40001' })
      return { preparedJobId: 'job', processedUnitCount: 0 }
    })
    await deps.materializationTransaction(run, { tenantId: 'tenant', preparedJobId: 'job', workerId: 'worker', leaseGeneration: 1 })
    expect(assessmentPrepare).not.toHaveBeenCalled()
    expect(order).toEqual(['begin', 'fence', 'write', 'rollback', 'begin', 'fence', 'write', 'commit'])
  })
})
