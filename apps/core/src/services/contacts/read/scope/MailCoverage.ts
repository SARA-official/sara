import { sql, type Kysely } from 'kysely'
import type { Database } from '../../../../config/database'

/**
 * How complete the principal's mail is, as a period rather than a flag (decision D2, 2026-09-19).
 *
 * `integration_account.last_full_sync_at` is never written — every sync path calls
 * `updateDeltaCursor` with `'delta'` — so no mailbox is ever "fully synced" and every mail number
 * in Contacts would read as permanently unknown or as a lower bound. What a mailbox can prove is
 * a window: from the earliest message the sync has stored (`H`) to now, everything is there, as
 * long as the mailbox is still syncing. A delta cursor that silently skipped a message cannot be
 * detected, so a number without its window would be invented completeness; the same number with
 * "since H" is an honest statement about a period.
 *
 * Several mailboxes: the combined window is the LATEST of their `H` values, because only from
 * that point on does the statement hold for every one of them. Every reader that shows a number
 * from this coverage must show `since` with it.
 */

/** A mailbox counts as syncing while its last successful sync is younger than this. */
export const MAIL_SYNC_FRESH_MS = 24 * 60 * 60_000

export type MailCoverageQuality = 'complete_since' | 'partial' | 'unknown'

/** The columns of `integration_account` this module reads; every caller already selects them. */
export interface MailAccountSyncRow {
  id: string
  provider: string
  last_full_sync_at: Date | null
  last_delta_sync_at: Date | null
}

export interface MailAccountCoverage {
  accountId: string
  provider: string
  quality: MailCoverageQuality
  /** The earliest stored message of this mailbox; `null` unless the mailbox is `complete_since`. */
  since: string | null
  lastSyncAt: string | null
}

export interface MailCoverage {
  quality: MailCoverageQuality
  since: string | null
  reasonCode: string | null
  accounts: MailAccountCoverage[]
}

export const NO_MAIL_ACCOUNT_COVERAGE: MailCoverage = {
  quality: 'unknown',
  since: null,
  reasonCode: 'no_mail_account',
  accounts: [],
}

/** An unknown coverage a reader can return when it never resolved one (never a fake window). */
export function unknownMailCoverage(reasonCode: string): MailCoverage {
  return { quality: 'unknown', since: null, reasonCode, accounts: [] }
}

/** The newest successful sync of a mailbox; a full sync counts at least as much as a delta one. */
export function lastMailSyncAt(row: MailAccountSyncRow): Date | null {
  return (
    [row.last_full_sync_at, row.last_delta_sync_at]
      .filter((value): value is Date => value instanceof Date)
      .sort((a, b) => b.getTime() - a.getTime())[0] ?? null
  )
}

export function mailSyncIsFresh(row: MailAccountSyncRow, now: Date): boolean {
  const last = lastMailSyncAt(row)
  return last !== null && now.getTime() - last.getTime() <= MAIL_SYNC_FRESH_MS
}

/**
 * One mailbox's coverage. A mailbox that never synced knows nothing; one whose sync fell behind
 * more than a day is partial, as before D2; one that is still syncing is complete from its
 * earliest stored message on. A still-syncing mailbox with no message at all states no window:
 * how far back the sync reached cannot be read off an empty mailbox, and "complete since now"
 * would turn "nothing known" into an exact zero.
 */
export function accountMailCoverage(
  row: MailAccountSyncRow,
  earliest: Date | null,
  now: Date
): MailAccountCoverage {
  const last = lastMailSyncAt(row)
  const base = {
    accountId: row.id,
    provider: row.provider,
    lastSyncAt: last?.toISOString() ?? null,
  }
  if (last === null) return { ...base, quality: 'unknown', since: null }
  if (!mailSyncIsFresh(row, now)) return { ...base, quality: 'partial', since: null }
  if (earliest === null) return { ...base, quality: 'unknown', since: null }
  return { ...base, quality: 'complete_since', since: earliest.toISOString() }
}

/**
 * The window that holds for every selected mailbox: the latest of their starts. One mailbox that
 * is behind or silent makes the whole statement partial — the combined numbers are then lower
 * bounds, exactly as they were before D2.
 */
export function combineMailCoverage(accounts: readonly MailAccountCoverage[]): MailCoverage {
  if (!accounts.length) return NO_MAIL_ACCOUNT_COVERAGE
  const list = [...accounts]
  if (list.every((account) => account.quality === 'complete_since')) {
    const since = list
      .map((account) => account.since)
      .filter((value): value is string => value !== null)
      .sort()
      .at(-1)!
    return { quality: 'complete_since', since, reasonCode: null, accounts: list }
  }
  // Why the combined statement falls short is a property of the mailboxes that fall short.
  const short = list.filter((account) => account.quality !== 'complete_since')
  const reasonCode = short.some((account) => account.quality === 'partial')
    ? 'mail_sync_stale'
    : short.some((account) => account.lastSyncAt === null)
      ? 'mail_never_synced'
      : 'mail_no_synced_messages'
  // Nothing is known only when no mailbox contributes a window at all; otherwise the numbers are
  // real, just not provably whole.
  const quality: MailCoverageQuality = list.some(
    (account) => account.quality === 'complete_since' || account.quality === 'partial'
  )
    ? 'partial'
    : 'unknown'
  return { quality, since: null, reasonCode, accounts: list }
}

