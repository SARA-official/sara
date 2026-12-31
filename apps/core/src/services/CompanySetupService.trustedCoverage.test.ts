import { describe, expect, it } from 'vitest'
import { CompanySetupService, type CompanySetupTrustedPageReceipt } from './CompanySetupService'

type SourceProgress = {
  trusted_observation_count: number
  processed: number
  total: number | null
  cursor: string | null
  complete: boolean
  terminal: boolean
  coverage_quality: 'complete' | 'partial' | 'unknown'
  reason_codes: string[]
  observed_source_refs: Array<{ id: string | null; url: string | null }>
  contact_index?: number
  contacts?: Array<{
    contact_id: string
    processed: number
    total: number | null
    cursor: string | null
    complete: boolean
    terminal: boolean
    coverage_quality: 'complete' | 'partial' | 'unknown'
    reason_codes: string[]
  }>
}

type TrustedCoverageInternals = {
  advanceTrustedProgress(
    current: SourceProgress,
    receipt: CompanySetupTrustedPageReceipt
  ): SourceProgress
  validateTrustedReceipt(receipt: CompanySetupTrustedPageReceipt): void
  authorizeFindingSource(
    tenantId: string,
    companyId: string,
    creatorUserId: string,
    source: { kind: 'web'; url: string },
    lookbackStart: string | null,
    observedSourceRefs?: ReadonlyArray<{ id: string | null; url: string | null }>,
    canonicalWebReadInThisOperation?: boolean
  ): Promise<unknown>
  allSourcesTerminal(
    progress: Record<'web' | 'email' | 'asset' | 'note', SourceProgress>,
    selectedSources: ReadonlyArray<'web' | 'email' | 'asset' | 'note'>
  ): boolean
  assertFinalSubmissionReady(
    content: { source_progress: Record<'web' | 'email' | 'asset' | 'note', SourceProgress> },
    selectedSources: ReadonlyArray<'web' | 'email' | 'asset' | 'note'>
  ): void
  freezeObservationSources(
    progress: Record<'web' | 'email' | 'asset' | 'note', SourceProgress>,
    selectedSources: ReadonlyArray<'web' | 'email' | 'asset' | 'note'>
  ): Record<'web' | 'email' | 'asset' | 'note', SourceProgress>
  effectiveTerminalState(
    run: { task_status: string; agent_session_status?: string | null },
    content: { state: 'queued' | 'running' | 'completed' | 'failed'; failure_reason: string | null }
  ): { state: 'queued' | 'running' | 'completed' | 'failed'; failureReason: string | null }
}

const internals = CompanySetupService.prototype as unknown as TrustedCoverageInternals
const emptySource = (): SourceProgress => ({
  trusted_observation_count: 0,
  processed: 0,
  total: null,
  cursor: null,
  complete: false,
  terminal: false,
  coverage_quality: 'unknown',
  reason_codes: ['not_started'],
  observed_source_refs: [],
})

