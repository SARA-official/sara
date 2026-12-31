import type { Kysely } from 'kysely'
import type { Database } from '../../config/database'
import { getDatabaseTenantContext } from '../DatabaseTenantContext'
import {
  AtomicUnitConflictError, AtomicUnitFenceError, AtomicUnitStore,
  KyselyAtomicUnitPersistenceAdapter, TENANT_WORKSPACE_KEY, stableOperationId,
  type AtomicUnitHeadRecord, type HeadExposureState, type UnitLifecycleState,
} from './AtomicUnitStore'

export const MEMORY_SOURCE_AUTHORSHIP_UNVERIFIED = 'MEMORY_SOURCE_AUTHORSHIP_UNVERIFIED'

export interface MemoryWriteJudgmentAssessmentInput {
  tenantId: string
  unitId: string
  jobId: string
  attempt: number
  state: 'judged' | 'unjudged_expired'
  reason: string
  sourceAuthorshipUnverified?: boolean
}

/** Append metadata through the canonical history/CAS store; never rewrite an assertion or policy. */
export async function recordMemoryWriteJudgmentState(db: Kysely<Database>, input: MemoryWriteJudgmentAssessmentInput): Promise<boolean> {
  const actor = getDatabaseTenantContext()
  if (actor?.tenantId !== input.tenantId || !actor.userId) throw new AtomicUnitFenceError('Memory judgment assessment requires its tenant actor.')
  const { readSourcePolicy, readChatOriginFence } = await import('../prepared-work/PreparedAtomicUnitChatMaterializationPipelineService')
  const adapter = new KyselyAtomicUnitPersistenceAdapter(db as any, {
    readSourcePolicy: ({ db, tenantId, source }) => readSourcePolicy(db as unknown as Kysely<Database>, tenantId, source.object.objectRefId),
    readOriginFence: ({ db, candidate }) => readChatOriginFence(db as unknown as Kysely<Database>, candidate),
  })
  return appendMemoryWriteJudgmentAssessment(new AtomicUnitStore(adapter), input)
}

const stateForExposure: Record<HeadExposureState, UnitLifecycleState> = {
  active: 'active', contested: 'contradicted', inactive: 'inactive', hidden: 'invalidated',
}

