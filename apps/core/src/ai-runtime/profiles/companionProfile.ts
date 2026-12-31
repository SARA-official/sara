import { sql } from 'kysely'
import { getDatabase } from '../../config/database'
import { runtimeProfileResolver } from './RuntimeProfileResolver'
import type { RuntimeProfileLike, RuntimeProfileResolveInput } from './types'

/**
 * The companion panel's own model setting (workload `chat.companion`).
 *
 * A conversation that is some user's bound companion thread (`user_settings` key `sara.companion`)
 * runs on `chat.companion` once that key has a binding of its own, and like any other chat until then.
 * Two places need to agree: a message freezes model and thinking when it is accepted
 * (`companionWorkspaceProfile`), and the agent loop resolves the profile it runs on
 * (`withCompanionRuntimeKey`). A choice made in the composer for the conversation still wins.
 */
export const COMPANION_RUNTIME_KEY = 'chat.companion'
const COMPANION_SETTING_KEY = 'sara.companion'
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export async function withCompanionRuntimeKey(
  input: RuntimeProfileResolveInput
): Promise<RuntimeProfileResolveInput> {
  if (input.runtimeKey !== 'canonical_agent.chat') return input
  const threadId =
    input.state?.source_entity_type === 'chat_thread' ? input.state.source_entity_id : null
  if (typeof threadId !== 'string' || !UUID_PATTERN.test(threadId)) return input
  try {
    const row = await getDatabase()
      .selectFrom('user_settings')
      .select('user_id')
      .where('tenant_id', '=', input.tenantId)
      .where('key', '=', COMPANION_SETTING_KEY)
      .where(sql<boolean>`value->>'thread_id' = ${threadId}`)
      .limit(1)
      .executeTakeFirst()
    return row ? { ...input, runtimeKey: COMPANION_RUNTIME_KEY } : input
  } catch {
    // A failed lookup must never change which model an ordinary chat turn uses.
    return input
  }
}

/** The stored setting a companion message starts from; undefined means the setting of the chat. */
export async function companionWorkspaceProfile(input: {
  tenantId: string; userId: string; threadId: string | null | undefined
}): Promise<RuntimeProfileLike | undefined> {
  const { tenantId, userId, threadId } = input
  // Cached, and empty in every workspace that never chose one: an ordinary chat pays no query.
  const own = await runtimeProfileResolver.resolveBound({ tenantId, userId, runtimeKey: COMPANION_RUNTIME_KEY })
  if (!own || !threadId) return undefined
  const { runtimeKey } = await withCompanionRuntimeKey({ tenantId, userId, runtimeKey: 'canonical_agent.chat',
    state: { source_entity_type: 'chat_thread', source_entity_id: threadId } })
  return runtimeKey === COMPANION_RUNTIME_KEY ? own.profile : undefined
}
