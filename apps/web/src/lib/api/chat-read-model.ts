/**
 * Additive chat transport read model (decision D-5).
 *
 * `lib/chat-queries.ts` is the preserved transport and stays read-only, so its `ChatMessage`
 * interface does not yet declare the semantic columns added by 1A. This module is the one place
 * that reads those columns off a transport row and produces the canonical contract shape.
 *
 * It performs no I/O. It is deliberately defensive: a row that predates the semantic columns, or a
 * row from a newer backend carrying a semantic type this frontend does not know, must both survive
 * the mapping. Unknown types are preserved by `toChatMessageReadModel` so the renderer registry can
 * apply its documented plain fallback and warn in development; `toChatMessageContract` narrows to
 * the frozen vocabulary for callers that need the strict contract type.
 */

import {
  CHAT_MESSAGE_SEMANTIC_TYPES,
  CHAT_RESPONSE_CHOICES_MESSAGE_PARAM,
  decodeChatResponseChoices,
  type ApiErrorParam,
  type ChatMessageContract,
  type ChatMessageSemanticType,
} from '@sara/contracts'

/**
 * A chat message after transport, held as an open record because the semantic columns are additive
 * and not declared on the transport's own `ChatMessage` interface. The mappers below accept
 * `unknown` rather than this alias: a TypeScript interface has no implicit index signature, so the
 * transport type would not be assignable to a record type.
 */
export type ChatTransportMessageRow = Record<string, unknown>

/**
 * `ChatMessageContract` with `semantic_type` left un-narrowed, so a value produced by a newer
 * backend reaches the renderer registry intact instead of being silently rewritten to `plain`.
 */
export interface ChatMessageReadModel extends Omit<ChatMessageContract, 'semantic_type'> {
  semantic_type: string
  /** Optional model-authored supplementary disclosure stored in message_params.details. */
  details?: string | null
  /** Model reasoning persisted with the reply; rendered as a collapsed disclosure. */
  reasoning_content?: string | null
}

/** Semantic type persisted for every historical row, and the documented renderer fallback. */
export const DEFAULT_CHAT_SEMANTIC_TYPE: ChatMessageSemanticType = 'plain'

const MESSAGE_ROLES = ['user', 'assistant', 'system'] as const
type MessageRole = (typeof MESSAGE_ROLES)[number]

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function readString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value : null
}

function readRole(value: unknown): MessageRole {
  return MESSAGE_ROLES.includes(value as MessageRole) ? (value as MessageRole) : 'assistant'
}

/** Keeps only the scalar shapes the error/message param contract allows. */
export function readMessageParams(value: unknown): Record<string, ApiErrorParam> {
  if (!isRecord(value)) return {}

  return Object.fromEntries(
    Object.entries(value).filter(
      (entry): entry is [string, ApiErrorParam] =>
        entry[0] !== CHAT_RESPONSE_CHOICES_MESSAGE_PARAM &&
        (entry[1] === null ||
          typeof entry[1] === 'string' ||
          typeof entry[1] === 'number' ||
          typeof entry[1] === 'boolean')
    )
  )
}

export function isChatMessageSemanticType(value: unknown): value is ChatMessageSemanticType {
  return (
    typeof value === 'string' &&
    CHAT_MESSAGE_SEMANTIC_TYPES.includes(value as ChatMessageSemanticType)
  )
}

/**
 * Maps one transport row onto the additive read model, preserving an unrecognised
 * `semantic_type` verbatim.
 */
export function toChatMessageReadModel(row: unknown): ChatMessageReadModel {
  const record = isRecord(row) ? row : {}
  const semanticType = readString(record.semantic_type)
  const responseChoices =
    record.role === 'assistant' && isRecord(record.message_params)
      ? decodeChatResponseChoices(record.message_params[CHAT_RESPONSE_CHOICES_MESSAGE_PARAM])
      : null

  const messageParams = readMessageParams(record.message_params)
  const reasoningContent = readString(record.reasoning_content)

  return {
    id: readString(record.id) ?? '',
    thread_id: readString(record.thread_id) ?? '',
    role: readRole(record.role),
    content: typeof record.content === 'string' ? record.content : null,
    semantic_type: semanticType ?? DEFAULT_CHAT_SEMANTIC_TYPE,
    message_key: readString(record.message_key),
    message_params: messageParams,
    details: readString(messageParams.details),
    ...(reasoningContent ? { reasoning_content: reasoningContent } : {}),
    ...(responseChoices ? { response_choices: responseChoices } : {}),
    superseded_by_message_id: readString(record.superseded_by_message_id),
  }
}

/**
 * Maps one transport row onto the strict contract type. An unrecognised semantic type is narrowed
 * to `plain` here; prefer `toChatMessageReadModel` where the renderer fallback should be able to
 * report that it happened.
 */
export function toChatMessageContract(row: unknown): ChatMessageContract {
  const readModel = toChatMessageReadModel(row)

  return {
    ...readModel,
    semantic_type: isChatMessageSemanticType(readModel.semantic_type)
      ? readModel.semantic_type
      : DEFAULT_CHAT_SEMANTIC_TYPE,
  }
}

export function toChatMessageReadModels(rows: readonly unknown[]) {
  return (Array.isArray(rows) ? rows : []).map(toChatMessageReadModel)
}
