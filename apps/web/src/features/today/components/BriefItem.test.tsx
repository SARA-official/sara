import React from 'react'
import { afterAll, beforeAll, describe, it, expect, vi } from 'vitest'
import { act, fireEvent, render, screen } from '@testing-library/react'

import type { TodayBriefItem } from '../contract/brief'

vi.mock('next-intl', () => ({
  useLocale: () => 'de',
  useTranslations: () => (key: string, values?: Record<string, string | number>) => {
    if (key === 'item.discussOption' || key === 'item.optionRequest') return key + ' ' + values?.option
    if (key === 'item.referenceHeading') return '# Neue Referenz:'
    if (key === 'item.referenceTitle') return `## Titel: ${values?.title}`
    if (key === 'item.referenceLine' && values?.label === 'item.deadline') return `${values.label}: ${values.text}`
    return key
  },
}))
vi.mock('@/design-system', () => ({
  Button: ({ children, onClick, disabled, 'aria-label': ariaLabel, 'aria-expanded': expanded }: any) =>
    <button onClick={onClick} disabled={disabled} aria-label={ariaLabel} aria-expanded={expanded}>{children}</button>,
  ItemCard: ({ title, meta, actions, decisionActions, sources, children }: any) => (
    <article>
      <h2>{title}</h2>
      <div data-meta>{meta}</div>
      <div data-actions>{decisionActions}{actions}</div>
      <div data-body>{children}</div>
      <div data-sources>{sources}</div>
    </article>
  ),
  DropdownMenu: ({ children }: any) => <>{children}</>,
  DropdownMenuTrigger: ({ children }: any) => <>{children}</>,
  DropdownMenuContent: ({ children }: any) => <>{children}</>,
  DropdownMenuItem: ({ onSelect, children }: any) => <button onClick={onSelect}>{children}</button>,
  MiniBars: () => null,
  OverlapChart: () => null,
  SaraIcon: () => null,
}))

import { BriefItem } from './BriefItem'
import { markdownToPlainText } from '@/components/markdown/markdown-renderer'

/** A System C matter as the composer hands it over: summary as paragraph, deadline as time label, options as decision options. */
const cItem = (extra: Partial<TodayBriefItem> = {}): TodayBriefItem =>
  ({
    id: 'c1',
    section: 'call',
    mark: { kind: 'icon', source: 'mail', name: 'Mail' },
    title: 'Kartenzahlungen: Hostaro, Hetzner und nordhost offen',
    paragraphs: ['Hostaro kündigt 48,20 € für den 12.11. an.'],
    time_label: '12.11.',
    basis: { kind: 'saved' },
    actions: [],
    sources: [],
    source_entries: [],
    ...extra,
  }) as unknown as TodayBriefItem

describe('S-07 System C data in BriefItem', () => {
  it('shows "Erwartet" on the card and "Warum hier" under Details', () => {
    render(<BriefItem item={cItem({ expected_text: 'Karte heute decken.', why_shown: 'Weil die Abbuchung sonst erneut scheitert.' })} />)
    expect(screen.getByText('item.expected:').parentElement?.textContent).toContain('Karte heute decken.')
    fireEvent.click(screen.getByRole('button', { name: 'item.details' }))
    const why = screen.getByText('item.whyShown:').parentElement!
    expect(why.textContent).toContain('Weil die Abbuchung sonst erneut scheitert.')
    expect(why.closest('[data-sources]')).toBeTruthy()
  })
  it('draws neither line without a C layer', () => {
    render(<BriefItem item={cItem()} />)
    expect(screen.queryByText('item.expected:')).toBeNull()
    expect(screen.queryByText('item.whyShown:')).toBeNull()
  })
  it('uses the localized Keep meaning inside an editorial choice list and preserves the original title', () => {
    const title = 'Projektbesprechung: bereinigen, lassen oder nachfragen?'
    render(<BriefItem item={cItem({ title, decision_options: [
      { label: 'Bereinigen', action_kind: 'clean_up_declined_recurring_series' },
      { label: 'Lassen', action_kind: 'keep_as_is' },
    ] })} />)
    expect(screen.getByRole('heading', { name: 'Projektbesprechung: bereinigen, item.keepInQuestion oder nachfragen?' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'item.detailsSources' }))
    expect(screen.getByText(title)).toBeTruthy()
  })
  it('keeps the original question, stored options, consequences and sources in one disclosure', () => {
    const item = cItem({
      title: 'Review the series?', decision_question: 'Remove or keep?', expected_text: 'Consider other participants.',
      decision_options: [{ label: 'Remove', action_kind: 'clean_up_declined_recurring_series' }, { label: 'Lassen', action_kind: 'keep_as_is' }],
      sources: [{ kind: 'event', name: 'Weekly meeting', meta: 'Friday' }],
    })
    render(<BriefItem item={item} onReference={vi.fn()} />)
    expect(screen.getAllByText('Review the series?')).toHaveLength(1)
    expect(screen.queryByText('Remove or keep?')).toBeNull()
    expect(screen.queryByText('Consider other participants.')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'item.detailsSources' }))
    for (const text of ['Remove or keep?', 'Remove', 'item.keepAsIs', 'Consider other participants.', 'Weekly meeting']) {
      expect(screen.getByText(text)).toBeTruthy()
    }
  })
})

