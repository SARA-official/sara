import { createHash } from 'node:crypto'

import { describe, expect, it } from 'vitest'

import { governedEmailAtomicUnitContextInternals } from './KyselyGovernedEmailAtomicUnitContextRepository'
import { segmentEmail } from '../EmailThreadSegmenter'
import { projectEmailSpeakerView } from '../EmailMessageSpeakerView'

const MESSAGE_ID = '11111111-1111-4111-8111-111111111111'
const MESSAGE_REF_ID = '22222222-2222-4222-8222-222222222222'
const THREAD_ID = '33333333-3333-4333-8333-333333333333'
const SOURCE_HASH = 'a'.repeat(64)
const THREAD_HASH = 'b'.repeat(64)

describe('governed email speaker-view evidence', () => {
  function speaker() {
    const view = projectEmailSpeakerView(
      segmentEmail({
        bodyText: 'Hello 😀. Please send the figures.',
        from: { email: 'ben@reply.invalid', name: 'Ben Fiction' },
      }),
      { addressRoles: new Map() }
    )
    const segments = view.segments.map((s, index) => ({
      ...s,
      id: `11111111-1111-4111-8111-${String(index + 1).padStart(12, '0')}`,
    }))
    return {
      messageId: MESSAGE_ID,
      view: {
        ...view,
        id: MESSAGE_REF_ID,
        source_hash: SOURCE_HASH,
        email_message_id: MESSAGE_ID,
        segments,
      },
      segment: segments[0],
    }
  }
  function locator(context = speaker()) {
    return {
      type: 'text_span' as const,
      segment_ref: {
        tenant_id: MESSAGE_ID,
        object_type: 'email_message_segment' as const,
        object_id: context.segment.id,
      },
      start_offset: 0,
      end_offset: context.segment.text.length,
    }
  }
  it('accepts UTF16 coordinates bound to the exact parent view and segment', () => {
    const current = speaker()
    expect(current.segment.text.length).toBeGreaterThan([...current.segment.text].length)
    expect(
      governedEmailAtomicUnitContextInternals.speakerSpanIsCurrent(current, locator(current))
    ).toBe(true)
    expect(
      governedEmailAtomicUnitContextInternals.speakerSpanIsCurrent(current, {
        ...locator(current),
        end_offset: current.segment.text.length + 1,
      })
    ).toBe(false)
    expect(
      governedEmailAtomicUnitContextInternals.speakerSpanIsCurrent(
        { ...current, view: { ...current.view, view_hash: '0'.repeat(64) } },
        locator(current)
      )
    ).toBe(false)
    expect(
      governedEmailAtomicUnitContextInternals.speakerSpanIsCurrent(current, {
        ...locator(current),
        segment_ref: { ...locator(current).segment_ref, object_id: THREAD_ID },
      })
    ).toBe(false)
  })
  it('never makes quotations, signatures or low-confidence text into an authored proof', () => {
    for (const kind of [
      'quoted',
      'unattributed_quote',
      'signature',
      'quoted_signature',
      'quote_header',
      'system_banner',
    ] as const) {
      const current = speaker()
      const segment = { ...current.segment, kind }
      expect(
        governedEmailAtomicUnitContextInternals.speakerSpanIsCurrent(
          { ...current, segment, view: { ...current.view, segments: [segment] } },
          locator(current)
        )
      ).toBe(false)
    }
    const current = speaker()
    const segment = { ...current.segment, confidence: 'low' as const }
    expect(
      governedEmailAtomicUnitContextInternals.speakerSpanIsCurrent(
        { ...current, segment, view: { ...current.view, segments: [segment] } },
        locator(current)
      )
    ).toBe(false)
  })
  it('retains a historical authored span across harmless segment boundary changes', () => {
    const current = speaker()
    const fresh = segmentEmail({
      bodyText: current.view.view_text,
      from: current.segment.author,
    }).segments
    const [whole] = fresh
    const middle = Math.floor(whole.source_end / 2)
    const split = [
      { ...whole, source_end: middle },
      { ...whole, source_start: middle },
    ]
    expect(
      governedEmailAtomicUnitContextInternals.speakerAttributionIsCurrent(current.segment, split)
    ).toBe(true)
    expect(
      governedEmailAtomicUnitContextInternals.speakerAttributionIsCurrent(current.segment, [
        { ...whole, source_end: middle - 1 },
        { ...whole, source_start: middle },
      ])
    ).toBe(false)
  })
  it('withdraws a pinned attribution when a late original establishes another author', () => {
    const current = speaker()
    const fresh = segmentEmail({
      bodyText: current.view.view_text,
      from: current.segment.author,
    }).segments
    expect(
      governedEmailAtomicUnitContextInternals.speakerAttributionIsCurrent(
        current.segment,
        fresh.map((s) => ({
          ...s,
          kind: 'quoted' as const,
          quoted: true,
          author: { email: 'alice@work.invalid', name: 'Alice Fiction' },
        }))
      )
    ).toBe(false)
    expect(
      governedEmailAtomicUnitContextInternals.speakerAttributionIsCurrent(
        current.segment,
        fresh.map((s) => ({ ...s, confidence: 'low' as const }))
      )
    ).toBe(false)
  })
  it('binds unchanged text to its attribution metadata, not just its text hash', () => {
    const current = speaker().segment
    const original = governedEmailAtomicUnitContextInternals.speakerAttributionHash(current)
    expect(
      governedEmailAtomicUnitContextInternals.speakerAttributionHash({
        ...current,
        author: { ...current.author, email: 'someone@else.invalid' },
      })
    ).not.toBe(original)
    expect(
      governedEmailAtomicUnitContextInternals.speakerAttributionHash({ ...current, kind: 'quoted' })
    ).not.toBe(original)
  })
  it('rejects a policy snapshot that names speaker coordinates without generation pins', () => {
    expect(
      governedEmailAtomicUnitContextInternals.parsePolicySnapshot({
        schema: 'sara.email-atomic-unit-source-policy.v1',
        kind: 'current_speaker_view_span',
        email_source_object_ref_id: MESSAGE_REF_ID,
        email_source_object_type: 'email_message',
        email_source_object_id: MESSAGE_ID,
        email_source_version: '1',
        email_source_hash: SOURCE_HASH,
        admission_policy_revision: '1',
        admission_policy_hash: SOURCE_HASH,
        object_ref_id: MESSAGE_REF_ID,
        message_object_ref_id: MESSAGE_REF_ID,
        message_object_id: MESSAGE_ID,
        message_source_version: '1',
        message_source_hash: SOURCE_HASH,
        thread_object_id: THREAD_ID,
        body_hash: SOURCE_HASH,
        segment_id: MESSAGE_REF_ID,
        segment_text_hash: SOURCE_HASH,
        segment_start_char: 0,
        segment_end_char: 10,
        locator_start_offset: 0,
        locator_end_offset: 10,
      })
    ).toBeNull()
  })
})

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

