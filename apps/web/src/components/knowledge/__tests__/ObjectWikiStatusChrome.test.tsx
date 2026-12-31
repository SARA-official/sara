import { render as testingLibraryRender, screen } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import type { ReactElement } from 'react'
import { describe, expect, it } from 'vitest'

import deKnowledge from '../../../../messages/de/knowledge.json'
import enKnowledge from '../../../../messages/en/knowledge.json'
import {
  WIKI_OMISSION_REASONS,
  type ObjectWikiGenerationState,
  type ObjectWikiPage,
} from '@sara/contracts'
import { ObjectWikiStatusChrome } from '../ObjectWikiStatusChrome'

type Locale = 'en' | 'de'

/** The chrome translates from the `knowledge` namespace; wrap it like the other wiki tests. */
function render(ui: ReactElement, locale: Locale = 'en') {
  return testingLibraryRender(
    <NextIntlClientProvider
      locale={locale}
      messages={{ knowledge: locale === 'de' ? deKnowledge : enKnowledge }}
    >
      {ui}
    </NextIntlClientProvider>
  )
}

function minutesAgo(minutes: number): string {
  return new Date(Date.now() - minutes * 60 * 1000).toISOString()
}

function generation(
  overrides: Partial<ObjectWikiGenerationState> = {},
  regeneration: Partial<ObjectWikiGenerationState['regeneration']> = {}
): ObjectWikiGenerationState {
  return {
    state: 'current',
    in_progress: false,
    reason: null,
    generated_at: minutesAgo(30),
    fingerprint: null,
    prompt_version: 'object-wiki.v1',
    renderer_version: '1.0.0',
    model: { provider: 'deepseek', name: 'deepseek-v4-flash' },
    llm_items_accepted: 3,
    llm_items_dropped: {},
    deterministic_items: 1,
    ...overrides,
    regeneration: {
      status: 'none',
      units_newer_than_page: null,
      queued_at: null,
      started_at: null,
      last_error_at: null,
      last_error_reason: null,
      ...regeneration,
    },
  }
}