describe('10.84 actions for System C entries', () => {
  const ids = { entry_ref: 'matter-1', editorial_run_id: '11111111-1111-4111-8111-111111111111' }
  it('gives a C entry Erledigt / Später / Ausblenden (also in call) and no "Im Chat besprechen" without options', () => {
    render(<BriefItem item={cItem(ids)} onAct={vi.fn()} />)
    expect(screen.getByText('item.done')).toBeTruthy()
    expect(screen.getByText('item.later')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'item.hide' })).toBeTruthy()
    expect(screen.queryByText('item.discussInChat')).toBeNull()
  })
  it('separates answering, discussion and housekeeping, with an explicit request per option', async () => {
    const onKeep = vi.fn(async () => {}), onReference = vi.fn(), onAct = vi.fn()
    const item = cItem({
      ...ids, title: 'Review the series?', keep_as_is: { option_label: 'Lassen', question_key: 'a'.repeat(64) },
      decision_options: [{ label: 'Remove', action_kind: 'clean_up_declined_recurring_series' },
        { label: 'Lassen', action_kind: 'keep_as_is' }, { label: 'Ask the organizer', action_kind: 'reply_to_organizer_first' }],
    })
    render(<BriefItem item={item} onAct={onAct} onReference={onReference} onKeep={onKeep} deferLabel="Later · Mon 09:00" />)
    expect(screen.queryByText('item.done')).toBeNull()
    for (const [label, request] of [['cleanup', 'cleanupRequest'], ['organizer', 'organizerRequest'], ['discuss', 'discussRequest']]) {
      fireEvent.click(screen.getByText('item.' + label))
      expect(onReference).toHaveBeenLastCalledWith('item.' + request, expect.objectContaining({
        id: item.id, name: item.title, text: expect.stringContaining('Ask the organizer'),
      }))
    }
    fireEvent.click(screen.getByText('Later · Mon 09:00'))
    expect(onAct).toHaveBeenCalledWith('item.later', 'later')
    await act(async () => { fireEvent.click(screen.getByText('item.keepAsIs')) })
    expect(onKeep).toHaveBeenCalledTimes(1)
    expect(onReference).toHaveBeenCalledTimes(3)
    expect(onAct).toHaveBeenCalledTimes(1)
  })
  it('keeps both unprepared choices distinct in editable discussion requests', () => {
    const onReference = vi.fn()
    render(<BriefItem item={cItem({ decision_options: [
      { label: 'Yes', action_kind: 'choose' }, { label: 'No', action_kind: 'choose' },
    ] })} onReference={onReference} />)
    for (const option of ['Yes', 'No']) {
      fireEvent.click(screen.getByText('item.discussOption ' + option))
      expect(onReference).toHaveBeenLastCalledWith('item.optionRequest ' + option, expect.objectContaining({ id: 'c1' }))
    }
  })
  it('hands hide to onAct', () => {
    const onAct = vi.fn()
    render(<BriefItem item={cItem(ids)} onAct={onAct} />)
    screen.getByRole('button', { name: 'item.hide' }).click()
    expect(onAct).toHaveBeenCalledWith('item.hide', 'hide')
  })
  it('keeps Später visible but disabled when no owner time exists', () => {
    render(<BriefItem item={cItem(ids)} onAct={vi.fn()} deferAvailable={false} />)
    expect(screen.getByText('item.done')).toBeTruthy()
    expect(screen.getByText('item.later')).toBeDisabled()
  })
  it('keeps all feedback visible but disabled without a durable target', () => {
    const onAct = vi.fn()
    render(<BriefItem item={cItem()} onAct={onAct} feedbackAvailable={false} />)
    for (const kind of ['done', 'later', 'hide']) {
      expect(screen.getByRole('button', { name: `item.${kind}` })).toBeDisabled()
      screen.getByRole('button', { name: `item.${kind}` }).click()
    }
    expect(onAct).not.toHaveBeenCalled()
  })
  it('hands the clicked kind to onAct', () => {
    const onAct = vi.fn()
    render(<BriefItem item={cItem(ids)} onAct={onAct} />)
    screen.getByText('item.later').click()
    expect(onAct).toHaveBeenCalledWith('item.later', 'later')
  })
  it('gives a non-C card all three feedback controls with their real action kinds', () => {
    const onAct = vi.fn()
    render(<BriefItem item={cItem({ entry_kind: 'sara_info' })} onAct={onAct} />)
    for (const kind of ['done', 'later', 'hide']) {
      screen.getByRole('button', { name: `item.${kind}` }).click()
      expect(onAct).toHaveBeenCalledWith(`item.${kind}`, kind)
    }
    expect(screen.queryByText('item.discussInChat')).toBeNull()
  })
})



