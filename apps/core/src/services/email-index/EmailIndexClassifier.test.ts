import { expect, it } from 'vitest'
import { indexJudgmentInput, isMaxTokensRejection, judgeOversizedMail, parseIndexVerdict, type IndexJudge } from './EmailIndexClassifier'
import type { TypeSafeJudgmentResult } from '../../ai-runtime/adapters/TypeSafeSystemOneAdapter'

const nativeResult: TypeSafeJudgmentResult = {
  model: 'jev-1.14.0',
  replacement: { primary_model: 'jev-1.13.0', selected_model: 'jev-1.14.0', reason: 'PROVIDER_HTTP_ERROR', http_status: 503 },
  answers: {
    kind: { type: 'choice', choice: 'customer_inquiry', confidence: 0.9 },
    direction: { type: 'choice', choice: 'owner_gets_paid', confidence: 0.85 },
    inquiry: { type: 'choice', choice: 'yes', confidence: 0.8 },
    individual: { type: 'noul', noul: 0.73 },
  },
}

it('reads the four typed answers and keeps the selected native model', () => {
  expect(parseIndexVerdict(nativeResult)).toEqual({
    model: 'jev-1.14.0',
    reason: 'customer_inquiry | Jev replacement: jev-1.13.0 to jev-1.14.0',
    kind: 'customer_inquiry',
    deal_direction: 'owner_gets_paid',
    is_inquiry: true,
    inquiry_confidence: 0.8,
    individual: true,
    confidence: 0.9,
  })
})

it('stores confidence in a positive inquiry even when the answer is no', () => {
  const result = parseIndexVerdict({
    ...nativeResult, answers: { ...nativeResult.answers, inquiry: { type: 'choice', choice: 'no', confidence: 0.8 } },
  })
  expect(result.is_inquiry).toBe(false)
  expect(result.inquiry_confidence).toBeCloseTo(0.2)
})

it('rejects missing and malformed judgments', () => {
  expect(() => parseIndexVerdict({ model: 'jev-1.14.0', answers: {} })).toThrow('Invalid Jev mail verdict')
  expect(() => parseIndexVerdict({
    ...nativeResult, answers: { ...nativeResult.answers, direction: { type: 'choice', choice: 'unknown', confidence: 0.9 } },
  })).toThrow('Invalid Jev mail verdict')
})

it('sends one complete stored message with all four questions and no structured identifiers', () => {
  const body = 'Test evidence. '.repeat(2_000)
  const input = indexJudgmentInput({
    id: 'TEST-message-id', source_hash: 'TEST-source-hash', sender_kind: 'unknown',
    sender: 'sender@example.test', sender_name: 'TEST sender identity', owner_address: 'owner@example.test',
    subject: 'TEST subject', body_head: body, body_source: 'body_clean_text', body_source_chars: body.length,
    message_at: null, recipient_count: 1, has_attachments: false, has_list_id: false, is_auto_generated: false,
  })
  expect(Object.keys(input.questions)).toEqual(['kind', 'direction', 'inquiry', 'individual'])
  expect(input.questions.kind).toMatchObject({ criteria: { customer_inquiry: expect.any(String), scam_phishing: expect.any(String) } })
  expect(input.state).toMatchObject({ mail: { body_text: body, body_coverage: { input_truncated: false } } })
  expect(JSON.stringify(input.state)).not.toMatch(/TEST-message-id|TEST-source-hash|example\.test|TEST sender identity/)
})

it('preserves every part of an oversized body and records the provider rejection', async () => {
  const body = 'Test evidence. '.repeat(4_000)
  const parts: string[] = []
  const judge: IndexJudge = async (_scope, part) => {
    if (part.body_head.length > 18_000) {
      throw Object.assign(new Error('Too large'), { httpStatus: 400, providerDetail: { message: 'HTTP 400: max_tokens_exceeded' } })
    }
    parts.push(part.body_head)
    expect(part.body_part?.full_length_utf16).toBe(body.length)
    return parseIndexVerdict(nativeResult)
  }
  const result = await judgeOversizedMail(judge, { tenantId: 'tenant', userId: 'owner' }, {
    id: 'TEST', source_hash: 'TEST-hash', sender_kind: 'unknown', sender: null, sender_name: null, subject: 'TEST',
    body_head: body, body_source: 'body_clean_text', body_source_chars: body.length, message_at: null,
    owner_address: null, recipient_count: 1, has_attachments: false, has_list_id: false, is_auto_generated: false,
  })
  expect(parts.join('')).toBe(body)
  expect(result.reason).toContain(`body judged in ${parts.length} parts after max_tokens_exceeded`)
  expect(isMaxTokensRejection({ httpStatus: 429, providerDetail: { message: 'HTTP 400: max_tokens_exceeded' } })).toBe(false)
})
