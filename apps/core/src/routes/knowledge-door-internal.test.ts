import { randomBytes, randomUUID } from 'node:crypto'
import { Writable } from 'node:stream'
import Fastify, { type FastifyInstance } from 'fastify'
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Database } from '../config/database'
import { AuthError, verifyToken } from '../middleware/auth'
import { TenantAccessError, tenantAccessService, type GuestFacts } from '../services/TenantAccessService'
import { getDatabaseTenantContext } from '../services/DatabaseTenantContext'
import { createAtomicUnitFingerprintRuntime } from '../services/atomic-units/AtomicUnitRuntimeFactory'
import { KyselyAtomicUnitPersistenceAdapter, TENANT_WORKSPACE_KEY, type AtomicUnitCandidateRecord, type AtomicUnitMaterializationResult, type AtomicUnitRecord, type AtomicUnitTransaction } from '../services/atomic-units/AtomicUnitStore'
import { knowledgeDoorObjectId } from '../services/atomic-units/KnowledgeDoorService'
import { externalTurn, plannerQuestionTurn } from '../services/chat/ExternalTurnEntryService'
import { KnowledgeReadAdapter, type KnowledgeWorkspaceReadInput } from '../services/read-adapters/KnowledgeReadAdapter'
import type { KnowledgeAtomicReadResult } from '../services/read-adapters/KnowledgeAtomicReadGateway'
import { createDefaultReadAdapterRegistry, type ReadAdapterRegistry } from '../services/read-adapters/ReadAdapterRegistry'
import { knowledgeDoorInternalRoutes } from './knowledge-door-internal'

const { database, getRouteDatabase, readDev } = vi.hoisted(() => ({
  database: { selectFrom: vi.fn() }, getRouteDatabase: vi.fn(), readDev: vi.fn(),
}))
vi.mock('../config/database', () => ({ getDatabase: getRouteDatabase }))
vi.mock('../middleware/auth', async (importOriginal) => ({
  ...await importOriginal<typeof import('../middleware/auth')>(),
  verifyToken: vi.fn(),
}))
vi.mock('../services/chat/ExternalTurnEntryService', () => ({ externalTurn: vi.fn(), plannerQuestionTurn: vi.fn() }))
vi.mock('../services/chat/ExternalJudgmentService', () => ({
  externalPassRequest: vi.fn(), externalPassCommit: vi.fn(), externalPassPending: vi.fn(),
}))
vi.mock('../services/chat/ExternalBlockService', () => ({ externalBlock: vi.fn() }))
vi.mock('../services/read-adapters/KnowledgeAtomicReadGateway', () => ({
  KnowledgeAtomicReadGateway: class { read = readDev },
}))
vi.mock('../services/read-adapters/ReadAdapterRegistry', async (importOriginal) => ({
  ...await importOriginal<typeof import('../services/read-adapters/ReadAdapterRegistry')>(),
  createDefaultReadAdapterRegistry: vi.fn(),
}))

const TENANT = '10000000-0000-4000-8000-000000000001'
const FOREIGN_TENANT = '10000000-0000-4000-8000-000000000002'
const SERVICE_ACTOR = '20000000-0000-4000-8000-000000000001'
const OWNER = '20000000-0000-4000-8000-000000000002'
const SESSION = '30000000-0000-4000-8000-000000000001'
const SERVICE_TOKEN = randomBytes(32).toString('base64url')
const PLANNER_TOKEN = randomBytes(32).toString('base64url')
const DELEGATE_TOKEN = 'fixture-delegate-credential'
const QUESTION = 'TEST Pipedrive'
const OWNER_INPUT = {
  schema: 'sara.knowledge-door.search.v1',
  category: 'owner',
  question: QUESTION,
  access_token: DELEGATE_TOKEN,
}
const READER_INPUT: KnowledgeWorkspaceReadInput = {
  tenantId: TENANT, userId: OWNER, domain: 'knowledge', readMode: 'search',
  answerContract: 'verify', question: QUESTION, count: 3,
}

type Row = Record<string, string>
let app: FastifyInstance
let logs: string[]
let memberships: Row[]
let registrations: Row[]
let page: KnowledgeAtomicReadResult
let adapter: KnowledgeReadAdapter
const readAtomic = vi.fn(async () => page)