describe('ObjectWikiStatusChrome', () => {
  it('badges a running background rewrite and says when it started', () => {
    render(
      <ObjectWikiStatusChrome
        state="regenerating"
        generation={generation(
          { state: 'regenerating', in_progress: true },
          { status: 'running', queued_at: minutesAgo(9), started_at: minutesAgo(4) }
        )}
      />
    )

    const status = screen.getByTestId('object-wiki-status')
    expect(status).toHaveAttribute('data-state', 'regenerating')
    expect(screen.getByText('Rewriting')).toBeInTheDocument()
    expect(status).toHaveTextContent('Being rewritten in the background.')
    expect(status).toHaveTextContent(/The rewrite started .*ago\./)
  })

  it('says a queued rewrite is queued, and drops the time when there is none', () => {
    const { rerender } = render(
      <ObjectWikiStatusChrome
        state="regenerating"
        generation={generation(
          { state: 'regenerating', in_progress: true },
          { status: 'queued', queued_at: minutesAgo(2) }
        )}
      />
    )
    expect(screen.getByTestId('object-wiki-status')).toHaveTextContent(/Queued .*ago\./)

    rerender(
      <NextIntlClientProvider locale="en" messages={{ knowledge: enKnowledge }}>
        <ObjectWikiStatusChrome
          state="regenerating"
          generation={generation(
            { state: 'regenerating', in_progress: true },
            { status: 'queued', queued_at: null }
          )}
        />
      </NextIntlClientProvider>
    )
    expect(screen.getByTestId('object-wiki-status')).toHaveTextContent(
      'A rewrite is queued in the background. No queue time recorded.'
    )
  })

  it('names a failed rewrite with its reason instead of a silent stale page', () => {
    render(
      <ObjectWikiStatusChrome
        state="stale"
        generation={generation(
          { state: 'stale' },
          {
            status: 'failed',
            units_newer_than_page: 2,
            last_error_at: minutesAgo(5),
            last_error_reason: 'WIKI_GENERATION_TIMEOUT',
          }
        )}
      />
    )

    const status = screen.getByTestId('object-wiki-status')
    expect(screen.getByText('Behind')).toBeInTheDocument()
    expect(status).toHaveTextContent('The last rewrite failed: WIKI_GENERATION_TIMEOUT')
  })

  it('no longer promises that a read rewrites a stale page', () => {
    render(<ObjectWikiStatusChrome state="stale" generation={generation({ state: 'stale' })} />)

    const status = screen.getByTestId('object-wiki-status')
    expect(status).toHaveTextContent('Behind the units it cites. No rewrite is running right now.')
    expect(status).not.toHaveTextContent(/next read/)
  })

  it('discloses how many recorded units changed since the page was written', () => {
    const { rerender } = render(
      <ObjectWikiStatusChrome
        state="regenerating"
        generation={generation(
          { state: 'regenerating', in_progress: true, generated_at: minutesAgo(90) },
          { status: 'running', started_at: minutesAgo(1), units_newer_than_page: 4 }
        )}
      />
    )

    const behind = screen.getByTestId('object-wiki-units-behind')
    expect(behind).toHaveTextContent(/4 recorded units changed since this page was written .*ago\./)

    rerender(
      <NextIntlClientProvider locale="en" messages={{ knowledge: enKnowledge }}>
        <ObjectWikiStatusChrome
          state="stale"
          generation={generation({ state: 'stale' }, { units_newer_than_page: 0 })}
        />
      </NextIntlClientProvider>
    )
    expect(screen.queryByTestId('object-wiki-units-behind')).not.toBeInTheDocument()
  })

  it('renders a historical-unit omission as a sentence, not as its machine token', () => {
    // The renderer's omission reasons reach the page through the same loop as every other one
    //; until an internal task that loop printed the token itself.
    render(
      <ObjectWikiStatusChrome
        state="current"
        generation={generation()}
        coverage={{
          unit_count: 70,
          source_count: 12,
          contested_count: 0,
          complete: false,
          omitted: [{ reason: 'historical_unit_budget_exceeded', count: 18 }],
        }}
      />
    )

    const coverage = screen.getByTestId('object-wiki-coverage')
    expect(coverage).toHaveTextContent('18 left out: more past events than fit on this page')
    expect(coverage).not.toHaveTextContent('historical_unit_budget_exceeded')
    // Labelled, not lost: the raw code stays one attribute away for a bug report.
    expect(coverage).toHaveAttribute('data-omitted-reasons', 'historical_unit_budget_exceeded')
  })
})

/**
 * One rendered assertion per reason, in both catalogue languages.
 *
 * A test on the label helper alone would have passed the whole time this component interpolated
 * the raw token, which is exactly the failure #806 was written to stop repeating. So the assertion
 * is on the DOM: every enumerated reason produces a sentence, and the token it came from is NOT in
 * the visible text.
 */