describe('CompanySetupService trusted source coverage', () => {
  it('keeps web search and page reads append-only until the explicit final submission', () => {
    const first = internals.advanceTrustedProgress(emptySource(), {
      source: 'web',
      input_cursor: null,
      page_item_count: 0,
      known_total: 10,
      next_cursor: null,
      has_more: false,
      coverage_quality: 'complete',
      reason_codes: [],
      observed_source_refs: [],
    })
    expect(first).toMatchObject({
      trusted_observation_count: 1,
      processed: 0,
      total: null,
      cursor: null,
      complete: false,
      terminal: false,
      coverage_quality: 'partial',
      reason_codes: ['non_exhaustive_search'],
    })

    const oldPrematureTerminal = { ...first, terminal: true }
    const second = internals.advanceTrustedProgress(oldPrematureTerminal, {
      source: 'web',
      input_cursor: null,
      page_item_count: 1,
      known_total: 1,
      next_cursor: null,
      has_more: false,
      coverage_quality: 'complete',
      reason_codes: [],
      observed_source_refs: [{ url: 'https://example.test/page-a' }],
    })
    const third = internals.advanceTrustedProgress(second, {
      source: 'web',
      input_cursor: null,
      page_item_count: 1,
      known_total: 2,
      next_cursor: null,
      has_more: false,
      coverage_quality: 'complete',
      reason_codes: [],
      observed_source_refs: [
        { url: 'https://example.test/page-a' },
        { url: 'https://example.test/page-b' },
      ],
    })
    expect(third).toMatchObject({
      trusted_observation_count: 3,
      processed: 2,
      total: null,
      cursor: null,
      complete: false,
      terminal: false,
      coverage_quality: 'partial',
      reason_codes: ['non_exhaustive_search'],
      observed_source_refs: [
        { id: null, url: 'https://example.test/page-a' },
        { id: null, url: 'https://example.test/page-b' },
      ],
    })

    const progress = {
      web: third,
      email: emptySource(),
      asset: emptySource(),
      note: emptySource(),
    }
    expect(() =>
      internals.assertFinalSubmissionReady(
        {
          source_progress: {
            ...progress,
            web: emptySource(),
          },
        },
        ['web']
      )
    ).toThrowError(expect.objectContaining({ code: 'COMPANY_SETUP_SOURCE_OBSERVATION_REQUIRED' }))
    expect(() =>
      internals.assertFinalSubmissionReady({ source_progress: progress }, ['web'])
    ).not.toThrow()
    expect(internals.freezeObservationSources(progress, ['web']).web).toMatchObject({
      terminal: true,
      complete: false,
      coverage_quality: 'partial',
      reason_codes: ['non_exhaustive_search'],
    })
  })

  it('keeps a terminal partial source incomplete', () => {
    expect(
      internals.advanceTrustedProgress(emptySource(), {
        source: 'note',
        input_cursor: null,
        page_item_count: 4,
        known_total: null,
        next_cursor: null,
        has_more: false,
        coverage_quality: 'partial',
        reason_codes: ['preview_truncated'],
      })
    ).toMatchObject({
      processed: 4,
      total: null,
      complete: false,
      terminal: false,
      coverage_quality: 'partial',
      reason_codes: ['preview_truncated'],
    })
  })

  it('retains earlier omissions without treating observation exhaustion as terminal', () => {
    const degraded = internals.advanceTrustedProgress(emptySource(), {
      source: 'asset',
      input_cursor: null,
      page_item_count: 1,
      known_total: 3,
      next_cursor: 'asset-page-2',
      has_more: true,
      coverage_quality: 'partial',
      reason_codes: ['metadata_unavailable'],
    })

    expect(
      internals.advanceTrustedProgress(degraded, {
        source: 'asset',
        input_cursor: 'asset-page-2',
        page_item_count: 2,
        known_total: 3,
        next_cursor: null,
        has_more: false,
        coverage_quality: 'complete',
        reason_codes: [],
      })
    ).toMatchObject({
      processed: 3,
      total: null,
      complete: false,
      terminal: false,
      coverage_quality: 'partial',
      reason_codes: ['metadata_unavailable'],
    })

    expect(
      internals.advanceTrustedProgress(emptySource(), {
        source: 'note',
        input_cursor: null,
        page_item_count: 2,
        known_total: 3,
        next_cursor: null,
        has_more: false,
        coverage_quality: 'complete',
        reason_codes: [],
      })
    ).toMatchObject({ processed: 2, total: null, complete: false, terminal: false })
  })

  it('does not complete company email coverage when only one contact finishes', () => {
    const current: SourceProgress = {
      ...emptySource(),
      contact_index: 0,
      contacts: [
        { ...emptySource(), contact_id: 'contact-a' },
        { ...emptySource(), contact_id: 'contact-b' },
      ],
    }
    const afterFirstContact = internals.advanceTrustedProgress(current, {
      source: 'email',
      email_contact_id: 'contact-a',
      input_cursor: null,
      page_item_count: 2,
      known_total: 2,
      next_cursor: null,
      has_more: false,
      coverage_quality: 'complete',
      reason_codes: [],
    })
    expect(afterFirstContact).toMatchObject({
      processed: 2,
      total: null,
      contact_index: 1,
      complete: false,
      coverage_quality: 'unknown',
    })

    expect(
      internals.advanceTrustedProgress(afterFirstContact, {
        source: 'email',
        email_contact_id: 'contact-b',
        input_cursor: null,
        page_item_count: 1,
        known_total: 1,
        next_cursor: null,
        has_more: false,
        coverage_quality: 'complete',
        reason_codes: [],
      })
    ).toMatchObject({
      processed: 3,
      total: 3,
      contact_index: 2,
      complete: true,
      terminal: true,
      coverage_quality: 'complete',
    })
  })

  it('advances past a partial email contact without claiming company completeness', () => {
    const current: SourceProgress = {
      ...emptySource(),
      contact_index: 0,
      contacts: [
        { ...emptySource(), contact_id: 'contact-a' },
        { ...emptySource(), contact_id: 'contact-b' },
      ],
    }
    const next = internals.advanceTrustedProgress(current, {
      source: 'email',
      email_contact_id: 'contact-a',
      input_cursor: null,
      page_item_count: 1,
      known_total: null,
      next_cursor: null,
      has_more: false,
      coverage_quality: 'unknown',
      reason_codes: ['mailbox_partial'],
    })
    expect(next).toMatchObject({
      contact_index: 1,
      complete: false,
      terminal: false,
      coverage_quality: 'unknown',
      reason_codes: expect.arrayContaining(['mailbox_partial']),
    })
  })

  it('retains degraded coverage across email pages and rejects a terminal contact total mismatch', () => {
    const current: SourceProgress = {
      ...emptySource(),
      contact_index: 0,
      contacts: [{ ...emptySource(), contact_id: 'contact-a' }],
    }
    const degraded = internals.advanceTrustedProgress(current, {
      source: 'email',
      email_contact_id: 'contact-a',
      input_cursor: null,
      page_item_count: 1,
      known_total: 2,
      next_cursor: 'mail-page-2',
      has_more: true,
      coverage_quality: 'unknown',
      reason_codes: ['mailbox_scope_partial'],
    })
    expect(
      internals.advanceTrustedProgress(degraded, {
        source: 'email',
        email_contact_id: 'contact-a',
        input_cursor: 'mail-page-2',
        page_item_count: 1,
        known_total: 2,
        next_cursor: null,
        has_more: false,
        coverage_quality: 'complete',
        reason_codes: [],
      })
    ).toMatchObject({
      processed: 2,
      total: 2,
      complete: false,
      terminal: true,
      coverage_quality: 'unknown',
      reason_codes: ['mailbox_scope_partial'],
    })

    expect(() =>
      internals.advanceTrustedProgress(current, {
        source: 'email',
        email_contact_id: 'contact-a',
        input_cursor: null,
        page_item_count: 1,
        known_total: 2,
        next_cursor: null,
        has_more: false,
        coverage_quality: 'complete',
        reason_codes: [],
      })
    ).toThrowError(expect.objectContaining({ code: 'VALIDATION_ERROR' }))
  })

  it('rejects a continuation flag without a canonical next cursor', () => {
    expect(() =>
      internals.validateTrustedReceipt({
        source: 'asset',
        input_cursor: null,
        page_item_count: 0,
        known_total: null,
        next_cursor: null,
        has_more: true,
        coverage_quality: 'unknown',
        reason_codes: ['adapter_unavailable'],
      })
    ).toThrowError(expect.objectContaining({ code: 'VALIDATION_ERROR' }))
  })

  it('finishes after all selected readers terminate, while preserving incomplete coverage', () => {
    const terminalComplete = {
      ...emptySource(),
      complete: true,
      terminal: true,
      coverage_quality: 'complete' as const,
      reason_codes: [],
    }
    const terminalPartial = {
      ...emptySource(),
      terminal: true,
      coverage_quality: 'partial' as const,
      reason_codes: ['mailbox_partial'],
    }
    expect(
      internals.allSourcesTerminal(
        {
          web: terminalComplete,
          email: terminalPartial,
          asset: terminalComplete,
          note: terminalComplete,
        },
        ['web', 'email', 'asset', 'note']
      )
    ).toBe(true)
    expect(terminalPartial.complete).toBe(false)
    expect(
      internals.allSourcesTerminal(
        {
          web: terminalComplete,
          email: emptySource(),
          asset: emptySource(),
          note: emptySource(),
        },
        ['web']
      )
    ).toBe(true)
  })

  it('projects canonical task or agent failure over an apparently completed result', () => {
    expect(
      internals.effectiveTerminalState(
        { task_status: 'done', agent_session_status: 'failed' },
        { state: 'completed', failure_reason: null }
      )
    ).toEqual({ state: 'failed', failureReason: 'Company Setup failed.' })
    expect(
      internals.effectiveTerminalState(
        { task_status: 'cancelled', agent_session_status: 'completed' },
        { state: 'completed', failure_reason: null }
      )
    ).toEqual({ state: 'failed', failureReason: 'Company Setup was cancelled.' })
    expect(
      internals.effectiveTerminalState(
        { task_status: 'done', agent_session_status: 'completed' },
        { state: 'running', failure_reason: null }
      )
    ).toEqual({
      state: 'failed',
      failureReason: 'Company Setup ended without a final submission.',
    })
  })

  it('rejects model web URLs that were not returned by the trusted reader', async () => {
    await expect(
      internals.authorizeFindingSource(
        'tenant-1',
        'company-1',
        'user-1',
        { kind: 'web', url: 'https://unobserved.example.test/fact' },
        null,
        [{ id: null, url: 'https://observed.example.test/fact' }]
      )
    ).rejects.toMatchObject({ code: 'COMPANY_SETUP_SOURCE_UNAVAILABLE', statusCode: 409 })

    await expect(
      internals.authorizeFindingSource(
        'tenant-1',
        'company-1',
        'user-1',
        { kind: 'web', url: 'https://observed.example.test/fact' },
        null,
        [{ id: null, url: 'https://observed.example.test/fact' }]
      )
    ).resolves.toMatchObject({ kind: 'web', url: 'https://observed.example.test/fact' })
  })
})
