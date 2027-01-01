import { sql } from 'kysely'
import { neutralizeServerEnvelopes } from '../../ai-employees/canonical/runtime/serverEnvelopeNeutralization'
import { loadSourceTurnOwnerPrompt, renderSharedSaraVoicePrefix } from '../../ai-employees/canonical/sharedVoice'
import { loadCanonicalPromptContext } from '../../ai-employees/canonical/promptContext'
import { getDatabase } from '../../config/database'
import { OperationError } from '../../utils/errors'
import { persistentAIWorkloadResolver } from '../../ai-runtime/workloads'
import { createProfiledAIService } from '../AIService'
import { readableByChat } from './chatMessageContext'
import { runtimeProfileResolver } from '../../ai-runtime/profiles'
import { sanitizeAssistantOutput } from '../../coreengine/presenter/sanitizeAssistantOutput'

/**
 * The real conversation title — Option C from the chat-titles decision (owner-approved
 * 2026-08-19; internal notes).
 *
 * A thread is still titled verbatim at send time (`deriveThreadTitle` on the web side,
 * `apps/web/src/features/chat/model/thread-title.ts`) — that write is unchanged and stays the
 * floor this service can only improve on, never fall below. This service runs later, once there
 * is real signal to title from (the assistant's first completed reply, or the user's second
 * message — see the two call sites in `apps/web/.../data/use-chat-send.ts`), and tries to replace
 * the verbatim title with a short, honest one in the user's own language. It never runs on, or
 * blocks, the path to the user's first visible reply: both call sites fire this off a `void`
 * mutation after that reply is already on screen.
 *
 * On any doubt — no signal yet, the model is slow, unsure, wrong-length, or looks like it just
 * echoed the input — this leaves the existing title exactly as it is. A dull, honest title beats a
 * clever, wrong one; doing nothing is always a legitimate outcome here, not a failure.
 *
 * The pure decision logic below (`deriveVerbatimTitle`, `isVerbatimTitle`,
 * `interpretRawModelTitle`, `buildTitlePrompt`) is exported and unit-tested directly
 * (`ChatThreadTitleService.test.ts`), together with the ownership boundary for model calls.
 */

/** Mirrors `apps/web/src/features/chat/model/thread-title.ts` exactly — see the note on
 *  `deriveVerbatimTitle` below for why this small function is duplicated instead of shared. */
export const THREAD_TITLE_MAX_LENGTH = 50
const THREAD_TITLE_CUT_LENGTH = 47
const ELLIPSIS = '…'

/**
 * The chat_threads schema has no column that distinguishes a user-typed title from the
 * automatically-derived one (`title TEXT` is a single free-form field — see
 * `database/archive/core-ts-chain-2026-05/migrations/20260202_chat_schema.ts`). Adding one is the "correct" fix but is
 * schema work this change does not need: the cheapest available signal is already on the row.
 *
 * A thread's title is "still the verbatim one" exactly when it equals what this same derivation
 * would produce from the thread's own first message today. If it does not match — the user
 * renamed it, or a previous run of this service already replaced it — this service must not touch
 * it. This is a client-side pure function on the web side; it is duplicated here (not imported)
 * because `apps/web` and `apps/core` are separate packages and this one is short, stable, and
 * documented enough that the duplication risk is well worth avoiding a cross-package dependency
 * for an 8-line function. If it ever changes on the web side, it must change here too.
 */
export function deriveVerbatimTitle(content: string): string | null {
  const source = content.replace(/\s+/g, ' ').trim()
  if (!source) return null
  if (source.length <= THREAD_TITLE_MAX_LENGTH) return source

  const cut = source.slice(0, THREAD_TITLE_CUT_LENGTH)
  const lastSpace = cut.lastIndexOf(' ')
  const head = lastSpace > 0 ? cut.slice(0, lastSpace) : cut
  return `${head.trimEnd()}${ELLIPSIS}`
}

/** Same word-boundary cut as the verbatim derivation, applied to the model's own output as a
 *  floor — the prompt already asks for a short title, this is the enforced backstop. */
