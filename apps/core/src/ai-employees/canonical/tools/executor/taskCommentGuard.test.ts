import { describe, expect, it } from 'vitest'
import { assertTaskCommentCreated } from './taskTools'

/**
 * P03 / B8 — the retired native task decision loop raised `MISSING_ENTITY` when a
 * comment-producing tool completed without a resolvable comment. The canonical task scope keeps
 * that contract: a comment tool must never report success when no comment row exists.
 */
describe('assertTaskCommentCreated (P03/B8)', () => {
  it('returns the comment id when one was created', () => {
    expect(
      assertTaskCommentCreated('task_comment_create', 'a5b0e1a2-0000-4000-8000-000000000000')
    ).toBe('a5b0e1a2-0000-4000-8000-000000000000')
  })

  for (const [label, value] of [
    ['null', null],
    ['undefined', undefined],
    ['an empty string', ''],
    ['whitespace', '   '],
    ['a non-string', 42],
  ] as Array<[string, unknown]>) {
    it(`fails hard when the comment id is ${label}`, () => {
      expect(() => assertTaskCommentCreated('person_question_ask', value)).toThrowError(
        /MISSING_ENTITY/
      )
    })
  }

  it('reports a non-planner-retryable execution error naming the tool', () => {
    let message = ''
    try {
      assertTaskCommentCreated('task_wait', null)
    } catch (error) {
      message = error instanceof Error ? error.message : String(error)
    }
    expect(message).toContain('EXECUTION_ERROR')
    expect(message).toContain('task_wait')
    expect(message).toContain('"planner_retryable": false')
  })
})