describe('Task question reading', () => {
  it('opts into rendered plain text without changing existing helper callers', () => {
    const markdown = '**Keep this** and [the source](/tasks).'
    expect(markdownToPlainText(markdown)).toBe(markdown)
    expect(markdownToPlainText(markdown, 'plain')).toBe('Keep this and the source.')
  })

  it('keeps only one plain preview and retains all formatted paragraphs in Details', () => {
    const first = '**Choose an option** for this task. MAIL_COMPOSE_UNAVAILABLE'
    const second = 'The complete background remains available.'
    const { container } = render(<BriefItem item={cItem({
      entry_kind: 'task_question', paragraphs: [first, second], gap: [`${first}\n\n${second}`],
    })} />)
    const body = container.querySelector('[data-body]')!
    expect(body.querySelectorAll('p')).toHaveLength(1)
    expect(body.textContent).toBe('Choose an option for this task.')
    expect(body.textContent).not.toContain('item.stillOpen')
    fireEvent.click(screen.getByRole('button', { name: 'item.details' }))
    const details = container.querySelector('[data-sources]')!
    expect(details.querySelector('strong')?.textContent).toBe('Choose an option')
    expect(details.textContent).toContain(second)
    expect(details.textContent).toContain('MAIL_COMPOSE_UNAVAILABLE')
  })

  it('renders the complete formatted task text in the flat detail sheet', () => {
    const { container } = render(<BriefItem item={cItem({
      entry_kind: 'task_question', paragraphs: ['**Question**?', 'Full original background.'],
    })} flat />)
    const body = container.querySelector('[data-body]')!
    expect(body.querySelector('strong')?.textContent).toBe('Question')
    expect(body.textContent).toContain('Full original background.')
  })
})

it('switches inline panels and hands the Companion an unsent plain-text reference', () => {
  const onReference = vi.fn()
  render(<BriefItem item={cItem({
    title: 'Workshop-Termin am 3. Dezember',
    paragraphs: ['**Passt der Vormittag** oder der Nachmittag?', 'Frist für die Raumreservierung: 20. November'],
    sources: [{ kind: 'note', name: 'Workshop-Agenda', meta: '' }],
  })} onReference={onReference} />)
  const details = screen.getByRole('button', { name: 'item.details' })
  const sources = screen.getByRole('button', { name: 'item.sources' })
  expect(screen.queryByText('Workshop-Agenda')).toBeNull()
  fireEvent.click(sources)
  expect(screen.getByText('Workshop-Agenda')).toBeTruthy()
  fireEvent.click(details)
  expect(screen.queryByText('Workshop-Agenda')).toBeNull()
  expect(sources).toHaveAttribute('aria-expanded', 'false')
  fireEvent.click(screen.getByRole('button', { name: 'item.toSara' }))
  expect(onReference).toHaveBeenCalledWith('# Neue Referenz:\n\n## Titel: Workshop-Termin am 3. Dezember\n\nPasst der Vormittag oder der Nachmittag?\n\nFrist für die Raumreservierung: 20. November\n\n')
})

describe('Timed deadlines follow the zone, not UTC', () => {
  // `stored`: entries saved before the fix carry the UTC clock without its offset.
  const shown = (deadline_at: string, zone: string, deadline_date = deadline_at.replace('Z', '')) => {
    const onReference = vi.fn()
    const { unmount } = render(<BriefItem item={cItem({ deadline_at, deadline_date, deadline_time_zone: zone })} onReference={onReference} />)
    const line = screen.getByText(/^item\.deadline: /).textContent
    fireEvent.click(screen.getByRole('button', { name: 'item.toSara' }))
    expect(onReference.mock.calls[0]![0]).toContain(line)
    unmount()
    return line
  }

  // The fixtures are January to July 2027; "now" is pinned so the year stays off in any later year.
  beforeAll(() => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2027-01-01T12:00:00Z'))
  })
  afterAll(() => { vi.useRealTimers() })

  it.each([
    ['Vienna winter', '2027-01-02T15:00:00.000Z', 'Europe/Vienna', 'item.deadline: 2. Jänner · 16:00'],
    ['Vienna summer', '2027-07-02T14:00:00.000Z', 'Europe/Vienna', 'item.deadline: 2. Juli · 16:00'],
    ['23:00Z is the next day in Vienna', '2027-01-03T23:00:00.000Z', 'Europe/Vienna', 'item.deadline: 4. Jänner · 00:00'],
    ['just before midnight', '2027-01-03T22:55:00.000Z', 'Europe/Vienna', 'item.deadline: 3. Jänner · 23:55'],
    ['New York', '2027-01-03T02:00:00.000Z', 'America/New_York', 'item.deadline: 2. Jänner · 21:00'],
  ])('%s, stored and new entries, card and SARA text', (_name, at, zone, expected) => {
    expect(shown(at, zone)).toBe(expected)
    expect(shown(at, zone, at)).toBe(expected)
  })

  it('leaves a date-only deadline on its day although its instant is the following midnight', () => {
    expect(shown('2027-01-02T23:00:00.000Z', 'Europe/Vienna', '2027-01-02')).toBe('item.deadline: 2. Jänner 2027')
  })
})
