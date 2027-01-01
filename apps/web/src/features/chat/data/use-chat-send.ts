'use client'

/**
 * Sending a turn.
 *
 * The whole path lives here so `ChatScreen` stays a composition seam: create the thread if this is
 * the first message, put the turn in the conversation, persist it, name the thread, open the
 * stream. It issues no request of its own — every step goes through the preserved transport's
 * hooks.
 *
 * Four rules shape it:
 *
 * - **A draft is never dropped.** If any step fails, the text goes back to the composer through
 *   `onSendFailed`; it is never swallowed and never left half-sent.
 * - **A draft is never lost to a busy line either.** Offline, or while this tab already owns a
 *   turn, the draft is queued and sent when the way clears — which is also what makes ⏎ during a
 *   cancellable run behave (T2's law: the key still sends even when the button says Stop).
 * - **The conversation shows the turn before the network answers.** The user's message is written
 *   into the same query cache the screen reads, then reconciled against the persisted row. There is
 *   no second list of messages anywhere.
 * - **The thread is named from the reader's own words, once — then, later, for real.** See
 *   `model/thread-title.ts` for why the initial derivation only shortens. A second, independent
 *   step tries to replace that verbatim title with a short model-written one in the same
 *   language, but only once there is real signal to title from (the assistant's first completed
 *   reply, or the user's second message — whichever comes first) and always off the critical
 *   path: it fires from a `void` mutation after that signal already exists, never before or
 *   instead of it. See `ChatThreadTitleService` (apps/core) for the generation and fallback
 *   policy — a slow, failed, or declined attempt is invisible here by design.
 */