describe('ObjectWikiStatusChrome omission reasons', () => {
  const LOCALES: readonly Locale[] = ['en', 'de']

  function coverageWith(reason: string) {
    return {
      unit_count: 70,
      source_count: 12,
      contested_count: 0,
      complete: false,
      omitted: [{ reason, count: 3 }],
    }
  }

  for (const locale of LOCALES) {
    it.each([...WIKI_OMISSION_REASONS])(`labels %s in ${locale}`, (reason) => {
      render(
        <ObjectWikiStatusChrome
          state="current"
          generation={generation()}
          coverage={coverageWith(reason)}
        />,
        locale
      )

      const coverage = screen.getByTestId('object-wiki-coverage')
      expect(coverage.textContent ?? '').not.toContain(reason)
      expect(coverage.textContent ?? '').toMatch(/3 (left out|ausgelassen):\s\S/u)
      expect(coverage).toHaveAttribute('data-omitted-reasons', reason)
    })
  }

  /**
   * The dark path. A page written by a newer build can carry a reason this one has no label for,
   * and owner rule #1 says the reason is never hidden — so the generic sentence CARRIES the token
   * rather than replacing it with "something was left out".
   */
  it.each(LOCALES)('shows an unknown reason raw inside the generic sentence in %s', (locale) => {
    render(
      <ObjectWikiStatusChrome
        state="current"
        generation={generation()}
        coverage={coverageWith('quantum_budget_exceeded')}
      />,
      locale
    )

    const coverage = screen.getByTestId('object-wiki-coverage')
    expect(coverage).toHaveTextContent('quantum_budget_exceeded')
    expect(coverage).toHaveTextContent(
      locale === 'de'
        ? 'für diesen Code gibt es noch keine Beschriftung'
        : 'no label for this code yet'
    )
  })

  /** 390px is a phone: a long label and a long raw token both have to wrap, never scroll. */
  it('wraps its coverage line rather than pushing the panel sideways', () => {
    render(
      <ObjectWikiStatusChrome
        state="current"
        generation={generation()}
        coverage={coverageWith('participant_thread_budget_exceeded')}
      />
    )

    const coverage = screen.getByTestId('object-wiki-coverage')
    expect(coverage.className).toContain('break-words')
    expect(coverage.className).toContain('min-w-0')
  })
})

/**
 * The disclosure of a virtual source (AU6.initiative-wiki): an initiative page is computed from
 * the canonical record, and the page says so. Asserted on the DOM, in both languages, because a
 * disclosure field the renderer never shows is the same defect as no disclosure (ledger issue
 * 0877, and again in 0870/0853/0872: careful producer, no surface).
 */
