import { sql, type Kysely, type Transaction } from 'kysely'

import type { Database } from '../../config/database'
import { cancelDatabaseBackend } from '../../config/database-abortable-read'

export async function runPreparedWorkbenchRead<T>(
  db: Kysely<Database>,
  connectionString: string,
  signal: AbortSignal,
  work: (transaction: Transaction<Database>) => Promise<T>,
  onCancelError: (error: unknown) => void
): Promise<T> {
  signal.throwIfAborted()
  return db.transaction().execute(async (transaction) => {
    signal.throwIfAborted()
    const result = await sql<{ backend_pid: number; transaction_started_at: string }>`
      SELECT pg_backend_pid() AS backend_pid, transaction_timestamp()::text AS transaction_started_at,
        set_config('statement_timeout', '30000', true)
    `.execute(transaction)
    const backendPid = result.rows[0]!.backend_pid
    let cancellation: Promise<void> | undefined
    const cancel = () => {
      cancellation ??= cancelDatabaseBackend(
        connectionString,
        backendPid,
        result.rows[0]!.transaction_started_at,
        'workbench-cancel'
      ).catch(onCancelError)
    }
    signal.addEventListener('abort', cancel, { once: true })
    try {
      signal.throwIfAborted()
      return await work(transaction)
    } finally {
      signal.removeEventListener('abort', cancel)
      // Do not let a late cancellation hit the next request on this same pooled backend.
      await cancellation
    }
  })
}