/** Current per-account windows for readers joining cached contact account IDs. */
export function accountWindowRows(coverage: MailCoverage) {
  return coverage.accounts.map((account) => ({
    account_id: account.accountId,
    quality: account.quality,
    since: account.since,
  }))
}

/** The earliest stored message per mailbox, in one grouped aggregate over the principal's mail. */
export async function earliestSyncedMailAt(
  db: Kysely<Database>,
  input: { tenantId: string; principalId: string; accountIds: readonly string[] }
): Promise<Map<string, Date>> {
  if (!input.accountIds.length) return new Map()
  const rows = await sql<{ source_account_id: string; earliest: Date | string | null }>`
    select em.source_account_id, min(coalesce(em.sent_at, em.received_at)) as earliest
    from email_message em
    where em.tenant_id = ${input.tenantId}::uuid
      and em.user_id = ${input.principalId}::uuid
      and em.deleted_at is null
      and em.source_account_id in (${sql.join(input.accountIds.map((id) => sql`${id}::uuid`))})
    group by em.source_account_id`.execute(db)
  const earliest = new Map<string, Date>()
  for (const row of rows.rows) {
    if (row.earliest === null || row.earliest === undefined) continue
    const value = row.earliest instanceof Date ? row.earliest : new Date(row.earliest)
    if (Number.isFinite(value.getTime())) earliest.set(row.source_account_id, value)
  }
  return earliest
}

interface MemoEntry {
  expires: number
  coverage: MailCoverage
}

const MEMO_TTL_MS = 60_000
const MEMO_LIMIT = 500
/**
 * The aggregate costs ~100 ms on a 19k-message mailbox and every contacts read wants the same
 * answer. The key carries each mailbox's own sync state, so a finished sync invalidates it at
 * once; the TTL bounds anything the key cannot see.
 */
const memo = new Map<string, MemoEntry>()

function memoKey(
  tenantId: string,
  principalId: string,
  accounts: readonly MailAccountSyncRow[]
): string {
  return JSON.stringify([
    tenantId,
    principalId,
    accounts
      .map((row) => [
        row.id,
        row.provider,
        row.last_full_sync_at?.toISOString() ?? null,
        row.last_delta_sync_at?.toISOString() ?? null,
      ])
      .sort(),
  ])
}

/** Only for tests that change the clock or the stored mail between two resolutions. */
export function clearMailCoverageMemo(): void {
  memo.clear()
}

/**
 * The principal's mail coverage over the given mailboxes. The earliest-message aggregate runs
 * only for mailboxes that are still syncing: when every mailbox is behind, the answer is partial
 * whatever their history is, so the read costs nothing.
 */
export async function resolveMailCoverage(
  db: Kysely<Database>,
  input: {
    tenantId: string
    principalId: string
    accounts: readonly MailAccountSyncRow[]
    now?: Date
  }
): Promise<MailCoverage> {
  const now = input.now ?? new Date()
  if (!input.accounts.length) return NO_MAIL_ACCOUNT_COVERAGE
  const key = memoKey(input.tenantId, input.principalId, input.accounts)
  const hit = memo.get(key)
  if (hit && hit.expires > now.getTime()) return hit.coverage
  const fresh = input.accounts.filter((row) => mailSyncIsFresh(row, now))
  const earliest = fresh.length
    ? await earliestSyncedMailAt(db, {
        tenantId: input.tenantId,
        principalId: input.principalId,
        accountIds: fresh.map((row) => row.id),
      })
    : new Map<string, Date>()
  const coverage = combineMailCoverage(
    input.accounts.map((row) => accountMailCoverage(row, earliest.get(row.id) ?? null, now))
  )
  if (memo.size >= MEMO_LIMIT) memo.clear()
  memo.set(key, { expires: now.getTime() + MEMO_TTL_MS, coverage })
  return coverage
}

/**
 * The same judgement in the three states every contacts read contract knows. `complete_since` is
 * complete — for the period the reader states next to the number, and only there.
 */
export function contractMailQuality(coverage: MailCoverage): 'complete' | 'partial' | 'unknown' {
  return coverage.quality === 'complete_since' ? 'complete' : coverage.quality
}

/**
 * Whether the window reaches back far enough to judge an absence over `days` — "gone quiet after
 * 90 days" cannot be answered by a mailbox that only covers the last week, and an exact 0 there
 * would claim "nobody" where the truth is "not known yet".
 */
export function windowCoversDays(coverage: MailCoverage, days: number, now: Date): boolean {
  if (coverage.quality !== 'complete_since' || coverage.since === null) return false
  return Date.parse(coverage.since) <= now.getTime() - days * 86_400_000
}

/** The wire shape shared by every contacts read (`coverage.mail`). */
export function mailCoverageWire(coverage: MailCoverage) {
  return {
    quality: coverage.quality,
    since: coverage.since,
    reason_code: coverage.reasonCode,
    accounts: coverage.accounts.map((account) => ({
      account_id: account.accountId,
      provider: account.provider,
      quality: account.quality,
      since: account.since,
      last_sync_at: account.lastSyncAt,
    })),
  }
}
