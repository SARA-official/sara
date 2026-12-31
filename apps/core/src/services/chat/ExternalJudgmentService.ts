import { randomUUID } from 'node:crypto'
import { runtimeEventDedupId } from '../../ai-employees/canonical/runtime/emitRuntimeEvent'
import { agentSessionScope, upsertMemoryPassExecutionRun } from '../../db/repositories/agentSession'
import { PreparedWorkLedgerService } from '../prepared-work/PreparedWorkLedgerService'
import { ChatMemoryPassProposalCheckpoint } from './memory-pass/ChatMemoryPassProposalCheckpoint'
import { ChatMemoryPassExecutor } from './memory-pass/ChatMemoryPassExecutor'
import type { ChatMemoryPassSource } from './memory-pass/ChatMemoryPassTrigger'
import { sql, type Kysely } from 'kysely'
import { z } from 'zod'
import type { Database } from '../../config/database'
import { getCanonicalAgentToolRegistryEntry } from '../../ai-employees/canonical/tools/registry'
import { KnowledgeDoorError } from '../atomic-units/KnowledgeDoorService'
import { findExternalThread } from './ExternalTurnEntryService'
import { externalPassCommitRequestSchema, externalPassPendingRequestSchema, externalPassPendingResponseSchema,
  externalPassRequestRequestSchema, externalPassRequestResponseSchema } from './memoryContracts'
import { ChatNoteService, matchesChatNoteReplacementTarget } from '../atomic-units/ChatNoteService'
import { runWithDatabaseTenantContext } from '../DatabaseTenantContext'
import { redactSensitiveText } from '../logging/SensitiveLogRedaction'
import { PARKED_THOUGHTS, PARKED_WORKING_NOTES, renderChatMemoryPassThoughts, renderChatMemoryPassWorkingNotes } from './memory-pass/ChatMemoryPassRequestBuilder'
import type { MemoryPassProposal } from './memory-pass/ChatMemoryPassProposalCheckpoint'
import type { MemoryCommitEntryResult } from '../atomic-units/MemoryCommitService'

type Actor = { tenantId: string; actorUserId: string; actorRole: string }

function rejectedEntries(entries: MemoryCommitEntryResult[]) {
  return entries.filter(entry => entry.outcome === 'rejected' || entry.outcome === 'unconfirmed')
    .map(entry => ({
      ref: entry.ref,
      kind: entry.kind,
      error_code: entry.error_code ?? entry.limitations?.[0] ?? 'KNOWLEDGE_WRITE_OUTCOME_UNVERIFIED',
    }))
}

