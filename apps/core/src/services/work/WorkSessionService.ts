import { sql, type Kysely, type RawBuilder } from 'kysely'
import { z } from 'zod'

import { getDatabase, type Database, type ExternalHarness } from '../../config/database'
import { EXTERNAL_EMPLOYEES } from './externalEmployees'
import { NAMED_BY_ITSELF } from './sessionOrders'
import { workNeedsYouChanged } from './workNotifications'

/** Holds what no session row can say: how many sessions are only counted. Written when the number changes. */
export const SESSION_REPORT_KEY = 'work.session_report'
/** `h`: alias of agent_harness_session. A report comes every 30 to 60 seconds; without one for two minutes nothing is known. */
export const SESSION_STALE = sql<boolean>`(h.state <> 'ended' AND h.observed_at < now() - interval '2 minutes')`

/**
 * Everything the bell says about waiting sessions, as one value; '' = none waits. A session that
 * fell silent is not in it. The bell stores the value it was built from under `synced`.
 */
const waitingSessions = (tenantId: string): RawBuilder<string> => sql<string>`(
  SELECT coalesce(md5(string_agg(jsonb_build_array(h.id, h.agent_id, h.activity_text, h.waiting_for, h.current_task_id)::text, ',' ORDER BY h.id)), '')
  FROM agent_harness_session h
  WHERE h.tenant_id = ${tenantId}::uuid AND h.state = 'waiting_for_person' AND NOT ${SESSION_STALE})`

// A report can arrive while the bell is resolving a silent session. Serialize only
// these two writers for this tenant. Comparing in the upsert alone reads the
// pre-wait snapshot even if a concurrent bell has committed a newer digest.
async function lockSessionReport(db: Kysely<Database>, tenantId: string): Promise<void> {
  await sql`SELECT 1 FROM tenant_settings WHERE tenant_id = ${tenantId}::uuid AND key = ${SESSION_REPORT_KEY} FOR UPDATE`.execute(db)
}

/** Called by the bell inside its transaction, so a failed look leaves the old value and the next report tries again. */
export async function markSessionsSeen(db: Kysely<Database>, tenantId: string): Promise<void> {
  await lockSessionReport(db, tenantId)
  await sql`UPDATE tenant_settings s SET value = s.value || jsonb_build_object('synced', now_waiting.value), updated_at = now(), revision = s.revision + 1
    FROM (SELECT ${waitingSessions(tenantId)} AS value) now_waiting
    WHERE s.tenant_id = ${tenantId}::uuid AND s.key = ${SESSION_REPORT_KEY} AND s.value->>'synced' IS DISTINCT FROM now_waiting.value`.execute(db)
}

const HARNESSES = ['codex', 'claude', 'qwen', 'dsh'] as const satisfies readonly ExternalHarness[]
const line = (max: number) => z.string().trim().min(1).max(max).regex(/^[^\p{Cc}]*$/u).nullable()
const time = z.string().datetime({ offset: true }).nullable()

export const WorkSessionReportSchema = z.object({
  schema: z.literal('sara.work-sessions.v1'),
  /** Harnesses that could be read. Only their missing sessions have ended; the others grow old. */
  harnesses: z.array(z.enum(HARNESSES)),
  hidden: z.number().int().min(0),
  sessions: z.array(z.object({
    harness: z.enum(HARNESSES),
    sessionId: z.string().min(1).max(200),
    harnessVersion: line(80),
    cwd: line(1000),
    model: line(80),
    state: z.enum(['running', 'waiting_for_person', 'idle', 'unknown']),
    rawState: line(80),
    waitingFor: line(200),
    activity: line(200),
    activityAt: time,
    stateChangedAt: time,
  }).strict()),
}).strict()
  .refine((report) => report.sessions.every((entry) => report.harnesses.includes(entry.harness)), 'session of an unread harness')
  .refine((report) => new Set(report.sessions.map((entry) => `${entry.harness}:${entry.sessionId}`)).size === report.sessions.length,
    'session listed twice')
export type WorkSessionReport = z.infer<typeof WorkSessionReportSchema>

