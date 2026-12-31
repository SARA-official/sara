import { describe, expect, it } from 'vitest'
import outlook from '../__fixtures__/mail-thread-177/outlook.json'
import { projectEmailSpeakerView } from '../EmailMessageSpeakerView'
import { segmentEmail } from '../EmailThreadSegmenter'
import { mapEmailAuthorship } from './PreparedAtomicUnitEmailSourceMapping'
import { mapEmailSpeakerAtomicUnitSource } from './EmailSpeakerAtomicUnitSource'

const tenantId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const messageId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const sourceHash = 'c'.repeat(64)
const observedAt = '2026-11-03T08:24:34.000Z'
function storedView(input = outlook.input) {
  const projected = projectEmailSpeakerView(segmentEmail(input), {
    addressRoles: new Map([['alice@work.invalid', 'own']]),
  })
  return {
    ...projected,
    id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
    email_message_id: messageId,
    source_hash: 'raw-speaker-source-hash',
    segments: projected.segments.map((segment, index) => ({
      ...segment,
      id: `eeeeeeee-eeee-4eee-8eee-${String(index).padStart(12, '0')}`,
    })),
  }
}
function map(view = storedView()) {
  return mapEmailSpeakerAtomicUnitSource({
    tenantId,
    messageId,
    sourceProvider: 'imap',
    sourceHash,
    sourceVersion: '17',
    sourceObservedAt: observedAt,
    fromEmail: 'ben@reply.invalid',
    view,
  })
}

describe('speaker-based Atomic Unit source', () => {
  it('keeps all eight Outlook replies as exact-author evidence, preserving foreign quote/signature context without contact leakage', () => {
    const view = storedView()
    const result = map(view)
    const evidence = result.evidenceBases.map((basis) => basis.promptText).join('')
    for (const response of outlook.expectedInlineReplies) expect(evidence).toContain(response)
    for (const quoted of outlook.expectedQuotedText) expect(evidence).not.toContain(quoted)
    expect(
      result.evidenceBases.every(
        (basis) =>
          basis.authorship.sourceActorRef ===
          mapEmailAuthorship(
            {
              source_provider: 'imap',
              from_email_norm: 'ben@reply.invalid',
            },
            tenantId
          ).sourceActorRef
      )
    ).toBe(true)
    for (const basis of result.evidenceBases) {
      expect(basis.coordinateSpace).toBe('speaker_view')
      expect(basis.evidence.kind).toBe('text_span')
      if (basis.evidence.kind !== 'text_span') throw new Error('unexpected field evidence')
      const segment = view.segments.find(
        (segment) => segment.id === basis.evidence.segmentRef.object_id
      )!
      expect(basis.evidence).toMatchObject({
        segmentRef: { object_type: 'email_message_segment' },
        startOffset: 0,
        endOffset: segment.text.length,
        sourceHash,
      })
      expect(basis.promptText).toBe(view.view_text.slice(segment.start_char, segment.end_char))
      expect(basis.sourceVersions[0].sourceVersion).toBe('17')
      expect(basis.observedAt).toBe(observedAt)
    }
    const context = result.referenceOnlySpeakerContext.map((segment) => segment.text).join('')
    for (const quoted of outlook.expectedQuotedText) expect(context).toContain(quoted)
    expect(
      result.referenceOnlySpeakerContext.some(
        (segment) =>
          segment.kind === 'quoted_signature' && segment.authorEmail === 'alice@work.invalid'
      )
    ).toBe(true)
    expect(
      result.referenceOnlySpeakerContext
        .flatMap((segment) => segment.links ?? [])
        .find((link) => link.url.includes('bookwithme'))?.ownerEmail
    ).toBe('ben@reply.invalid')
    expect(
      result.referenceOnlySpeakerContext
        .flatMap((segment) => segment.links ?? [])
        .find((link) => link.url === 'https://work.invalid')?.ownerEmail
    ).toBe('alice@work.invalid')
    expect(result.nativeContactText).toContain('Book a fictional meeting')
    expect(result.nativeContactText).toContain('Ben Example')
    expect(result.nativeContactText).not.toContain('Alice Example')
    expect(result.nativeContactText).not.toContain('https://work.invalid')
    for (const response of outlook.expectedInlineReplies)
      expect(result.nativeContactText).toContain(response)
    // Every complete visible segment remains either evidence or reference-only context.
    expect(
      result.evidenceBases.map((basis) => basis.promptText!.length).reduce((a, b) => a + b, 0) +
        result.referenceOnlySpeakerContext.reduce(
          (count, segment) => count + segment.text.length,
          0
        )
    ).toBe(view.view_text.length)
  })

  it('never promotes uncertain, unknown or quoted text, and keeps UTF16 spans and reliable segment dates', () => {
    const projected = projectEmailSpeakerView(
      segmentEmail({
        bodyText: '😀 Vollständige Antwort.',
        from: { email: 'ben@reply.invalid', name: 'Ben' },
        sentAt: observedAt,
      }),
      { addressRoles: new Map() }
    )
    const view = {
      ...projected,
      id: 'view',
      email_message_id: messageId,
      source_hash: 'raw',
      segments: projected.segments.map((segment) => ({
        ...segment,
        id: 'segment',
        sent_at: '2026-11-02T11:15:00+01:00',
      })),
    }
    const current = map(view)
    expect(current.evidenceBases[0]).toMatchObject({
      observedAt: '2026-11-02T10:15:00.000Z',
      evidence: { startOffset: 0, endOffset: view.view_text.length },
    })
    view.segments[0].sent_at = '2026-11-02T11:15:00'
    expect(map(view).evidenceBases[0].observedAt).toBe(observedAt)
    view.segments[0].confidence = 'low'
    expect(map(view).evidenceBases).toHaveLength(0)
    expect(map(view).referenceOnlySpeakerContext[0].text).toBe(view.view_text)
    expect(map(view).nativeContactText).toBe('')
    view.segments[0].confidence = 'high'
    view.segments[0].quoted = true
    expect(map(view).evidenceBases).toHaveLength(0)
    expect(map(view).nativeContactText).toBe('')
    view.segments[0].quoted = false
    view.segments[0].author.email = 'alice@work.invalid'
    expect(map(view).evidenceBases).toHaveLength(0)
    expect(map(view).referenceOnlySpeakerContext[0].authorEmail).toBe('alice@work.invalid')
    view.segments[0].author.email = null
    expect(map(view).evidenceBases).toHaveLength(0)
  })

  it('refuses corrupt visible text rather than using old flattened source text', () => {
    expect(() => map({ ...storedView(), view_hash: 'wrong' })).toThrow(
      'EMAIL_MESSAGE_SPEAKER_VIEW_INVALID'
    )
  })
})
