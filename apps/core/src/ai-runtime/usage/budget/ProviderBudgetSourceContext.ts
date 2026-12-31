import { AsyncLocalStorage } from 'node:async_hooks'

// Server-owned accounting provenance. A new upload can precede both message and run.
type Source = { tenantId: string; threadId?: string | null; messageId?: string | null; runId?: string | null }
const providerBudgetSource = new AsyncLocalStorage<Source>()

export function withProviderBudgetSource<T>(source: Source, execute: () => T): T {
  // A restored unmarked job must also fence off an enclosing caller's marked source.
  return providerBudgetSource.run({ ...source }, execute)
}

export function getProviderBudgetSource(tenantId: string) {
  const source = providerBudgetSource.getStore()
  return source?.tenantId === tenantId ? source : undefined
}

export function getProviderBudgetSourceMessageId(tenantId: string): string | undefined {
  return getProviderBudgetSource(tenantId)?.messageId ?? undefined
}

/** Persist the exact admission in the existing job. Never infer ownership from a reused asset. */
export function providerBudgetSourceFields(tenantId: string) {
  const source = getProviderBudgetSource(tenantId)
  return {
    ...(source?.messageId ? { budget_source_message_id: source.messageId } : {}),
    ...(source?.threadId ? { budget_source_thread_id: source.threadId } : {}),
    ...(source?.runId ? { budget_source_run_id: source.runId } : {}),
  }
}

export function providerBudgetSourceFromJob(tenantId: string, fields: Record<string, unknown> | null): Source {
  const read = (key: string) => typeof fields?.[key] === 'string' ? fields[key] : undefined
  return { tenantId, messageId: read('budget_source_message_id'), threadId: read('budget_source_thread_id'),
    runId: read('budget_source_run_id') }
}
