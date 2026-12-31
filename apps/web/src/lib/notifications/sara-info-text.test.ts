import { describe, expect, it } from 'vitest'
import { humanizeInfoText } from './sara-info-text'

const context = {
  formatTime: (iso: string) => `T(${iso})`,
  reason: (code: string) => (code === 'worker_failed' ? 'Der Hintergrunddienst ist ausgefallen' : null),
  fallbackReason: 'Grund in den Details',
  addressWithoutName: (domain: string) => `Absender bei ${domain}`,
}

describe('shared "Info von SARA" display formatter', () => {
  it('replaces ISO times and reason codes', () => {
    const out = humanizeInfoText('Termin 2026-11-07T04:25:06.052Z Grund: worker_failed. Rest', context)
    expect(out).not.toMatch(/\d{4}-\d{2}-\d{2}T\d/)
    expect(out).toContain('Grund: Der Hintergrunddienst ist ausgefallen. Rest')
  })
  it('turns an unknown code after "Grund:" into the fallback sentence', () => {
    expect(humanizeInfoText('Grund: some_new_code.', context)).toBe('Grund: Grund in den Details.')
  })
  it('keeps a mail address inside the text and names a leading bare address by its domain only', () => {
    expect(humanizeInfoText('Schreib an sender@example.invalid bitte', context)).toBe('Schreib an sender@example.invalid bitte')
    expect(humanizeInfoText('sender@example.invalid · Frist · 2026-11-08T12:00:00+01:00', context))
      .toBe('Absender bei example.invalid · Frist · T(2026-11-08T12:00:00+01:00)')
  })
  it('leaves a sender with a name untouched', () => {
    expect(humanizeInfoText('Alex Example · Anmeldung', context)).toBe('Alex Example · Anmeldung')
  })
})
