import { describe, expect, it, vi } from 'vitest'
import { classifyDatabaseQuery } from '../../config/database-query-access'
import { resolveTenantConnection } from '../../db/connection'
import { runWithDatabaseTenantContext } from '../DatabaseTenantContext'
import {
  Kysely,
  DummyDriver,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  sql,
  type CompiledQuery,
} from 'kysely'
import {
  AtomicUnitConflictError,
  KyselyAtomicUnitPersistenceAdapter,
  AtomicUnitStore,
  TENANT_WORKSPACE_KEY,
  type AtomicUnitCandidateRecord,
  type AtomicUnitPersistenceAdapter,
  type AtomicUnitTransaction,
  type AtomicUnitHydratedAssertion,
  type KyselyAtomicUnitRuntimeReaders,
} from './AtomicUnitStore'

vi.mock('../../db/connection', () => ({ resolveTenantConnection: vi.fn() }))

const now = new Date('2026-07-12T12:00:00.000Z')
const hash = (character: string) => character.repeat(64)

function candidate(overrides: Partial<AtomicUnitCandidateRecord> = {}): AtomicUnitCandidateRecord {
  return {
    id: '10000000-0000-4000-8000-000000000001',
    tenantId: '20000000-0000-4000-8000-000000000001',
    workspaceKey: TENANT_WORKSPACE_KEY,
    schemaVersion: 1,
    status: 'pending',
    statusVersion: 0,
    producerIdempotencyKey: hash('1'),
    semanticFingerprint: hash('2'),
    canonicalMeaningHash: hash('3'),
    subject: {
      objectRefId: '30000000-0000-4000-8000-000000000001',
      objectType: 'initiative',
      objectId: 'initiative-1',
    },
    primaryScope: {
      objectRefId: '30000000-0000-4000-8000-000000000001',
      objectType: 'initiative',
      objectId: 'initiative-1',
    },
    unitType: 'observation',
    labelKey: 'initiative.observed_target_date',
    labelSchemaVersion: 1,
    valueType: 'date',
    value: { type: 'date', value: '2026-08-01' },
    qualifierSchemaVersion: 1,
    qualifiers: {},
    extractorKind: 'deterministic',
    extractorVersion: '1.0.0',
    supportProposal: 'supported',
    persistenceIntent: 'object_scoped',
    proposalReasonCode: 'TEST_FIXTURE',
    limitations: {},
    sensitivity: 'internal',
    inheritedPolicy: {},
    trustTier: 'source_explicit',
    sourceSetHash: hash('4'),
    evidenceSetHash: hash('5'),
    fingerprintContractVersion: 1,
    sources: [
      {
        object: {
          objectRefId: '40000000-0000-4000-8000-000000000001',
          objectType: 'email_message',
          objectId: 'message-1',
        },
        sourceVersion: 'v1',
        sourceHash: hash('6'),
        addressHash: hash('7'),
        role: 'origin',
        policyVersion: 3,
        sensitivity: 'internal',
        observedAt: now,
        policySnapshot: { policy_version: 3, no_ai_usage: false },
      },
    ],
    evidence: [],
    originFence: { originRunId: 'run-1', ownershipEpoch: 2 },
    expiresAt: new Date('2026-07-19T12:00:00.000Z'),
    sealedAt: now,
    createdAt: now,
    ...overrides,
  }
}

function adapter(transaction: Partial<AtomicUnitTransaction>): AtomicUnitPersistenceAdapter {
  return {
    transaction: async (work) => work(transaction as AtomicUnitTransaction),
    readCurrentContext: vi.fn(),
    listDependentUnitIds: vi.fn(),
    readSourcePolicy: vi.fn(),
  }
}

describe('AtomicUnitStore', () => {
  it('returns the existing candidate for an exact producer retry', async () => {
    const existing = candidate()
    const insertCandidate = vi.fn()
    const store = new AtomicUnitStore(
      adapter({
        getCandidateByProducerKey: vi.fn().mockResolvedValue(existing),
        insertCandidate,
      })
    )

    await expect(store.intakeCandidate(candidate())).resolves.toEqual(existing)
    expect(insertCandidate).not.toHaveBeenCalled()
  })

  it('fails closed when one producer key is reused with different meaning', async () => {
    const store = new AtomicUnitStore(
      adapter({
        getCandidateByProducerKey: vi.fn().mockResolvedValue(candidate()),
      })
    )

    await expect(store.intakeCandidate(candidate({ value: '2026-09-01' }))).rejects.toBeInstanceOf(
      AtomicUnitConflictError
    )
  })

  it('requires normalized source children at intake', async () => {
    const store = new AtomicUnitStore(adapter({}))
    await expect(
      store.intakeCandidate(
        candidate({
          sources: [{ ...candidate().sources[0], addressHash: '' }],
        })
      )
    ).rejects.toThrow('normalized source children')
  })
})