describe('ObjectWikiStatusChrome virtual sources', () => {
  const LOCALES: readonly Locale[] = ['en', 'de']

  function coverageWith(
    virtualSources: NonNullable<ObjectWikiPage['coverage']['virtual_sources']>
  ) {
    return {
      unit_count: 12,
      source_count: 3,
      contested_count: 0,
      complete: true,
      omitted: [],
      virtual_sources: virtualSources,
    }
  }

  it.each(LOCALES)('names the record, the count and the missing fields in %s', (locale) => {
    render(
      <ObjectWikiStatusChrome
        state="current"
        generation={generation()}
        coverage={coverageWith([
          {
            provider_key: 'virtual_unit.initiative.v1',
            object_type: 'initiative',
            status: 'read',
            unit_count: 12,
            absent: [
              { field: 'code', reason: 'field_empty' },
              { field: 'budget_planned', reason: 'field_empty' },
              { field: 'strategic_theme', reason: 'no_canonical_source' },
              { field: 'milestone', reason: 'no_canonical_source' },
            ],
          },
        ])}
      />,
      locale
    )

    const line = screen.getByTestId('object-wiki-virtual-source')
    expect(line).toHaveTextContent(
      locale === 'de'
        ? '12 Fakten aus dem Datensatz Initiative berechnet · dort nicht erfasst: Kürzel, Geplantes Budget · in SARA noch nirgends geführt: Strategisches Thema, Meilensteine'
        : '12 facts computed from the initiative record · not recorded on it: code, planned budget · not kept anywhere in SARA yet: strategic theme, milestones'
    )
    // The provider key and the raw field tokens never reach the prose; they stay on the element.
    expect(line.textContent ?? '').not.toContain('virtual_unit')
    expect(line.textContent ?? '').not.toContain('budget_planned')
    expect(line).toHaveAttribute('data-provider-key', 'virtual_unit.initiative.v1')
    expect(line).toHaveAttribute('data-status', 'read')
    expect(line).toHaveAttribute(
      'data-absent',
      'code:field_empty budget_planned:field_empty strategic_theme:no_canonical_source milestone:no_canonical_source'
    )
    expect(line.className).toContain('break-words')
  })

  it.each(LOCALES)('says a failed provider read failed, with its reason, in %s', (locale) => {
    render(
      <ObjectWikiStatusChrome
        state="current"
        generation={generation()}
        coverage={{
          ...coverageWith([
            {
              provider_key: 'virtual_unit.initiative.v1',
              object_type: 'initiative',
              status: 'unavailable',
              unit_count: 0,
              absent: [],
              reason: 'PROVIDER_READ_FAILED',
            },
          ]),
          complete: false,
          omitted: [{ reason: 'virtual_units_unavailable', count: 1 }],
        }}
      />,
      locale
    )

    const line = screen.getByTestId('object-wiki-virtual-source')
    expect(line).toHaveTextContent(
      locale === 'de'
        ? 'Der Datensatz Initiative war nicht lesbar (das Lesen ist fehlgeschlagen)'
        : 'The initiative record could not be read (the read failed)'
    )
    expect(line).toHaveAttribute('data-reason', 'PROVIDER_READ_FAILED')
    // And the omission it is counted under is a sentence too, on the coverage line.
    const coverage = screen.getByTestId('object-wiki-coverage')
    expect(coverage.textContent ?? '').not.toContain('virtual_units_unavailable')
    expect(coverage).toHaveTextContent(locale === 'de' ? '1 ausgelassen:' : '1 left out:')
  })

  it('renders no disclosure line for a page without virtual sources (a contact page)', () => {
    render(
      <ObjectWikiStatusChrome
        state="current"
        generation={generation()}
        coverage={{
          unit_count: 5,
          source_count: 2,
          contested_count: 0,
          complete: true,
          omitted: [],
        }}
      />
    )
    expect(screen.queryByTestId('object-wiki-virtual-source')).toBeNull()
  })

  it('carries an unknown absence reason raw rather than dropping the fields', () => {
    render(
      <ObjectWikiStatusChrome
        state="current"
        generation={generation()}
        coverage={coverageWith([
          {
            provider_key: 'virtual_unit.initiative.v1',
            object_type: 'initiative',
            status: 'read',
            unit_count: 2,
            absent: [{ field: 'code', reason: 'quantum_missing' as 'field_empty' }],
          },
        ])}
      />
    )
    const line = screen.getByTestId('object-wiki-virtual-source')
    expect(line).toHaveTextContent('no label for this code yet (quantum_missing: code)')
  })
})

/**
 * The census, on the surface.
 *
 * The producer computes "considered / covered / omitted" and the chrome is where a reader meets
 * it. Without this block the field would exist and nobody would ever see it — the exact shape of
 * the defect it fixes, one layer up: the page knew it had read 1 of 194 conversations and said
 * "complete".
 */
