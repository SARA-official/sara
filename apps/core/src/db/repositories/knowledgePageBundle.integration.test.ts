import { randomUUID } from 'node:crypto'
import { sql } from 'kysely'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { cleanupTenant, createTestDb, ensureTenant, scopedFixtureWrite } from '../../tests/heartbeat/test-fixtures'
import { runWithDatabaseTenantContext } from '../../services/DatabaseTenantContext'
import { TENANT_WORKSPACE_KEY } from '../../services/atomic-units/AtomicUnitStoreDomain'
import { withRegisteredReadSnapshot } from '../../services/atomic-units/snapshotReadOnce'
import { createSemanticUnitRelationView } from '../../services/atomic-units/SemanticUnitRelationView'
import {
  bytes, cleanupAtomicObjectContextFixture, emptyJsonObject, insertAtomicUnit, insertAtomicUnitAssessment,
  insertFencedHead, seedObjectRef,
} from '../../services/atomic-units/__tests__/atomicObjectContextIntegrationFixtures'
import { AtomicUnitRepository } from './atomicUnitPersistence'
import { withPointParents } from './knowledgeRead'
import { contextTransitions } from './knowledgePageBundle'

const db = createTestDb()
const tenantId = randomUUID(), userId = randomUUID()
const history: string[] = []
let objectRefId: string, currentId: string

beforeAll(async () => {
  await ensureTenant(db, tenantId)
  objectRefId = (await seedObjectRef(db, { tenantId })).objectRefId
  currentId = (await insertFencedHead(db, {
    tenantId, objectRefId, exposureState: 'active', cardinalityKey: 'current',
  })).unitId
  await scopedFixtureWrite(db, tenantId, async trx => {
    for (let i = 0; i < 400; i++) {
      const unitId = await insertAtomicUnit(trx, { tenantId, objectRefId })
      await insertAtomicUnitAssessment(trx, { tenantId, unitId })
      history.push(unitId)
    }
    const previous = await insertAtomicUnit(trx, { tenantId, objectRefId })
    await trx.insertInto('atomic_unit_transition').values({
      tenant_id: tenantId, unit_id: previous, unit_sequence: 1, previous_state: 'active',
      next_state: 'superseded', transition_type: 'superseded_by_unit', reason_code: 'NEWER_ASSERTION_WON',
      actor_type: 'system', superseding_unit_id: currentId, transition_operation_id: randomUUID(),
      effective_at: new Date(Date.now() - 60_000),
    }).execute()
    const sourceHash = bytes()
    await trx.insertInto('atomic_unit_derivation_source').values([currentId, ...history].map(unitId => ({
      tenant_id: tenantId, unit_id: unitId, source_object_ref_id: objectRefId,
      source_version: '1', source_hash: sourceHash, canonical_address_hash: bytes(),
      consumption_role: 'origin' as const, observed_at: new Date(Date.now() - 60_000), policy_snapshot_json: emptyJsonObject as never,
      sensitivity: 'internal' as const, origin_operation_id: randomUUID(),
    }))).execute()
  })
})

afterAll(async () => {
  await cleanupAtomicObjectContextFixture(db, tenantId)
  await cleanupTenant(db, tenantId)
  await db.destroy()
})

