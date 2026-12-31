import { findVisibleObjectRefIdentity } from '../../db/repositories/objectRef'
import { readOwnerStatementHead } from '../../db/repositories/atomicUnitLookups'
import { randomUUID } from 'node:crypto'
import { sql, type Kysely } from 'kysely'
import { getDatabase, type Database } from '../../config/database'
import { getDatabaseTenantContext } from '../DatabaseTenantContext'
import { TenantAccessService } from '../TenantAccessService'
import { KnowledgeAtomicReadGateway } from '../read-adapters/KnowledgeAtomicReadGateway'
import { createAtomicUnitFingerprintRuntime } from './AtomicUnitRuntimeFactory'
import { AtomicUnitCandidateRecordFactory } from './AtomicUnitCandidateRecordFactory'
import { validateAtomicUnitCandidate } from './AtomicUnitCandidateValidator'
import { AtomicUnitReconciler, commitValidationFromCandidateValidation } from './AtomicUnitReconciler'
import { evidenceRefAddress, type AtomicUnitCandidateV1 } from './AtomicUnitTypes'
import {
  AtomicUnitStore, KyselyAtomicUnitPersistenceAdapter, TENANT_WORKSPACE_KEY,
  type AtomicObjectRef, type AtomicUnitHeadKey,
} from './AtomicUnitStore'
import { OwnerFormSourceAdapter, OWNER_FORM_OBJECT_TYPE, ownerFormTextHash } from './OwnerFormSourceAdapter'

export const OWNER_STATEMENT_LABEL = 'user.owner_statement'
export type OwnerStatementKey = 'owner_importance_text'
export interface OwnerStatementScope { tenantId: string; userId: string; key: OwnerStatementKey }
export interface OwnerStatementRevision {
  unitId: string | null
  revision: number
  state: 'active' | 'cleared'
}
export interface CurrentOwnerStatement extends OwnerStatementRevision {
  text: string
  summary: string
  originalSentence: string
  evidence: { sourceRef: string; quote: string; fieldKey?: string; savedAt?: string; origin?: 'owner_form' }
}
export class OwnerStatementError extends Error {
  constructor(readonly code: string, readonly statusCode: number, readonly current_revision?: number) {
    super(code)
    this.name = 'OwnerStatementError'
  }
}
function fail(code: string, status = 403): never { throw new OwnerStatementError(code, status) }

/** Authenticated form adapter into the canonical candidate/store/reconciler.
 * Form captures supply authority; no chat or model identities are synthesized.
 */
export class OwnerStatementService {
  constructor(private readonly db: Kysely<Database> = getDatabase()) {}

  private async authorize(input: OwnerStatementScope, write: boolean) {
    if (input.key !== 'owner_importance_text') fail('OWNER_STATEMENT_KEY_INVALID', 400)
    const actor = getDatabaseTenantContext()
    if (actor?.tenantId !== input.tenantId || actor.userId !== input.userId) fail('OWNER_STATEMENT_ACTOR_REQUIRED')
    const access = new TenantAccessService({ db: this.db })
    const request = { requestedTenantId: input.tenantId, userId: input.userId }
    const scope = await (write ? access.resolveTenantContextFresh(request) : access.resolveTenantContextForRead(request))
    if (scope.tenantId !== input.tenantId || !scope.tenantRole ||
        !scope.memberships.some(member => member.tenant_id === input.tenantId &&
          (!write || ['admin', 'user'].includes(member.role)))) fail('OWNER_STATEMENT_ACCESS_DENIED')
  }