export async function externalPassRequest(db: Kysely<Database>, actor: Actor, input: unknown) {
  const parsed = externalPassRequestRequestSchema.safeParse(input)
  if (!parsed.success || !z.string().uuid().safeParse(parsed.data.checkpoint_id).success) {
    throw new KnowledgeDoorError('EXTERNAL_CHECKPOINT_NOT_FOUND', 404)
  }
  const row = await db.selectFrom('agent_session_context_block as block')
    .innerJoin('agent_session as session', join => join.onRef('session.id', '=', 'block.session_id')
      .onRef('session.tenant_id', '=', 'block.tenant_id'))
    .select(['block.id', 'block.content', 'block.metadata'])
    .where('block.tenant_id', '=', actor.tenantId).where('block.id', '=', parsed.data.checkpoint_id)
    .where('block.block_type', '=', 'chat_memory_pass_proposal').where('session.session_type', '=', 'external')
    .executeTakeFirst()
  if (!row) throw new KnowledgeDoorError('EXTERNAL_CHECKPOINT_NOT_FOUND', 404)
  if (row.metadata?.state !== 'awaiting_external_judgment') {
    throw new KnowledgeDoorError('EXTERNAL_CHECKPOINT_NOT_AWAITING', 409)
  }
  try {
    const content: unknown = JSON.parse(row.content)
    const parked = z.object({ request: z.unknown(), proposal: z.object({ payload: z.unknown() }).optional() }).parse(content)
    const result = externalPassRequestResponseSchema.parse({ checkpoint_id: row.id, request: parked.request,
      schema: getCanonicalAgentToolRegistryEntry('memory_commit').inputSchema })
    const marker = `\n${PARKED_WORKING_NOTES}\n`
    const index = result.request.instruction.lastIndexOf(marker)
    if (index >= 0) {
      const offer = (parked.proposal?.payload as MemoryPassProposal | undefined)?.candidates?.workingNotes ?? []
      const source = z.object({ tenantId: z.string().uuid(), requestedByUserId: z.string().uuid(),
        threadId: z.string().uuid() }).parse(row.metadata.source)
      if (source.tenantId !== actor.tenantId) throw new Error('MEMORY_PASS_SCOPE_MISMATCH')
      const scope = { tenantId: source.tenantId, userId: source.requestedByUserId }
      const notebook = await runWithDatabaseTenantContext({ ...scope, tenantRole: 'user' }, () =>
        new ChatNoteService(db).readCurrent({ ...scope, threadId: source.threadId, includeReplacementTargets: true,
          ...(offer.length ? { coverageScope: { ...scope, exactUnitIds: offer.map(note => note.unitId) } } : {}) })).catch(() => undefined)
      const targets = offer.filter(note => notebook?.replacementTargets?.some(current => matchesChatNoteReplacementTarget(current, note)))
      const withheld = offer.length - targets.length
      const notes = renderChatMemoryPassWorkingNotes({ targets,
        status: !notebook ? 'unavailable' : notebook.complete && !withheld ? 'complete' : 'partial',
        omitted: notebook?.complete ? withheld : null })
      result.request.instruction = result.request.instruction.slice(0, index + 1) + notes +
        result.request.instruction.slice(index + marker.length - 1)
    }
    if (result.request.instruction.includes(`\n${PARKED_THOUGHTS}\n`)) {
      const source = z.object({
        tenantId: z.string().uuid(), requestedByUserId: z.string().uuid(), threadId: z.string().uuid(),
        sessionId: z.string().uuid(), turnId: z.string().uuid(), sourceRunId: z.string().uuid(),
        userMessageId: z.string().uuid(), replyMessageId: z.string().uuid(),
      }).parse(row.metadata.source)
      if (source.tenantId !== actor.tenantId || source.requestedByUserId !== actor.actorUserId)
        throw new Error('MEMORY_PASS_SCOPE_MISMATCH')
      const { readMemoryPassThoughtsContext } = await import('../ProactiveThoughtService')
      const thoughts = await readMemoryPassThoughtsContext(db, source)
      result.request.instruction = result.request.instruction.replace(`\n${PARKED_THOUGHTS}\n`,
        () => `\n${redactSensitiveText(renderChatMemoryPassThoughts(thoughts))}\n`)
    }
    return result
  } catch {
    throw new KnowledgeDoorError('EXTERNAL_CHECKPOINT_INVALID', 500)
  }
}

