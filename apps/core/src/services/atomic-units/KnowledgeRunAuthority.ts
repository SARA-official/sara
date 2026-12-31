import { sql } from 'kysely'
import { agentSessionScope, knowledgeWriteTurnFence, lockKnowledgeRunLease, getKnowledgeWriterStep, lockKnowledgeSourceRun } from '../../db/repositories/agentSession'
import type { Kysely } from 'kysely'
import { findRunSourceVisibility, findWithheldKnowledgeSources } from '../../db/repositories/objectRef'
import type { Database } from '../../config/database'
import { getDatabaseTenantContext, type CanonicalAgentOperationIdentity } from '../DatabaseTenantContext'
import { verifiedProactiveOperationPrincipal } from '../ProactivePolicy'
import { TenantAccessService } from '../TenantAccessService'
import { admittedPlannerQuestionTurn, plannerQuestionCarrierCandidate } from '../chat/PlannerQuestionCarrier'

export interface KnowledgeRunScope {
  queuedMemoryAfterReply?: boolean
  tenantId: string; userId: string; sessionId: string; runId: string
  stepId: string; leaseOwner: string; leaseGeneration: number
  threadId?: string | null; turnId?: string | null; sourceMessageId?: string | null
}
export class KnowledgeRunAuthorityError extends Error {}

// This is part of the existing run admission. Only a host-reported problem
// matters. A successful projection or an ordinary partial page is not a failure.
function programReadIssue(scope: KnowledgeRunScope) {
  return sql<boolean>`EXISTS (
    SELECT 1 FROM agent_session_step s
    LEFT JOIN agent_session_context_block b ON b.tenant_id=s.tenant_id AND b.session_id=s.session_id
      AND b.id=s.id AND b.block_type='chat_program_memory_evidence'
    WHERE s.tenant_id=${scope.tenantId}::uuid AND s.session_id=${scope.sessionId}::uuid
      AND s.run_id=${scope.runId}::uuid AND s.tool_key='code.run'
      AND ((s.status='failed' AND s.result_status='error' AND s.created_at >= turn.created_at) OR (
      b.metadata->>'turnId'=turn.id::text AND b.metadata->>'sourceMessageId'=turn.user_message_id::text
      AND jsonb_path_exists(b.metadata, '$.reads[*].host ? (@.shape == "invalid_result_shape" ||
        @.status == "denied" || @.status == "failed" || @.status == "invalid_result_shape")')))
  )`.as('program_read_issue')
}