  async upsertOwnerStatement(input: OwnerStatementScope & {
    text: string; expected_revision?: number
  }): Promise<OwnerStatementRevision> {
    await this.authorize(input, true)
    if (typeof input.text !== 'string' || input.text.length > 8192) fail('OWNER_STATEMENT_TEXT_MAX_8192', 400)
    if (input.expected_revision !== undefined &&
        (!Number.isSafeInteger(input.expected_revision) || input.expected_revision < 0)) fail('OWNER_STATEMENT_REVISION_INVALID', 400)
    const write = async (db: Kysely<Database>) => {
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${JSON.stringify([
        'owner_statement', input.tenantId, input.userId, input.key,
      ])}, 0))`.execute(db)
      await db.insertInto('object_ref').values({
        tenant_id: input.tenantId, object_type: 'user', object_id: input.userId,
        owner_user_id: input.userId, creator_user_id: input.userId,
        source_kind: 'user_created', source_hash: ownerFormTextHash(input.userId), visibility_scope: 'scope',
      }).onConflict(conflict => conflict.columns(['tenant_id', 'object_type', 'object_id']).doNothing()).execute()
      const subjectRow = await db.selectFrom('object_ref').selectAll()
        .where('tenant_id', '=', input.tenantId).where('object_type', '=', 'user')
        .where('object_id', '=', input.userId).forShare().executeTakeFirstOrThrow()
      if (subjectRow.deleted_at || subjectRow.no_ai_usage ||
          !['scope', 'tenant'].includes(subjectRow.visibility_scope)) fail('OWNER_STATEMENT_SUBJECT_UNAVAILABLE')
      const subject: AtomicObjectRef = { objectRefId: subjectRow.id, objectType: 'user', objectId: input.userId }
      const runtime = createAtomicUnitFingerprintRuntime(db)
      await runtime.ensureTenantKey(input.tenantId)
      const owner = { tenant_id: input.tenantId, object_type: 'user' as const, object_id: input.userId }
      const primary = { class: 'user' as const, ref: owner }
      const headHash = await runtime.fingerprints.headKey({
        tenantId: input.tenantId, workspaceKey: TENANT_WORKSPACE_KEY, subject: owner,
        primaryScope: primary, labelKey: OWNER_STATEMENT_LABEL,
        labelSemanticMajorVersion: 1, cardinalityKey: input.key,
      })
      const key: AtomicUnitHeadKey = {
        tenantId: input.tenantId, workspaceKey: TENANT_WORKSPACE_KEY, subject, primaryScope: subject,
        labelKey: OWNER_STATEMENT_LABEL, labelMajorVersion: 1, cardinalityKey: input.key, headKeyHash: headHash.value,
      }
      const forms = new OwnerFormSourceAdapter(db)
      const adapter = new KyselyAtomicUnitPersistenceAdapter(db as never, {
        readSourcePolicy: async ({ tenantId, source }) => {
          const capture = await forms.read(tenantId, source.object.objectRefId)
          return capture ? forms.context(capture) : undefined
        },
        readOriginFence: async () => ({}),
      })
      const store = new AtomicUnitStore(adapter)
      const head = await store.transaction(tx => tx.getHead(key))
      const currentRevision = head?.headVersion ?? 0
      const stale = (revision = currentRevision) => new OwnerStatementError('OWNER_IMPORTANCE_STALE_REVISION', 409, revision)
      if (input.expected_revision !== undefined && input.expected_revision !== currentRevision) throw stale()
      if (head && !['active', 'inactive'].includes(head.exposureState)) fail('OWNER_STATEMENT_HEAD_NOT_ACTIVE', 409)
      const previous = head?.currentUnitId ? await store.transaction(tx => tx.getUnit(head.currentUnitId!)) : undefined
      if (head?.currentUnitId && !previous) fail('OWNER_STATEMENT_PRIOR_UNAVAILABLE', 409)
      if ((previous?.value as { value?: string } | undefined)?.value === input.text) {
        const lineage = await store.transaction(tx => tx.listUnitLineage(previous!.id))
        const captures = await Promise.all(lineage.map(source => forms.read(input.tenantId, source.objectRefId)))
        if (captures.length && captures.every(capture => capture?.text === input.text)) {
          return { unitId: previous!.id, revision: currentRevision, state: 'active' as const }
        }
      }
      if (head?.exposureState === 'inactive') {
        const cleared = await forms.read(input.tenantId, head.winningOperationId)
        if (cleared?.text === input.text) return { unitId: null, revision: currentRevision, state: 'cleared' as const }
      }
      const capture = await forms.capture({ ...input, revision: currentRevision + 1 })
      if (!input.text.trim()) {
        // Explicit removal uses the canonical AU lifecycle and head CAS, retaining the input receipt.
        await store.transaction(async tx => {
          if (previous) await tx.appendTransition({
            id: randomUUID(), tenantId: input.tenantId, workspaceKey: TENANT_WORKSPACE_KEY,
            unitId: previous.id, sequence: await tx.nextTransitionSequence(previous.id),
            previousState: 'active', nextState: 'invalidated', transitionType: 'user_retract',
            reasonCode: 'OWNER_FORM_CLEARED', actorType: 'human_user', actorObjectRef: subject,
            operationId: randomUUID(), effectiveAt: capture.savedAt, createdAt: capture.savedAt,
          })
          const changed = await tx.compareAndSetHead({ key, expectedVersion: currentRevision,
            next: { exposureState: 'inactive', winningOperationId: capture.refId, updatedAt: capture.savedAt } })
          if (!changed) throw stale()
        })
        return { unitId: null, revision: currentRevision + 1, state: 'cleared' as const }
      }
      const evidence = forms.evidence(capture)
      const meaning = { subject: owner, label: { key: OWNER_STATEMENT_LABEL, version: 1 },
        unit_type: 'fact' as const, value: { type: 'string' as const, value: input.text },
        qualifiers: { schema_id: 'statement.v1' as const, schema_version: 1 as const, fields: { concept: input.key } },
        observed_at: capture.savedAt.toISOString() }
      const semantic = await runtime.fingerprints.semanticFingerprint({
        tenantId: input.tenantId, workspaceKey: TENANT_WORKSPACE_KEY, primaryScope: primary, meaning,
      })
      const candidate: AtomicUnitCandidateV1 = {
        id: randomUUID(), tenant_id: input.tenantId, state: 'pending', meaning,
        scopes: { primary, additional: [] }, source_refs: [evidence], evidence_refs: [evidence], contradiction_refs: [],
        proposed_support: 'supported', confidence: { kind: 'deterministic' }, persistence_intent: 'object_scoped',
        origin: { kind: 'user', key: 'owner-form-input', version: '1' },
        semantic_fingerprint: semantic.value, idempotency_key: capture.id,
        reason_code: 'explicit_source_statement', limitations: [],
      }
      const record = await new AtomicUnitCandidateRecordFactory(runtime.fingerprints).create({
        candidate, tenantId: input.tenantId, workspaceKey: TENANT_WORKSPACE_KEY,
        createdAt: capture.savedAt, expiresAt: new Date(capture.savedAt.getTime() + 30 * 86400000),
        inheritedPolicy: { owner_form_source_ref: capture.refId }, originFence: {},
        resolveObjectRef: async ref => ref.object_type === 'user' && ref.object_id === input.userId ? subject
          : ref.object_type === OWNER_FORM_OBJECT_TYPE && ref.object_id === capture.id
            ? { objectRefId: capture.refId, objectType: OWNER_FORM_OBJECT_TYPE, objectId: capture.id } : undefined,
        resolveSourceContext: async ref => {
          const fresh = await forms.read(input.tenantId, capture.refId)
          return fresh && ref.object.object_id === fresh.id ? forms.context(fresh) : undefined
        },
      })
      const intaken = await store.intakeCandidate(record)
      const result = await new AtomicUnitReconciler(store, { resolve: () => ({
        labelMajorVersion: 1, cardinality: 'single_current', cardinalityKey: input.key,
        targetHeadKeyHash: headHash.value, projectionDependencyKeyHashes: [],
        authorityPolicyVersion: 'thread-semantic-v1', labelPolicyVersion: '1',
        retentionClass: 'tenant_memory', sensitivity: 'normal',
      }) }, { revalidateForCommit: async () => {
        const fresh = await forms.read(input.tenantId, capture.refId)
        if (!fresh || fresh.text !== input.text || fresh.sourceHash !== capture.sourceHash) {
          return { eligible: false, disposition: 'rejected', reasonCode: 'OWNER_FORM_SOURCE_CHANGED' }
        }
        return commitValidationFromCandidateValidation(validateAtomicUnitCandidate(candidate, {
          mode: 'activation', expected_tenant_id: input.tenantId,
          subject_resolution: 'resolved', scope_resolution: 'resolved', coverage: 'complete',
          confirmation: 'user_confirmed', actor_competent: true,
          evidence: { [evidenceRefAddress(evidence)]: { source_class: 'user_explicit', freshness: 'current',
            source_lineage: capture.refId, no_ai_usage: false, locator_valid: true } },
        }))
      } }, { resolve: async ({ currentHead }) => {
        if ((currentHead?.headVersion ?? 0) !== currentRevision) throw stale(currentHead?.headVersion ?? 0)
        return { activation: 'activate', headAction: currentHead?.currentUnitId ? 'supersede' : 'select',
          strictWinner: true, reasonCodes: ['OWNER_FORM_SAVED'], authorityClass: 'user_explicit',
          supportState: 'supported', confirmationState: 'user_confirmed', confidenceKind: 'deterministic',
          limitations: [], supersessionTransition: 'user_correct' }
      } }, { fingerprints: runtime.fingerprints, maxTransactionAttempts: 1 }).reconcile(intaken.id)
      if (result.outcome !== 'activated' || !result.unitId || result.head?.currentUnitId !== result.unitId) {
        fail('OWNER_FORM_NOT_ACTIVATED', 409)
      }
      return { unitId: result.unitId, revision: result.head.headVersion, state: 'active' as const }
    }
    return this.db.isTransaction ? write(this.db) : this.db.transaction().execute(write)
  }

  async getCurrentOwnerStatement(input: OwnerStatementScope): Promise<CurrentOwnerStatement | null> {
    await this.authorize(input, false)
    const subject = await findVisibleObjectRefIdentity(this.db, input.tenantId, 'user', input.userId)
    if (!subject) return null
    const head = await readOwnerStatementHead(this.db, input.tenantId, TENANT_WORKSPACE_KEY, subject.id, OWNER_STATEMENT_LABEL, input.key)
    if (!head) return null
    if (head.exposure_state === 'inactive') {
      const capture = await new OwnerFormSourceAdapter(this.db).read(input.tenantId, head.winning_operation_id)
      if (!capture || capture.text.trim()) fail('OWNER_STATEMENT_CURRENT_UNAVAILABLE', 503)
      return { unitId: null, revision: Number(head.head_version), state: 'cleared', text: '', summary: '',
        originalSentence: capture.text, evidence: { sourceRef: `${OWNER_FORM_OBJECT_TYPE}:${capture.id}`,
          quote: capture.text, origin: 'owner_form', fieldKey: capture.key, savedAt: capture.savedAt.toISOString() } }
    }
    const result = await new KnowledgeAtomicReadGateway(this.db).read({
      tenantId: input.tenantId, userId: input.userId, objectType: 'user', objectId: input.userId,
    })
    const record = result?.records.find(row => row.ref === `atomic_unit:${head.current_unit_id}` && row.status === 'active')
    if (!record || record.label_key !== OWNER_STATEMENT_LABEL || record.authority_class !== 'user_explicit') {
      fail('OWNER_STATEMENT_CURRENT_UNAVAILABLE', 503)
    }
    const value = record.value as { type: string; value: string }
    const sources = record.sources as Array<{ source_ref: string }>
    if (value.type !== 'string' || typeof value.value !== 'string' || !sources.length) fail('OWNER_STATEMENT_CURRENT_UNAVAILABLE', 503)
    const sourceRef = sources[0]!.source_ref
    const form = sourceRef.startsWith(OWNER_FORM_OBJECT_TYPE + ':')
      ? await new OwnerFormSourceAdapter(this.db).readObject(input.tenantId, sourceRef.slice(OWNER_FORM_OBJECT_TYPE.length + 1))
      : undefined
    if (sourceRef.startsWith(OWNER_FORM_OBJECT_TYPE + ':') && (!form || form.text !== value.value)) {
      fail('OWNER_STATEMENT_CURRENT_UNAVAILABLE', 503)
    }
    return { unitId: head.current_unit_id, revision: Number(head.head_version), state: 'active',
      text: value.value, summary: value.value, originalSentence: value.value,
      evidence: { sourceRef, quote: value.value, ...(form ? {
        origin: 'owner_form' as const, fieldKey: form.key, savedAt: form.savedAt.toISOString(),
      } : {}) } }
  }
}
