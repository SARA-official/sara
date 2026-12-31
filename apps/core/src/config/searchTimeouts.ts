import { currentSupportingEmailReadBudgetMs } from './workspaceReadBudget'
export const EMAIL_MESSAGE_SEARCH_STATEMENT_TIMEOUT_ENV =
  'EMAIL_MESSAGE_SEARCH_STATEMENT_TIMEOUT_MS'
export const EVIDENCE_RESEARCH_STATEMENT_TIMEOUT_ENV = 'EVIDENCE_RESEARCH_STATEMENT_TIMEOUT_MS'
export const CONTACT_READ_STATEMENT_TIMEOUT_ENV = 'CONTACT_READ_STATEMENT_TIMEOUT_MS'
export const WORKSPACE_TASK_READ_STATEMENT_TIMEOUT_ENV = 'WORKSPACE_TASK_READ_STATEMENT_TIMEOUT_MS'
export const WORKSPACE_BOOK_READ_STATEMENT_TIMEOUT_ENV = 'WORKSPACE_BOOK_READ_STATEMENT_TIMEOUT_MS'
export const CHAT_READ_STATEMENT_TIMEOUT_ENV = 'CHAT_READ_STATEMENT_TIMEOUT_MS'

export const DEFAULT_EMAIL_MESSAGE_SEARCH_STATEMENT_TIMEOUT_MS = 25_000
export const DEFAULT_EVIDENCE_RESEARCH_STATEMENT_TIMEOUT_MS = 30_000
/**
 * The person book was counted at 131 rows, so a contact read that needs more than the floor of this
 * clamp is not slow, it is wrong. It lives here rather than beside the query because a statement
 * budget hardcoded next to the module built for budgets is the defect the owner ruled on 2026-08-25.
 */
export const DEFAULT_CONTACT_READ_STATEMENT_TIMEOUT_MS = 10_000
/**
 * The small closed books `workspace_read` enumerates whole: initiatives and companies.
 *
 * Both were counted at 7 rows on the owner tenant on 2026-08-28 (doc 48) and both are read under a
 * scan ceiling of 50, so a read that needs more than the floor of this clamp is not slow, it is
 * wrong. One budget rather than one per domain, because the shapes are the same shape: a bounded
 * scan of a tenant-partitioned table plus one satellite count.
 */
export const DEFAULT_WORKSPACE_BOOK_READ_STATEMENT_TIMEOUT_MS = 10_000

/**
 * The task table is 193 rows on the owner tenant and every task shape is one bounded ordered scan
 * over it, so this is a guard against a pathological plan rather than a budget the shapes spend.
 * Its own knob, not the email one: a task read bounded by an email variable is a trap for whoever
 * next tunes either.
 */
export const DEFAULT_WORKSPACE_TASK_READ_STATEMENT_TIMEOUT_MS = 10_000

/**
 * The thread list was measured at 0.24 ms warm and one transcript at 6.4 ms, both riding purpose-fit
 * indexes (doc 49 §3). A chat read that needs more than the floor of this clamp is not slow, it is
 * wrong. Same reason it lives here rather than beside the query: a statement budget hardcoded next
 * to the module built for budgets is the defect the owner ruled on 2026-08-25.
 */
export const DEFAULT_CHAT_READ_STATEMENT_TIMEOUT_MS = 10_000

const MIN_SEARCH_STATEMENT_TIMEOUT_MS = 5_000
const MAX_SEARCH_STATEMENT_TIMEOUT_MS = 120_000

export function clampSearchStatementTimeoutMs(value: unknown, fallback: number): number {
  const parsed =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && value.trim()
        ? Number.parseInt(value.trim(), 10)
        : Number.NaN

  if (!Number.isFinite(parsed)) return fallback
  return Math.min(
    MAX_SEARCH_STATEMENT_TIMEOUT_MS,
    Math.max(MIN_SEARCH_STATEMENT_TIMEOUT_MS, Math.trunc(parsed))
  )
}

export function getEmailMessageSearchStatementTimeoutMs(
  envSource: NodeJS.ProcessEnv = process.env
): number {
  return currentSupportingEmailReadBudgetMs() ?? clampSearchStatementTimeoutMs(
    envSource[EMAIL_MESSAGE_SEARCH_STATEMENT_TIMEOUT_ENV],
    DEFAULT_EMAIL_MESSAGE_SEARCH_STATEMENT_TIMEOUT_MS
  )
}

export function getEvidenceResearchStatementTimeoutMs(
  envSource: NodeJS.ProcessEnv = process.env
): number {
  return clampSearchStatementTimeoutMs(
    envSource[EVIDENCE_RESEARCH_STATEMENT_TIMEOUT_ENV],
    DEFAULT_EVIDENCE_RESEARCH_STATEMENT_TIMEOUT_MS
  )
}

export function getContactReadStatementTimeoutMs(
  envSource: NodeJS.ProcessEnv = process.env
): number {
  return clampSearchStatementTimeoutMs(
    envSource[CONTACT_READ_STATEMENT_TIMEOUT_ENV],
    DEFAULT_CONTACT_READ_STATEMENT_TIMEOUT_MS
  )
}

export function getWorkspaceTaskReadStatementTimeoutMs(
  envSource: NodeJS.ProcessEnv = process.env
): number {
  return clampSearchStatementTimeoutMs(
    envSource[WORKSPACE_TASK_READ_STATEMENT_TIMEOUT_ENV],
    DEFAULT_WORKSPACE_TASK_READ_STATEMENT_TIMEOUT_MS
  )
}

export function getWorkspaceBookReadStatementTimeoutMs(
  envSource: NodeJS.ProcessEnv = process.env
): number {
  return clampSearchStatementTimeoutMs(
    envSource[WORKSPACE_BOOK_READ_STATEMENT_TIMEOUT_ENV],
    DEFAULT_WORKSPACE_BOOK_READ_STATEMENT_TIMEOUT_MS
  )
}

export function getChatReadStatementTimeoutMs(envSource: NodeJS.ProcessEnv = process.env): number {
  return clampSearchStatementTimeoutMs(
    envSource[CHAT_READ_STATEMENT_TIMEOUT_ENV],
    DEFAULT_CHAT_READ_STATEMENT_TIMEOUT_MS
  )
}
