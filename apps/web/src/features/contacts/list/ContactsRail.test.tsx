import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { ContactsRail } from './ContactsRail'
import { readContactsListUrl } from '../model/url-state'

vi.mock('next-intl', () => ({
  useTranslations: () => (key: string, values?: Record<string, unknown>) =>
    values && Object.keys(values).length
      ? `${key}(${Object.entries(values)
          .map(([name, value]) => `${name}=${String(value)}`)
          .join(',')})`
      : key,
  useFormatter: () => ({ dateTime: (value: Date) => value.toISOString().slice(0, 10) }),
}))

const { state } = readContactsListUrl(new URLSearchParams())

const facets = {
  rail: [
    { key: 'all', count: { value: 42, relation: 'exact' as const } },
    { key: 'frequent', count: { value: 7, relation: 'exact' as const } },
    { key: 'gone_quiet', count: { value: null, relation: 'unknown' as const } },
  ],
  groups: [],
}

function rail() {
  return render(
    <ContactsRail state={state} facets={facets as never} labels={[]} quietAfterDays={90} />
  )
}

describe('the rail', () => {
  /*
   * Until 2026-10-08 the rail repeated the mail-window sentence ("complete since …") a second
   * time, between "waiting-them" and the hat-candidates group — the same sentence the table
   * already shows once above its rows (decision D2). The owner had it struck out on a screenshot
   * because it duplicated information already on screen. It is gone from the rail for good: the
   * window the five mail counts were taken over, and the explanation for a "?" count, both live
   * only above the table / on each count's own tooltip now, never a second time in the rail.
   */
  it('never shows the mail-window sentence, even though the counts are mail counts', () => {
    rail()
    expect(screen.queryByText(/since/)).toBeNull()
    expect(screen.queryByText(/partial/)).toBeNull()
    // Why a count is unknown is said inside that count (its tooltip and screen reader text), never a second time.
    expect(screen.queryAllByText(/unknown/).filter((element) => !element.closest('[title]'))).toHaveLength(0)
  })

  it('leaves the counts themselves unchanged: exact, "+", or a visible "?" — never a blank zero', () => {
    rail()
    expect(screen.getByText('7')).toBeInTheDocument()
    expect(screen.getByText('?')).toBeInTheDocument()
  })

  /*
   * Until 2026-09-20 this file handed the rail the `{ state, invalid }` wrapper instead of the
   * state, so `state.view` was undefined and nothing was ever marked current -- and all three
   * tests above passed regardless, because none of them looks at the state. This one does, so the
   * same mistake fails instead of going unnoticed.
   */
  it('marks the view the URL names as the current one', () => {
    rail()
    const current = screen.getAllByRole('link', { current: 'page' })
    expect(current).toHaveLength(1)
  })
})
