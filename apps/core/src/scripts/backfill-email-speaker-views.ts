import { readFile, readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { sql } from 'kysely'
import { getDatabase, suppressDatabaseQueryLog } from '../config/database'
import { getCapturedRuntimeEnvironmentIfPresent } from '../config/runtimeEnvironment'
import { runWithDatabaseTenantContext } from '../services/DatabaseTenantContext'
import { TenantAccessService } from '../services/TenantAccessService'
import { mailboxReadAccountPredicate } from '../services/MailboxReadAccess'
import { EmailSpeakerViewBackfillService } from '../services/EmailSpeakerViewBackfillService'
import { EmailSpeakerSearchRefreshService } from '../services/EmailSpeakerSearchRefreshService'

const DEFAULT_TENANT = '00000000-0000-4000-8000-000000000001'
const DEFAULT_USER = '84485db2-0c69-411a-bb35-39eeb31349f1'
const DEMO_TARGET = '127.0.0.1:55322/postgres'
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
export interface SpeakerBackfillCliCursor {
  accountId: string
  messageId: string | null
}

/** Same explicit isolated Demo endpoint fence as the existing artifact source backfill. */
export function assertEmailSpeakerBackfillDemoTarget(input: {
  databaseUrl?: string
  runtimeEnvironment?: string
  apply: boolean
  expectedDatabase?: string
}) {
  let url: URL
  try {
    url = new URL(input.databaseUrl ?? '')
  } catch {
    throw new Error('EMAIL_SPEAKER_BACKFILL_DEMO_ONLY')
  }
  const target = `${url.hostname}:${url.port || '5432'}${url.pathname}`
  if (
    input.runtimeEnvironment !== 'demo' ||
    !['postgres:', 'postgresql:'].includes(url.protocol) ||
    url.search ||
    url.hash ||
    target !== DEMO_TARGET ||
    (input.apply && input.expectedDatabase !== DEMO_TARGET)
  )
    throw new Error('EMAIL_SPEAKER_BACKFILL_DEMO_ONLY')
}

export function parseEmailSpeakerBackfillArgs(argv: string[]) {
  const values = new Map<string, string>()
  const switches = new Set<string>()
  for (let index = 0; index < argv.length; index++) {
    const key = argv[index]
    if (['--apply', '--help', '--refresh-search-vector', '--include-revoked'].includes(key)) {
      switches.add(key)
      continue
    }
    if (
      ![
        '--tenant',
        '--user',
        '--account',
        '--after',
        '--batch-size',
        '--expected-database',
        '--pause-ms',
        '--max-batches',
      ].includes(key) ||
      !argv[index + 1] ||
      argv[index + 1].startsWith('--') ||
      values.has(key)
    )
      throw new Error('EMAIL_SPEAKER_BACKFILL_ARGUMENTS_INVALID')
    values.set(key, argv[++index])
  }
  // An override names both principals, so a tenant change cannot silently reuse
  // the default owner's user and report another mailbox scope as complete.
  const tenantId = (values.get('--tenant') ?? DEFAULT_TENANT).toLowerCase()
  const userId = (values.get('--user') ?? DEFAULT_USER).toLowerCase()
  if (values.has('--tenant') !== values.has('--user') || !UUID.test(tenantId) || !UUID.test(userId))
    throw new Error('EMAIL_SPEAKER_BACKFILL_ARGUMENTS_INVALID')
  const accountId = values.get('--account') ?? null
  const after = values.get('--after')
  const parts = after?.split(':')
  if (accountId && !UUID.test(accountId))
    throw new Error('EMAIL_SPEAKER_BACKFILL_ARGUMENTS_INVALID')
  if (
    parts &&
    (parts.length !== 2 || !UUID.test(parts[0]) || (parts[1] !== 'start' && !UUID.test(parts[1])))
  )
    throw new Error('EMAIL_SPEAKER_BACKFILL_ARGUMENTS_INVALID')
  const cursor: SpeakerBackfillCliCursor | null = parts
    ? { accountId: parts[0], messageId: parts[1] === 'start' ? null : parts[1] }
    : null
  if (cursor && accountId && cursor.accountId !== accountId)
    throw new Error('EMAIL_SPEAKER_BACKFILL_ARGUMENTS_INVALID')
  const batchSize = Number(values.get('--batch-size') ?? 25)
  if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > 5000)
    throw new Error('EMAIL_SPEAKER_BACKFILL_ARGUMENTS_INVALID')
  const pauseMs = Number(values.get('--pause-ms') ?? 15000)
  const maxBatches = values.has('--max-batches') ? Number(values.get('--max-batches')) : null
  if (
    !Number.isSafeInteger(pauseMs) ||
    pauseMs < 0 ||
    (maxBatches !== null && (!Number.isSafeInteger(maxBatches) || maxBatches < 1))
  )
    throw new Error('EMAIL_SPEAKER_BACKFILL_ARGUMENTS_INVALID')
  return {
    tenantId,
    userId,
    pauseMs,
    maxBatches,
    apply: switches.has('--apply'),
    refreshSearchVector: switches.has('--refresh-search-vector'),
    includeRevoked: switches.has('--include-revoked'),
    help: switches.has('--help'),
    accountId,
    cursor,
    batchSize,
    expectedDatabase: values.get('--expected-database'),
  }
}

