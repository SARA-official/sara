import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
  type Selectable,
} from 'kysely'
import { describe, expect, it, vi } from 'vitest'
import type { Database, ObjectRefTable } from '../../config/database'
import { env } from '../../config/env'
import { PreparedWorkLedgerService } from '../prepared-work/PreparedWorkLedgerService'
import { PreparedMetadataRecipeService } from './PreparedMetadataRecipeService'

const TENANT = '11111111-1111-4111-8111-111111111111'
const REF = '22222222-2222-4222-8222-222222222222'
const RECIPE = '33333333-3333-4333-8333-333333333333'
const SOURCE = '44444444-4444-4444-8444-444444444444'
const FAILED = '55555555-5555-4555-8555-555555555555'
const objectRef = {
  id: REF,
  tenant_id: TENANT,
  workspace_id: null,
  object_type: 'email_message',
  object_id: '66666666-6666-4666-8666-666666666666',
  source_hash: 'mail-hash',
} as Selectable<ObjectRefTable>

// Compile the real service queries; only database results and the ledger boundary are stubbed.
function fixture(hasFailedPredecessor: boolean, predecessor?: {
  status: string; error?: { code: string }; skip_reason?: string; bridgeStatus: string
}) {
  const statements: CompiledQuery[] = []
  let inserted = false
  let linked = false
  const driver = new DummyDriver()
  driver.acquireConnection = async () => ({
    executeQuery: async (query: CompiledQuery) => {
      statements.push(query)
      let rows: unknown[] = []
      if (query.sql.startsWith('select') && query.sql.includes('"object_enrichment_recipe"')) {
        rows = [{ id: RECIPE, recipe_key: 'metadata', version: 1, prompt_layer: 'deterministic',
          model_profile_key: null, feature_flag: null }]
      } else if (query.sql.includes('as "failed"')) {
        rows = hasFailedPredecessor ? [{ id: FAILED }] : []
      } else if (query.sql.startsWith('select') && query.sql.includes('from "prepared_job"')) {
        rows = predecessor && ['skipped', 'cancelled', 'permanent_error'].includes(predecessor.bridgeStatus)
          ? [{ id: 'bridge-old' }] : []
      } else if (query.sql.startsWith('select')) {
        rows = predecessor && query.parameters.includes(hash)
          ? [{ id: FAILED, ...predecessor, prepared_job_id: 'bridge-old',
            max_attempts: 3, run_after: new Date(0) }]
          : inserted ? [{ id: SOURCE, status: 'pending', prepared_job_id: linked ? 'bridge-new' : null,
            max_attempts: env.HEARTBEAT_OBJECT_ENRICH_MAX_ATTEMPTS, run_after: new Date(0) }] : []
      } else if (query.sql.startsWith('insert')) {
        inserted = true
        rows = [{ id: SOURCE }]
      } else if (query.sql.startsWith('update')) {
        linked = true
      }
      return { rows }
    },
    // eslint-disable-next-line require-yield
    streamQuery: async function* () { throw new Error('Streaming is not used') },
  }) as never
  const db = new Kysely<Database>({ dialect: {
    createAdapter: () => new PostgresAdapter(),
    createDriver: () => driver,
    createIntrospector: instance => new PostgresIntrospector(instance),
    createQueryCompiler: () => new PostgresQueryCompiler(),
  } })
  const ledger = new PreparedWorkLedgerService(db)
  const service = new PreparedMetadataRecipeService(db, ledger)
  const hash = service.buildInputHash({ objectRef, recipeKey: 'metadata', recipeVersion: 1 })
  const originalKey = `prepared:object-enrich:${REF}:${hash}`
  const owners = new Map<string, string>(hasFailedPredecessor ? [[originalKey, FAILED]] : [])
  const ensure = vi.spyOn(ledger, 'ensure').mockImplementation(async input => {
    const owner = owners.get(input.idempotencyKey)
    if (owner && owner !== input.sourceJobId) throw new Error('PREPARED_WORK_IDEMPOTENCY_CONFLICT')
    owners.set(input.idempotencyKey, input.sourceJobId)
    return { id: 'bridge-new' } as Awaited<ReturnType<PreparedWorkLedgerService['ensure']>>
  })
  return { db, service, statements, ensure, originalKey, hash, owners }
}

