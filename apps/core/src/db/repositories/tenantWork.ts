import { sql, type RawBuilder } from 'kysely'

import { resolvePlatformConnection } from '../connection'

/**
 * Which tenants does a background round have to visit?
 *
 * Each question is asked once per round, across all permitted tenants, through the platform
 * connection that already lists the tenants. The work itself stays in the tenant's own context.
 *
 * A question must name every tenant its visit could change, never fewer. It therefore tests states
 * only. Due times, retry times, expired reservations, cutoffs and access rules stay with the visit:
 * a condition that depends on them here could hide a tenant whose work has just become due. Nothing
 * is remembered between rounds, so a tenant created a second ago is asked about like any other.
 */
type Work = RawBuilder<unknown>

const mail = (state: RawBuilder<unknown>): Work => sql`EXISTS (
  SELECT 1 FROM public.email_message AS mail
  WHERE mail.tenant_id = tenant.id AND mail.deleted_at IS NULL AND mail.sync_state = 'active' AND ${state})`

const WORK = {
  /** Discovery (pending, error) and the sweep of abandoned reservations (processing). */
  mail_spam: [mail(sql`mail.spam_state IN ('pending', 'error', 'processing')`)],
  /** The gate also reopens finished mail and closes mail that never enters it. */
  mail_gate: [mail(sql`mail.spam_state = 'done'`), mail(sql`mail.gate_state = 'pending'`)],
  mail_enrich: [mail(sql`mail.spam_state = 'done' AND mail.gate_state = 'done'
    AND mail.ai_processing_state IN ('pending', 'failed')`)],
  mail_feed: [mail(sql`mail.ai_processing_state = 'completed'
    AND mail.feed_state IN ('pending', 'error', 'processing')`)],
  chat_background_turns: [sql`EXISTS (SELECT 1 FROM public.chat_turn AS turn
    WHERE turn.tenant_id = tenant.id AND turn.status = 'background')`],
  /** Undispatched turns, and running turns whose run has already ended. */
  chat_waiting_turns: [sql`EXISTS (SELECT 1 FROM public.chat_turn AS turn
    WHERE turn.tenant_id = tenant.id AND turn.status IN ('queued', 'dispatching', 'running'))`],
  chat_active_sessions: [sql`EXISTS (SELECT 1 FROM public.agent_session AS session
    WHERE session.tenant_id = tenant.id AND session.session_type = 'chat'
      AND session.status = 'active' AND session.active_run_id IS NOT NULL)`],
  chat_presentations: [sql`EXISTS (SELECT 1 FROM public.agent_session_pending_event AS cause
    WHERE cause.tenant_id = tenant.id AND cause.event_type = 'session.presentation_finished'
      AND cause.processed_at IS NULL)`],
  employee_tasks: [sql`EXISTS (SELECT 1 FROM public.task AS task
    WHERE task.tenant_id = tenant.id AND task.deleted_at IS NULL AND task.assigned_agent_id IS NOT NULL
      AND task.status NOT IN ('done', 'cancelled') AND task.control_state = 'active')`],
  /** Planned rechecks, and wake causes that are left behind when their task has ended. */
  employee_sessions: [
    sql`EXISTS (SELECT 1 FROM public.agent_session AS session
      WHERE session.tenant_id = tenant.id AND session.next_recheck_at IS NOT NULL)`,
    sql`EXISTS (SELECT 1 FROM public.agent_session_pending_event AS cause
      WHERE cause.tenant_id = tenant.id AND cause.processed_at IS NULL
        AND cause.event_type IN ('session.task_due_wake', 'session.timer_wake'))`,
  ],
  proactive_bindings: [sql`EXISTS (SELECT 1 FROM public.user_settings AS binding
    WHERE binding.tenant_id = tenant.id AND binding.key = 'sara.proactive')`],
  /** Interrupted steps, expired waits and orphans are all unfinished runs; a reply can also be
   * stored while its queued action was never closed. */
  run_recovery: [
    sql`EXISTS (SELECT 1 FROM public.agent_session_run AS run
      WHERE run.tenant_id = tenant.id AND run.finished_at IS NULL)`,
    sql`EXISTS (SELECT 1 FROM public.action_log AS action
      WHERE action.tenant_id = tenant.id AND action.source = 'chat' AND action.status = 'queued'
        AND action.result_json IS NULL)`,
  ],
  /** Open jobs to retire, skipped jobs without a reason, and attachment history, which exists only
   * where asset jobs were ever written. Outbox intents may not be read across tenants; their runs may. */
  prepared_retirement: [
    sql`EXISTS (SELECT 1 FROM public.prepared_job AS job WHERE job.tenant_id = tenant.id
      AND job.status IN ('pending', 'retry_scheduled', 'running'))`,
    sql`EXISTS (SELECT 1 FROM public.prepared_job AS job WHERE job.tenant_id = tenant.id AND job.status = 'skipped')`,
    sql`EXISTS (SELECT 1 FROM public.asset_processing_jobs AS job WHERE job.tenant_id = tenant.id)`,
    sql`EXISTS (SELECT 1 FROM public.object_enrichment_job AS job WHERE job.tenant_id = tenant.id
      AND job.status IN ('pending', 'running'))`,
    sql`EXISTS (SELECT 1 FROM public.workplanner_run AS planner WHERE planner.tenant_id = tenant.id)`,
  ],
} satisfies Record<string, readonly Work[]>

export type TenantWorkKind = keyof typeof WORK

/** `allowed` is the lane's own permission, decided first; null means every tenant. */
export async function listTenantsWithWork(
  kind: TenantWorkKind,
  allowed: ReadonlySet<string> | null = null,
): Promise<string[]> {
  // With one permitted tenant, the visit itself is the cheapest question.
  if (allowed && allowed.size <= 1) return [...allowed]
  const result = await sql<{ id: string }>`/* tenants_with_work:${sql.raw(kind)} */
    SELECT tenant.id::text AS id FROM public.tenant AS tenant
    WHERE ${allowed ? sql`tenant.id = ANY(${[...allowed]}::uuid[])` : sql`TRUE`}
      AND (${sql.join([...WORK[kind]], sql` OR `)})
    ORDER BY tenant.id`.execute(resolvePlatformConnection())
  return result.rows.map(row => row.id)
}