/** Internal store seam for the focused in-memory store proof. */
export async function appendMemoryWriteJudgmentAssessment(store: AtomicUnitStore, input: MemoryWriteJudgmentAssessmentInput): Promise<boolean> {
  if (!Number.isSafeInteger(input.attempt) || input.attempt < 1) throw new AtomicUnitConflictError('Memory judgment attempt is invalid.')
  const operationId = stableOperationId('memory-write-judgment-assessment.v1', {
    tenantId: input.tenantId, unitId: input.unitId, jobId: input.jobId,
    attempt: input.attempt, state: input.state, reason: input.reason,
  })
  return store.transaction(async tx => {
    if (await tx.getAssessmentByOperation(operationId)) return false
    const unit = await tx.getUnit(input.unitId)
    if (!unit || unit.tenantId !== input.tenantId || unit.workspaceKey !== TENANT_WORKSPACE_KEY)
      throw new AtomicUnitConflictError('Memory judgment unit is outside its tenant.')
    // The canonical sequence allocator takes the unit's advisory transaction lock.
    const firstSequence = await tx.nextTransitionSequence(unit.id)
    if (await tx.getAssessmentByOperation(operationId)) return false
    const latest = await tx.getLatestAssessment(unit.id)
    if (!latest || latest.tenantId !== input.tenantId || latest.workspaceKey !== unit.workspaceKey)
      throw new AtomicUnitFenceError('Memory judgment has no current assessment to preserve.')
    const lifecycle = await tx.getLatestTransition(unit.id)
    if (!lifecycle) throw new AtomicUnitFenceError('Memory judgment has no current lifecycle to preserve.')
    const heads = [...await tx.listHeadsForUnit(unit.id)].sort((a,b) => a.key.headKeyHash.localeCompare(b.key.headKeyHash))
    if (heads.length > 32) throw new AtomicUnitConflictError('Memory judgment cannot fence more than 32 heads.')
    for (const head of heads) {
      const live = await tx.getHead(head.key)
      if (!live || !sameHead(live, head) || head.key.tenantId !== unit.tenantId || head.key.workspaceKey !== unit.workspaceKey ||
          head.currentUnitId !== unit.id || head.currentAssessmentId !== latest.id)
        throw new AtomicUnitFenceError('Memory judgment lost the current assessment/head fence.')
      const expectedState = head.exposureState === 'hidden' ? lifecycle.nextState : stateForExposure[head.exposureState]
      if (expectedState !== lifecycle.nextState || head.exposureState === 'hidden' && !['invalidated','expired','archived'].includes(lifecycle.nextState))
        throw new AtomicUnitFenceError('Memory judgment head and lifecycle disagree.')
    }
    const now = new Date(), assessmentId = stableOperationId('memory-write-judgment-assessment-row.v1', operationId)
    const limitations = [...latest.limitations.filter(value => !value.startsWith('memory_write_judgment=')),
      `memory_write_judgment=${input.state}`]
    if (input.sourceAuthorshipUnverified && !limitations.includes(MEMORY_SOURCE_AUTHORSHIP_UNVERIFIED)) {
      limitations.push(MEMORY_SOURCE_AUTHORSHIP_UNVERIFIED)
    }
    await tx.appendAssessment({ ...latest, id: assessmentId, operationId, createdAt: now,
      authorityClass: input.sourceAuthorshipUnverified ? 'source_explicit' : latest.authorityClass,
      confirmationState: input.sourceAuthorshipUnverified ? 'unreviewed' : latest.confirmationState,
      limitations,
      assessorKind: 'deterministic_lifecycle', assessorVersion: 'memory-write-rejudgment.v1' })
    const transitionOperation = stableOperationId('memory-write-judgment-state-transition.v1', operationId)
    await tx.appendTransition({ id: stableOperationId('memory-write-judgment-transition-row.v1', transitionOperation),
      tenantId: unit.tenantId, workspaceKey: unit.workspaceKey, unitId: unit.id,
      sequence: firstSequence, previousState: lifecycle.nextState, nextState: lifecycle.nextState,
      transitionType: 'reassessed', reasonCode: 'MEMORY_WRITE_JUDGMENT_STATE', actorType: 'deterministic_lifecycle',
      operationId: transitionOperation, effectiveAt: now, createdAt: now })
    for (const head of heads) {
      const headOperation = stableOperationId('memory-write-judgment-head-transition.v1', { operationId, headKey: head.key.headKeyHash })
      await tx.appendTransition({ id: stableOperationId('memory-write-judgment-transition-row.v1', headOperation),
        tenantId: unit.tenantId, workspaceKey: unit.workspaceKey, unitId: unit.id,
        sequence: await tx.nextTransitionSequence(unit.id), previousState: lifecycle.nextState, nextState: lifecycle.nextState,
        transitionType: 'head_reaffirmed', reasonCode: 'MEMORY_WRITE_JUDGMENT_STATE', actorType: 'deterministic_lifecycle',
        operationId: headOperation, headKey: head.key,
        priorHeadUnitId: head.currentUnitId, nextHeadUnitId: head.currentUnitId,
        priorAssessmentId: head.currentAssessmentId, nextAssessmentId: assessmentId,
        priorContradictionGroupId: head.contradictionGroupId, nextContradictionGroupId: head.contradictionGroupId,
        priorHeadExposureState: head.exposureState, nextHeadExposureState: head.exposureState,
        expectedHeadVersion: head.headVersion, resultingHeadVersion: head.headVersion + 1, effectiveAt: now, createdAt: now })
      const { key: _key, headVersion: _version, ...unchanged } = head
      const updated = await tx.compareAndSetHead({ key: head.key, expectedVersion: head.headVersion,
        next: { ...unchanged, currentAssessmentId: assessmentId, winningOperationId: headOperation, updatedAt: now } })
      if (!updated) throw new AtomicUnitFenceError('Memory judgment lost a head version fence.')
    }
    return true
  })
}

function sameHead(a: AtomicUnitHeadRecord, b: AtomicUnitHeadRecord): boolean {
  return a.headVersion === b.headVersion && a.currentUnitId === b.currentUnitId &&
    a.currentAssessmentId === b.currentAssessmentId && a.exposureState === b.exposureState &&
    a.contradictionGroupId === b.contradictionGroupId
}