function recordingDatabase(
  enableSort = 'on',
  rowsFor: (query: CompiledQuery) => readonly Record<string, unknown>[] = () => []
) {
  const statements: string[] = []
  const queries: CompiledQuery[] = []
  const driver = new DummyDriver()
  const begin = vi.spyOn(driver, 'beginTransaction')
  const commit = vi.spyOn(driver, 'commitTransaction')
  const rollback = vi.spyOn(driver, 'rollbackTransaction')
  const acquire = vi.spyOn(driver, 'acquireConnection').mockImplementation(async () =>
    ({
      executeQuery: async (query: CompiledQuery) => {
        statements.push(query.sql)
        queries.push(query)
        if (query.sql.includes('current_setting')) return { rows: [{ value: enableSort }] }
        if (query.sql.startsWith('insert into "atomic_unit_evidence"')) return { rows: [{ id: 'evidence-1' }] }
        return { rows: [...rowsFor(query)], numAffectedRows: 1n }
      },
    }) as never)
  const db = new Kysely<any>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: (instance) => new PostgresIntrospector(instance),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })
  vi.mocked(resolveTenantConnection).mockReturnValue(db)
  return { db, statements, queries, acquire, begin, commit, rollback }
}

describe('KyselyAtomicUnitPersistenceAdapter transaction composition', () => {
  it.each([false, true])('reads the same context page with and without a caller transaction (NoAI=%s)', async (noAiUsage) => {
    const origin = candidate()
    const source = origin.sources[0]!
    const subjectId = origin.subject.objectRefId
    const scope = {
      tenant_id: origin.tenantId,
      workspace_key: origin.workspaceKey,
      subject_object_ref_id: subjectId,
      primary_scope_object_ref_id: subjectId,
    }
    const h = recordingDatabase('on', ({ sql }) => {
      if (sql.includes('/* atomic_unit_head_links_v2 */')) return [{ unit_id: origin.id }]
      if (sql.includes('/* atomic_unit_head_page_v2 */')) return [{
        ...scope, head_key_hash: hash('8'), exposure_state: 'active', head_version: 1,
        label_key: origin.labelKey, label_semantic_major_version: 1, cardinality_key: 'single',
        current_unit_id: origin.id, current_assessment_id: origin.id, updated_at: now,
      }]
      if (sql.includes('FROM public.atomic_unit\n')) return [{
        ...scope, id: origin.id, schema_version: 1, qualifier_schema_version: 1,
        unit_type: origin.unitType, label_key: origin.labelKey, label_schema_version: 1,
        value_type: origin.valueType, value_json: origin.value, qualifiers_json: origin.qualifiers,
        semantic_fingerprint: origin.semanticFingerprint, canonical_meaning_hash: origin.canonicalMeaningHash,
        fingerprint_contract_version: 1, observed_at: now, created_at: now, sensitivity: origin.sensitivity,
      }]
      if (sql.includes('FROM public.atomic_unit_assessment')) return [{
        ...scope, id: origin.id, unit_id: origin.id, created_at: now,
        source_set_hash: origin.sourceSetHash, evidence_set_hash: origin.evidenceSetHash,
      }]
      if (sql.includes('from "atomic_unit_derivation_source"')) return [{
        ...scope, unit_id: origin.id, source_object_ref_id: source.object.objectRefId,
        source_version: source.sourceVersion, source_hash: source.sourceHash, source_role: source.role,
        canonical_address_hash: source.addressHash, policy_snapshot_json: source.policySnapshot, observed_at: now,
      }]
      if (sql.includes('atomic_unit_resolve_object_ref_v1')) {
        return [origin.subject, source.object].map((object) => ({
          object_ref_id: object.objectRefId, object_type: object.objectType, object_id: object.objectId,
        }))
      }
      return []
    })
    const policyBatch: NonNullable<KyselyAtomicUnitRuntimeReaders['beginSourcePolicyBatch']> = ({ db }) => async () => {
      await sql`select 1 /* fixture source policy read */`.execute(db)
      return {
        exists: true, visible: true, noAiUsage, deleted: false,
        sourceVersion: source.sourceVersion, sourceHash: source.sourceHash, policyVersion: source.policyVersion,
      }
    }
    const beginSourcePolicyBatch = vi.fn(policyBatch)
    const readers = { beginSourcePolicyBatch, readSourcePolicy: vi.fn(), readOriginFence: vi.fn() }
    const query = { tenantId: origin.tenantId, workspaceKey: origin.workspaceKey, subjects: [origin.subject], limit: 1 }
    const page = await new KyselyAtomicUnitPersistenceAdapter(h.db, readers).readCurrentContextPage(query)
    expect(h.acquire).toHaveBeenCalledTimes(1)
    expect(h.begin).toHaveBeenCalledTimes(1)
    expect(h.begin).toHaveBeenCalledWith(expect.anything(), {
      accessMode: 'read only', isolationLevel: 'repeatable read',
    })
    expect(h.commit).toHaveBeenCalledTimes(1)
    expect(h.statements.at(-1)).toContain('/* fixture source policy read */')
    expect(beginSourcePolicyBatch.mock.calls[0]?.[0].db.isTransaction).toBe(true)
    const callerPage = await h.db.transaction().setAccessMode('read only').setIsolationLevel('repeatable read')
      .execute(async (transaction) => {
        const result = await new KyselyAtomicUnitPersistenceAdapter(transaction, readers).readCurrentContextPage(query)
        expect(beginSourcePolicyBatch.mock.calls[1]?.[0].db).toBe(transaction)
        return result
      })
    expect(h.acquire).toHaveBeenCalledTimes(2)
    expect(h.begin).toHaveBeenCalledTimes(2)
    expect(page).toEqual(callerPage)
    expect(page).toMatchObject({
      linkedScope: { unitIds: [origin.id], groupIds: [] }, exhausted: false, next: hash('8'),
      entries: noAiUsage
        ? [{ cursor: hash('8'), omissionReason: 'SOURCE_POLICY_FILTERED' }]
        : [{ cursor: hash('8'), row: { unit: { id: origin.id }, sources: [{ object: source.object }] } }],
    })
    await h.db.destroy()
  })

  it.each([[true, 1], [false, 2]])('reads the links once for two label groups of one start snapshot (registered=%s)', async (registered, reads) => {
    const { withRegisteredReadSnapshot } = await import('./snapshotReadOnce')
    const id = candidate().id
    const h = recordingDatabase('on', ({ sql }) => sql.includes('/* atomic_unit_head_links_v2 */') ? [{ unit_id: id, group_id: null }] : [])
    const query = { tenantId: candidate().tenantId, workspaceKey: TENANT_WORKSPACE_KEY, subjects: [candidate().subject], limit: 101 }
    const links = () => h.statements.filter(statement => statement.includes('/* atomic_unit_head_links_v2 */'))
    await h.db.transaction().execute(async trx => {
      const store = new KyselyAtomicUnitPersistenceAdapter(trx, { readSourcePolicy: vi.fn(), readOriginFence: vi.fn() })
      const read = async () => {
        const rules = await store.readCurrentContextPage({ ...query, labelKeys: ['chat.rule'] })
        const preferences = await store.readCurrentContextPage({ ...query, labelKeys: ['chat.preference'] })
        expect(preferences.linkedScope).toEqual(rules.linkedScope)
        expect(links()).toHaveLength(reads)
        // Another subject never receives the links of the first one.
        await store.readCurrentContextPage({ ...query, labelKeys: ['chat.rule'],
          subjects: [{ ...candidate().subject, objectRefId: '90000000-0000-4000-8000-000000000001' }] })
        expect(links()).toHaveLength(reads + 1)
      }
      await (registered ? withRegisteredReadSnapshot(trx, read) : read())
    })
    await h.db.destroy()
  })

  it('resolves links once across pages and confines planner settings to each owned transaction', async () => {
    const id = candidate().id
    const linkedScope = { unitIds: [id], groupIds: [id] }
    const h = recordingDatabase('on', (query) => query.sql.includes('/* atomic_unit_head_links_v2 */')
      ? [{ unit_id: id, group_id: id }] : [])
    const persistence = new KyselyAtomicUnitPersistenceAdapter(h.db, {
      readSourcePolicy: vi.fn(), readOriginFence: vi.fn(),
    })
    const query = { tenantId: candidate().tenantId, workspaceKey: TENANT_WORKSPACE_KEY,
      subjects: [candidate().subject], limit: 101 }
    const first = await persistence.readCurrentContextPage(query)
    const second = await persistence.readCurrentContextPage({ ...query, after: hash('8'), linkedScope: first.linkedScope })
    expect(first.linkedScope).toEqual(linkedScope)
    expect(second.linkedScope).toBe(first.linkedScope)
    expect(h.statements.filter(statement => statement.includes('/* atomic_unit_head_links_v2 */'))).toHaveLength(1)
    expect(h.begin).toHaveBeenCalledTimes(2)
    expect(h.commit).toHaveBeenCalledTimes(2)
    expect(h.statements.filter(statement => statement.includes('current_setting'))).toHaveLength(2)
    expect(h.statements.filter(statement => statement.includes("set_config('enable_sort', 'off', true)"))).toHaveLength(2)
    const heads = h.queries.filter(query => query.sql.includes('/* atomic_unit_head_page_v2 */'))
    expect(heads).toHaveLength(2)
    expect(heads[1]!.parameters).toContainEqual(Buffer.from(hash('8'), 'hex'))
    expect(heads[1]!.parameters.filter(value => value === first.linkedScope.unitIds)).toHaveLength(1)
    expect(heads[1]!.parameters.filter(value => value === first.linkedScope.groupIds)).toHaveLength(1)
    await h.db.destroy()
  })

  it.each(['on', 'off'])('restores enable_sort=%s before continuing an outer transaction', async (value) => {
    const h = recordingDatabase(value)
    await h.db.transaction().execute(async trx => {
      const persistence = new KyselyAtomicUnitPersistenceAdapter(trx, {
        readSourcePolicy: vi.fn(), readOriginFence: vi.fn(),
      })
      await persistence.readCurrentContextPage({ tenantId: candidate().tenantId,
        workspaceKey: TENANT_WORKSPACE_KEY, subjects: [candidate().subject], limit: 101,
        linkedScope: { unitIds: [], groupIds: [] } })
      expect(h.queries.at(-1)!.sql).toContain("set_config('enable_sort', $1, true)")
      expect(h.queries.at(-1)!.parameters).toEqual([value])
      expect(h.statements.map(statement => statement.includes('current_setting') ? 'previous'
        : statement.includes('/* atomic_unit_head_page_v2 */') ? 'page' : 'setting')).toEqual([
        'previous', 'setting', 'page', 'setting',
      ])
    })
    expect(h.begin).toHaveBeenCalledTimes(1)
    expect(h.commit).toHaveBeenCalledTimes(1)
    await h.db.destroy()
  })

  it.each([
    ['Original sentence with api_key=synthetic-quote-fixture', 'Original sentence with api_key=[redacted]'],
    ['Merk dir: Testdaten B05 Vera Quandt T1118 nutzt Brevo.', 'Merk dir: Testdaten B05 Vera Quandt T1118 nutzt Brevo.'],
  ])('writes the quote %s in candidate and promoted unit evidence without changing its address', async (quote, storedQuote) => {
    const h = recordingDatabase()
    const persistence = new KyselyAtomicUnitPersistenceAdapter(h.db, {
      readSourcePolicy: vi.fn(), readOriginFence: vi.fn(),
    })
    const origin = candidate()
    const evidence = { ...origin.sources[0]!, role: 'supporting', locatorType: 'whole_object',
      locator: { type: 'whole_object' }, visibilityScope: 'tenant', trustTier: 'source_explicit',
      quote }
    await runWithDatabaseTenantContext({ tenantId: origin.tenantId }, () => persistence.transaction(async transaction => {
      await transaction.insertCandidate({ ...origin, evidence: [evidence] })
      vi.spyOn(transaction, 'getUnit').mockResolvedValue({ ...origin } as never)
      await transaction.appendEvidence({ tenantId: origin.tenantId, workspaceKey: origin.workspaceKey,
        unitId: origin.id, evidence, operationId: '50000000-0000-4000-8000-000000000001', createdAt: now })
    }))
    for (const table of ['atomic_unit_candidate_evidence', 'atomic_unit_evidence']) {
      const query = h.queries.find(query => query.sql.startsWith(`insert into "${table}"`))!
      expect(query.sql).toContain('"quote_text"')
      expect(query.parameters).toContain(storedQuote)
      expect(query.parameters.some(value => Buffer.isBuffer(value) && value.equals(Buffer.from(evidence.addressHash, 'hex')))).toBe(true)
      if (quote !== storedQuote) expect(query.parameters).not.toContain(evidence.quote)
    }
    await h.db.destroy()
  })

  it('preserves standalone transaction ownership and both canonical SQL limits', async () => {
    const h = recordingDatabase()
    const adapter = new KyselyAtomicUnitPersistenceAdapter(h.db, {
      readSourcePolicy: vi.fn(),
      readOriginFence: vi.fn(),
    })
    const result = await runWithDatabaseTenantContext({ tenantId: candidate().tenantId }, () =>
      adapter.transaction(async () => 'done')
    )
    expect(result).toBe('done')
    expect(h.begin).toHaveBeenCalledTimes(1)
    expect(h.commit).toHaveBeenCalledTimes(1)
    expect(h.statements).toEqual([
      "set local lock_timeout = '250ms'",
      "set local statement_timeout = '1500ms'",
    ])
    await h.db.destroy()
  })

  it('uses the exact outer transaction for runtime readers and propagates rollback', async () => {
    const h = recordingDatabase()
    const readSourcePolicy = vi.fn().mockResolvedValue(undefined)
    const readOriginFence = vi.fn().mockResolvedValue(undefined)
    await expect(
      runWithDatabaseTenantContext({ tenantId: candidate().tenantId }, () => h.db.transaction().execute(async (trx) => {
        const adapter = new KyselyAtomicUnitPersistenceAdapter(trx, {
          readSourcePolicy,
          readOriginFence,
        })
        await adapter.transaction(async (transaction) => {
          await transaction.getSourcePolicy(
            candidate().tenantId,
            TENANT_WORKSPACE_KEY,
            candidate().sources[0]
          )
          await transaction.getOriginFence(candidate())
        })
        expect(readSourcePolicy.mock.calls[0][0].db).toBe(trx)
        expect(readOriginFence.mock.calls[0][0].db).toBe(trx)
        throw new Error('checkpoint rejected after intake')
      }))
    ).rejects.toThrow('checkpoint rejected after intake')
    expect(h.begin).toHaveBeenCalledTimes(1)
    expect(h.commit).not.toHaveBeenCalled()
    expect(h.rollback).toHaveBeenCalledTimes(1)
    // The caller's limits are read before the write's own and set back after it.
    expect(h.statements).toEqual([
      expect.stringContaining("current_setting('statement_timeout')"),
      "set local lock_timeout = '250ms'",
      "set local statement_timeout = '1500ms'",
      expect.stringContaining("set_config('statement_timeout'"),
    ])
    await h.db.destroy()
  })
})

