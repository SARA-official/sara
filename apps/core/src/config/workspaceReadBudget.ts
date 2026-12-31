import { AsyncLocalStorage } from 'node:async_hooks'

// Server-only scope for the mail composer's owner-configured supporting email reads.
// The scope ends with that one Broker read; model arguments cannot set a budget.
const budget = new AsyncLocalStorage<{ timeoutMs?: number; priorMailContext?: true }>()
export const currentSupportingEmailReadBudgetMs = (): number | undefined => budget.getStore()?.timeoutMs
export function withSupportingEmailReadBudget<T>(timeoutMs: number, read: () => Promise<T>): Promise<T> {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2_147_483_647)
    throw new Error('Invalid supporting email read deadline')
  return budget.run({ ...budget.getStore(), timeoutMs }, read)
}

/** Composer prior-mail retrieval may return an honest empty context, never a negative mail claim.
 * This server-only scope changes no public query shape, authority or deadline. */
export const isMailComposePriorMailRead = (): boolean => budget.getStore()?.priorMailContext === true
export function withMailComposePriorMailRead<T>(read: () => Promise<T>): Promise<T> {
  return budget.run({ ...budget.getStore(), priorMailContext: true }, read)
}
