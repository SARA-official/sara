import { agentSessionScope } from '../../db/repositories/agentSession'
import { listChatRetryReceiptsPage } from '../../db/repositories/agentSessionEvents'
import { readChatAnsweredBy, type ApiErrorParam } from '@sara/contracts'
import type { Kysely } from 'kysely'
import type { Database } from '../../config/database'
import { getCapabilityByModel, parseChatModelSelection, resolveWireModelAlias } from '../../ai-runtime/capabilities/modelRegistry'

interface RetryMessage {
  role: string
  chat_turn_user_message_id?: string | null
  message_params: Record<string, ApiErrorParam> | null
}

function acceptedChatSelectionKey(threadId: string, userMessageId: string) {
  return `chat:user_message:${threadId}:${userMessageId}`
}

async function readAcceptedChatSelections(db: Kysely<Database>, tenantId: string, messageKeys: string[]) {
  const keys = [...new Set(messageKeys)]
  const events: Array<{ dedupe_key: string | null; chat_model: string | null }> = []
  let after: string | null = null
  do {
    const page = await listChatRetryReceiptsPage(agentSessionScope(tenantId, db), keys, after)
    events.push(...page.rows)
    after = page.next
  } while (after)
  const selections = new Map<string, Set<string>>()
  for (const event of events) {
    const model = event.chat_model
    if (!event.dedupe_key || typeof model !== 'string') continue
    const models = selections.get(event.dedupe_key) ?? new Set<string>()
    models.add(model)
    selections.set(event.dedupe_key, models)
  }
  return selections
}

/** The accepted selection names the model asked to answer, including when another model replied. */
export async function readChatAnswerRetryModel(
  db: Kysely<Database>, tenantId: string, threadId: string, userMessageId: string,
  messageParams: RetryMessage['message_params']
): Promise<string | null> {
  const key = acceptedChatSelectionKey(threadId, userMessageId)
  const selections = (await readAcceptedChatSelections(db, tenantId, [key])).get(key)
  if (selections?.size === 1) return [...selections][0]!
  if (selections?.size) return null

  // Some stored answers retain an exact selection in the saved dispatch attribution even
  // when its older admission event is gone. A wire name alone is not a credential selection.
  const failed = readChatAnsweredBy(messageParams?.answered_by)?.failed_over_from
  return failed?.model_id && parseChatModelSelection(failed.model_id) ? failed.model_id : null
}

/** Old receipts stored the wire name. Recover only the exact accepted turn's selection;
 * never substitute today's thread settings or grant access to a removed credential. */
export async function restoreChatRetrySelections<T extends RetryMessage>(
  messages: T[], db: Kysely<Database>, tenantId: string, threadId: string
): Promise<T[]> {
  const targets = messages.flatMap(message => {
    const answer = message.role === 'assistant' ? readChatAnsweredBy(message.message_params?.answered_by) : null
    const failed = answer?.failed_over_from
    return failed?.model_id && !parseChatModelSelection(failed.model_id) && message.chat_turn_user_message_id
      ? [{ message, answer: answer!, failed,
          key: acceptedChatSelectionKey(threadId, message.chat_turn_user_message_id) }] : []
  })
  if (!targets.length) return messages
  const selections = await readAcceptedChatSelections(db, tenantId, targets.map(target => target.key))
  const repaired = new Map<T, T>()
  for (const { message, answer, failed, key } of targets) {
    const models = selections.get(key)
    if (models?.size !== 1) continue
    const model = [...models][0]!
    const selected = parseChatModelSelection(model)
    const wire = getCapabilityByModel(failed.model_id!)
    if (!selected || !wire || selected.provider !== wire.provider || selected.protocol !== wire.protocol ||
      resolveWireModelAlias(selected.provider, selected.nativeModel) !==
        resolveWireModelAlias(wire.provider, wire.nativeModel ?? wire.model)) continue
    repaired.set(message, { ...message, message_params: { ...message.message_params,
      answered_by: JSON.stringify({ ...answer, failed_over_from: { ...failed, model_id: model } }) } })
  }
  return messages.map(message => repaired.get(message) ?? message)
}
