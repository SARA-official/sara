import {
  answerDecision,
  blockersFor,
  decisionState,
  validateDecisionRequest,
  type DecisionAnswer,
  type DecisionRequest,
} from '@sara/plugin-contracts'
import { describe, expect, it } from 'vitest'

/**
 * DEV-601's exit proofs: request, options, targets, and blocking validation.
 *
 * The rules under test encode failures that happened rather than preferences, so the tests are
 * written to fail if someone relaxes them for convenience: a one-option decision, a decision that
 * names nothing, and a block with no deadline are each asserted to be refused by name.
 *
 * Gate in `apps/core` for the reason recorded in #867 — the gate registry selects no plugin path.
 */
const T0 = Date.parse('2026-09-08T12:00:00.000Z')
const HOUR = 3_600_000
const LANE = { kind: 'lane', ref: 'lane:sara:plugin-system' } as const
const ITEM = { kind: 'plan_item', ref: 'plan-item:DEV-601.exit' } as const

const request = (overrides: Partial<DecisionRequest> = {}): DecisionRequest => ({
  id: 'decision-1',
  question: 'Who builds the plugin UI host?',
  options: [
    { id: 'a', label: 'This lane builds it', consequence: 'shared tree, one PR' },
    { id: 'b', label: 'The web lane builds it', consequence: 'two PRs that must land together' },
  ],
  targets: [ITEM],
  blocks: [],
  requestedBy: 'sara-plugins',
  requestedAtMs: T0,
  dueAtMs: null,
  ...overrides,
})
const answer = (optionId: string, atMs = T0 + 60_000): DecisionAnswer => ({
  requestId: 'decision-1',
  optionId,
  answeredBy: 'dev-orchestrator',
  answeredAtMs: atMs,
})

describe('decision request validation', () => {
  it('accepts a complete request', () => {
    expect(validateDecisionRequest(request())).toEqual([])
  })

  it('refuses a single option, because that is an announcement', () => {
    expect(
      validateDecisionRequest(request({ options: [{ id: 'a', label: 'Do it' }] }))
    ).toContainEqual(expect.stringContaining('at least two options'))
  })

  it('refuses a request that names no target', () => {
    expect(validateDecisionRequest(request({ targets: [] }))).toContainEqual(
      expect.stringContaining('at least one target')
    )
  })

  it('refuses a blocking request with no due time', () => {
    const issues = validateDecisionRequest(request({ blocks: [LANE], dueAtMs: null }))
    expect(issues).toContainEqual(expect.stringContaining('needs a due time'))
    // With a deadline the same request is fine: the deadline is the whole objection.
    expect(validateDecisionRequest(request({ blocks: [LANE], dueAtMs: T0 + HOUR }))).toEqual([])
  })

  it('refuses a due time that is not after the request, and duplicate or unlabelled options', () => {
    expect(validateDecisionRequest(request({ blocks: [LANE], dueAtMs: T0 }))).toContainEqual(
      expect.stringContaining('after the request')
    )
    expect(
      validateDecisionRequest(
        request({
          options: [
            { id: 'a', label: 'One' },
            { id: 'a', label: 'Two' },
          ],
        })
      )
    ).toContainEqual(expect.stringContaining('unique'))
    expect(
      validateDecisionRequest(
        request({
          options: [
            { id: 'a', label: '  ' },
            { id: 'b', label: 'Two' },
          ],
        })
      )
    ).toContainEqual(expect.stringContaining('label'))
  })

  it('reports every objection at once rather than one at a time', () => {
    const issues = validateDecisionRequest(
      request({
        question: '  ',
        options: [{ id: 'a', label: 'Only' }],
        targets: [],
        blocks: [LANE],
      })
    )
    expect(issues.length).toBeGreaterThanOrEqual(4)
  })
})

describe('answering', () => {
  it('accepts a declared option and refuses one that was never offered', () => {
    expect(answerDecision(request(), null, answer('a'))).toMatchObject({ outcome: 'accepted' })
    expect(answerDecision(request(), null, answer('c'))).toEqual({
      outcome: 'refused',
      reason: 'UNKNOWN_OPTION',
    })
  })

  it('treats a repeated identical answer as unchanged, not as a contradiction', () => {
    const first = answer('a')
    expect(answerDecision(request(), first, answer('a', T0 + 120_000))).toEqual({
      outcome: 'unchanged',
      answer: first,
    })
  })

  it('refuses to overwrite an answer people may already have acted on', () => {
    expect(answerDecision(request(), answer('a'), answer('b'))).toEqual({
      outcome: 'refused',
      reason: 'ALREADY_ANSWERED',
    })
  })
})

describe('state and blockers', () => {
  it('becomes overdue at its due time and answered whenever an answer exists', () => {
    const blocking = request({ blocks: [LANE], dueAtMs: T0 + HOUR })
    expect(decisionState(blocking, null, T0 + HOUR - 1)).toBe('open')
    expect(decisionState(blocking, null, T0 + HOUR)).toBe('overdue')
    expect(decisionState(blocking, answer('a'), T0 + 10 * HOUR)).toBe('answered')
  })

  it('answers why a target is not moving, from the requests rather than from a note', () => {
    const blocking = request({ id: 'decision-1', blocks: [LANE], dueAtMs: T0 + HOUR })
    const other = request({ id: 'decision-2', blocks: [ITEM], dueAtMs: T0 + HOUR })
    const requests = [blocking, other]

    expect(blockersFor(requests, new Map(), LANE).map((entry) => entry.id)).toEqual(['decision-1'])
    expect(blockersFor(requests, new Map(), ITEM).map((entry) => entry.id)).toEqual(['decision-2'])
    // Answered decisions stop blocking; that is the point of recording the answer here.
    expect(blockersFor(requests, new Map([['decision-1', answer('a')]]), LANE)).toEqual([])
    // A target nobody blocks has no blockers — distinct from "we did not look".
    expect(blockersFor(requests, new Map(), { kind: 'host', ref: 'host-9' })).toEqual([])
  })
})
