import { randomUUID } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler,
  type CompiledQuery } from 'kysely'
import type { Database } from '../../config/database'
import { runWithDatabaseTenantContext } from '../DatabaseTenantContext'
import { AtomicUnitFingerprintService } from './AtomicUnitFingerprintService'

vi.hoisted(() => { process.env.DATABASE_URL ??= 'postgresql://unit:test@127.0.0.1:1/unused' })
const access = vi.hoisted(() => ({ allowed: true }))
vi.mock('../TenantAccessService', () => ({ TenantAccessService: class {
  resolveTenantContextFresh = async (input: { requestedTenantId: string }) => ({
    tenantId: input.requestedTenantId, tenantRole: access.allowed ? 'user' : null,
    memberships: access.allowed ? [{ tenant_id: input.requestedTenantId, role: 'user' }] : [],
  })
  resolveTenantContextForRead = this.resolveTenantContextFresh
} }))
vi.mock('./AtomicUnitRuntimeFactory', () => ({
  createAtomicUnitFingerprintRuntime: () => ({
    ensureTenantKey: async () => undefined,
    fingerprints: new AtomicUnitFingerprintService({
      get: async tenantId => ({ tenantId, keyVersion: 1, wrappingKeyVersion: 'test', ciphertext: JSON.stringify({ format: 'sara.atomic-unit-fingerprint-key.v1', tenant_id: tenantId, key_version: 1, key_base64: Buffer.alloc(32, 9).toString('base64') }) }),
      insertIfAbsent: async row => row,
      compareAndSwap: async () => false,
    }, { encrypt: async value => value, decrypt: async value => value }),
  }),
}))
// The shared reader revalidates the real form input through the canonical admission service.
vi.mock('../semantic-memory/admission/KyselySemanticSourceAdmissionReadRepository', () => ({
  createKyselySemanticSourceAdmissionReadRepository: (db: Kysely<Database>) => ({
    readCurrentRules: async () => [],
    readOwnerFormSource: async (input: {tenantId: string; objectRefId: string}) => {
      const capture = await new OwnerFormSourceAdapter(db).read(input.tenantId, input.objectRefId)
      return capture ? { sourceVersion: String(capture.revision), sourceHash: capture.sourceHash } : undefined
    },
    readObject: async ({ tenantId, objectRefId }: { tenantId: string; objectRefId: string }) => {
      const ref = await db.selectFrom('object_ref').selectAll()
        .where('tenant_id', '=', tenantId).where('id', '=', objectRefId).executeTakeFirst()
      return ref ? { objectRefId, objectType: ref.object_type, objectId: ref.object_id,
        sourceVersion: String(ref.source_version), sourceHash: ref.source_hash,
        visibilityScope: ref.visibility_scope, deleted: !!ref.deleted_at, noAiUsage: ref.no_ai_usage } : undefined
    },
  }),
}))
import { AtomicEvidenceRefV1Schema } from './AtomicUnitTypes'
import { OwnerFormSourceAdapter } from './OwnerFormSourceAdapter'
import { OwnerStatementService, OWNER_STATEMENT_LABEL } from './OwnerStatementService'
import { KnowledgeAtomicReadGateway } from '../read-adapters/KnowledgeAtomicReadGateway'

const scope = { tenantId: '10000000-0000-4000-8000-000000000001',
  userId: '20000000-0000-4000-8000-000000000001', key: 'owner_importance_text' as const }
const asOwner = <T>(fn: () => T) => runWithDatabaseTenantContext(scope, fn)
type Row = Record<string, any>

/** Executes the real canonical store's compiled SQL against isolated in-memory rows.
 * Sources and candidates are fixture rows; no live DB, model or memory pass is involved.
 */
