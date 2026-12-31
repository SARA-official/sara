import { createHash } from 'node:crypto'
import type { Kysely } from 'kysely'
import { z } from 'zod'
import type { Database } from '../../config/database'
import { buildChatMemoryContextBlock, chatTurnDevelopmentMessage, loadChatMemoryContextData } from '../../ai-employees/canonical/sources/chat/chatMemoryContextBlock'
import { renderChatMemoryForModel } from '../../ai-employees/canonical/sources/chat/chatMemoryModelView'
import { runWithDatabaseTenantContext } from '../DatabaseTenantContext'
import { KnowledgeDoorError } from '../atomic-units/KnowledgeDoorService'
import { ReadCursorStaleError } from '../read-adapters/ReadAdapter'
import { findExternalThread } from './ExternalTurnEntryService'
import { externalBlockRequestSchema, type externalBlockResponseSchema } from './memoryContracts'

export async function externalBlock(
  db: Kysely<Database>,
  { tenantId }: { tenantId: string; actorUserId: string; actorRole: string },
  input: unknown,
): Promise<z.infer<typeof externalBlockResponseSchema>> {
  const parsed = externalBlockRequestSchema.safeParse(input)
  if (!parsed.success) throw new KnowledgeDoorError('EXTERNAL_BLOCK_INVALID', 422)
  const thread = await findExternalThread(db, tenantId, parsed.data.session_key)
  const owners = [process.env.SARA_KNOWLEDGE_DOOR_ACTOR_USER_ID, process.env.SARA_TURN_ENTRY_OWNER_USER_ID]
    .filter((id): id is string => Boolean(id)).map(id => id.toLowerCase())
  if (!thread || !owners.includes(thread.owner_user_id.toLowerCase())) {
    throw new KnowledgeDoorError('EXTERNAL_THREAD_NOT_FOUND', 404)
  }
  const membership = await db.selectFrom('user_roles').select('role').where('tenant_id', '=', tenantId)
    .where('user_id', '=', thread.owner_user_id).where('role', 'in', ['admin', 'user']).orderBy('role').executeTakeFirst()
  if (!membership) throw new KnowledgeDoorError('EXTERNAL_THREAD_NOT_FOUND', 404)
  return runWithDatabaseTenantContext({ tenantId, userId: thread.owner_user_id, tenantRole: membership.role }, async () => {
    const turn = await db.selectFrom('chat_turn').select(['id', 'user_message_id'])
      .select(chatTurnDevelopmentMessage(db, thread.owner_user_id))
      .where('tenant_id', '=', tenantId).where('thread_id', '=', thread.id).where('status', '=', 'completed')
      .orderBy('completed_at', 'desc').orderBy('id', 'desc').executeTakeFirst()
    const scope = { tenantId, userId: thread.owner_user_id, threadId: thread.id }
    const loaded = await loadChatMemoryContextData(db, scope, {
      budgetTokens: parsed.data.budget_tokens,
      continuationToken: parsed.data.continuation_token,
      message: parsed.data.message ?? turn?.development_message ?? undefined,
      developmentTurnId: parsed.data.message === undefined ? turn?.id : undefined,
    })
      .catch(error => {
        if (error instanceof ReadCursorStaleError) throw new KnowledgeDoorError('EXTERNAL_BLOCK_CONTINUATION_STALE', 422)
        throw error
      })
    const { text: carrier, compactMemory } = buildChatMemoryContextBlock(loaded, {
      budgetTokens: parsed.data.budget_tokens,
      includeBaselinePins: parsed.data.message === undefined,
      source: { tenant_id: tenantId, actor_user_id: thread.owner_user_id, thread_id: thread.id,
        turn_id: turn?.id ?? '', source_message_id: turn?.user_message_id ?? '' },
    })
    // The reader on the other side has no tool that takes a number: the same lines, without one.
    const text = renderChatMemoryForModel(carrier, { handles: false })
    const parts = Object.entries(compactMemory.coverage as Record<string, { shown?: number; of?: number | null; known?: number }>)
      .filter(([name, value]) => name !== 'bindings' && typeof value.shown === 'number')
      .map(([name, value]) => ({ name, shown: value.shown!, remaining: (value.of ?? value.known ?? value.shown!) - value.shown! }))
    return { thread_id: thread.id, mode: 'snapshot' as const, text,
      checksum: createHash('sha256').update(text).digest('hex'), parts,
      coverage: compactMemory.coverage as Record<string, unknown>, remaining: (compactMemory.remaining ?? []) as string[] }
  })
}
