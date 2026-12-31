import { randomBytes, randomUUID } from 'node:crypto'
import { sql } from 'kysely'
import { afterAll, expect, it } from 'vitest'
import { createTestDb, ensureTenant } from '../../tests/heartbeat/test-fixtures'
import { readKnowledgeCandidates } from './atomicUnitKnowledge'

const db = createTestDb()
afterAll(() => db.destroy())

it('treats a first recording and a withdrawal as news, but not a corrected text or its replaced version', async () => {
  const tenantId = randomUUID(), subject = randomUUID()
  await ensureTenant(db, tenantId)
  const names = new Map<string, string>()
  const rollback = new Error('rollback')
  await db.transaction().execute(async trx => {
    // Only the clocks and the version chain matter here. No writer, source or trigger is under test.
    await sql`SET LOCAL session_replication_role = replica`.execute(trx)
    const unit = async (name: string, observed: string, stored: string) => {
      const id = randomUUID()
      names.set(id, name)
      await sql`INSERT INTO public.atomic_unit(id,tenant_id,subject_object_ref_id,primary_scope_object_ref_id,unit_type,label_key,label_schema_version,
          value_type,value_json,qualifiers_json,qualifier_schema_version,observed_at,semantic_fingerprint,canonical_meaning_hash,
          fingerprint_contract_version,creation_origin_kind,creation_origin_ref,creation_operation_id,sensitivity,retention_class,created_at)
        VALUES(${id}::uuid,${tenantId}::uuid,${subject}::uuid,${subject}::uuid,'decision','dev.decision',1,'string',to_jsonb(${name}::text),'{}',1,
          ${observed}::timestamptz,${randomBytes(32)},${randomBytes(32)},1,'test',${randomUUID()}::uuid,${randomUUID()}::uuid,'internal','tenant_memory',
          ${stored}::timestamptz)`.execute(trx)
      return id
    }
    const step = (id: string, sequence: number, state: string, type: string, at: string, by: string | null = null) =>
      sql`INSERT INTO public.atomic_unit_transition(tenant_id,unit_id,unit_sequence,next_state,transition_type,reason_code,actor_type,
          transition_operation_id,effective_at,transaction_at,created_at,superseding_unit_id)
        VALUES(${tenantId}::uuid,${id}::uuid,${sequence},${state},${type},'test','system',${randomUUID()}::uuid,${at}::timestamptz,${at}::timestamptz,
          ${at}::timestamptz,${by}::uuid)`.execute(trx)
    const old = '2026-12-09T10:00:00Z', before = '2026-12-10T10:00:00Z', inside = '2026-12-24T10:00:00Z'

    await step(await unit('unchanged', old, before), 1, 'active', 'activated', before)
    await step(await unit('happened today', inside, inside), 1, 'active', 'activated', inside)
    await step(await unit('first recorded today', old, inside), 1, 'active', 'activated', inside)
    const taken = await unit('withdrawn today', old, before)
    await step(taken, 1, 'active', 'activated', before)
    await step(taken, 2, 'invalidated', 'user_retract', '2026-12-24T11:00:00Z')
    const replaced = await unit('replaced text', old, before), corrected = await unit('corrected text', old, inside)
    await step(replaced, 1, 'active', 'activated', before)
    await step(replaced, 2, 'superseded', 'source_update', inside, corrected)
    await step(corrected, 1, 'active', 'activated', inside)
    const first = await unit('first version', old, before), second = await unit('corrected earlier, withdrawn today', old, '2026-12-12T10:00:00Z')
    await step(first, 1, 'active', 'activated', before)
    await step(first, 2, 'superseded', 'source_update', '2026-12-12T10:00:00Z', second)
    await step(second, 1, 'active', 'activated', '2026-12-12T10:00:00Z')
    await step(second, 2, 'invalidated', 'user_retract', '2026-12-24T09:00:00Z')

    const read = (eventClock?: true) => readKnowledgeCandidates(trx, {
      input: { tenantId, userId: randomUUID(), section: 'recent_changes', recentChanges: { development: true, exclusiveEnd: true, eventClock,
        count: 25, from: '2026-12-20T00:00:00Z', to: '2026-12-25T00:00:00Z' } },
      querySearch: true, query: '', aboutMe: false, mailPerson: false, subject: null, subjectRefs: [], linkedUnitIds: [], changePosition: null,
    })
    const digest = await read(true), raw = await read()
    const shown = (page: typeof digest) => page.rows.map(row => names.get(row.id)).sort()
    expect(shown(digest)).toEqual(['corrected earlier, withdrawn today', 'first recorded today', 'happened today', 'withdrawn today'])
    expect(digest).toMatchObject({ candidateCount: 4, backdatedCount: 1 })
    // Every entry that the digest only counts stays readable by storage time.
    expect(shown(raw)).toEqual([...shown(digest), 'corrected text', 'replaced text'].sort())
    throw rollback
  }).catch(error => { if (error !== rollback) throw error })
})
