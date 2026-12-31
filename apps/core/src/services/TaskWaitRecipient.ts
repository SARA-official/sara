import * as agentSessionRepository from '../db/repositories/agentSession'
import { sql, type Kysely } from 'kysely'

import type { Database } from '../config/database'
import { isTestMarker } from './lagebild/semantics'

/** The same current Ask/Wait relation backs the bell, Today and task displays. */
export interface OpenTaskHumanQuestion {
  ask_id: string
  task_id: string
  task_title: string
  question: string
  comment_id: string
  agent_name: string | null
  recipient_profile_id: string | null
  recipient_user_id: string | null
  recipient_name: string | null
  run_id: string | null
  origin: 'acceptance' | 'lane_test' | null
  created_at: Date
  next_recheck_at: Date | null
  is_test: boolean
  test_marker_reason?: string | null
}

export type QuestionRow = Omit<OpenTaskHumanQuestion, 'is_test'> & {
  has_structured_question: boolean
  reasons: unknown
  recommended_next_step: unknown
}

/** Translate only the exactly reconstructed legacy machine footer. Never classify or shorten prose. */
function localizedQuestion(row: QuestionRow): string {
  if (row.has_structured_question) return row.question
  const reasons = row.reasons
  if (!Array.isArray(reasons) || reasons.some((reason) => typeof reason !== 'string')) return row.question
  const next = typeof row.recommended_next_step === 'string' ? row.recommended_next_step.trim() : ''
  const footer = (reasonsLabel: string, nextLabel: string) => [
    reasons.length ? `${reasonsLabel}:\n${reasons.map((reason) => `- ${reason}`).join('\n')}` : null,
    next ? `${nextLabel}: ${next}` : null,
  ].filter(Boolean).join('\n\n')
  const stored = footer('Reasons', 'Recommended next step')
  if (!stored || !row.question.endsWith(`\n\n${stored}`)) return row.question
  return row.question.slice(0, -stored.length) + footer('Gründe', 'Nächster Schritt')
}

export async function loadOpenTaskHumanQuestions(
  db: Kysely<Database>,
  input: { tenantId: string; taskIds?: readonly string[]; askIds?: readonly string[]; userId?: string }
): Promise<OpenTaskHumanQuestion[]> {
  if (input.taskIds?.length === 0 || input.askIds?.length === 0) return []
  const result = await (async () => { const rows = []; let after: string | null = null; do { const page = await agentSessionRepository.listOpenTaskHumanQuestionRowsPage(agentSessionRepository.agentSessionScope(input.tenantId, db), { taskIds: input.taskIds, askIds: input.askIds, userId: input.userId }, { after }); rows.push(...page.rows); after = page.next } while (after); return { rows } })()
  return result.rows.map((row) => {
    const { has_structured_question: _structured, reasons: _reasons, recommended_next_step: _next, ...question } = row
    return {
      ...question,
      question: localizedQuestion(row),
      is_test: row.origin !== null || row.test_marker_reason != null || isTestMarker(row.task_title),
    }
  })
}

/** Display/routing identity only. This never establishes a run or mailbox principal. */
export interface TaskHumanQuestionRecipient {
  userProfileId: string
  userId: string
  name: string | null
}

export interface RecipientRow {
  task_id: string
  recipient_profile_id: string | null
  recipient_user_id: string | null
  recipient_display_name: string | null
  recipient_full_name: string | null
}

async function loadRecipients(
  db: Kysely<Database>,
  tenantId: string,
  taskIds: readonly string[],
  openQuestionsOnly: boolean
): Promise<Map<string, TaskHumanQuestionRecipient>> {
  if (taskIds.length === 0) return new Map()
  const result = await (async () => { const rows = []; let after: string | null = null; do { const page = await agentSessionRepository.listTaskQuestionRecipientRowsPage(agentSessionRepository.agentSessionScope(tenantId, db), { taskIds, openQuestionsOnly }, { after }); rows.push(...page.rows); after = page.next } while (after); return { rows } })()

  const recipients = new Map<string, TaskHumanQuestionRecipient>()
  const ambiguous = new Set<string>()
  for (const row of result.rows) {
    const name = row.recipient_display_name?.trim() || row.recipient_full_name?.trim()
    if (!row.recipient_profile_id || !row.recipient_user_id) {
      ambiguous.add(row.task_id)
      continue
    }
    const prior = recipients.get(row.task_id)
    if (prior && prior.userProfileId !== row.recipient_profile_id) {
      ambiguous.add(row.task_id)
      continue
    }
    recipients.set(row.task_id, {
      userProfileId: row.recipient_profile_id,
      userId: row.recipient_user_id,
      name: name || null,
    })
  }
  // Several open questions may target different humans; do not silently choose one of them.
  for (const taskId of ambiguous) recipients.delete(taskId)
  return recipients
}

/**
 * A missing question recipient uses the task's display owner: its human creator, otherwise its
 * direct parent's human creator, otherwise its human assignee. This matches the existing Task
 * context display fallback; it does not change the stricter run/mail authority resolver.
 */
export async function loadTaskHumanQuestionOwner(
  db: Kysely<Database>,
  tenantId: string,
  taskId: string
): Promise<TaskHumanQuestionRecipient | null> {
  return (await loadRecipients(db, tenantId, [taskId], false)).get(taskId) ?? null
}

/** Resolve only open human questions, respecting a stored recipient ahead of the owner fallback. */
export function loadOpenTaskHumanQuestionRecipients(
  db: Kysely<Database>,
  tenantId: string,
  taskIds: readonly string[]
): Promise<Map<string, TaskHumanQuestionRecipient>> {
  return loadRecipients(db, tenantId, taskIds, true)
}