function search(payload: Record<string, unknown> | string, authorized = true) {
  return app.inject({
    method: 'POST', url: '/internal/knowledge/v1/search', remoteAddress: '127.0.0.1',
    headers: {
      'content-type': 'application/json',
      ...(authorized ? { authorization: `Bearer ${SERVICE_TOKEN}` } : {}),
    },
    payload,
  })
}

beforeEach(async () => {
  vi.clearAllMocks()
  readDev.mockReset()
  getRouteDatabase.mockReturnValue(database)
  vi.stubEnv('SARA_KNOWLEDGE_DOOR_TOKEN', SERVICE_TOKEN)
  vi.stubEnv('SARA_PLANNER_QUESTION_TOKEN', PLANNER_TOKEN)
  vi.stubEnv('SARA_KNOWLEDGE_DOOR_ACTOR_USER_ID', SERVICE_ACTOR)
  vi.stubEnv('SARA_TURN_ENTRY_OWNER_USER_ID', OWNER)
  vi.mocked(verifyToken).mockResolvedValue({ id: OWNER, email: '', session_id: SESSION })
  memberships = [
    { tenant_id: TENANT, user_id: SERVICE_ACTOR, role: 'user' },
    { tenant_id: TENANT, user_id: OWNER, role: 'admin' },
  ]
  registrations = [{ tenant_id: TENANT, user_id: OWNER, session_id: SESSION }]
  database.selectFrom.mockImplementation((table: string) => {
    let rows = table === 'user_roles' ? memberships : registrations
    const query = {
      select: () => query,
      orderBy: () => query,
      where: (field: string, operator: string, value: string | string[]) => {
        rows = rows.filter(row => operator === 'in' ? value.includes(row[field]!) : row[field] === value)
        return query
      },
      execute: async () => rows,
      executeTakeFirst: async () => rows[0],
    }
    return query
  })
  page = {
    records: Array.from({ length: 8 }, (_, index) => ({
      ref: `atomic_unit:test-${index}`,
      value: { type: 'string', value: 'TEST Pipedrive evidence. '.repeat(400) },
      sources: [{ source_ref: `email_message:test-${index}`, quote: 'TEST source' }],
    })),
    revision: 'admitted-source-v1', examinedCount: 8, omittedCount: 0,
    participation: { considered: 0, without_units: 0, unresolved: 0 },
  }
  adapter = new KnowledgeReadAdapter({ read: vi.fn() }, { list: vi.fn() }, { atomic: { read: readAtomic } })
  vi.mocked(createDefaultReadAdapterRegistry).mockReturnValue({ knowledge: adapter } as ReadAdapterRegistry)
  logs = []
  app = Fastify({ logger: { stream: new Writable({
    write(chunk, _encoding, done) { logs.push(String(chunk)); done() },
  }) } })
  await app.register(knowledgeDoorInternalRoutes)
})

afterEach(async () => {
  await app.close()
  vi.unstubAllEnvs()
})