export function encodeEmailSpeakerBackfillCursor(cursor: SpeakerBackfillCliCursor): string {
  return `${cursor.accountId}:${cursor.messageId ?? 'start'}`
}

const OUTBOX = '/srv/sara/.coordination/outbox'
// Default 8; the maintainer raises it per run on the busy Demo host (decided 13.11.: load is steered, not a gate): EMAIL_SPEAKER_BACKFILL_LOAD_CEILING.
const LOAD_CEILING = Number(process.env.EMAIL_SPEAKER_BACKFILL_LOAD_CEILING ?? 8)
const RECHECK_MS = 30000
const PUBLISH_WINDOW_MS = 10 * 60 * 1000

type BackfillLoadState = { load1: number; publishNote: string | null }

async function readLoad1(): Promise<number> {
  const load = Number((await readFile('/proc/loadavg', 'utf8')).trim().split(/\s+/)[0])
  if (!Number.isFinite(load) || load < 0) throw new Error('EMAIL_SPEAKER_BACKFILL_LOAD_UNAVAILABLE')
  return load
}

export async function readEmailSpeakerBackfillLoadState(
  now = Date.now(),
  outbox = OUTBOX
): Promise<BackfillLoadState> {
  const load1 = await readLoad1()
  for (const name of (await readdir(outbox))
    .filter((name) => name.includes('PUBLISH-IN-2MIN'))
    .sort()) {
    try {
      const note = await stat(join(outbox, name))
      if (note.isFile() && note.mtimeMs > now - PUBLISH_WINDOW_MS)
        return { load1, publishNote: name }
    } catch (error) {
      // A removed announcement is no longer active; other read failures must stop the runner.
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
  return { load1, publishNote: null }
}

/** The same operator guard applies to both existing batch operations; it never selects data. */
export async function waitForEmailSpeakerBackfillWindow(input: {
  signal: AbortSignal
  pauseMs: number
  report: (state: BackfillLoadState) => void
  readState?: () => Promise<BackfillLoadState>
  wait?: (ms: number, signal: AbortSignal) => Promise<void>
}): Promise<BackfillLoadState | null> {
  const wait = input.wait ?? ((ms, signal) => sleep(ms, undefined, { signal }))
  try {
    if (input.signal.aborted) return null
    if (input.pauseMs) await wait(input.pauseMs, input.signal)
    while (!input.signal.aborted) {
      const state = await (input.readState ?? readEmailSpeakerBackfillLoadState)()
      if (input.signal.aborted) return null
      if (state.load1 <= LOAD_CEILING && !state.publishNote) return state
      input.report(state)
      await wait(RECHECK_MS, input.signal)
    }
  } catch (error) {
    if (!input.signal.aborted) throw error
  }
  return null
}

export async function runEmailSpeakerBackfillCli(argv = process.argv.slice(2)) {
  const args = parseEmailSpeakerBackfillArgs(argv)
  if (args.help) {
    process.stdout.write(
      'Read-only by default. Scans active Demo mailbox accounts of the default owner; --account UUID selects one.\n' +
        'Pass --tenant TENANT_UUID --user USER_UUID together to select another verified mailbox owner.\n' +
        'Options: --batch-size 25 --pause-ms 15000 --max-batches N --after ACCOUNT_UUID:MESSAGE_UUID (or ACCOUNT_UUID:start).\n' +
        'Before every batch: wait for load1 <= 8 and no PUBLISH-IN-2MIN note younger than 10 minutes; recheck every 30s.\n' +
        'Use --include-revoked to include retained revoked accounts of the selected owner; archive/deletion and AI policy still apply.\n' +
        'Use --refresh-search-vector to refresh the index from already stored current views.\n' +
        'Writes require --apply --expected-database 127.0.0.1:55322/postgres. No providers/jobs/source-body changes.\n'
    )
    return
  }
  assertEmailSpeakerBackfillDemoTarget({
    databaseUrl: process.env.DATABASE_URL,
    runtimeEnvironment: getCapturedRuntimeEnvironmentIfPresent(),
    apply: args.apply,
    expectedDatabase: args.expectedDatabase,
  })
  suppressDatabaseQueryLog()
  const db = getDatabase()
  const stopped = new AbortController()
  const stop = () => stopped.abort()
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  let next = args.cursor
  try {
    const identity = await sql<{ database: string }>`SELECT current_database() AS database`.execute(
      db
    )
    if (identity.rows[0]?.database !== 'postgres')
      throw new Error('EMAIL_SPEAKER_BACKFILL_DEMO_ONLY')
    await runWithDatabaseTenantContext({ tenantId: args.tenantId, userId: args.userId }, async () => {
      const access = await new TenantAccessService({ db }).resolveTenantContextFresh({
        requestedTenantId: args.tenantId,
        userId: args.userId,
      })
      if (access.tenantId !== args.tenantId || !['admin', 'user'].includes(access.tenantRole ?? ''))
        throw new Error('EMAIL_SPEAKER_BACKFILL_OWNER_ACCESS_DENIED')
      let query = db
        .selectFrom('integration_account as account')
        .select('account.id')
        .where('account.tenant_id', '=', args.tenantId)
        .where('account.user_id', '=', args.userId)
        .where(sql<boolean>`account.deleted_at IS NULL`)
        .where('account.status', 'in', args.includeRevoked ? ['active', 'revoked'] : ['active'])
        .where(mailboxReadAccountPredicate('account', args.userId, false))
        .orderBy('account.id', 'asc')
      if (args.accountId) query = query.where('account.id', '=', args.accountId)
      const accounts = await query.execute()
      if (args.accountId && !accounts.length)
        throw new Error('EMAIL_SPEAKER_BACKFILL_ACCOUNT_UNAVAILABLE')
      const service = new EmailSpeakerViewBackfillService(db)
      const searchService = new EmailSpeakerSearchRefreshService(db)
      let totalCompleted = 0,
        totalPersisted = 0,
        totalUnchanged = 0,
        totalRefreshed = 0
      let batches = 0
      const reportPause = (status: 'stopped' | 'paused') =>
        process.stdout.write(
          `${JSON.stringify({
            mode: args.apply ? 'apply' : 'measure',
            operation: args.refreshSearchVector ? 'search_vector' : 'speaker_views',
            status,
            reason: status === 'paused' ? 'max_batches' : 'interrupted',
            batches,
            has_more: next !== null,
            next_cursor: next ? encodeEmailSpeakerBackfillCursor(next) : null,
            completed_sources: totalCompleted,
            persisted_sources: totalPersisted,
            unchanged_sources: totalUnchanged,
            refreshed_vectors: totalRefreshed,
          })}\n`
        )
      for (const [accountIndex, account] of accounts.entries()) {
        if (next && account.id < next.accountId) continue
        let after = next?.accountId === account.id ? next.messageId : null
        next = { accountId: account.id, messageId: after }
        for (;;) {
          const waitStarted = performance.now()
          const loadBefore = await waitForEmailSpeakerBackfillWindow({
            signal: stopped.signal,
            pauseMs: batches ? args.pauseMs : 0,
            report: (state) =>
              process.stdout.write(
                `${JSON.stringify({
                  status: 'waiting',
                  load1: state.load1,
                  publish_note: state.publishNote,
                  recheck_ms: RECHECK_MS,
                  next_cursor: next ? encodeEmailSpeakerBackfillCursor(next) : null,
                })}\n`
              ),
          })
          if (!loadBefore) {
            reportPause('stopped')
            return
          }
          const throttleWaitMs = performance.now() - waitStarted
          const batchStarted = performance.now()
          const scope = { tenantId: args.tenantId, userId: args.userId, sourceAccountId: account.id }
          const options = { after, batchSize: args.batchSize, signal: stopped.signal, includeRevoked: args.includeRevoked }
          const runner = args.refreshSearchVector ? searchService : service
          const result = args.apply
            ? await runner.applyBatch(scope, options)
            : await runner.measureBatch(scope, options)
          const batchWallMs = performance.now() - batchStarted
          batches += 1
          const following = accounts[accountIndex + 1]
          next = result.has_more
            ? { accountId: account.id, messageId: result.next_cursor }
            : following
              ? { accountId: following.id, messageId: null }
              : null
          totalCompleted += result.completed_sources
          totalPersisted += result.persisted_sources
          totalUnchanged += result.unchanged_sources
          const refreshed = 'refreshed_vectors' in result ? result.refreshed_vectors : 0
          totalRefreshed += typeof refreshed === 'number' ? refreshed : 0
          const loadAfter = await readLoad1()
          process.stdout.write(
            `${JSON.stringify({
              ...result,
              operation: args.refreshSearchVector ? 'search_vector' : 'speaker_views',
              batch_number: batches,
              batch_wall_ms: batchWallMs,
              throttle_wait_ms: throttleWaitMs,
              batch_sources_per_second:
                result.completed_sources / Math.max(batchWallMs / 1000, 0.001),
              load1_before: loadBefore.load1,
              load1_after: loadAfter,
              pause_ms: args.pauseMs,
              account_id: account.id,
              batch_status: result.status,
              status: result.status === 'blocked' ? 'blocked' : 'running',
              has_more: next !== null,
              next_cursor: next ? encodeEmailSpeakerBackfillCursor(next) : null,
              counters: {
                completed_sources: totalCompleted,
                persisted_sources: totalPersisted,
                unchanged_sources: totalUnchanged,
                refreshed_vectors: totalRefreshed,
              },
            })}\n`
          )
          if (result.status === 'blocked') {
            process.exitCode = 2
            return
          }
          if (next && args.maxBatches !== null && batches >= args.maxBatches) {
            reportPause('paused')
            return
          }
          if (!result.has_more) break
          after = result.next_cursor
        }
      }
      next = null
      process.stdout.write(
        `${JSON.stringify({
          mode: args.apply ? 'apply' : 'measure',
          operation: args.refreshSearchVector ? 'search_vector' : 'speaker_views',
          status: 'complete',
          has_more: false,
          next_cursor: null,
          active_accounts: accounts.length,
          completed_sources: totalCompleted,
          persisted_sources: totalPersisted,
          unchanged_sources: totalUnchanged,
          refreshed_vectors: totalRefreshed,
        })}\n`
      )
    })
  } catch {
    process.stderr.write(
      `${JSON.stringify({
        status: 'blocked',
        code: 'EMAIL_SPEAKER_BACKFILL_FAILED',
        has_more: true,
        next_cursor: next ? encodeEmailSpeakerBackfillCursor(next) : null,
      })}\n`
    )
    process.exitCode = 1
  } finally {
    process.removeListener('SIGINT', stop)
    process.removeListener('SIGTERM', stop)
    await db.destroy()
  }
}

if (/backfill-email-speaker-views\.(?:ts|js)$/.test(process.argv[1] ?? '')) {
  runEmailSpeakerBackfillCli().catch(() => {
    process.stderr.write('EMAIL_SPEAKER_BACKFILL_FAILED\n')
    process.exitCode = 1
  })
}