it('reads one bundle per historical page, sharing only identical authorized requests', async () => {
  const subject = await db.selectFrom('object_ref').select('object_id').where('id', '=', objectRefId).executeTakeFirstOrThrow()
  const base = { tenantId, userId, workspaceKey: TENANT_WORKSPACE_KEY,
    subjects: [{ objectRefId, objectId: subject.object_id, objectType: 'initiative' as const }] }
  await db.transaction().setIsolationLevel('repeatable read').execute(async trx => {
    await sql`SET TRANSACTION READ ONLY`.execute(trx)
    await sql`SELECT set_config('app.tenant_id', ${tenantId}, true)`.execute(trx)
    const calls = vi.spyOn(trx.getExecutor(), 'executeQuery')
    const policy = vi.fn(async (actor: string | undefined, hash: string) => ({
      exists: true, visible: actor === userId, noAiUsage: false, deleted: false,
      sourceVersion: '1', sourceHash: hash, policyVersion: 0,
    }))
    const reader = new AtomicUnitRepository(trx as never, {
      readOriginFence: async () => undefined,
      readSourcePolicy: async () => { throw new Error('unexpected single source read') },
      beginSourcePolicyBatch: scope => source => policy(scope.userId, source.sourceHash),
    })
    await runWithDatabaseTenantContext({ tenantId, userId }, () => withRegisteredReadSnapshot(trx, async () => {
      for (const size of [1, 50, 350, 400]) {
        calls.mockClear()
        policy.mockClear()
        const seen = new Set<string>()
        let after: string | undefined
        do {
          const query = { ...base, exactUnitIds: history.slice(0, size), limit: 50, after }
          const page = await reader.readHistoricalContextPage(query)
          expect(await reader.readHistoricalContextPage(query)).toBe(page)
          for (const entry of page.entries) {
            const unit = entry.row!.assertion.unit
            expect(contextTransitions([unit])).toEqual([])
            seen.add(unit.id)
          }
          after = seen.size < size ? page.next ?? undefined : undefined
        } while (after)
        expect(seen).toEqual(new Set(history.slice(0, size)))
        const pages = Math.ceil(size / 50)
        expect(calls.mock.calls.filter(([q]) => q.sql.includes('atomic_context_page_bundle_v1'))).toHaveLength(pages)
        expect(calls).toHaveBeenCalledTimes(2 * pages) // keyset selection plus hydration
        expect(policy).toHaveBeenCalledTimes(pages)
      }
      const query = { ...base, exactUnitIds: [currentId], limit: 1 }
      const [current, repeated] = await reader.readCurrentContextPages([query, query])
      expect(current).toEqual(repeated)
      const unit = current!.entries[0]!.row!.unit!
      expect(unit.id).toBe(currentId)
      const edges = contextTransitions([unit, unit])
      expect(edges).toHaveLength(2)
      expect(edges?.some(edge => edge.supersedingUnitId === currentId)).toBe(true)
      calls.mockClear()
      const relations = createSemanticUnitRelationView(trx)
      const projected = await relations.relationsByPage(tenantId, objectRefId, [[currentId], [history[0]!]], true, edges)
      expect(calls).not.toHaveBeenCalled()
      expect(projected[0]!.entries.map(edge => edge.relationClass)).toContain('supersedes')
      expect(projected[1]!.entries).toEqual([])
      expect(projected).toEqual(await relations.relationsByPage(tenantId, objectRefId, [[currentId], [history[0]!]], true))
      const other = randomUUID()
      const denied = await runWithDatabaseTenantContext({ tenantId, userId: other }, () =>
        reader.readHistoricalContextPage({ ...base, userId: other, exactUnitIds: [history[0]!], limit: 50 }))
      expect(denied.entries).toMatchObject([{ omissionReason: 'SOURCE_POLICY_FILTERED' }])
    }))
  })
})

it('matches individual pages when linked and lateral subjects share a head across different page limits', async () => {
  const other = await seedObjectRef(db, { tenantId })
  const second = await insertFencedHead(db, {
    tenantId, objectRefId: other.objectRefId, exposureState: 'active', cardinalityKey: 'second',
  })
  await scopedFixtureWrite(db, tenantId, async trx => {
    await trx.insertInto('atomic_unit_derivation_source').values({
      tenant_id: tenantId, unit_id: second.unitId, source_object_ref_id: other.objectRefId,
      source_version: '1', source_hash: bytes(), canonical_address_hash: bytes(), consumption_role: 'origin',
      observed_at: sql<Date>`transaction_timestamp()`, policy_snapshot_json: emptyJsonObject as never,
      sensitivity: 'internal', origin_operation_id: randomUUID(),
    }).execute()
  })
  const refs = await db.selectFrom('object_ref').select(['id', 'object_id'])
    .where('tenant_id', '=', tenantId).where('id', 'in', [objectRefId, other.objectRefId]).execute()
  const request = (id: string, limit: number) => ({
    tenantId, userId, workspaceKey: TENANT_WORKSPACE_KEY, limit,
    subjects: [{ objectRefId: id, objectId: refs.find(r => r.id === id)!.object_id, objectType: 'initiative' as const }],
  })
  const requests = [
    request(objectRefId, 3),
    { ...request(other.objectRefId, 3), linkedScope: { unitIds: [currentId], groupIds: [] } },
    request(other.objectRefId, 1),
    request(objectRefId, 1),
    request(other.objectRefId, 3),
  ]
  await db.transaction().setIsolationLevel('repeatable read').execute(async trx => {
    await sql`SET TRANSACTION READ ONLY`.execute(trx)
    await sql`SELECT set_config('app.tenant_id', ${tenantId}, true)`.execute(trx)
    const reader = new AtomicUnitRepository(trx as never, {
      readOriginFence: async () => undefined,
      readSourcePolicy: async ({ userId: actor, source }) => ({
        exists: true, visible: actor === userId, noAiUsage: false, deleted: false,
        sourceVersion: '1', sourceHash: source.sourceHash, policyVersion: 0,
      }),
    })
    await runWithDatabaseTenantContext({ tenantId, userId }, async () => {
      const grouped = await reader.readCurrentContextPages(requests)
      expect(grouped.map(page => page.entries.map(entry => entry.row?.unit?.id).sort())).toEqual([
        [currentId], [currentId, second.unitId].sort(), [second.unitId], [currentId], [second.unitId],
      ])
      for (const [index, request] of requests.entries()) {
        const { entries, exhausted, linkedScope } = await reader.readCurrentContextPage(request)
        expect(grouped[index]).toEqual({ entries, exhausted, linkedScope })
      }
    })
  })
})

