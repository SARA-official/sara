import { fireEvent, render, screen } from '@testing-library/react'
import { createTranslator, NextIntlClientProvider, type Messages } from 'next-intl'
import de from '../../../messages/de/common.json'
import en from '../../../messages/en/common.json'
import { describe, expect, it, vi } from 'vitest'
import type { OutboundDraft } from '@/lib/api/outbound'
import { ageInDays, DecisionDetails, DraftAgeLine, draftAgeLine } from './DecisionDetails'

const t = createTranslator<Messages, 'decideDetails'>({ locale: 'de', messages: de, namespace: 'decideDetails' })
const now = new Date('2026-11-03T11:00:00Z')
function draft(days: number, created = '2026-11-03T10:00:00Z'): OutboundDraft {
  return { created_at: created, decision_context: { origin: 'chat', chat_href: null,
    reply: { from_name: 'Götz Meidorn', date: new Date(now.getTime() - days * 86400000).toISOString() } } } as OutboundDraft
}
describe('Decide mail age in Vienna', () => {
  it.each([1, 10, 21])('shows the actual %i-day reply age and warns only beyond 7 days', days => {
    const age = draftAgeLine(draft(days), 'de', t, now)
    expect(age.text).toContain('Götz Meidorn')
    expect(age.text).toContain(days === 1 ? '(vor 1 Tag)' : `(vor ${days} Tagen)`)
    expect(age.old).toBe(days > 7)
    expect(age.draft).toBeNull()
  })
  it('counts calendar days across the Vienna daylight saving change', () => {
    expect(ageInDays('2026-10-24T22:30:00Z', new Date('2026-10-25T23:30:00Z'))).toBe(1)
  })
  it('shows an old draft separately and never invents the missing original mail', () => {
    expect(draftAgeLine(draft(21, '2026-10-19T10:00:00Z'), 'de', t, now).draft).toContain('vor 15 Tagen')
    expect(draftAgeLine({ created_at: now.toISOString() } as OutboundDraft, 'de', t, now)).toEqual({ text: 'Bezugsmail nicht gefunden', old: false, draft: null })
  })
})


describe('10.9 age warning follows reply age, with missing-mail draft fallback', () => {
  it.each([7, 8, 21, 30])('warns for an unresolved mail when the draft is %i days old', days => {
    const created_at = new Date(now.getTime() - days * 86400000).toISOString()
    const age = draftAgeLine({ created_at, decision_context: { reply: null } } as OutboundDraft, 'de', t, now)
    expect(age.text).toBe('Bezugsmail nicht gefunden')
    expect(age.draft).toContain(`vor ${days} Tagen`)
    expect(age.old).toBe(days > 7)
  })
  it('uses a resolved fresh mail rather than an older draft for the warning', () => {
    expect(draftAgeLine(draft(1, '2026-10-04T10:00:00Z'), 'de', t, now).old).toBe(false)
    expect(draftAgeLine(draft(21), 'de', t, now).old).toBe(true)
  })
})

it.each([
  ['en', en, 'Reply to email from Studio · 02/11/2026 (1 day ago)', 'Draft from 19/10/2026 (15 days ago)',
    'Created on 19/10/2026, 12:00', 'From the email routine', 'Original email', 'Open conversation', 'Open email'],
  ['de', de, 'Antwort auf Mail von Studio · 02.11.2026 (vor 1 Tag)', 'Entwurf vom 19.10.2026 (vor 15 Tagen)',
    'Erstellt am 19.10.2026, 12:00', 'aus der Mail-Routine', 'Bezugsmail', 'Zum Gespräch', 'Mail öffnen'],
] as const)('shows localized reply age, timestamps and working detail links in %s',
  (locale, common, reply, age, created, origin, original, chat, mail) => {
    const item = draft(1, '2026-10-19T10:00:00Z')
    item.decision_context = {
      origin: 'mail_routine', chat_href: '/chat?conversation=test',
      reply: { id: 'item/1', from_name: 'Studio', from_email: null, date: '2026-11-02T09:00:00Z', subject: '', excerpt: null },
    }
    vi.setSystemTime(now)
    try {
      render(
        <NextIntlClientProvider locale={locale} messages={{ common }} timeZone="Europe/Vienna">
          <DraftAgeLine draft={item} />
          <DecisionDetails createdAt={item.created_at} context={item.decision_context} />
        </NextIntlClientProvider>
      )
      expect(screen.getByText(reply)).toBeVisible()
      expect(screen.getByText(age)).toBeVisible()
      fireEvent.click(screen.getByRole('button', { name: 'Details' }))
      expect(screen.getByText(created)).toBeVisible()
      expect(screen.getByText(origin)).toBeVisible()
      expect(screen.getByText(original)).toBeVisible()
      expect(screen.getByRole('link', { name: chat })).toHaveAttribute('href', '/chat?conversation=test')
      expect(screen.getByRole('link', { name: mail })).toHaveAttribute('href', '/emails?message=item%2F1')
    } finally {
      vi.useRealTimers()
    }
  })
