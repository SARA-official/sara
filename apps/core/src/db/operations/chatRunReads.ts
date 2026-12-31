import type { Kysely } from 'kysely'
import type { Database } from '../../config/database'
import type { ArtifactReadCoverageRow } from '../../ai-employees/canonical/tools/executor/artifactReadCoverage'

/** The settled reads of one run of a chat, in order. A program is listed too: what it read is not in its step. */
export async function readsOfRun(db: Kysely<Database>, { tenantId, sessionId, runId }: { tenantId: string; sessionId: string; runId: string }): Promise<ArtifactReadCoverageRow[]> {
  return db.selectFrom('agent_session_step')
    .select(['id', 'tool_key', 'input_json', 'result_json', 'result_status', 'started_at', 'completed_at'])
    .where('tenant_id', '=', tenantId).where('session_id', '=', sessionId).where('run_id', '=', runId)
    .where('tool_key', 'in', ['workspace_read', 'connected_system_read', 'connected_result_read', 'code.run'])
    .where('completed_at', 'is not', null)
    .orderBy('step_index', 'asc').execute()
}
