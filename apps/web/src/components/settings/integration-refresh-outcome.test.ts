import { describe, expect, it } from 'vitest'

import { summariseIntegrationRefresh } from './integration-refresh-outcome'

/**
 * The defect was silence — including the silence of a non-ok response that left
 * stale values on screen looking fresh.
 */
describe('summariseIntegrationRefresh', () => {
  it('confirms a refresh that worked, so a working button is distinguishable from a broken one', () => {
    const outcome = summariseIntegrationRefresh([
      { label: 'Accounts', ok: true },
      { label: 'Telegram', ok: true },
    ])
    expect(outcome.status).toBe('ok')
    expect(outcome.message).toBe('Integrations refreshed.')
  })

  it('reports a total failure and warns that what is on screen is stale', () => {
    const outcome = summariseIntegrationRefresh([{ label: 'Accounts', ok: false }])
    expect(outcome.status).toBe('error')
    // The stale-data warning is the load-bearing half: without it the old numbers read as fresh.
    expect(outcome.message).toContain('out of date')
  })

  it('keeps a partial refresh distinct from success', () => {
    // "Your accounts refreshed but the workspace OAuth config did not" is neither 'ok' nor
    // 'error'. Reporting it as ok would put a fresh-looking screen in front of stale data.
    const outcome = summariseIntegrationRefresh([
      { label: 'Accounts', ok: true },
      { label: 'Google OAuth config', ok: false },
    ])
    expect(outcome.status).toBe('partial')
    expect(outcome.message).toContain('Google OAuth config')
    expect(outcome.message).toContain('out of date')
  })

  it('ignores sources this view never asked for', () => {
    // The component requests different endpoints in account mode and workspace mode; an
    // unrequested source must not count as a failure.
    const outcome = summariseIntegrationRefresh([
      { label: 'Accounts', ok: true },
      { label: 'Telegram', ok: null },
    ])
    expect(outcome.status).toBe('ok')
  })

  it('surfaces a thrown error message rather than only logging it', () => {
    const outcome = summariseIntegrationRefresh(
      [{ label: 'Accounts', ok: null }],
      new Error('Failed to fetch')
    )
    expect(outcome.status).toBe('error')
    expect(outcome.message).toContain('Failed to fetch')
    expect(outcome.message).toContain('out of date')
  })

  it('says so plainly when a view had nothing to refresh', () => {
    const outcome = summariseIntegrationRefresh([{ label: 'Accounts', ok: null }])
    expect(outcome.status).toBe('ok')
    expect(outcome.message).toBe('Nothing to refresh.')
  })

  it('accepts localized summaries without dropping failed source names or full error details', () => {
    const outcome = summariseIntegrationRefresh(
      [
        { label: 'Google OAuth', ok: false },
        { label: 'Microsoft OAuth', ok: false },
      ],
      new Error('tenant policy denied with status 403'),
      {
        failed: (detail, sources) =>
          `Refresh failed: ${detail}; sources: ${sources.join(', ')}. Values may be out of date.`,
        none: () => 'Nothing to refresh.',
        refreshed: () => 'Refresh complete.',
        allFailed: (sources) => `Refresh failed for ${sources.join(', ')}.`,
        partial: (sources) => `Partial refresh; failed: ${sources.join(', ')}.`,
      }
    )
    expect(outcome.status).toBe('error')
    expect(outcome.message).toContain('tenant policy denied with status 403')
    expect(outcome.message).toContain('Google OAuth, Microsoft OAuth')
    expect(outcome.message).toContain('out of date')
  })
})