export async function externalPassCommit(db: Kysely<Database>, actor: Actor, input: unknown) {
  const parsed = externalPassCommitRequestSchema.safeParse(input)
  if (!parsed.success) return {
    status: 'rejected' as const,
    errors: parsed.error.issues.map(issue => ({
      path: issue.path,
      code: issue.code,
      // Zod's unrecognized-key message includes the submitted key names.
      ...(issue.code === 'unrecognized_keys' ? {} : { message: issue.message }),
    })),
    stored: [], rejected: [],
  }
  const { checkpoint_id: checkpointId, arguments: args, pages } = parsed.data
  if (!z.string().uuid().safeParse(checkpointId).success) throw new KnowledgeDoorError('EXTERNAL_CHECKPOINT_NOT_FOUND', 404)
  const started = Date.now(), workerId = `external-judgment:${process.pid}:${randomUUID()}`
  const read = (conn: Kysely<Database>) => conn.selectFrom('agent_session_context_block as block')
    .innerJoin('agent_session as session', join => join.onRef('session.id', '=', 'block.session_id')
      .onRef('session.tenant_id', '=', 'block.tenant_id'))
    .select(['block.id', 'block.metadata']).where('block.tenant_id', '=', actor.tenantId)
    .where('block.id', '=', checkpointId).where('block.block_type', '=', 'chat_memory_pass_proposal')
    .where('session.session_type', '=', 'external')
  const readEntries = async (trx: Kysely<Database>, turnId: string): Promise<MemoryCommitEntryResult[]> => {
    const step = await trx.selectFrom('agent_session_step').select('result_json').where('tenant_id', '=', actor.tenantId)
      .where('id', '=', runtimeEventDedupId('chat-memory-pass-step', actor.tenantId, turnId)).executeTakeFirst()
    const entries = step?.result_json?.tool_result?.entries
    return Array.isArray(entries) ? entries : []
  }
  const finish = async (trx: Kysely<Database>, metadata: any) => {
    const job = await trx.selectFrom('prepared_job').select(['status', 'error_json', 'metrics_json'])
      .where('tenant_id', '=', actor.tenantId).where('id', '=', metadata.prepared_job_id).executeTakeFirst()
    if (!job || !['completed', 'permanent_error', 'skipped', 'cancelled'].includes(job.status)) return null
    const entries = await readEntries(trx, metadata.source.turnId)
    const stored = entries.flatMap(entry => typeof entry.unit_id === 'string' ? [{ kind: entry.kind, unit_id: entry.unit_id }] : [])
    const rejected = rejectedEntries(entries)
    const result = job.status === 'completed' ? { status: 'committed' as const, stored, rejected } : {
      status: 'rejected' as const, errors: [{ code: job.error_json?.cause_code ?? job.metrics_json?.memory_pass?.reason ?? 'MEMORY_PASS_NOT_COMMITTED' }], stored, rejected,
    }
    await trx.updateTable('agent_session_context_block').set({ metadata: sql`metadata || jsonb_build_object('external_commit_result', ${JSON.stringify({ ...result, duration_ms: Date.now() - started })}::jsonb)` })
      .where('tenant_id', '=', actor.tenantId).where('id', '=', checkpointId).execute()
    return result
  }
  const initial = await db.transaction().execute(async trx => {
    const row = await read(trx).forUpdate('block').executeTakeFirst()
    if (!row) throw new KnowledgeDoorError('EXTERNAL_CHECKPOINT_NOT_FOUND', 404)
    const metadata = row.metadata as any
    if (metadata.external_commit_result) {
      const { duration_ms: _duration, ...result } = metadata.external_commit_result
      const rejected = result.rejected ?? rejectedEntries(await readEntries(trx, metadata.source.turnId))
      return { result: { ...result, rejected } }
    }
    if (metadata.judgment_origin === 'fallback_model' || metadata.state === 'started')
      throw new KnowledgeDoorError('PASS_JUDGED_BY_FALLBACK', 409)
    if (metadata.state === 'ready') {
      const result = await finish(trx, metadata)
      if (!result) throw new KnowledgeDoorError('PASS_COMMIT_IN_PROGRESS', 409)
      return { result }
    }
    if (metadata.state !== 'awaiting_external_judgment') throw new KnowledgeDoorError('PASS_COMMIT_IN_PROGRESS', 409)
    const source = metadata.source as ChatMemoryPassSource, preparedJobId = metadata.prepared_job_id as string
    const generation = await new PreparedWorkLedgerService(trx).claimForExternalJudgment({ tenantId: actor.tenantId, preparedJobId, workerId, leaseSeconds: 30 })
    if (generation === null) throw new KnowledgeDoorError('PASS_COMMIT_IN_PROGRESS', 409)
    const runId = runtimeEventDedupId('chat-memory-pass-external-commit-run', actor.tenantId, checkpointId, String(generation))
    const now = new Date()
    await upsertMemoryPassExecutionRun(agentSessionScope(actor.tenantId, trx), {
      id: runId, session_id: source.sessionId, tenant_id: actor.tenantId, chat_turn_id: source.turnId,
      run_type: 'system', execution_mode: 'native', agent_loop_version: 'chat-memory-pass.s2f.v1',
      decision_state_before: null, decision_state_after: null, stop_reason: null, prompt_hash: null, policy_id: null,
      model_id: parsed.data.model, tool_scope_hash: null,
      tool_scope_snapshot_json: { kind: 'external_commit', prepared_job_id: preparedJobId, checkpoint_id: checkpointId },
      action_log_id: null, ingress_environment: null, ingress_release_sha: null, last_worker_environment: null,
      last_worker_release_sha: null, cumulative_prompt_tokens: 0, cumulative_completion_tokens: 0,
      executed_action_count: 0, error_json: null, lease_owner: workerId, lease_generation: generation,
      started_at: now, finished_at: null, created_at: now, updated_at: now,
    }, { updated_at: now })
    await new ChatMemoryPassProposalCheckpoint(trx, source, metadata.run_id).acceptExternalJudgment(trx, {
      pages: pages ?? [args!], model: parsed.data.model, judgedAt: parsed.data.judged_at,
    })
    return { preparedJobId, generation, runId }
  })
  if ('result' in initial) return initial.result
  let result: any = null
  try {
    await new ChatMemoryPassExecutor(db).executeClaimed({ tenantId: actor.tenantId, preparedJobId: initial.preparedJobId!, workerId, leaseGeneration: initial.generation! })
  } catch {
    // The terminal job state, not the executor exception, determines the response.
  } finally {
    result = await db.transaction().execute(async trx => {
      const row = await read(trx).forUpdate('block').executeTakeFirst()
      const outcome = row ? await finish(trx, row.metadata) : null
      await trx.updateTable('agent_session_run').set({ finished_at: new Date(), updated_at: new Date(),
        stop_reason: outcome?.status === 'committed' ? 'external_commit_committed' : outcome?.status === 'rejected' ? 'external_commit_failed' : 'external_commit_incomplete',
      }).where('tenant_id', '=', actor.tenantId).where('id', '=', initial.runId!).execute()
      return outcome
    })
  }
  if (!result) throw new KnowledgeDoorError('PASS_COMMIT_IN_PROGRESS', 409)
  return result
}

