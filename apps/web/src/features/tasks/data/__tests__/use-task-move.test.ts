/**
 * The two pure halves of the optimistic move: the frame it writes, and the ordering rule that
 * decides whose response is allowed to speak.
 *
 * The sequencer is tested rather than the hook because the rule it encodes — an earlier response
 * never overwrites a later move — is a statement about ordering, and a test that drove it through
 * a query client would prove the plumbing and not the rule.
 */

import { describe, expect, it } from 'vitest'

import { taskItem, taskPage } from '../../model/__tests__/fixtures'
import { toBoardView } from '../../model/board-model'
import { toTaskPageView } from '../../model/read-model'
import {
  TaskMoveRejectedError,
  applyOptimisticMove,
  createTaskMoveSequencer,
  toTaskMoveFailure,
} from '../use-task-move'

const A = '00000000-0000-4000-8000-0000000000a1'
const B = '00000000-0000-4000-8000-0000000000b1'
const C = '00000000-0000-4000-8000-0000000000c1'

function page() {
  return toTaskPageView(
    taskPage([
      taskItem({ id: A, status: 'todo', title: 'a' }),
      taskItem({ id: B, status: 'done', title: 'b' }),
      taskItem({ id: C, status: 'done', title: 'c' }),
    ])
  )
}

describe('applyOptimisticMove', () => {
  it('moves the card into the target lane', () => {
    const moved = applyOptimisticMove(page(), { taskId: A, toStatus: 'done' })
    const board = toBoardView(moved.items, moved.pageInfo)

    expect(board.columns.find((column) => column.status === 'todo')?.items).toHaveLength(0)
    expect(
      board.columns.find((column) => column.status === 'done')?.items.map((item) => item.title)
    ).toStrictEqual(['b', 'c', 'a'])
  })

  it('honours a drop position inside the lane', () => {
    const moved = applyOptimisticMove(page(), { taskId: A, toStatus: 'done', position: 1 })
    const board = toBoardView(moved.items, moved.pageInfo)

    expect(
      board.columns.find((column) => column.status === 'done')?.items.map((item) => item.title)
    ).toStrictEqual(['b', 'a', 'c'])
  })

  it('leaves page_info alone: an optimistic move changes no total', () => {
    const before = page()
    const moved = applyOptimisticMove(before, { taskId: A, toStatus: 'done' })

    expect(moved.pageInfo).toStrictEqual(before.pageInfo)
    expect(moved.items).toHaveLength(3)
  })

  it('is a no-op for a task that is not on the loaded page', () => {
    const before = page()

    expect(applyOptimisticMove(before, { taskId: 'missing', toStatus: 'done' })).toBe(before)
  })
})

describe('move ordering', () => {
  it('lets the last move issued be the one that reconciles', () => {
    const sequencer = createTaskMoveSequencer()

    const first = sequencer.issue(A)
    const second = sequencer.issue(A)

    expect(sequencer.isLatest(A, first)).toBe(false)
    expect(sequencer.isLatest(A, second)).toBe(true)
  })

  it('keeps a per-task counter, so one card’s moves do not silence another’s', () => {
    const sequencer = createTaskMoveSequencer()

    const forA = sequencer.issue(A)
    sequencer.issue(B)
    sequencer.issue(B)

    expect(sequencer.isLatest(A, forA)).toBe(true)
  })
})

describe('failure reporting', () => {
  it('turns a refused item into a printable reason', () => {
    const failure = toTaskMoveFailure(
      new TaskMoveRejectedError({
        taskId: A,
        code: 'TASK_CONFLICT',
        messageKey: 'errors.TASK_CONFLICT',
        params: { title: 'Hosting' },
        retryable: true,
      })
    )

    expect(failure).toStrictEqual({
      code: 'TASK_CONFLICT',
      messageKey: 'errors.TASK_CONFLICT',
      params: { title: 'Hosting' },
      retryable: true,
    })
  })

  it('preserves the canonical artifact-readiness code, formats, and non-retryable disposition', () => {
    const failure = toTaskMoveFailure(
      new TaskMoveRejectedError({
        taskId: A,
        code: 'TASK_ARTIFACT_NOT_READY',
        messageKey: 'errors.TASK_ARTIFACT_NOT_READY',
        params: { missing_formats: 'PDF/PPTX' },
        retryable: false,
      })
    )

    expect(failure).toStrictEqual({
      code: 'TASK_ARTIFACT_NOT_READY',
      messageKey: 'errors.TASK_ARTIFACT_NOT_READY',
      params: { missing_formats: 'PDF/PPTX' },
      retryable: false,
    })
  })

  it('turns a broken transport into one too, so the revert is never silent', () => {
    const failure = toTaskMoveFailure(new Error('offline'))

    expect(failure.messageKey).toBe(`errors.${failure.code}`)
  })
})
