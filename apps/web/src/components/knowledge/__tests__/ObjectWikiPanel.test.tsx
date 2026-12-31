import { fireEvent, render as testingLibraryRender, screen, within } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import type { ReactElement } from 'react'
import { describe, expect, it } from 'vitest'

import enKnowledge from '../../../../messages/en/knowledge.json'
import deKnowledge from '../../../../messages/de/knowledge.json'
import type { ObjectWikiPage } from '@sara/contracts'
import { ObjectWikiPanel } from '../ObjectWikiPanel'
import {
  objectWikiDisclosingPageFixture,
  objectWikiItemFixture,
  objectWikiPageFixture,
} from '../object-wiki-preview-fixture'

/** The panel translates from the `knowledge` namespace; wrap it like the other wiki tests. */
function render(ui: ReactElement, locale: 'en' | 'de' = 'en') {
  return testingLibraryRender(
    <NextIntlClientProvider
      locale={locale}
      timeZone="Europe/Vienna"
      messages={{ knowledge: locale === 'de' ? deKnowledge : enKnowledge }}
    >
      {ui}
    </NextIntlClientProvider>
  )
}

function readyPanel(page: ObjectWikiPage, locale: 'en' | 'de' = 'en') {
  return render(<ObjectWikiPanel mode="ready" page={page} onItemAction={() => undefined} />, locale)
}

describe('ObjectWikiPanel complete home baseline', () => {
  it('renders each known unit in its one home section with the complete statement', () => {
    // These IDs and expected homes mirror ObjectWikiRenderer's label-home table. IDs are not
    // exposed as user-facing labels; each unique statement below is the rendered handle for its
    // known unit in this page payload.
    const rendererHomes = [
      ['identity', 'attribute: value 1'],
      ['identity', 'biography event: value 2'],
      ['identity', 'style note: value 3'],
      ['relationships', 'relation: value 4'],
      ['decisions', 'confirmed decision: value 5'],
      ['decisions', 'confirmed decision: value 6'],
      ['commitments', 'commitment: value 7'],
      ['commitments', 'pending action: value 8'],
      ['questions', 'open question: value 9'],
      ['risks', 'risk or blocker: value 10'],
      ['current', 'requirement: value 11'],
      ['current', 'stated constraint: value 12'],
      ['current', 'correction: value 13'],
      ['current', 'role: value 14'],
      ['open_loops', 'opportunity: value 15'],
      // An unregistered label follows the existing decision fallback and remains reachable.
      ['decisions', 'future label: value 16'],
    ] as const
    const baseline = rendererHomes.map(([section, statement], index) => ({
      unitId: `10000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`,
      section,
      statement,
    }))
    const markerItem = {
      unitId: '10000000-0000-4000-8000-000000000017',
      section: 'environment',
      statement: 'Maya Chen: attribute: coordinates logistics',
    } as const
    const longStatement = `role: ${'Full authorized source detail '.repeat(20)}FULL SOURCE TAIL`
    const longItem = {
      unitId: '10000000-0000-4000-8000-000000000018',
      section: 'current',
      statement: longStatement,
    } as const
    const expectedItems = [...baseline, markerItem, longItem]
    const expectedIds = expectedItems.map((item) => item.unitId)
    const page = objectWikiPageFixture()
    page.summary = null
    page.sections = page.sections.map((section) => ({
      ...section,
      items: expectedItems
        .filter((item) => item.section === section.key)
        .map((item, index) =>
          objectWikiItemFixture({
            item_key: `wi_${item.unitId.slice(-12).padStart(24, '0')}`,
            section: section.key,
            statement: item.statement,
            unit_ids: [item.unitId],
            unit_heads: [
              {
                unit_id: item.unitId,
                head_key_hash: String(index + 1).padStart(64, 'a'),
                head_version: 1,
              },
            ],
            sources: [],
            rendering: 'deterministic',
          })
        ),
    }))
    page.coverage = {
      ...page.coverage,
      unit_count: expectedItems.length,
      source_count: 0,
      contested_count: 0,
      omitted: [],
      complete: true,
      attribution: {
        total: expectedItems.length,
        subject: expectedItems.length,
        other: 0,
        unresolved: 0,
        unattributed: 0,
      },
    }
    page.generation = {
      ...page.generation,
      state: 'deterministic',
      renderer_version: 'object-wiki-renderer.v9',
      model: null,
    }
    page.limitations = []

    readyPanel(page)

    // This set check covers home sections only: `recent_changes` and `sources` are intentional
    // views, not extra homes. The real responsive geometry at 390px is measured separately by the
    // public Owner browser check; this JSDOM test makes no viewport or pixel-layout claim.
    const homeSections = page.sections.filter(
      (section) => section.key !== 'recent_changes' && section.key !== 'sources'
    )
    const homePayloadIds = homeSections.flatMap((section) =>
      section.items.flatMap((item) => item.unit_ids)
    )
    expect(homePayloadIds).toHaveLength(expectedIds.length)
    expect(new Set(homePayloadIds)).toEqual(new Set(expectedIds))

    // The contract carries unit IDs in the page object while the user sees its statements. Check
    // the input IDs against the known baseline, then correlate each unique statement to the DOM in
    // the expected home section rather than pretending the UI emits IDs.
    for (const section of homeSections) {
      const expected = expectedItems.filter((item) => item.section === section.key)
      const rendered = within(screen.getByTestId(`object-wiki-section-${section.key}`))
      expect(rendered.getAllByTestId('object-wiki-item')).toHaveLength(expected.length)
      for (const item of expected) {
        expect(rendered.getByText(item.statement, { exact: true })).toBeVisible()
      }
    }
    expect(
      within(screen.getByTestId('object-wiki-section-environment')).getByText(
        markerItem.statement,
        { exact: true }
      )
    ).toBeVisible()
    expect(screen.getByText(longStatement, { exact: true })).toBeVisible()
    expect(screen.getByText(longStatement, { exact: true })).toHaveTextContent('FULL SOURCE TAIL')
    expect(screen.queryByTestId('object-wiki-item-content-incomplete')).toBeNull()
  })
})