function truncateTitle(source: string): string {
  if (source.length <= THREAD_TITLE_MAX_LENGTH) return source
  const cut = source.slice(0, THREAD_TITLE_CUT_LENGTH)
  const lastSpace = cut.lastIndexOf(' ')
  const head = lastSpace > 0 ? cut.slice(0, lastSpace) : cut
  return `${head.trimEnd()}${ELLIPSIS}`
}

/**
 * Whether `currentTitle` is still exactly what `deriveVerbatimTitle` would produce from the
 * thread's own first message today — the cheapest available proxy for "nobody has set this title
 * on purpose yet" (see the module comment). `null` counts as still-verbatim: a thread that was
 * never titled at all is not a user's decision to respect, and leaving it null forever would be a
 * worse outcome than filling it in, not a more careful one.
 */
export function isVerbatimTitle(
  currentTitle: string | null,
  firstUserMessageContent: string
): boolean {
  if (currentTitle === null) return true
  return currentTitle === deriveVerbatimTitle(firstUserMessageContent)
}

/*
 * This service does not choose a model. Resolving `chat.title` yields the workload's stored setting
 * (`/automations?process=chat.title`) or the workspace default model.
 */

const CHAT_TITLE_MAX_TOKENS = 40
/** Off the critical path entirely (see module comment), so this can afford to be patient — this
 *  bound exists only so a stuck provider call cannot leak a hanging request indefinitely. */
const CHAT_TITLE_TIMEOUT_MS = 8000
/** A title that is this long did not follow the prompt; keeping and truncating it would just show
 *  a cut-off sentence, not a title, so it is dropped instead of salvaged. */
const IMPLAUSIBLE_RAW_LENGTH = 300
const MODEL_DECLINED_TOKEN = 'NONE'

export interface TranscriptMessageRow {
  id?: string
  role: 'user' | 'assistant' | 'system'
  content: string | null
}

function normalizeForCompare(value: string): string {
  return value.replace(/\s+/g, ' ').trim().toLowerCase()
}

/** Bounds each message's contribution to the prompt so one very long turn cannot blow up the
 *  request size or cost of what is meant to be a cheap, tiny call. */
function forPrompt(content: string): string {
  const trimmed = content.trim()
  return trimmed.length > 1200 ? `${trimmed.slice(0, 1200)}…` : trimmed
}

export function buildTitlePrompt(messages: readonly TranscriptMessageRow[]): string {
  const transcript = messages
    .filter((message) => message.role !== 'system' && (message.content ?? '').trim())
    .map(
      (message) =>
        `${message.role === 'user' ? 'User' : 'Assistant'}: ${forPrompt(message.content || '')}`
    )
    .join('\n\n')

  return [
    'You are naming a chat conversation for a sidebar list — not replying to it, not summarizing it.',
    'Read the exchange below and write exactly one short title for it.',
    '',
    'Rules:',
    `- Keep it well under ${THREAD_TITLE_MAX_LENGTH} characters — a few words, not a sentence.`,
    '- Output ONLY the title text: no quotes, no markdown, no trailing punctuation, no preamble.',
    '- Write the title in the SAME language the user wrote in below. Never translate it.',
    "- Name the topic in your own words; do not just repeat the user's message verbatim.",
    '- If you cannot confidently do this — not enough content yet, or you are unsure of the',
    `  language — output exactly: ${MODEL_DECLINED_TOKEN}`,
    '',
    'Conversation so far:',
    transcript,
  ].join('\n')
}

/**
 * Turns the model's raw output into a title that is safe to write, or `null` when it should be
 * dropped and the existing (verbatim) title kept instead. This is the whole "never a worse title
 * than today" policy in one place:
 *
 * - empty, or implausibly long (the model ignored the prompt) → drop
 * - the explicit decline token → drop
 * - unexecuted-tool-call markup leaking into the text → stripped (`sanitizeAssistantOutput`,
 *   reused from the assistant-reply path — a title is model output like any other)
 * - wrapped in quotes → unwrapped, not dropped (a common, harmless model habit)
 * - just the user's own words handed back → drop (no improvement over the verbatim floor)
 * - otherwise → truncated to the same limit the verbatim derivation itself respects
 */
