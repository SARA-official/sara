import { describe, expect, it } from 'vitest'

import { ANSWER_CONTRACTS, type AnswerContract } from './answerability'
import { selectEmailReadShape } from './EmailReadAdapter'

/**
 * The coverage proof for retiring `sara.email.retrieval` from the Chat disclosure.
 *
 * Retiring a door is only safe if the replacement opens on every question the old one answered.
 * The legacy card advertises "broad email candidate discovery"; the facade has to cover that and
 * the three contracts the legacy card never served well - the fact/list/verify family that a
 * ranked pool answers with a confident wrong date.
 *
 * This asserts the mapping exhaustively over ANSWER_CONTRACTS rather than over a hand-written
 * list, so adding an eighth contract without deciding its email shape fails here instead of
 * reaching a user as a silent `unserved`.
 */

/** Every contract the model may declare, and the shape the email facade runs for it. */
const EXPECTED_SHAPE: Record<AnswerContract, string | null> = {
  fact: 'email.sender_recency',
  list: 'email.sender_recency',
  verify: 'email.participant_thread_recency',
  research: 'email.ranked_search',
  explain: 'email.ranked_search',
  relationship: 'email.ranked_search',
  // Deliberate, disclosed absence: no counting shape exists for email, and a bounded scan
  // reported as a count is the exact failure this design was built to stop.
  aggregate: null,
}

describe('email facade contract coverage', () => {
  it('decides a shape for every declared answer contract', () => {
    // Exhaustiveness in the direction that matters: the table is keyed by the enum, so a new
    // contract is a compile error here, and a contract whose shape nobody chose is a test failure.
    expect(Object.keys(EXPECTED_SHAPE).sort()).toEqual([...ANSWER_CONTRACTS].sort())
  })

  for (const contract of ANSWER_CONTRACTS) {
    it(`serves ${contract} through ${EXPECTED_SHAPE[contract] ?? 'a disclosed refusal'}`, () => {
      expect(selectEmailReadShape({ answerContract: contract, hasThreadRef: false })).toBe(
        EXPECTED_SHAPE[contract]
      )
    })
  }

  it('covers fact, list and verify - the family the legacy ranked pool answered wrongly', () => {
    // The anchor: "Wann kam die letzte Mail von Nora?" was answered from a pool ordered by term
    // frequency, correct message at rank 89 of 41 examined, 19 days wrong. These three contracts
    // must never reach a ranked shape.
    for (const contract of ['fact', 'list', 'verify'] as const) {
      const shape = selectEmailReadShape({ answerContract: contract, hasThreadRef: false })
      expect(shape).not.toBeNull()
      expect(shape).not.toBe('email.ranked_search')
    }
  })

  it('covers research, explain and relationship - the territory the legacy card claims', () => {
    // The other half of the proof. Demoting the legacy card is only honest if the facade still
    // serves the broad discovery the legacy card exists for.
    for (const contract of ['research', 'explain', 'relationship'] as const) {
      expect(selectEmailReadShape({ answerContract: contract, hasThreadRef: false })).toBe(
        'email.ranked_search'
      )
    }
  })

  it('routes a thread-scoped read to the thread shape regardless of contract family', () => {
    // thread_ref is a stronger selector than the contract: naming one conversation is not a
    // broad search, whichever contract the model declared.
    expect(selectEmailReadShape({ answerContract: 'fact', hasThreadRef: true })).toBe(
      'email.participant_thread_recency'
    )
    expect(selectEmailReadShape({ answerContract: 'list', hasThreadRef: true })).toBe(
      'email.participant_thread_recency'
    )
  })

  it('leaves aggregate unserved rather than approximating a count', () => {
    expect(selectEmailReadShape({ answerContract: 'aggregate', hasThreadRef: false })).toBeNull()
    expect(selectEmailReadShape({ answerContract: 'aggregate', hasThreadRef: true })).toBeNull()
  })
})
