/**
 * Semantic message dispatch (6C.1).
 *
 * Rendering selects a renderer from `semantic_type` alone. No branch in this module — or in any
 * module that consumes it — may inspect message content or a user-visible label to decide what a
 * message is. Historical rows are all `plain` by design and render as prose; that is correct, and
 * adding a heuristic to "improve" them would reintroduce exactly the coupling this milestone
 * removes.
 */

import { CHAT_AGENT_MESSAGE_KEY, CHAT_MESSAGE_SEMANTIC_TYPES, type ChatMessageSemanticType } from '@sara/contracts'

import { isChatMessageSemanticType } from '@/lib/api/chat-read-model'

import type { ChatMessageView } from './read-model'

/**
 * The renderer a semantic type selects. Several semantic types deliberately share a renderer;
 * the registry, not the component, decides that.
 */
export type SemanticRendererId =
  | 'prose'
  | 'handoffNotice'
  | 'runtimeStatus'
  | 'confirmationRequest'
  | 'writeProposal'
  | 'evidenceResearchHandoff'
  | 'systemNotice'
  | 'errorNotice'
  | 'artifactRevision'

/** Complete registry. Every frozen semantic type has exactly one entry. */
export const SEMANTIC_MESSAGE_RENDERERS: Readonly<
  Record<ChatMessageSemanticType, SemanticRendererId>
> = {
  plain: 'prose',
  // Kern persists the model-written understanding as its own assistant message. It stays on the
  // existing prose renderer so the complete stored sentence remains visible and locale-neutral.
  understanding: 'prose',
  background_handoff: 'handoffNotice',
  runtime_status: 'runtimeStatus',
  confirmation_request: 'confirmationRequest',
  controlled_write_proposal: 'writeProposal',
  capability_handoff: 'handoffNotice',
  evidence_research_handoff: 'evidenceResearchHandoff',
  system_notice: 'systemNotice',
  agent_message: 'prose',
  error_notice: 'errorNotice',
  artifact_revision: 'artifactRevision',
}

/**
 * How the body of a message is produced.
 *
 * `verbatim` is stored content: user and AI free-form text, quotations and evidence. It is rendered
 * exactly as stored and is byte-identical across locales (6C.5).
 * `translated` is deterministic system copy addressed by catalogue key, rendered through the i18n
 * layer with the backend's params.
 */
export type SemanticMessageBody =
  | { kind: 'verbatim'; content: string }
  | { kind: 'translated'; messageKey: string; params: ChatMessageView['messageParams'] }

export interface SemanticMessagePresentation {
  /** The semantic type after fallback resolution. */
  semanticType: ChatMessageSemanticType
  /** The semantic type exactly as the backend sent it, including values this build cannot render. */
  requestedSemanticType: string
  rendererId: SemanticRendererId
  body: SemanticMessageBody
  /** True when `requestedSemanticType` was not in the frozen vocabulary and plain was substituted. */
  isFallback: boolean
}

const warnedSemanticTypes = new Set<string>()

function warnUnknownSemanticType(semanticType: string): void {
  if (process.env.NODE_ENV === 'production') return
  if (warnedSemanticTypes.has(semanticType)) return
  warnedSemanticTypes.add(semanticType)
  console.warn(
    `[chat] Unknown chat message semantic_type ${JSON.stringify(semanticType)}. ` +
      'Rendering it as plain. This frontend is older than the backend that produced it.'
  )
}

/** Test seam: the dev warning is emitted once per unknown type per process. */
export function resetSemanticTypeWarnings(): void {
  warnedSemanticTypes.clear()
}

/**
 * Resolves a semantic type to the renderer that will draw it. An unrecognised type falls back to
 * plain rendering and warns in development. It is never thrown on, and the message is never hidden.
 */
export function resolveSemanticRenderer(semanticType: string): {
  semanticType: ChatMessageSemanticType
  rendererId: SemanticRendererId
  isFallback: boolean
} {
  if (isChatMessageSemanticType(semanticType)) {
    return {
      semanticType,
      rendererId: SEMANTIC_MESSAGE_RENDERERS[semanticType],
      isFallback: false,
    }
  }

  warnUnknownSemanticType(semanticType)
  return { semanticType: 'plain', rendererId: SEMANTIC_MESSAGE_RENDERERS.plain, isFallback: true }
}

/**
 * Chooses the body form for a message. A `message_key` means deterministic system copy and is
 * rendered through the catalogue; anything else is stored content and is rendered verbatim.
 */
export function resolveSemanticBody(message: ChatMessageView): SemanticMessageBody {
  // The first-line understanding is model-authored in the user's language; it is always verbatim,
  // even if a malformed producer row also carries a deterministic catalogue key.
  if (message.semanticType !== 'understanding' && message.semanticType !== 'agent_message' && message.messageKey) {
    return { kind: 'translated', messageKey: message.messageKey, params: message.messageParams }
  }

  return { kind: 'verbatim', content: message.content ?? '' }
}

/** Core admits and stamps Planner questions. Use its projected identity for display only. */
export function isPlannerQuestionMessage(message: ChatMessageView): boolean {
  const { origin, author, kind } = message.messageParams
  return message.role === 'system' &&
    message.semanticType === 'agent_message' &&
    message.messageKey === CHAT_AGENT_MESSAGE_KEY &&
    origin === 'machine' && author === 'planner' && kind === 'question'
}

/** The single entry point components use to render one message. */
export function presentSemanticMessage(message: ChatMessageView): SemanticMessagePresentation {
  const renderer = resolveSemanticRenderer(message.semanticType)

  return {
    semanticType: renderer.semanticType,
    requestedSemanticType: message.semanticType,
    rendererId: renderer.rendererId,
    isFallback: renderer.isFallback,
    body: resolveSemanticBody(message),
  }
}

/** Every semantic type the registry covers, in contract order. */
export const SEMANTIC_MESSAGE_TYPES = CHAT_MESSAGE_SEMANTIC_TYPES