describe('canonical persisted assertion lineage hydration', () => {
  it('retains more than 100 sources and binds equivalent admission revisions while rechecking the final source', async () => {
    const origin = candidate()
    const sources = Array.from({ length: 130 }, (_, index) => ({
      id: `source-row-${index}`,
      tenant_id: origin.tenantId,
      source_object_ref_id: `source-${index}`,
      source_version: '1',
      source_hash: hash('a'),
      canonical_address_hash: index.toString(16).padStart(64, '0'),
      consumption_role: 'origin',
      observed_at: now,
      sensitivity: 'internal',
      policy_snapshot_json: { policy_version: 1 },
    }))
    const driver = new DummyDriver()
    driver.acquireConnection = async () =>
      ({
        executeQuery: async (query: CompiledQuery) => {
          if (query.sql.includes('atomic_unit_resolve_object_ref_v1'))
            return {
              rows: [
                {
                  object_ref_id: query.parameters[1],
                  object_type: 'email_message',
                  object_id: query.parameters[1],
                },
              ],
            }
          if (query.sql.includes('"atomic_unit_assessment"'))
            return {
              rows: [
                {
                  id: origin.id,
                  unit_id: origin.id,
                  tenant_id: origin.tenantId,
                  workspace_key: origin.workspaceKey,
                  source_set_hash: hash('a'),
                  evidence_set_hash: hash('b'),
                  limitations_json: { items: [] },
                  created_at: now,
                },
              ],
            }
          if (query.sql.includes('"atomic_unit_derivation_source"')) {
            const after = query.parameters.find(value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value))
            const page = sources.filter(row => typeof after !== 'string' || row.canonical_address_hash > after)
            const limit = query.sql.includes('limit') ? Number(query.parameters.at(-1)) : page.length
            return { rows: page.slice(0, limit).map(row => ({
              ...row, __sara_keyset_cursor: JSON.stringify([row.canonical_address_hash, row.id]),
            })) }
          }
          if (query.sql.includes('"atomic_unit_evidence"')) return { rows: [] }
          if (query.sql.includes('public.atomic_unit_trash')) return { rows: [] }
          throw new Error(`Unexpected fixture query: ${query.sql}`)
        },
      }) as never
    const db = new Kysely<any>({
      dialect: {
        createAdapter: () => new PostgresAdapter(),
        createDriver: () => driver,
        createIntrospector: (instance) => new PostgresIntrospector(instance),
        createQueryCompiler: () => new PostgresQueryCompiler(),
      },
    })
    let revision = 'policy-1'
    let denyFinalSource = false
    vi.mocked(resolveTenantConnection).mockReturnValue(db)
    const readSourcePolicy = vi.fn().mockImplementation(async ({ source }) => ({
      exists: true,
      visible: !(denyFinalSource && source.object.objectId === 'source-129'),
      noAiUsage: false,
      deleted: false,
      sourceVersion: '1',
      sourceHash: hash('a'),
      policyVersion: 1,
      admissionPolicyRevision: revision,
      admissionPolicyHash: hash(revision === 'policy-1' ? 'c' : 'd'),
    }))
    const persistence = new KyselyAtomicUnitPersistenceAdapter(db, {
      readSourcePolicy,
      readOriginFence: vi.fn(),
    })
    // Exercise the real reader hydration boundary with a decoded unit and recording SQL driver.
    // This is unit evidence, not a PostgreSQL/RLS execution claim.
    const hydrate = (
      persistence as unknown as {
        hydrateReadableAssertion(
          input: unknown
        ): Promise<{ assertion?: AtomicUnitHydratedAssertion; omissionReason: string }>
      }
    ).hydrateReadableAssertion.bind(persistence)
    const read = () =>
      runWithDatabaseTenantContext({ tenantId: origin.tenantId }, () => hydrate({
        transaction: { getUnit: async () => ({ ...origin, schemaVersion: 1 }) },
        tenantId: origin.tenantId,
        workspaceKey: origin.workspaceKey,
        unitId: origin.id,
        policyCache: new Map(),
      }))
    const first = await read()
    expect(first.assertion?.sources).toHaveLength(130)
    expect(readSourcePolicy).toHaveBeenCalledTimes(130)
    revision = 'policy-2'
    const second = await read()
    expect(second.assertion?.sources).toEqual(first.assertion?.sources)
    expect(second.assertion?.authorizationSnapshotHash).not.toEqual(
      first.assertion?.authorizationSnapshotHash
    )
    denyFinalSource = true
    expect(await read()).toEqual({ omissionReason: 'SOURCE_POLICY_FILTERED' })
    expect(readSourcePolicy).toHaveBeenCalledTimes(390)
    await db.destroy()
  })
})


