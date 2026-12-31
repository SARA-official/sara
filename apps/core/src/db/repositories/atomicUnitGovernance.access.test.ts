import { describe, expect, it, vi } from 'vitest'
import type { AtomicUnitGovernedActionInput } from '../../services/atomic-units/AtomicUnitGovernedActionCoordinator'
import { stableHash } from '../../services/atomic-units/AtomicUnitStoreDomain'
import { resolveTenantConnection } from '../connection'
import { createRecordingKysely } from '../../tests/recording-kysely'
import { KyselyAtomicUnitGovernedSemanticAdapter } from './atomicUnitGovernance'
import { KyselyAtomicUnitGovernedActionStore } from './atomicUnitGovernedActions'

vi.mock('../../config/database', () => ({ getDatabase: () => ({}) }))
vi.mock('../connection', () => ({ resolveTenantConnection: vi.fn() }))
vi.mock('../../services/logging/AuditLogService', () => ({ auditLogService: {} }))
vi.mock('../../services/ProactivePolicy', () => ({}))
vi.mock('../../services/atomic-units/AtomicUnitRuntimeFactory', () => ({ createAtomicUnitFingerprintRuntime: vi.fn() }))

const tenantId = '00000000-0000-4000-8000-000000000001'
const owner = '00000000-0000-4000-8000-000000000002'
const colleague = '00000000-0000-4000-8000-000000000003'
const unitId = '00000000-0000-4000-8000-000000000004'
const operationId = '00000000-0000-4000-8000-000000000005'
const publicRef = '00000000-0000-4000-8000-000000000006'
const privateRef = '00000000-0000-4000-8000-000000000007'
const payloadHash = 'b'.repeat(64)
const request: AtomicUnitGovernedActionInput = {
  action: 'retract', tenantId, actorUserId: owner, targetKind: 'unit', targetId: unitId,
  scope: { tenantId, objectFamily: 'contact', labelKey: 'contact.role', consumerId: 'object-wiki',
    profileId: 'object_wiki.v1', sourceClass: 'current-policy-visible-lineage', capabilityId: 'semantics.wiki.edit', capabilityVersion: '1.0.0' },
  requestId: operationId, reasonCode: 'USER_WITHDREW', expectedRevision: null, expectedPolicyRevision: 'policy',
  expectedHeadVersions: {}, correctionText: null, proposedScope: null, canonicalUpdate: null,
}

const fence = { source_object_ref_id: publicRef, source_version: '1', source_hash: payloadHash,
  current_source_version: 1, current_source_hash: payloadHash, deleted: false, no_ai_usage: false, policy_snapshot_json: {} }