describe('knowledge door decision writes', () => {
  const observedAt = '2026-01-02T10:00:00Z'
  const validFrom = '2026-01-02T10:00:00+02:00'
  const validUntil = '2026-01-02T09:00:00Z'
  const unitRows = new Map<string, Record<string, unknown>>()
  const evidenceRows = new Map<string, Record<string, unknown>>()
  let writeDb: Kysely<Database>
  let restoreTransaction: () => void

  beforeEach(() => {
    unitRows.clear()
    evidenceRows.clear()
    vi.stubEnv('ATOMIC_UNIT_FINGERPRINT_KEK_V1', randomBytes(32).toString('base64url'))
    const objects = new Map<string, Record<string, unknown>>()
    const derivations = new Map<unknown, unknown>()
    let fingerprintKey: Record<string, unknown> | undefined
    const driver = new DummyDriver()
    driver.acquireConnection = async () => ({
      executeQuery: async ({ sql, parameters }: CompiledQuery) => {
        const [first, second, third, fourth, fifth, sixth] = parameters
        if (sql.includes('from "user_roles"')) return { rows: [memberships[0]] }
        if (sql.includes('from "object_ref"')) {
          const row = [...objects.values()].find(object => object.object_id === third || object.id === second)
          return { rows: row ? [row] : [] }
        }
        if (sql.includes('from "atomic_unit_derivation_source" as "ds"')) {
          const id = derivations.get(third)
          return { rows: id ? [{ id }] : [] }
        }
        if (sql.includes('atomic_unit_get_encrypted_fingerprint_key_v1')) {
          return { rows: fingerprintKey ? [fingerprintKey] : [] }
        }
        if (sql.includes('atomic_unit_put_fingerprint_key_if_absent_v1')) {
          fingerprintKey = { encrypted_key: second, wrap_nonce: third, wrap_tag: fourth, wrap_key_version: fifth, fingerprint_key_version: sixth }
          return { rows: [fingerprintKey] }
        }
        if (sql.includes('transaction_timestamp()')) return { rows: [{ now: new Date() }] }
        if (sql.startsWith('select "id" from "atomic_unit"')) return { rows: [{ id: second }] }
        const insert = /^insert into "([^"]+)" \(([^)]+)\)/.exec(sql)
        if (insert) {
          const row = Object.fromEntries([...insert[2]!.matchAll(/"([^"]+)"/g)].map(([_, column], index) => [column, parameters[index]]))
          if (insert[1] === 'object_ref') {
            const objectId = String(row.object_id)
            if (!objects.has(objectId)) objects.set(objectId, { ...row, id: randomUUID() })
          }
          if (insert[1] === 'atomic_unit') unitRows.set(String(row.id), row)
          if (insert[1] === 'atomic_unit_evidence') evidenceRows.set(String(row.unit_id), row)
          if (insert[1] === 'atomic_unit_derivation_source') derivations.set(row.source_object_ref_id, row.unit_id)
          return { rows: sql.endsWith('returning "id"') ? [{ id: row.id }] : [], numAffectedRows: 1n }
        }
        return { rows: [] }
      },
      streamQuery: async function* () { throw new Error('Unexpected stream') },
    } as Awaited<ReturnType<DummyDriver['acquireConnection']>>)
    writeDb = new Kysely<Database>({ dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: db => new PostgresIntrospector(db),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    } })
    getRouteDatabase.mockReturnValue(writeDb)

    // Keep SQL for the unit and its evidence. Stub the candidate sealing and outcome history.
    const candidates = new Map<string, AtomicUnitCandidateRecord>()
    const units = new Map<string, AtomicUnitRecord>()
    const outcomes = new Map<string, AtomicUnitMaterializationResult>()
    const transact = KyselyAtomicUnitPersistenceAdapter.prototype.transaction
    const spy = vi.spyOn(KyselyAtomicUnitPersistenceAdapter.prototype, 'transaction')
      .mockImplementation(function <T>(this: KyselyAtomicUnitPersistenceAdapter, work: (tx: AtomicUnitTransaction) => Promise<T>) {
        return transact.call(this, tx => {
          const insertUnit = tx.insertUnit.bind(tx)
          const overrides: Partial<AtomicUnitTransaction> = {
            getCandidate: async id => candidates.get(id),
            getCandidateByProducerKey: async (_tenant, _workspace, key) =>
              [...candidates.values()].find(candidate => candidate.producerIdempotencyKey === key),
            insertCandidate: async candidate => {
              candidates.set(candidate.id, { ...candidate, sealedAt: candidate.createdAt })
              return 'inserted'
            },
            getUnit: async id => units.get(id),
            findEligibleUnitByFingerprint: async ({ semanticFingerprint }) =>
              [...units.values()].find(unit => unit.semanticFingerprint === semanticFingerprint),
            insertUnit: async unit => {
              const inserted = await insertUnit(unit)
              units.set(unit.id, unit)
              return inserted
            },
            getMaterialization: async id => outcomes.get(id),
            recordMaterialization: async outcome => {
              outcomes.set(outcome.operationId, outcome)
              return 'inserted'
            },
            compareAndSetCandidateStatus: async () => true,
          }
          return work(Object.assign(tx, overrides))
        }) as Promise<T>
      })
    restoreTransaction = () => spy.mockRestore()
  })

  afterEach(async () => {
    restoreTransaction()
    await writeDb.destroy()
  })

  function decision(sequence: number) {
    const eventId = `evt_${sequence.toString(16).padStart(20, '0')}`
    return {
      schema: 'sara.knowledge-door.propose.v1', category: 'dev', label: 'dev.decision', unit_type: 'decision',
      subject: { object_type: 'dev_card', key: '21.41' }, links: [], value: 'TEST 21.41 S6 decision',
      qualifiers: { kind: 'decision', author: 'owner', author_kind: 'owner', event_id: eventId, occurred_at: observedAt },
      source: { object_type: 'dev_ledger_event', key: eventId }, observed_at: observedAt, idempotency_key: eventId,
    }
  }

  function propose(payload: Record<string, unknown>) {
    return app.inject({ method: 'POST', url: '/internal/knowledge/v1/propose', remoteAddress: '127.0.0.1',
      headers: { authorization: `Bearer ${SERVICE_TOKEN}` }, payload })
  }

  it('stores the supplied validity bounds and keeps the original bounds when reusing the same meaning', async () => {
    const both = { ...decision(1), valid_from: validFrom, valid_until: validUntil }
    const responses = [
      await propose(both),
      await propose({ ...decision(2), valid_from: validFrom }),
      await propose(decision(3)),
      await propose({ ...decision(4), valid_until: validUntil }),
    ]
    expect(responses.map(response => response.statusCode)).toEqual([200, 200, 200, 200])
    expect(responses.map(response => {
      const row = unitRows.get(response.json().unit_id)
      return [row?.valid_from, row?.valid_until]
    })).toEqual([[new Date(validFrom), new Date(validUntil)], [new Date(validFrom), null], [null, null], [null, new Date(validUntil)]])

    const replay = await propose({ ...both, valid_from: validUntil, idempotency_key: 'test-21.41-replay' })
    expect(replay.statusCode).toBe(200)
    expect(replay.json().unit_id).toBe(responses[0]!.json().unit_id)
    expect(unitRows.size).toBe(4)
  })

  it('returns SCHEMA_INVALID for reversed validity, missing offsets, and malformed source references', async () => {
    const input = decision(1)
    for (const payload of [
      { ...input, valid_from: validUntil, valid_until: validFrom },
      { ...input, valid_from: '2026-01-02T10:00:00.0002+02:00', valid_until: '2026-01-02T08:00:00.0001Z' },
      { ...input, valid_from: '2026-01-02T10:00:00' },
      { ...input, qualifiers: { ...input.qualifiers, source_ref: 'plan/points/21.41.md:1@abc' } },
    ]) {
      const response = await propose(payload)
      expect(response.statusCode).toBe(400)
      expect(response.json()).toEqual({ error: 'SCHEMA_INVALID' })
    }
    expect(unitRows.size).toBe(0)
  })

  it('stores quoted planner evidence and keeps the legacy owner evidence and semantic fingerprint', async () => {
    const input = decision(1)
    const qualifiers = { ...input.qualifiers, author: 'planner', author_form: 'quoted', source_ref: 'plan/points/21.41.md:17@45d51f1603' }
    const quoted = await propose({ ...input, qualifiers })
    expect(quoted.statusCode).toBe(200)
    const quotedUnitId = quoted.json().unit_id
    expect(unitRows.get(quotedUnitId)?.qualifiers_json).toMatchObject({ fields: qualifiers })
    expect(evidenceRows.get(quotedUnitId)?.policy_snapshot_json).toMatchObject({
      provenance: { source: 'agent', sender: { class: 'agent', role: 'planner' }, form: 'literal', origin: 'background_run' },
    })

    const legacy = decision(2)
    const direct = await propose(legacy)
    expect(direct.statusCode).toBe(200)
    const directUnitId = direct.json().unit_id
    expect(evidenceRows.get(directUnitId)?.policy_snapshot_json).toMatchObject({
      provenance: { source: 'owner', form: 'literal', origin: 'user_action' },
    })
    const subject = { tenant_id: TENANT, object_type: 'dev_card' as const,
      object_id: knowledgeDoorObjectId(legacy.subject.object_type, legacy.subject.key) }
    const before = await createAtomicUnitFingerprintRuntime(writeDb).fingerprints.semanticFingerprint({
      tenantId: TENANT, workspaceKey: TENANT_WORKSPACE_KEY, primaryScope: { class: 'object', ref: subject },
      meaning: { subject, label: { key: 'dev.decision', version: 1 }, unit_type: 'decision',
        value: { type: 'string', value: legacy.value }, observed_at: legacy.observed_at,
        qualifiers: { schema_id: 'dev_statement.v1', schema_version: 1, fields: legacy.qualifiers } },
    })
    expect(unitRows.get(directUnitId)?.semantic_fingerprint).toEqual(Buffer.from(before.value, 'hex'))
  })
})

