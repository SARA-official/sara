import { randomUUID } from 'node:crypto'
import { sql, type Kysely } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Database } from '../../config/database'
import { createTestDb, ensureTenant, scopedFixtureWrite } from '../../tests/heartbeat/test-fixtures'
import {
  bytes, emptyJsonObject, hex, insertAtomicUnit,
} from '../../services/atomic-units/__tests__/atomicObjectContextIntegrationFixtures'
import {
  POINT_VISIBILITY_UNITS, readRelationDerivations, readRelationEvidence, readRelationTransitions,
} from './atomicUnitRelationLists'

/**
 * Who may read transitions, sources and evidence of a named unit. Every case runs as
 * sara_app through both plans, and once without row security: there the withheld rows must appear,
 * otherwise the case would stay green without any rights check.
 */
const PLANS = ['point', 'list'] as const
type Plan = (typeof PLANS)[number]
type Actor = { tenantId: string; userId: string }
type Unit = { id: string; tenantId: string; sourceRef: string }

const db = createTestDb()
const tenantA = randomUUID(), tenantB = randomUUID()
const owner: Actor = { tenantId: tenantA, userId: randomUUID() }
const colleague: Actor = { tenantId: tenantA, userId: randomUUID() }
const stranger: Actor = { tenantId: tenantB, userId: randomUUID() }
const units = {} as Record<'open' | 'retracted' | 'ownNote' | 'foreignTenant' | 'colleagueNote' | 'sharedNote' | 'archivedNote'
  | 'noAi' | 'deleted' | 'child' | 'withdrawnPoint' | 'withdrawnList', Unit>
let handedOverThread: string, handedOver: Unit
const observed = new Date(Date.now() - 60_000)

async function objectRef(tenantId: string, type = 'initiative', objectId = randomUUID()) {
  const id = randomUUID()
  await scopedFixtureWrite(db, tenantId, trx => trx.insertInto('object_ref').values({ id, tenant_id: tenantId,
    object_type: type, object_id: objectId, source_kind: 'user_created', source_hash: hex(), no_ai_usage: false } as never).execute())
  return id
}

async function transition(unit: Unit, sequence: number, previous: string | null, next: string, type: string, superseding?: Unit) {
  await scopedFixtureWrite(db, unit.tenantId, trx => trx.insertInto('atomic_unit_transition').values({
    tenant_id: unit.tenantId, unit_id: unit.id, unit_sequence: sequence, previous_state: previous, next_state: next,
    transition_type: type, reason_code: 'RIGHTS_FIXTURE', actor_type: 'system', transition_operation_id: randomUUID(),
    superseding_unit_id: superseding?.id ?? null, effective_at: observed } as never).execute())
}

/** One unit with one transition, one source and one evidence row. */
async function seedUnit(tenantId: string, input: { subjectRef?: string; labelKey?: string } = {}): Promise<Unit> {
  const subjectRef = input.subjectRef ?? await objectRef(tenantId)
  const sourceRef = await objectRef(tenantId, 'document')
  const id = await scopedFixtureWrite(db, tenantId, async trx => {
    const unitId = await insertAtomicUnit(trx, { tenantId, objectRefId: subjectRef, labelKey: input.labelKey })
    await trx.insertInto('atomic_unit_derivation_source').values({ tenant_id: tenantId, unit_id: unitId,
      source_object_ref_id: sourceRef, source_version: '1', source_hash: bytes(), canonical_address_hash: bytes(),
      consumption_role: 'origin', observed_at: observed, policy_snapshot_json: emptyJsonObject as never,
      sensitivity: 'internal', origin_operation_id: randomUUID() } as never).execute()
    await trx.insertInto('atomic_unit_evidence').values({ tenant_id: tenantId, unit_id: unitId,
      evidence_object_ref_id: sourceRef, source_version: '1', source_hash: bytes(), locator_type: 'whole_object',
      locator_json: emptyJsonObject as never, evidence_role: 'supporting', visibility_scope: 'tenant',
      sensitivity: 'internal', trust_tier: 'source_explicit', observed_at: observed,
      policy_snapshot_json: emptyJsonObject as never, canonical_address_hash: bytes(),
      origin_operation_id: randomUUID() } as never).execute()
    return unitId
  })
  const unit = { id, tenantId, sourceRef }
  await transition(unit, 1, null, 'inactive', 'materialized')
  return unit
}