describe('ObjectWikiStatusChrome participation census', () => {
  const LOCALES: readonly Locale[] = ['en', 'de']

  function coverageWith(
    participation: ObjectWikiPage['coverage']['participation'],
    overrides: Partial<ObjectWikiPage['coverage']> = {}
  ): ObjectWikiPage['coverage'] {
    return {
      unit_count: 7,
      source_count: 1,
      contested_count: 0,
      omitted: [],
      complete: true,
      participation,
      ...overrides,
    }
  }

  it.each(LOCALES)(
    'says how much of the correspondence the page is built from, in %s',
    (locale) => {
      render(
        <ObjectWikiStatusChrome
          state="current"
          generation={generation()}
          coverage={coverageWith(
            { considered: 194, covered: 1, omitted: 193 },
            {
              complete: false,
              omitted: [{ reason: 'participant_thread_without_units', count: 193 }],
            }
          )}
        />,
        locale
      )

      const census = screen.getByTestId('object-wiki-participation')
      expect(census).toHaveTextContent(
        locale === 'de'
          ? 'Diese Seite basiert auf 1 von 194 Unterhaltungen mit diesem Kontakt; die übrigen 193 sind nicht enthalten.'
          : 'This page is built from 1 of 194 conversations with this contact; the other 193 are not in it.'
      )
      expect(census).toHaveAttribute('data-considered', '194')
      expect(census).toHaveAttribute('data-covered', '1')
      expect(census).toHaveAttribute('data-omitted', '193')
      // And the ratio rides in the counter line, next to the unit count it is the denominator for.
      expect(screen.getByTestId('object-wiki-coverage')).toHaveTextContent(
        locale === 'de' ? '1 von 194 Konversationen gelesen' : '1 of 194 conversations read'
      )
    }
  )

  it('says nothing about incompleteness when every conversation was covered', () => {
    render(
      <ObjectWikiStatusChrome
        state="current"
        generation={generation()}
        coverage={coverageWith({ considered: 12, covered: 12, omitted: 0 })}
      />
    )

    expect(screen.queryByTestId('object-wiki-participation')).toBeNull()
    // The ratio itself still shows: "12 of 12" is the reassuring half of the same sentence.
    expect(screen.getByTestId('object-wiki-coverage')).toHaveTextContent(
      '12 of 12 conversations read'
    )
  })

  it('claims no ratio for a page whose subject has no conversations to count', () => {
    const { unmount } = render(
      <ObjectWikiStatusChrome
        state="current"
        generation={generation()}
        coverage={coverageWith(null)}
      />
    )

    expect(screen.queryByTestId('object-wiki-participation')).toBeNull()
    expect(screen.getByTestId('object-wiki-coverage').textContent ?? '').not.toContain(
      'conversations read'
    )

    // The absence has to be a DECISION, not the component's ignorance. Asserted in the same test
    // because an absence assertion alone passes against any build that renders no census at all —
    // including the one this fix replaces, which is exactly the failure mode being removed.
    unmount()
    render(
      <ObjectWikiStatusChrome
        state="current"
        generation={generation()}
        coverage={coverageWith({ considered: 4, covered: 4, omitted: 0 })}
      />
    )
    expect(screen.getByTestId('object-wiki-coverage')).toHaveTextContent(
      '4 of 4 conversations read'
    )
  })
})

/**
 * The `deterministic` sentence used to assert completeness unconditionally:
 * en "The page is complete, it is just not summarised.", de "Die Seite ist vollständig, …".
 * That claim was hardcoded in the catalogue, never derived from `coverage.complete`, and it sat as
 * a sibling of the `!complete` line — so a deterministic page WITH omissions printed
 * "The page is complete." and "Not every unit reached this page." one under the other. The string
 * dates from when `deterministic` meant "complete but unsummarised"; since an internal task it
 * also covers a page that was never written and one whose rewrite failed.
 */
describe('ObjectWikiStatusChrome deterministic completeness claim', () => {
  const LOCALES: readonly Locale[] = ['en', 'de']

  it.each(LOCALES)('never claims a deterministic page is complete, in %s', (locale) => {
    render(
      <ObjectWikiStatusChrome
        state="deterministic"
        generation={generation({ state: 'deterministic' })}
        coverage={{
          unit_count: 7,
          source_count: 2,
          contested_count: 0,
          complete: false,
          omitted: [{ reason: 'unit_budget_exceeded', count: 5 }],
        }}
      />,
      locale
    )

    const status = screen.getByTestId('object-wiki-status')
    expect(status.textContent ?? '').not.toContain(
      locale === 'de' ? 'Die Seite ist vollständig' : 'The page is complete'
    )
    // The two sentences that ARE true both survive: the state, and the incompleteness verdict.
    expect(status).toHaveTextContent(
      locale === 'de' ? 'Die Seite ist nicht zusammengefasst.' : 'The page is not summarised.'
    )
    expect(status).toHaveTextContent(
      locale === 'de'
        ? 'Nicht jede Einheit hat es auf diese Seite geschafft.'
        : 'Not every unit reached this page.'
    )
  })
})