describe('knowledge door native Planner ingress', () => {
  const question = { mode: 'planner_question', question: 'TEST 10.55', idempotency_key: 'test-10.55' }
  const turn = (token: string, payload: Record<string, unknown>, headers: Record<string, string> = {}) =>
    app.inject({ method: 'POST', url: '/internal/knowledge/v1/turn', remoteAddress: '127.0.0.1',
      headers: { authorization: `Bearer ${token}`, ...headers }, payload })

  it('uses the dedicated credential for the native mode and keeps the existing service mode on its own credential', async () => {
    const receipt = { mode: 'planner_question' as const, turn_id: 'turn', status: 'queued' as const,
      message_id: 'question', thread_id: 'thread', run_id: null, reply: null, terminal_reason: null }
    vi.mocked(plannerQuestionTurn).mockResolvedValueOnce(receipt)
    const accepted = await turn(PLANNER_TOKEN, question)
    expect(accepted.statusCode).toBe(200)
    expect(accepted.json()).toEqual(receipt)
    expect(plannerQuestionTurn).toHaveBeenCalledWith(database, question)
    expect(externalTurn).not.toHaveBeenCalled()

    vi.mocked(externalTurn).mockResolvedValueOnce({ thread_id: 'thread', turn_id: 'turn', run_id: 'run',
      message_ids: ['message'], unregistered_input: 0 })
    const legacy = { session_key: 'external' }
    expect((await turn(SERVICE_TOKEN, legacy)).statusCode).toBe(200)
    expect(externalTurn).toHaveBeenCalledWith(database,
      { tenantId: TENANT, actorUserId: SERVICE_ACTOR, actorRole: 'user' }, legacy)
  })

  it('refuses credential substitution, a wrong credential, forwarding, and Planner access to other operations', async () => {
    expect((await turn(SERVICE_TOKEN, question)).statusCode).toBe(404)
    expect((await turn(randomBytes(32).toString('base64url'), question)).statusCode).toBe(404)
    expect((await turn(PLANNER_TOKEN, question, { 'x-forwarded-for': '127.0.0.1' })).statusCode).toBe(404)
    expect((await turn(PLANNER_TOKEN, { session_key: 'external' })).statusCode).toBe(404)
    expect((await app.inject({ method: 'POST', url: '/internal/knowledge/v1/search', remoteAddress: '127.0.0.1',
      headers: { authorization: `Bearer ${PLANNER_TOKEN}` }, payload: OWNER_INPUT })).statusCode).toBe(404)
    expect(plannerQuestionTurn).not.toHaveBeenCalled()
    expect(externalTurn).not.toHaveBeenCalled()
  })
})

