import { sql, type Kysely } from 'kysely'
import { getDatabase, type Database } from '../../config/database'
import { getCapabilityByModel } from '../capabilities/modelRegistry'
import {
  applyThinkingChoice,
  isThinkingChoice,
  type ThinkingChoice,
  type ThinkingProfileFields,
} from '../capabilities/thinkingLevel'
import type { ResolvedRuntimeProfile, RuntimeProfileResolveInput } from './types'
import { chatResolvedEventSchema, type ChatResolvedEvent } from './chatSettings'

/**
 * The per-conversation thinking choice: where it is stored and how it reaches the provider call.
 *
 * STORAGE. Current overrides live in `chat_threads.ai_settings`, including unsent changes.
 * Execution always reads the exact `chat.message.created` event for its message: `chat_model`,
 * the four frozen profile fields and the resolved display DTO. Legacy `chat_thinking` remains
 * readable for historical turns. A later thread PATCH never changes an accepted turn.
 *
 * SEAM. The agent loop resolves its runtime profile through `resolveRuntimeProfile` and already
 * passes `state.source_entity_type = 'chat_thread'` with the thread id. The override is applied
 * to the resolved profile right there, outside the loop: the loop, the model rebind and every
 * adapter keep reading the same four profile fields they always read.
 */
export const CHAT_THINKING_PAYLOAD_KEY = 'chat_thinking'

/** What the reader can pick in the chat: the profile's own setting, or an explicit choice. */
export type ChatThreadThinkingChoice = 'default' | ThinkingChoice

/** Wire vocabulary of the message route, in one place for its zod and JSON schemas. */
export const CHAT_THREAD_THINKING_CHOICES = [
  'default',
  'off',
  'provider_default',
  'low',
  'medium',
  'high',
  'max',
] as const