/**
 * The page's age, in every state.
 *
 * `generated_at` reached the reader in exactly two places: the `current` sentence, and the
 * units-behind line gated on a positive counter. A `stale` page with no counter, and every
 * `deterministic`, `disabled` or `unavailable` page, told the reader it was behind its units with
 * no indication of by how long — and nothing sweeps for stale pages, so a page can be arbitrarily
 * old until somebody opens it. This asserts the line on the DOM in each state, because a field that
 * is on the wire and never rendered is the same defect as no field at all.
 */
describe('ObjectWikiStatusChrome page age', () => {
  const STATES = [
    'current',
    'stale',
    'regenerating',
    'deterministic',
    'disabled',
    'unavailable',
  ] as const

  it.each(STATES)('says when the page was written in state %s', (state) => {
    render(
      <ObjectWikiStatusChrome
        state={state}
        generation={generation({ state, generated_at: '2026-07-04T09:15:00.000Z' })}
      />
    )

    const line = screen.getByTestId('object-wiki-generated-at')
    expect(line).toHaveAttribute('data-generated-at', '2026-07-04T09:15:00.000Z')
    expect(line).toHaveTextContent('This page was written')
    expect(line.textContent ?? '').toContain('2026')
  })

  it.each(STATES)('says the write time is unrecorded rather than nothing, in state %s', (state) => {
    render(
      <ObjectWikiStatusChrome
        state={state}
        generation={generation({ state, generated_at: null })}
      />
    )

    expect(screen.getByTestId('object-wiki-generated-at')).toHaveTextContent(
      'When this page was written is not recorded.'
    )
  })

  it('says it in German too', () => {
    render(
      <ObjectWikiStatusChrome
        state="stale"
        generation={generation({ state: 'stale', generated_at: '2026-07-04T09:15:00.000Z' })}
      />,
      'de'
    )
    expect(screen.getByTestId('object-wiki-generated-at')).toHaveTextContent(
      /Diese Seite wurde am .*2026.* geschrieben\./u
    )
  })

  /** There is no page yet while it loads, so there is no age to state. */
  it('claims no age while the page is still being read', () => {
    render(<ObjectWikiStatusChrome state="loading" />)
    expect(screen.queryByTestId('object-wiki-generated-at')).toBeNull()
  })
})

/**
 * `units_newer_than_page: null` means nothing is stored — a different answer from "behind by 0",
 * as the comment beside the coercion already said while the code did the opposite. Both poles are
 * asserted in the same block: null produces a sentence, a recorded 0 produces silence. An
 * assertion on the null case alone would also have passed against the build that coerced it away.
 */
describe('ObjectWikiStatusChrome unrecorded units-behind counter', () => {
  it('gives an unrecorded counter its own sentence', () => {
    render(
      <ObjectWikiStatusChrome
        state="stale"
        generation={generation({ state: 'stale' }, { units_newer_than_page: null })}
      />
    )

    expect(screen.getByTestId('object-wiki-units-behind-unknown')).toHaveTextContent(
      'How far behind its units this page is was not recorded.'
    )
    expect(screen.queryByTestId('object-wiki-units-behind')).toBeNull()
  })

  it('stays silent when the counter is a recorded zero', () => {
    render(
      <ObjectWikiStatusChrome
        state="stale"
        generation={generation({ state: 'stale' }, { units_newer_than_page: 0 })}
      />
    )

    expect(screen.queryByTestId('object-wiki-units-behind-unknown')).toBeNull()
    expect(screen.queryByTestId('object-wiki-units-behind')).toBeNull()
  })

  it('stays silent on a current page, whose badge already answers it', () => {
    render(
      <ObjectWikiStatusChrome
        state="current"
        generation={generation({ state: 'current' }, { units_newer_than_page: null })}
      />
    )
    expect(screen.queryByTestId('object-wiki-units-behind-unknown')).toBeNull()
  })

  it('says it in German too', () => {
    render(
      <ObjectWikiStatusChrome
        state="deterministic"
        generation={generation({ state: 'deterministic' }, { units_newer_than_page: null })}
      />,
      'de'
    )
    expect(screen.getByTestId('object-wiki-units-behind-unknown')).toHaveTextContent(
      'Wie weit diese Seite hinter ihren Einheiten zurückliegt, ist nicht erfasst.'
    )
  })
})

