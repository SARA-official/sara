import { readCorrectionReceipt, readCorrectionUnits, readOwnedCorrectionEvidence, readCorrectionHeads, readCorrectionEdges, readCorrectionLineage } from '../../db/repositories/atomicUnitCorrectionEvidence'
import { sql, type Kysely, type Transaction } from 'kysely'
import { z } from 'zod'
import type { Database } from '../../config/database'
import { AtomicUnitGovernedActionError } from './AtomicUnitGovernedActionCoordinator'
import { KyselyAtomicUnitAu7GovernanceGate, requireAtomicUnitAu7Decision } from './AtomicUnitAu7Governance'
import { CHAT_NOTE_RETIREMENT_SCOPE, isOwnedChatNoteRetraction } from './ChatNoteRetractionPolicy'
import { KnowledgeRetractionService } from './KnowledgeRetractionService'
import { KyselyAtomicUnitPersistenceAdapter, TENANT_WORKSPACE_KEY, canonicalJson, stableHash, stableOperationId } from './AtomicUnitStore'

const requestSchema = z.object({
  tenantId: z.string().uuid(), userId: z.string().uuid(), unitId: z.string().uuid(),
  correctedUnitId: z.string().uuid(), correctionOperationId: z.string().uuid(),
  evidenceUnitIds: z.array(z.string().uuid()).min(1).max(16),
  requestId: z.string().trim().min(1).max(128),
})
export type ChatNoteCorrectionEvidenceRequest = z.infer<typeof requestSchema>
type Trx = Transaction<Database>
function denied(code: string, message: string): never { throw new AtomicUnitGovernedActionError(code, message, code === 'AU7_OPERATION_DENIED' ? 403 : 409) }

/** Provenance-only edges after a completed owner correction. This is not a second correction,
 * a public tool form, an activation, or permission to modify the referenced owner assertions.
 */
export class ChatNoteCorrectionEvidenceService {
  constructor(private readonly db: Kysely<Database>) {}

  private async policy(trx: Trx, input: ChatNoteCorrectionEvidenceRequest) {
    const decision = await requireAtomicUnitAu7Decision({
      gate: new KyselyAtomicUnitAu7GovernanceGate(trx), operation: 'governed_update', minimumStage: 'canary',
      scope: { tenantId: input.tenantId, consumerId: 'object-wiki', objectFamily: 'chat_thread',
        profileId: 'object_wiki.v1', labelKey: 'sara.chat_note', sourceClass: 'current-policy-visible-lineage',
        capabilityId: 'semantics.wiki.edit', capabilityVersion: '1.0.0' },
    })
    if (decision.decisionRevision !== CHAT_NOTE_RETIREMENT_SCOPE.decision_revision)
      denied('AU7_OPERATION_DENIED', 'The current notebook decision does not authorize this provenance append.')
    return stableHash('chat-note-correction-evidence-policy-v1', decision)
  }

  private async evidenceReceipts(input: ChatNoteCorrectionEvidenceRequest, db: Kysely<Database> = this.db) {
    const receipts = await new KnowledgeRetractionService(db).readReceiptUnits(input, input.evidenceUnitIds)
    if (input.evidenceUnitIds.some(id => {
      const receipt = receipts.get(id)
      return !receipt?.activated || receipt.exposure_state !== 'active'
    })) denied('AU7_EVIDENCE_UNREADABLE', 'Every evidence unit must still be an authorized current assertion.')
  }