describe('knowledge door development reads', () => {
  it('returns the current decision and its source when search or object finds a twice superseded decision', async () => {
    const topic = { object_type: 'dev_topic', key: 'test-storage-layout' }
    const firstRef = 'atomic_unit:70000000-0000-4000-8000-000000000001'
    const secondRef = 'atomic_unit:70000000-0000-4000-8000-000000000002'
    const currentRef = 'atomic_unit:70000000-0000-4000-8000-000000000003'
    const sourceRef = 'dev_ledger_event:80000000-0000-4000-8000-000000000003'
    const sources = [{ source_ref: sourceRef, source_state: 'available' }]
    const current = { ref: currentRef, value: 'Use archive storage', observed_at: '2026-01-03T10:00:00Z', sources }
    const first = { ref: firstRef, status: 'superseded', lifecycle_notice: true, superseding_unit_ref: secondRef,
      current: { ...current, hops: 2 } }
    const second = { ref: secondRef, status: 'superseded', lifecycle_notice: true, superseding_unit_ref: currentRef,
      current: { ...current, hops: 1 } }
    const endpoint = { ...current, status: 'active', value: { type: 'string', value: current.value },
      predecessor_refs: [secondRef] }
    readDev.mockResolvedValueOnce({ ...page, records: [first], examinedCount: 3 })
    readDev.mockResolvedValueOnce({ ...page, records: [endpoint, second, first], examinedCount: 3 })

    const searchResponse = await search({ schema: 'sara.knowledge-door.search.v1', category: 'dev', question: 'Legacy disk storage' })
    expect(searchResponse.statusCode).toBe(200)
    expect(searchResponse.json()).toMatchObject({ found: true, records: [first] })
    expect(readDev).toHaveBeenNthCalledWith(1, { tenantId: TENANT, userId: SERVICE_ACTOR,
      category: 'dev', sourceState: 'auto', question: 'Legacy disk storage', developmentSimilarCountOnMiss: true })

    const objectResponse = await app.inject({ method: 'POST', url: '/internal/knowledge/v1/object', remoteAddress: '127.0.0.1',
      headers: { authorization: `Bearer ${SERVICE_TOKEN}` },
      payload: { schema: 'sara.knowledge-door.object.v1', category: 'dev', object: topic } })
    expect(objectResponse.statusCode).toBe(200)
    expect(objectResponse.json()).toMatchObject({ found: true, object_ref: `dev_topic:${topic.key}`,
      records: [endpoint, second, first] })
    expect(readDev).toHaveBeenNthCalledWith(2, { tenantId: TENANT, userId: SERVICE_ACTOR,
      category: 'dev', sourceState: 'auto', objectType: 'dev_topic', objectId: topic.key })
  })
})