/**
 * Which input version produced this page. `generation.fingerprint` was published by the assembler
 * and had no consumer anywhere in `apps/web/src`; `wiki.status.renderer` was a translated string in
 * both catalogues with no call site at all. Without them "written on 4 July" is unfalsifiable.
 */
describe('ObjectWikiStatusChrome input version', () => {
  const FINGERPRINT = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90'

  it('names the input fingerprint and the renderer that produced the page', () => {
    render(
      <ObjectWikiStatusChrome
        state="current"
        generation={generation({ fingerprint: FINGERPRINT, renderer_version: '6.2.0' })}
      />
    )

    expect(screen.getByTestId('object-wiki-counters')).toHaveTextContent('Renderer 6.2.0')
    const line = screen.getByTestId('object-wiki-fingerprint')
    // Shortened visibly — the ellipsis says so — and recoverable in full from the element.
    expect(line).toHaveTextContent('Input version a1b2c3d4e5f6…')
    expect(line).toHaveAttribute('data-fingerprint', FINGERPRINT)
    expect(line).toHaveAttribute('title', FINGERPRINT)
  })

  it('says an absent input version is absent rather than showing nothing', () => {
    render(
      <ObjectWikiStatusChrome state="current" generation={generation({ fingerprint: null })} />
    )

    const line = screen.getByTestId('object-wiki-fingerprint')
    expect(line).toHaveTextContent('No input version recorded')
    expect(line).toHaveAttribute('data-fingerprint', '')
  })

  it('says it in German too', () => {
    render(
      <ObjectWikiStatusChrome
        state="current"
        generation={generation({ fingerprint: FINGERPRINT, renderer_version: '6.2.0' })}
      />,
      'de'
    )
    expect(screen.getByTestId('object-wiki-counters')).toHaveTextContent('Renderer 6.2.0')
    expect(screen.getByTestId('object-wiki-fingerprint')).toHaveTextContent(
      'Eingangsversion a1b2c3d4e5f6…'
    )
  })
})

describe('generation reason disclosure', () => {
  it.each(['en', 'de'] as const)(
    'localizes known reasons and retains technical metadata in %s',
    (locale) => {
      render(
        <ObjectWikiStatusChrome
          state="deterministic"
          generation={generation({ reason: 'WORKLOAD_DISABLED' })}
        />,
        locale
      )
      const reason = screen.getByTestId('object-wiki-status-reason')
      expect(reason).toHaveTextContent(
        locale === 'en'
          ? 'assistant rendering is disabled'
          : 'Darstellung durch die Assistentin ist deaktiviert'
      )
      expect(reason).not.toHaveTextContent('WORKLOAD_DISABLED')
      expect(reason).toHaveAttribute('data-reason-code', 'WORKLOAD_DISABLED')
    }
  )

  it.each(['en', 'de'] as const)('explains unknown reasons without hiding them in %s', (locale) => {
    render(
      <ObjectWikiStatusChrome
        state="unavailable"
        generation={generation({ reason: 'FUTURE_RENDER_REASON' })}
      />,
      locale
    )
    const reason = screen.getByTestId('object-wiki-status-reason')
    expect(reason).toHaveTextContent('FUTURE_RENDER_REASON')
    expect(reason.textContent!.length).toBeGreaterThan('Reason: FUTURE_RENDER_REASON'.length)
  })
})
