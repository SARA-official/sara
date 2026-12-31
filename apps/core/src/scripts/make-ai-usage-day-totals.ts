import { setPriority } from 'node:os'
import { parseArgs } from 'node:util'

import { refreshAIUsageDayTotals } from '../ai-runtime/usage/accounting/AIUsageDayTotals'
import { closeDatabase, getDatabase, suppressDatabaseQueryLog } from '../config/database'

/**
 * Makes the missing or changed day totals of the AI usage page once, for as long as no worker with the
 * maintenance step runs. The same function as in the heartbeat: one tenant's day per
 * transaction, newest day first. Safe to repeat and to run beside the heartbeat; Ctrl-C or SIGTERM ends
 * it after the day at hand, and what is made stays made.
 *
 *   pnpm -C apps/core usage:day-totals [--pause-ms 1000]
 *
 * Needs the environment of a Core worker: DATABASE_URL and PLATFORM_ADMIN_DATABASE_URL.
 */
async function main() {
  const { values } = parseArgs({ options: { 'pause-ms': { type: 'string', default: '1000' } } })
  const pauseMs = Number(values['pause-ms'])
  if (!Number.isSafeInteger(pauseMs) || pauseMs < 0) throw new Error('--pause-ms must be a whole number of milliseconds.')

  // Only this process: the database's own work is held back by the rest between the days.
  setPriority(19)
  suppressDatabaseQueryLog()
  const stop = new AbortController()
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => stop.abort())

  const result = await refreshAIUsageDayTotals(getDatabase(), new Date(), {
    runMs: Number.POSITIVE_INFINITY,
    pauseMs,
    signal: stop.signal,
    onDay: ({ tenantId, day, made, ms, left }) =>
      console.log(`${day} ${tenantId} ${made ? `made in ${ms} ms` : 'skipped, another run holds this tenant'}, ${left} left`),
  })
  console.log(`${stop.signal.aborted ? 'Stopped' : 'Done'}: ${result.made} of ${result.due} days made.`)
}

main()
  .catch(error => {
    console.error(error)
    process.exitCode = 1
  })
  .finally(closeDatabase)
