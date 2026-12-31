import { describe, expect, it } from 'vitest'
import { chatReadNotes, chatSourceStatusNoticeMessageParams } from './chatSemanticMessages'

const observed = { active: 8, inactive: 1, sync_unavailable: 5, no_recorded_sync: 5 }

describe('authorized mailbox status beside a chat answer', () => {
  it('persists repeated reads once, without adding overlapping observations', () => {
    const notice = chatReadNotes({ statuses: [observed, { ...observed }, { ...observed, active: 7 }] }, 'de-AT')
    const params = chatSourceStatusNoticeMessageParams(notice)
    const { lines: [, ...lines], summary } = JSON.parse(String(params.source_status_notice))
    expect(summary).toBe('5 Postfächer ohne Abgleich · 1 Postfach nicht verbunden')
    expect(lines).toHaveLength(2)
    expect(lines[0]).toContain('8 aktiv, 1 nicht verbunden')
    expect(lines[0]).toContain('5 aktive Postfächer')
    expect(lines[0]).toContain('kein erfolgreicher Abgleich')
    expect(lines[1]).toContain('7 aktiv, 1 nicht verbunden')
  })

  it('limits mailbox evidence to imports without diagnosing an outage', () => {
    const notice = chatReadNotes({ statuses: [{ ...observed, inactive: 0 }] }, 'de-AT')
    expect(notice).toContain('Neuere können fehlen.')
    expect(notice).not.toMatch(/Störung|Ausfall|derzeit nicht verfügbar|inaktiv/)
    expect(chatReadNotes({ statuses: [{ ...observed, inactive: 0, sync_unavailable: 0, no_recorded_sync: 0 }] }, 'en')).toBe('')
  })

  it('names every mailbox with its kind and last sync in Vienna time, an archive as an archive', () => {
    const notice = chatReadNotes({ statuses: [observed], boxes: [
      { name: 'a@example.com', provider: 'google', status: 'active', lastSyncVienna: '29.12.2026 19:39' },
      { name: 'TEST Postfach', provider: 'imap', status: 'active', lastSyncVienna: null },
      { name: 'b@example.com', provider: 'microsoft', status: 'error', lastSyncVienna: '01.12.2026 08:00' },
      { name: 'alt@example.com', provider: 'mail_import', status: 'active', lastSyncVienna: null },
    ] }, 'de')
    expect(notice.split('\n')).toEqual([
      '» 5 Postfächer ohne Abgleich', '» 1 Postfach nicht verbunden',
      'Gelesen wurden nur bereits importierte Mails. Neuere können fehlen.',
      'a@example.com (Google): letzter Abgleich 29.12.2026 19:39',
      'TEST Postfach (IMAP): kein Abgleich verzeichnet',
      'b@example.com (Microsoft, Fehler, keine neuen Mails): letzter Abgleich 01.12.2026 08:00',
      'alt@example.com (Importarchiv): Archiv, wird nicht abgeglichen',
    ])
  })

  it('says a waiting search index once, from the largest read, without claiming a direct read', () => {
    const behind = { active: 2, inactive: 0, sync_unavailable: 0, no_recorded_sync: 0 }
    const notice = chatReadNotes({ statuses: [{ ...behind, waiting: 1 }, { ...behind, waiting: 3, waiting_since: '2026-12-22T13:21:00Z' }] }, 'de')
    expect(notice.split('\n')).toEqual(['» Suche nach Bedeutung fehlt noch für 3 Mails',
      'Für 3 Mails fehlt seit 22.12.2026, 14:21 noch die Suche nach Bedeutung. Die Wortsuche findet sie.'])
    expect(chatReadNotes({ statuses: [behind] }, 'de')).toBe('')
  })
})