function fixture() {
  access.allowed = true
  let tables: Record<string, Row[]> = {}
  let saved: Record<string, Row[]> = {}
  let rejectCas = false
  let afterSeal: (() => void) | undefined
  let transactionTime = new Date()
  const rows = (name: string) => tables[name] ??= []
  const queries: CompiledQuery[] = []
  const equal = (a: unknown, b: unknown) => Buffer.isBuffer(a) && Buffer.isBuffer(b) ? a.equals(b)
    : a instanceof Date && b instanceof Date ? a.getTime() === b.getTime() : a === b
  function matches(row: Row, text: string, params: readonly unknown[]) {
    for (const m of text.matchAll(/"([a-z_]+)" = \$(\d+)/g)) {
      if (!equal(row[m[1]!], params[Number(m[2]) - 1])) return false
    }
    if (text.includes('"deleted_at" is null') && row.deleted_at) return false
    return true
  }
  const driver = new DummyDriver()
  driver.beginTransaction = async () => {
    // Copy rows, preserving byte buffers and Dates consumed by the canonical codec.
    transactionTime = new Date()
    saved = Object.fromEntries(Object.entries(tables).map(([table, entries]) =>
      [table, entries.map(row => ({ ...row }))]))
  }
  driver.rollbackTransaction = async () => { tables = saved }
  driver.acquireConnection = async () => ({ executeQuery: async (q: CompiledQuery) => {
    queries.push(q)
    const text = q.sql, params = q.parameters
    if (text.includes('transaction_timestamp() AS saved_at')) return { rows: [{ saved_at: transactionTime }] }
    if (text.includes('atomic_unit_seal_candidate_v1')) {
      const candidate = rows('atomic_unit_candidate').find(r => r.id === params[2])
      if (candidate) candidate.sealed_at = transactionTime
      afterSeal?.()
      return { rows: [] }
    }
    if (/^(begin|commit|rollback|set |SELECT set_config|SELECT pg_advisory|select pg_advisory)/i.test(text)) return { rows: [] }
    if (text.includes('atomic_unit_resolve_object_ref_v1')) {
      return { rows: rows('object_ref').filter(r => r.tenant_id === params[0] && r.id === params[1])
        .map(r => ({ object_ref_id: r.id, object_type: r.object_type, object_id: r.object_id })) }
    }
    const insert = text.match(/^insert into "([a-z_]+)" \(([^)]+)\) values \(([^)]+)\)/)
    if (insert) {
      const table = insert[1]!, columns = [...insert[2]!.matchAll(/"([^"]+)"/g)].map(m => m[1]!)
      const row: Row = { id: randomUUID(), source_version: 1, deleted_at: null, no_ai_usage: false,
        privacy_flags: {}, created_at: new Date(), updated_at: new Date() }
      insert[3]!.split(',').forEach((value, i) => { row[columns[i]!] = params[Number(value.trim().slice(1)) - 1] })
      const duplicate = rows(table).some(r => table === 'object_ref'
        ? r.tenant_id === row.tenant_id && r.object_type === row.object_type && r.object_id === row.object_id
        : table === 'atomic_unit_head' ? equal(r.head_key_hash, row.head_key_hash) : r.id === row.id)
      if (duplicate) return { rows: [], numAffectedRows: 0n }
      rows(table).push(row)
      return { rows: text.includes('returning') ? [row] : [], numAffectedRows: 1n }
    }
    if (text.startsWith('update "atomic_unit_head"') || text.startsWith('update "atomic_unit_candidate"')) {
      const [set, where] = text.split(' where ')
      const selected = rows(text.startsWith('update "atomic_unit_head"') ? 'atomic_unit_head' : 'atomic_unit_candidate').filter(row => matches(row, where!, params))
      if (rejectCas && text.startsWith('update "atomic_unit_head"')) return { rows: [], numAffectedRows: 0n }
      for (const row of selected) {
        for (const m of set!.matchAll(/"([a-z_]+)" = \$(\d+)/g)) row[m[1]!] = params[Number(m[2]) - 1]
      }
      return { rows: selected, numAffectedRows: BigInt(selected.length) }
    }
    if (text.includes('SELECT u.*, head.head_id')) {
      return { rows: rows('atomic_unit').map(unit => {
        const head = rows('atomic_unit_head').find(h => h.current_unit_id === unit.id)
        const lifecycle = rows('atomic_unit_transition').filter(t => t.unit_id === unit.id).at(-1)
        return { ...unit, head_version: head?.head_version, exposure_state: head?.exposure_state,
          assessment: rows('atomic_unit_assessment').find(a => a.unit_id === unit.id),
          lifecycle_state: lifecycle?.next_state, superseding_unit_id: lifecycle?.superseding_unit_id,
          transition_type: lifecycle?.transition_type, lexical_score: 0 }
      }) }
    }
    if (text.includes("'source'::text AS kind")) return {
      rows: rows('atomic_unit_derivation_source').map(r => ({ ...r, kind: 'source' })),
    }
    if (text.includes("'evidence'::text AS kind")) return {
      rows: rows('atomic_unit_evidence').map(r => ({ ...r, kind: 'evidence' })),
    }
    if (text.includes(' AS mail_sent_at')) return { rows: rows('object_ref').filter(r => !r.deleted_at && !r.no_ai_usage) }
    if (text.includes('FROM public.atomic_unit_object_link AS link')) return { rows: [] }
    if (text.includes('FROM public.integration_account')) return { rows: [] }
    if (text.startsWith('select distinct "object_type"')) return {
      rows: [...new Set(rows('object_ref').map(row => row.object_type))].map(object_type => ({ object_type })),
    }
    const select = text.match(/from "([a-z_]+)"/)
    if (select) {
      const table = select[1]!
      let result = rows(table).filter(row => matches(row, text, params))
      if (text.includes('"unit_sequence" desc')) result = result.sort((a, b) => b.unit_sequence - a.unit_sequence)
      return { rows: result }
    }
    throw new Error('Unhandled fixture SQL: ' + text)
  } }) as never
  const db = new Kysely<Database>({ dialect: {
    createAdapter: () => new PostgresAdapter(), createDriver: () => driver,
    createIntrospector: instance => new PostgresIntrospector(instance),
    createQueryCompiler: () => new PostgresQueryCompiler(),
  } })
  return { db, rows, queries, service: new OwnerStatementService(db), onSeal: (fn: () => void) => { afterSeal = fn }, rejectCas: () => { rejectCas = true } }
}

