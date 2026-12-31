/**
 * (residual) — the sync-health strip must lead with the failures.
 *
 * The fixture mirrors the shared dev database on 2026-08-14: Google and Microsoft mail both
 * `partial` with a SQL error, calendars healthy, one calendar run in flight, one IMAP account that
 * has never synced.
 */
import { describe, expect, it } from 'vitest'
import type { SyncHealthProduct, SyncHealthResponse } from '@/lib/api/sync-health'
import { resolveTone, summarizeSyncHealth, toDisplayRows } from './sync-health-view'

function product(overrides: Partial<SyncHealthProduct> = {}): SyncHealthProduct {
  return {
    product: 'mail',
    run_id: 'run-1',
    state: 'success',
    status: 'success',
    mode: 'delta',
    run_trigger: 'heartbeat',
    started_at: '2026-08-13T22:47:00.000Z',
    finished_at: '2026-08-13T22:47:05.000Z',
    duration_ms: 5000,
    counters: {
      expected_total: null,
      discovered_total: null,
      fetched: null,
      upserted: null,
      deleted: null,
      skipped_existing: null,
      errors: null,
      progress_percent: null,
      phase: null,
      resumable: false,
      stopped_by_operator: false,
    },
    error: null,
    ...overrides,
  }
}

const payload: SyncHealthResponse = {
  schema: 'sara.integration-sync-health.v1',
  generated_at: '2026-08-14T00:00:00.000Z',
  totals: {
    accounts: 3,
    products: 5,
    running: 1,
    success: 1,
    partial: 2,
    error: 0,
    never_run: 1,
    with_error_payload: 2,
  },
  accounts: [
    {
      integration_account_id: 'acc-google',
      provider: 'google',
      account_label: 'Primary',
      account_email: 'erika.muster@example.invalid',
      account_status: 'active',
      heartbeat_sync_enabled: true,
      products: [
        product({
          product: 'mail',
          state: 'partial',
          status: 'partial',
          counters: {
            ...product().counters,
            expected_total: 67,
            fetched: 64,
            progress_percent: 96,
          },
          error: {
            message: 'could not determine data type of parameter $1',
            code: null,
            samples: [],
            stopped_by_operator: false,
          },
        }),
        product({ product: 'calendar' }),
      ],
    },
    {
      integration_account_id: 'acc-ms',
      provider: 'microsoft',
      account_label: 'Work',
      account_email: 'erika.muster@example.invalid',
      account_status: 'active',
      heartbeat_sync_enabled: true,
      products: [
        product({
          product: 'mail',
          state: 'partial',
          status: 'partial',
          counters: { ...product().counters, expected_total: 0, fetched: 1, progress_percent: 0 },
          error: {
            message: 'could not determine data type of parameter $1',
            code: null,
            samples: [],
            stopped_by_operator: false,
          },
        }),
        product({ product: 'calendar', state: 'running', status: null, finished_at: null }),
      ],
    },
    {
      integration_account_id: 'acc-imap',
      provider: 'imap',
      account_label: 'Legacy',
      account_email: null,
      account_status: 'active',
      heartbeat_sync_enabled: false,
      products: [
        product({
          product: 'mail',
          state: 'never_run',
          status: null,
          run_id: null,
          started_at: null,
          finished_at: null,
          duration_ms: null,
        }),
      ],
    },
  ],
}

describe('resolveTone', () => {
  it('treats an errored run as critical', () => {
    expect(resolveTone(product({ state: 'error' }))).toBe('critical')
  })

  it('treats a partial run with an error payload as a warning', () => {
    expect(
      resolveTone(
        product({
          state: 'partial',
          error: { message: 'boom', code: null, samples: [], stopped_by_operator: false },
        })
      )
    ).toBe('warning')
  })

  it('does not cry wolf over a budget-capped partial run with no errors', () => {
    expect(resolveTone(product({ state: 'partial' }))).toBe('info')
  })

  it('treats an operator stop as neutral, not as a failure', () => {
    expect(
      resolveTone(
        product({
          state: 'partial',
          error: {
            message: 'Stopped by operator',
            code: null,
            samples: [],
            stopped_by_operator: true,
          },
        })
      )
    ).toBe('neutral')
  })

  it('warns on a partial run whose only evidence is a non-zero error counter', () => {
    expect(
      resolveTone(product({ state: 'partial', counters: { ...product().counters, errors: 4 } }))
    ).toBe('warning')
  })
})

