import { describe, expect, it } from 'vitest'
import { entryHeadline, entryText } from './entryHeadline'

describe('the line of a stored development entry', () => {
  it('uses whole sentences and goes on past one that only names place and time', () => {
    expect(entryHeadline('Finding 22.12.2026 10:03 Vienna (read only, advisory lane). The mail read that hits the deadline is bound by one statement of the import census. More follows here.'))
      .toBe('Finding 22.12.2026 10:03 Vienna (read only, advisory lane). The mail read that hits the deadline is bound by one statement of the import census.')
  })
  it('adds the start of the next sentence when the first one only says who wrote when', () => {
    const line = entryHeadline('21.12.2026 22:28 Vienna, advisory session, read only. The chat start is rebuilt outside the plan ' + 'by decision of the owner and overlaps with another branch '.repeat(8) + '.')
    expect(line).toMatch(/^21\.12\.2026 22:28 Vienna, advisory session, read only\. The chat start is rebuilt outside the plan by decision/)
    expect(line).toMatch(/\p{L} …$/u)
  })
  it('does not end at an abbreviation or a day number', () => {
    expect(entryHeadline('Beobachter: 25 Punkte brauchen Handlung, z. B. Hook-Familie brief am 24. Dezember ohne jede Zeile im gemeinsamen Protokoll. Bericht folgt.'))
      .toBe('Beobachter: 25 Punkte brauchen Handlung, z. B. Hook-Familie brief am 24. Dezember ohne jede Zeile im gemeinsamen Protokoll.')
  })
  it('replaces the shortened ledger title of a note by its topic and the text below', () => {
    const value = 'note lane:advice chat-package-fix-only-on-hot-20261221 von lane:advice: 21.12.2026 21:47 Vienna, read only. (Title shortened. Full text: sara-hm note lane:advice/chat-package-fix-only-on-hot-20261221)\n\n' +
      'WORK_PACKAGE: none\nSUPERSEDES: lane:advice/older\n\n21.12.2026 21:47 Vienna, read only. The repair of the chat package regression is confirmed on Demo-Hot with three owner turns. Open: Stable.'
    const line = entryHeadline(value)
    expect(line).toBe('chat package fix only on hot: 21.12.2026 21:47 Vienna, read only. The repair of the chat package regression is confirmed on Demo-Hot with three owner turns.')
    expect(line).not.toMatch(/WORK_PACKAGE|SUPERSEDES|Title shortened|sara-hm/)
    expect(entryText(value)).toBe('note lane:advice chat-package-fix-only-on-hot-20261221 von lane:advice\nSUPERSEDES: lane:advice/older\n\n' +
      '21.12.2026 21:47 Vienna, read only. The repair of the chat package regression is confirmed on Demo-Hot with three owner turns. Open: Stable.')
    // A title that says something the text does not repeat stays.
    const own = 'note alle rule-20261223 von planner pin: Rule: one way only.\n\nWORK_PACKAGE: none\n\nSaid on 23.12.2026.'
    expect(entryText(own)).toBe(own)
    expect(entryText('A plain observation.')).toBe('A plain observation.')
  })
  it('shows a card decision with its answer and without the reasons', () => {
    expect(entryHeadline('card 21.9 decision ee35206f11-950: Entscheid: Darf der Ordner geloescht werden? → ja, ohne Kopie | Grund: reiner Cache | Wer: Planer'))
      .toBe('Card 21.9: Darf der Ordner geloescht werden? → ja, ohne Kopie')
    expect(entryHeadline('card 1.85 research wave-1: Recherche wave-1: Frage: Abnahme 1.85 | Fazit: kaputt | Ergebnis /x')).toBe('Card 1.85: Frage: Abnahme 1.85 | Fazit: kaputt')
  })
  it('ends a text without a usable sentence at a whole word and marks it', () => {
    const line = entryHeadline('"public.email_message": 1, '.repeat(200))
    expect(line.length).toBeLessThanOrEqual(302)
    expect(line).toMatch(/1, … ?$|": …$|1, …$|, …$| …$/)
    expect('"public.email_message": 1, '.repeat(200).startsWith(line.slice(0, -2))).toBe(true)
  })
})
