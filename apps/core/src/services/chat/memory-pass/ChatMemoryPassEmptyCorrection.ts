import { lockMemoryPassJournalRun, completeCorrectedMemoryPassRun, completeCorrectedMemoryPassStep, agentSessionScope, listCorrectionStepsPage } from '../../../db/repositories/agentSession'
import { sql, type Kysely } from 'kysely'
import type { Database } from '../../../config/database'
import { getDatabaseTenantContext } from '../../DatabaseTenantContext'
import { runtimeEventDedupId } from '../../../ai-employees/canonical/runtime/emitRuntimeEvent'
import { appendMemoryPassEmptyCompletion } from './ChatMemoryPassProposalJournal'
import type { ChatMemoryPassSource } from './ChatMemoryPassTrigger'
const object = (v: unknown): Record<string, any> => v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, any> : {}

/** One-off correction of R144's false empty failures. No model dispatch or apply.
 * Full original run/job/steps are retained in an additive audit receipt before CAS.
 * Invalid/schema failures are categorically outside this correction.
 */
export async function correctMemoryPassEmptyFailure(db: Kysely<Database>, input: { tenantId: string; runId: string }) {
  const actor = getDatabaseTenantContext()
  if (!db.isTransaction || actor?.tenantId !== input.tenantId || !actor.userId)
    throw new Error('MEMORY_PASS_JOURNAL_AUTHORITY_REQUIRED')
  const run = await lockMemoryPassJournalRun(agentSessionScope(input.tenantId, db), input.runId, 'update')
  const turn = await db.selectFrom('chat_turn as t').innerJoin('chat_threads as th', j => j
    .onRef('th.tenant_id', '=', 't.tenant_id').onRef('th.id', '=', 't.thread_id'))
    .select(['t.agent_session_id', 't.id']).where('t.tenant_id', '=', input.tenantId).where('t.id', '=', run.chat_turn_id!)
    .where('t.requested_by_user_id', '=', actor.userId).where('th.owner_user_id', '=', actor.userId).executeTakeFirst()
  if (!turn || turn.agent_session_id !== run.session_id) throw new Error('MEMORY_PASS_SOURCE_NOT_OWNED')
  const auditId = runtimeEventDedupId('chat-memory-valid-empty-correction', input.tenantId, input.runId)
  if (await db.selectFrom('agent_session_context_block').select('id').where('tenant_id', '=', input.tenantId)
    .where('id', '=', auditId).executeTakeFirst()) return { corrected: false }
  const jobId = object(run.tool_scope_snapshot_json).prepared_job_id
  const job = await db.selectFrom('prepared_job').selectAll().where('tenant_id', '=', input.tenantId)
    .where('id', '=', jobId).forUpdate().executeTakeFirstOrThrow()
  if (new Date(run.started_at) < new Date('2026-11-12T03:31:00Z') || run.stop_reason !== 'memory_pass_failed' ||
      object(run.error_json).cause_code !== 'MEMORY_PASS_NO_PROPOSALS' || job.status !== 'permanent_error' ||
      object(job.error_json).cause_code !== 'MEMORY_PASS_NO_PROPOSALS' || job.job_version !== 'chat_memory_pass' ||
      job.source_job_table !== 'chat_turn' || job.source_job_id !== turn.id ||
      object(object(job.metrics_json).memory_pass).pass_run_id !== input.runId)
    throw new Error('MEMORY_PASS_EMPTY_CORRECTION_NOT_PROVEN')
  const checkpoints = await db.selectFrom('agent_session_context_block').select(['id', 'metadata', 'content'])
    .where('tenant_id', '=', input.tenantId).where('session_id', '=', run.session_id)
    .where('block_type', '=', 'chat_memory_pass_proposal').where(sql<boolean>`metadata->>'run_id'=${input.runId}`).execute()
  const ready = checkpoints.filter(b => object(b.metadata).state === 'ready')
  if (ready.length !== 1) throw new Error('MEMORY_PASS_EMPTY_CHECKPOINT_NOT_PROVEN')
  const source = object(ready[0]!.metadata).source as ChatMemoryPassSource
  const saved = object(object(JSON.parse(ready[0]!.content)).payload).modelResult
  if (!Array.isArray(saved?.proposals?.entries) || saved.proposals.entries.length !== 0 ||
      source.tenantId !== input.tenantId || source.requestedByUserId !== actor.userId ||
      source.turnId !== run.chat_turn_id || source.sessionId !== run.session_id)
    throw new Error('MEMORY_PASS_EMPTY_CHECKPOINT_NOT_PROVEN')
  const steps = await (async () => {
      const first = await listCorrectionStepsPage(agentSessionScope(input.tenantId, db), input.runId)
      const rows = [...first.rows]
      let after = first.next
      while (after) { const page = await listCorrectionStepsPage(agentSessionScope(input.tenantId, db), input.runId, { after }); rows.push(...page.rows); after = page.next }
      return rows
    })()
  const correction = { schema: 'sara.chat-memory-valid-empty-correction.v1', run_id: input.runId,
    reason: 'planner-20261112T0349Z-valid-empty-is-completed', status: 'completed', message: '0 Vorschläge',
    checkpoint_id: ready[0]!.id, original: { run, job, steps } }
  await db.insertInto('agent_session_context_block').values({ id: auditId, tenant_id: input.tenantId,
    session_id: run.session_id, block_type: 'chat_memory_pass_correction', generation: 0,
    content: JSON.stringify(correction), metadata: { schema: correction.schema, run_id: input.runId,
      reason: correction.reason, status: 'completed', message: '0 Vorschläge' }, created_at: new Date() }).execute()
  await completeCorrectedMemoryPassRun(agentSessionScope(input.tenantId, db), input.runId, new Date())
  const mp = object(object(job.metrics_json).memory_pass)
  await db.updateTable('prepared_job').set({ status: 'completed', error_json: null,
    metrics_json: { ...object(job.metrics_json), memory_pass: { ...mp, status: 'completed', reason: mp.requested_dry_run ? 'dry_run' : 'committed', reclassification_id: auditId } },
    updated_at: new Date() }).where('tenant_id', '=', input.tenantId).where('id', '=', job.id).execute()
  for (const step of steps) {
    const result = object(step.result_json), tool = object(result.tool_result), pass = object(tool.pass)
    await completeCorrectedMemoryPassStep(agentSessionScope(input.tenantId, db), step.id, { ...result, tool_result: { ...tool, pass: { ...pass, status: 'completed', reason: mp.requested_dry_run ? 'dry_run' : 'committed', failure_code: null, failed_reason: null, reclassification_id: auditId } } })
  }
  await appendMemoryPassEmptyCompletion(db, { source, runId: input.runId, supersedesFailure: true })
  return { corrected: true, auditId }
}