/**
 * These assert the DOM, not the props.
 *
 * Every field checked here was already in the page payload before this test existed — the defect
 * was that the panel mapped sections to their items and dropped `more`, and never looked at
 * `WikiOmission.unit_ids` or `coverage.narrative_excluded` at all. A test on the props would have
 * passed the whole time the reader saw nothing.
 */
describe('ObjectWikiPanel disclosure', () => {
  it('offers the rest of a bounded view and names its entries by statement or id', () => {
    readyPanel(objectWikiDisclosingPageFixture())

    const more = screen.getByTestId('object-wiki-section-more-recent_changes')
    expect(more).toHaveTextContent('Show 3 more entries')
    expect(more).toHaveTextContent('This view lists only its newest entries.')

    const listed = within(more).getByTestId('object-wiki-section-more-units-recent_changes')
    // Two of the three units render elsewhere on this page, so the continuation says WHERE.
    expect(listed).toHaveTextContent(
      'You chose the annual plan over the monthly one to keep the discount. — under Decisions'
    )
    expect(listed).toHaveTextContent(
      'Budget sign-off sits with a person who is on leave until 8 September. — under Risks'
    )
    // The third is not on the page, so the id is the only handle the reader has, and it is shown.
    expect(listed).toHaveTextContent('Unit 10000000-0000-4000-8000-000000000099')
  })

  it('renders every omission class with its count, its unit ids and its unread conversations', () => {
    readyPanel(objectWikiDisclosingPageFixture())

    const omissions = screen.getByTestId('object-wiki-omissions')
    expect(omissions).toHaveTextContent('What this page leaves out')

    const budget = within(omissions).getByTestId('object-wiki-omission-unit_budget_exceeded')
    expect(budget).toHaveTextContent('2 units left out: more current facts than fit on this page')
    expect(
      within(budget).getByTestId('object-wiki-omission-units-unit_budget_exceeded')
    ).toHaveTextContent('Unit 10000000-0000-4000-8000-000000000031')

    const threads = within(omissions).getByTestId(
      'object-wiki-omission-participant_thread_unreadable'
    )
    // Conversations, not units: an omission that names threads counts threads, and calling them
    // units was a second false statement inside the disclosure.
    expect(threads).toHaveTextContent(
      '4 conversations left out: a conversation could not be read at all'
    )
    expect(threads).toHaveTextContent('Conversations the page never read:')
    expect(
      within(threads).getByTestId('object-wiki-omission-threads-participant_thread_unreadable')
    ).toHaveTextContent('chat_thread:10000000-0000-4000-8000-000000000041')
    // The payload's own cut is a second bound, and the reader is told about it rather than left
    // believing the one id listed is the whole omission.
    expect(threads).toHaveTextContent('The page capped this id list itself')
  })

  it('separates "the summary does not say it" from "the page does not know it"', () => {
    readyPanel(objectWikiDisclosingPageFixture())

    const narrative = screen.getByTestId('object-wiki-narrative-excluded')
    expect(narrative).toHaveTextContent('2 units on this page are not covered by the summary')
    // They ARE on the page, so they are named by their statements, not as missing ids.
    expect(within(narrative).getByTestId('object-wiki-narrative-excluded-units')).toHaveTextContent(
      'Budget sign-off sits with a person who is on leave until 8 September. — under Risks'
    )
  })

  it('says all of it in German too', () => {
    readyPanel(objectWikiDisclosingPageFixture(), 'de')

    expect(screen.getByTestId('object-wiki-section-more-recent_changes')).toHaveTextContent(
      '3 weitere Einträge anzeigen'
    )
    expect(screen.getByTestId('object-wiki-omissions')).toHaveTextContent(
      'Was diese Seite auslässt'
    )
    expect(screen.getByTestId('object-wiki-omission-unit_budget_exceeded')).toHaveTextContent(
      '2 Einheiten ausgelassen: mehr aktuelle Fakten, als auf diese Seite passen'
    )
    expect(screen.getByTestId('object-wiki-narrative-excluded')).toHaveTextContent(
      '2 Einheiten auf dieser Seite deckt die Zusammenfassung nicht ab'
    )
  })

  it('says the last rewrite failed, and why, next to the older page it is still serving', () => {
    // The provider call succeeded and the COMMIT was rejected by
    // `object_projection_bounds_check`; the head kept serving the previous rendering and said
    // nothing about it anywhere. The failure now travels as the job's reason code plus the byte
    // count, and this is the line a reader actually sees next to that older page.
    const page = objectWikiPageFixture()
    readyPanel({
      ...page,
      generation: {
        ...page.generation,
        state: 'stale',
        regeneration: {
          status: 'failed',
          units_newer_than_page: 3,
          queued_at: '2026-09-06T00:20:35.000Z',
          started_at: null,
          last_error_at: '2026-09-06T00:23:20.000Z',
          last_error_reason:
            'OBJECT_WIKI_REGENERATION_WIKI_PROJECTION_TOO_LARGE: WIKI_PROJECTION_TOO_LARGE: 271432 B exceeds the 262144 B bound',
        },
      },
    })

    const status = screen.getByTestId('object-wiki-status')
    expect(status).toHaveTextContent(
      'The last rewrite failed: OBJECT_WIKI_REGENERATION_WIKI_PROJECTION_TOO_LARGE'
    )
    // The size is part of the reason, so the reader is told what is wrong, not merely that
    // something is. No page text is in it.
    expect(status).toHaveTextContent('271432 B exceeds the 262144 B bound')
    // And the older page is still on screen underneath it, which is the whole point of serving it.
    expect(
      screen.getByText('You chose the annual plan over the monthly one to keep the discount.')
    ).toBeInTheDocument()
  })

  /**
   * The panel's OWN bound on a disclosed id list.
   *
   * `MAX_LISTED_IDS = 50` is a second cap under the payload's 500, and it was the only bound on
   * this surface with no rendered proof: `*_truncated` had one, this did not. A cap without a
   * sentence is the silent cut rule #1 forbids, so the sentence is asserted here on the DOM.
   */
  it('says how many ids its own 50-item cap left off the list', () => {
    const page = objectWikiPageFixture()
    const many = Array.from(
      { length: 63 },
      (_, index) => `10000000-0000-4000-8000-${String(index).padStart(12, '7')}`
    )
    readyPanel({
      ...page,
      coverage: {
        ...page.coverage,
        omitted: [{ reason: 'unit_budget_exceeded', count: 63, unit_ids: many }],
        complete: false,
      },
    })

    const omission = screen.getByTestId('object-wiki-omission-unit_budget_exceeded')
    const fold = within(omission).getByRole('button', { expanded: false })
    fireEvent.click(fold)
    expect(fold).toHaveAttribute('aria-expanded', 'true')
    const listed = screen.getByTestId('object-wiki-omission-units-unit_budget_exceeded')
    expect(within(listed).getAllByRole('listitem')).toHaveLength(50)
    expect(omission).toHaveTextContent('13 further ids are not listed here.')
    // This is the panel's own cap, not the payload's: the page did not truncate, so that other
    // sentence must stay away, or the reader cannot tell the two bounds apart.
    expect(omission).not.toHaveTextContent('The page capped this id list itself')
  })

  it('says the same about its cap in German', () => {
    const page = objectWikiPageFixture()
    const many = Array.from(
      { length: 52 },
      (_, index) => `10000000-0000-4000-8000-${String(index).padStart(12, '7')}`
    )
    readyPanel(
      {
        ...page,
        coverage: {
          ...page.coverage,
          omitted: [{ reason: 'unit_budget_exceeded', count: 52, unit_ids: many }],
          complete: false,
        },
      },
      'de'
    )

    expect(screen.getByTestId('object-wiki-omission-unit_budget_exceeded')).toHaveTextContent(
      '2 weitere IDs stehen hier nicht.'
    )
  })

  /**
   * The page's `limitations` are machine codes and used to be joined into "Limits: …" verbatim
   *. Asserted on the DOM in both languages, because a test on the helper would
   * have passed the whole time this line printed `HISTORICAL_READ_DISABLED:decision_missing`.
   */
  it.each(['en', 'de'] as const)('labels every kind of page limitation in %s', (locale) => {
    const page = objectWikiPageFixture()
    readyPanel(
      {
        ...page,
        limitations: [
          'SCAN_BOUND_REACHED',
          'HISTORICAL_READ_DISABLED:decision_missing',
          'GENERATION_REJECTED:$.summary: Required',
          'ORBITAL_DECAY_DETECTED',
        ],
      },
      locale
    )

    const limits = screen.getByTestId('object-wiki-limitations')
    const text = limits.textContent ?? ''
    if (locale === 'en') {
      expect(text).toContain('the read stopped at its scan limit')
      expect(text).toContain('reading the history is switched off for this workspace')
      expect(text).toContain('nobody has enabled it')
      expect(text).toContain("the assistant's write-up was malformed")
    } else {
      expect(text).toContain('der Lesevorgang endete an seiner Scan-Grenze')
      expect(text).toContain('das Lesen der Historie ist für diesen Arbeitsbereich abgeschaltet')
      expect(text).toContain('niemand hat es freigegeben')
      expect(text).toContain('die Ausarbeitung der Assistenz war fehlerhaft')
    }
    // Labelled codes are gone from the visible text …
    expect(text).not.toContain('SCAN_BOUND_REACHED')
    expect(text).not.toContain('HISTORICAL_READ_DISABLED')
    // … the validator's own diagnosis is NOT, because nothing can label free text …
    expect(text).toContain('$.summary: Required')
    // … and the code nobody has labelled yet is shown whole, inside the generic sentence.
    expect(text).toContain('ORBITAL_DECAY_DETECTED')
    // Every raw code stays on the element, so a labelled line is still quotable in a bug report.
    expect(limits).toHaveAttribute(
      'data-limitation-codes',
      'SCAN_BOUND_REACHED HISTORICAL_READ_DISABLED:decision_missing GENERATION_REJECTED:$.summary: Required ORBITAL_DECAY_DETECTED'
    )
    // 390px: the line wraps instead of widening the panel.
    expect(limits.className).toContain('break-words')
    expect(limits.className).toContain('min-w-0')
  })

  /**
   * `limitations` is not a pure code channel, and the reader must not be told otherwise.
   *
   * `ObjectWikiProjectionService.ts:280` puts the rollout's own English sentence in it verbatim
   * (`AtomicUnitRolloutService.ts:196/204/211`). Running that through the code map would either
   * lose it or print "no label for this code yet" over a sentence that already reads perfectly —
   * which is hiding a reason, in the one field whose whole job is to state one. Asserted on the
   * DOM in both languages: a free-text limitation is untranslated, unwrapped, and complete.
   */
  it.each(['en', 'de'] as const)('renders a free-text limitation verbatim in %s', (locale) => {
    const sentence = 'Atomic Units are disabled because the governed decision store is unavailable.'
    const page = objectWikiPageFixture()
    readyPanel({ ...page, limitations: [sentence, 'SCAN_BOUND_REACHED'] }, locale)

    const limits = screen.getByTestId('object-wiki-limitations')
    const text = limits.textContent ?? ''
    // Whole and word for word — not summarised, not re-cased, not cut at a colon.
    expect(text).toContain(sentence)
    // And NOT put through the label map: neither the generic unknown-code sentence …
    expect(text).not.toContain('no label for this code yet')
    expect(text).not.toContain('für diesen Code gibt es noch keine Beschriftung')
    // … nor the compound splitter, which would have made "Atomic Units are disabled because the"
    // a head and the rest a detail if the code shape had matched.
    expect(text).not.toContain('Atomic Units are disabled because the governed decision store is —')
    // The code beside it is still labelled, so the two shapes coexist in one line.
    expect(text).toContain(
      locale === 'de'
        ? 'der Lesevorgang endete an seiner Scan-Grenze'
        : 'the read stopped at its scan limit'
    )
    expect(limits).toHaveAttribute('data-limitation-codes', `${sentence} SCAN_BOUND_REACHED`)
  })

  it('stays silent when the page cut nothing', () => {
    const page = objectWikiPageFixture({
      coverage: {
        unit_count: 12,
        source_count: 3,
        contested_count: 1,
        omitted: [],
        complete: true,
      },
    })
    readyPanel(page)

    expect(screen.queryByTestId('object-wiki-omissions')).not.toBeInTheDocument()
    expect(screen.queryByTestId('object-wiki-section-more-recent_changes')).not.toBeInTheDocument()
  })
})