describe('PreparedMetadataRecipeService failed-source bridge replacement (/ F8)', () => {
  it.each([true, false])('enqueues and rechecks a source with failed predecessor = %s', async hasFailedPredecessor => {
    const f = fixture(hasFailedPredecessor)
    try {
      const input = { tenantId: TENANT, objectRef, recipeKey: 'metadata' }
      const first = await f.service.enqueueRecipeJob(input)
      const repeated = await f.service.enqueueRecipeJob({ ...input, ensureCurrentBridge: true })
      expect(first).toMatchObject({ created: true, jobId: SOURCE, preparedJobId: 'bridge-new' })
      expect(repeated).toMatchObject({ created: false, jobId: SOURCE, preparedJobId: 'bridge-new' })
      const expectedKey = hasFailedPredecessor ? `${f.originalKey}:after-failed:${SOURCE}` : f.originalKey
      expect(f.ensure).toHaveBeenCalledTimes(2)
      for (const [envelope] of f.ensure.mock.calls) {
        expect(envelope).toMatchObject({ tenantId: TENANT, sourceJobId: SOURCE,
          idempotencyKey: expectedKey, maxAttempts: env.HEARTBEAT_OBJECT_ENRICH_MAX_ATTEMPTS })
      }
      if (hasFailedPredecessor) expect(f.owners.get(f.originalKey)).toBe(FAILED)
      expect(f.statements.filter(q => q.sql.startsWith('insert'))).toHaveLength(1)
      for (const query of f.statements.filter(q => q.sql.startsWith('update'))) {
        expect(query.parameters).toContain(SOURCE)
        expect(query.parameters).not.toContain(FAILED)
        expect(query.sql).not.toContain('"status" =')
        expect(query.sql).not.toContain('"max_attempts" =')
      }
      for (const query of f.statements.filter(q => q.sql.includes('as "failed"'))) {
        expect(query.sql).toContain('"source"."tenant_id" = "failed"."tenant_id"')
        expect(query.sql).toContain('"failed"."created_at" < "source"."created_at"')
        expect(query.sql).toContain('"failed"."tenant_id" =')
        expect(query.sql).toContain('"failed"."object_ref_id" =')
        expect(query.sql).toContain('"failed"."recipe_id" =')
        expect(query.sql).toContain('"failed"."input_hash" =')
        expect(query.sql).toContain('"failed"."status" =')
        expect(query.parameters).toEqual([SOURCE, TENANT, REF, RECIPE, f.hash, 'failed'])
      }
    } finally {
      await f.db.destroy()
    }
  })
})

describe('PreparedMetadataRecipeService retired-source replacement (/ F9)', () => {
  it.each(['skipped', 'cancelled', 'permanent_error'])(
    'replaces retired metadata with a %s bridge and reuses its replacement', async bridgeStatus => {
      const f = fixture(false, { status: 'skipped', error: { code: 'OBSOLETE_WORK_RETIRED' }, bridgeStatus })
      try {
        const input = { tenantId: TENANT, objectRef, recipeKey: 'metadata', ensureCurrentBridge: true }
        const first = await f.service.enqueueRecipeJob(input)
        const repeated = await f.service.enqueueRecipeJob(input)
        const refreshKey = `after-retired:${FAILED}`
        const replacementHash = f.service.buildInputHash({ objectRef, recipeKey: 'metadata',
          recipeVersion: 1, refreshKey })
        expect(first).toMatchObject({ created: true, jobId: SOURCE, inputHash: replacementHash })
        expect(repeated).toMatchObject({ created: false, jobId: SOURCE, inputHash: replacementHash })
        expect(f.statements.filter(q => q.sql.startsWith('insert'))).toHaveLength(1)
        const insert = f.statements.find(q => q.sql.startsWith('insert'))!
        expect(insert.parameters).toContain(replacementHash)
        expect(insert.parameters.some(value => typeof value === 'string' &&
          value.includes(`"refresh_key":"${refreshKey}"`))).toBe(true)
        for (const [envelope] of f.ensure.mock.calls) expect(envelope).toMatchObject({
          sourceJobId: SOURCE, idempotencyKey: `prepared:object-enrich:${REF}:${replacementHash}`,
          maxAttempts: env.HEARTBEAT_OBJECT_ENRICH_MAX_ATTEMPTS,
        })
        for (const query of f.statements.filter(q => q.sql.includes('from "prepared_job"'))) {
          expect(query.sql).toContain('"tenant_id" =')
          expect(query.parameters).toEqual([TENANT, 'bridge-old', 'skipped', 'cancelled', 'permanent_error'])
        }
        for (const query of f.statements.filter(q => q.sql.startsWith('update'))) {
          expect(query.parameters).toContain(SOURCE)
          expect(query.parameters).not.toContain(FAILED)
        }
      } finally { await f.db.destroy() }
    }
  )

  it.each([
    { status: 'skipped', skip_reason: 'PREPARED_OBJECTS_LIGHT_LLM_ENABLED=false', bridgeStatus: 'skipped' },
    { status: 'completed', bridgeStatus: 'completed' },
    { status: 'skipped', error: { code: 'OBSOLETE_WORK_RETIRED' }, bridgeStatus: 'running' },
  ])('reuses completed, disabled or still-running preparation: %j', async predecessor => {
    const f = fixture(false, predecessor)
    try {
      const result = await f.service.enqueueRecipeJob({ tenantId: TENANT, objectRef,
        recipeKey: 'metadata', ensureCurrentBridge: true })
      expect(result).toMatchObject({ created: false, jobId: FAILED, inputHash: f.hash })
      expect(f.statements.filter(q => q.sql.startsWith('insert'))).toHaveLength(0)
    } finally { await f.db.destroy() }
  })

  it('keeps retired work when current bridge recovery was not requested', async () => {
    const f = fixture(false, { status: 'skipped', error: { code: 'OBSOLETE_WORK_RETIRED' },
      bridgeStatus: 'permanent_error' })
    try {
      const result = await f.service.enqueueRecipeJob({ tenantId: TENANT, objectRef, recipeKey: 'metadata' })
      expect(result).toMatchObject({ created: false, jobId: FAILED, inputHash: f.hash, preparedJobId: 'bridge-old' })
      expect(f.ensure).not.toHaveBeenCalled()
      expect(f.statements.filter(q => q.sql.startsWith('insert'))).toHaveLength(0)
    } finally { await f.db.destroy() }
  })
})
