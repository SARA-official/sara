// The Hot worker finishes every open memory pass of the Hot chat, whichever release started it and however that one
// ended. Its proposals and stored entries are in the ledger, so nothing is asked or written a second time.
import { sql, type Kysely } from 'kysely'
import type { Database } from '../../../config/database'
import { runWithDatabaseTenantContext } from '../../DatabaseTenantContext'
import { runOpenChatMemoryPass } from './ChatMemoryPassTrigger'
import { MEMORY_PASS_HANDOVER, memoryPassStopSignal } from './ChatMemoryPassHandover'

/** Answers come first. The rest of the open passes waits for the next round. */
const TOGETHER = 3
const resuming = new Set<string>()

const alive = (pid: number) => {
  try { process.kill(pid, 0); return true } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM' }
}

type OpenPass = { id: string; tenant_id: string; turn_id: string; user_id: string; status: string; lease_owner: string | null
  lease_generation: string; handed_over: boolean }

/** Jobs that are due, were handed over, or are held by a lease whose process may be gone. The notes before a compaction
 * belong to the running answer and a pass that waits for its representations is not due. */
function readOpenPasses(db: Kysely<Database>) {
  return sql<OpenPass>`
    SELECT job.id::text, job.tenant_id::text, turn.id::text AS turn_id, turn.requested_by_user_id::text AS user_id, job.status,
      job.lease_owner, job.lease_generation::text, job.handed_over
    FROM public.tenant AS tenant
    CROSS JOIN LATERAL (
      SELECT open.*, open.status = 'pending' AND open.metrics_json ->> 'released_unstarted_reason' IS NOT DISTINCT FROM ${MEMORY_PASS_HANDOVER} AS handed_over
      FROM public.prepared_job AS open
      WHERE open.tenant_id = tenant.id AND open.lane = 'prepared.atomic_unit' AND open.job_version = 'chat_memory_pass'
        AND open.status IN ('pending', 'retry_scheduled', 'running') AND open.source_job_table = 'chat_turn'
    ) AS job
    JOIN public.chat_turn AS turn ON turn.tenant_id = job.tenant_id AND turn.id = job.source_job_id::uuid AND turn.demo_hot_generation > 0
    WHERE job.metrics_json #> '{memory_pass,compaction_id}' IS NULL
      AND CASE WHEN job.status = 'running' THEN job.lease_until < clock_timestamp() OR job.lease_owner LIKE 'chat-memory-pass:%'
        ELSE job.run_after <= clock_timestamp() OR job.handed_over END
      AND NOT EXISTS (
        SELECT 1 FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(job.metrics_json #> '{neighbor_wait,jobs}') = 'array'
          THEN job.metrics_json #> '{neighbor_wait,jobs}' ELSE '[]' END) AS awaited(id)
        JOIN public.prepared_job AS representation ON representation.tenant_id = job.tenant_id AND representation.id = awaited.id::uuid
        WHERE representation.status IN ('pending', 'retry_scheduled', 'running'))
    ORDER BY job.created_at, job.id
  `.execute(db)
}

/** `platform` sees the jobs of all tenants. Each pass then runs with the rights of the user it belongs to. */
export async function resumeOpenChatMemoryPasses(db: Kysely<Database>, platform = db): Promise<void> {
  if (memoryPassStopSignal().aborted || resuming.size >= TOGETHER) return
  const { rows } = await runWithDatabaseTenantContext({ tenantRole: 'platform_worker', isPlatformAdmin: true }, () => readOpenPasses(platform))
  for (const pass of rows) {
    if (resuming.size >= TOGETHER) return
    if (resuming.has(pass.id)) continue
    const holder = /^chat-memory-pass:(\d+)$/.exec(pass.lease_owner ?? '')?.[1]
    if (pass.status === 'running' && holder && alive(Number(holder))) continue
    resuming.add(pass.id)
    void runWithDatabaseTenantContext({ tenantId: pass.tenant_id, userId: pass.user_id, tenantRole: 'worker', isPlatformAdmin: false }, async () => {
      // A dead holder does not need its remaining lease, and what was handed over is due for this worker now.
      if (pass.status === 'running') await db.updateTable('prepared_job').set({ lease_until: sql<Date>`least(lease_until, clock_timestamp() - interval '1 second')` })
        .where('tenant_id', '=', pass.tenant_id).where('id', '=', pass.id).where('status', '=', 'running')
        .where('lease_owner', '=', pass.lease_owner).where('lease_generation', '=', pass.lease_generation as never).execute()
      else if (pass.handed_over) await db.updateTable('prepared_job').set({ run_after: sql<Date>`least(run_after, clock_timestamp())` })
        .where('tenant_id', '=', pass.tenant_id).where('id', '=', pass.id).where('status', '=', 'pending').execute()
      await runOpenChatMemoryPass(db, { tenantId: pass.tenant_id, turnId: pass.turn_id }, pass.id)
    }).catch(() => console.warn('[chat-memory-pass]', { reason: 'resume_failed', turn_id: pass.turn_id }))
      .finally(() => resuming.delete(pass.id))
  }
}