function fixture(privateState: 'open' | 'shared' | 'deleted' | 'noAI' = 'open', relation = false) {
  const recorder: ReturnType<typeof createRecordingKysely> = createRecordingKysely(index => {
    const { sql, parameters } = recorder.queries[index]!
    if (sql.includes("current_setting('app.atomic_unit_visibility_mode'")) return [{ mode: null }]
    if (sql.includes('SELECT decision.decision_revision')) return [{ decision_revision: 'workspace-policy' }]
    if (sql.includes('SELECT action.id, action.operation_id')) return [{ id: operationId, operation_id: operationId,
      tenant_id: tenantId, payload_hash: payloadHash, transition_sequence: 3, state: 'completed', result_json: {}, core_proposal_id: null }]
    if (sql.includes('governed_sources')) return [publicRef, privateRef].map(ref => ({
      unit_id: unitId, label_key: 'contact.role', object_family: 'contact', ref_id: ref,
      readable: true, is_source: ref === publicRef, policy: {},
    }))
    if (sql.includes('from "object_ref"') && sql.includes('source_version')) return [publicRef, privateRef].map(id => ({
      id, object_type: 'contact', object_id: id, source_version: 1, source_hash: payloadHash,
      visibility_scope: id === privateRef && privateState !== 'shared' ? 'scope' : 'tenant',
      no_ai_usage: id === privateRef && privateState === 'noAI',
      deleted_at: id === privateRef && privateState === 'deleted' ? new Date() : null,
      ai_context_enabled: null, owner_user_id: owner,
    }))
    if (sql.includes('SELECT heads_json, lifecycle_changed')) return [{ heads_json: [], lifecycle_changed: false,
      deleted_at: new Date(), restorable: true, operation_id: unitId }]
    if (sql.includes('SELECT id, subject_object_ref_id')) return [{ id: unitId, label_key: request.scope.labelKey,
      label_schema_version: 1, semantic_fingerprint: payloadHash, subject_object_ref_id: publicRef, primary_scope_object_ref_id: publicRef }]
    if (sql.includes('from "atomic_unit_derivation_source"')) return [{ id: publicRef, ...fence }]
    if (sql.includes('SELECT source.source_object_ref_id')) return [fence]
    if (sql.includes('SELECT max(unit_sequence)')) return [{ revision: '2' }]
    if (relation && sql.includes('from "prepared_object_relation_candidate"')) return [{
      id: unitId, source_object_ref_id: publicRef, target_object_ref_id: null, target_object_type: 'company',
      candidate_status: 'rejected', evidence: { evidence_refs: ['object_ref:' + publicRef] },
    }]
    if (relation && sql.includes('FROM public.prepared_candidate_review_event')) return [
      sql.includes('count(*)') ? { revision: '1' } : { id: privateRef, tenant_id: tenantId, candidate_kind: 'relation',
        candidate_id: unitId, actor_user_id: owner, action: 'rejected', decision_json: { governed_operation_id: operationId } },
    ]
    if (sql.includes('SELECT unit_id FROM public.atomic_unit_trash')) return [{ unit_id: unitId }]
    if (sql.includes('FROM public.integration_account ia')) return [{ id: publicRef }]
    if (!relation && sql.includes('from "prepared_memory_candidate"') && !sql.includes('for update') && !parameters.includes(colleague))
      return [{ id: unitId, object_ref_id: publicRef, evidence: { evidence_refs: ['object_ref:' + privateRef] } }]
    return []
  })
  return recorder
}