async function seedNote(actor: Actor, thread: { visibility?: 'private' | 'tenant'; archived?: boolean } = {}) {
  const threadId = randomUUID()
  await scopedFixtureWrite(db, actor.tenantId, trx => trx.insertInto('chat_threads').values({ id: threadId,
    tenant_id: actor.tenantId, owner_user_id: actor.userId, title: 'TEST relation rights',
    visibility: thread.visibility ?? 'private', is_archived: thread.archived ?? false } as never).execute())
  const subjectRef = await objectRef(actor.tenantId, 'chat_thread', threadId)
  return { threadId, unit: await seedUnit(actor.tenantId, { subjectRef, labelKey: 'sara.chat_note' }) }
}

const block = (unit: Unit, column: 'no_ai_usage' | 'deleted_at') => scopedFixtureWrite(db, unit.tenantId, trx =>
  sql`UPDATE public.object_ref SET ${sql.ref(column)} = ${column === 'deleted_at' ? sql`now()` : sql`true`}
    WHERE tenant_id = ${unit.tenantId}::uuid AND id = ${unit.sourceRef}::uuid`.execute(trx))

/** Without the role the connection stays the test administrator, whom row security does not bind. */
async function become(trx: Kysely<Database>, actor: Actor, rightsOff = false) {
  if (!rightsOff) await sql`SET LOCAL ROLE sara_app`.execute(trx)
  await sql`SELECT set_config('app.tenant_id', ${actor.tenantId}, true), set_config('app.user_id', ${actor.userId}, true),
    set_config('app.tenant_role', 'admin', true)`.execute(trx)
}

/** The caller names the tenant of the unit; only the actor's own context may decide. */
async function relations(trx: Kysely<Database>, wanted: readonly Unit[], plan: Plan) {
  const padding = plan === 'list' ? Array.from({ length: POINT_VISIBILITY_UNITS }, () => randomUUID()) : []
  const input = { tenantId: wanted[0]!.tenantId, unitIds: [...wanted.map(unit => unit.id), ...padding] }
  const [transitions, sources, evidence] = await Promise.all([
    readRelationTransitions(trx, input), readRelationDerivations(trx, input), readRelationEvidence(trx, input),
  ])
  const mode = await sql<{ mode: string | null }>`SELECT current_setting('app.atomic_unit_visibility_mode', true) AS mode`.execute(trx)
  expect(mode.rows[0]!.mode || '').toBe('')
  return { transitions, sources, evidence }
}

const read = (actor: Actor, wanted: readonly Unit[], plan: Plan, rightsOff = false) =>
  db.transaction().execute(async trx => {
    await become(trx, actor, rightsOff)
    return relations(trx, wanted, plan)
  })

const nothing = { transitions: [], sources: [], evidence: [] }
const counts = (rows: Awaited<ReturnType<typeof relations>>) =>
  [rows.transitions.length, rows.sources.length, rows.evidence.length]

beforeAll(async () => {
  for (const actor of [owner, colleague, stranger]) {
    await ensureTenant(db, actor.tenantId)
    await sql`INSERT INTO auth.users (id) VALUES (${actor.userId}::uuid)`.execute(db)
  }
  units.open = await seedUnit(tenantA)
  units.retracted = await seedUnit(tenantA)
  await transition(units.retracted, 2, 'active', 'invalidated', 'retracted')
  units.ownNote = (await seedNote(owner)).unit
  units.foreignTenant = await seedUnit(tenantB)
  units.colleagueNote = (await seedNote(colleague)).unit
  units.sharedNote = (await seedNote(colleague, { visibility: 'tenant' })).unit
  units.archivedNote = (await seedNote(owner, { archived: true })).unit
  units.noAi = await seedUnit(tenantA)
  units.deleted = await seedUnit(tenantA)
  units.child = await seedUnit(tenantA)
  await transition(units.child, 2, 'active', 'superseded', 'superseded_by_unit', units.noAi)
  await transition(units.child, 3, 'active', 'superseded', 'superseded_by_unit', units.colleagueNote)
  await transition(units.child, 4, 'active', 'superseded', 'superseded_by_unit', units.open)
  units.withdrawnPoint = await seedUnit(tenantA)
  units.withdrawnList = await seedUnit(tenantA)
  const handed = await seedNote(owner)
  handedOver = handed.unit
  handedOverThread = handed.threadId
  await block(units.noAi, 'no_ai_usage')
  await block(units.deleted, 'deleted_at')
})