import { startTransition, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import {
  CHAT_PROVISIONAL_THREAD_CLEANUP_PARAM,
  isChatProvisionalThreadCleanupOutcome,
} from '@sara/contracts'

import type { CompanionPageContext } from '@/features/companion/companion-page-context'
import { ACTIVE_WORKSPACE_CHANGE_EVENT, getActiveWorkspaceId } from '@/lib/active-workspace'
import { refreshArtifactPreview } from '@/features/artifacts/data/artifact-revision'

import { createSessionMemo, isAbortError } from '@/lib/auth-utils'
import {
  useCreateMessage,
  useCreateThread,
  useGenerateThreadTitle,
  useUpdateThread,
  type ChatMessage,
  type ChatThinkingChoice,
  type ChatOverrides,
  type ChatSettingsSnapshot,
  ChatApiRequestError,
  isChatGatewayUnavailable,
  isRecoverableBrowserTransportError,
  setChatStreamOpen,
  type ChatUploadAttachment,
} from '@/lib/chat-queries'

import type { ChatTransportMessageRow } from '@/lib/api/chat-read-model'

import { chatScreenQueryKeys } from '../model/query-keys'
import type { ChatMessageView } from '../model/read-model'
import { deriveThreadTitle } from '../model/thread-title'
import type { ComposerEnginePresetKey } from '../panes/composer/contract'
import { toChatAppError } from './api-errors'
import { toStreamRequest } from './send-request'
import type { ChatStreamPhase, ChatStreamSession } from './stream-session'

/** What `send` did with the draft. Returned so the caller can report it without guessing. */
export type ChatSendOutcome = 'sent' | 'queued' | 'reused' | 'empty'
/* Same retryable HTTP status contract as Core's routes/chat/threadSchemas.ts. */
const RETRYABLE_CHAT_SEND_STATUS_CODES = new Set([408, 425, 429, 500])
const OUTAGE_RETRY_DELAYS_MS = [1_000, 2_000, 4_000]
const UNCONFIRMED_NOTICE_MS = 30_000

export interface CompanionDiscussion {
  scope: string
  draftKey: string
  request: string
  edited: boolean
  card?: { id: string; name: string; text: string }
}

export interface UseChatSendOptions {
  companionPage?: CompanionPageContext
  /** The open thread, or '' when the first message will create one. */
  threadId: string
  /** Route identity remains stable while the conversation is being revalidated. */
  visibleThreadId?: string
  /** Tenant snapshot that owns this delivery and every draft queued behind it. */
  tenantScopeId: string | null
  actorUserId?: string | null
  session: ChatStreamSession
  /** The conversation so far, for the transport's history. */
  history: readonly ChatMessageView[]
  enginePresetKey: ComposerEnginePresetKey | null
  modelCode?: string | null
  /** The conversation's thinking choice to send with the turn; null sends nothing. */
  thinkingChoice?: ChatThinkingChoice | null
  aiSettings?: ChatOverrides
  onChatSettingsResolved?: (snapshot: ChatSettingsSnapshot, threadId: string, tenantScopeId: string) => void
  isOffline: boolean
  /** True while this tab already owns a turn. A second send waits rather than being refused. */
  isTurnInFlight: boolean
  /** The authoritative reply, once the stream reports it. Drives the completion invalidation. */
  persistedMessage: ChatTransportMessageRow | null
  /** Thread owned by the retained stream session, even while another conversation is visible. */
  streamThreadId: string | null
  /**
   * Where the turn's stream got to. Drives the fallback re-read described below.
   *
   * Read separately from `persistedMessage` on purpose: the two disagree in exactly the case this
   * screen used to get wrong — a turn that ends without the stream ever handing over a reply the
   * database nevertheless holds.
   */
  streamPhase: ChatStreamPhase
  /** A thread created by the first send. The screen adopts the id and the URL. */
  onThreadCreated: (threadId: string, ownerTenantScopeId: string | null) => void
  /** Core confirmed that the provisional thread was still empty and deleted it. */
  onProvisionalThreadDeleted: (threadId: string, ownerTenantScopeId: string | null) => void
  /** The draft could not be sent. It goes back to the composer, unchanged. */
  onSendFailed: (
    draft: string,
    error: unknown,
    ownerThreadId: string,
    ownerTenantScopeId: string | null,
    discussion?: CompanionDiscussion,
    selectedAnswerId?: string
  ) => void
  /**
   * The reader took a message back that waited in this tab: it may join whatever stands in the field now.
   * A failed one may not (`onSendFailed`). It could have reached Core, and only the same text with the
   * same files is recognised there as the same message.
   */
  onDraftWithdrawn: (draft: WithdrawnDraft) => void
  /**
   * Stops the turn of exactly this message, named by its request key, because the browser knows no turn id
   * before Core has confirmed the message. Resolves to whether Core holds the message; rejects if Core could
   * not be asked.
   */
  stopSentMessage: (threadId: string, messageRequestKey: string) => Promise<boolean>
  /**
   * The turn was not stored, so its uploaded files were not attached to anything. They go back to
   * the composer, like the draft text.
   */
  onUploadsReturned?: (
    uploads: readonly ChatUploadAttachment[],
    ownerThreadId: string,
    ownerTenantScopeId: string | null,
    draftKey?: string
  ) => void
  /** Called only after the message row has been accepted by Core. */
  onSendAccepted?: (uploads: readonly ChatUploadAttachment[], assetIds: readonly string[]) => void
}

/**
 * One stretch of a sent turn the reader pasted. `start`/`end` are offsets in the turn text. The
 * clipboard names no author, so the wire carries `author_label: 'unbekannt'`.
 */
export interface ChatPastedBlock {
  start: number
  end: number
}

export interface ChatSendController {
  /**
   * `uploads` are finished chat uploads (their drafts) that this turn attaches; `assetIds` are
   * already-stored DAM assets it attaches without any upload. Both may be present on one send.
   * `pastedBlocks` are the stretches of `text` the reader pasted, already re-found in it; the
   * browser knows no author, so the payload names it `unbekannt`.
   */
  send: (
    text: string,
    uploads?: readonly ChatUploadAttachment[],
    assetIds?: readonly string[],
    onAccepted?: () => void,
    turnSettings?: ChatOverrides,
    pastedBlocks?: readonly ChatPastedBlock[],
    discussion?: CompanionDiscussion,
    selectedAnswerId?: string,
    onPosted?: () => void
  ) => ChatSendOutcome
  /** The last message that went out at once when the reader pressed Send, by the id of its first row. */
  ownSend: { turnId: string; nth: number } | null
  /** Drafts waiting for the connection or for the open turn. */
  queuedCount: number
  /** Those of this conversation, in the order they go out. */
  queuedDrafts: readonly WaitingDraft[]
  /** Takes one of them back into the field before it is sent. */
  withdrawQueuedDraft: (key: string) => void
  /** A send in the visible Composer that is still awaiting acceptance. */
  hasPendingSend: boolean
  awaitingAcceptance: boolean
  unconfirmedSend: { key: string; text: string } | null
  retryUnconfirmedSend: () => void
  cancelUnconfirmedSend: () => void
  /**
   * True from the moment a draft starts delivering until `session.start()` is called (or the send
   * fails). Covers the thread-create / message-persist round trip that precedes the stream — the
   * stretch during which no server-sent event exists yet, so nothing else on screen reflects that a
   * send is genuinely in flight. `ConversationPane` uses it to show a real, honest "sending" notice
   * instead of leaving that window blank.
   */
  isSending: boolean
  /** Exact thread whose pre-stream persistence currently owns the sending notice. */
  sendingThreadId: string | null
  /** Tenant paired with `sendingThreadId`; blank routes are not globally interchangeable. */
  sendingTenantScopeId: string | null
}

/** What the conversation shows of a message that waits for its turn. */
export interface WaitingDraft {
  key: string
  text: string
  fileCount: number
}

/** A message the reader took back before it went out, with everything that would have gone with it. */
export interface WithdrawnDraft {
  key: string
  text: string
  threadId: string
  tenantScopeId: string | null
  uploads: readonly ChatUploadAttachment[]
  assetIds: readonly string[]
  pastedBlocks: readonly ChatPastedBlock[]
  discussion?: CompanionDiscussion
  selectedAnswerId?: string
}

interface QueuedDraft {
  selectedAnswerId?: string
  discussion?: CompanionDiscussion
  companionPage?: CompanionPageContext & { today_card?: { id: string; text: string } }
  text: string
  /** Offsets of pasted stretches in `text`, as the reader's field held them when they sent. */
  pastedBlocks: readonly ChatPastedBlock[]
  uploads: readonly ChatUploadAttachment[]
  assetIds: readonly string[]
  onAccepted?: () => void
  aiSettings?: ChatOverrides
  preserveThreadSettings: boolean
  modelCode?: string | null
  thinkingChoice?: ChatThinkingChoice | null
  enginePresetKey: ComposerEnginePresetKey | null
  history: readonly ChatMessageView[]
  targetThreadId: string
  targetTenantScopeId: string | null
  actorUserId: string | null | undefined
  workspaceId: string | null
  clientThreadId?: string
  createdThreadId?: string
  messageRequestKey: string
  submittedAt: number
}

interface ActiveDelivery {
  draft: QueuedDraft
  controller: AbortController
  confirmed: boolean
  /** The message request has left the browser at least once, so Core may hold the message. */
  posted: boolean
  /** The reader pressed Stop after that. Whether the message arrived decides what Stop does. */
  stopRequested: boolean
  /** Stops this message's turn at Core, once. */
  stopAtCore: () => Promise<boolean>
  stopping?: Promise<boolean>
  retryNow?: () => void
}

function sameActorAndTenant(draft: QueuedDraft, scope: UseChatSendOptions) {
  return draft.actorUserId === scope.actorUserId && draft.targetTenantScopeId === scope.tenantScopeId
}

/** The row a message has in the conversation until its saved row takes its place. */
export function pendingRowId(messageRequestKey: string): string {
  return `pending-${messageRequestKey}`
}

function ownsConversation(draft: QueuedDraft, scope: UseChatSendOptions) {
  const threadId = scope.visibleThreadId ?? scope.threadId
  return sameActorAndTenant(draft, scope) &&
    threadId === (draft.createdThreadId ?? draft.targetThreadId)
}

function stillOwnsDelivery(delivery: ActiveDelivery, scope: UseChatSendOptions) {
  const { draft, confirmed } = delivery
  const threadId = scope.visibleThreadId ?? scope.threadId
  const sameWorkspace = !draft.actorUserId ||
    draft.workspaceId === getActiveWorkspaceId(draft.actorUserId)
  return sameActorAndTenant(draft, scope) && sameWorkspace &&
    (confirmed || threadId === draft.targetThreadId || threadId === draft.createdThreadId)
}

function isChatPostOutage(error: unknown): boolean {
  return error instanceof ChatApiRequestError
    ? isChatGatewayUnavailable(error.status)
    : isRecoverableBrowserTransportError(error)
}

function allowsSinglePostRetry(error: unknown): boolean {
  return toChatAppError(error).retryable &&
    (!(error instanceof ChatApiRequestError) || RETRYABLE_CHAT_SEND_STATUS_CODES.has(error.status))
}

function waitForPostRetry(delivery: ActiveDelivery, delayMs: number): Promise<void> {
  const { signal } = delivery.controller
  signal.throwIfAborted()
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', finish)
      delivery.retryNow = undefined
      resolve()
    }
    const timer = setTimeout(finish, delayMs)
    delivery.retryNow = finish
    signal.addEventListener('abort', finish, { once: true })
  })
}