describe('AU7 source authority for an ordinary workspace policy', () => {
  it.each([owner, colleague])('rechecks the actor before a semantic retry, including evidence beyond the subject (%s)', async actorUserId => {
    const { db, queries } = fixture()
    const result = db.transaction().execute(trx => new KyselyAtomicUnitGovernedSemanticAdapter(trx)
      .apply({ ...request, actorUserId }, operationId))
    if (actorUserId === owner) await expect(result).resolves.toMatchObject({ status: 'unit_retract', details: { exactRetry: true } })
    else await expect(result).rejects.toMatchObject({ code: 'AU7_TARGET_NOT_FOUND' })
    const checks = queries.filter(q => q.sql.includes('governed_sources'))
    expect(checks).toHaveLength(1)
    expect(checks[0]!.parameters).toContain(actorUserId)
    expect(checks[0]!.sql).toContain('atomic_unit_evidence')
    expect(checks[0]!.sql).toContain('atomic_unit_derivation_source')
    expect(checks[0]!.sql).toContain('mailbox_read_setting')
    expect(checks[0]!.sql).toContain('ai_context_enabled')
    await db.destroy()
  })

  it.each(['shared', 'deleted', 'noAI'] as const)('uses the current source state on every action (%s)', async state => {
    const { db } = fixture(state)
    const result = db.transaction().execute(trx => new KyselyAtomicUnitGovernedSemanticAdapter(trx)
      .apply({ ...request, actorUserId: state === 'shared' ? colleague : owner }, operationId))
    if (state === 'shared') await expect(result).resolves.toMatchObject({ status: 'unit_retract', details: { exactRetry: true } })
    else await expect(result).rejects.toMatchObject({ code: 'AU7_TARGET_NOT_FOUND' })
    await db.destroy()
  })

  it.each([{ labelKey: 'user.weekly_priority' }, { objectFamily: 'chat_thread' }])('binds the governed scope to the target %j', async patch => {
    const { db } = fixture()
    await expect(db.transaction().execute(trx => new KyselyAtomicUnitGovernedSemanticAdapter(trx)
      .apply({ ...request, scope: { ...request.scope, ...patch } }, operationId)))
      .rejects.toMatchObject({ code: 'AU7_STALE_PRECONDITION' })
    await db.destroy()
  })

  it.each([owner, colleague])('restores a trashed historical entry only with current source access (%s)', async actorUserId => {
    const { db, queries } = fixture()
    vi.mocked(resolveTenantConnection).mockReturnValue(db)
    const result = new KyselyAtomicUnitGovernedSemanticAdapter(db).apply({
      ...request, actorUserId, action: 'reinstate', expectedRevision: 2,
      expectedPolicyRevision: stableHash('atomic-unit-governed-policy-fence-v1', [fence]),
    }, operationId)
    if (actorUserId === owner) await expect(result).resolves.toMatchObject({
      status: 'unit_reinstate', details: { restored: true, historicalOnly: true },
    })
    else await expect(result).rejects.toMatchObject({ code: 'AU7_TARGET_NOT_FOUND' })
    expect(queries.filter(q => q.sql.includes('UPDATE public.atomic_unit_trash'))).toHaveLength(actorUserId === owner ? 1 : 0)
    await db.destroy()
  })

  it.each(['company', 'contact'])('checks an unresolved relation in its caller transaction, target family %s', async objectFamily => {
    const { db, queries } = fixture('open', true)
    const result = db.transaction().execute(trx => new KyselyAtomicUnitGovernedSemanticAdapter(trx).apply({
      ...request, action: 'reject', targetKind: 'candidate', expectedRevision: 0,
      scope: { ...request.scope, objectFamily },
    }, operationId))
    if (objectFamily === 'company') await expect(result).resolves.toMatchObject({ status: 'candidate_rejected' })
    else await expect(result).rejects.toMatchObject({ code: 'AU7_STALE_PRECONDITION' })
    for (const q of queries.filter(q => q.sql.includes('from "object_ref"'))) expect(q.parameters).not.toContain('')
    await db.destroy()
  })

  it('does not disclose a stored completion after the actor lost access', async () => {
    const { db } = fixture()
    await expect(db.transaction().execute(trx => new KyselyAtomicUnitGovernedActionStore(trx).begin({
      operationId, payloadHash, governanceDecisionId: operationId, action: { ...request, actorUserId: colleague },
    }))).rejects.toMatchObject({ code: 'AU7_TARGET_NOT_FOUND' })
    await db.destroy()
  })

  it.each(['reject', 'confirm', 'promote_scope'] as const)('checks both candidate families for %s before a review or promotion', async action => {
    const { db, queries } = fixture()
    vi.mocked(resolveTenantConnection).mockReturnValue(db)
    await expect(new KyselyAtomicUnitGovernedSemanticAdapter(db).apply({
      ...request, targetKind: 'candidate', action, expectedRevision: 0, actorUserId: colleague,
      proposedScope: action === 'promote_scope' ? { scope_class: 'tenant' } : null,
    }, operationId)).rejects.toMatchObject({ code: 'AU7_TARGET_NOT_FOUND' })
    const checks = queries.filter(q => /from "prepared_(memory|object_relation)_candidate"/.test(q.sql))
    expect(checks).toHaveLength(2)
    for (const q of checks) {
      expect(q.parameters).toContain(colleague)
      expect(q.sql).toContain('evidence_refs')
      expect(q.sql).toContain('no_ai_usage')
      expect(q.sql).toContain('chat_threads')
    }
    expect(queries.some(q => /^\s*(insert|update|delete)/i.test(q.sql))).toBe(false)
    await db.destroy()
  })
})
