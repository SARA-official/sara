import type { WorkErrorCode } from '@sara/contracts'

import { OperationError } from '../../utils/errors'

export class WorkError extends OperationError {
  constructor(message: string, code: WorkErrorCode, statusCode = 409, params?: OperationError['params']) {
    super(message, code, statusCode, params)
    this.name = 'WorkError'
  }
}

const RETRYABLE = new Set(['40P01', '40001'])

/** What the database refuses (migration V20261223230100), in words a person can act on. */
const DATABASE_REFUSALS: ReadonlyArray<readonly [RegExp, WorkErrorCode, string, number]> = [
  [/^WORK_TOPIC_CYCLE/u, 'WORK_TOPIC_CYCLE', 'The new place lies below this Thema already.', 409],
  [/work_topic_link_no_self_check/u, 'WORK_TOPIC_CYCLE', 'A Thema cannot lie below itself.', 409],
  [/^TASK_LINK_CYCLE/u, 'WORK_LINK_CYCLE', 'The other order already leads back to this one.', 409],
  [/task_link_no_self_check/u, 'WORK_LINK_SELF', 'An order cannot be linked to itself.', 400],
  [/^ORDER_FROM_CLOSED_TASK/u, 'WORK_ORDER_FROM_CLOSED_TASK',
    'A finished task cannot be moved into this project. Reopen it first.', 409],
  [/^ORDER_MILESTONE_OF_OTHER_INITIATIVE/u, 'WORK_ORDER_MILESTONE_INVALID',
    'The milestone belongs to another project.', 400],
  [/^ORDER_HAS_RESULT/u, 'WORK_ORDER_HAS_RESULT', 'The order already has a result. Reopen it first.', 409],
  [/^ORDER_TOPIC_CONFLICT/u, 'WORK_ORDER_TOPIC_CONFLICT',
    'The Thema of an order and the Thema of its milestone must be the same or lie under each other.', 409],
  [/^MILESTONE_HAS_OPEN_ORDERS/u, 'WORK_MILESTONE_HAS_OPEN_ORDERS',
    'The milestone still has open orders. Move or close them first.', 409],
]

/** A refusal of the order rules as a readable error; everything else stays what it was. */
export function readableRefusal(error: unknown): unknown {
  if (!error || typeof error !== 'object' || error instanceof OperationError) return error
  const { code, constraint, message } = error as { code?: string; constraint?: string; message?: string }
  if (code !== '23514' && code !== '23503') return error
  const known = DATABASE_REFUSALS.find(([pattern]) => pattern.test(message ?? '') || pattern.test(constraint ?? ''))
  return known ? new WorkError(known[2], known[1], known[3]) : error
}

/** The same, and a lost race becomes "please try again". */
export function readableWorkError(error: unknown): unknown {
  if (RETRYABLE.has((error as { code?: string } | null)?.code ?? '') && !(error instanceof OperationError)) {
    return new WorkError('Somebody else changed the same thing at this moment. Please try again.', 'WORK_CONFLICT_RETRY')
  }
  return readableRefusal(error)
}

export async function withReadableWorkErrors<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work()
  } catch (error) {
    throw readableWorkError(error)
  }
}

/** Repeats a transaction that the database picked as deadlock victim; nothing was written then. */
export async function withWorkRetry<T>(work: () => Promise<T>): Promise<T> {
  return withReadableWorkErrors(async () => {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await work()
      } catch (error) {
        if (attempt >= 3 || !RETRYABLE.has((error as { code?: string })?.code ?? '')) throw error
      }
    }
  })
}
