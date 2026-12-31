import { describeAccountSyncError } from './account-sync-error'

export interface ActiveMailSync {
  id: string
  started_at: string
  counters: {
    fetched?: number
    expected_total?: number
    current_folder?: string | null
    progress_updated_at?: string
  }
}

export interface MailImportRun extends ActiveMailSync {
  status: string | null
  finished_at: string | null
  request_profile?: { email_preferences?: Record<string, unknown> }
  error?: unknown
  counters: ActiveMailSync['counters'] & { upserted?: number; skipped?: number; resumable?: boolean; errors?: number; limit_reached?: boolean }
}

export type MailImportTranslate = (key: 'importProgress' | 'importRunning' | 'importInterrupted' | 'importCompleted' | 'importCompletedBreakdown' | 'importReadCount' | 'importInterruptedCount' | 'importCountUnavailable' | 'importLimited', values?: Record<string, string | number>) => string

export function formatMailImportProgress(run: MailImportRun, t: MailImportTranslate): string {
  const { fetched, expected_total, current_folder } = run.counters
  const interrupted = Boolean(run.finished_at && (run.status === 'partial' || run.status === 'error'))
  if (typeof fetched !== 'number' || !Number.isFinite(fetched))
    return t(run.finished_at ? 'importCountUnavailable' : 'importRunning')
  const values = { fetched, total: expected_total ?? 0, folder: current_folder || '…' }
  if (typeof expected_total !== 'number' || expected_total <= 0)
    return t(interrupted ? 'importInterruptedCount' : run.finished_at || fetched > 0 ? 'importReadCount' : 'importRunning', values)
  if (run.finished_at && run.counters.limit_reached === true) return t('importLimited', values)
  if (interrupted) return t('importInterrupted', values)
  if (run.status === 'success' && typeof run.counters.upserted === 'number' &&
      typeof run.counters.skipped === 'number' && run.counters.skipped > 0) {
    return t('importCompletedBreakdown', { ...values, upserted: run.counters.upserted, skipped: run.counters.skipped })
  }
  return t(run.status === 'success' ? 'importCompleted' : 'importProgress', values)
}

/** Resume the recorded scope; never widen the historical window or folder selection. */
export function resumeMailImportPreferences(run: Pick<MailImportRun, 'request_profile'>) {
  return { ...(run.request_profile?.email_preferences || {}), resume_mode: 'continue' as const }
}

export function canResumeMailImport(run: MailImportRun): boolean {
  return Boolean(run.finished_at && (run.status === 'partial' || run.status === 'error') && run.counters.resumable)
}

export interface AccountSyncFacts {
  mail_import?: MailImportRun | null
  active_mail_sync?: ActiveMailSync | null
  id: string
  email: string | null
  label: string | null
  status: string
  heartbeat_sync_enabled?: boolean
  auto_sync_products?: Array<'calendar' | 'contacts' | 'email'>
  last_delta_sync_at?: string | null
  last_full_sync_at?: string | null
  processing_attempts?: number
  last_error?: unknown
  last_heartbeat_error?: unknown
}

export interface AccountSyncAttention {
  id: string
  provider: 'google' | 'microsoft' | 'imap'
  identity: string | null
  lastSuccess: string | null
  products: Array<'calendar' | 'contacts' | 'email'>
  automaticSyncDisabled: boolean
  error: string | null
  attempts: number | null
  importProgress?: ActiveMailSync
  credentialAction: 'reconnect_required' | 'attention_required' | null
}

/** A terminal run is never projected here. Progress expires before the orphan reaper. */
export function currentAccountImport(
  account: Pick<AccountSyncFacts, 'id' | 'active_mail_sync'>,
  now = Date.now()
): ActiveMailSync | null {
  const run = account.active_mail_sync
  if (!run) return null
  const updated = Date.parse(run.counters.progress_updated_at ?? run.started_at)
  return Number.isFinite(updated) && now - updated < 45 * 60_000 ? run : null
}

export function lastSuccessfulAccountSync(account: AccountSyncFacts): string | null {
  return (
    [account.last_delta_sync_at, account.last_full_sync_at]
      .filter((value): value is string => Boolean(value && Number.isFinite(Date.parse(value))))
      .sort((a, b) => Date.parse(b) - Date.parse(a))[0] ?? null
  )
}