export function interpretRawModelTitle(
  raw: string,
  firstUserMessageContent: string
): string | null {
  if (!raw.trim() || raw.length > IMPLAUSIBLE_RAW_LENGTH) return null

  const sanitized = sanitizeAssistantOutput({ responseText: raw, hasExecutedToolResult: false })
  const text = sanitized.responseText?.trim().replace(/^["'`]+|["'`]+$/g, '') || ''
  if (!text) return null
  if (text.toUpperCase() === MODEL_DECLINED_TOKEN) return null

  // Compared before truncation: a long echoed message would otherwise be cut down to something
  // that no longer string-matches the (untruncated) original, and the echo would slip through.
  if (normalizeForCompare(text) === normalizeForCompare(firstUserMessageContent)) return null

  return truncateTitle(text) || null
}

export interface ChatThreadTitleResult {
  /** The thread's title after this call — unchanged from before if nothing was written. */
  title: string | null
  /** True only when this call actually wrote a new title. */
  updated: boolean
}

class ChatThreadTitleService {
  private readonly db = getDatabase()

  private openMessages(tenantId: string, userId: string, threadId: string) {
    return this.db.selectFrom('chat_messages').where('thread_id', '=', threadId).where(readableByChat({ tenantId, userId }))
  }

  /**
   * Tries to replace a thread's still-verbatim title with a short model-written one. Never
   * throws for anything AI-related — a failure here is always silent and the caller can treat the
   * return value as informational only. Returns a not-found error unless the thread belongs to
   * the authenticated user in this tenant.
   */
  async generateTitle(
    threadId: string,
    tenantId: string,
    userId: string
  ): Promise<ChatThreadTitleResult> {
    const ownedThread = this.db
      .selectFrom('chat_threads')
      .where('id', '=', threadId)
      .where('tenant_id', '=', tenantId)
      .where('owner_user_id', '=', userId)
    const thread = await ownedThread.select('title').executeTakeFirst()

    if (!thread) {
      throw new OperationError('Thread not found', 'NOT_FOUND', 404)
    }

    const messages = await this.openMessages(tenantId, userId, threadId)
      .select(['id', 'role', 'content'])
      .where('thread_id', 'in', ownedThread.select('id'))
      .where('role', 'in', ['user', 'assistant'])
      // A failure notice is stored as an assistant row. It is not SARA's answer and never names a chat.
      .where(sql<boolean>`chat_messages.semantic_type IS DISTINCT FROM 'error_notice'`)
      .orderBy('created_at', 'asc')
      .limit(4)
      .execute()

    const firstUserMessage = messages.find((message) => message.role === 'user')
    if (!firstUserMessage || !(firstUserMessage.content ?? '').trim()) {
      return { title: thread.title, updated: false }
    }
    const firstUserMessageContent = firstUserMessage.content || ''

    // Respect a title the user (or an earlier run of this same service) has already set — see
    // `isVerbatimTitle` for the (schema-driven, cheapest-available) definition of "still ours".
    const expectedVerbatimTitle = deriveVerbatimTitle(firstUserMessageContent)
    if (!isVerbatimTitle(thread.title, firstUserMessageContent)) {
      return { title: thread.title, updated: false }
    }

    const finalTitle = await this.callModel(tenantId, userId, threadId, messages, firstUserMessageContent)
    if (!finalTitle) {
      return { title: thread.title, updated: false }
    }

    // Compare-and-swap on the title the check above was based on, so a rename that lands while
    // the model call was in flight is never clobbered by this write landing after it.
    const updated = await this.db
      .updateTable('chat_threads')
      .set({ title: finalTitle })
      .where('id', '=', threadId)
      .where('tenant_id', '=', tenantId)
      .where('owner_user_id', '=', userId)
      .where((eb) =>
        eb.or([eb('title', 'is', null), eb('title', '=', expectedVerbatimTitle ?? '')])
      )
      .returning(['title'])
      .executeTakeFirst()

    if (!updated) {
      // Lost the race to a concurrent rename — leave it alone and report the current value.
      const current = await ownedThread.select('title').executeTakeFirst()
      if (!current) throw new OperationError('Thread not found', 'NOT_FOUND', 404)
      return { title: current.title, updated: false }
    }

    return { title: updated.title, updated: true }
  }

  private async callModel(
    tenantId: string,
    userId: string,
    threadId: string,
    messages: readonly TranscriptMessageRow[],
    firstUserMessageContent: string
  ): Promise<string | null> {
    try {
      const sourceMessage = [...messages].reverse().find(message => message.role === 'user')
      if (!sourceMessage?.id) return null
      const turn = await this.db.selectFrom('chat_turn').select('id')
        .where('tenant_id', '=', tenantId).where('thread_id', '=', threadId)
        .where('user_message_id', '=', sourceMessage.id).where('requested_by_user_id', '=', userId).executeTakeFirst()
      if (!turn) return null
      const readSource = () => loadSourceTurnOwnerPrompt(this.db, { tenantId, threadId, turnId: turn.id, actorUserId: userId })
      const owner = await readSource()
      const [{ execution: runtime, metadata }, promptContext] = await Promise.all([
        persistentAIWorkloadResolver.resolve({
          workload: 'chat.title',
          userId,
          tenantId,
          maxTokens: CHAT_TITLE_MAX_TOKENS,
        }),
        loadCanonicalPromptContext(this.db, { tenantId, userId }),
      ])

      const resolvedProfile = await runtimeProfileResolver.resolve({
        tenantId,
        userId,
        runtimeKey: metadata.runtime_key,
      })

      const aiService = await createProfiledAIService(
        {
          tenantId,
          actorUserId: userId,
          workload: 'chat.title',
          runtimeKey: 'chat.title',
          resolvedProvider: runtime.provider_name,
          credentialId: runtime.credentialId,
          provider: runtime.provider === 'anthropic' ? 'anthropic' : 'openai',
          apiKey: runtime.apiKey,
          model: runtime.model,
          baseURL: runtime.baseURL || undefined,
          maxTokens: CHAT_TITLE_MAX_TOKENS,
          runtimeOptions: { resolvedProfile },
          recheckSource: async () => {
            await readSource()
            const ids = messages.flatMap(message => message.id ? [message.id] : [])
            const open = await this.openMessages(tenantId, userId, threadId).select(['id', 'content']).where('id', 'in', ids).execute()
            if (open.length !== messages.length || open.some(row => row.content !== messages.find(message => message.id === row.id)!.content))
              throw new Error('CHAT_SOURCE_WITHDRAWN')
          },
        },
        {
          profileRuntimeKey: metadata.runtime_key,
          runtimeContext: {
            tenant_id: tenantId,
            user_id: userId,
            runtime_key: 'chat.title',
            lane: 'chat-title',
            // The authorized source turn owns this auxiliary call, including its budget pot.
            trace_id: turn.id,
            thread_id: threadId,
            metadata: { message_id: owner.sourceMessageId, sara_writer: 'title', source_ref: owner.sourceRef, source_message_id: owner.sourceMessageId },
          },
        }
      )

      const completionPromise = aiService.chatCompletionWithTools({
        systemPrompt: renderSharedSaraVoicePrefix(owner.ownerPrefix),
        messages: [
          { role: 'user', content: neutralizeServerEnvelopes(JSON.stringify({ fresh_request: owner.sourceMessage,
            turn_context: { ...promptContext, current_datetime: new Date().toISOString() },
            title_task: buildTitlePrompt(messages) }), { audit: { tenantId, turnId: turn.id, workload: 'chat.title' } }).text },
        ],
        tools: [],
      })
      const timeoutPromise = new Promise<null>((resolve) =>
        setTimeout(() => resolve(null), CHAT_TITLE_TIMEOUT_MS)
      )

      const completion = await Promise.race([completionPromise, timeoutPromise])
      if (!completion || typeof completion !== 'object' || !('content' in completion)) {
        return null
      }

      const raw = typeof completion.content === 'string' ? completion.content : ''
      return interpretRawModelTitle(raw, firstUserMessageContent)
    } catch {
      // Includes "no Anthropic credential configured for this tenant" — an expected outcome for
      // a tenant that never set one up, not an error worth surfacing. Silence is correct here.
      return null
    }
  }
}

export const chatThreadTitleService = new ChatThreadTitleService()
