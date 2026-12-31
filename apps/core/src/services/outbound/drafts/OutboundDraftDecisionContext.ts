import { readDraftDecisionContextDetails, agentSessionScope } from '../../../db/repositories/agentSession'
import { sql, type Kysely } from 'kysely'
import type { Database } from '../../../config/database'

export interface DraftDecisionContext {
  origin: 'chat' | 'background' | 'mail_routine' | 'proposal' | 'unknown'
  chat_href: string | null
  reply: {
    id: string
    from_name: string | null
    from_email: string | null
    date: string | null
    subject: string
    excerpt: string | null
  } | null
}

// UUID columns stay indexable; legacy text must keep its exact canonical-text semantics.
const CANONICAL_UUID_TEXT = '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'

/** Presentation for the existing draft list. Every join keeps the draft's tenant AND owner. */
export async function readDraftDecisionContexts(
  db: Kysely<Database>, actor: { tenantId: string; userId: string }, ids: string[]
): Promise<Map<string, DraftDecisionContext>> {
  if (!ids.length) return new Map()
  const result = await readDraftDecisionContextDetails(agentSessionScope(actor.tenantId, db), actor.userId, ids)
  return new Map(result.rows.map(row => [row.id, row.decision_context]))
}
