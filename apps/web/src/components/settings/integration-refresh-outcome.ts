/**
 * What "Refresh integrations" tells the user.
 *
 * `fetchStatuses()` in `IntegrationSettings` is the refresh handler, and it was silent in three
 * different ways at once:
 *
 *  1. a non-ok response was skipped by `if (statusRes?.ok)` with no `else`, so a 401 or a 500 left
 *     the previous data on screen and changed nothing visible;
 *  2. a thrown error reached `console.error` only;
 *  3. a successful refresh said nothing either, so a working button and a broken one looked
 *     identical.
 *
 * Silence on failure is the worst of the three, because the stale numbers still on screen read as
 * a fresh answer. This module turns the fetch results into a statement, and is kept pure so the
 * mapping is testable without rendering or mocking `fetch`.
 */

export type IntegrationRefreshOutcome =
  | { status: 'ok'; message: string }
  | { status: 'partial'; message: string; failed: string[] }
  | { status: 'error'; message: string; failed: string[] }

/** One requested source and whether it came back usable. `null` means "not requested here". */
export interface IntegrationRefreshSource {
  label: string
  ok: boolean | null
}

export interface IntegrationRefreshCopy {
  failed: (detail: string, failedSources: string[]) => string
  none: () => string
  refreshed: () => string
  allFailed: (failedSources: string[]) => string
  partial: (failedSources: string[]) => string
}

/**
 * Summarises a refresh.
 *
 * `partial` exists on purpose rather than collapsing into `ok` or `error`: the connections screen
 * draws from several endpoints, and "your accounts refreshed but the workspace OAuth config did
 * not" is a different statement from either "everything is current" or "refresh failed". Reporting
 * it as `ok` would put a fresh-looking screen in front of stale data — the exact defect this item
 * is about.
 */
export function summariseIntegrationRefresh(
  sources: IntegrationRefreshSource[],
  thrownError?: unknown,
  copy?: IntegrationRefreshCopy
): IntegrationRefreshOutcome {
  if (thrownError) {
    const detail =
      thrownError instanceof Error && thrownError.message
        ? thrownError.message
        : 'The refresh did not complete.'
    return {
      status: 'error',
      message: copy
        ? copy.failed(
            detail,
            sources.filter((source) => source.ok === false).map((source) => source.label)
          )
        : `Refresh failed: ${detail} The values below may be out of date.`,
      failed: sources.filter((source) => source.ok === false).map((source) => source.label),
    }
  }

  const requested = sources.filter((source) => source.ok !== null)
  const failed = requested.filter((source) => source.ok === false).map((source) => source.label)

  if (requested.length === 0) {
    return { status: 'ok', message: copy ? copy.none() : 'Nothing to refresh.' }
  }
  if (failed.length === 0) {
    return { status: 'ok', message: copy ? copy.refreshed() : 'Integrations refreshed.' }
  }
  if (failed.length === requested.length) {
    return {
      status: 'error',
      message: copy
        ? copy.allFailed(failed)
        : 'Refresh failed. The values below may be out of date.',
      failed,
    }
  }
  return {
    status: 'partial',
    message: copy
      ? copy.partial(failed)
      : `Refreshed, but ${failed.join(' and ')} could not be read. Those values may be out of date.`,
    failed,
  }
}
