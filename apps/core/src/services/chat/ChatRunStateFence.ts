import { agentSessionScope, updateCurrentChatSession } from '../../db/repositories/agentSession'
import type { Kysely, Transaction, Updateable } from 'kysely'

import type { AgentSessionTable, ChatThreadTable, Database } from '../../config/database'

type DbExecutor = Kysely<Database> | Transaction<Database>

export async function updateAgentSessionForCurrentRun(params: {
  db: DbExecutor
  tenantId: string
  sessionId: string
  runId: string
  patch: Partial<Updateable<AgentSessionTable>>
}): Promise<boolean> {
  const updated = await updateCurrentChatSession(agentSessionScope(params.tenantId, params.db),
    params.sessionId, params.runId, params.patch)
  return Boolean(updated)
}

export async function updateChatThreadForCurrentRun(params: {
  db: DbExecutor
  tenantId: string
  threadId: string
  runId: string
  patch: Partial<Updateable<ChatThreadTable>>
}): Promise<boolean> {
  const updated = await params.db
    .updateTable('chat_threads')
    .set(params.patch)
    .where('tenant_id', '=', params.tenantId)
    .where('id', '=', params.threadId)
    .where('last_agent_run_id', '=', params.runId)
    .returning('id')
    .executeTakeFirst()

  return Boolean(updated)
}
