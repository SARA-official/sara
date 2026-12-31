import { sql } from 'kysely'
import { getDatabase, suppressDatabaseQueryLog } from '../config/database'
import { closeAsksOfEndedSessions } from '../services/AgentSessionAskClosure'
import { runWithDatabaseTenantContext } from '../services/DatabaseTenantContext'

/** 7.8 S6: one-off Demo repair, run by the maintainer with the Demo DATABASE_URL.
 * --tenant <uuid> reports and rolls back. Add --execute
 * --expected-database 127.0.0.1:55322/postgres to commit, then rerun to verify zero.
 * Report mode exercises the same writes inside a transaction; it is not a read-only probe.
 */
export async function runCloseEndedSessionAsks(argv = process.argv.slice(2)) {
  let tenantId = ''
  let expectedDatabase: string | undefined
  let execute = false
  const seen = new Set<string>()
  for (let index = 0; index < argv.length; index++) {
    const flag = argv[index]!
    if (seen.has(flag)) throw new Error('Duplicate argument')
    seen.add(flag)
    if (flag === '--execute') {
      execute = true
    } else if (flag === '--tenant' || flag === '--expected-database') {
      const value = argv[++index]
      if (!value || value.startsWith('--')) throw new Error('Missing argument value')
      if (flag === '--tenant') tenantId = value
      else expectedDatabase = value
    } else {
      throw new Error('Unknown argument')
    }
  }
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(tenantId)) {
    throw new Error('--tenant requires an explicit UUID')
  }
  const url = new URL(process.env.DATABASE_URL ?? '')
  const target = `${url.hostname}:${url.port || '5432'}${url.pathname}`
  // Query parameters can override pg's host/database: refuse them before opening a connection.
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || url.search || url.hash
    || target !== '127.0.0.1:55322/postgres') {
    throw new Error('Only the isolated Demo database URL without query parameters is allowed')
  }
  if ((execute || expectedDatabase !== undefined) && expectedDatabase !== target) {
    throw new Error('--expected-database must match the isolated Demo target')
  }
  suppressDatabaseQueryLog()
  const db = getDatabase()
  const reportRollback = new Error('REPORT_ROLLBACK')
  let report: {
    mode: 'report' | 'execute'
    target: string
    tenantId: string
    askIds: number
    waitIds: number
    bySessionStatus: Array<{ status: string; askIds: number; waitIds: number }>
  } | undefined
  try {
    await runWithDatabaseTenantContext({ tenantId }, async () => {
      try {
        await db.transaction().execute(async trx => {
          const identity = await sql<{ database: string }>`SELECT current_database() AS database`.execute(trx)
          if (identity.rows[0]?.database !== 'postgres') throw new Error('Database identity mismatch')
          const closed = await closeAsksOfEndedSessions(trx, { tenantId, reason: 'backfill_7_8' })
          // Count actual helper results, including workplanner asks and wait-only sessions.
          const counts = await sql<{ status: string; askIds: number; waitIds: number }>`
            SELECT session.status,
              count(*) FILTER (WHERE closed.kind = 'ask')::int AS "askIds",
              count(*) FILTER (WHERE closed.kind = 'wait')::int AS "waitIds"
            FROM (
              SELECT session_id, tenant_id, 'ask' AS kind FROM agent_session_ask
              WHERE tenant_id = ${tenantId}::uuid AND id = ANY(${closed.askIds}::uuid[])
              UNION ALL
              SELECT session_id, tenant_id, 'wait' AS kind FROM agent_session_wait
              WHERE tenant_id = ${tenantId}::uuid AND request_id = ANY(${closed.waitIds}::uuid[])
            ) closed
            JOIN agent_session session ON session.id = closed.session_id AND session.tenant_id = closed.tenant_id
            GROUP BY session.status ORDER BY session.status
          `.execute(trx)
          report = { mode: execute ? 'execute' : 'report', target, tenantId,
            askIds: closed.askIds.length, waitIds: closed.waitIds.length, bySessionStatus: counts.rows }
          if (!execute) throw reportRollback
        })
      } catch (error) {
        if (error !== reportRollback) throw error
      }
    })
    // Emit success only after the transaction has committed or rolled back successfully.
    process.stdout.write(`${JSON.stringify(report)}\n`)
    return report
  } finally {
    await db.destroy()
  }
}

if (/close-ended-session-asks\.(?:ts|js)$/.test(process.argv[1] ?? '')) {
  runCloseEndedSessionAsks().catch(() => {
    // Do not print database errors or URLs containing credentials.
    process.stderr.write('CLOSE_ENDED_SESSION_ASKS_FAILED\n')
    process.exitCode = 1
  })
}
