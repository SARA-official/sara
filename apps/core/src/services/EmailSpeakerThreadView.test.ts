import { describe, expect, it } from 'vitest'
import { segmentEmail } from './EmailThreadSegmenter'
import { projectEmailSpeakerView } from './EmailMessageSpeakerView'
import {
  renderEmailSpeakerDetail,
  renderEmailSpeakerThread,
  type EmailSpeakerMessage,
} from './EmailSpeakerThreadView'
import outlook from './__fixtures__/mail-thread-177/outlook.json'

const alice = { email: 'alice@work.invalid', name: 'Alice Own' }
const ben = { email: 'ben@reply.invalid', name: 'Ben Reply' }
const roles = new Map<string, 'own' | 'test_sender'>([[alice.email, 'own']])
const message = (id: string, bodyText: string, from = alice): EmailSpeakerMessage => ({
  id,
  from,
  sent_at: '2026-11-04T08:00:00Z',
  view: projectEmailSpeakerView(segmentEmail({ bodyText, from }), { addressRoles: roles }),
})

describe('shared Format F speaker view', () => {
  it('retains all eight complete synthetic inline answers, preceding questions and owned booking links', () => {
    const current: EmailSpeakerMessage = {
      id: 'reply',
      from: ben,
      view: projectEmailSpeakerView(segmentEmail(outlook.input), { addressRoles: roles }),
    }
    const rendered = renderEmailSpeakerThread([current])
    const text = rendered.messages[0].speaker_text
    for (const answer of outlook.expectedInlineReplies) expect(text).toContain(answer)
    for (const question of outlook.expectedQuotedText) expect(text).toContain(question)
    expect(text).toContain('-> ' + outlook.input.from.name + ' (inline reply):')
    expect(
      rendered.participants
        .find((p) => p.email === ben.email)
        ?.links.some((l) => l.kind === 'booking')
    ).toBe(true)
    expect(rendered.participants.find((p) => p.email === alice.email)?.role).toBe('me')
    expect(rendered.messages[0].segments.every((s) => !('text' in s))).toBe(true)
  })

  it('replaces unchanged quotes only when the original is in this authorized read', () => {
    const original = message(
      'original',
      'An entire original paragraph with a precise final assertion.'
    )
    const reply: EmailSpeakerMessage = {
      id: 'reply',
      from: ben,
      view: projectEmailSpeakerView(
        segmentEmail({
          from: ben,
          bodyText:
            'My answer.\nFrom: Alice <alice@work.invalid>\nAn entire original paragraph with a precise final assertion.',
          originals: [{ id: original.id, author: alice, bodyText: original.view.view_text }],
        }),
        { addressRoles: roles }
      ),
    }
    const together = renderEmailSpeakerThread([original, reply])
    expect(together.messages[1].speaker_text).toContain('same text #1')
    expect(together.messages[1].speaker_text).not.toContain('An entire original paragraph')
    expect(together.messages[0].id).toBe(original.id)
    const alone = renderEmailSpeakerThread([reply])
    expect(alone.messages[0].speaker_text).toContain(
      'An entire original paragraph with a precise final assertion.'
    )
    expect(alone.messages[0].speaker_text).not.toContain('email_message:original')
    expect(alone.messages[0].speaker_text).not.toContain('same text #1')
  })

  it('keeps long own text and distinct history tails without prefix hashes or truncation', () => {
    const long = '😀 ' + 'A complete substantive sentence. '.repeat(200)
    const first = message('first', long, ben)
    const second = message(
      'second',
      'From: Alice <alice@work.invalid>\n' + long + 'UNIQUE TAIL ONE',
      ben
    )
    const third = message(
      'third',
      'From: Alice <alice@work.invalid>\n' + long + 'UNIQUE TAIL TWO',
      ben
    )
    const rendered = renderEmailSpeakerThread([first, second, third])
    expect(rendered.messages[0].speaker_text).toContain(long.trim())
    expect(rendered.messages[1].speaker_text).toContain(long + 'UNIQUE TAIL ONE')
    expect(rendered.messages[2].speaker_text).toContain(long + 'UNIQUE TAIL TWO')
  })

  it('uses the richest complete signature and retains every owner link and every signature variant in detail', () => {
    const rich = message(
      'rich',
      'My answer.\nRegards\nAlice Own\nExample Company\nhttps://company.invalid\nhttps://profile.invalid'
    )
    const short = message('short', 'A later answer.\nLG\nA.\nhttps://new.invalid')
    const other = message('other', 'Their answer.\nBest,\nBen\nhttps://company.invalid', ben)
    const rendered = renderEmailSpeakerThread([rich, short, other])
    const own = rendered.participants.find((p) => p.email === alice.email)!
    expect(own.signature?.selection).toBe('richest')
    expect(renderEmailSpeakerDetail(rich)).toContain('Example Company')
    expect(own.links.map((l) => l.url)).toEqual(
      expect.arrayContaining([
        'https://company.invalid',
        'https://profile.invalid',
        'https://new.invalid',
      ])
    )
    expect(
      rendered.participants
        .find((p) => p.email === ben.email)
        ?.links.some((link) => link.url === 'https://company.invalid')
    ).toBe(true)
    expect(renderEmailSpeakerDetail(short)).toContain('LG\nA.\nhttps://new.invalid')
    expect(rendered.messages[1].speaker_text).toContain('variants in this message detail')
    expect(rendered.state).toContain('open points: not assessed')
    expect(rendered.state).toContain('Ben Reply')
  })

  it('keeps modified quotes visible even if the unchanged original is present', () => {
    const original = message(
      'original',
      'The first distinctive paragraph is here. The second distinctive paragraph stays intact.'
    )
    const current: EmailSpeakerMessage = {
      id: 'edited',
      from: ben,
      view: projectEmailSpeakerView(
        segmentEmail({
          from: ben,
          bodyText:
            'From: Alice <alice@work.invalid>\nThe first distinctive paragraph is changed. The second distinctive paragraph stays intact.',
          originals: [{ id: 'original', author: alice, bodyText: original.view.view_text }],
        }),
        { addressRoles: roles }
      ),
    }
    expect(renderEmailSpeakerDetail(current)).toContain('changed.')
    expect(renderEmailSpeakerThread([original, current]).messages[1].speaker_text).toContain(
      'changed.'
    )
  })
  it('keeps every display coordinate contiguous and all original detail metadata reachable', () => {
    const current: EmailSpeakerMessage = {
      id: 'reply',
      from: ben,
      view: projectEmailSpeakerView(segmentEmail(outlook.input), { addressRoles: roles }),
    }
    const result = renderEmailSpeakerThread([current])
    let end = 0
    for (const segment of result.messages[0].segments) {
      expect(segment[2]).toBeGreaterThanOrEqual(end)
      expect(result.participants.some((p) => p.ref === segment[1])).toBe(true)
      end = segment[3]
    }
    expect(end).toBeLessThanOrEqual(current.view.view_text.length)
    const reconstructed = result.messages[0].segments
      .map((segment) => current.view.view_text.slice(segment[2], segment[3]))
      .join('')
    expect(reconstructed).toBe(
      current.view.segments
        .filter((segment) => segment.kind === 'own_text' || segment.kind === 'inline_reply')
        .map((segment) => segment.text)
        .join('')
    )
    expect(result.segment_encoding.selection).toContain('complete detail segments')
  })
})