/**
 * The cache entry a turn sent before its thread exists is written under.
 *
 * It is the empty string on purpose, not a sentinel of its own: `ChatScreen` reads
 * `useChatMessages(threadId)` with `threadId === ''` while no conversation is open, so this is
 * already the key that screen is subscribed to. Writing anywhere else would put the turn in a cache
 * entry nothing renders, which is exactly the round trip this avoids. The query itself is
 * `enabled: false` at that id, so nothing fetches it — it only ever holds what is written here, and
 * the screen releases it once the real id is rendered.
 */
const NO_THREAD_YET = ''

/** The turn as the conversation should already show it, in the transport's own row shape. */
function optimisticUserRow(
  id: string,
  threadId: string,
  content: string,
  uploads: readonly ChatUploadAttachment[] = []
): ChatMessage {
  const createdAt = new Date().toISOString()
  return {
    id,
    thread_id: threadId,
    role: 'user',
    content,
    reasoning_content: null,
    used_snippets: null,
    sources: null,
    /* The same projection the stored row will carry, so the chips do not appear a round trip late. */
    ...(uploads.length > 0
      ? {
          attachments: uploads.map((upload, index) => ({
            id: `${id}-attachment-${index}`,
            type: 'asset' as const,
            ref_id: upload.asset_id,
            asset_id: upload.asset_id,
            asset_version_id: upload.asset_version_id,
            filename: upload.filename,
            mime: upload.mime,
            size_bytes: upload.size_bytes,
            display_order: index,
            readiness: upload.readiness,
            created_at: createdAt,
          })),
        }
      : {}),
    created_at: createdAt,
  }
}

/**
 * Seed the created thread before the screen adopts it. The old optimistic key stays readable
 * until ChatScreen has rendered the new owner and releases it in its existing lifecycle.
 */
function adoptThread(
  queryClient: ReturnType<typeof useQueryClient>,
  threadId: string,
  adopt: (threadId: string) => void
): readonly unknown[] {
  const placeholderKey = chatScreenQueryKeys.messages(NO_THREAD_YET)
  const adoptedKey = chatScreenQueryKeys.messages(threadId)
  const carried = queryClient.getQueryData<ChatMessage[]>(placeholderKey) ?? []

  queryClient.setQueryData(adoptedKey, (rows: ChatMessage[] = []) => [
    ...rows,
    ...carried.map((row) => ({ ...row, thread_id: threadId })),
  ])
  adopt(threadId)

  return adoptedKey
}