/** Shared live-run admission for memory and planner reports. Payloads cannot mint this identity. */
export async function requireKnowledgeRunAuthority(db: Kysely<Database>, scope: KnowledgeRunScope) {
  const row = await lockKnowledgeSourceRun(agentSessionScope(scope.tenantId, db), scope)
  if (!row) throw new KnowledgeRunAuthorityError('Kein laufender Lauf vorhanden.')
  if (row.finished_at) throw new KnowledgeRunAuthorityError('Lauf beendet.')
  const runSource = await findRunSourceVisibility(db, scope.tenantId, scope.runId)
  if (runSource?.no_ai_usage || runSource?.deleted_at ||
      (runSource && ['restricted', 'audit_only'].includes(runSource.visibility_scope)))
    throw new KnowledgeRunAuthorityError('Laufquelle nicht zum Lernen freigegeben.')
  const context = getDatabaseTenantContext()
  if (context?.tenantId !== scope.tenantId || (context.userId && context.userId !== scope.userId))
    throw new KnowledgeRunAuthorityError('Auftraggeber nicht berechtigt: fremder Mandantenkontext.')
  const access = await new TenantAccessService({ db }).resolveTenantContextFresh({
    userId: scope.userId, requestedTenantId: scope.tenantId,
  })
  if (access.tenantId !== scope.tenantId || !access.memberships.some(member =>
    member.tenant_id === scope.tenantId && ['admin', 'user'].includes(member.role)))
    throw new KnowledgeRunAuthorityError('Auftraggeber nicht berechtigt.')
  const step = await getKnowledgeWriterStep(agentSessionScope(scope.tenantId, db), scope)
  if (!step) throw new KnowledgeRunAuthorityError('Kein aktueller Laufschritt vorhanden.')
  if (row.chat_turn_id) {
    const turn = await db.selectFrom('chat_turn as turn')
      .innerJoin('chat_messages as message', 'message.id', 'turn.user_message_id')
      .innerJoin('chat_threads as thread', 'thread.id', 'turn.thread_id')
      .leftJoin('chat_messages as final_reply', 'final_reply.id', 'turn.final_message_id')
      .select(['turn.id', 'turn.thread_id', 'turn.user_message_id', 'turn.cancel_requested_at', 'turn.status',
        'turn.final_message_id', 'turn.requested_by_user_id', 'turn.active_run_id', 'turn.agent_id', 'message.role',
        'message.content', 'message.semantic_type', 'message.message_key',
        'message.ai_context_enabled', 'message.deleted_at', 'message.superseded_by_message_id',
        'final_reply.agent_session_run_id as reply_agent_session_run_id', 'final_reply.role as reply_role',
        'final_reply.deleted_at as reply_deleted_at',
        'thread.visibility', 'thread.owner_user_id', 'thread.is_archived'])
      .select(() => [programReadIssue(scope)])
      .where('turn.tenant_id', '=', scope.tenantId).where('thread.tenant_id', '=', scope.tenantId)
      .where('turn.id', '=', row.chat_turn_id).where('turn.agent_session_id', '=', scope.sessionId)
      .where(knowledgeWriteTurnFence(scope.runId, scope.queuedMemoryAfterReply)).executeTakeFirst()
    if (turn?.cancel_requested_at) throw new KnowledgeRunAuthorityError('Lauf abgebrochen.')
    if (!turn || row.session_type !== 'chat' || row.source_entity_type !== 'chat_thread' ||
        row.source_entity_id !== scope.threadId || turn.agent_id !== row.agent_id || turn.id !== scope.turnId || turn.thread_id !== scope.threadId ||
        turn.user_message_id !== scope.sourceMessageId || turn.requested_by_user_id !== scope.userId ||
        (turn.final_message_id !== null && (turn.reply_agent_session_run_id !== scope.runId ||
          turn.reply_role !== 'assistant' || turn.reply_deleted_at !== null)) ||
        !turn.ai_context_enabled || turn.deleted_at || turn.superseded_by_message_id || turn.is_archived ||
        (turn.visibility === 'private' && turn.owner_user_id !== scope.userId))
      throw new KnowledgeRunAuthorityError('Kein laufender berechtigter Chat-Turn vorhanden.')
    const withheld = await findWithheldKnowledgeSources(db, scope.tenantId, scope, turn.role)
    if (withheld.rows[0]?.withheld !== false) throw new KnowledgeRunAuthorityError('Quellnachricht nicht zum Lernen freigegeben.')
    if (turn.role === 'system') {
      const identity = context.canonicalAgentOperation
      if (!identity || identity.runId !== scope.runId || identity.sessionId !== scope.sessionId ||
          identity.turnId !== scope.turnId || identity.threadId !== scope.threadId ||
          identity.leaseOwner !== scope.leaseOwner || identity.leaseGeneration !== scope.leaseGeneration)
        throw new KnowledgeRunAuthorityError('Auftraggeber nicht berechtigt: Weckruf-Identität fehlt oder ist fremd.')
      if (plannerQuestionCarrierCandidate(turn)) {
        const planner = identity.tenantId === scope.tenantId && identity.userId === scope.userId &&
          identity.agentId === row.agent_id && await db.selectFrom('chat_turn').select('id')
            .where('tenant_id', '=', scope.tenantId).where('id', '=', turn.id)
            .where(admittedPlannerQuestionTurn(db, 'chat_turn')).executeTakeFirst()
        if (!planner) throw new KnowledgeRunAuthorityError('Planner question source is not authorized.')
        await requireOrdinaryLease(db, scope)
        return { origin: 'chat' as const, agentId: row.agent_id, userMessage: null, plannerQuestion: true as const }
      }
      if (!(await verifiedProactiveOperationPrincipal(db, scope.tenantId, row.agent_id, identity))) {
        // Diagnostics only after the canonical verifier denied admission; these checks grant nothing.
        if (!row.lease_expires_at || new Date(row.lease_expires_at).getTime() <= Date.now())
          throw new KnowledgeRunAuthorityError('Lease abgelaufen.')
        if (row.lease_owner !== scope.leaseOwner) throw new KnowledgeRunAuthorityError('Lease-Besitzer stimmt nicht.')
        if (row.lease_generation !== scope.leaseGeneration) throw new KnowledgeRunAuthorityError('Lease-Generation stimmt nicht.')
        throw new KnowledgeRunAuthorityError('Weckruf-Laufautorität nicht belegt: Snapshot oder Quellbindung ungültig.')
      }
      return { origin: 'proactive_wake' as const, agentId: row.agent_id, userMessage: null }
    }
    if (turn.role !== 'user') throw new KnowledgeRunAuthorityError('Keine berechtigte Nutzernachricht vorhanden.')
    await requireOrdinaryLease(db, scope)
    return { origin: 'chat' as const, agentId: row.agent_id, userMessage: turn.content,
      ...(turn.program_read_issue && { programReadIssue: true as const }),
      ...(turn.status === 'failed' ? { replyFailure: 'schema_validation_failed' as const } : {}) }
  }
  if (scope.turnId || scope.threadId || scope.sourceMessageId || row.session_type === 'chat')
    throw new KnowledgeRunAuthorityError('Kein passender Hintergrundlauf vorhanden.')
  const identity: CanonicalAgentOperationIdentity | null | undefined = context.canonicalAgentOperation
  if (!identity || identity.runId !== scope.runId || identity.sessionId !== scope.sessionId ||
      identity.userId !== scope.userId || identity.agentId !== row.agent_id || identity.tenantId !== scope.tenantId)
    throw new KnowledgeRunAuthorityError('Auftraggeber des Hintergrundlaufs nicht berechtigt.')
  await requireOrdinaryLease(db, scope)
  return { origin: 'background_run' as const, agentId: row.agent_id, userMessage: null }
}

async function requireOrdinaryLease(db: Kysely<Database>, scope: KnowledgeRunScope) {
  const live = await lockKnowledgeRunLease(agentSessionScope(scope.tenantId, db), scope)
  if (!live.rows.length) throw new KnowledgeRunAuthorityError('Lauf-Lease abgelaufen oder nicht mehr gültig.')
}