/** Takes over the full picture of the external sessions on one server. It only records; it starts and steers nothing. */
export async function recordWorkSessions(
  tenantId: string, report: WorkSessionReport
): Promise<{ stored: number; ended: number; skipped: number }> {
  const known = new Set((await getDatabase().selectFrom('agent').select('agent_key').where('tenant_id', '=', tenantId)
    .where('agent_key', 'in', EXTERNAL_EMPLOYEES.map((employee) => employee.key)).execute()).map((agent) => agent.agent_key))
  const employeeOf = (entry: WorkSessionReport['sessions'][number]) => {
    const [first, ...others] = EXTERNAL_EMPLOYEES.filter((employee) => employee.harness === entry.harness)
    return (others.find((employee) => known.has(employee.key) && employee.model?.sessions.test(entry.model ?? '')) ?? first!).key
  }
  const sessions = JSON.stringify(report.sessions.map((entry) => ({ ...entry, employee: employeeOf(entry) })))
  const counted = await getDatabase().transaction().execute(async (trx) => {
    await lockSessionReport(trx, tenantId)
    const stored = await sql`
      INSERT INTO agent_harness_session AS h (tenant_id, agent_id, harness, external_session_id, harness_version, cwd, model,
        state, raw_state, waiting_for, activity_text, activity_at, state_changed_at, observed_at)
      SELECT a.tenant_id, a.id, r.harness, r."sessionId", r."harnessVersion", r.cwd, r.model,
        r.state, r."rawState", r."waitingFor", r.activity, r."activityAt", coalesce(r."stateChangedAt", now()), now()
      FROM jsonb_to_recordset(${sessions}::jsonb) AS r(harness text, employee text, "sessionId" text, "harnessVersion" text,
        cwd text, model text, state text, "rawState" text, "waitingFor" text, activity text, "activityAt" timestamptz,
        "stateChangedAt" timestamptz)
      JOIN agent a ON a.tenant_id = ${tenantId}::uuid AND a.agent_key = r.employee AND a.harness = r.harness
      ORDER BY r.harness, r."sessionId"
      ON CONFLICT (tenant_id, harness, external_session_id) DO UPDATE SET
        agent_id = excluded.agent_id, harness_version = excluded.harness_version, cwd = excluded.cwd, model = coalesce(excluded.model, h.model),
        state = excluded.state, raw_state = excluded.raw_state, waiting_for = excluded.waiting_for,
        activity_text = excluded.activity_text, activity_at = excluded.activity_at,
        state_changed_at = CASE WHEN h.state = excluded.state THEN h.state_changed_at ELSE excluded.state_changed_at END,
        observed_at = excluded.observed_at`.execute(trx)
    const ended = await sql`
      UPDATE agent_harness_session h
      SET state = 'ended', raw_state = NULL, waiting_for = NULL, state_changed_at = now(), observed_at = now()
      WHERE h.tenant_id = ${tenantId}::uuid AND h.state <> 'ended'
        -- Never seen by the reporter, so its absence here says nothing: it may be one he only counts.
        AND h.raw_state IS DISTINCT FROM ${NAMED_BY_ITSELF}
        AND h.harness IN (SELECT jsonb_array_elements_text(${JSON.stringify(report.harnesses)}::jsonb))
        AND NOT EXISTS (SELECT 1 FROM jsonb_to_recordset(${sessions}::jsonb) AS r(harness text, "sessionId" text)
          WHERE r.harness = h.harness AND r."sessionId" = h.external_session_id)`.execute(trx)
    // Ring when the hidden count changed, or when who waits differs from what the bell was built from.
    const { rows: [bell] } = await sql<{ changed: boolean }>`
      WITH hidden AS (
        INSERT INTO tenant_settings AS s (tenant_id, key, value)
        VALUES (${tenantId}::uuid, ${SESSION_REPORT_KEY}, jsonb_build_object('hidden', ${report.hidden}::int))
        ON CONFLICT (tenant_id, key) DO UPDATE SET value = s.value || excluded.value, updated_at = now(), revision = s.revision + 1
        WHERE s.value->'hidden' IS DISTINCT FROM excluded.value->'hidden'
        RETURNING 1
      ) SELECT EXISTS (SELECT 1 FROM hidden) OR ${waitingSessions(tenantId)} IS DISTINCT FROM coalesce((
          SELECT value->>'synced' FROM tenant_settings WHERE tenant_id = ${tenantId}::uuid AND key = ${SESSION_REPORT_KEY}), '') AS changed`.execute(trx)
    const count = Number(stored.numAffectedRows ?? 0)
    return { ring: bell!.changed, stored: count, ended: Number(ended.numAffectedRows ?? 0), skipped: report.sessions.length - count }
  })
  const { ring, ...result } = counted
  if (ring) workNeedsYouChanged(tenantId)
  return result
}
