#!/usr/bin/env node
/**
 * SELECT only, no provider calls, no database writes.
 * Usage: CALENDAR_PARITY_DATABASE_URL=<selected Demo DB URL> node
 *   apps/core/scripts/calendar-series-parity.mjs --tenant <uuid> --graph <export.json>
 * The maintainer exports through the existing account token/ID-type path, with UTC starts.
 * Export shape (pages are complete raw Graph /events/{seriesMasterId}/instances responses):
 * { "tenantId":"...", "windowStart":"2026-11-15T16:00:00Z",
 *   "windowEnd":"2027-05-14T16:00:00Z", "series":[
 *     { "sourceAccountId":"...", "seriesMasterId":"...", "pages":[{"value":[]}]}] }
 * Use exactly the same startDateTime/endDateTime on every Graph request. Follow every
 * @odata.nextLink and include every page, in order. The window is [measurement, +180 days).
 * SQL uses UTC midnight for stored all-day dates. No credentials belong in the export.
 * stdout is a complete JSON protocol (including every differing ID); exit 0=equal,
 * 1=different sets, 2=invalid/incomplete input or failed read. --help needs no DB.
 */
import { readFile } from 'node:fs/promises'
import { parseArgs } from 'node:util'
import pg from 'pg'
import { require as tsxRequire } from 'tsx/cjs/api'

const { compareSeriesInstances } = tsxRequire('../src/services/calendarSeriesParity.ts', import.meta.url)
const DAY = 24 * 60 * 60 * 1000
const key = (account, series) => JSON.stringify([account, series])
const active = row => !row.deleted_at && row.status !== 'cancelled' &&
  row.sync_state !== 'tombstoned' && !row.is_cancelled_instance

async function main() {
  const { values } = parseArgs({ options: {
    tenant: { type: 'string' }, graph: { type: 'string' }, help: { type: 'boolean' },
  } })
  if (values.help) {
    console.log((await readFile(new URL(import.meta.url), 'utf8')).split('/**')[1].split('*/')[0])
    return
  }
  if (!values.tenant || !values.graph || !process.env.CALENDAR_PARITY_DATABASE_URL) {
    throw new Error('Required: --tenant, --graph and CALENDAR_PARITY_DATABASE_URL (explicit Demo DB selection)')
  }
  const input = JSON.parse(await readFile(values.graph, 'utf8'))
  const from = Date.parse(input.windowStart)
  const to = Date.parse(input.windowEnd)
  if (input.tenantId !== values.tenant || !Number.isFinite(from) || !Number.isFinite(to) ||
      to - from !== 180 * DAY || !Array.isArray(input.series)) {
    throw new Error('Export must match the selected tenant and contain a measurement-to-180-day window and series[]')
  }
  const exports = new Map()
  for (const series of input.series) {
    if (typeof series.sourceAccountId !== 'string' || !series.sourceAccountId ||
        typeof series.seriesMasterId !== 'string' || !series.seriesMasterId ||
        !Array.isArray(series.pages) || !series.pages.length) {
      throw new Error('Every series needs sourceAccountId, seriesMasterId and at least one Graph page')
    }
    const seriesKey = key(series.sourceAccountId, series.seriesMasterId)
    if (exports.has(seriesKey)) throw new Error('Duplicate account/series export')
    const instances = []
    series.pages.forEach((page, index) => {
      if (!Array.isArray(page.value) || page.error ||
          Boolean(page['@odata.nextLink']) !== (index < series.pages.length - 1)) {
        throw new Error('Incomplete Graph pagination or invalid Graph response')
      }
      for (const instance of page.value) {
        if (!instance || instance.seriesMasterId !== series.seriesMasterId ||
            typeof instance.id !== 'string' || !instance.id || instance['@removed']) {
          throw new Error('Graph instance is invalid or belongs to a different series')
        }
        instances.push(instance)
      }
    })
    exports.set(seriesKey, { ...series, instances })
  }

  const client = new pg.Client({ connectionString: process.env.CALENDAR_PARITY_DATABASE_URL,
    application_name: 'calendar-series-parity-8.19', connectionTimeoutMillis: 5000,
    options: '-c default_transaction_read_only=on -c statement_timeout=30000',
  })
  let rows
  let database
  try {
    await client.connect()
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY')
    await client.query('SET LOCAL ROLE sara_app')
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [values.tenant])
    database = (await client.query('SELECT current_database() AS name, current_user AS role, transaction_timestamp() AS measured_at')).rows[0]
    rows = (await client.query(`
      SELECT source_account_id, source_object_id, series_master_source_object_id,
             deleted_at, status, sync_state, is_cancelled_instance,
             COALESCE(start_time, start_date::timestamp AT TIME ZONE 'UTC') AS starts_at,
             raw->>'type' AS provider_type
      FROM calendar_event
      WHERE tenant_id = $1::uuid AND source_provider = 'microsoft'
        AND ((raw->>'type' = 'seriesMaster' AND deleted_at IS NULL
              AND status <> 'cancelled' AND sync_state <> 'tombstoned')
          OR (series_master_source_object_id IS NOT NULL
              AND COALESCE(start_time, start_date::timestamp AT TIME ZONE 'UTC') >= $2::timestamptz
              AND COALESCE(start_time, start_date::timestamp AT TIME ZONE 'UTC') < $3::timestamptz))
      ORDER BY source_account_id, source_object_id
    `, [values.tenant, input.windowStart, input.windowEnd])).rows
  } finally {
    // Roll back even this read-only transaction; this tool never owns persistent state.
    try { await client.query('ROLLBACK') } finally { await client.end() }
  }
  const groups = new Map()
  for (const row of rows) {
    const seriesId = row.provider_type === 'seriesMaster' ? row.source_object_id : row.series_master_source_object_id
    const seriesKey = key(row.source_account_id, seriesId)
    if (!groups.has(seriesKey) && active(row)) groups.set(seriesKey, [])
  }
  // Export-only series must be compared too: all their instances may be missing in SARA.
  for (const seriesKey of exports.keys()) if (!groups.has(seriesKey)) groups.set(seriesKey, [])
  for (const row of rows) groups.get(key(row.source_account_id, row.series_master_source_object_id))?.push(row)
  const missing = [...groups.keys()].filter(seriesKey => !exports.has(seriesKey))
  if (missing.length) throw new Error(`Missing Graph exports for account/series: ${missing.join(', ')}`)
  const results = [...groups].sort(([a], [b]) => a.localeCompare(b)).map(([seriesKey, saraRows]) => {
    const series = exports.get(seriesKey)
    return { sourceAccountId: series.sourceAccountId, seriesMasterId: series.seriesMasterId,
      ...compareSeriesInstances(saraRows, series.instances, { seriesMasterId: series.seriesMasterId,
        windowStart: input.windowStart, windowEnd: input.windowEnd }) }
  })
  console.log(JSON.stringify({ card: '8.19', tenantId: values.tenant, database,
    windowStart: input.windowStart, windowEnd: input.windowEnd, seriesCount: results.length, series: results,
  }, null, 2))
  if (results.some(result => result.onlySara.length || result.onlyMicrosoft.length)) process.exitCode = 1
}

main().catch(error => {
  // Do not echo connection strings, SQL parameters or provider payloads on connection failures.
  console.error(JSON.stringify({ card: '8.19', error: error instanceof Error ? error.message : 'Comparison failed' }))
  process.exitCode = 2
})
