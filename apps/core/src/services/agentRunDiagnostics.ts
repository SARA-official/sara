import { getDatabase, type AgentRunsTable } from '../config/database'
import type { Selectable } from 'kysely'

const fields = [
  'id', 'status', 'run_type', 'current_step', 'max_steps', 'total_cost_microcents',
  'created_at', 'updated_at',
] as const

type Run = Pick<Selectable<AgentRunsTable>, typeof fields[number]>

// agent_runs has no finished_at. A terminal transition records its time in updated_at.
export function agentRunDuration(run: Run) {
  const end = run.status === 'completed' || run.status === 'failed' ? run.updated_at.getTime() : Date.now()
  return Math.max(0, end - run.created_at.getTime())
}

export function agentRunDiagnostics(run: Run) {
  return {
    id: run.id,
    status: run.status,
    run_type: run.run_type,
    current_step: run.current_step,
    max_steps: run.max_steps,
    total_cost_microcents: run.total_cost_microcents,
    created_at: run.created_at,
    updated_at: run.updated_at,
    duration_ms: agentRunDuration(run),
    content_restricted: true,
  }
}

/** Read another member's status before the creator's build-repair and detail paths. */
export async function otherAgentRunDiagnostics(tenantId: string, runId: string, userId: string) {
  const run = await getDatabase()
    .selectFrom('agent_runs')
    .select(fields)
    .select('created_by')
    .where('tenant_id', '=', tenantId)
    .where('id', '=', runId)
    .executeTakeFirst()
  return run && run.created_by !== userId ? agentRunDiagnostics(run) : null
}
