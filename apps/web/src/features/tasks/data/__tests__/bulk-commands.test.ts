/**
 * The five scenarios 6B.3 requires, plus the two that are easy to get wrong.
 *
 * All-fail is the one worth reading twice: the request succeeded and the operations did not, so it
 * is an outcome and not a route-level error. The screen keeps showing the list.
 */

import { describe, expect, it } from 'vitest'

import type { TaskBulkCommandResponse } from '@sara/contracts'

import {
  EMPTY_TASK_BULK_OUTCOME,
  TASK_BULK_COMMAND_KINDS,
  hasRetryableFailure,
  retryableFailureIds,
  taskBulkOutcomeMessageKey,
  taskBulkOutcomeValues,
  toTaskBulkOutcome,
  type TaskBulkCommandKind,
} from '../bulk-commands'

function response(
  results: TaskBulkCommandResponse['results'],
  summary?: Partial<TaskBulkCommandResponse['summary']>
): TaskBulkCommandResponse {
  const succeeded = results.filter((result) => result.ok).length
  return {
    results,
    summary: {
      requested: results.length,
      succeeded,
      failed: results.length - succeeded,
      ...summary,
    },
    trace_id: 'trace-1',
  }
}

describe('outcomes', () => {
  it('all succeed', () => {
    const outcome = toTaskBulkOutcome(
      response([
        { id: 'a', ok: true },
        { id: 'b', ok: true },
      ]),
      'status'
    )

    expect(outcome.kind).toBe('allSucceeded')
    expect(outcome.succeededIds).toStrictEqual(['a', 'b'])
    expect(outcome.failures).toStrictEqual([])
    expect(outcome.command).toBe('status')
    expect(taskBulkOutcomeMessageKey(outcome)).toBe('tasks.bulk.outcome.updated.allSucceeded')
  })

  it('all fail, and it is still not a route-level error', () => {
    const outcome = toTaskBulkOutcome(
      response([
        { id: 'a', ok: false, error: { code: 'TASK_FORBIDDEN', retryable: false } },
        { id: 'b', ok: false, error: { code: 'TASK_NOT_FOUND', retryable: false } },
      ]),
      'delete'
    )

    expect(outcome.kind).toBe('allFailed')
    expect(outcome.failures.map((failure) => failure.messageKey)).toStrictEqual([
      'errors.TASK_FORBIDDEN',
      'errors.TASK_NOT_FOUND',
    ])
  })

  it('partial, with a reason per item rather than a count', () => {
    const outcome = toTaskBulkOutcome(
      response([
        { id: 'a', ok: true },
        {
          id: 'b',
          ok: false,
          error: { code: 'TASK_CONFLICT', retryable: true, params: { title: 'Hosting' } },
        },
      ]),
      'move'
    )

    expect(outcome.kind).toBe('partial')
    expect(outcome.succeededIds).toStrictEqual(['a'])
    expect(outcome.failures[0]).toStrictEqual({
      taskId: 'b',
      code: 'TASK_CONFLICT',
      messageKey: 'errors.TASK_CONFLICT',
      params: { title: 'Hosting' },
      retryable: true,
    })
    expect(taskBulkOutcomeValues(outcome)).toStrictEqual({
      requested: 2,
      succeeded: 1,
      failed: 1,
    })
  })

  it('empty', () => {
    expect(toTaskBulkOutcome(response([]), 'delete').kind).toBe('empty')
    expect(EMPTY_TASK_BULK_OUTCOME.kind).toBe('empty')
    expect(EMPTY_TASK_BULK_OUTCOME.command).toBeNull()
  })

  it('names a refusal that came with no reason rather than inventing one', () => {
    const outcome = toTaskBulkOutcome(response([{ id: 'a', ok: false }]), 'status')

    expect(outcome.failures[0].code).toBe('TASK_BULK_ITEM_FAILED')
    expect(outcome.failures[0].retryable).toBe(false)
  })

  it('reports a summary that disagrees with the results instead of resolving it silently', () => {
    const outcome = toTaskBulkOutcome(
      response([{ id: 'a', ok: true }], { requested: 40, succeeded: 40, failed: 0 }),
      'status'
    )

    expect(outcome.countsDisagree).toBe(true)
    /* The summary's numbers are still what is reported: they are the backend's record. */
    expect(outcome.requested).toBe(40)
  })

  it('carries a command-level reason when the backend attached one', () => {
    const outcome = toTaskBulkOutcome(
      response([], { error: { code: 'TASK_BULK_EMPTY', retryable: false } }),
      'status'
    )

    expect(outcome.summaryFailure?.messageKey).toBe('errors.TASK_BULK_EMPTY')
  })

  it('drops a null parameter rather than printing the word null', () => {
    const outcome = toTaskBulkOutcome(
      response([
        {
          id: 'a',
          ok: false,
          error: { code: 'TASK_CONFLICT', retryable: false, params: { board: null } },
        },
      ]),
      'status'
    )

    expect(outcome.failures[0].params).toStrictEqual({})
  })
})

