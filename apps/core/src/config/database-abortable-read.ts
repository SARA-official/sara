import { sql, type Kysely, type Transaction } from 'kysely'
import pg from 'pg'

import type { Database } from './database'
import { withGovernedApplicationName } from './database-runtime'
import { executeReadOnlyDatabaseTransaction } from './database-query-access'
import { loadEnv } from './env-loader'
import { getDatabaseTenantContext } from '../services/DatabaseTenantContext'

/** Cancel only this reader's pinned backend, even when the normal pool is exhausted. */
export async function cancelDatabaseBackend(
  connectionString: string,
  backendPid: number,
  transactionStartedAt: string,
  purpose: string
): Promise<void> {
  // A transient control connection avoids waiting behind the very reads being cancelled.
  // It uses the same runtime role; pg_cancel_backend grants no access to another role's work.
  const url = new URL(withGovernedApplicationName(connectionString, purpose))
  url.searchParams.set(
    'options',
    `${url.searchParams.get('options') ?? ''} -c statement_timeout=1000`.trim()
  )
  // Await the server's acknowledgement. A client-side query_timeout could release the target
  // while its cancellation command was still waiting to run on the control backend.
  const client = new pg.Client({ connectionString: url.toString(), connectionTimeoutMillis: 1_000 })
  try {
    await client.connect()
    await client.query(
      `SELECT pg_cancel_backend(pid) FROM pg_stat_activity
      WHERE pid = $1 AND xact_start = $2::timestamptz`,
      [backendPid, transactionStartedAt]
    )
  } finally {
    await client.end()
  }
}

/**
 * A read-only transaction that belongs to one reader. When `signal` aborts, its running statement is
 * cancelled in the database and no further one starts. It works with one process: a page that is
 * looked at takes no parallel workers from others, and compiling its short statements costs more
 * than it saves.
 */
export async function runAbortableRead<T>(
  db: Kysely<Database>,
  signal: AbortSignal,
  work: (transaction: Transaction<Database>) => Promise<T>
): Promise<T> {
  signal.throwIfAborted()
  // The same login as the read itself: another one may not cancel it. Loaded here and not with the
  // module, so that unit tests which open no connection need no environment.
  const connectionString = (getDatabaseTenantContext()?.isPlatformAdmin && process.env.PLATFORM_ADMIN_DATABASE_URL?.trim()) || loadEnv().DATABASE_URL
  return executeReadOnlyDatabaseTransaction(db, async transaction => {
    const { rows: [backend] } = await sql<{ pid: number; started_at: string }>`
      SELECT pg_backend_pid() AS pid, transaction_timestamp()::text AS started_at,
        set_config('jit', 'off', true), set_config('max_parallel_workers_per_gather', '0', true)
    `.execute(transaction)
    let cancellation: Promise<void> | undefined
    const cancel = () => {
      cancellation ??= cancelDatabaseBackend(connectionString, backend!.pid, backend!.started_at, 'read-cancel')
        .catch(error => console.error('[Database] An abandoned read could not be cancelled', error))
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
  }, 'read committed')
}