export function isChatThreadThinkingChoice(value: unknown): value is ChatThreadThinkingChoice {
  return value === 'default' || isThinkingChoice(value)
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export interface ChatThreadThinkingRecord {
  choice: ChatThreadThinkingChoice
  /** The model chosen for that same turn, if any — the capability the choice was made against. */
  model: string | null
  preset?: 'auto' | 'fast' | 'deep'
  presetThinking?: ThinkingProfileFields
  chatSettings?: ChatResolvedEvent
}

/** Read one execution turn exactly, or the newest recorded choice for the conversation UI. */
export async function readChatThreadThinking(
  tenantId: string,
  threadId: string,
  db: Kysely<Database> = getDatabase(),
  messageId?: string | null
): Promise<ChatThreadThinkingRecord> {
  if (!UUID_PATTERN.test(threadId)) return { choice: 'default', model: null }
  let query = db
    .selectFrom('agent_session_pending_event')
    .select('event_payload')
    .where('tenant_id', '=', tenantId)
    .where('event_type', '=', 'chat.message.created')
    // `\_` keeps the underscore literal. The byte-order range below selects exactly the same prefix
    // (`;` follows `:`); its operators are leakproof, so under RLS it is a range on
    // idx_pending_event_chat_message_dedupe_prefix_v1 instead of every chat.message.created row.
    .where('dedupe_key', 'like', `chat:user\\_message:${threadId}:%`)
    .where(sql<boolean>`dedupe_key ~>=~ ${`chat:user_message:${threadId}:`} AND dedupe_key ~<~ ${`chat:user_message:${threadId};`}`)
    // A preset send without a conversation choice writes only its frozen preset fields. Asking for
    // `chat_thinking` alone lost them, and the turn ran with the Core profile's thinking.
    .where(sql<boolean>`event_payload ?| array[${CHAT_THINKING_PAYLOAD_KEY}, 'chat_preset_thinking']`)
  if (messageId) query = query.where('dedupe_key', '=', `chat:user_message:${threadId}:${messageId}`)
  const event = await query.orderBy('created_at', 'desc').limit(1).executeTakeFirst()
  if (messageId && !event) return { choice: 'default', model: null }
  const payload = (event?.event_payload ?? {}) as Record<string, unknown>
  const stored = payload[CHAT_THINKING_PAYLOAD_KEY]
  const snapshot = payload.chat_preset_thinking as Partial<ThinkingProfileFields> | undefined
  const presetThinking =
    snapshot &&
    typeof snapshot.thinking_enabled === 'boolean' &&
    typeof snapshot.reasoning_enabled === 'boolean' &&
    (snapshot.reasoning_effort === null || typeof snapshot.reasoning_effort === 'string') &&
    snapshot.thinking_config &&
    typeof snapshot.thinking_config === 'object' &&
    !Array.isArray(snapshot.thinking_config)
      ? snapshot as ThinkingProfileFields
      : undefined
  const preset = payload.chat_engine_preset
  const chatSettings = payload.chat_settings === undefined ? null : chatResolvedEventSchema.parse(payload.chat_settings)
  if (chatSettings && !presetThinking) throw new Error('CHAT_SETTINGS_TURN_SNAPSHOT_UNAVAILABLE')
  return {
    ...(chatSettings ? { chatSettings } : {}),
    ...(preset === 'auto' || preset === 'fast' || preset === 'deep' ? { preset } : {}),
    ...(presetThinking ? { presetThinking } : {}),
    choice: isChatThreadThinkingChoice(stored) ? stored : 'default',
    model: typeof payload.chat_model === 'string' ? payload.chat_model : null,
  }
}

/** Display only the immutable resolution attached to the exact accepted message. */
export async function readChatTurnSettings(tenantId: string, threadId: string, messageId: string): Promise<ChatResolvedEvent | null> {
  return (await readChatThreadThinking(tenantId, threadId, getDatabase(), messageId)).chatSettings ?? null
}

/**
 * Apply a conversation's thinking choice to a resolved profile. Pure: the database read is the
 * caller's. A choice the effective model does not offer changes nothing — the profile's own
 * setting stays in force rather than a parameter the provider would reject.
 */
export function applyChatThreadThinking(
  resolved: ResolvedRuntimeProfile,
  record: ChatThreadThinkingRecord
): ResolvedRuntimeProfile {
  if (record.presetThinking) {
    resolved = {
      ...resolved,
      source: 'chat_preset_override',
      profile: { ...resolved.profile, ...record.presetThinking },
      resolution_trace: [
        ...resolved.resolution_trace,
        {
          step: 'chat_preset_thinking',
          matched: true,
          reason: `Chat preset "${record.preset}" uses its own persisted thinking setting for this turn.`,
        },
      ],
    }
    // A native settings turn already froze all four fields. Legacy explicit thinking choices
    // instead override the legacy preset snapshot below (the conversation wins).
    if (record.chatSettings || record.choice === 'default') return resolved
  }
  if (record.choice === 'default') return resolved
  const capability =
    (record.model ? getCapabilityByModel(record.model) : null) ?? resolved.capability
  const fields = applyThinkingChoice(
    {
      thinking_enabled: resolved.profile.thinking_enabled,
      reasoning_enabled: resolved.profile.reasoning_enabled,
      reasoning_effort: resolved.profile.reasoning_effort,
      thinking_config: resolved.profile.thinking_config,
    },
    capability,
    record.choice
  )
  if (!fields) return resolved
  return {
    ...resolved,
    profile: { ...resolved.profile, ...fields },
    resolution_trace: [
      ...resolved.resolution_trace,
      {
        step: 'chat_thread_thinking',
        matched: true,
        reason: `Conversation thinking choice "${record.choice}" replaces the profile's thinking fields.`,
      },
    ],
  }
}

/**
 * The facade hook. Conversation display reads retain their existing fallback. An exact execution
 * read fails closed: a preset turn cannot silently inherit Core thinking after losing its snapshot.
 */
export async function withChatThreadThinking(
  input: RuntimeProfileResolveInput,
  resolved: ResolvedRuntimeProfile
): Promise<ResolvedRuntimeProfile> {
  const threadId =
    input.state?.source_entity_type === 'chat_thread' ? input.state.source_entity_id : null
  if (typeof threadId !== 'string' || !threadId) return resolved
  try {
    const messageId = typeof input.state?.chat_source_message_id === 'string'
      ? input.state.chat_source_message_id : null
    const record = await readChatThreadThinking(input.tenantId, threadId, getDatabase(), messageId)
    // Preset snapshots belong to the exact execution turn; utility calls keep their own profile.
    return applyChatThreadThinking(resolved, messageId ? record : { choice: record.choice, model: record.model })
  } catch (error) {
    // A queued preset turn must never run with Core thinking after its snapshot read failed.
    if (input.state?.chat_source_message_id) throw error
    return resolved
  }
}