  async append(raw: ChatNoteCorrectionEvidenceRequest) {
    const input = requestSchema.parse(raw)
    input.evidenceUnitIds = [...new Set(input.evidenceUnitIds)].sort()
    if (this.db.isTransaction) denied('AU7_OUTER_DATABASE_REQUIRED', 'Correction evidence requires its own transaction.')
    if (input.unitId === input.correctedUnitId || input.evidenceUnitIds.some(id => [input.unitId, input.correctedUnitId].includes(id)))
      denied('AU7_INVALID_TARGET', 'Correction history and its evidence must be distinct units.')
    if (stableOperationId('atomic-unit-governed-correction-unit-v1', input.correctionOperationId) !== input.correctedUnitId)
      denied('AU7_CORRECTION_RECEIPT_REQUIRED', 'The replacement is not bound to the correction operation.')
    // AU4 owns value/source admission; no value is exposed in this service's result.
    await this.evidenceReceipts(input)
    const unitIds = [input.unitId, input.correctedUnitId, ...input.evidenceUnitIds].sort()
    return this.db.transaction().execute(async trx => {
      for (const id of unitIds)
        await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`${input.tenantId}:unit:${id}`},0))`.execute(trx)
      // Same mutex as AtomicUnitStore.nextTransitionSequence, acquired before mutable
      // references/heads to preserve the lifecycle writer's sequence -> head lock order.
      // Canonical nextTransitionSequence re-enters it for the final append below.
      for (const id of unitIds)
        await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`atomic-unit-transition-sequence:${id}`},0))`.execute(trx)
      const members = await trx.selectFrom('user_roles').select('role').where('tenant_id', '=', input.tenantId)
        .where('user_id', '=', input.userId).where('role', 'in', ['admin', 'user']).forShare().execute()
      if (!members.length) denied('AU7_OPERATION_DENIED', 'A current write membership is required.')
      const policy = await this.policy(trx, input)
      if (await isOwnedChatNoteRetraction(trx, { tenantId: input.tenantId, actorUserId: input.userId, targetId: input.unitId }) !== true)
        denied('AU7_OPERATION_DENIED', 'The corrected history is not a current readable owned notebook.')
      const receipt = await readCorrectionReceipt(trx, input)
      if (receipt.rows.length !== 1 || receipt.next !== null) denied('AU7_CORRECTION_RECEIPT_REQUIRED', 'One completed matching notebook correction is required.')
      const units = await readCorrectionUnits(trx, input, unitIds)
      if (units.rows.length !== unitIds.length) denied('AU7_STALE_POLICY', 'A correction or evidence unit is no longer readable.')
      const prior = units.rows.find(row => row.id === input.unitId)!, corrected = units.rows.find(row => row.id === input.correctedUnitId)!
      if (prior.label_key !== 'sara.chat_note' || corrected.label_key !== prior.label_key ||
          corrected.subject_object_ref_id !== prior.subject_object_ref_id ||
          corrected.primary_scope_object_ref_id !== prior.primary_scope_object_ref_id ||
          corrected.creation_operation_id !== stableOperationId('atomic-unit-governed-correction-unit-operation-v1', input.correctionOperationId))
        denied('AU7_CORRECTION_RECEIPT_REQUIRED', 'The corrected notebook does not retain its exact original scope.')
      if (units.rows.some(row => input.evidenceUnitIds.includes(row.id) && !['chat.stable_constraint', 'chat.source_fact'].includes(row.label_key)))
        denied('AU7_INVALID_TARGET', 'Only current owner facts or stable constraints may be linked as correction evidence.')
      const lineage = await this.lineage(trx, input, unitIds)
      const refs = [...new Set([...units.rows.flatMap(row => [row.subject_object_ref_id, row.primary_scope_object_ref_id,
        ...(row.value_object_ref_id ? [row.value_object_ref_id] : [])]), ...lineage.map(row => row.object_ref_id)])].sort()
      const lockedRefs = await trx.selectFrom('object_ref').select(['id', 'no_ai_usage', 'deleted_at', 'visibility_scope'])
        .where('tenant_id', '=', input.tenantId).where('id', 'in', refs).orderBy('id').forShare().execute()
      if (lockedRefs.length !== refs.length || lockedRefs.some(ref => ref.no_ai_usage || ref.deleted_at !== null || !['tenant', 'scope'].includes(ref.visibility_scope)))
        denied('AU7_STALE_POLICY', 'A correction/evidence reference is deleted, restricted or unavailable.')
      // Readable shared facts are not necessarily this owner's evidence. Reference
      // identities are already pinned above; pin owned chat subjects through an inner
      // join as well, so archive/owner changes cannot race the provenance append.
      const ownedEvidence = await readOwnedCorrectionEvidence(trx, input)
      if (ownedEvidence.rows.length !== input.evidenceUnitIds.length || input.evidenceUnitIds.some(id =>
        !ownedEvidence.rows.some(row => row.unit_id === id)))
        denied('AU7_OPERATION_DENIED', 'Correction evidence must belong to this owner or an owned unarchived chat.')
      const currentLineage = await this.lineage(trx, input, unitIds)
      if (canonicalJson(lineage) !== canonicalJson(currentLineage)) denied('AU7_STALE_POLICY', 'Evidence lineage changed while preparing the append.')
      const { rows: heads } = await readCorrectionHeads(trx, input, unitIds)
      if (heads.some(head => head.current_unit_id === input.unitId) || input.evidenceUnitIds.some(id =>
        !heads.some(head => head.current_unit_id === id && head.exposure_state === 'active') ||
        heads.some(head => head.current_unit_id === id && head.exposure_state !== 'active')))
        denied('AU7_STALE_HEAD', 'The retired note or current evidence head changed.')
      // Re-read through AU4 in the transaction after mutable reference/head fences are held.
      // This includes fresh policy/mailbox access beyond the metadata version/NoAI checks.
      await this.evidenceReceipts(input, trx)
      const actor = await trx.selectFrom('object_ref').select('id').where('tenant_id', '=', input.tenantId)
        .where('object_type', '=', 'user').where('object_id', '=', input.userId).where('deleted_at', 'is', null)
        .where('no_ai_usage', '=', false).forShare().execute()
      if (actor.length !== 1) denied('AU7_OPERATION_DENIED', 'The correction actor reference is unavailable.')
      const adapter = new KyselyAtomicUnitPersistenceAdapter(trx as never, {
        readSourcePolicy: async () => undefined, readOriginFence: async () => undefined,
      })
      return adapter.transaction(async store => {
        // Canonical sequence mutexes are held alongside the unit-action mutexes; never lock
        // append-only atomic_unit or history rows (sara_app intentionally has no UPDATE there).
        for (const id of unitIds) await store.nextTransitionSequence(id)
        if ((await store.getLatestTransition(input.unitId))?.nextState !== 'superseded')
          denied('AU7_STALE_HEAD', 'Only an already-superseded note can receive correction evidence.')
        const replacementState = (await store.getLatestTransition(input.correctedUnitId))?.nextState
        if (!replacementState || !['inactive', 'active'].includes(replacementState))
          denied('AU7_STALE_HEAD', 'The replacement note is no longer in its corrected state.')
        for (const id of input.evidenceUnitIds) {
          const state = (await store.getLatestTransition(id))?.nextState
          if (!state || !['inactive', 'active'].includes(state)) denied('AU7_STALE_HEAD', 'An evidence assertion was retired.')
        }
        const edges = input.evidenceUnitIds.map(evidenceUnitId => ({
          evidenceUnitId, operationId: stableOperationId('chat-note-correction-evidence-v1', {
            tenantId: input.tenantId, unitId: input.unitId, correctionOperationId: input.correctionOperationId, evidenceUnitId,
          }),
        }))
        const { rows: existing } = await readCorrectionEdges(trx, input, edges)
        for (const row of existing) {
          const edge = edges.find(entry => entry.operationId === row.transition_operation_id)!
          if (row.unit_id !== input.unitId || row.superseding_unit_id !== edge.evidenceUnitId ||
              row.transition_type !== 'evidence_changed' || row.previous_state !== 'superseded' || row.next_state !== 'superseded' ||
              row.reason_code !== 'OWNER_CORRECTION_EVIDENCE' || row.actor_type !== 'human_user' || row.actor_object_ref_id !== actor[0]!.id)
            denied('AU7_IDEMPOTENCY_CONFLICT', 'A correction evidence edge has incompatible persisted content.')
        }
        if (existing.length && existing.length !== edges.length)
          denied('AU7_STALE_HEAD', 'Partial correction evidence history must be investigated, not silently completed.')
        const linkIds: string[] = existing.map(row => row.id)
        if (!existing.length) for (const edge of edges) {
          const id = stableOperationId('chat-note-correction-evidence-row-v1', edge.operationId), now = new Date()
          const inserted = await store.appendTransition({ id, tenantId: input.tenantId, workspaceKey: TENANT_WORKSPACE_KEY,
            unitId: input.unitId, sequence: await store.nextTransitionSequence(input.unitId), previousState: 'superseded', nextState: 'superseded',
            transitionType: 'evidence_changed', reasonCode: 'OWNER_CORRECTION_EVIDENCE', actorType: 'human_user',
            actorObjectRef: { objectRefId: actor[0]!.id, objectType: 'user', objectId: input.userId },
            operationId: edge.operationId, supersedingUnitId: edge.evidenceUnitId, effectiveAt: now, createdAt: now })
          if (inserted !== 'inserted') denied('AU7_IDEMPOTENCY_CONFLICT', 'Correction evidence changed during append.')
          linkIds.push(id)
        }
        if (await this.policy(trx, input) !== policy) denied('AU7_STALE_POLICY', 'The notebook decision changed during append.')
        return { status: 'correction_evidence_linked' as const, exactRetry: existing.length === edges.length,
          unitId: input.unitId, correctedUnitId: input.correctedUnitId, correctionActionId: receipt.rows[0]!.id,
          linkIds, evidenceUnitIds: input.evidenceUnitIds }
      })
    })
  }

  private async lineage(trx: Trx, input: ChatNoteCorrectionEvidenceRequest, unitIds: string[]) {
    const result = await readCorrectionLineage(trx, input, unitIds)
    if (unitIds.some(id => !result.rows.some(row => row.unit_id === id)) || result.rows.some(row =>
      row.current_version === null || row.current_hash === null || row.deleted || row.no_ai_usage !== false ||
      row.source_version !== row.current_version || row.source_hash.toLowerCase() !== row.current_hash))
      denied('AU7_STALE_POLICY', 'Correction/evidence sources are unavailable, changed or disallow AI use.')
    return result.rows
  }
}
