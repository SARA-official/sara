/** Run after the projection migration, against the explicitly selected database.
 * Each committed batch is restartable: lanes_projected on the source row is the durable cursor.
 */
import { Pool } from 'pg'

async function main(): Promise<void> {
  const connectionString = process.env.DATABASE_URL
  if (!connectionString || !process.argv.includes('--execute')) {
    throw new Error('Set DATABASE_URL and pass --execute to start the heartbeat lane backfill')
  }
  const pool = new Pool({ connectionString, max: 1 })
  try {
    for (;;) {
      // The row lock serializes with dispatch updates; the trigger projects the locked current value.
      const result = await pool.query<{ count: string }>(`
        WITH batch AS MATERIALIZED (
          SELECT id FROM public.heartbeat_tick_health
           WHERE created_at > now() - interval '7 days' AND lanes_projected IS NULL
           ORDER BY created_at, id LIMIT 5000 FOR UPDATE
        ), updated AS (
          UPDATE public.heartbeat_tick_health t SET lanes = t.lanes
            FROM batch WHERE t.id = batch.id RETURNING t.id
        ) SELECT count(*)::text AS count FROM updated
      `)
      const count = Number(result.rows[0].count)
      console.log(`heartbeat lane backfill: ${count} ticks committed`)
      if (count === 0) break
    }
  } finally {
    await pool.end()
  }
}

main().catch((error: unknown) => {
  console.error('heartbeat lane backfill failed', error instanceof Error ? error.message : 'unknown error')
  process.exitCode = 1
})