describe('toDisplayRows', () => {
  it('sorts failures first, then never-run, then running, then healthy', () => {
    const rows = toDisplayRows(payload)
    expect(rows.map((row) => `${row.provider}:${row.product}:${row.state}`)).toEqual([
      'google:mail:partial',
      'microsoft:mail:partial',
      'imap:mail:never_run',
      'microsoft:calendar:running',
      'google:calendar:success',
    ])
  })

  it('renders the Microsoft mail run as a count, never as a percentage', () => {
    const rows = toDisplayRows(payload)
    const microsoftMail = rows.find((row) => row.key === 'acc-ms:mail')

    expect(microsoftMail?.progress.mode).toBe('count')
    expect(microsoftMail?.progress.percent).toBeNull()
    expect(microsoftMail?.progress.label).toBe('1 processed')
  })

  it('keeps the percentage for the Google run that has a real total', () => {
    const rows = toDisplayRows(payload)
    const googleMail = rows.find((row) => row.key === 'acc-google:mail')

    expect(googleMail?.progress.mode).toBe('percent')
    expect(googleMail?.progress.label).toBe('64 of 67 processed')
  })

  it('carries the run error message onto the row', () => {
    const rows = toDisplayRows(payload)
    expect(rows[0].errorMessage).toBe('could not determine data type of parameter $1')
    expect(rows[0].needsAttention).toBe(true)
  })

  it('prefers the account email as the display name and falls back to the label', () => {
    const rows = toDisplayRows(payload)
    expect(rows.find((row) => row.provider === 'google')?.accountName).toBe('erika.muster@example.invalid')
    expect(rows.find((row) => row.provider === 'imap')?.accountName).toBe('Legacy')
  })

  it('returns nothing for an empty or missing payload', () => {
    expect(toDisplayRows(null)).toEqual([])
    expect(toDisplayRows(undefined)).toEqual([])
    expect(toDisplayRows({ ...payload, accounts: [] })).toEqual([])
  })
})

describe('summarizeSyncHealth', () => {
  it('names the failure count and quotes the worst message', () => {
    const summary = summarizeSyncHealth(toDisplayRows(payload))

    expect(summary.tone).toBe('warning')
    expect(summary.attentionCount).toBe(2)
    expect(summary.headline).toBe(
      '2 of 5 syncs need attention — could not determine data type of parameter $1'
    )
  })

  it('escalates to critical when any run errored outright', () => {
    const rows = toDisplayRows({
      ...payload,
      accounts: [
        {
          ...payload.accounts[0],
          products: [
            product({
              state: 'error',
              error: {
                message: 'No IMAP secret found',
                code: null,
                samples: [],
                stopped_by_operator: false,
              },
            }),
          ],
        },
      ],
    })

    const summary = summarizeSyncHealth(rows)
    expect(summary.tone).toBe('critical')
    expect(summary.headline).toContain('No IMAP secret found')
  })

  it('reports running syncs when nothing needs attention', () => {
    const rows = toDisplayRows({
      ...payload,
      accounts: [
        {
          ...payload.accounts[0],
          products: [product({ state: 'running', status: null }), product({ product: 'calendar' })],
        },
      ],
    })

    const summary = summarizeSyncHealth(rows)
    expect(summary.tone).toBe('info')
    expect(summary.headline).toBe('1 sync running · 2 tracked')
  })

  it('reports an all-green fleet', () => {
    const rows = toDisplayRows({
      ...payload,
      accounts: [{ ...payload.accounts[0], products: [product()] }],
    })

    expect(summarizeSyncHealth(rows)).toMatchObject({
      tone: 'healthy',
      headline: 'All 1 tracked syncs are healthy',
    })
  })

  it('says so when there is nothing to report at all', () => {
    expect(summarizeSyncHealth([])).toMatchObject({
      tone: 'neutral',
      headline: 'No sync runs recorded',
      hasData: false,
    })
  })
})
