import type { AICostBudgetKey } from './types'

export class AIBudgetExceededError extends Error {
  readonly code = 'AI_BUDGET_EXCEEDED'
  readonly statusCode = 429
  /**
   * End of the latest budget period that refused this request, as the reservation function
   * computed it (`app_reserve_ai_budget`: UTC day or UTC month). Null when the refusing boundary
   * did not pass its decision rows; a background runner then resolves the window itself.
   */
  readonly resumeAt: Date | null
  readonly budgetKey: AICostBudgetKey

  constructor(options: { resumeAt?: Date | null; budgetKey?: AICostBudgetKey } = {}) {
    super('The tenant AI usage budget has been reached. No provider request was sent.')
    this.name = 'AIBudgetExceededError'
    this.resumeAt = validDate(options.resumeAt)
    this.budgetKey = options.budgetKey ?? 'ai-cost-total'
  }
}

function validDate(value: Date | null | undefined): Date | null {
  return value instanceof Date && Number.isFinite(value.getTime()) ? value : null
}

/**
 * When work refused by an enforced budget may be tried again: the END of the latest refusing
 * period. A row refuses when its policy is enforced and either this request would exceed the limit
 * or already-known spend has reached it. Period boundaries are the reservation rows' own
 * `period_end`; nothing here recomputes them.
 */
export function aiBudgetResumeAt(
  rows: ReadonlyArray<{
    policyMode: string
    wouldBlock: boolean
    currentKnownLiabilityMicros: bigint
    limitMicros: bigint
    periodEnd: Date
  }>
): Date | null {
  let latest: Date | null = null
  for (const row of rows) {
    if (row.policyMode !== 'enforce') continue
    if (!row.wouldBlock && row.currentKnownLiabilityMicros < row.limitMicros) continue
    const end = validDate(row.periodEnd)
    if (end && (!latest || end.getTime() > latest.getTime())) latest = end
  }
  return latest
}

export function findAIBudgetExceededError(error: unknown): AIBudgetExceededError | null {
  const seen = new Set<unknown>()
  let current: unknown = error
  for (let depth = 0; current && depth < 12 && !seen.has(current); depth += 1) {
    if (current instanceof AIBudgetExceededError) return current
    seen.add(current)
    current =
      typeof current === 'object' && current !== null && 'cause' in current
        ? (current as { cause?: unknown }).cause
        : null
  }
  return null
}

export function rethrowAIBudgetExceededError(error: unknown): void {
  const budgetError = findAIBudgetExceededError(error)
  if (budgetError) throw budgetError
}

/** Carries the refusal of a caller's own source check through an SDK, which would call it a connection problem. */
export class SourceRecheckError extends Error {
  constructor(readonly refusal: unknown) { super('The source may no longer be read.', { cause: refusal }) }
}

function sourceRefusal(error: unknown): SourceRecheckError | null {
  for (let current = error as any, depth = 0; current && depth < 12; current = current.cause, depth += 1)
    if (current instanceof SourceRecheckError) return current
  return null
}

/** Preserve the stable budget-denial contract and a refused source check across SDK connection wrappers. */
export async function unwrapAIBudgetExceededError<T>(operation: Promise<T>): Promise<T> {
  try {
    return await operation
  } catch (error) {
    rethrowAIBudgetExceededError(error)
    const refused = sourceRefusal(error)
    if (refused) throw refused.refusal
    throw error
  }
}