describe('the sentence names the command that ran', () => {
  /* The defect this covers: every command reported through `tasks.bulk.outcome.allSucceeded`, so a
     bulk delete of forty tasks announced "40 tasks updated" — the tasks were gone. */
  const cases: ReadonlyArray<[TaskBulkCommandKind, string]> = [
    ['status', 'updated'],
    ['priority', 'updated'],
    ['assignment', 'updated'],
    ['move', 'moved'],
    ['delete', 'deleted'],
  ]

  it.each(cases)('%s reports as %s', (command, verb) => {
    const succeeded = toTaskBulkOutcome(response([{ id: 'a', ok: true }]), command)
    expect(taskBulkOutcomeMessageKey(succeeded)).toBe(`tasks.bulk.outcome.${verb}.allSucceeded`)

    const failed = toTaskBulkOutcome(
      response([{ id: 'a', ok: false, error: { code: 'TASK_FORBIDDEN', retryable: false } }]),
      command
    )
    expect(taskBulkOutcomeMessageKey(failed)).toBe(`tasks.bulk.outcome.${verb}.allFailed`)

    const partial = toTaskBulkOutcome(
      response([
        { id: 'a', ok: true },
        { id: 'b', ok: false, error: { code: 'TASK_CONFLICT', retryable: true } },
      ]),
      command
    )
    expect(taskBulkOutcomeMessageKey(partial)).toBe(`tasks.bulk.outcome.${verb}.partial`)
  })

  it('covers every command the hook can issue', () => {
    expect(cases.map(([command]) => command)).toStrictEqual([...TASK_BULK_COMMAND_KINDS])
  })

  it('says nothing about a verb when no command ran', () => {
    /* An empty selection issues nothing, so "deleted" would name an action that never happened. */
    expect(taskBulkOutcomeMessageKey(toTaskBulkOutcome(response([]), 'delete'))).toBe(
      'tasks.bulk.outcome.empty'
    )
    expect(taskBulkOutcomeMessageKey(EMPTY_TASK_BULK_OUTCOME)).toBe('tasks.bulk.outcome.empty')
  })
})

describe('retry', () => {
  it('offers a retry only for the items the backend called retryable', () => {
    const outcome = toTaskBulkOutcome(
      response([
        { id: 'a', ok: false, error: { code: 'TASK_CONFLICT', retryable: true } },
        { id: 'b', ok: false, error: { code: 'TASK_FORBIDDEN', retryable: false } },
      ]),
      'status'
    )

    expect(hasRetryableFailure(outcome)).toBe(true)
    expect(retryableFailureIds(outcome)).toStrictEqual(['a'])
  })

  it('offers none when the backend called none retryable', () => {
    const outcome = toTaskBulkOutcome(
      response([{ id: 'b', ok: false, error: { code: 'TASK_FORBIDDEN', retryable: false } }]),
      'status'
    )

    expect(hasRetryableFailure(outcome)).toBe(false)
  })
})
