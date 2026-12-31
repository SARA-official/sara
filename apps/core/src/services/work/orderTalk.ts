import { sql } from 'kysely'

import { getDatabase } from '../../config/database'
import { taskService } from '../TaskService'
import { HOLDS_ORDERED_WORDS, QUESTION } from './WorkOrderService'

/** What was said about an order and what was handed over, as employees and SARA read it. */
export interface OrderComment { body: string; author: string; kind: 'question' | 'answer' | 'comment'; owner: boolean; instruction: boolean; at: Date }
export interface OrderResult { content: string; author: string; at: Date; instruction: boolean }

/** Oldest first; the words of an order from a chat are its origin and stand there. `ownerId`: profile of the owner of the project. */
export async function orderComments(tenantId: string, orderId: string, ownerId: string): Promise<OrderComment[]> {
  const [comments, { rows: words }] = await Promise.all([
    taskService.listComments(orderId, tenantId),
    sql<{ id: string }>`SELECT c.id FROM task t JOIN task_comment c ON ${HOLDS_ORDERED_WORDS}
      WHERE t.tenant_id = ${tenantId}::uuid AND t.id = ${orderId}::uuid`.execute(getDatabase()),
  ])
  return comments.filter((comment) => !words.some(({ id }) => id === comment.id)).map((comment) => {
    const owner = comment.author_user_profile_id === ownerId
    const question = comment.author_agent_id !== null && comment.body.startsWith(QUESTION)
    return {
      body: question ? comment.body.slice(QUESTION.length) : comment.body,
      author: comment.author_label ?? '?', at: new Date(comment.created_at), owner,
      kind: question ? 'question' : owner && /^Antwort(?: \(Empfehlung angenommen\))?: /u.test(comment.body) ? 'answer' : 'comment',
      // Words of the owner and of employees are part of the order; everybody else is only quoted.
      instruction: owner || comment.author_agent_id !== null,
    }
  })
}

/** Newest first. */
export async function orderResults(tenantId: string, orderId: string): Promise<OrderResult[]> {
  const { rows } = await sql<OrderResult>`SELECT coalesce(r.content, '') AS content, r.created_at AS at,
      coalesce(a.display_name, a.name, p.display_name, p.full_name, '?') AS author,
      -- As with the comments: what another member wrote, in the Eingang for example, is only quoted.
      p.id IS NULL OR p.id = i.owner_user_profile_id AS instruction
    FROM task_result r JOIN task t ON t.id = r.task_id AND t.tenant_id = r.tenant_id
    LEFT JOIN initiative i ON i.id = t.initiative_id AND i.tenant_id = t.tenant_id
    LEFT JOIN agent a ON a.id = r.created_by_agent_id AND a.tenant_id = r.tenant_id
    LEFT JOIN user_profiles p ON p.id = r.created_by_user_profile_id AND p.tenant_id = r.tenant_id
    WHERE r.tenant_id = ${tenantId}::uuid AND r.task_id = ${orderId}::uuid AND r.status = 'final' AND r.deleted_at IS NULL
    ORDER BY r.created_at DESC, r.id`.execute(getDatabase())
  return rows
}