describe('read-local Atomic Unit batch hydration', () => {
  it('uses a fixed statement count for one or many units and keeps the authorized resolver', async () => {
    const queries: CompiledQuery[] = []
    const driver = new DummyDriver()
    driver.acquireConnection = async () => ({
      executeQuery: async (query: CompiledQuery) => {
        queries.push(query)
        if (query.sql.includes('atomic_unit_resolve_object_ref_v1')) return { rows: [{
          object_ref_id: 'ref-1', object_type: 'contact', object_id: 'contact-1',
        }] }
        if (query.sql.includes('atomic_unit_assessment')) return { rows: [
          { id: 'pinned', unit_id: 'unit-0', __sara_latest: false },
          { id: 'latest', unit_id: 'unit-0', __sara_latest: true },
        ] }
        if (query.sql.includes('atomic_unit_derivation_source')) return { rows: [
          { unit_id: 'unit-0', source_object_ref_id: 'ref-1', canonical_address_hash: 'a' },
          { unit_id: 'unit-0', source_object_ref_id: 'ref-1', canonical_address_hash: 'b' },
        ] }
        if (query.sql.includes('atomic_unit_trash')) return { rows: [{ unit_id: 'unit-1' }] }
        return { rows: [] }
      },
    }) as never
    const db = new Kysely<any>({ dialect: {
      createAdapter: () => new PostgresAdapter(), createDriver: () => driver,
      createIntrospector: (instance) => new PostgresIntrospector(instance),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    } })
    vi.mocked(resolveTenantConnection).mockReturnValue(db)
    const persistence = new KyselyAtomicUnitPersistenceAdapter(db, {
      readSourcePolicy: vi.fn(), readOriginFence: vi.fn(),
    })
    // Recording-driver evidence only; real row visibility is proved on the Demo copy.
    const read = (persistence as unknown as { readHydrationBatch(
      tenant: string, workspace: string, heads: Record<string, unknown>[], ids: string[]
    ): Promise<{
      assessments: ReadonlyMap<string, Record<string, unknown>>
      latestAssessments: ReadonlyMap<string, Record<string, unknown>>
      sources: ReadonlyMap<string, readonly Record<string, unknown>[]>
      trashed: ReadonlySet<string>
      getUnit(id: string): Promise<unknown>
      readRef(tenant: string, id: string): Promise<unknown>
    }> }).readHydrationBatch.bind(persistence)
    for (const count of [1, 100]) {
      queries.length = 0
      const ids = Array.from({ length: count }, (_, i) => `unit-${i}`)
      const batch = await runWithDatabaseTenantContext({ tenantId: 'tenant-1' }, () => read('tenant-1', 'workspace-1', [{
        current_unit_id: 'unit-0', current_assessment_id: 'pinned',
      }], ids))
      expect(queries).toHaveLength(6)
      expect(queries.filter(q => q.sql.includes('atomic_unit_resolve_object_ref_v1'))).toHaveLength(1)
      expect(queries.filter(q => q.sql.includes('ANY('))).toHaveLength(3)
      expect(queries.filter(q => q.sql.includes('"unit_id" in ('))).toHaveLength(2)
      expect(batch.assessments.get('pinned')?.unit_id).toBe('unit-0')
      expect(batch.latestAssessments.get('unit-0')?.id).toBe('latest')
      expect(batch.sources.get('unit-0')?.map(r => r.canonical_address_hash)).toEqual(['a', 'b'])
      expect(batch.trashed.has('unit-1')).toBe(true)
      expect(await batch.getUnit('hidden-by-rls')).toBeUndefined()
      expect(await batch.readRef('tenant-1', 'ref-1')).toEqual({
        objectRefId: 'ref-1', objectType: 'contact', objectId: 'contact-1',
      })
      await expect(batch.readRef('other-tenant', 'ref-1')).rejects.toThrow('object reference is unavailable')
      await expect(batch.readRef('tenant-1', 'hidden-ref')).rejects.toThrow('object reference is unavailable')
      expect(queries).toHaveLength(6)
    }
    await db.destroy()
  })
})

