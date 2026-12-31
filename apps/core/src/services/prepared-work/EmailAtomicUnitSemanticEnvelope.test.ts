import { describe, expect, it } from 'vitest'

import {
  EmailAtomicUnitSemanticEnvelopeSchema,
  EmailMessageAssessmentSchema,
  emailAtomicUnitSchemaRepairFeedback,
  parseEmailAtomicUnitSemanticEnvelope,
} from './EmailAtomicUnitSemanticEnvelope'

const workState = {
  basis_index: 0,
  category: 'decision',
  label_key: 'email.confirmed_decision',
  summary: 'Proceed with the bounded plan.',
  attribution: 'sender_explicit',
  subject_selection: { kind: 'unresolved' },
  confidence: 0.9,
}

const contactAttribute = {
  basis_index: 0,
  category: 'person_attribute',
  label_key: 'person.attribute',
  summary: "Nora' cat is called Minka.",
  attribution: 'sender_explicit',
  subject_selection: { kind: 'unresolved' },
  confidence: 0.85,
}

const valid = {
  abstain: false,
  abstention_reason: null,
  proposals: [workState],
}

describe('EmailAtomicUnitSemanticEnvelope', () => {
  it('returns only schema codes and coordinates for repair, without values or unknown property names', () => {
    const hints = emailAtomicUnitSchemaRepairFeedback(JSON.stringify({
      ...valid,
      proposals: [{ ...workState, summary: 123, label_key: 'secret-invalid-label' }],
      'secret-extra-key': 'secret-extra-value',
    }))
    expect(hints).toEqual(expect.arrayContaining([
      { code: 'invalid_type', path: ['proposals', 0, 'summary'] },
      { code: 'invalid_value', path: ['proposals', 0, 'label_key'] },
      { code: 'unrecognized_keys', path: [] },
    ]))
    expect(JSON.stringify(hints)).not.toContain('secret')
    expect(emailAtomicUnitSchemaRepairFeedback('{secret-invalid-json')).toEqual([
      { code: 'invalid_json', path: [] },
    ])
  })

  it('bounds only overlong assessment reasons and preserves complete words', () => {
    const assessment = { important: false, urgent: false, needs_decision: false,
      decision_question: null, due_at: null }
    const parse = (reason: string) => EmailMessageAssessmentSchema.parse({ ...assessment, reason }).reason
    expect(parse('a'.repeat(160))).toBe('a'.repeat(160))
    expect(parse('a'.repeat(159) + ' more words')).toBe('a'.repeat(159) + '…')
    expect(parse('a'.repeat(150) + ' incomplete-word')).toBe('a'.repeat(150) + '…')
    expect(parse('a'.repeat(175))).toBe('…')
    expect(EmailMessageAssessmentSchema.safeParse({ ...assessment, reason: 'valid', urgent: 'true' }).success).toBe(false)
  })

  it('accepts the strict bounded proposal shape', () => {
    expect(
      parseEmailAtomicUnitSemanticEnvelope(valid, { basisCount: 1, participantCount: 1 })
    ).toMatchObject({ ok: true })
  })

  it('keeps string statements and unwraps non-empty object text verbatim', () => {
    const statement = 'The statement is outside the registered ontology.'
    const wrappedText = '  Keep the provider text exactly.  '
    const parsed = EmailAtomicUnitSemanticEnvelopeSchema.parse({
      ...valid,
      proposals: [],
      unsupported_statements: [
        statement,
        { basis_index: 3, text: wrappedText },
      ],
    })

    expect(parsed.unsupported_statements).toEqual([statement, wrappedText])
  })

  it('accepts nine independent facts and indexes beyond former fixed ceilings', () => {
    const proposals = Array.from({ length: 9 }, (_, index) => ({
      ...workState,
      summary: `Independent decision ${index}`,
      basis_index: 64 + index,
      subject_selection: { kind: 'plausible', candidate_indexes: [40] },
    }))
    expect(
      parseEmailAtomicUnitSemanticEnvelope(
        { ...valid, proposals },
        {
          basisCount: 73,
          participantCount: 41,
        }
      )
    ).toMatchObject({ ok: true, envelope: { proposals } })
    expect(
      parseEmailAtomicUnitSemanticEnvelope(
        { ...valid, proposals },
        {
          basisCount: 72,
          participantCount: 41,
        }
      )
    ).toEqual({ ok: false, code: 'EMAIL_EXTRACTION_BASIS_INDEX_INVALID' })
    expect(
      parseEmailAtomicUnitSemanticEnvelope(
        { ...valid, proposals },
        {
          basisCount: 73,
          participantCount: 40,
        }
      )
    ).toEqual({ ok: false, code: 'EMAIL_EXTRACTION_CONTACT_SELECTION_INVALID' })
  })

  it.each([{}, { contact_fields: [], unsupported_statements: [] }])(
    'normalizes empty proposals without abstention and preserves assessment/payment fact (%j)',
    (sideFields) => {
      const input = {
        ...valid,
        proposals: [],
        ...sideFields,
        assessment: { important: false, urgent: false, reason: 'No action needed.',
          needs_decision: false, decision_question: null, due_at: null },
        payment_fact: { kind: 'payment_received', amount_minor: 100, currency: 'EUR',
          due_at: null, counterparty: 'TEST-Absender', reference: 'TEST 1.28' },
      }
      expect(parseEmailAtomicUnitSemanticEnvelope(input, {
        basisCount: 1, participantCount: 1, sourceFamily: 'email_message',
      })).toEqual({
        ok: true,
        envelope: { ...input, abstain: true,
          abstention_reason: 'EMAIL_EXTRACTION_NO_ELIGIBLE_STATEMENT' },
      })
      expect(EmailAtomicUnitSemanticEnvelopeSchema.safeParse(input).success).toBe(true)
      expect(input.abstain).toBe(false)
    }
  )

  it.each([
    { contact_fields: [{ field: 'phone', value: 'TEST' }] },
    { unsupported_statements: ['A statement outside the ontology.'] },
  ])('keeps empty proposals with contact or unsupported statements non-abstaining (%j)', (sideFields) => {
    const input = { ...valid, proposals: [], ...sideFields }
    expect(parseEmailAtomicUnitSemanticEnvelope(input, {
      basisCount: 1, participantCount: 1, sourceFamily: 'email_message',
    })).toEqual({ ok: true, envelope: input })
  })

  it('accepts a work state and person knowledge from the same envelope', () => {
    const mixed = {
      ...valid,
      proposals: [
        workState,
        contactAttribute,
        {
          ...contactAttribute,
          category: 'person_biography_event',
          label_key: 'person.biography_event',
          summary: 'Nora was on vacation in Norway in August 2026.',
        },
      ],
    }
    const parsed = parseEmailAtomicUnitSemanticEnvelope(mixed, {
      basisCount: 1,
      participantCount: 1,
    })
    expect(parsed).toMatchObject({ ok: true })
    if (parsed.ok) expect(parsed.envelope.proposals).toHaveLength(3)
  })

  it('accepts a resolved whole-day validity window', () => {
    const timed = {
      ...valid,
      proposals: [{ ...workState, valid_from: '2026-03-16', valid_until: '2026-03-16' }],
    }
    expect(EmailAtomicUnitSemanticEnvelopeSchema.safeParse(timed).success).toBe(true)
  })

  it.each([
    ['valid_until', { valid_from: '2026-03-16', valid_until: null }, { valid_from: '2026-03-16' }],
    ['valid_from', { valid_from: null, valid_until: '2026-03-16' }, { valid_until: '2026-03-16' }],
    ['both validity dates', { valid_from: null, valid_until: null }, {}],
  ])('omits null %s from the parsed proposal', (_name, inputDates, expectedDates) => {
    const parsed = parseEmailAtomicUnitSemanticEnvelope(
      { ...valid, proposals: [{ ...workState, ...inputDates }] },
      { basisCount: 1, participantCount: 1, sourceFamily: 'email_message' }
    )

    expect(parsed).toStrictEqual({
      ok: true,
      envelope: { ...valid, proposals: [{ ...workState, ...expectedDates }] },
    })
  })

  it('accepts thread selection only for person knowledge', () => {
    const contactAboutThirdParty = {
      ...valid,
      proposals: [{ ...contactAttribute, subject_selection: { kind: 'thread' } }],
    }
    expect(EmailAtomicUnitSemanticEnvelopeSchema.safeParse(contactAboutThirdParty).success).toBe(
      true
    )
    const workStateOnThread = {
      ...valid,
      proposals: [{ ...workState, subject_selection: { kind: 'thread' } }],
    }
    expect(EmailAtomicUnitSemanticEnvelopeSchema.safeParse(workStateOnThread).success).toBe(false)
  })

  it.each([
    ['unknown field', { ...valid, tenant_id: 'forbidden' }],
    ['label/category mismatch', { ...valid, proposals: [{ ...workState, category: 'risk' }] }],
    [
      'person label under work category',
      { ...valid, proposals: [{ ...contactAttribute, category: 'decision' }] },
    ],
    ['confidence out of range', { ...valid, proposals: [{ ...workState, confidence: 2 }] }],
    [
      'proposal while abstaining',
      { ...valid, abstain: true, abstention_reason: 'MODEL_ABSTAINED' },
    ],
    ['missing abstention reason', { ...valid, abstain: true, proposals: [] }],
    ['reason while proposing', { ...valid, abstention_reason: 'MODEL_ABSTAINED' }],
    ['missing proposals', { abstain: false, abstention_reason: null }],
    ['non-array proposals', { ...valid, proposals: {} }],
    ['null proposals', { ...valid, proposals: null }],
    ['unsupported statement is null', { ...valid, unsupported_statements: null }],
    ['unsupported statement is a number', { ...valid, unsupported_statements: 1 }],
    ['unsupported statement is a string', { ...valid, unsupported_statements: 'text' }],
    ['unsupported statement is an object', { ...valid, unsupported_statements: {} }],
    ['unsupported statement item is an array', { ...valid, unsupported_statements: [[]] }],
    ['unsupported statement item is null', { ...valid, unsupported_statements: [null] }],
    ['unsupported statement item is a number', { ...valid, unsupported_statements: [1] }],
    ['unsupported object has no text', { ...valid, unsupported_statements: [{}] }],
    ['unsupported object text is empty', { ...valid, unsupported_statements: [{ text: '' }] }],
    ['unsupported string is empty', { ...valid, unsupported_statements: [''] }],
    ['unsupported string is whitespace', { ...valid, unsupported_statements: ['   '] }],
    [
      'unsupported object text is whitespace',
      { ...valid, unsupported_statements: [{ basis_index: 0, text: '   ' }] },
    ],
    ['unsupported object text is not a string', { ...valid, unsupported_statements: [{ text: 1 }] }],
    ['unsupported object text is null', { ...valid, unsupported_statements: [{ text: null }] }],
    [
      'invalid unsupported item in mixed array',
      { ...valid, unsupported_statements: ['valid string', { text: '  ' }] },
    ],
    [
      'inverted validity window',
      {
        ...valid,
        proposals: [{ ...workState, valid_from: '2026-03-17', valid_until: '2026-03-16' }],
      },
    ],
    [
      'non-date validity value',
      { ...valid, proposals: [{ ...workState, valid_until: 'next Monday' }] },
    ],
  ])('rejects %s', (_name, value) => {
    expect(EmailAtomicUnitSemanticEnvelopeSchema.safeParse(value).success).toBe(false)
  })

  it('returns content-safe bounds failures for model-selected indexes', () => {
    expect(
      parseEmailAtomicUnitSemanticEnvelope(
        { ...valid, proposals: [workState, { ...contactAttribute, basis_index: 1 }] },
        { basisCount: 1, participantCount: 1 }
      )
    ).toEqual({ ok: false, code: 'EMAIL_EXTRACTION_BASIS_INDEX_INVALID' })
    const selected = {
      ...valid,
      proposals: [
        { ...workState, subject_selection: { kind: 'plausible', candidate_indexes: [1] } },
      ],
    }
    expect(
      parseEmailAtomicUnitSemanticEnvelope(selected, { basisCount: 1, participantCount: 1 })
    ).toEqual({ ok: false, code: 'EMAIL_EXTRACTION_CONTACT_SELECTION_INVALID' })
  })
})


it('normalizes known mail-model slips without admitting thread selection to work-state labels', () => {
  const parsed = parseEmailAtomicUnitSemanticEnvelope({ ...valid, proposals: [
    { ...workState, subject_selection: { kind: 'thread', subject_name: 'Franz' } },
    { ...contactAttribute, category: 'biography_event', label_key: 'person.biography_event' },
  ] }, { basisCount: 1, participantCount: 1, sourceFamily: 'email_message' })
  expect(parsed).toMatchObject({ ok: true, envelope: { proposals: [
    { subject_selection: { kind: 'unresolved' } }, { category: 'person_biography_event' },
  ] } })
  expect(parseEmailAtomicUnitSemanticEnvelope({ ...valid, proposals: [{ ...workState, subject_selection: { kind: 'thread' } }] },
    { basisCount: 1, participantCount: 1, sourceFamily: 'email_thread' }).ok).toBe(false)
})