export function useChatSend(options: UseChatSendOptions): ChatSendController {
  const queryClient = useQueryClient()
  const createThread = useCreateThread(true)
  const createMessage = useCreateMessage(true)
  const updateThread = useUpdateThread()
  const generateTitle = useGenerateThreadTitle()

  /**
   * The queue is a ref, and the count beside it is the only part that renders.
   *
   * Holding the drafts in state would put them in the dependency list of the effect that drains
   * them, and that effect would then re-run on every render that touched the queue — including the
   * renders its own draining causes. The ref makes the chain explicit instead: a delivery finishes
   * and asks for the next one, and nothing else can start a second drain.
   */
  const queueRef = useRef<QueuedDraft[]>([])
  const [queued, setQueued] = useState<readonly QueuedDraft[]>([])
  const [ownSend, setOwnSend] = useState<{ turnId: string; nth: number } | null>(null)
  const deliveryRef = useRef<ActiveDelivery | null>(null)
  const replayableDrafts = useRef<QueuedDraft[]>([])
  const [unacceptedDelivery, setUnacceptedDelivery] = useState<QueuedDraft | null>(null)
  const [unconfirmedDraft, setUnconfirmedDraft] = useState<QueuedDraft | null>(null)
  const [isSending, setIsSending] = useState(false)
  const [sendingThreadId, setSendingThreadId] = useState<string | null>(null)
  const [sendingTenantScopeId, setSendingTenantScopeId] = useState<string | null>(null)

  /* Keep the current owner and callbacks available without rebuilding the send controller.
     The draft itself retains its original transport inputs. */
  const optionsRef = useRef(options)
  optionsRef.current = options
  const mutationsRef = useRef({ createThread, createMessage, updateThread, generateTitle })
  mutationsRef.current = { createThread, createMessage, updateThread, generateTitle }

  /**
   * Threads whose title is still today's verbatim one and is waiting on real signal to be
   * replaced — added the moment a new thread is named, removed (by whichever fires first) once
   * either the assistant's first completed reply lands (see the `persistedMessageId` effect
   * below) or the user's second message is sent (see the `!isNewThread` branch in `deliver`).
   * A ref, not state: nothing here should ever cause a re-render on its own.
   */
  const pendingTitleThreadIdsRef = useRef<Set<string>>(new Set())
  /* A completed session survives ordinary re-renders and URL changes. Its reply must refresh the
     read model once, not once for every thread id the screen shows while that session is retained. */
  const invalidatedPersistedMessageIdRef = useRef<string | null>(null)

  /** Fires the real-title generation once, off the critical path, and never on a thread that
   *  isn't (or is no longer) waiting for it. */
  const requestGeneratedTitle = useCallback((threadId: string) => {
    if (!pendingTitleThreadIdsRef.current.has(threadId)) return
    pendingTitleThreadIdsRef.current.delete(threadId)
    void mutationsRef.current.generateTitle.mutateAsync(threadId).catch(() => undefined)
  }, [])

  const returnDraft = useCallback((draft: QueuedDraft, error: unknown, threadId: string) => {
    const { actorUserId, onUploadsReturned, onSendFailed } = optionsRef.current
    if (actorUserId !== draft.actorUserId) return
    if (draft.discussion && (draft.uploads.length || draft.assetIds.length)) {
      onUploadsReturned?.(draft.uploads, threadId, draft.targetTenantScopeId, draft.discussion.draftKey)
    } else if (draft.uploads.length > 0 || draft.assetIds.length > 0) {
      onUploadsReturned?.(draft.uploads, threadId, draft.targetTenantScopeId)
    }
    if (draft.selectedAnswerId) onSendFailed(draft.text, error, threadId, draft.targetTenantScopeId, draft.discussion, draft.selectedAnswerId)
    else if (draft.discussion) onSendFailed(draft.text, error, threadId, draft.targetTenantScopeId, draft.discussion)
    else onSendFailed(draft.text, error, threadId, draft.targetTenantScopeId)
  }, [])

  const deliver = useCallback(
    async (draft: QueuedDraft, onPosted?: () => void) => {
      const {
        uploads, assetIds, onAccepted, targetThreadId, targetTenantScopeId, actorUserId,
        workspaceId, modelCode, aiSettings, preserveThreadSettings, thinkingChoice, enginePresetKey,
        history, clientThreadId, messageRequestKey,
      } = draft
      const { createThread: create, createMessage: persist, updateThread: rename } = mutationsRef.current
      const { session, onThreadCreated, onProvisionalThreadDeleted, onSendAccepted } = optionsRef.current
      const delivery: ActiveDelivery = {
        draft, controller: new AbortController(), confirmed: false, posted: false, stopRequested: false,
        stopAtCore: () => {
          const stopping = delivery.stopping ??= optionsRef.current.stopSentMessage(threadId, messageRequestKey)
          // The delivery reads the outcome when it ends; until then a failure is not unhandled.
          stopping.catch(() => undefined)
          return stopping
        },
      }
      deliveryRef.current = delivery
      const { signal } = delivery.controller
      const sendScope = { tenantId: targetTenantScopeId, signal, onPosted: () => {} }
      const text = draft.text.trim()
      /* `content` is the trimmed turn; move the pasted offsets with it so a block never marks a
         character outside its own words. */
      const leadingTrim = draft.text.length - draft.text.trimStart().length
      const pastedBlocks = draft.pastedBlocks.flatMap((block) => {
        const start = block.start - leadingTrim
        const end = block.end - leadingTrim
        return start >= 0 && end <= text.length ? [{ start, end }] : []
      })
      let threadId = draft.createdThreadId ?? targetThreadId
      // A slow login must still expose the Stop control. Do not force the entire
      // conversation to render synchronously in the submit event.
      startTransition(() => {
        setUnacceptedDelivery(draft)
        setSendingThreadId(threadId)
        setSendingTenantScopeId(targetTenantScopeId)
        setIsSending(true)
      })
      const takeDraft = () => {
        const take = onPosted
        onPosted = undefined
        take?.()
      }
      const isNewThread = Boolean(clientThreadId)
      let streamTask: Promise<boolean> | null = null
      signal.addEventListener('abort', () => { if (streamTask) session.cancel() }, { once: true })

      const assertScope = () => {
        if (!stillOwnsDelivery(delivery, optionsRef.current)) delivery.controller.abort()
        signal.throwIfAborted()
      }
      // Share the initial session lookup across the normal send. Refresh the memo for each POST
      // replay so a long outage can cross an access token's expiry.
      let sessionMemo = createSessionMemo()
      const authSessionGetter = async () => {
        assertScope()
        const authenticated = await sessionMemo()
        if (actorUserId && authenticated && authenticated.user.id !== actorUserId) {
          delivery.controller.abort()
        }
        assertScope()
        return authenticated
      }

      const postUntilConfirmed = async <T,>(post: () => Promise<T>, singleRetry = false): Promise<T> => {
        let outageRetries = 0
        let singleRetryUsed = false
        for (;;) {
          assertScope()
          try {
            const result = await post()
            assertScope()
            return result
          } catch (error) {
            assertScope()
            takeDraft()
            // Another attempt could store a message the reader has stopped.
            if (delivery.stopRequested) throw error
            let delayMs: number
            if (isChatPostOutage(error)) {
              delayMs = OUTAGE_RETRY_DELAYS_MS[outageRetries] ?? 5_000
              outageRetries += 1
            } else if (singleRetry && !singleRetryUsed && allowsSinglePostRetry(error)) {
              delayMs = 3_000
              singleRetryUsed = true
            } else {
              throw error
            }
            await waitForPostRetry(delivery, delayMs)
            if (delivery.stopRequested) throw error
            sessionMemo = createSessionMemo()
          }
        }
      }

      // Publish this phase before mutateAsync is observable; it ends before assistant streaming.
      let settlePersistence = () => {}
      const persistencePhase = new Promise<void>((resolve) => {
        settlePersistence = resolve
      })
      let optimisticId: string | null = null
      let messagesKey: readonly unknown[] = chatScreenQueryKeys.messages(threadId)
      let acceptedMessageId: string | null = null
      const confirmAcceptance = (messageId: string) => {
        if (acceptedMessageId) return
        acceptedMessageId = messageId
        delivery.confirmed = true
        setUnacceptedDelivery(null)
        onSendAccepted?.(uploads, assetIds)
        onAccepted?.()
        if (delivery.stopRequested) void delivery.stopAtCore()
      }

      try {
        // Publish the optimistic row after fetch starts, without waiting for the
        // response. The query cache and stream both have synchronous React readers.
        optimisticId = pendingRowId(messageRequestKey)
        const optimistic = optimisticUserRow(optimisticId, threadId, text, uploads)
        let visible = false
        const showPending = () => {
          if (visible || signal.aborted) return
          visible = true
          takeDraft()
          queryClient.setQueryData(messagesKey, (rows: ChatMessage[] = []) => [...rows, optimistic])
        }
        sendScope.onPosted = showPending
        if (!threadId && clientThreadId) {
          /* `/chat` opens no entity context, so the thread is created bare and the hook fills the
             backend's required defaults. The title follows the first message, not this call. */
          const thread = await postUntilConfirmed(() => create.mutateAsync({
            context_type: 'none',
            context_id: null,
            client_thread_id: clientThreadId,
            ...(aiSettings !== undefined ? { ai_settings: aiSettings } : {}),
            sessionGetter: authSessionGetter,
            sendScope,
          }))
          threadId = thread.id
          draft.createdThreadId = threadId
          /* Change ownership before the route adopts the new thread, so no render can briefly
             detach the honest preflight row from the conversation it is creating. */
          setSendingThreadId(threadId)
          messagesKey = adoptThread(queryClient, threadId, (createdId) =>
            onThreadCreated(createdId, targetTenantScopeId)
          )
        }

        /* The mutation replaces this exact optimistic row with its saved ID in one cache write,
           so persistence never paints a second user bubble beside the first. */
        const messageInput = {
          threadId,
          idempotencyKey: messageRequestKey,
          sendScope,
          optimisticMessageId: optimisticId,
          persistencePhase,
          data: {
            content: text,
            ...(draft.selectedAnswerId ? { selected_answer_id: draft.selectedAnswerId } : {}),
            ...(draft.companionPage ? { companion_page: draft.companionPage } : {}),
            ...(preserveThreadSettings ? { preserve_thread_settings: true } : {}),
            ...(isNewThread ? { provisional_thread: true } : {}),
            ...(aiSettings !== undefined ? aiSettings : modelCode ? { model: modelCode } : {}),
            ...(aiSettings !== undefined ? {} : enginePresetKey
              ? { engine_preset: enginePresetKey }
              : thinkingChoice
                ? { thinking: thinkingChoice }
                : {}),
            ...(uploads.length > 0
              ? { upload_draft_ids: uploads.map((upload) => upload.upload_draft_id) }
              : {}),
            ...(assetIds.length > 0 ? { asset_ids: [...assetIds] } : {}),
            ...(pastedBlocks.length > 0
              ? {
                  pasted_blocks: pastedBlocks.map((block) => ({
                    start: block.start,
                    end: block.end,
                    author_label: 'unbekannt',
                  })),
                }
              : {}),
          },
          sessionGetter: authSessionGetter,
        }
        // Reserve delivery synchronously above. Only the transport knows when
        // authentication has finished and the browser actually has the request.
        const posted = new Promise<void>(resolve => {
          sendScope.onPosted = () => {
            delivery.posted = true
            resolve()
          }
        })
        const saving = postUntilConfirmed(() => persist.mutateAsync(messageInput), true)
        await Promise.race([posted, saving])
        assertScope()
        showPending()
        /* From here the stream's own `streamPhase` carries the in-flight signal (WorkTimeline,
           the streaming draft), so the pre-stream "sending" notice steps aside before it starts. */
        setIsSending(false)
        streamTask = session.start(
          {
            ...toStreamRequest({
              threadId,
              messageRequestKey,
              history,
              text,
              enginePresetKey,
              sessionGetter: authSessionGetter,
            }),
            onArtifactPreviewReady: (event) => {
              if (!actorUserId || event.thread_id !== threadId ||
                  (event.tenant_id !== undefined && event.tenant_id !== targetTenantScopeId)) return
              const isCurrentScope = () => !!targetTenantScopeId &&
                optionsRef.current.tenantScopeId === targetTenantScopeId &&
                optionsRef.current.actorUserId === actorUserId &&
                getActiveWorkspaceId(actorUserId) === workspaceId
              // A failed hint read must not interrupt the reply; the existing polling is the fallback.
              void refreshArtifactPreview(queryClient, event.revision_ref,
                { userId: actorUserId, workspaceId }, isCurrentScope).catch(() => undefined)
            },
            onTurnAccepted: (event) => {
              if (signal.aborted || !targetTenantScopeId || !stillOwnsDelivery(delivery, optionsRef.current) ||
                  event.tenant_id !== targetTenantScopeId || event.thread_id !== threadId ||
                  event.message_request_key !== messageRequestKey) return false
              confirmAcceptance(event.user_message_id)
              /* Acceptance is the stream telling us the turn exists; one read, not a poll, keeps
                 the thread's processing state current while the stream owns the turn (21.78). */
              void queryClient.invalidateQueries({ queryKey: chatScreenQueryKeys.thread(threadId) })
              if (event.chat_settings && !preserveThreadSettings) optionsRef.current.onChatSettingsResolved?.(event.chat_settings, threadId, targetTenantScopeId)
              return true
            },
            onPersistedRow: (message, event) => {
              // The captured send owns this callback even after navigation; tenant changes revoke it.
              if (signal.aborted || !targetTenantScopeId || !stillOwnsDelivery(delivery, optionsRef.current) ||
                  event.tenant_id !== targetTenantScopeId || event.thread_id !== threadId ||
                  event.user_message_id !== acceptedMessageId || !event.chat_turn_id ||
                  message.thread_id !== threadId || message.chat_turn_id !== event.chat_turn_id ||
                  message.chat_turn_user_message_id !== acceptedMessageId || message.role !== 'assistant' ||
                  typeof message.id !== 'string' ||
                  !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(message.id)) return false
              // Default cancellation restores state synchronously before the durable upsert.
              // revert:false lets its later CancelledError overwrite this successful cache write.
              void queryClient.cancelQueries({ queryKey: messagesKey, exact: true })
              queryClient.setQueryData<ChatTransportMessageRow[]>(messagesKey, (rows = []) => {
                const index = rows.findIndex((row) => row.id === message.id)
                if (index < 0) return [...rows, message]
                return rows.map((row, position) => position === index ? message : row)
              })
              return true
            },
          }
        )
        const saved = await saving
        if (acceptedMessageId && acceptedMessageId !== saved.id) {
          throw new Error('Chat acceptance does not match the persisted message.')
        }
        confirmAcceptance(saved.id)
        optionsRef.current.session.bindAcceptedMessageId(saved.id)
        queryClient.setQueryData(messagesKey, (rows: ChatMessage[] = []) =>
          rows.filter((row) => row.id !== optimisticId)
        )
        optimisticId = null
        settlePersistence()

        if (isNewThread) {
          const title = deriveThreadTitle(text)
          if (title) {
            /* A thread that could not be named still works; only its Recents row reads as unnamed,
               so a failure here must not fail the message that succeeded. */
            void rename
              .mutateAsync({ id: threadId, data: { title }, sessionGetter: authSessionGetter })
              .catch(() => undefined)
            /* Waits for real signal before trying for a better title — see the module comment
               and `requestGeneratedTitle` above. */
            pendingTitleThreadIdsRef.current.add(threadId)
          }
        } else {
          /* The user's second message in this thread is itself signal enough to title from, even
             if the assistant hasn't answered the first one yet. Whichever of this and the
             `persistedMessageId` effect below reaches the thread first wins; the other becomes a
             no-op via the pending-set check inside `requestGeneratedTitle`. */
          requestGeneratedTitle(threadId)
        }

        await streamTask
        // A disconnected observer rejoins the accepted turn by message ID, even when the POST
        // succeeded on its first attempt.
        if (!signal.aborted && session.getState().phase === 'interrupted') {
          await session.resume(saved.id)
        }
      } catch (error) {
        takeDraft()
        const cleanupOutcome = toChatAppError(error).params[CHAT_PROVISIONAL_THREAD_CLEANUP_PARAM]
        // A stopped request or a retryable failure may already have reached Core.
        const mayHaveArrived = cleanupOutcome !== 'deleted' &&
          (isAbortError(error) || isChatPostOutage(error) || allowsSinglePostRetry(error))
        /* Only Core knows whether a stopped message arrived although its request failed, and it stops the
           turn in the same step. If Core cannot be asked, the text goes back as after any failed send. */
        if (delivery.stopRequested && !delivery.confirmed && mayHaveArrived &&
            await delivery.stopAtCore().catch(() => false) && !delivery.confirmed) {
          delivery.confirmed = true
          onSendAccepted?.(uploads, assetIds)
          onAccepted?.()
        }
        if (streamTask) {
          if (!signal.aborted) session.cancel()
          await streamTask
        }
        if (optimisticId) {
          const pendingId = optimisticId
          queryClient.setQueryData(messagesKey, (rows: ChatMessage[] = []) =>
            rows.filter((row) => row.id !== pendingId)
          )
        }
        settlePersistence()
        if (
          isNewThread &&
          threadId &&
          isChatProvisionalThreadCleanupOutcome(cleanupOutcome) &&
          cleanupOutcome === 'deleted'
        ) {
          onProvisionalThreadDeleted(threadId, targetTenantScopeId)
        }
        const failureOwnerThreadId =
          isNewThread && cleanupOutcome === 'deleted' ? NO_THREAD_YET : threadId
        if (!delivery.confirmed && !queueRef.current.includes(draft)) {
          if (mayHaveArrived) replayableDrafts.current.push(draft)
          // The reader asked for the message back, so its failed request is not an error to report.
          returnDraft(draft, delivery.stopRequested ? new DOMException('Stopped by the reader.', 'AbortError') : error,
            failureOwnerThreadId)
        } else if (delivery.confirmed && optimisticId) {
          void queryClient.invalidateQueries({ queryKey: messagesKey, exact: true })
        }
      } finally {
        settlePersistence()
        // The next message leaves only after the stop of this one is answered.
        await delivery.stopping?.catch(() => undefined)
        if (delivery.stopRequested && delivery.confirmed && queueRef.current.includes(draft)) {
          // The same words were sent again after the stop: a new message, since this key names the stopped one.
          queueRef.current = queueRef.current.map(waiting => waiting === draft
            ? { ...draft, targetThreadId: threadId, clientThreadId: undefined, messageRequestKey: crypto.randomUUID() }
            : waiting)
          setQueued([...queueRef.current])
        }
        deliveryRef.current = null
        setUnacceptedDelivery(null)
        setIsSending(false)
        setSendingThreadId(null)
        setSendingTenantScopeId(null)
      }
    },
    [queryClient, requestGeneratedTitle, returnDraft]
  )

  /** True while a draft has to wait: no connection, or a turn this tab already owns. */
  const isBlocked = useCallback(() => {
    const { isOffline, isTurnInFlight } = optionsRef.current
    return isOffline || isTurnInFlight || Boolean(deliveryRef.current)
  }, [])

  /**
   * Sends the next queued draft, and asks for the one after it when that turn is done.
   *
   * One at a time, in the order they were written: a reconnect does not fire three turns at once,
   * and the draft behind the current one waits for it rather than racing it.
   */
  const flushRef = useRef<() => void>(() => undefined)
  const flush = useCallback(() => {
    if (isBlocked()) return

    /* Scope is part of queue identity. A draft for tenant A may wait while tenant B continues;
       otherwise one foreign head entry blocks every later local draft indefinitely. Order remains
       FIFO inside each exact tenant/thread owner. */
    const nextIndex = queueRef.current.findIndex(
      (candidate) => ownsConversation(candidate, optionsRef.current) &&
        (!candidate.actorUserId || candidate.workspaceId === getActiveWorkspaceId(candidate.actorUserId))
    )
    if (nextIndex < 0) return
    const [next] = queueRef.current.splice(nextIndex, 1)
    if (!next) return
    // It waited for its turn on purpose; only from now on can it be late.
    next.submittedAt = Date.now()
    setQueued([...queueRef.current])

    void deliver(next).then(() => flushRef.current())
  }, [deliver, isBlocked])
  flushRef.current = flush

  const send = useCallback(
    (
      text: string,
      uploads: readonly ChatUploadAttachment[] = [],
      assetIds: readonly string[] = [],
      onAccepted?: () => void,
      turnSettings?: ChatOverrides,
      pastedBlocks: readonly ChatPastedBlock[] = [],
      discussion?: CompanionDiscussion,
      selectedAnswerId?: string,
      onPosted?: () => void
    ): ChatSendOutcome => {
      /* A turn needs words or a file. An attachment alone is sent with empty content. */
      if (!text.trim() && uploads.length === 0 && assetIds.length === 0) return 'empty'

      const scope = optionsRef.current
      const {
        actorUserId, threadId, tenantScopeId, history, aiSettings, modelCode, thinkingChoice,
        enginePresetKey,
      } = scope
      const workspaceId = actorUserId ? getActiveWorkspaceId(actorUserId) : null
      // Capture the route and explicit selection with this turn, including while offline.
      const todayCard = discussion?.card
      const companionPage = scope.companionPage && {
        ...scope.companionPage,
        ...(todayCard && scope.companionPage.path === '/today'
          ? { today_card: { id: todayCard.id, text: todayCard.text } } : {}),
      }
      const matches = (draft: QueuedDraft) =>
        ownsConversation(draft, scope) && draft.workspaceId === workspaceId && draft.text === text &&
        draft.selectedAnswerId === selectedAnswerId &&
        JSON.stringify(draft.companionPage) === JSON.stringify(companionPage) &&
        draft.uploads.length === uploads.length &&
        draft.uploads.every((upload, index) => upload.upload_draft_id === uploads[index]?.upload_draft_id) &&
        draft.assetIds.length === assetIds.length &&
        draft.assetIds.every((assetId, index) => assetId === assetIds[index]) &&
        draft.pastedBlocks.length === pastedBlocks.length &&
        draft.pastedBlocks.every(
          (block, index) =>
            block.start === pastedBlocks[index]?.start && block.end === pastedBlocks[index]?.end
        )

      const activeDelivery = deliveryRef.current
      if (activeDelivery && !activeDelivery.confirmed && matches(activeDelivery.draft)) {
        if (!activeDelivery.controller.signal.aborted && !activeDelivery.stopRequested) {
          activeDelivery.retryNow?.()
          return 'reused'
        }
        if (!queueRef.current.includes(activeDelivery.draft)) {
          queueRef.current.push(activeDelivery.draft)
          setQueued([...queueRef.current])
        }
        return 'queued'
      }
      if (queueRef.current.some(matches)) {
        flushRef.current()
        return 'reused'
      }

      const replayIndex = replayableDrafts.current.findIndex(matches)
      const replay = replayIndex < 0 ? undefined : replayableDrafts.current.splice(replayIndex, 1)[0]
      const settings = turnSettings ?? aiSettings
      const draft: QueuedDraft = replay ?? {
        text, companionPage, discussion, selectedAnswerId,
        pastedBlocks: pastedBlocks.map((block) => ({ ...block })),
        uploads: uploads.map((upload) => ({ ...upload })),
        assetIds: [...assetIds],
        onAccepted,
        targetThreadId: threadId,
        targetTenantScopeId: tenantScopeId,
        actorUserId,
        workspaceId,
        modelCode,
        aiSettings: settings ? { ...settings } : undefined,
        preserveThreadSettings: turnSettings !== undefined,
        thinkingChoice,
        enginePresetKey,
        history,
        clientThreadId: threadId ? undefined : crypto.randomUUID(),
        messageRequestKey: crypto.randomUUID(),
        submittedAt: Date.now(),
      }
      if (isBlocked()) {
        queueRef.current.push(draft)
        setQueued([...queueRef.current])
        return 'queued'
      }

      void deliver(draft, () => {
        setOwnSend(last => ({ turnId: pendingRowId(draft.messageRequestKey), nth: (last?.nth ?? 0) + 1 }))
        onPosted?.()
      }).then(() => flushRef.current())
      return 'sent'
    },
    [deliver, isBlocked]
  )

  const visibleDelivery = unacceptedDelivery && ownsConversation(unacceptedDelivery, options)
    ? unacceptedDelivery
    : null
  const pendingDraft = visibleDelivery ?? queueRef.current.find((draft) => ownsConversation(draft, options))
  // Behind an answer a message is not unconfirmed, however long the answer takes: it stands in the
  // conversation as waiting.
  const waitsForTurn = !visibleDelivery && options.isTurnInFlight && !options.isOffline

  useEffect(() => {
    if (!pendingDraft || waitsForTurn) return
    const delay = UNCONFIRMED_NOTICE_MS - (Date.now() - pendingDraft.submittedAt)
    const timer = setTimeout(() => setUnconfirmedDraft(pendingDraft), Math.max(0, delay))
    return () => clearTimeout(timer)
  }, [pendingDraft, waitsForTurn])

  const retryUnconfirmedSend = useCallback(() => {
    const activeDelivery = deliveryRef.current
    if (pendingDraft && activeDelivery?.draft === pendingDraft) activeDelivery.retryNow?.()
    else flushRef.current()
  }, [pendingDraft])

  const takeBack = useCallback((draft: QueuedDraft | undefined) => {
    const index = draft ? queueRef.current.indexOf(draft) : -1
    if (!draft || index < 0) return
    queueRef.current.splice(index, 1)
    setQueued([...queueRef.current])
    optionsRef.current.onDraftWithdrawn({
      key: draft.messageRequestKey,
      text: draft.text,
      threadId: draft.createdThreadId ?? draft.targetThreadId,
      tenantScopeId: draft.targetTenantScopeId,
      uploads: draft.uploads,
      assetIds: draft.assetIds,
      pastedBlocks: draft.pastedBlocks,
      discussion: draft.discussion,
      selectedAnswerId: draft.selectedAnswerId,
    })
  }, [])
  const withdrawQueuedDraft = useCallback((key: string) => {
    takeBack(queueRef.current.find(draft => draft.messageRequestKey === key))
  }, [takeBack])
  const queuedDrafts = useMemo(
    () => queued
      .filter(draft => ownsConversation(draft, options))
      .map(draft => ({
        key: draft.messageRequestKey,
        text: draft.text,
        fileCount: draft.uploads.length + draft.assetIds.length,
      })),
    // Only what `ownsConversation` reads; the options are a new object with every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [queued, options.actorUserId, options.tenantScopeId, options.threadId, options.visibleThreadId]
  )

  const cancelUnconfirmedSend = useCallback(() => {
    if (!pendingDraft) return
    const activeDelivery = deliveryRef.current
    if (activeDelivery?.draft === pendingDraft) {
      // Before the message request has left, nothing can have arrived.
      if (!activeDelivery.posted && !activeDelivery.confirmed) {
        activeDelivery.controller.abort()
        return
      }
      activeDelivery.stopRequested = true
      if (activeDelivery.confirmed) void activeDelivery.stopAtCore()
      else activeDelivery.retryNow?.()
      return
    }
    takeBack(pendingDraft)
  }, [pendingDraft, takeBack])

  useEffect(() => {
    const revokeChangedScope = () => {
      const activeDelivery = deliveryRef.current
      if (activeDelivery && !stillOwnsDelivery(activeDelivery, optionsRef.current)) {
        activeDelivery.controller.abort()
      }
    }
    revokeChangedScope()
    window.addEventListener(ACTIVE_WORKSPACE_CHANGE_EVENT, revokeChangedScope)
    window.addEventListener('storage', revokeChangedScope)
    return () => {
      window.removeEventListener(ACTIVE_WORKSPACE_CHANGE_EVENT, revokeChangedScope)
      window.removeEventListener('storage', revokeChangedScope)
    }
  }, [options.actorUserId, options.tenantScopeId, options.visibleThreadId, options.threadId])

  useEffect(() => () => deliveryRef.current?.controller.abort(), [])

  /* Re-armed only when a reason to wait goes away — a reconnect, or the open turn finishing. */
  useEffect(() => {
    flush()
  }, [flush, options.actorUserId, options.isOffline, options.isTurnInFlight, options.tenantScopeId, options.threadId])

  /* Event rows enter the existing cache immediately. Re-read for complete authoritative
     reconciliation and refresh Recents, whose rows carry the last message and count. */
  const persistedMessageId =
    typeof options.persistedMessage?.id === 'string' ? options.persistedMessage.id : null

  /* Publish this tab's open stream to the query layer. While it is open the lifecycle poll has
     nothing to add; closing it ends the pause. */
  const streamInFlightThreadId =
    options.streamThreadId &&
    (options.streamPhase === 'starting' ||
      options.streamPhase === 'streaming' ||
      options.streamPhase === 'resuming')
      ? options.streamThreadId
      : null
  useEffect(() => {
    if (!streamInFlightThreadId) return
    setChatStreamOpen(streamInFlightThreadId, true)
    return () => setChatStreamOpen(streamInFlightThreadId, false)
  }, [streamInFlightThreadId])

  useEffect(() => {
    if (!persistedMessageId || !options.streamThreadId) return
    if (invalidatedPersistedMessageIdRef.current === persistedMessageId) return
    invalidatedPersistedMessageIdRef.current = persistedMessageId
    queryClient.invalidateQueries({
      queryKey: chatScreenQueryKeys.messages(options.streamThreadId),
    })
    // The settled lifecycle state lands with the reply; the stream paused its poll (21.78).
    queryClient.invalidateQueries({ queryKey: chatScreenQueryKeys.thread(options.streamThreadId) })
    queryClient.invalidateQueries({ queryKey: chatScreenQueryKeys.threads })
    /* The assistant's first completed reply is the primary real-title trigger (see the module
       comment); this runs after the reply is already on screen, never before it. */
    requestGeneratedTitle(options.streamThreadId)
  }, [options.streamThreadId, persistedMessageId, queryClient, requestGeneratedTitle])

  /**
   * The same re-read for a turn that ended *badly* without ever handing over a reply.
   *
   * The invalidation above is the only thing that ever put an answer on screen, and it fires on the
   * persisted message alone. A turn that ends `interrupted` or `cancelled` therefore leaves the
   * conversation showing whatever it showed before — including when a reply had in fact been
   * written, which is exactly what happens when a run in the background outlives the session's
   * re-attaches, or when the server can no longer serve the re-attach at all.
   *
   * Deliberately not `completed`: that is a turn the server ended on purpose, having already said
   * everything it meant to say on the stream, and re-reading the thread behind every ordinary turn
   * would be a request per turn for nothing. This is a floor under a failure, not a poll.
   */
  const turnFailed = options.streamPhase === 'interrupted' || options.streamPhase === 'cancelled'

  useEffect(() => {
    if (!turnFailed || persistedMessageId || !options.streamThreadId) return
    queryClient.invalidateQueries({
      queryKey: chatScreenQueryKeys.messages(options.streamThreadId),
    })
    queryClient.invalidateQueries({ queryKey: chatScreenQueryKeys.thread(options.streamThreadId) })
    queryClient.invalidateQueries({ queryKey: chatScreenQueryKeys.threads })
  }, [options.streamThreadId, persistedMessageId, queryClient, turnFailed])

  return useMemo(
    () => ({
      send,
      ownSend,
      queuedCount: queued.length,
      queuedDrafts,
      withdrawQueuedDraft,
      hasPendingSend: Boolean(pendingDraft),
      awaitingAcceptance: Boolean(visibleDelivery),
      unconfirmedSend: pendingDraft && unconfirmedDraft === pendingDraft
        ? { key: pendingDraft.messageRequestKey, text: pendingDraft.text }
        : null,
      retryUnconfirmedSend,
      cancelUnconfirmedSend,
      isSending,
      sendingThreadId,
      sendingTenantScopeId,
    }),
    [
      cancelUnconfirmedSend, isSending, ownSend, pendingDraft, queued.length, queuedDrafts, retryUnconfirmedSend,
      send, sendingTenantScopeId, sendingThreadId, unconfirmedDraft, visibleDelivery, withdrawQueuedDraft,
    ]
  )
}
