import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { MailWindow, type ContactsMailCoverage } from './MailWindow'

// The keys carry their values, so a test can see that the date really reaches the sentence.
vi.mock('next-intl', () => ({
  useTranslations: () => (key: string, values?: Record<string, unknown>) =>
    values && Object.keys(values).length
      ? `${key}(${Object.entries(values)
          .map(([name, value]) => `${name}=${String(value)}`)
          .join(',')})`
      : key,
  useFormatter: () => ({
    dateTime: (value: Date) => value.toISOString().slice(0, 10),
  }),
}))

function coverage(patch: Partial<ContactsMailCoverage> = {}): ContactsMailCoverage {
  return {
    quality: 'complete_since',
    since: '2024-04-21T07:45:14.000Z',
    reason_code: null,
    accounts: [
      {
        account_id: 'a',
        provider: 'google',
        quality: 'complete_since',
        since: '2024-04-21T07:45:14.000Z',
        last_sync_at: '2026-09-20T10:00:00.000Z',
      },
    ],
    ...patch,
  }
}

describe('the mail window stands next to the numbers it belongs to (decision D2)', () => {
  it('names the date in the sentence itself, not only in a tooltip', () => {
    render(<MailWindow mail={coverage()} />)
    const text = screen.getByText(/since/)
    expect(text.textContent).toContain('date=2024-04-21')
    expect(text).not.toHaveAttribute('title')
  })

  it('says whose window it is when several mailboxes are behind the number', () => {
    render(
      <MailWindow
        mail={coverage({
          since: '2024-06-07T00:00:00.000Z',
          accounts: [
            ...coverage().accounts,
            {
              account_id: 'b',
              provider: 'microsoft',
              quality: 'complete_since',
              since: '2024-06-07T00:00:00.000Z',
              last_sync_at: '2026-09-20T10:00:00.000Z',
            },
          ],
        })}
      />
    )
    const text = screen.getByText(/sinceMailboxes/)
    expect(text.textContent).toContain('date=2024-06-07')
    expect(text.textContent).toContain('count=2')
  })

  it('claims no window while a mailbox is behind, and says the numbers are bounds', () => {
    render(
      <MailWindow
        mail={coverage({ quality: 'partial', since: null, reason_code: 'mail_sync_stale' })}
      />
    )
    expect(screen.getByText('partialStale')).toBeInTheDocument()
  })

  it('gives the precise reason it knows no window, never a vague one', () => {
    const { rerender } = render(
      <MailWindow
        mail={coverage({ quality: 'unknown', since: null, reason_code: 'no_mail_account' })}
      />
    )
    expect(screen.getByText('unknownNoMailbox')).toBeInTheDocument()
    rerender(
      <MailWindow
        mail={coverage({ quality: 'unknown', since: null, reason_code: 'mail_never_synced' })}
      />
    )
    expect(screen.getByText('unknownNeverSynced')).toBeInTheDocument()
    rerender(
      <MailWindow
        mail={coverage({ quality: 'unknown', since: null, reason_code: 'mail_no_synced_messages' })}
      />
    )
    expect(screen.getByText('unknownNoMail')).toBeInTheDocument()
  })

  it('renders nothing at all before a read answered, rather than an invented window', () => {
    const { container } = render(<MailWindow mail={undefined} />)
    expect(container).toBeEmptyDOMElement()
  })

  it('keeps the whole sentence reachable behind a shortened form', () => {
    render(<MailWindow mail={coverage()} form="short" />)
    const text = screen.getByText(/sinceShort/)
    expect(text.textContent).toContain('date=2024-04-21')
    expect(text.getAttribute('title')).toContain('since(date=2024-04-21)')
  })
})