describe('TEST direct owner input', () => {
  it('first write, supersession, shared reader history and current readback preserve the original language', async () => {
    const f = fixture()
    const firstText = 'TEST 10.84 S10 —  Ich möchte Cafe\u0301 und Ruhe.\nПожалуйста.'
    const secondText = 'TEST 10.84 S10 — Ahora prefiero claridad.'
    const first = await asOwner(() => f.service.upsertOwnerStatement({ ...scope, text: firstText }))
    const second = await asOwner(() => f.service.upsertOwnerStatement({ ...scope, text: secondText }))
    expect(first.revision).toBe(1)
    expect(second.revision).toBe(2)
    expect(first.unitId).not.toBe(second.unitId)
    expect(f.rows('atomic_unit').map(row => row.value_json.value)).toEqual([firstText, secondText])
    expect(f.rows('source_text_segment').map(row => row.text)).toEqual([firstText, secondText])
    expect(f.rows('atomic_unit_derivation_source').every(row => row.consumption_role === 'origin')).toBe(true)
    expect(f.rows('atomic_unit_evidence').map(row => row.quote_text)).toEqual([firstText, secondText])
    expect(f.rows('object_ref').filter(row => row.object_type === 'owner_form_input')
      .map(row => row.source_version)).toEqual([1, 2])
    expect(f.rows('atomic_unit_transition')).toContainEqual(expect.objectContaining({
      unit_id: first.unitId, next_state: 'superseded', superseding_unit_id: second.unitId,
    }))
    const result = await asOwner(() => new KnowledgeAtomicReadGateway(f.db).read({
      ...scope, objectType: 'user', objectId: scope.userId,
    }))
    expect(result!.records).toHaveLength(2)
    expect(result!.records.find(row => row.ref === 'atomic_unit:' + first.unitId)).toMatchObject({
      label_key: OWNER_STATEMENT_LABEL, status: 'superseded', value: { type: 'string', value: firstText },
      superseding_unit_ref: 'atomic_unit:' + second.unitId,
    })
    expect(await asOwner(() => f.service.getCurrentOwnerStatement(scope))).toMatchObject({
      ...second, text: secondText, summary: secondText, originalSentence: secondText,
      evidence: { quote: secondText, origin: 'owner_form', fieldKey: scope.key, savedAt: expect.any(String) },
    })
    expect(f.rows('atomic_unit_assessment')).toEqual(expect.arrayContaining([
      expect.objectContaining({ resolved_authority_class: 'user_explicit', confidence_kind: 'deterministic' }),
    ]))
    expect(f.rows('atomic_unit').every(r => r.creation_origin_kind === 'user' && r.retention_class === 'tenant_memory')).toBe(true)
    expect(f.queries.some(q => /^(delete\s|(?:insert into|update) "chat_messages")/i.test(q.sql))).toBe(false)
    expect(f.rows('atomic_unit_candidate')).toHaveLength(2)
    expect(f.rows('atomic_unit_candidate').every(row => row.status === 'accepted' && !row.origin_run_id && !row.origin_turn_id)).toBe(true)
    expect(f.rows('atomic_unit_candidate_evidence').every(row =>
      row.policy_snapshot_json.provenance.origin === 'owner_form' &&
      row.policy_snapshot_json.provenance.field_key === 'owner_importance_text' &&
      row.policy_snapshot_json.provenance.saved_at)).toBe(true)
    await f.db.destroy()
  })

  it('same current text is idempotent, while A -> B -> A creates a third immutable revision', async () => {
    const f = fixture(), a = 'TEST 10.84 S10 A', b = 'TEST 10.84 S10 B'
    const first = await asOwner(() => f.service.upsertOwnerStatement({ ...scope, text: a }))
    expect(await asOwner(() => f.service.upsertOwnerStatement({ ...scope, text: a }))).toEqual(first)
    await asOwner(() => f.service.upsertOwnerStatement({ ...scope, text: b }))
    const third = await asOwner(() => f.service.upsertOwnerStatement({ ...scope, text: a }))
    expect(third.revision).toBe(3)
    expect(third.unitId).not.toBe(first.unitId)
    expect(f.rows('atomic_unit')).toHaveLength(3)
    await f.db.destroy()
  })

  it('rolls back both the new capture and supersession if the head CAS fails', async () => {
    const f = fixture()
    const first = await asOwner(() => f.service.upsertOwnerStatement({ ...scope, text: 'TEST 10.84 S10 before' }))
    f.rejectCas()
    await expect(asOwner(() => f.service.upsertOwnerStatement({ ...scope, text: 'TEST 10.84 S10 after' })))
      .rejects.toThrow('compare-and-set')
    expect(f.rows('source_text_segment')).toHaveLength(1)
    expect(f.rows('atomic_unit')).toHaveLength(1)
    expect(f.rows('atomic_unit_head')[0]!.current_unit_id).toBe(first.unitId)
    expect(f.rows('atomic_unit_transition').some(r => r.next_state === 'superseded')).toBe(false)
    await f.db.destroy()
  })

  it('joins the caller transaction so a failed mixed settings patch rolls back the statement too', async () => {
    const f = fixture()
    await expect(asOwner(() => f.db.transaction().execute(async tx => {
      await new OwnerStatementService(tx).upsertOwnerStatement({
        ...scope, text: 'TEST 10.84 S10 mixed patch', expected_revision: 0,
      })
      throw new Error('C_SETTINGS_PATCH_FAILED')
    }))).rejects.toThrow('C_SETTINGS_PATCH_FAILED')
    expect(f.rows('atomic_unit')).toHaveLength(0)
    expect(f.rows('atomic_unit_candidate')).toHaveLength(0)
    expect(f.rows('source_text_segment')).toHaveLength(0)
    expect(f.rows('atomic_unit_head')).toHaveLength(0)
    await f.db.destroy()
  })

  it('refuses a foreign actor, revoked membership and oversized input before writing', async () => {
    const f = fixture()
    await expect(f.service.upsertOwnerStatement({ ...scope, text: 'TEST 10.84 S10' }))
      .rejects.toThrow('OWNER_STATEMENT_ACTOR_REQUIRED')
    await expect(asOwner(() => f.service.upsertOwnerStatement({
      ...scope, userId: '20000000-0000-4000-8000-000000000099', text: 'TEST 10.84 S10',
    }))).rejects.toThrow('OWNER_STATEMENT_ACTOR_REQUIRED')
    access.allowed = false
    await expect(asOwner(() => f.service.upsertOwnerStatement({ ...scope, text: 'TEST 10.84 S10' })))
      .rejects.toThrow('OWNER_STATEMENT_ACCESS_DENIED')
    access.allowed = true
    await expect(asOwner(() => f.service.upsertOwnerStatement({ ...scope, text: 'x'.repeat(8193) })))
      .rejects.toThrow('OWNER_STATEMENT_TEXT_MAX_8192')
    expect(f.rows('atomic_unit')).toHaveLength(0)
    await f.db.destroy()
  })

  it('shared read and current helper refuse an AI-disabled source capture', async () => {
    const f = fixture()
    await asOwner(() => f.service.upsertOwnerStatement({ ...scope, text: 'TEST 10.84 S10 private' }))
    f.rows('object_ref').find(r => r.object_type === 'owner_form_input')!.no_ai_usage = true
    const read = await asOwner(() => new KnowledgeAtomicReadGateway(f.db).read({
      ...scope, objectType: 'user', objectId: scope.userId,
    }))
    expect(read!.records).toEqual([])
    await expect(asOwner(() => f.service.getCurrentOwnerStatement(scope)))
      .rejects.toThrow('OWNER_STATEMENT_CURRENT_UNAVAILABLE')
    const saved = await asOwner(() => f.service.upsertOwnerStatement({ ...scope, text: 'TEST 10.84 S10 private' }))
    expect(saved.revision).toBe(2)
    expect(f.rows('source_text_segment')).toHaveLength(2)
    await f.db.destroy()
  })
  it('rejects stale expected_revision with typed 409 and no new source or unit', async () => {
    const f = fixture()
    await asOwner(() => f.service.upsertOwnerStatement({ ...scope, text: 'TEST S10 one', expected_revision: 0 }))
    await asOwner(() => f.service.upsertOwnerStatement({ ...scope, text: 'TEST S10 two', expected_revision: 1 }))
    await expect(asOwner(() => f.service.upsertOwnerStatement({ ...scope, text: 'TEST S10 stale', expected_revision: 1 })))
      .rejects.toMatchObject({ code: 'OWNER_IMPORTANCE_STALE_REVISION', statusCode: 409, current_revision: 2 })
    expect(f.rows('source_text_segment')).toHaveLength(2)
    expect(f.rows('atomic_unit')).toHaveLength(2)
    await f.db.destroy()
  })

  it('clear retains history and a prompt reset leaves the cleared revision intact', async () => {
    const f = fixture()
    const first = await asOwner(() => f.service.upsertOwnerStatement({ ...scope, text: 'TEST S10 retained' }))
    const clear = await asOwner(() => f.service.upsertOwnerStatement({ ...scope, text: ' \n ', expected_revision: 1 }))
    expect(clear).toEqual({ unitId: null, revision: 2, state: 'cleared' })
    expect(f.rows('atomic_unit')).toHaveLength(1)
    expect(f.rows('atomic_unit_transition')).toContainEqual(expect.objectContaining({
      unit_id: first.unitId, next_state: 'invalidated', transition_type: 'user_retract',
    }))
    f.rows('user_settings').push({ key: 'today.system_c', system_prompt: 'reset' })
    expect(await asOwner(() => f.service.getCurrentOwnerStatement(scope))).toMatchObject({
      ...clear, text: '', originalSentence: ' \n ', evidence: { origin: 'owner_form', quote: ' \n ' },
    })
    const third = await asOwner(() => f.service.upsertOwnerStatement({ ...scope, text: 'TEST S10 restored', expected_revision: 2 }))
    expect(third.revision).toBe(3)
    expect(f.rows('atomic_unit')).toHaveLength(2)
    await f.db.destroy()
  })

  it.each(['text', 'source_hash', 'no_ai_usage', 'owner_user_id'])('revalidates %s after intake and rolls back a changed source', async field => {
    const f = fixture()
    f.onSeal(() => {
      const ref = f.rows('object_ref').find(row => row.object_type === 'owner_form_input')!
      if (field === 'text') f.rows('source_text_segment')[0]!.text = 'changed after intake'
      else ref[field] = field === 'no_ai_usage' ? true : 'changed'
    })
    await expect(asOwner(() => f.service.upsertOwnerStatement({ ...scope, text: 'TEST S10 fenced' })))
      .rejects.toThrow('OWNER_FORM_NOT_ACTIVATED')
    expect(f.rows('atomic_unit')).toHaveLength(0)
    expect(f.rows('source_text_segment')).toHaveLength(0)
    await f.db.destroy()
  })

  it('form source identity is private to its actor and requires form provenance', async () => {
    const f = fixture()
    await asOwner(() => f.service.upsertOwnerStatement({ ...scope, text: 'TEST S10 actual form' }))
    const ref = f.rows('object_ref').find(row => row.object_type === 'owner_form_input')!
    const adapter = new OwnerFormSourceAdapter(f.db)
    const capture = await asOwner(() => adapter.read(scope.tenantId, ref.id))
    expect(capture).toMatchObject({ text: 'TEST S10 actual form', key: scope.key, userId: scope.userId })
    const evidence = adapter.evidence(capture!)
    expect(AtomicEvidenceRefV1Schema.safeParse(evidence).success).toBe(true)
    expect(AtomicEvidenceRefV1Schema.safeParse({ ...evidence, provenance: undefined }).success).toBe(false)
    expect(AtomicEvidenceRefV1Schema.safeParse({ ...evidence, provenance: {
      source: 'owner', form: 'literal', origin: 'chat',
    } }).success).toBe(false)
    await runWithDatabaseTenantContext({ ...scope, userId: '20000000-0000-4000-8000-000000000099' }, async () => {
      expect(await adapter.read(scope.tenantId, ref.id)).toBeUndefined()
    })
    expect(await asOwner(() => adapter.read('10000000-0000-4000-8000-000000000099', ref.id))).toBeUndefined()
    await f.db.destroy()
  })

})
