import { describeAccountSyncError } from './account-sync-error'
import {
  currentAccountImport,
  lastSuccessfulAccountSync,
  type AccountSyncFacts,
} from './integration-sync-status'

/**
 * Pure row model for Settings > Integrations > Mail, Calendar & Chat (redesign
 * 2026-11-09). One status word per account; every sentence, reason and exact time lives in the (i).
 */

export type RowTone = 'ok' | 'info' | 'warn' | 'danger' | 'idle'
export type RowWord =
  | 'active'
  | 'importing'
  | 'paused'
  | 'neverSynced'
  | 'disturbed'
  | 'reconnect'
  | 'attention'
  | 'disconnected'
  | 'unavailable'
export type RowAction = 'resume' | 'reconnect' | null
export type RowReason =
  | 'reconnect'
  | 'attention'
  | 'disconnected'
  | 'paused'
  | 'neverSynced'
  | 'stale'
  | 'error'
  | 'unavailable'
  | null

export interface RowAccountFacts extends AccountSyncFacts {
  sync_health?: 'ok' | 'overdue' | 'not_scheduled'
  next_sync_at?: string | null
  next_retry_at?: string | null
}

export interface RowState {
  word: RowWord
  tone: RowTone
  /** ISO time of the last success, shown as a relative time next to the word. */
  lastSuccess: string | null
  /** Percent of a running import; replaces the relative time while importing. */
  percent: number | null
  action: RowAction
  /** Machine reason for the (i); the component turns it into words. */
  reason: RowReason
  currentError: boolean
}

export type CredentialState = 'healthy' | 'reconnect_required' | 'attention_required' | null

const DAY_MS = 86_400_000

export function deriveRowState(input: {
  account: RowAccountFacts
  credentialState: CredentialState
  unavailable: boolean
  now?: number
}): RowState {
  const { account, credentialState, unavailable } = input
  const now = input.now ?? Date.now()
  const lastSuccess = lastSuccessfulAccountSync(account)
  const base = { lastSuccess, percent: null, action: null, reason: null, currentError: false }
  if (unavailable) {
    return { ...base, word: 'unavailable', tone: 'idle', lastSuccess: null, reason: 'unavailable' }
  }
  // A user-disconnected account is a calm, final state, not a fault: nothing syncs, the only action
  // is to connect it again, and the mails already imported stay in SARA.
  if (account.status === 'revoked') {
    return { ...base, word: 'disconnected', tone: 'idle', lastSuccess: null, action: 'reconnect', reason: 'disconnected' }
  }
  if (credentialState === 'reconnect_required') {
    return { ...base, word: 'reconnect', tone: 'danger', action: 'reconnect', reason: 'reconnect' }
  }
  const failure = account.last_heartbeat_error ?? account.last_error
  const currentError =
    describeAccountSyncError({
      lastError: failure,
      lastSyncAt: lastSuccess,
      credentialHealthy: credentialState !== 'attention_required' && account.status === 'active',
    })?.tone === 'current'
  // An error account remains listed and must always offer a recovery action,
  // even when an old import row still reports progress or its sync switch is off.
  if (account.status === 'error') {
    return { ...base, word: 'attention', tone: 'warn', action: 'reconnect', reason: 'attention', currentError }
  }
  if (account.status === 'paused') {
    return { ...base, word: 'paused', tone: 'warn', action: 'resume', reason: 'paused', currentError }
  }
  const progress = currentAccountImport(account, now)
  if (progress) {
    const { fetched, expected_total } = progress.counters
    const percent =
      typeof fetched === 'number' && typeof expected_total === 'number' && expected_total > 0
        ? Math.min(100, Math.max(0, Math.round((fetched / expected_total) * 100)))
        : null
    return { ...base, word: 'importing', tone: 'info', percent, currentError }
  }
  if (credentialState === 'attention_required') {
    return {
      ...base,
      word: 'attention',
      tone: 'warn',
      action: 'reconnect',
      reason: 'attention',
      currentError,
    }
  }
  if (account.heartbeat_sync_enabled === false) {
    return { ...base, word: 'paused', tone: 'warn', action: 'resume', reason: 'paused', currentError }
  }
  if (currentError || account.sync_health === 'overdue' || account.sync_health === 'not_scheduled') {
    return { ...base, word: 'disturbed', tone: 'warn', reason: 'error', currentError }
  }
  if (!lastSuccess) {
    return { ...base, word: 'neverSynced', tone: 'warn', reason: 'neverSynced', currentError }
  }
  if (now - Date.parse(lastSuccess) >= DAY_MS) {
    return { ...base, word: 'disturbed', tone: 'warn', reason: 'stale', currentError }
  }
  return { ...base, word: 'active', tone: 'ok', currentError }
}

/** "vor 1 Min.", "vor 3 Std.", "vor 3 Tagen": always relative, never a calendar date. */
export function formatRelativeAgo(value: string, locale: string, now = Date.now()): string | null {
  const timestamp = Date.parse(value)
  if (!Number.isFinite(timestamp)) return null
  const seconds = Math.max(0, Math.floor((now - timestamp) / 1_000))
  const [amount, unit] =
    seconds < 3_600
      ? [Math.max(1, Math.floor(seconds / 60)), 'minute' as const]
      : seconds < DAY_MS / 1_000
        ? [Math.floor(seconds / 3_600), 'hour' as const]
        : [Math.floor(seconds / (DAY_MS / 1_000)), 'day' as const]
  const text = new Intl.RelativeTimeFormat(locale, { numeric: 'always', style: 'short' }).format(
    -amount,
    unit
  )
  return locale.startsWith('en') ? text.replace(/hr\.?/g, 'h').replace(/min\./g, 'min') : text
}

/**
 * Test accounts are separated from real ones (decided 2026-11-09, Q1 = C): the label carries
 * the word TEST, or the address is marked as a test sender. A switch on the account follows later.
 */
export type TestOrigin = 'label' | 'role'

export function testAccountOrigin(
  account: { email: string | null; label: string | null },
  testSenderAddresses: readonly string[] | null | undefined
): TestOrigin | null {
  const address = account.email?.trim().toLowerCase()
  if (address && testSenderAddresses?.some((entry) => entry.toLowerCase() === address)) return 'role'
  return account.label && /(^|[^\p{L}\p{N}])TEST($|[^\p{L}\p{N}])/iu.test(account.label) ? 'label' : null
}