it('reads the linked units with the point branch: the same rows as the whole set, as sara_app', async () => {
  const subject = await seedObjectRef(db, { tenantId }), source = await seedObjectRef(db, { tenantId })
  const blocked = await seedObjectRef(db, { tenantId })
  const units = await scopedFixtureWrite(db, tenantId, async trx => {
    const made: string[] = []
    for (const from of [source.objectRefId, blocked.objectRefId]) {
      const unitId = await insertAtomicUnit(trx, { tenantId, objectRefId: subject.objectRefId })
      await trx.insertInto('atomic_unit_derivation_source').values({
        tenant_id: tenantId, unit_id: unitId, source_object_ref_id: from, source_version: '1', source_hash: bytes(),
        canonical_address_hash: bytes(), consumption_role: 'origin', observed_at: new Date(Date.now() - 60_000),
        policy_snapshot_json: emptyJsonObject as never, sensitivity: 'internal', origin_operation_id: randomUUID(),
      }).execute()
      await sql`INSERT INTO atomic_unit_object_link (tenant_id, unit_id, object_ref_id, role, origin)
        VALUES (${tenantId}::uuid, ${unitId}::uuid, ${subject.objectRefId}::uuid, 'about', 'chat')`.execute(trx)
      made.push(unitId)
    }
    await sql`UPDATE object_ref SET no_ai_usage = true WHERE id = ${blocked.objectRefId}::uuid`.execute(trx)
    return made
  })
  await db.transaction().execute(async trx => {
    await sql`SET LOCAL ROLE sara_app`.execute(trx)
    await sql`SELECT set_config('app.tenant_id', ${tenantId}, true), set_config('app.user_id', ${userId}, true)`.execute(trx)
    const mode = async () => (await sql<{ mode: string | null }>`SELECT current_setting('app.atomic_unit_visibility_mode', true) AS mode`.execute(trx)).rows[0]!.mode
    const whole = (await sql<{ unit_id: string }>`SELECT unit_id FROM atomic_unit_object_link
      WHERE tenant_id = ${tenantId}::uuid AND object_ref_id = ${subject.objectRefId}::uuid`.execute(trx)).rows.map(row => row.unit_id)
    const reader = new AtomicUnitRepository(trx as never, { readOriginFence: async () => undefined,
      readSourcePolicy: async () => { throw new Error('unexpected source read') } })
    const scope = await runWithDatabaseTenantContext({ tenantId, userId }, () => withPointParents(trx as never, point => reader.readLinkedHeadScope({
      tenantId, userId, workspaceKey: TENANT_WORKSPACE_KEY, limit: 10,
      subjects: [{ objectRefId: subject.objectRefId, objectId: randomUUID(), objectType: 'initiative' }],
    }, point)))
    expect(scope.unitIds).toEqual(whole)
    expect(scope.unitIds).toEqual([units[0]])
    expect(await mode() || '').toBe('')
  })
  // The shared cleanup does not know these rows.
  await scopedFixtureWrite(db, tenantId, trx => sql`DELETE FROM atomic_unit_object_link WHERE tenant_id = ${tenantId}::uuid`.execute(trx))
})
