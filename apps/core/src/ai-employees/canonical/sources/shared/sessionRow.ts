import { agentSessionScope, getLatestSourceBoundSession } from '../../../../db/repositories/agentSession'
import type { Kysely } from 'kysely'
import type { Database } from '../../../../config/database'
import type { CanonicalAgentAgentSessionRow } from '../task/context'

export async function loadLatestSessionRow(
  db: Kysely<Database>,
  input: {
    tenantId: string
    sessionId?: string
    agentId?: string | null
    sessionType?: 'chat'
    sourceEntityType: 'chat_thread' | 'task'
    sourceEntityId: string
  }
): Promise<CanonicalAgentAgentSessionRow | null> {
  return await getLatestSourceBoundSession(agentSessionScope(input.tenantId, db), input) as CanonicalAgentAgentSessionRow | null
}