export function accountSyncAttention(
  provider: AccountSyncAttention['provider'],
  account: AccountSyncFacts,
  credentialAction: AccountSyncAttention['credentialAction'],
  now = Date.now()
): AccountSyncAttention | null {
  // A user-disconnected account has nothing to sync and nothing to fix; it is not an attention item.
  if (account.status === 'revoked') return null
  const importProgress = currentAccountImport(account, now)
  const lastSuccess = lastSuccessfulAccountSync(account)
  const error = describeAccountSyncError({
    lastError: account.last_heartbeat_error ?? account.last_error,
    lastSyncAt: lastSuccess,
    credentialHealthy: !credentialAction && account.status === 'active',
  })
  const currentError = error?.tone === 'current' ? error.message : null
  const automaticSyncDisabled = account.heartbeat_sync_enabled === false
  const stale = lastSuccess !== null && now - Date.parse(lastSuccess) >= 86_400_000
  if (!importProgress && !stale && !automaticSyncDisabled && !currentError && !credentialAction) return null
  return {
    ...(importProgress ? { importProgress } : {}),
    id: account.id,
    provider,
    identity: account.email || account.label,
    lastSuccess,
    products: account.auto_sync_products ?? [],
    automaticSyncDisabled,
    error: currentError,
    attempts: Number.isFinite(account.processing_attempts) ? account.processing_attempts! : null,
    credentialAction,
  }
}

export function formatSyncTimestamp(value: string, locale: string, timeZone?: string): string {
  return new Intl.DateTimeFormat(locale, {
    timeZone,
    year: 'numeric',
    month: 'short',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    timeZoneName: 'short',
  }).format(new Date(value))
}

/** Compact account-row copy; warnings retain the exact timestamp and elapsed seconds. */
export function formatAccountSyncTime(
  value: string,
  locale: string,
  timeZone?: string,
  now = Date.now()
): { stale: boolean; text: string } | null {
  const timestamp = Date.parse(value)
  if (!Number.isFinite(timestamp)) return null
  const seconds = Math.max(0, Math.floor((now - timestamp) / 1_000))
  if (seconds < 86_400) {
    const unit = seconds < 3_600 ? 'minute' : 'hour'
    const amount = Math.floor(seconds / (unit === 'minute' ? 60 : 3_600))
    const text = new Intl.RelativeTimeFormat(locale, { numeric: 'auto', style: 'short' }).format(
      -amount,
      unit
    )
    return {
      stale: false,
      text: locale.startsWith('en') ? text.replace(/hr\.?/g, 'h').replace(/min\./g, 'min') : text,
    }
  }
  const date = new Date(timestamp)
  const calendarYear = new Intl.DateTimeFormat(locale, { timeZone, year: 'numeric' })
  return {
    stale: true,
    text: new Intl.DateTimeFormat(locale.startsWith('en') ? 'en-GB' : locale, {
      timeZone,
      weekday: 'short',
      day: 'numeric',
      month: 'short',
      ...(calendarYear.format(date) !== calendarYear.format(new Date(now))
        ? { year: 'numeric' as const }
        : {}),
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).format(date),
  }
}

/** Display elapsed time to the second without rounding it into a threshold label. */
export function formatSyncAge(value: string, locale: string, now = Date.now()): string {
  let seconds = Math.max(0, Math.floor((now - Date.parse(value)) / 1_000))
  const units = [
    ['day', 86_400],
    ['hour', 3_600],
    ['minute', 60],
    ['second', 1],
  ] as const
  return units
    .flatMap(([unit, divisor]) => {
      const amount = Math.floor(seconds / divisor)
      seconds %= divisor
      if (!amount && unit !== 'second') return []
      const formatted = new Intl.NumberFormat(locale, {
        style: 'unit',
        unit,
        unitDisplay: 'long',
      }).format(amount)
      // The age follows "vor" / "seit" in German and therefore uses the dative.
      return [
        locale.startsWith('de') && unit === 'day' && amount !== 1
          ? formatted.replace(/ Tage$/, ' Tagen')
          : formatted,
      ]
    })
    .join(', ')
}