/**
 * "There is nothing" and "we did not look at all of it".
 *
 * These are different statements and the panel rendered them identically: an empty page said
 * "Nothing recorded yet" whether SARA had read every conversation and found nothing, or had read
 * one of 194 and never seen the rest. The first is a fact about the subject; the second is a fact
 * about the read, and only the page knows which one it is holding.
 */
describe('ObjectWikiPanel: nothing recorded vs. not everything read', () => {
  function emptyPage(coverage: Partial<ObjectWikiPage['coverage']>): ObjectWikiPage {
    const page = objectWikiPageFixture()
    return {
      ...page,
      summary: null,
      sections: page.sections.map((section) => ({ key: section.key, items: [] })),
      coverage: {
        unit_count: 0,
        source_count: 0,
        contested_count: 0,
        omitted: [],
        complete: true,
        ...coverage,
      },
    }
  }

  it.each(['en', 'de'] as const)(
    'says the page is empty because not everything was read, in %s',
    (locale) => {
      readyPanel(
        emptyPage({
          complete: false,
          omitted: [{ reason: 'participant_thread_without_units', count: 193 }],
          participation: { considered: 194, covered: 1, omitted: 193 },
        }),
        locale
      )

      const partial = screen.getByTestId('object-wiki-empty-partial')
      expect(partial).toHaveTextContent(
        locale === 'de' ? 'gelesen wurde aber auch nicht alles' : 'but not everything was read'
      )
      expect(partial).toHaveTextContent(
        locale === 'de'
          ? 'Ein Teil des Materials ist nie auf der Seite angekommen.'
          : 'part of the material never reached the page'
      )
      // And the sentence that would be a claim about the subject is NOT on the page.
      expect(screen.queryByTestId('object-wiki-empty')).toBeNull()
      expect(screen.queryByText(/Nothing recorded yet|Noch nichts erfasst/u)).toBeNull()
    }
  )

  it('keeps the plain empty state when the page really did read everything', () => {
    readyPanel(emptyPage({ participation: { considered: 9, covered: 9, omitted: 0 } }))

    expect(screen.getByTestId('object-wiki-empty')).toHaveTextContent('Nothing recorded yet')
    expect(screen.queryByTestId('object-wiki-empty-partial')).toBeNull()
  })

  it('counts conversations, not units, for an omission that names threads', () => {
    readyPanel(
      emptyPage({
        complete: false,
        participation: { considered: 194, covered: 1, omitted: 193 },
        omitted: [
          {
            reason: 'participant_thread_without_units',
            count: 193,
            thread_ids: ['60000000-0000-4000-8000-00000000000b'],
          },
        ],
      })
    )

    const entry = screen.getByTestId('object-wiki-omission-participant_thread_without_units')
    expect(entry).toHaveTextContent(
      '193 conversations left out: nothing has been taken out of them yet'
    )
    expect(entry.textContent ?? '').not.toContain('participant_thread_without_units')
  })
})

