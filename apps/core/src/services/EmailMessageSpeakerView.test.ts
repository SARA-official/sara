import { describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { segmentEmail } from './EmailThreadSegmenter'
import { projectEmailSpeakerView, remapEmailSpeakerViewRoles, validateEmailSpeakerView } from './EmailMessageSpeakerView'
import outlook from './__fixtures__/mail-thread-177/outlook.json'

const hash = (text: string) => createHash('sha256').update(text).digest('hex')
describe('immutable email speaker coordinates', () => {
  it('corrects an exact historical address and its links in a new generation without changing old spans', () => {
    const original = projectEmailSpeakerView(segmentEmail(outlook.input), { addressRoles: new Map() })
    const before = JSON.stringify(original)
    const roles = new Map([['ben@reply.invalid', 'own' as const]])
    const corrected = remapEmailSpeakerViewRoles(original, roles)
    expect(JSON.stringify(original)).toBe(before)
    expect(corrected.view_text).toBe(original.view_text)
    expect(corrected.view_hash).toBe(original.view_hash)
    expect(corrected.segments_hash).not.toBe(original.segments_hash)
    expect(validateEmailSpeakerView(corrected)).toBe(true)
    for (const [i, segment] of corrected.segments.entries()) {
      const old = original.segments[i]!
      expect({ ...segment, author: old.author, links: old.links }).toEqual(old)
      expect(segment.author.role).toBe(segment.author.email === 'ben@reply.invalid' ? 'me' : old.author.role)
      for (const link of segment.links) {
        expect(link.owner.role).toBe(link.owner.email === 'ben@reply.invalid' ? 'me' : 'counterpart')
      }
    }
    expect(remapEmailSpeakerViewRoles(corrected, roles)).toEqual(corrected)
    expect(remapEmailSpeakerViewRoles(corrected, new Map([['ben@reply.invalid', 'test_sender']]))
      .segments.filter(s => s.author.email === 'ben@reply.invalid').every(s => s.author.role === 'counterpart')).toBe(true)
  })
  it('keeps every rendered character, UTF16 spans and exact text hashes including emoji', () => {
    const parsed = segmentEmail({
      bodyHtml: '<div>😀 Full text.</div><blockquote>Unknown history 😀.</blockquote>',
      from: { email: 'alice@work.invalid', name: 'Alice' },
    })
    const view = projectEmailSpeakerView(parsed, {
      addressRoles: new Map([['alice@work.invalid', 'own']]),
    })
    expect(view.view_text).toBe(parsed.segments.map((s) => s.text).join(''))
    expect(view.view_hash).toBe(hash(view.view_text))
    for (const segment of view.segments) {
      expect(view.view_text.slice(segment.start_char, segment.end_char)).toBe(segment.text)
      expect(hash(segment.text)).toBe(segment.text_hash)
    }
    expect(view.segments.at(-1)?.end_char).toBe(view.view_text.length)
    expect(validateEmailSpeakerView(view)).toBe(true)
    expect(validateEmailSpeakerView({ ...view, view_text: view.view_text + 'unrecorded' })).toBe(
      false
    )
    expect(
      validateEmailSpeakerView({
        ...view,
        segments: view.segments.map((segment, index) =>
          index === 0 ? { ...segment, end_char: segment.end_char - 1 } : segment
        ),
      })
    ).toBe(false)
    expect(
      validateEmailSpeakerView({
        ...view,
        segments: view.segments.map((segment, index) =>
          index === 0 ? { ...segment, text_hash: '0'.repeat(64) } : segment
        ),
      })
    ).toBe(false)
    expect(view.segments.find((s) => s.kind === 'unattributed_quote')?.author.role).toBeNull()
  })
  it('owns links by exact live identity, never treats test senders as me, and fingerprints changed metadata', () => {
    const parsed = segmentEmail(outlook.input)
    const roles = new Map<'alice@work.invalid' | 'ben@reply.invalid', 'own' | 'test_sender'>([
      ['alice@work.invalid', 'own'],
      ['ben@reply.invalid', 'test_sender'],
    ])
    const first = projectEmailSpeakerView(parsed, {
      addressRoles: roles,
      contactRefs: new Map([['ben@reply.invalid', '00000000-0000-4000-8000-000000000001']]),
    })
    const bookings = first.segments.flatMap((s) => s.links).filter((l) => l.kind === 'booking')
    expect(bookings.length).toBeGreaterThan(0)
    expect(
      bookings.every((l) => l.owner.email === 'ben@reply.invalid' && l.owner.role === 'counterpart')
    ).toBe(true)
    expect(first.segments.some((s) => s.author.role === 'me')).toBe(true)
    expect(
      projectEmailSpeakerView(parsed, {
        addressRoles: roles,
        contactRefs: new Map([['ben@reply.invalid', '00000000-0000-4000-8000-000000000001']]),
      }).segments_hash
    ).toBe(first.segments_hash)
    const second = projectEmailSpeakerView(parsed, { addressRoles: new Map() })
    expect(second.view_hash).toBe(first.view_hash)
    expect(second.segments_hash).not.toBe(first.segments_hash)
  })
})