describe('knowledge door owner search', () => {
  it('passes through the canonical evidence and continuation under the owner actor', async () => {
    const read = adapter.read.bind(adapter)
    const spy = vi.spyOn(adapter, 'read').mockImplementation(input => {
      expect(getDatabaseTenantContext()).toMatchObject({ tenantId: TENANT, userId: OWNER, tenantRole: 'admin' })
      expect(input).toMatchObject(READER_INPUT)
      expect(input.category).toBeUndefined()
      return read(input)
    })
    const first = await search(OWNER_INPUT)
    expect(first.statusCode).toBe(200)
    expect(first.headers['cache-control']).toBe('no-store')
    const receipt = first.json()
    expect(receipt).toEqual(JSON.parse(JSON.stringify(await spy.mock.results[0]!.value)))
    expect(receipt.meta.source_refs).toContain('email_message:test-0')
    expect(receipt.meta.coverage.has_more).toBe(true)
    const cursor = receipt.meta.continuation.token
    expect(typeof cursor).toBe('string')
    const second = await search({ ...OWNER_INPUT, cursor })
    expect(second.statusCode).toBe(200)
    expect(second.json().records[0].ref).not.toBe(receipt.records[0].ref)
    expect(spy.mock.calls[1]![0].cursor).toBe(cursor)
    expect(logs.join('')).not.toContain(QUESTION)
    expect(logs.join('')).not.toContain(DELEGATE_TOKEN)
  })

  it('keeps the existing service-only development search separate', async () => {
    readDev.mockResolvedValueOnce(null)
    const response = await search({ schema: OWNER_INPUT.schema, category: 'dev', question: QUESTION })
    expect(response.statusCode).toBe(200)
    expect(response.json()).toMatchObject({ found: false, records: [] })
    expect(readDev).toHaveBeenCalledWith(expect.objectContaining({ category: 'dev', userId: SERVICE_ACTOR }))
    expect(verifyToken).not.toHaveBeenCalled()
    expect(readAtomic).not.toHaveBeenCalled()
  })

  it('requires both credentials and refuses ambiguous search bodies without logging them', async () => {
    expect((await search(OWNER_INPUT, false)).statusCode).toBe(404)
    expect((await search({ ...OWNER_INPUT, access_token: undefined })).statusCode).toBe(401)
    expect((await search({ ...OWNER_INPUT, tenant_id: FOREIGN_TENANT })).statusCode).toBe(400)
    expect((await search(`{"access_token":"${DELEGATE_TOKEN}","${QUESTION}":}`)).statusCode).toBe(400)
    expect(verifyToken).not.toHaveBeenCalled()
    vi.mocked(verifyToken).mockRejectedValueOnce(new AuthError(DELEGATE_TOKEN, 401, 'expired_token'))
    const rejected = await search(OWNER_INPUT)
    expect(rejected.statusCode).toBe(401)
    expect(rejected.json()).toEqual({ error: 'EXPIRED_TOKEN' })
    expect(readAtomic).not.toHaveBeenCalled()
    expect(logs.join('')).toContain('EXPIRED_TOKEN')
    expect(logs.join('')).not.toContain(QUESTION)
    expect(logs.join('')).not.toContain(DELEGATE_TOKEN)
  })

  it('answers a guest who works with the data of the owner, and no other', async () => {
    const now = Math.floor(Date.now() / 1000)
    const guest: GuestFacts = { accessId: 'a', accountId: SERVICE_ACTOR, mainUserId: OWNER, mainUserEmail: '', agentId: null, name: 'Astra',
      active: true, sees: 'main_user', sessionsValidFrom: new Date(0) }
    const access = vi.spyOn(tenantAccessService, 'resolveTenantContext')
    registrations = []
    const ask = async (facts: Partial<GuestFacts>, method = 'otp') => {
      vi.mocked(verifyToken).mockResolvedValueOnce({ id: SERVICE_ACTOR, email: '', session_id: SESSION, signed_in: { method, at: now } })
      access.mockResolvedValueOnce({ isPlatformAdmin: false, memberships: [], guest: { ...guest, ...facts } })
      return (await search(OWNER_INPUT)).statusCode
    }
    expect(await ask({})).toBe(200)
    expect([await ask({ active: false }), await ask({ sees: 'shared' }), await ask({ mainUserId: SERVICE_ACTOR }), await ask({}, 'password')]).toEqual([403, 403, 403, 403])
    access.mockRestore()
  })

  it('requires the current owner membership and exact tenant, user, and session registration', async () => {
    vi.spyOn(tenantAccessService, 'resolveTenantContext').mockRejectedValueOnce(new TenantAccessError('none', 403))
    vi.mocked(verifyToken).mockResolvedValueOnce({ id: SERVICE_ACTOR, email: '', session_id: SESSION })
    expect((await search(OWNER_INPUT)).json()).toEqual({ error: 'OWNER_DELEGATE_USER_MISMATCH' })
    const valid = registrations[0]!
    for (const registration of [
      { ...valid, session_id: '30000000-0000-4000-8000-000000000002' },
      { ...valid, tenant_id: FOREIGN_TENANT },
      { ...valid, user_id: SERVICE_ACTOR },
    ]) {
      registrations = [registration]
      const response = await search(OWNER_INPUT)
      expect(response.statusCode).toBe(403)
      expect(response.json()).toEqual({ error: 'OWNER_DELEGATE_SESSION_UNREGISTERED' })
    }
    registrations = [valid]
    memberships[1] = { ...memberships[1]!, tenant_id: FOREIGN_TENANT }
    const response = await search(OWNER_INPUT)
    expect(response.statusCode).toBe(403)
    expect(response.json()).toEqual({ error: 'OWNER_DELEGATE_MEMBERSHIP_UNAVAILABLE' })
    expect(readAtomic).not.toHaveBeenCalled()
  })

  it('refuses a signed foreign cursor and a continuation whose admitted sources changed', async () => {
    const foreign = await adapter.read({ ...READER_INPUT, tenantId: FOREIGN_TENANT })
    expect(foreign.meta.continuation.token).toBeTruthy()
    const foreignResponse = await search({ ...OWNER_INPUT, cursor: foreign.meta.continuation.token })
    expect(foreignResponse.statusCode).toBe(409)
    expect(foreignResponse.json()).toEqual({ error: 'STALE_CURSOR' })

    const first = await search(OWNER_INPUT)
    const cursor = first.json().meta.continuation.token
    expect(cursor).toBeTruthy()
    page = { ...page, records: page.records.slice(0, 1), revision: 'source-revoked' }
    const revokedResponse = await search({ ...OWNER_INPUT, cursor })
    expect(revokedResponse.statusCode).toBe(409)
    expect(revokedResponse.json()).toEqual({ error: 'STALE_CURSOR' })
    const fresh = await search(OWNER_INPUT)
    expect(fresh.json().meta.source_refs).toEqual(['email_message:test-0'])
  })
})