describe('current head query admission', () => {
  it('reuses even an empty linked scope across pages without a second link query', async () => {
    const { db, queries } = recordingDatabase()
    const persistence = new KyselyAtomicUnitPersistenceAdapter(db, { readSourcePolicy: vi.fn(), readOriginFence: vi.fn() })
    const source = candidate()
    const query = { tenantId: source.tenantId, workspaceKey: source.workspaceKey,
      subjects: [source.subject], limit: 101 }
    const first = await persistence.readCurrentContextPage(query)
    const second = await persistence.readCurrentContextPage({ ...query, after: hash('8'), linkedScope: first.linkedScope })
    expect(second.linkedScope).toBe(first.linkedScope)
    expect(queries.filter(query => query.sql.includes('/* atomic_unit_head_links_v2 */'))).toHaveLength(1)
    expect(queries).toHaveLength(9)
    const headQueries = queries.filter(query => query.sql.includes('/* atomic_unit_head_page_v2 */'))
    expect(headQueries).toHaveLength(2)
    expect(headQueries[1]!.parameters).toContainEqual(Buffer.from(hash('8'), 'hex'))
    expect(headQueries[1]!.sql).not.toContain('atomic_unit_object_link')
    await db.destroy()
  })

  it('retains every linked unit and contradiction group without a page limit', async () => {
    const { createRecordingKysely } = await import('../../tests/recording-kysely')
    const unitIds = Array.from({ length: 1001 }, (_, index) => `linked-unit-${index}`)
    const { db, queries } = createRecordingKysely(() => [
      ...unitIds.map(unit_id => ({ unit_id, group_id: null })),
      { unit_id: null, group_id: 'group-1' },
      { unit_id: null, group_id: 'group-1' },
      { unit_id: null, group_id: 'group-2' },
    ])
    vi.mocked(resolveTenantConnection).mockReturnValue(db)
    const persistence = new KyselyAtomicUnitPersistenceAdapter(db, { readSourcePolicy: vi.fn(), readOriginFence: vi.fn() })
    const source = candidate()
    expect(await persistence.readLinkedHeadScope({ tenantId: source.tenantId,
      workspaceKey: source.workspaceKey, subjects: [source.subject], limit: 1 })).toEqual({
      unitIds, groupIds: ['group-1', 'group-2'],
    })
    expect(queries).toHaveLength(1)
    expect(queries[0]!.sql).not.toMatch(/\blimit\b/i)
    expect(queries[0]!.parameters).toContain(source.tenantId)
    expect(queries[0]!.parameters).toContain(source.workspaceKey)
    expect(queries[0]!.parameters).toContainEqual([source.subject.objectRefId])
    await db.destroy()
  })

  it.each([false, true])(
    'keeps the marked selector conservative with exact-mail admission=%s',
    async (exactMail) => {
      const { db, queries } = recordingDatabase()
      const persistence = new KyselyAtomicUnitPersistenceAdapter(db, {
        readSourcePolicy: vi.fn(),
        readOriginFence: vi.fn(),
      })
      const source = candidate()
      await expect(
        persistence.readCurrentContextPage({
          tenantId: source.tenantId,
          workspaceKey: TENANT_WORKSPACE_KEY,
          subjects: [source.subject],
          exactUnitIds: [source.id],
          labelKeys: ['chat.stable_constraint'],
          limit: 101,
          after: hash('8'),
          scope: source.primaryScope,
          profileSelection: {
            profile: 'current',
            exposureStates: ['active', 'contested'],
            updatedSince: now,
            requiresEvidence: false,
          },
          ...(exactMail ? { exactMailSources: [] } : {}),
        })
      ).resolves.toEqual({ entries: [], exhausted: true, linkedScope: { unitIds: [], groupIds: [] }, next: null })
      expect(queries).toHaveLength(5)
      expect(queries[0]!.sql).toContain('/* atomic_unit_head_links_v2 */')
      expect(queries[0]!.sql).not.toMatch(/\blimit\b/i)
      const headQuery = queries.find(query => query.sql.includes('/* atomic_unit_head_page_v2 */'))!
      expect(classifyDatabaseQuery(headQuery)).toEqual({ readOnly: false, kind: 'opaque_select' })
      expect(headQuery.sql).toMatch(/order by "head_key_hash" asc nulls last limit \$\d+$/)
      expect(headQuery.sql).not.toMatch(/\bunion\b/i)
      expect(headQuery.parameters.at(-1)).toBe(102)
      expect(headQuery.parameters).toContain(source.tenantId)
      expect(headQuery.parameters).toContainEqual([source.subject.objectRefId])
      expect(headQuery.parameters.filter(value => Array.isArray(value) && value.includes(source.id))).toHaveLength(2)
      expect(headQuery.sql).toMatch(/atomic_unit_head\.current_unit_id = ANY\(/)
      await db.destroy()
    }
  )
})


describe('exact receipt history query', () => {
  it('narrows before history pagination while retaining tenant, subject and trash constraints', async () => {
    const { createRecordingKysely } = await import('../../tests/recording-kysely')
    const { db, queries } = createRecordingKysely(() => [])
    vi.mocked(resolveTenantConnection).mockReturnValue(db)
    const persistence = new KyselyAtomicUnitPersistenceAdapter(db, { readSourcePolicy: vi.fn(), readOriginFence: vi.fn() })
    const source = candidate()
    await persistence.readHistoricalContextPage({ tenantId: source.tenantId, workspaceKey: source.workspaceKey,
      subjects: [source.subject], exactUnitIds: [source.id], labelKeys: [source.labelKey], limit: 101 })
    expect(queries).toHaveLength(1)
    expect(queries[0]!.parameters).toContain(source.id)
    expect(queries[0]!.parameters).toContain(source.tenantId)
    expect(queries[0]!.sql).toContain('"atomic_unit"."id" in')
    expect(queries[0]!.sql).toContain('trash.unit_id=atomic_unit.id AND trash.deleted_at IS NOT NULL')
    expect(queries[0]!.sql).toContain('atomic_unit.subject_object_ref_id = ANY')
    expect(queries[0]!.sql).toMatch(/limit \$\d+$/)
    await db.destroy()
  })
})