function message() {
  return {
    messageId: MESSAGE_ID,
    threadId: THREAD_ID,
    objectRefId: MESSAGE_REF_ID,
    sourceVersion: '7',
    sourceHash: SOURCE_HASH,
    updatedAt: new Date('2026-08-14T08:00:00.000Z'),
    visibilityScope: 'tenant',
    deleted: false,
    noAiUsage: false,
    subject: 'Project update',
    bodyCleanText: '  first line\n\tsecond  line  ',
    bodyHash: sha256('  first line\n\tsecond  line  '),
  }
}

describe('governed email current clean-text context', () => {
  it('accepts exact clean-body coordinates without normalizing whitespace', () => {
    const body = message().bodyCleanText
    const text = body.slice(2, 13)
    const segment = {
      text,
      text_hash: sha256(text),
      start_char: 2,
      end_char: 13,
    }
    expect(
      governedEmailAtomicUnitContextInternals.cleanSpanIsCurrent(body, sha256(body), segment, {
        type: 'text_span',
        segment_ref: {
          tenant_id: MESSAGE_ID,
          object_type: 'source_text_segment',
          object_id: MESSAGE_REF_ID,
        },
        start_offset: 0,
        end_offset: text.length,
      })
    ).toBe(true)
  })

  type StaleOverrides = {
    bodyHash?: string
    textHash?: string
    startChar?: number
    endChar?: number
    locatorStart?: number
    locatorEnd?: number
  }

  it.each<[string, StaleOverrides]>([
    ['body hash', { bodyHash: 'f'.repeat(64) }],
    ['segment hash', { textHash: 'f'.repeat(64) }],
    ['absolute start', { startChar: 1 }],
    ['absolute end', { endChar: 14 }],
    ['relative start', { locatorStart: -1 }],
    ['relative end', { locatorEnd: 99 }],
  ])('fails closed when the %s is stale', (_name, overrides) => {
    const body = message().bodyCleanText
    const text = body.slice(2, 13)
    expect(
      governedEmailAtomicUnitContextInternals.cleanSpanIsCurrent(
        body,
        overrides.bodyHash ?? sha256(body),
        {
          text,
          text_hash: overrides.textHash ?? sha256(text),
          start_char: overrides.startChar ?? 2,
          end_char: overrides.endChar ?? 13,
        },
        {
          type: 'text_span',
          segment_ref: {
            tenant_id: MESSAGE_ID,
            object_type: 'source_text_segment',
            object_id: MESSAGE_REF_ID,
          },
          start_offset: overrides.locatorStart ?? 0,
          end_offset: overrides.locatorEnd ?? text.length,
        }
      )
    ).toBe(false)
  })

  it('binds a message source to the exact message claim and thread', () => {
    const current = message()
    const claim = {
      sourceObjectId: MESSAGE_ID,
      objectRefId: MESSAGE_REF_ID,
      threadObjectId: THREAD_ID,
      sourceVersion: '7',
      sourceHash: SOURCE_HASH,
    }
    expect(governedEmailAtomicUnitContextInternals.messageMatchesClaim(current, claim)).toBe(true)
    expect(
      governedEmailAtomicUnitContextInternals.messageMatchesClaim(current, {
        ...claim,
        threadObjectId: '44444444-4444-4444-8444-444444444444',
      })
    ).toBe(false)
  })

  it('requires both the current thread generation and exact member identity', () => {
    const current = message()
    const exact = {
      sourceHash: THREAD_HASH,
      sourceVersion: '3',
      generation: {
        orderedMessages: [
          {
            messageObjectId: MESSAGE_ID,
            messageObjectRefId: MESSAGE_REF_ID,
            sourceVersion: '7',
            sourceHash: SOURCE_HASH,
          },
        ],
      },
    }
    const expected = { sourceHash: THREAD_HASH, sourceVersion: '3' }
    expect(
      governedEmailAtomicUnitContextInternals.threadGenerationContainsMessage(
        exact,
        expected,
        current
      )
    ).toBe(true)
    expect(
      governedEmailAtomicUnitContextInternals.threadGenerationContainsMessage(
        { ...exact, sourceHash: 'c'.repeat(64) },
        expected,
        current
      )
    ).toBe(false)
    expect(
      governedEmailAtomicUnitContextInternals.threadGenerationContainsMessage(
        { ...exact, generation: { orderedMessages: [] } },
        expected,
        current
      )
    ).toBe(false)
  })
})
