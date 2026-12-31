// A memory pass never holds up a stop. It gives its job back at the next safe place, and the next worker goes on from
// what is stored. After a hard kill the same successor takes over, only without the job having been given back.
import { sql, type Kysely } from 'kysely'
import type { Database } from '../../../config/database'
import { isHotWorker } from '../../../config/demoHot'

export const MEMORY_PASS_HANDOVER = 'memory_pass_handover'
/** How long a stopping worker waits for its passes. A step that takes longer is cut off and started again. The release
 * tool kills the worker ten seconds after the stop. */
export const MEMORY_PASS_HANDOVER_MS = 8_000
/** The next Hot worker takes the job at once. Everybody else waits this long, in case none comes. */
const SUCCESSOR_FIRST_MS = isHotWorker ? 90_000 : 0

export class MemoryPassHandover extends Error {
  constructor() { super(MEMORY_PASS_HANDOVER) }
}

let stopping = new AbortController()
export const memoryPassStopSignal = (): AbortSignal => stopping.signal
export const beginMemoryPassHandover = (): void => stopping.abort(new MemoryPassHandover())
/** A drain that is called off: this worker goes on taking passes. */
export const endMemoryPassHandover = (): void => { if (stopping.signal.aborted) stopping = new AbortController() }
export const successorRunAfter = (): Date => new Date(Date.now() + SUCCESSOR_FIRST_MS)

/** Work that was started before this process, by the only worker of its kind, belongs to nobody any more. */
export const memoryPassDeadBefore = (): Date | undefined =>
  isHotWorker ? new Date(Date.now() - process.uptime() * 1000) : undefined

/** A job nobody has claimed yet, or that waits for its next attempt in this process. */
export async function leaveMemoryPassToSuccessor(db: Kysely<Database>, tenantId: string, jobId: string): Promise<void> {
  await db.updateTable('prepared_job').set({ status: 'pending', run_after: sql<Date>`greatest(run_after, ${successorRunAfter()})`,
    metrics_json: sql`metrics_json || ${JSON.stringify({ released_unstarted_reason: MEMORY_PASS_HANDOVER })}::jsonb` })
    .where('tenant_id', '=', tenantId).where('id', '=', jobId).where('job_version', '=', 'chat_memory_pass')
    .where('status', 'in', ['pending', 'retry_scheduled']).execute()
}