/**
 * — the page must stop implying that everything under "What SARA knows about X"
 * is something X said or that is about X.
 *
 * A contact's page is assembled from every thread the contact took part in, with no author filter
 * (owner decision). Measured in the owner tenant 2026-09-08:
 * 692 of the 858 statements on the main test contact's page carry no record of who said them, and
 * 18 were recorded against a different participant and rendered under her own headings all the
 * same. The producer computes the census; without these assertions it would compute it into a
 * field nobody renders, which is the failure mode this repository has now hit three times.
 *
 * DOM, not props — and both poles: the second test is a page that genuinely IS all the subject's,
 * and it must carry no caveat at all.
 */
describe('ObjectWikiPanel attribution disclosure (issue 0949)', () => {
  it('tells what the subject said apart from what merely reached their page, in en', () => {
    readyPanel(objectWikiDisclosingPageFixture())

    const block = screen.getByTestId('object-wiki-attribution')
    expect(block).toHaveTextContent('Who these statements belong to')
    expect(block).toHaveTextContent("3 of 12: recorded as Nora Sonntag's own, or as being about")
    expect(block).toHaveTextContent(
      '6 of 12: no record of who said them. They appeared in conversations Nora Sonntag took part in — anyone in the thread could have said them.'
    )
    expect(block).toHaveTextContent(
      '1 of 12: recorded against a human this page could not identify.'
    )
    expect(block).toHaveTextContent(
      '2 of 12: recorded as being about someone else in the conversation. They are listed under “Environment / mentioned humans”'
    )
    expect(screen.getByTestId('object-wiki-attribution-caveat')).toBeInTheDocument()
  })

  it('tells what the subject said apart from what merely reached their page, in de', () => {
    readyPanel(objectWikiDisclosingPageFixture(), 'de')

    const block = screen.getByTestId('object-wiki-attribution')
    expect(block).toHaveTextContent('Wem diese Aussagen gehören')
    expect(block).toHaveTextContent(
      '6 von 12: ohne Vermerk, wer sie gesagt hat. Sie stammen aus Konversationen, an denen Nora Sonntag beteiligt war'
    )
    expect(block).toHaveTextContent(
      '2 von 12: als Aussage über einen anderen Menschen aus der Konversation erfasst.'
    )
  })

  it('carries no caveat on a page whose statements really are the subject own', () => {
    readyPanel(objectWikiPageFixture())

    const block = screen.getByTestId('object-wiki-attribution')
    expect(screen.queryByTestId('object-wiki-attribution-caveat')).not.toBeInTheDocument()
    expect(block).toHaveTextContent(
      "All 12 statements here are recorded as Nora Sonntag's own or as being about Nora Sonntag."
    )
    // Nothing about unattributed material, because there is none.
    expect(block).not.toHaveTextContent('no record of who said them')
  })

  it('carries the participation census and the attribution census at the same time', () => {
    // Composition, not presence (the #876/#882 lesson): the two disclosures were built by
    // different PRs, land in the same `coverage` block, and are both purely additive — so a merge
    // that silently drops one still compiles and still passes every other test in this file.
    // #918 owns `participation` ("how much of the correspondence did the page read"), issue 0949
    // owns `attribution` ("whose statements are these"). A page can be complete on the first and
    // badly misleading on the second, which is why the reader needs both sentences on one screen.
    const page = objectWikiDisclosingPageFixture()
    const longStatement = `${'Complete source detail '.repeat(25)}FULL SOURCE TAIL`
    const firstHomeItem = page.sections.find((section) => section.key === 'current')!.items[0]!
    firstHomeItem.statement = longStatement
    firstHomeItem.statement_truncated = true
    firstHomeItem.limitations_truncated = true
    page.generation.renderer_version = 'object-wiki-renderer.v9'
    page.limitations_truncated = true
    readyPanel({
      ...page,
      coverage: { ...page.coverage, participation: { considered: 194, covered: 1, omitted: 193 } },
    })

    expect(screen.getByTestId('object-wiki-participation')).toHaveTextContent(
      'This page is built from 1 of 194 conversations with this contact; the other 193 are not in it.'
    )
    expect(screen.getByTestId('object-wiki-attribution')).toHaveTextContent(
      '6 of 12: no record of who said them.'
    )
    expect(screen.getByTestId('object-wiki-attribution')).toHaveTextContent(
      '1 of 12: recorded against a human this page could not identify.'
    )

    // The same rendered page keeps its bounded-view disclosure and the full-content warning.
    // `section.more` is a local view disclosure, not a network page; the contact collection cursor
    // is covered separately by ContactWikiCollectionPager.test.ts.
    const more = screen.getByTestId('object-wiki-section-more-recent_changes')
    expect(more).toHaveTextContent('Show 3 more entries')
    expect(
      within(more).getByTestId('object-wiki-section-more-units-recent_changes')
    ).toHaveTextContent(
      'You chose the annual plan over the monthly one to keep the discount. — under Decisions'
    )
    expect(screen.getByText(longStatement)).toHaveTextContent('FULL SOURCE TAIL')
    expect(screen.getByTestId('object-wiki-item-content-incomplete')).toHaveTextContent(
      'stored statement was shortened'
    )
    expect(screen.getByTestId('object-wiki-page-content-incomplete')).toHaveTextContent(
      'stored page is missing'
    )

    // Precedence, per the coordinator's ruling on: the completeness statement
    // speaks FIRST. "We did not read everything" qualifies everything else on the page, including
    // any emptiness — "there is nothing here", read without knowing the page saw 1 of 194
    // conversations, is actively misleading, while the reverse order costs nothing. Completeness
    // qualifies content; content cannot qualify completeness.
    //
    // The order is already right by where each block sits, and nothing enforced it. This does.
    const participation = screen.getByTestId('object-wiki-participation')
    const attribution = screen.getByTestId('object-wiki-attribution')
    expect(
      participation.compareDocumentPosition(attribution) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy()
  })

  it('says nothing at all for a page persisted before the census existed', () => {
    // Absence is not "all attributed": a page that does not say must show no sentence either way.
    // Rendered against its own control in the same test, because a pure absence assertion also
    // passes against a build that renders nothing anywhere and would prove nothing.
    const silent = objectWikiPageFixture()
    delete (silent.coverage as { attribution?: unknown }).attribution
    const withoutCensus = readyPanel(silent)
    expect(
      withoutCensus.container.querySelector('[data-testid="object-wiki-attribution"]')
    ).toBeNull()
    withoutCensus.unmount()

    const withCensus = readyPanel(objectWikiPageFixture())
    expect(
      withCensus.container.querySelector('[data-testid="object-wiki-attribution"]')
    ).not.toBeNull()
  })
})

describe('wiki complete text and legacy disclosure reach the reader', () => {
  it.each(['en', 'de'] as const)('shows full text and all legacy caveats in %s', (locale) => {
    const page = objectWikiPageFixture()
    page.generation.renderer_version = 'object-wiki-renderer.v9'
    page.limitations_truncated = true
    const item = page.sections.flatMap((section) => section.items)[0]!
    item.statement = 'Complete long statement '.repeat(30) + 'VISIBLE SOURCE TAIL'
    item.statement_truncated = true
    item.limitations_truncated = true
    readyPanel(page, locale)
    expect(screen.getAllByText(item.statement)[0]).toHaveTextContent('VISIBLE SOURCE TAIL')
    const warning = screen.getAllByTestId('object-wiki-item-content-incomplete')[0]!
    expect(warning).toHaveTextContent(
      locale === 'en' ? 'stored statement was shortened' : 'gespeicherte Aussage wurde gekürzt'
    )
    expect(warning).toHaveTextContent(
      locale === 'en' ? 'missing some caveats' : 'fehlen einige Einschränkungen'
    )
    expect(screen.getByTestId('object-wiki-page-content-incomplete')).toHaveTextContent(
      locale === 'en' ? 'stored page is missing' : 'gespeicherten Seite fehlen'
    )
  })

  it('does not imply full legacy stored content when older renderers supplied no flags', () => {
    const page = objectWikiPageFixture()
    page.generation.renderer_version = 'object-wiki-renderer.v7'
    readyPanel(page)
    expect(screen.getByTestId('object-wiki-page-content-incomplete')).toHaveTextContent(
      'older renderer'
    )
  })

  it('shows no loss warning for complete current content', () => {
    const page = objectWikiPageFixture()
    page.generation.renderer_version = 'object-wiki-renderer.v9'
    readyPanel(page)
    expect(screen.queryByTestId('object-wiki-page-content-incomplete')).toBeNull()
    expect(screen.queryByTestId('object-wiki-item-content-incomplete')).toBeNull()
  })
})
