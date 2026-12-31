import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { createElement } from 'react'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  getEmailWorkspace,
  getEmailWorkspaceDetail,
  type EmailWorkspaceDetail,
  type EmailWorkspaceResponse,
  type EmailWorkspaceRow,
} from '@/lib/api/email-gate-emails'
import emailMessages from '../../../../messages/en/email.json'
import { EmailRouteV2Shell } from '../EmailRouteV2Shell'

beforeAll(() => {
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    unobserve() {}
    disconnect() {}
  })
})
afterAll(() => vi.unstubAllGlobals())

vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(window.location.search),
}))
vi.mock('next-intl', () => ({
  useLocale: () => 'en',
  useTranslations: () => (key: string) => key.startsWith('mailLabels.')
    ? emailMessages.listV2.rows.mailLabels[key.slice('mailLabels.'.length) as keyof typeof emailMessages.listV2.rows.mailLabels]
    : key,
}))
vi.mock('@/lib/api/email-gate-emails', async (original) => ({
  ...(await original<typeof import('@/lib/api/email-gate-emails')>()),
  getEmailWorkspace: vi.fn(),
  getEmailWorkspaceDetail: vi.fn(),
  getEmailMailboxes: vi.fn().mockResolvedValue([]),
}))
vi.mock('@/lib/api/outbound', () => ({
  outboundApi: { drafts: vi.fn().mockResolvedValue({ items: [], total: 0, next_cursor: null }) },
}))

describe('legacy email table header presentation', () => {
  it('uses stable machine keys and preserves the previously effective header classes', () => {
    const source = readFileSync(resolve(process.cwd(), 'src/app/email-debug/page.tsx'), 'utf8')

    for (const key of [
      'received',
      'from',
      'subjectSnippet',
      'provider',
      'spam',
      'laneA',
      'laneB',
      'laneDHat',
      'laneDUrgency',
      'laneDImportance',
      'laneDRelationship',
      'laneDTakeover',
    ]) {
      expect(source).toContain(`key: '${key}'`)
    }
    expect(source).toContain('EMAIL_TABLE_HEADERS.map(({ key, field, label })')
    expect(source).not.toContain("label === 'RECEIVED'")
    expect(source).not.toContain("'pl-4'")
  })
})

describe('word search in the mail workspace', () => {
  const inbox = { id: 'inbox-mail', subject: 'Inbox mail', direction: 'inbound', is_read: true }
  const spam = { id: 'spam-mail', subject: 'Spam match', direction: 'inbound', mail_labels: ['spam'] }
  const drop = { id: 'drop-mail', subject: 'Drop match', direction: 'inbound',
    lane_a: { gate_decision: 'drop' }, mail_labels: ['drop'] }
  const quarantine = { id: 'quarantine-mail', subject: 'Quarantine match', direction: 'inbound',
    lane_a: { gate_decision: 'quarantine' }, mail_labels: ['spam', 'quarantine'] }

  beforeEach(() => {
    vi.clearAllMocks()
    window.localStorage.clear()
    window.localStorage.setItem('emails-v2:hide-sorted', '1')
    window.history.replaceState(null, '', '/emails?timeframe=all')
    vi.mocked(getEmailWorkspace).mockImplementation(async (options) => {
      const rows = (!options?.search || options.folder === 'inbox' ? [inbox]
        : options.not_sorted_out ? [spam] : [spam, drop, quarantine]) as unknown as EmailWorkspaceRow[]
      return {
        rows,
        meta: {
          total: rows.length, returned: rows.length, offset: 0, limit: 50, has_more: false,
          day: null, timeframe: 'all', date_from: '', date_to: '', period_label: 'All time',
          mode: 'feed', sort_preset: 'all', query: options?.search ?? null,
        },
        metrics: null,
      } satisfies EmailWorkspaceResponse
    })
    vi.mocked(getEmailWorkspaceDetail).mockImplementation(async (id) =>
      ({ ...[inbox, spam, drop, quarantine].find(row => row.id === id), attachments: [] }) as EmailWorkspaceDetail
    )
  })

  it('shows all three stored labels despite the browsing preference and restores Inbox when cleared', async () => {
    render(createElement(EmailRouteV2Shell))
    expect(await screen.findByRole('option', { name: /Inbox mail/ })).toBeVisible()
    expect(getEmailWorkspace).toHaveBeenLastCalledWith(expect.objectContaining({ folder: 'inbox', direction: 'inbound' }))

    const search = screen.getByLabelText('searchLabel')
    fireEvent.change(search, { target: { value: 'unsubscribe' } })
    expect(within(await screen.findByRole('option', { name: /Spam match/ })).getByText('Spam')).toBeVisible()
    expect(within(screen.getByRole('option', { name: /Drop match/ })).getByText('Sorted out')).toBeVisible()
    const quarantineRow = within(screen.getByRole('option', { name: /Quarantine match/ }))
    expect(quarantineRow.getByText('Spam')).toBeVisible()
    expect(quarantineRow.getByText('Quarantine')).toBeVisible()
    expect(getEmailWorkspace).toHaveBeenLastCalledWith(expect.objectContaining({
      search: 'unsubscribe', folder: undefined, direction: 'all', not_sorted_out: undefined,
    }))

    fireEvent.click(screen.getByRole('button', { name: 'filter' }))
    const hideSorted = await screen.findByRole('switch', { name: 'hideSorted' })
    expect(hideSorted).not.toBeChecked()
    fireEvent.click(hideSorted)
    await waitFor(() => expect(screen.queryByRole('option', { name: /Drop match/ })).toBeNull())
    expect(getEmailWorkspace).toHaveBeenLastCalledWith(expect.objectContaining({
      search: 'unsubscribe', not_sorted_out: true,
    }))

    fireEvent.change(search, { target: { value: '' } })
    expect(await screen.findByRole('option', { name: /Inbox mail/ })).toBeVisible()
    expect(getEmailWorkspace).toHaveBeenLastCalledWith(expect.objectContaining({
      search: '', folder: 'inbox', direction: 'inbound', not_sorted_out: undefined,
    }))
  })

  it('keeps an explicit Inbox search and date range from a shared link', async () => {
    window.history.replaceState(null, '', '/emails?q=unsubscribe&folder=inbox&timeframe=custom&from=2026-11-01&to=2026-11-30')
    render(createElement(EmailRouteV2Shell))
    await waitFor(() => expect(getEmailWorkspace).toHaveBeenLastCalledWith(expect.objectContaining({
      search: 'unsubscribe', folder: 'inbox', direction: 'inbound', date_from: '2026-11-01', date_to: '2026-11-30',
    })))
  })
})