afterAll(() => db.destroy())

describe.each(PLANS)('relations of named units, %s plan', plan => {
  it('returns every row of visible units, a retracted one included', async () => {
    expect(counts(await read(owner, [units.open], plan))).toEqual([2, 1, 1]) // own transition and the incoming one
    expect(counts(await read(owner, [units.retracted], plan))).toEqual([2, 1, 1])
    expect(counts(await read(owner, [units.ownNote], plan))).toEqual([1, 1, 1])
  })

  it.each([
    ['another tenant', () => owner, () => units.foreignTenant],
    ['this tenant for a stranger', () => stranger, () => units.open],
    ['a note of another user', () => owner, () => units.colleagueNote],
    ['a note in a thread shared by another user', () => owner, () => units.sharedNote],
    ['a note of an archived thread', () => owner, () => units.archivedNote],
    ['a unit with a NoAI source', () => owner, () => units.noAi],
    ['a unit with a deleted source', () => owner, () => units.deleted],
  ] as const)('withholds %s', async (_name, actor, unit) => {
    expect(await read(actor(), [unit()], plan)).toEqual(nothing)
    const open = counts(await read(actor(), [unit()], plan, true))
    expect(Math.min(...open)).toBeGreaterThan(0)
  })

  it('withholds a transition that names an invisible unit, from both ends', async () => {
    const seen = await read(owner, [units.child], plan)
    expect(seen.transitions.map(row => Number(row.unit_sequence))).toEqual([4, 1])
    expect(counts(seen).slice(1)).toEqual([1, 1])
    expect((await read(owner, [units.child], plan, true)).transitions).toHaveLength(4)
    expect((await read(owner, [units.colleagueNote], plan)).transitions).toEqual([])
    expect((await read(colleague, [units.colleagueNote], plan)).transitions.map(row => row.unit_id).sort())
      .toEqual([units.child.id, units.colleagueNote.id].sort())
  })

  it('stops reading a unit whose source is withdrawn inside the running transaction', async () => {
    const unit = plan === 'point' ? units.withdrawnPoint : units.withdrawnList
    await db.transaction().execute(async trx => {
      await become(trx, owner)
      expect(counts(await relations(trx, [unit], plan))).toEqual([1, 1, 1])
      await block(unit, 'no_ai_usage') // another connection commits this
      expect(await relations(trx, [unit], plan)).toEqual(nothing)
    })
  })
})

it('gives the owner of a shared thread his note', async () => {
  for (const plan of PLANS) expect(counts(await read(colleague, [units.sharedNote], plan))).toEqual([1, 1, 1])
})

it('moves a note with its thread to the new owner', async () => {
  for (const plan of PLANS) expect(counts(await read(owner, [handedOver], plan))).toEqual([1, 1, 1])
  await scopedFixtureWrite(db, tenantA, trx => sql`UPDATE public.chat_threads SET owner_user_id = ${colleague.userId}::uuid
    WHERE id = ${handedOverThread}::uuid`.execute(trx))
  for (const plan of PLANS) {
    expect(await read(owner, [handedOver], plan)).toEqual(nothing)
    expect(counts(await read(colleague, [handedOver], plan))).toEqual([1, 1, 1])
  }
})

it('returns the same rows in the same order from both plans', async () => {
  const wanted = Object.values(units).filter(unit => unit.tenantId === tenantA)
  const point = await read(owner, wanted, 'point')
  expect(point).toEqual(await read(owner, wanted, 'list'))
  expect(point.sources.length).toBeGreaterThan(3)
})