export async function externalPassPending(db: Kysely<Database>, actor: Actor, input: unknown) {
  const parsed = externalPassPendingRequestSchema.safeParse(input)
  if (!parsed.success) return {
    status: 'rejected' as const,
    errors: parsed.error.issues.map(issue => ({ path: issue.path, code: issue.code })),
    stored: [],
  }
  const thread = await findExternalThread(db, actor.tenantId, parsed.data.session_key)
  if (!thread) return { items: [] }
  const rows = await db.selectFrom('agent_session_context_block as block')
    .innerJoin('agent_session as session', join => join.onRef('session.id', '=', 'block.session_id')
      .onRef('session.tenant_id', '=', 'block.tenant_id'))
    .select(['block.id', 'block.metadata'])
    .where('block.tenant_id', '=', actor.tenantId).where('block.block_type', '=', 'chat_memory_pass_proposal')
    .where('session.session_type', '=', 'external').where('session.source_entity_type', '=', 'chat_thread')
    .where('session.source_entity_id', '=', thread.id)
    .where(sql<boolean>`block.metadata->>'state' = 'awaiting_external_judgment'`)
    .orderBy(sql`block.metadata->>'awaiting_since'`).execute()
  return externalPassPendingResponseSchema.parse({ items: rows.map(row => ({
    turn_id: row.metadata?.source?.turnId, checkpoint_id: row.id, created_at: row.metadata?.awaiting_since,
  })) })
}
