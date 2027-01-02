'use client'

/**
 * The `/chat` screen.
 *
 * `SplitLayout` owns the frame: the conversation column is the primary scroller and the sources
 * rail is the secondary one. There is no header band and no history rail — the thread list lives in
 * the shell sidebar under "Recents" (D-1, D-12). The canonical URL is `/chat?conversation=<id>`
 * (D-8).
 *
 * This file is the composition seam, and four decisions made here are load-bearing:
 *
 * - **The source peek is a sibling of `SplitLayout`, never a child of the rail.** The rail unmounts
 *   when `secondaryOpen` is false, and the peek has to survive the rail closing — it is specified
 *   to sit at `right: 16px` in exactly that state.
 * - **One canonical shape for the peek's identity: a source id.** The conversation hands over a
 *   whole `ChatSourceView` and the rail hands over an id; both are adapted here, and `activeSourceId`
 *   is the single piece of state. The source itself is resolved from the pool of everything that is
 *   citable right now — the selected turn's sources and the dossier's.
 * - **An error is rendered once, where it happened.** A stream failure belongs to the conversation
 *   and the pane draws it. This file draws only what the pane cannot know: the thread failing to
 *   load at all.
 * - **Nothing is fetched here.** Data arrives through query hooks over the preserved transport;
 *   every mapping from a transport row to a view model lives in `data/`.
 */

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type DragEvent,
} from 'react'
import { useRouter, useSearchParams } from 'next/navigation'
import { useLocale, useTranslations } from 'next-intl'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import {
  CHAT_OWNER_FEEDBACK_MESSAGE_KEY,
  CHAT_UPLOAD_HARD_MAX_FILES_PER_MESSAGE,
  isAudioUploadMime,
  type ChatOwnerFeedbackRequest,
} from '@sara/contracts'

import { InputDock, SplitLayout, ToastAction, useInputDock, useInputDockAway, type IconName } from '@/design-system'
import { DEFAULT_UI_LOCALE, isUiLocale } from '@/i18n/config'
import { formatDisplayDate, formatDisplayStamp, formatDisplayStampParts } from '@/i18n/formats'
import { getAuthenticatedSession, isAbortError } from '@/lib/auth-utils'
import { CHAT_NEW_CONVERSATION_EVENT, startNewConversation } from '@/lib/chat-navigation'
import { copyTextToClipboard } from '@/lib/clipboard'
import { useCurrentUserAvatarUrl } from '@/lib/current-user-profile'
import { useActivityDestination } from '@/lib/activity/destination'
import { useToast } from '@/lib/toast'
import { audioPresentationSettingsApi } from '@/lib/api/audio-presentation-settings'
import { assetsAPI, type AssetDuplicateMatch } from '@/lib/api/assets'
import { getBriefingStarters, type InitialBriefingStarters } from '@/lib/api/briefing'
import { getActiveWorkspaceId, readActiveWorkspaceCookie } from '@/lib/active-workspace'
import { getCurrentTenant } from '@/lib/api/current-tenant'
import { CHAT_UPLOAD_ACCEPT } from '@/lib/chat-upload'
import { canOpenProcessSettings, getChatFileLimitBytes } from '@/lib/chat-upload-limits'
import {
  cancelActiveChatRun,
  stopSentChatMessage,
  ChatApiRequestError,
  chatQueryKeys,
  rateChatMessage,
  readStoredReply,
  retryChatAnswer,
  useBranchThread,
  useChatAnswerVariantPages,
  useChatEnginePresets,
  useChatThinkingOptions,
  type ChatOverrides,
  useUpdateThread,
  useChatMessages,
  useChatOlderMessages,
  useChatSnapshotPreview,
  useChatThread,
  useCreateThread,
  useCurrentChatTenantId,
  useDeleteMessage,
  useToggleMessageContext,
  watchChatTurn,
  isChatStreamOpen,
  type ChatControlledWriteProposal,
  type ChatMessage,
  type ChatUploadAttachment,
  type ChatWaitingTurn,
} from '@/lib/chat-queries'
import { useAuth } from '@/lib/supabase/auth-context'

import type { CompanionPageContext } from '@/features/companion/companion-page-context'
import { clearThreadRendered, reportThreadRendered, requestHandoff } from '@/features/companion/companion-handoff'
import styles from './ChatScreen.module.css'
import { Composer, DeliveryNotice } from './panes/composer/Composer'
import {
  MODELS_UNAVAILABLE_PALETTE_ENTRY_ID,
  type ComposerUpload,
  type ComposerChatConfiguration,
  type ComposerContextSearch,
  type ComposerFooterNotice,
  type ComposerPaletteScope,
  type ComposerPaletteSection,
  type ComposerPastedBlock,
  type ComposerProps,
  type ComposerStage,
} from './panes/composer/contract'
import { ConversationPane, UNDO_WINDOW_MS, type ChatStreamFault } from './panes/conversation/ConversationPane'
import type { ConversationReading } from './panes/conversation/use-auto-follow'
import type { AnswerVersionNavigation, AnswerVersionTarget } from './panes/conversation/MessageTurn'
import { RESEARCH_RUN_DISMISSED_EVENT } from './panes/conversation/view-models'
import type { WriteProposalAnswer } from './panes/conversation/WriteProposalCard'
import { EntryPane } from './panes/entry/EntryPane'
import { SourcePeek } from './panes/sources/SourcePeek'
import { SourcesRail } from './panes/sources/SourcesRail'
import { ChatHeaderMenu } from './panes/menu/ChatHeaderMenu'
import { useChatList } from './panes/menu/chat-list'
import { TopBarSlot } from './panes/topbar/TopBarSlot'
import { toTranslationValues } from './model/translation-values'
import { ChatStateNotice, type ChatStateKind } from './panes/states/ChatStateNotice'
import { isForbiddenError, isUnansweredRead, toChatAppError } from './data/api-errors'
import { nameChatAnswers, toChatMessageView, toChatMessageViews } from './data/chat-read-model'
import {
  toComposerSkillEntries,
} from './data/composer-read-model'
import { toDossierSourceViews } from './data/dossier-read-model'
import {
  useEvidenceResearchRun,
  type EvidenceResearchIdentity,
} from './data/evidence-research'
import { readWriteProposal } from './data/message-params'
import { createChatStreamSession } from './data/stream-session'
import {
  AudioPresentationChatProvider,
  audioPresentationQueryKeys,
  useAudioPresentationJobs,
} from './data/audio-presentation-jobs'
import { useChatSend, type CompanionDiscussion, type WithdrawnDraft } from './data/use-chat-send'
import { useChatUploads } from './data/use-chat-uploads'
import { ASSET_PICK_CHIP_PREFIX, useChatAssetPicks } from './data/use-chat-asset-picks'
import type { ChatAssetPick } from './data/use-chat-asset-picks'
import {
  isAudioPresentationJobFinished,
  type AudioPresentationJob,
} from '@/lib/api/audio-presentations'
import { formatFileSize } from '@/lib/file-size'
import {
  audioPresentationCurrentStepKey,
  type ChatAudioRequest,
} from './panes/conversation/MessageFiles'
import audioPresentationStyles from './panes/conversation/MessageFiles.module.css'
import { useAnswerWriteProposal } from './data/write-proposals'
import { showsEntryScreen } from './model/entry-visibility'
import {
  conversationOwnerKey, mobileComposerDraftStorageKey, movePendingDrafts, readMobileComposerDrafts,
  scopedComposerDrafts, storedDraftInFront,
} from './model/composer-drafts'
import { localizedStarters, matchingInitialStarters } from './model/initial-starters'
import { dragCarriesFiles, isFileDragActive, nextFileDragDepth } from './model/file-drag'
import { namePastedFiles } from './model/pasted-files'
import { SARA_PORTRAIT_SRC } from './model/portrait'
import { liveMessages, type ChatSourceView } from './model/read-model'
import { useReaderGivenName } from './model/reader-name'
import {
  latestRuntimeEvent,
  runtimeActivity,
  runtimeRetryAvailable,
  type ChatRuntimeEventView,
} from './model/runtime-event'
import { partialCoverageDetail, sourcesEmptyReason } from './model/sources-state'

/** Poll cadence for the stall timer. The interval itself lives in the runtime-event model. */
const RUNTIME_TICK_MS = 5_000
const MESSAGE_LINK_HIGHLIGHT_MS = 1_600

/** Below this the rail is `SplitLayout`'s mobile sheet, and the peek takes the sheet's band. */
const MOBILE_VIEWPORT_QUERY = '(max-width: 767px)'

/** The canonical route. The conversation travels in the query string (D-8). */
const CHAT_ROUTE = '/chat'

/** Stable Core error codes whose single recovery action is a settings route. */
const CHAT_RUNTIME_SETTINGS_ROUTES: Readonly<Record<string, string>> = {
  CHAT_PROVIDER_CREDENTIAL_MISSING: '/settings/integrations#ai-providers',
  CHAT_RUNTIME_MODEL_NOT_CONFIGURED: '/automations?process=model.default',
  /* Compatibility for releases that collapsed both readiness failures into one code. */
  CHAT_RUNTIME_NOT_CONFIGURED: '/settings/integrations#ai-providers',
}

/** How often a read that got no answer is tried again while the input says so. */
const NO_CONNECTION_READ_MS = 30_000

/** One-shot prompt transport. Sending requires the separate, explicit submit marker. */
const PROMPT_PARAM = 'prompt'
const PROMPT_SUBMIT_PARAM = 'submit'

/**
 * The glyph beside each event the screen can raise in the composer's footer.
 *
 * Closed, and paired with the key rather than derived from it: the footer's left slot takes a 12px
 * glyph with a real event, and which glyph it is says whether something failed or is merely
 * waiting.
 */
const SCREEN_EVENT_ICON: Readonly<Record<string, IconName>> = {
  'chat.events.withdrawSucceeded': 'status.info',
  'chat.events.cancelFailed': 'status.warning',
  'chat.events.cancelNoActiveRun': 'status.info',
  'chat.events.cancelSucceeded': 'status.info',
  'chat.events.copyFailed': 'status.warning',
  'chat.events.sendFailed': 'status.warning',
  'chat.events.uploadInProgress': 'status.info',
}

/** Stable empty lists, so a conversation without recordings never re-keys a hook. */
const NO_ASSET_IDS: readonly string[] = []

/** Re-renders on a fixed cadence so the stall timer advances without a runtime event. */
/** The placeholders of "Answer from today 14:05" / "Answer on 02/01 at 14:05". */
function answerStamp(locale: string, at: Date | string) {
  const { today, date, time } = formatDisplayStampParts(locale, at)
  return { today: today ? 'yes' : 'no', date, time }
}

function useRuntimeTick(enabled: boolean): number {
  const [nowMs, setNowMs] = useState(() => Date.now())

  useEffect(() => {
    if (!enabled) return
    const handle = window.setInterval(() => setNowMs(Date.now()), RUNTIME_TICK_MS)
    return () => window.clearInterval(handle)
  }, [enabled])

  return nowMs
}

function subscribeToConnection(onChange: () => void): () => void {
  window.addEventListener('online', onChange)
  window.addEventListener('offline', onChange)
  return () => {
    window.removeEventListener('online', onChange)
    window.removeEventListener('offline', onChange)
  }
}

/**
 * Whether the browser reports itself offline. Offline is a composer state — one line in the event
 * slot, draft kept, Send still enabled — so the screen only has to report the fact.
 */
function useIsOffline(): boolean {
  return useSyncExternalStore(
    subscribeToConnection,
    () => typeof navigator !== 'undefined' && navigator.onLine === false,
    () => false
  )
}

function matchMobileViewport(): MediaQueryList | null {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return null
  return window.matchMedia(MOBILE_VIEWPORT_QUERY)
}

function subscribeToViewport(onChange: () => void): () => void {
  const query = matchMobileViewport()
  query?.addEventListener('change', onChange)
  return () => query?.removeEventListener('change', onChange)
}

/** True while the rail is the mobile sheet rather than a column. */
function useIsMobileViewport(): boolean {
  return useSyncExternalStore(
    subscribeToViewport,
    () => matchMobileViewport()?.matches === true,
    () => false
  )
}

/** Stable identity, so handing the pane "no run" never looks like a new list. */
const NO_RUNTIME_EVENTS: ChatRuntimeEventView[] = []

type DraftPaste = ComposerPastedBlock & { draftKey?: string }

export interface CompanionDraftMemory {
  current: { discussion: CompanionDiscussion; original: string; pastes: DraftPaste[] } | null
}

export interface ComposerDraftRequest {
  todayCard?: CompanionDiscussion['card']
  id: number
  text: string
}

export function ChatScreen({
  initialStarters = null, variant = 'chat', fixedThreadId, proactiveSendDisabled = false, beforeSend,
  companionPage, discussionMemory, composerDraftRequest, onComposerDraftConsumed,
}: {
  initialStarters?: InitialBriefingStarters | null
  variant?: 'chat' | 'proactive' | 'companion'
  fixedThreadId?: string
  proactiveSendDisabled?: boolean
  beforeSend?: (signal: AbortSignal) => Promise<unknown>
  companionPage?: CompanionPageContext
  discussionMemory?: CompanionDraftMemory
  composerDraftRequest?: ComposerDraftRequest | null
  onComposerDraftConsumed?: (id: number) => void
} = {}) {
  const isProactive = variant === 'proactive'
  const isCompanion = variant === 'companion'
  const isFixedConversation = isProactive || isCompanion
  const prepareSend = useCallback(async () => {
    if (!beforeSend) return
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        Promise.resolve().then(() => beforeSend(controller.signal)).catch(() => undefined),
        new Promise<void>(resolve => { timer = setTimeout(() => { controller.abort(); resolve() }, 1500) }),
      ])
    } finally { clearTimeout(timer) }
  }, [beforeSend])
  const sendDisabled = isProactive && proactiveSendDisabled
  const t = useTranslations('chat')
  /* Upload refusals arrive as fully qualified catalogue keys, like the composer's footer events. */
  const tRoot = useTranslations()
  const { toast } = useToast()
  const duplicateDeleteTimersRef = useRef(new Map<string, ReturnType<typeof setTimeout>>())
  const rawLocale = useLocale()
  const locale = isUiLocale(rawLocale) ? rawLocale : DEFAULT_UI_LOCALE
  const router = useRouter()
  const searchParams = useSearchParams()
  const queryClient = useQueryClient()
  // No fetch here. The shell already reads the authoritative `user_profiles` name and publishes it;
  // this hook takes that word and falls back to the session metadata when the screen is mounted
  // without a shell. A reader with no usable name yields null and the headline stays unaddressed.
  // See `model/reader-name.ts` for the full source chain and why a login is never a name.
  const { user, loading: authLoading } = useAuth()
  const readerGivenName = useReaderGivenName(user)
  const readerAvatarUrl = useCurrentUserAvatarUrl(user)
  /**
   * The thread this screen is showing.
   *
   * The URL is the source of truth (D-8), but the first message of a new conversation creates its
   * thread, and the screen has to adopt that id before the router has finished replacing the URL —
   * otherwise the turn is written to a thread the messages query is not reading.
   */
  const [createdThread, setCreatedThread] = useState<{
    id: string
    tenantId: string | null
  } | null>(null)
  const selectedThreadId = isFixedConversation ? fixedThreadId ?? '' : searchParams.get('conversation') ?? ''
  const linkedMessageId = !isFixedConversation && selectedThreadId ? searchParams.get('message') : null
  const currentTenantQuery = useCurrentChatTenantId()
  const workspaceHint = typeof document === 'undefined' ? null : readActiveWorkspaceCookie(document.cookie)
  const scopedInitialStarters = matchingInitialStarters(initialStarters, user?.id ?? null,
    workspaceHint?.tenantId ?? (user && currentTenantQuery.isSuccess && !currentTenantQuery.isFetching
      ? currentTenantQuery.data ?? null : null), authLoading, workspaceHint)
  const tenantAtMountRef = useRef(
    queryClient.getQueryData<string>(chatQueryKeys.currentTenant) ?? null
  )
  const tenantScopeId = scopedInitialStarters?.tenantId ?? currentTenantQuery.data ?? tenantAtMountRef.current
  const createdThreadId = createdThread?.tenantId === tenantScopeId ? createdThread.id : null
  /* The shell Recents are the one owner of the thread-list request and cache. This screen only
     needs authority for the exact conversation named by the URL, so asking for the whole list here
     both duplicated the shell request and made older conversations depend on the list page size. */
  const selectedThreadQuery = useChatThread(selectedThreadId)
  const linkedThreadDenied = Boolean(linkedMessageId && selectedThreadQuery.isError &&
    isForbiddenError(toChatAppError(selectedThreadQuery.error)))
  /* The workspace id turns stale after five minutes, and the next read, often the one that follows an
     answer, checks it again. That alone is no doubt about it, nor is a check nobody answered: the
     conversation on screen stays, instead of leaving with the reader's place. An id this screen
     has not confirmed yet, or one declared invalid, is waited for. */
  const confirmedTenantIdRef = useRef<string | null | undefined>(undefined)
  if (currentTenantQuery.isSuccess) {
    if (!currentTenantQuery.isFetching) confirmedTenantIdRef.current = currentTenantQuery.data
    else if (queryClient.getQueryState(chatQueryKeys.currentTenant)?.isInvalidated) {
      confirmedTenantIdRef.current = undefined
    }
  }
  const tenantIsConfirmed = confirmedTenantIdRef.current !== undefined &&
    confirmedTenantIdRef.current === currentTenantQuery.data &&
    (currentTenantQuery.isSuccess || isUnansweredRead(currentTenantQuery.error))
  const selectedThreadIsAuthoritative =
    selectedThreadId.length > 0 &&
    tenantIsConfirmed &&
    (selectedThreadQuery.isSuccess || isUnansweredRead(selectedThreadQuery.error)) &&
    selectedThreadQuery.data?.id === selectedThreadId
  const selectedRouteOwnsCreatedThread =
    Boolean(selectedThreadId) && selectedThreadId === createdThreadId
  const threadId = selectedThreadId
    ? selectedThreadIsAuthoritative || selectedRouteOwnsCreatedThread
      ? selectedThreadId
      : ''
    : (createdThreadId ?? '')
  const firstAnswerVersionPage = selectedThreadIsAuthoritative && !isProactive
    ? selectedThreadQuery.data?.answer_variants : undefined
  const answerVersionCursor = firstAnswerVersionPage?.next_cursor ?? null
  const {
    data: remainingAnswerVersions, isError: answerVersionReadFailed, refetch: refetchAnswerVersions,
  } = useChatAnswerVariantPages(threadId, tenantScopeId, answerVersionCursor)
  const { answerVersionsByMessage, originalAnswer } = useMemo(() => {
    const answerVersionsByMessage = new Map<string, AnswerVersionNavigation>()
    const groups = new Map<string, AnswerVersionTarget[]>()
    const complete = !answerVersionCursor || remainingAnswerVersions !== undefined
    const loadRemaining = answerVersionReadFailed && !complete ? () => { void refetchAnswerVersions() } : undefined
    const root = firstAnswerVersionPage?.root ?? undefined
    const items = [...(firstAnswerVersionPage?.items ?? []), ...(remainingAnswerVersions ?? [])]
    for (const item of items) {
      const versions = groups.get(item.root_message_id) ?? [
        { thread_id: item.root_thread_id, message_id: item.root_message_id },
      ]
      if (!versions.some(version => version.message_id === item.message_id)) versions.push(item)
      groups.set(item.root_message_id, versions)
    }
    for (const versions of groups.values()) {
      versions.forEach((version, index) => {
        if (version.thread_id !== threadId) return
        answerVersionsByMessage.set(version.message_id, {
          position: index + 1,
          total: complete ? versions.length : null,
          previous: versions[index - 1],
          next: versions[index + 1],
          loadRemaining,
        })
      })
    }
    const currentHasRootVariant = root && items.some(item =>
      item.root_message_id === root.message_id && item.thread_id === threadId)
    return { answerVersionsByMessage, originalAnswer: currentHasRootVariant ? undefined : root }
  }, [answerVersionCursor, answerVersionReadFailed, firstAnswerVersionPage, refetchAnswerVersions,
    remainingAnswerVersions, threadId])
  const answerVersionFocus = useRef<{ target: AnswerVersionTarget; direction?: 'previous' | 'next' } | null>(null)

  /* Callback ownership follows the route first. While a selected thread is still loading,
     authority-gated `threadId` is intentionally empty and therefore cannot identify the surface. */
  const visibleConversationId = selectedThreadId || createdThreadId || ''
  const visibleConversationOwnerKey = conversationOwnerKey(tenantScopeId, visibleConversationId)
  const researchIdentity: EvidenceResearchIdentity = {
    actorId: user?.id ?? null,
    tenantId: currentTenantQuery.data ?? null,
    ready: Boolean(
      user?.id &&
      currentTenantQuery.data &&
      currentTenantQuery.isSuccess &&
      !currentTenantQuery.isFetching
    ),
  }
  const visibleRunOwnerKey =
    researchIdentity.ready && threadId
      ? JSON.stringify([researchIdentity.actorId, researchIdentity.tenantId, threadId])
      : null
  const visibleRunOwnerKeyRef = useRef(visibleRunOwnerKey)
  visibleRunOwnerKeyRef.current = visibleRunOwnerKey
  useActivityDestination(
    !isCompanion && selectedThreadIsAuthoritative && selectedThreadQuery.data
      ? {
          objectType: 'chat_thread',
          objectId: selectedThreadQuery.data.id,
          // New threads have no persisted title until the first turn is named. The activity
          // lifecycle requires a non-empty opening title, so use the visible provisional label.
          objectTitle: selectedThreadQuery.data.title?.trim() || t('actions.newConversation'),
          canonicalHref: `/chat?conversation=${encodeURIComponent(selectedThreadQuery.data.id)}`,
          surface: 'chat',
        }
      : null
  )
  const visibleConversationIdRef = useRef(visibleConversationId)
  visibleConversationIdRef.current = visibleConversationId
  const visibleTenantScopeIdRef = useRef<string | null>(tenantScopeId)
  visibleTenantScopeIdRef.current = tenantScopeId

  useEffect(() => {
    // A bare /chat URL can still own a just-created thread; requesting New must clear that too.
    const resetCreatedThread = () => setCreatedThread(null)
    window.addEventListener(CHAT_NEW_CONVERSATION_EVENT, resetCreatedThread)
    return () => window.removeEventListener(CHAT_NEW_CONVERSATION_EVENT, resetCreatedThread)
  }, [])

  useEffect(() => {
    if (!createdThreadId || threadId !== createdThreadId) return
    // The created-thread cache is now the rendered owner; only now release the optimistic key.
    queryClient.removeQueries({ queryKey: chatQueryKeys.messages(''), exact: true })
  }, [createdThreadId, queryClient, threadId])

  useEffect(() => {
    if (selectedThreadId && createdThreadId && selectedThreadId !== createdThreadId) {
      setCreatedThread(null)
    }
  }, [createdThreadId, selectedThreadId])

  useEffect(() => {
    if (!currentTenantQuery.isSuccess || currentTenantQuery.isFetching) return
    const previousTenantId = tenantAtMountRef.current
    const currentTenantId = currentTenantQuery.data
    tenantAtMountRef.current = currentTenantId
    if (!previousTenantId || previousTenantId === currentTenantId) return

    queryClient.removeQueries({
      predicate: (query) =>
        query.queryKey[0] === 'chat' &&
        query.queryKey[1] === 'threads' &&
        query.queryKey[2] !== currentTenantId,
    })
  }, [
    currentTenantQuery.data,
    currentTenantQuery.isFetching,
    currentTenantQuery.isSuccess,
    queryClient,
  ])

  useEffect(() => {
    if (
      isCompanion ||
      !selectedThreadId ||
      !currentTenantQuery.isSuccess ||
      currentTenantQuery.isFetching ||
      (!selectedThreadQuery.isSuccess && !linkedThreadDenied) ||
      selectedThreadQuery.isFetching ||
      selectedThreadIsAuthoritative
    ) {
      return
    }

    setCreatedThread(null)
    if (linkedMessageId) toast.info({ title: t('states.linkedMessageUnavailable') })
    router.replace(CHAT_ROUTE, { scroll: false })
  }, [
    isCompanion,
    currentTenantQuery.isFetching,
    currentTenantQuery.isSuccess,
    linkedMessageId,
    linkedThreadDenied,
    router,
    selectedThreadId,
    selectedThreadIsAuthoritative,
    selectedThreadQuery.isFetching,
    selectedThreadQuery.isSuccess,
    t,
    toast,
  ])

  const timingOwnerRef = useRef<{ actorId: string; tenantId: string } | null>(null)
  timingOwnerRef.current = user?.id && tenantScopeId ? { actorId: user.id, tenantId: tenantScopeId } : null
  const sessionRef = useRef<ReturnType<typeof createChatStreamSession> | null>(null)
  if (!sessionRef.current) sessionRef.current = createChatStreamSession({
    getTimingOwner: () => timingOwnerRef.current,
  })
  const session = sessionRef.current
  const streamState = useSyncExternalStore(session.subscribe, session.getState, session.getState)
  const feedbackStreamMessageId = useRef<string | null>(null)

  const messagesQuery = useChatMessages(threadId, {
    snapshotEnabled: !isProactive,
    inFlight: streamState.ownsTurn && streamState.threadId === threadId &&
      streamState.phase !== 'idle' && streamState.phase !== 'completed',
  })
  const olderMessages = useChatOlderMessages(threadId)
  const previewRows = useChatSnapshotPreview(selectedThreadId || createdThreadId || '',
    !isProactive && !selectedThreadIsAuthoritative &&
      (!selectedThreadQuery.isError || isUnansweredRead(selectedThreadQuery.error)) &&
      !(selectedThreadQuery.isSuccess && !selectedThreadQuery.data) &&
      selectedThreadQuery.data?.agent_status !== 'processing' &&
      selectedThreadQuery.data?.agent_status !== 'yielding', !isProactive)
  const enginePresetsQuery = useChatEnginePresets()
  const chatList = useChatList()
  const toggleMessageContext = useToggleMessageContext()
  const deleteMessage = useDeleteMessage()
  const branchThread = useBranchThread()
  const answerWriteProposal = useAnswerWriteProposal()

  const isMobileViewport = useIsMobileViewport()
  const [composerDraftsByThread, setComposerDraftsByThread] = useState<Record<string, string>>({})
  /* While rendering, not in an effect: a render without the text would take it out of the field. */
  if (tenantScopeId) {
    const moved = movePendingDrafts(composerDraftsByThread, tenantScopeId)
    if (moved !== composerDraftsByThread) setComposerDraftsByThread(moved)
  }
  const mobileDraftStorageKey = currentTenantQuery.isSuccess && !currentTenantQuery.isFetching
    ? mobileComposerDraftStorageKey(user?.id ?? null, tenantScopeId) : null
  const [restoredMobileDraftScope, setRestoredMobileDraftScope] = useState<string | null>(null)
  const mobileDraftActorRef = useRef(user?.id ?? scopedInitialStarters?.actorId ?? null)

  /* The stored draft waits while a word is being composed: writing to the field would break it off. */
  const [composing, setComposing] = useState(false)

  /* The cursor stays at its character when the stored draft has moved in front of it. This stands before the
     effect that moves it, so it answers the next render, the one with both texts. */
  const restoredSelectionRef = useRef<[number, number] | null>(null)
  useLayoutEffect(() => {
    const selection = restoredSelectionRef.current
    restoredSelectionRef.current = null
    if (selection) composerDockRef.current?.querySelector('textarea')?.setSelectionRange(...selection)
  }, [composerDraftsByThread])

  /* Before the paint and before the next key: what is typed meanwhile must not overtake the stored draft. */
  useLayoutEffect(() => {
    if (!isMobileViewport || !mobileDraftStorageKey || !tenantScopeId || composing ||
      restoredMobileDraftScope === mobileDraftStorageKey) return
    let saved: Record<string, string>
    try {
      saved = readMobileComposerDrafts(localStorage.getItem(mobileDraftStorageKey), tenantScopeId)
    } catch {
      saved = {}
    }
    const actorChanged = mobileDraftActorRef.current !== user?.id
    mobileDraftActorRef.current = user?.id ?? null
    // In-memory edits stay authoritative on return; another actor never inherits that memory.
    setComposerDraftsByThread((current) => {
      if (actorChanged) return saved
      const next = { ...current }
      for (const [key, stored] of Object.entries(saved)) {
        const typed = current[key] ?? ''
        next[key] = storedDraftInFront(stored, typed) + typed
      }
      return next
    })
    setRestoredMobileDraftScope(mobileDraftStorageKey)
    const field = composerDockRef.current?.querySelector('textarea')
    const typed = composerDraftsByThread[visibleConversationOwnerKey]
    if (actorChanged || !typed || !field || document.activeElement !== field) return
    const shift = storedDraftInFront(saved[visibleConversationOwnerKey], typed).length
    if (shift) restoredSelectionRef.current = [field.selectionStart + shift, field.selectionEnd + shift]
  }, [composerDraftsByThread, composing, isMobileViewport, mobileDraftStorageKey, restoredMobileDraftScope,
    tenantScopeId, user?.id, visibleConversationOwnerKey])

  useEffect(() => {
    if (!isMobileViewport || !mobileDraftStorageKey || !tenantScopeId ||
      restoredMobileDraftScope !== mobileDraftStorageKey) return
    const saved = scopedComposerDrafts(composerDraftsByThread, tenantScopeId)
    try {
      if (Object.keys(saved).length) localStorage.setItem(mobileDraftStorageKey, JSON.stringify(saved))
      else localStorage.removeItem(mobileDraftStorageKey)
    } catch { /* Unavailable device storage keeps the existing in-memory editor usable. */ }
  }, [isMobileViewport, mobileDraftStorageKey, tenantScopeId, restoredMobileDraftScope, composerDraftsByThread])

  // Device restoration is optional; a pending/failed context read must never hide typed text.
  const composerValue = composerDraftsByThread[visibleConversationOwnerKey] ?? ''
  const hasDraft = composerValue.length > 0
  const refetchDetail = selectedThreadQuery.refetch
  useEffect(() => {
    // Reuse the authorized detail read, including its worker prewarm hint.
    // No draft text leaves the editor and later keystrokes do not refetch.
    if (hasDraft && selectedThreadId && selectedThreadIsAuthoritative) void refetchDetail({ cancelRefetch: false })
  }, [hasDraft, selectedThreadId, selectedThreadIsAuthoritative, refetchDetail])
  const setComposerValue = useCallback(
    (next: string | ((current: string) => string)) => {
      setComposerDraftsByThread((current) => {
        const currentDraft = current[visibleConversationOwnerKey] ?? ''
        const nextDraft = typeof next === 'function' ? next(currentDraft) : next
        if (nextDraft === currentDraft) return current
        return { ...current, [visibleConversationOwnerKey]: nextDraft }
      })
    },
    [visibleConversationOwnerKey]
  )
  // Re-find pasted text at send time, within its original draft only.
  const pastedBlocksRef = useRef<DraftPaste[]>([])
  const acceptedComposerDraftRef = useRef<number | null>(null)
  const [composerFocus, setComposerFocus] = useState<{ id: number; scope: string } | null>(null)
  const composerScope = `${user?.id ?? ''}:${visibleConversationOwnerKey}`
  // Keep the selected card out of persisted drafts and other pages of the same conversation.
  const todayScope = isCompanion && companionPage?.path === '/today'
    ? `${composerScope}:${searchParams.toString()}` : null
  const [answerPick, setAnswerPick] = useState<{ scope: string; id: string } | null>(null)
  const selectedAnswerId = answerPick?.scope === composerScope ? answerPick.id : undefined
  useEffect(() => { setAnswerPick(current => current?.scope === composerScope ? current : null) }, [composerScope])
  const [selection, setSelection] = useState<CompanionDiscussion | null>(null)
  const discussion = selection?.scope === todayScope ? selection : null
  useEffect(() => {
    setSelection(current => current?.scope === todayScope ? current : null)
  }, [todayScope])
  // The shell outlives a closed drawer. Restore only after this exact private thread resolves.
  const restoredDiscussion = useRef<CompanionDraftMemory | null>(null)
  useLayoutEffect(() => {
    if (!discussionMemory || !todayScope || !selectedThreadIsAuthoritative) return
    if (restoredDiscussion.current !== discussionMemory) {
      restoredDiscussion.current = discussionMemory
      const saved = discussionMemory.current
      if (saved?.discussion.scope === todayScope) {
        setComposerValue(current => current || saved.original)
        pastedBlocksRef.current = saved.pastes
        if (!composerDraftRequest?.todayCard && !composerDraftRequest?.text.trim()) setSelection(saved.discussion)
        return
      }
    }
    discussionMemory.current = discussion?.edited
      ? { discussion, original: composerValue, pastes: pastedBlocksRef.current }
      : null
  }, [composerDraftRequest, composerValue, discussion, discussionMemory, selectedThreadIsAuthoritative, setComposerValue, todayScope])
  const composerScopeRef = useRef(composerScope)
  composerScopeRef.current = composerScope
  const prepareSendInCurrentScope = useCallback(async () => {
    const actorId = user?.id
    const workspaceId = actorId ? getActiveWorkspaceId(actorId) : null
    await prepareSend()
    return composerScopeRef.current === composerScope &&
      (!actorId || getActiveWorkspaceId(actorId) === workspaceId)
  }, [composerScope, prepareSend, user?.id])
  useEffect(() => {
    if (!isCompanion || !composerDraftRequest || !selectedThreadIsAuthoritative ||
      acceptedComposerDraftRef.current === composerDraftRequest.id ||
      (isMobileViewport && mobileDraftStorageKey && restoredMobileDraftScope !== mobileDraftStorageKey)) return

    acceptedComposerDraftRef.current = composerDraftRequest.id
    if (composerDraftRequest.todayCard) {
      if (todayScope) setSelection({
        scope: todayScope, draftKey: `${todayScope}:${composerDraftRequest.todayCard.id}`,
        card: composerDraftRequest.todayCard, request: composerDraftRequest.text, edited: false,
      })
    } else if (composerDraftRequest.text.trim()) {
      setSelection(null)
      setComposerValue((current) => current ? current + '\n\n' + composerDraftRequest.text : composerDraftRequest.text)
    }
    setComposerFocus({ id: composerDraftRequest.id, scope: composerScope })
    onComposerDraftConsumed?.(composerDraftRequest.id)
  }, [
    composerDraftRequest, composerScope, todayScope, isCompanion, isMobileViewport, mobileDraftStorageKey,
    onComposerDraftConsumed, restoredMobileDraftScope, selectedThreadIsAuthoritative, setComposerValue,
  ])
  const composerFocusRequest = composerFocus?.scope === composerScope ? composerFocus.id : undefined
  /* Where the input is on a phone: `InputDock` decides it from the place in the conversation, which the
     conversation pane tells it. The arrow stands in the dock's corner on every width: in the column it lay
     behind the input. */
  const dock = useInputDock('end')
  const [dockCorner, setDockCorner] = useState<HTMLElement | null>(null)
  const handleReading = useCallback((reading: ConversationReading) => {
    dock.read(reading, reading.by)
    if (reading.answerBegins) dock.giveWay()
  }, [dock])
  const composerDockRef = useRef<HTMLDivElement>(null)
  const focusedRequestRef = useRef<number | null>(null)
  useEffect(() => {
    if (composerFocusRequest === undefined || focusedRequestRef.current === composerFocusRequest) return
    dock.reset()
    const frame = requestAnimationFrame(() => {
      const field = composerDockRef.current?.querySelector<HTMLTextAreaElement>('textarea')
      if (!field) return
      field.focus({ preventScroll: true })
      field.setSelectionRange(field.value.length, field.value.length)
      field.scrollTop = field.scrollHeight
      focusedRequestRef.current = composerFocusRequest
    })
    return () => cancelAnimationFrame(frame)
  }, [composerFocusRequest, dock])
  const [sourcesOpen, setSourcesOpen] = useState(false)
  const [activeSourceMessageId, setActiveSourceMessageId] = useState<string | null>(null)
  const [activeSourceId, setActiveSourceId] = useState<string | null>(null)
  const [activeRunSelection, setActiveRunSelection] = useState<{
    ownerKey: string
    runId: string
  } | null>(null)
  useEffect(() => {
    const clearDismissedRun = (event: Event) => {
      const runId = (event as CustomEvent<{ runId?: unknown }>).detail?.runId
      if (typeof runId !== 'string') return
      setActiveRunSelection((current) => (current?.runId === runId ? null : current))
    }
    window.addEventListener(RESEARCH_RUN_DISMISSED_EVENT, clearDismissedRun)
    return () => window.removeEventListener(RESEARCH_RUN_DISMISSED_EVENT, clearDismissedRun)
  }, [])
  const pendingRunFocusRef = useRef<{ ownerKey: string; runId: string } | null>(null)
  const conversationRef = useRef<HTMLDivElement>(null)
  const handledMessageLinkRef = useRef(false)
  const clearMessageHighlightRef = useRef<(() => void) | null>(null)
  const [chatDraft, setChatDraft] = useState<{ scope: string; overrides: ChatOverrides } | null>(null)
  const updateChatThread = useUpdateThread()
  const [screenEventKey, setScreenEventKey] = useState<string | null>(null)
  const [streamFault, setStreamFault] = useState<ChatStreamFault | null>(null)
  const [sendFailureFeedbackByOwner, setSendFailureFeedbackByOwner] = useState<
    Record<
      string,
      {
        error: ReturnType<typeof toChatAppError> | null
        eventKey: 'chat.events.sendFailed' | null
      }
    >
  >({})
  const [deferredSendFailures, setDeferredSendFailures] = useState<
    Record<
      string,
      Array<{
        draft: string
        error: unknown
        selectedAnswerId?: string
        discussion?: CompanionDiscussion
      }>
    >
  >({})
  const cancelRunPendingRef = useRef(false)
  /* Deleting acts at once in the surface and reaches the backend when the undo window closes. */
  const [pendingDeleteIds, setPendingDeleteIds] = useState<readonly string[]>([])
  const deleteTimersRef = useRef(new Map<string, number>())

  const isOffline = useIsOffline()

  /**
   * The Help/Start handoff — `/chat?prompt=<text>`, optionally with `&submit=1` (**6A OD-4**).
   *
   * Guards the one-shot effect defined below, after `handleSubmit` exists. Declared here, next to
   * the other per-render refs, rather than at its point of use.
   */
  const promptHandoffRef = useRef(false)

  const rows = useMemo(() => threadId ? messagesQuery.data ?? [] : previewRows ?? [],
    [threadId, messagesQuery.data, previewRows])
  // An interruption can arrive after the final row, with no change to the query cache.
  // Reconcile before paint so the local notice never flashes beside that saved answer.
  const interruption = streamState.phase === 'interrupted' ? streamState.error : undefined
  /* The stored state is the only truth for "SARA is working". The stream is faster, but it can fall silent
     without closing: then the state read, which `useChatThread` goes on with, ends the wait. */
  const watchedTurnId = streamState.ownsTurn && streamState.threadId === threadId &&
    (streamState.phase === 'starting' || streamState.phase === 'streaming' || streamState.phase === 'resuming' ||
      interruption?.kind === 'transport') ? streamState.turnMessageId : null
  useEffect(() => {
    if (!threadId || !watchedTurnId) return
    watchChatTurn(threadId, watchedTurnId)
    return () => watchChatTurn(threadId, null)
  }, [threadId, watchedTurnId])
  const storedTurn = selectedThreadIsAuthoritative ? selectedThreadQuery.data?.turn : null
  const stateReadAt = selectedThreadQuery.dataUpdatedAt
  useLayoutEffect(() => {
    if (!storedTurn || !watchedTurnId || !threadId || !tenantScopeId) return
    const finalId = session.settleStoredTurn(storedTurn)
    if (storedTurn.status === 'cancelled') setScreenEventKey('chat.events.cancelSucceeded')
    if (!finalId) return
    // With every state read until the answer is there; the page is read again after it, as after every turn.
    void readStoredReply(threadId, tenantScopeId, finalId).then(async (row) => {
      if (row && session.reconcilePersistedReply(row as unknown as Record<string, unknown>, tenantScopeId)) return
      const page = { queryKey: chatQueryKeys.messages(threadId), exact: true }
      await queryClient.invalidateQueries(page)
      if (queryClient.getQueryState<ChatMessage[]>(page.queryKey)?.status !== 'success') return
      const stored = queryClient.getQueryData<ChatMessage[]>(page.queryKey)?.find((message) => message.id === finalId)
      if (!stored || !session.reconcilePersistedReply(stored as unknown as Record<string, unknown>, tenantScopeId)) {
        session.endStoredTurn(finalId)
      }
    }).catch(() => undefined)
  }, [queryClient, session, stateReadAt, storedTurn, tenantScopeId, threadId, watchedTurnId])
  useLayoutEffect(() => {
    if (!streamState.ownsTurn || streamState.threadId !== threadId || !tenantScopeId ||
        !streamState.turnMessageId || !selectedThreadIsAuthoritative ||
        selectedThreadQuery.data?.tenant_id !== tenantScopeId) return
    for (const row of rows) {
      if (session.reconcilePersistedReply(row as unknown as Record<string, unknown>, tenantScopeId)) break
    }
  }, [rows, session, tenantScopeId, threadId, selectedThreadIsAuthoritative,
    selectedThreadQuery.data?.tenant_id, streamState.ownsTurn,
    streamState.threadId, streamState.turnMessageId, interruption])
  const persistedReplyMessage = useMemo(() => {
    if (!streamState.ownsTurn || streamState.threadId !== threadId ||
        !streamState.persistedMessage) return null
    const committed = streamState.persistedMessage
    // Reconciliation supplies the saved choices, footer and subsequent metadata. Until that
    // exact turn-owned row arrives, keep the committed SSE reply visible in the same place.
    const saved = streamState.phase === 'completed'
      ? rows.find((row) => row.id === committed.id && row.thread_id === threadId &&
          row.role === 'assistant' &&
          (row.chat_turn_id ?? null) === (committed.chat_turn_id ?? null) &&
          (row.chat_turn_user_message_id ?? null) === (committed.chat_turn_user_message_id ?? null))
      : null
    return toChatMessageView(saved ?? committed, user?.id)
  }, [rows, threadId, streamState.ownsTurn, streamState.threadId,
    streamState.persistedMessage, streamState.phase, user?.id])
  const allMessages = useMemo(() => {
    const mapped = toChatMessageViews(rows, user?.id)
    // Copy, sources, context and delete consume the same canonical row as the visible turn,
    // even before the messages query catches up with the persisted SSE event.
    return liveMessages(persistedReplyMessage
      ? mapped.some((message) => message.id === persistedReplyMessage.id)
        ? mapped.map((message) => message.id === persistedReplyMessage.id
          ? {
              ...persistedReplyMessage,
              ownerFeedback: message.ownerFeedback,
              // During streaming the committed body stays stable; after completion the selected
              // reply above is the complete saved row. Context state always follows the query.
              messageParams: {
                ...persistedReplyMessage.messageParams,
                aiContextEnabled: message.messageParams.aiContextEnabled,
              },
            }
          : message)
        : [...mapped, persistedReplyMessage]
      : mapped)
  }, [rows, persistedReplyMessage, user?.id])
  const messages = useMemo(
    () => allMessages.filter((message) => pendingDeleteIds.indexOf(message.id) < 0)
      .map((message) => nameChatAnswers(message, (chat, at) => t('sources.chatAnswer',
        { chat, stamp: formatDisplayStamp(locale, at, undefined, { separator: ' ' }) }))),
    [allMessages, pendingDeleteIds, t, locale]
  )

  const selectedAnswer = selectedAnswerId ? messages.find(message => message.id === selectedAnswerId) : undefined

  /* The proposal lives on the row's runtime snapshot, not in the view model: answering it needs the
     proposal's own hash, and a hash is not something a card should carry around. */
  const proposalsByMessageId = useMemo(() => {
    const index = new Map<string, ChatControlledWriteProposal>()
    for (const row of rows) {
      const proposal = readWriteProposal(row)
      if (proposal && row.id) index.set(row.id, proposal)
    }
    return index
  }, [rows])

  const sessionOwnsVisibleThread = streamState.ownsTurn && streamState.threadId === threadId
  const sessionHasInFlightTurn =
    streamState.phase === 'streaming' ||
    streamState.phase === 'starting' ||
    streamState.phase === 'resuming'
  const isStreaming = sessionOwnsVisibleThread && sessionHasInFlightTurn
  const waitingTurns = selectedThreadIsAuthoritative && selectedThreadQuery.data?.id === threadId
    ? selectedThreadQuery.data?.waiting_turns
    : undefined
  const latestSessionEvent = latestRuntimeEvent(
    sessionOwnsVisibleThread ? streamState.runtimeEvents : NO_RUNTIME_EVENTS
  )
  // The tick only runs while a run is open, so the stall interval can elapse without a new event.
  const runIsOpen = Boolean(
    latestSessionEvent &&
    latestSessionEvent.phase !== 'completed' &&
    latestSessionEvent.phase !== 'errored'
  )
  const nowMs = useRuntimeTick(runIsOpen || Boolean(waitingTurns?.length))

  /**
   * The composer owns the footer grammar: it decides the typing hint, the decay and the right slot
   * itself. The screen only names its own claimant — an event it raised.
   *
   * It deliberately does **not** claim the slot with the run's status any more. The run's status
   * has one owner on this screen, and it is the work timeline: it prints the same word, from the
   * same event, in the same instant. The second copy landed under the composer card as a bare
   * "Läuft" with nothing around it, which read as a stray label rather than as a status — one
   * canonical owner per state, so the duplicate goes. The `agentStatus` rung stays in the footer's
   * slot machine for a caller that has no timeline beside it.
   */
  const footerNotice: ComposerFooterNotice = useMemo(() => {
    /* A live terminal stream error is already said once, in the status line of the input. The
       composer's event slot must not repeat it as a second user-facing failure. */
    if (sessionOwnsVisibleThread && streamState.error && streamState.phase !== 'cancelled') return { kind: 'empty' }
    const visibleSendFailureEvent =
      sendFailureFeedbackByOwner[visibleConversationOwnerKey]?.eventKey ?? null
    const visibleEventKey = visibleSendFailureEvent ?? screenEventKey
    if (visibleEventKey) {
      return {
        kind: 'event',
        iconName: SCREEN_EVENT_ICON[visibleEventKey] ?? 'status.info',
        messageKey: visibleEventKey,
      }
    }
    return { kind: 'empty' }
  }, [
    screenEventKey,
    sendFailureFeedbackByOwner,
    sessionOwnsVisibleThread,
    streamState.error,
    streamState.phase,
    visibleConversationOwnerKey,
  ])

  const activeMessage = useMemo(
    () => messages.find((message) => message.id === activeSourceMessageId) ?? null,
    [messages, activeSourceMessageId]
  )
  const activeSources = activeMessage?.sources ?? []
  const activeCoverage = activeMessage?.coverage ?? null

  const activeRunId =
    activeRunSelection?.ownerKey === visibleRunOwnerKey ? activeRunSelection.runId : null
  const dossierRunId = activeRunId

  const dossierQuery = useEvidenceResearchRun(dossierRunId, researchIdentity)
  const dossierRun = dossierQuery.data ?? null
  const dossierSources = useMemo(() => toDossierSourceViews(dossierRun), [dossierRun])

  const focusDossier = useCallback(
    (runId: string, ownerKey: string) => {
      if (ownerKey !== visibleRunOwnerKeyRef.current || runId !== dossierRunId) return false
      const target = Array.from(
        conversationRef.current?.querySelectorAll<HTMLElement>('[data-sara-chat-run]') ?? []
      ).find((card) => card.dataset.saraChatRun === runId)
      if (!target) return false
      const sources = target.querySelector<HTMLDetailsElement>('[data-research-sources]')
      if (sources) sources.open = true
      target.focus({ preventScroll: true })
      target.scrollIntoView?.({ block: 'nearest' })
      pendingRunFocusRef.current = null
      return true
    },
    [dossierRunId]
  )

  useEffect(() => {
    const pending = pendingRunFocusRef.current
    if (!pending) return
    if (pending.ownerKey !== visibleRunOwnerKey) {
      pendingRunFocusRef.current = null
      return
    }
    if (!dossierRun || pending.runId !== dossierRunId) return
    focusDossier(pending.runId, pending.ownerKey)
  }, [dossierRun, dossierRunId, focusDossier, visibleRunOwnerKey])

  /**
   * Everything citable right now, in resolution order.
   *
   * A citation in the conversation opens the peek without opening the rail, so the pool cannot be
   * the selected turn alone. It is searched in order of specificity — the open turn, then the
   * dossier, then every turn — because the backend emits no source id (`toChatSourceView` falls
   * back to the ordinal), which makes an id unique within a turn but not across a thread. Looking
   * in the open turn first is what keeps the rail exact.
   */
  const peekSource: ChatSourceView | null = useMemo(() => {
    if (!activeSourceId) return null
    const matches = (source: ChatSourceView) => source.id === activeSourceId

    return (
      activeSources.find(matches) ??
      dossierSources.find(matches) ??
      messages.flatMap((message) => message.sources).find(matches) ??
      null
    )
  }, [activeSourceId, activeSources, dossierSources, messages])

  /* The picker lists exactly what Core accepts: `models` of the engine-presets answer is the same
     list `resolveChatSettings` checks a selection against (chatSelectableModels.ts), so a model
     offered here cannot be refused later. */
  const modelEntries = useMemo(
    () => (enginePresetsQuery.data?.models ?? []).map((model) => ({
      id: model.model,
      label: model.label,
      description: model.capabilities_verified === false
        ? t('composer.palette.modelNotVerified', {
            description: model.provider_label ?? t('composer.palette.modelRowSubtitle'),
          })
        : model.provider_label ?? null,
    })),
    [enginePresetsQuery.data, t]
  )
  const unavailableModelCount = enginePresetsQuery.data?.unavailable_models
  const skillEntries = useMemo(
    () => toComposerSkillEntries(enginePresetsQuery.data?.skills),
    [enginePresetsQuery.data]
  )
  /* The audio limit is the workspace's setting (Settings → Prozesse → "Audio → Präsentation"),
     read by every member. While it is not known the browser checks nothing and Core's refusal
     names the number. */
  const audioSettingsQuery = useQuery({
    queryKey: [...audioPresentationQueryKeys.all, tenantScopeId, 'settings'] as const,
    queryFn: () => audioPresentationSettingsApi.get(),
    enabled: Boolean(tenantScopeId),
    staleTime: 60_000,
    retry: false,
  })
  const maxAudioUploadMb = audioSettingsQuery.data?.max_audio_upload_mb.value ?? null
  /* The limit is said where a file is picked — in the palette row and on the drop overlay — and
     "not known yet" reads as "?", never as 0. */
  const audioLimitMbLabel = maxAudioUploadMb === null ? '?' : String(maxAudioUploadMb)
  /* The workspace's limit for one chat file that is not a recording. A member may not read the
     policy (403); the product ceiling then applies in the browser and Core names a lower number. */
  const chatFilePolicyQuery = useQuery({
    queryKey: ['chat', 'upload-limits', tenantScopeId] as const,
    queryFn: () => getChatFileLimitBytes(),
    enabled: Boolean(tenantScopeId),
    staleTime: 60_000,
    retry: false,
  })
  const maxFileBytes = chatFilePolicyQuery.data ?? null
  const uploadLimits = useMemo(
    () => ({ maxAudioUploadMb, maxFileBytes }),
    [maxAudioUploadMb, maxFileBytes]
  )
  /* "Limit ansehen" leads to a page only workspace admins can open. A member reads the sentence
     ("Ein Admin ändert das unter …") without a link into a refusal. */
  const currentTenantRoleQuery = useQuery({
    queryKey: ['chat', 'current-tenant-role', tenantScopeId] as const,
    queryFn: () => getCurrentTenant(),
    enabled: Boolean(tenantScopeId) && currentTenantQuery.isSuccess &&
      !currentTenantQuery.isFetching && currentTenantQuery.data === tenantScopeId,
    staleTime: 5 * 60_000,
    retry: false,
  })
  const mayOpenProcessSettings = canOpenProcessSettings(currentTenantRoleQuery.data)

  const commandEntries = useMemo(
    () => [
      { id: 'new-conversation', labelKey: 'chat.actions.newConversation' },
      {
        id: 'attach-file',
        labelKey: 'chat.composer.palette.commands.attachFile',
        /* The limit is said where the file is picked. Not known yet reads as "?", never as 0. */
        description: t('composer.palette.commands.attachFileHint', {
          limitMb: audioLimitMbLabel,
        }),
        showFullText: true,
        iconName: 'action.upload' as const,
        keywords: ['upload', 'audio', 'datei', 'anhang', 'aufnahme', 'file', 'recording'],
      },
      {
        /* Directly under "Datei anhängen": the same intent, only the file already exists. The
           palette renders this row as a sub-view of its own (U5), so the entry carries the hint
           the sub-view's parent row repeats. */
        id: 'pick-dam-asset',
        labelKey: 'chat.composer.palette.commands.pickAsset',
        description: t('composer.palette.commands.pickAssetHint'),
        showFullText: true,
        iconName: 'entity.file' as const,
        keywords: ['dam', 'dateien', 'aufnahme', 'audio', 'asset', 'vorhanden', 'file', 'library'],
      },
      { id: 'skill-library', labelKey: 'chat.composer.palette.commands.skills' },
      { id: 'model-settings', labelKey: 'chat.actions.configureAiRuntime' },
      ...(unavailableModelCount !== undefined && unavailableModelCount > 0
        ? [{
            id: MODELS_UNAVAILABLE_PALETTE_ENTRY_ID,
            href: '/settings/api-keys',
            label: t('composer.palette.modelsUnavailable', { count: unavailableModelCount }),
          }]
        : []),
    ],
    [audioLimitMbLabel, t, unavailableModelCount]
  )
  const configurationScope = `${tenantScopeId ?? ''}:${threadId}`
  const scopedChatDraft = chatDraft?.scope === configurationScope ? chatDraft.overrides : null
  const inspectedModelCode = scopedChatDraft?.model ?? null

  /* A read in the background that nobody answered takes nothing away: the conversation, the reader's place
     and the draft stay, and one line in the input says so until a read succeeds (decided 2026-12-29). */
  const unansweredReads = rows.length > 0
    ? [messagesQuery, selectedThreadQuery, currentTenantQuery].filter(query => isUnansweredRead(query.error))
    : []
  const unansweredRead = unansweredReads[0]?.error
  /* The transport preserves the status and the envelope, so a denial arrives as a denial. */
  const threadError = messagesQuery.isError && !(rows.length > 0 && isUnansweredRead(messagesQuery.error))
    ? toChatAppError(messagesQuery.error) : null
  const threadErrorKind: ChatStateKind = isForbiddenError(threadError) ? 'forbidden' : 'error'
  const linkedHistoryUnavailable = Boolean(linkedMessageId && threadError && (
    threadErrorKind === 'forbidden' ||
    (messagesQuery.error instanceof ChatApiRequestError && messagesQuery.error.status === 404)
  ))
  const messageLinkKey = linkedMessageId
    ? JSON.stringify([user?.id, visibleConversationOwnerKey, linkedMessageId])
    : null
  const { page: historyPage, isLoading: isLoadingHistory, hasFailed: historyLoadFailed, loadOlder } = olderMessages

  useEffect(() => {
    handledMessageLinkRef.current = false
    return () => clearMessageHighlightRef.current?.()
  }, [messageLinkKey])

  useEffect(() => {
    if (!linkedMessageId || handledMessageLinkRef.current || !selectedThreadIsAuthoritative) return

    const showUnavailable = () => {
      handledMessageLinkRef.current = true
      toast.info({ title: t('states.linkedMessageUnavailable') })
    }
    if (linkedHistoryUnavailable) {
      showUnavailable()
      return
    }
    if (!messagesQuery.isSuccess || messagesQuery.isFetching || messagesQuery.dataUpdatedAt <= 1) return

    // Let the history prepend and the pane's initial tail positioning settle before jumping.
    let revealFrame = 0
    const settleFrame = requestAnimationFrame(() => {
      revealFrame = requestAnimationFrame(() => {
        const target = conversationRef.current?.querySelector<HTMLElement>(
          `[data-sara-chat-message="${CSS.escape(linkedMessageId)}"]`
        )
        if (target) {
          handledMessageLinkRef.current = true
          target.scrollIntoView({ block: 'center' })
          const focus = answerVersionFocus.current
          answerVersionFocus.current = null
          if (focus?.target.thread_id === selectedThreadId && focus.target.message_id === linkedMessageId) {
            const matchingButton = focus.direction
              ? target.querySelector<HTMLButtonElement>(`[data-answer-version="${focus.direction}"]:not(:disabled)`)
              : null
            const nextFocusable = matchingButton ?? target.querySelector<HTMLButtonElement>('[data-answer-version]:not(:disabled)')
            nextFocusable?.focus({ preventScroll: true })
          }
          const highlight = 'bg-accent'
          target.classList.add(highlight)
          const clear = () => target.classList.remove(highlight)
          const timer = window.setTimeout(clear, MESSAGE_LINK_HIGHLIGHT_MS)
          clearMessageHighlightRef.current = () => {
            window.clearTimeout(timer)
            clear()
          }
          return
        }

        if (isLoadingHistory || historyLoadFailed) return
        // The last page can update the cursor and the rows in separate observer notifications.
        // Only declare absence once the conversation has painted the same rows the cache holds.
        if (queryClient.getQueryData(chatQueryKeys.messages(selectedThreadId)) !== messagesQuery.data ||
            (queryClient.getQueryData(chatQueryKeys.messagePage(selectedThreadId)) ?? null) !== historyPage) return

        if (historyPage?.hasOlder) void loadOlder({ forMessageLink: true })
        else showUnavailable()
      })
    })
    return () => {
      cancelAnimationFrame(settleFrame)
      cancelAnimationFrame(revealFrame)
    }
  }, [
    historyLoadFailed, historyPage, isLoadingHistory, linkedHistoryUnavailable, linkedMessageId,
    loadOlder, messageLinkKey, messagesQuery.data, messagesQuery.dataUpdatedAt, messagesQuery.isFetching,
    messagesQuery.isSuccess, queryClient, selectedThreadId, selectedThreadIsAuthoritative, t, toast,
  ])
  /* A conversation named by the URL reserves the conversation surface before its tenant-scoped
     detail lookup can authorize the messages query. Cached, already-authorized detail keeps flowing
     straight through; an unresolved or rejected detail never falls back to the new-chat entry pane. */
  const conversationIsLoading =
    messagesQuery.isLoading ||
    (selectedThreadId.length > 0 && !selectedThreadIsAuthoritative && !threadError)

  /* "Open in Chat" from the companion panel closes it only after this page has painted the thread:
     two frames after the messages settled, never on a timer. */
  const threadPainted = variant === 'chat' && selectedThreadId.length > 0 &&
    selectedThreadIsAuthoritative && messagesQuery.isSuccess && !conversationIsLoading
  useEffect(() => {
    if (!threadPainted) return
    let second = 0
    const first = requestAnimationFrame(() => {
      second = requestAnimationFrame(() => reportThreadRendered(selectedThreadId))
    })
    return () => {
      cancelAnimationFrame(first)
      cancelAnimationFrame(second)
      clearThreadRendered(selectedThreadId)
    }
  }, [threadPainted, selectedThreadId])

  /**
   * The one action an error state carries.
   *
   * A thread that failed to load has exactly one thing worth trying, and it is a re-read of the same
   * query — not a page reload, which would throw away the composer's draft and every open overlay.
   */
  const refetchThread = messagesQuery.refetch
  const reloadThreadAction = useMemo(
    () => ({ labelKey: 'chat.actions.reload', onAction: () => void refetchThread() }),
    [refetchThread]
  )

  /* ---------------------------------------------------------------------------------------- */
  /* Actions                                                                                    */
  /* ---------------------------------------------------------------------------------------- */

  const copy = useCallback(
    (text: string | null | undefined, successTitle?: string) => {
      if (!text?.trim()) return
      setScreenEventKey(null)
      /* A clipboard refusal is reported in the composer's event slot rather than swallowed. */
      void copyTextToClipboard(text)
        .then(() => {
          if (successTitle) toast({ variant: 'success', title: successTitle })
        })
        .catch(() => setScreenEventKey('chat.events.copyFailed'))
    },
    [toast]
  )

  const handleCopyMessage = useCallback(
    (messageId: string) => {
      copy(messages.find((message) => message.id === messageId)?.content, t('actions.copied'))
    },
    [copy, messages, t]
  )

  const handleSelectMessageSources = useCallback((messageId: string) => {
    setActiveSourceMessageId(messageId)
    setActiveSourceId(null)
    setSourcesOpen(true)
  }, [])

  const handleCloseSources = useCallback(() => {
    setSourcesOpen(false)
  }, [])

  /* Two openers, one state. The conversation cites a whole source and the rail cites an id; the
     screen keeps the id, because that is what survives a list being re-read. */
  const openPeek = useCallback(
    (sourceId: string) => {
      setActiveSourceId(sourceId)
      /* On mobile the rail *is* the sheet and the peek takes the same band, so the sheet steps
         aside rather than stacking a second overlay behind it. */
      if (isMobileViewport) setSourcesOpen(false)
    },
    [isMobileViewport]
  )

  const handleOpenSourcePeek = useCallback(
    (source: ChatSourceView) => openPeek(source.id),
    [openPeek]
  )

  const handleClosePeek = useCallback(() => setActiveSourceId(null), [])

  /**
   * Re-attaches to the run that was interrupted, and never re-reads the thread.
   *
   * `resume()` re-issues the same request under the transport's resume header, so the server
   * rejoins the turn already in progress. Reloading the conversation instead would start a second
   * run for the same user message.
   */
  const handleRetry = useCallback(() => {
    void session.resume()
  }, [session])

  /* ---------------------------------------------------------------------------------------- */
  /* Sending                                                                                    */
  /* ---------------------------------------------------------------------------------------- */

  const handleThreadCreated = useCallback(
    (createdId: string, ownerTenantScopeId: string | null) => {
      /* Thread creation may finish after the reader navigated elsewhere. The new thread and its
         cache remain valid, but that late completion does not own the route anymore. */
      if (
        isFixedConversation || visibleConversationIdRef.current !== '' ||
        visibleTenantScopeIdRef.current !== ownerTenantScopeId
      ) {
        return
      }
      setComposerDraftsByThread((current) => {
        const pendingKey = conversationOwnerKey(ownerTenantScopeId, '')
        const createdKey = conversationOwnerKey(ownerTenantScopeId, createdId)
        const pendingDraft = current[pendingKey]
        if (!pendingDraft || current[createdKey]) return current
        const next = { ...current, [createdKey]: pendingDraft }
        delete next[pendingKey]
        return next
      })
      setChatDraft((current) => current?.scope === `${ownerTenantScopeId ?? ''}:`
        ? { ...current, scope: `${ownerTenantScopeId ?? ''}:${createdId}` }
        : current)
      setCreatedThread({ id: createdId, tenantId: ownerTenantScopeId })
      /* The canonical URL carries the conversation (D-8), so a reload — or a link shared out of
         this tab — lands on the thread the first message just created. */
      router.replace(`${CHAT_ROUTE}?conversation=${encodeURIComponent(createdId)}`, {
        scroll: false,
      })
    },
    [isFixedConversation, router]
  )

  /**
   * Resets only the thread Core proved was still empty and deleted.
   *
   * A failed first message normally leaves the newly created thread in place because the browser
   * cannot know whether persistence committed before the transport failed. `deleted` is the one
   * server-owned outcome that removes that uncertainty. The thread-local cache is then discarded,
   * the shell's canonical Recents cache is refreshed, and the URL returns to the empty Chat route.
   * No client DELETE exists here: Core already performed the guarded compensation.
   */
  const handleProvisionalThreadDeleted = useCallback(
    (deletedThreadId: string, ownerTenantScopeId: string | null) => {
      setCreatedThread((current) => (current?.id === deletedThreadId ? null : current))
      queryClient.removeQueries({ queryKey: chatQueryKeys.thread(deletedThreadId) })
      void queryClient.invalidateQueries({ queryKey: chatQueryKeys.threads })
      if (
        visibleConversationIdRef.current === deletedThreadId &&
        visibleTenantScopeIdRef.current === ownerTenantScopeId
      ) {
        router.replace(CHAT_ROUTE, { scroll: false })
      }
    },
    [queryClient, router]
  )

  const applySendFailureFeedback = useCallback((error: unknown, ownerKey: string) => {
    const appError = toChatAppError(error)
    setSendFailureFeedbackByOwner((current) => ({
      ...current,
      [ownerKey]: { error: appError, eventKey: null },
    }))
  }, [])

  const handleSendFailed = useCallback(
    (draft: string, error: unknown, ownerThreadId: string, ownerTenantScopeId: string | null, failedDiscussion?: CompanionDiscussion, failedAnswerId?: string) => {
      const ownerKey = failedDiscussion?.scope ?? conversationOwnerKey(ownerTenantScopeId, ownerThreadId)
      setDeferredSendFailures((current) => ({
        ...current,
        [ownerKey]: [...(current[ownerKey] ?? []), { draft, error, discussion: failedDiscussion, selectedAnswerId: failedAnswerId }],
      }))
    },
    []
  )

  useEffect(() => {
    // A message sent before the workspace was known comes back under the key of that moment.
    const failureKey = todayScope && deferredSendFailures[todayScope]?.length ? todayScope
      : deferredSendFailures[visibleConversationOwnerKey]?.length ? visibleConversationOwnerKey
        : conversationOwnerKey(null, visibleConversationId)
    const nextFailure = deferredSendFailures[failureKey]?.[0]
    if (!nextFailure || discussion || selectedAnswerId || (!nextFailure.discussion && composerValue.trim())) return

    if (nextFailure.selectedAnswerId) setAnswerPick({ scope: composerScope, id: nextFailure.selectedAnswerId })
    if (nextFailure.discussion) setSelection({ ...nextFailure.discussion, request: nextFailure.draft })
    else setComposerValue(nextFailure.draft)
    if (!isAbortError(nextFailure.error)) applySendFailureFeedback(nextFailure.error, visibleConversationOwnerKey)
    setDeferredSendFailures((current) => {
      const remaining = (current[failureKey] ?? []).slice(1)
      const next = { ...current }
      if (remaining.length > 0) next[failureKey] = remaining
      else delete next[failureKey]
      return next
    })
  }, [
    applySendFailureFeedback,
    composerValue,
    deferredSendFailures,
    selectedAnswerId,
    composerScope,
    discussion,
    todayScope,
    setComposerValue,
    visibleConversationId,
    visibleConversationOwnerKey,
  ])

  const persistedReplyId = sessionOwnsVisibleThread ? streamState.persistedMessage?.id : null
  const sessionHandoverPending = Boolean(
    persistedReplyId && !messages.some((message) => message.id === persistedReplyId)
  )
  const isTurnInFlight = !streamState.observing && (sessionHasInFlightTurn || sessionHandoverPending)
  const selectedThreadAgentStatus = selectedThreadIsAuthoritative
    ? selectedThreadQuery.data?.agent_status
    : null
  /* A durable transcript outcome outranks a stale thread-status cache. This matters after Fast
     Refresh or a background reconciliation: the assistant answer/error can already be canonical
     while an older `processing`/`yielding` detail row still claims that Stop is available.
     A queued question may precede the answer to an earlier turn. Respect its exact attribution. */
  const latestLiveMessage = [...messages].reverse().find((message) => !message.isSuperseded)
  const transcriptOwnsTerminalOutcome = Boolean(
    latestLiveMessage &&
    (!storedTurn || !latestLiveMessage.chatTurnUserMessageId ||
      latestLiveMessage.chatTurnUserMessageId === storedTurn.user_message_id) &&
    ((latestLiveMessage.role === 'assistant' && latestLiveMessage.semanticType !== 'understanding') ||
      latestLiveMessage.semanticType === 'error_notice' ||
      latestLiveMessage.semanticType === 'runtime_status' ||
      (latestLiveMessage.semanticType === 'system_notice' &&
        latestLiveMessage.messageKey === 'chat.runtime.stopped'))
  )
  const serverRunInProgress = selectedThreadAgentStatus === 'processing' || selectedThreadAgentStatus === 'yielding'
  const latestStartedUserMessage = serverRunInProgress ? [...rows].reverse().find(row =>
    row.role === 'user' && !waitingTurns?.some(turn => turn.user_message_id === row.id)) : null
  const serverFeedbackRunning = latestStartedUserMessage?.message_key === CHAT_OWNER_FEEDBACK_MESSAGE_KEY
  const serverRunIsCancellable = serverRunInProgress && (!transcriptOwnsTerminalOutcome || serverFeedbackRunning)
  const canCancelRun = Boolean(threadId) && ((isStreaming && !streamState.answerStored) || serverRunIsCancellable)

  // Z-KM1 owns inheritance, provider support and the resolved request configuration.
  const thinkingOptionsQuery = useChatThinkingOptions(
    threadId, inspectedModelCode, null, !visibleConversationId || Boolean(threadId),
    { thinking: scopedChatDraft?.thinking, effort: scopedChatDraft?.effort }
  )
  const chatSettings = thinkingOptionsQuery.data?.chat_settings
  const effectiveChatSelection = chatSettings?.effective_selection
  const currentOverrides = useMemo(() => scopedChatDraft ?? chatSettings?.selection ?? {}, [scopedChatDraft, chatSettings?.selection])
  const activeThinking = currentOverrides.thinking ?? effectiveChatSelection?.thinking ?? 'off'
  const activeEffort = 'effort' in currentOverrides ? currentOverrides.effort ?? null : effectiveChatSelection?.effort ?? null
  const activeModelCode = currentOverrides.model ?? effectiveChatSelection?.model ?? null
  const effortLabel = activeEffort
    ? chatSettings?.controls.effort.options.find((option) => option.value === activeEffort)?.label ?? activeEffort
    : t('composer.palette.configuration.providerDefault')
  const activeModelLabel = modelEntries.find((model) => model.id === activeModelCode)?.label ??
    chatSettings?.resolved?.model_label ?? activeModelCode
  /* The line the reader sees is built from the values the controls show, so it can never name a
     different selection than the controls beside it. */
  const configurationLine = activeModelLabel
    ? t('composer.palette.configuration.summary', {
        model: activeModelLabel,
        thinking: t(activeThinking === 'on' ? 'composer.palette.configuration.on' : 'composer.palette.configuration.off'),
        effort: effortLabel,
      })
    : t('composer.palette.configuration.unavailable')
  const enginePresets = useMemo(
    () => (enginePresetsQuery.data?.presets ?? []).flatMap((preset) => preset.selection
      ? [{ key: preset.preset, modelCode: preset.selection.model, selection: preset.selection }] : []),
    [enginePresetsQuery.data]
  )
  const matchingPresets = enginePresets.filter((preset) =>
    preset.selection.model === activeModelCode && preset.selection.thinking === activeThinking &&
    preset.selection.effort === activeEffort)
  // A new workspace's Auto and Fast name the same settings. Auto stores no selection of its own,
  // so a stored one that matches both was picked as the other.
  const activeEnginePresetKey = ((Object.keys(currentOverrides).length
    ? matchingPresets.find((preset) => preset.key !== 'auto') : undefined) ?? matchingPresets[0])?.key ?? null
  const thinkingLoadFailed = thinkingOptionsQuery.isError && !chatSettings
  const configurationControl: ComposerChatConfiguration = {
    thinking: activeThinking,
    thinkingValues: chatSettings?.controls.thinking.values ?? [],
    thinkingDisabled: !chatSettings?.controls.thinking.enabled,
    thinkingReason: thinkingLoadFailed ? t('composer.palette.configuration.loadFailed')
      // Core says which values exist; the sentence is the interface's, in the reader's language.
      : !chatSettings || chatSettings.controls.thinking.enabled ? null
        : t(chatSettings.controls.thinking.values.includes('on')
          ? 'composer.palette.configuration.thinkingAlwaysOn' : 'composer.palette.configuration.thinkingUnsupported',
        { model: chatSettings.resolved?.model_label ?? activeModelLabel ?? '' }),
    effort: activeEffort,
    effortOptions: chatSettings?.controls.effort.options ?? [],
    effortDisabled: activeThinking === 'off' || !chatSettings?.controls.effort.options.length,
    effortReason: activeThinking === 'off' ? t('composer.palette.configuration.effortThinkingOff')
      : activeThinking !== effectiveChatSelection?.thinking || !chatSettings || chatSettings.controls.effort.options.length ? null
        : t('composer.palette.configuration.effortNoLevels', { model: chatSettings.resolved?.model_label ?? activeModelLabel ?? '' }),
    detail: configurationLine,
    modelLabel: activeModelLabel,
    saving: updateChatThread.isPending || thinkingOptionsQuery.isFetching,
  }
  const saveChatSelection = useCallback(async (overrides: ChatOverrides) => {
    if (!chatSettings || updateChatThread.isPending) {
      setScreenEventKey('chat.composer.palette.loading')
      return
    }
    const previous = scopedChatDraft
    setChatDraft({ scope: configurationScope, overrides })
    if (!threadId) return
    try {
      await updateChatThread.mutateAsync({
        id: threadId,
        data: { ai_settings: Object.keys(overrides).length > 0 ? overrides : null },
      })
      await thinkingOptionsQuery.refetch()
    } catch {
      /* The refused selection is not kept on screen: the controls go back to what is saved. */
      setChatDraft(previous ? { scope: configurationScope, overrides: previous } : null)
      setScreenEventKey('chat.events.chatSettingsSaveFailed')
    }
  }, [chatSettings, scopedChatDraft, configurationScope, threadId, updateChatThread, thinkingOptionsQuery])
  const changeChatConfiguration = useCallback(
    (change: ChatOverrides) => saveChatSelection({ ...currentOverrides, ...change }),
    [currentOverrides, saveChatSelection]
  )
  /* A preset is a named selection, resolved by Core. "Auto" follows the workspace default, so it
     clears the conversation's own selection instead of copying the default into it. */
  const selectEnginePreset = useCallback((key: 'auto' | 'fast' | 'deep') => {
    const preset = enginePresets.find((candidate) => candidate.key === key)
    if (!preset) return
    void saveChatSelection(key === 'auto' ? {} : { ...preset.selection })
  }, [enginePresets, saveChatSelection])

  /* ---------------------------------------------------------------------------------------- */
  /* Files in the composer                                                                      */
  /* ---------------------------------------------------------------------------------------- */

  const createUploadThread = useCreateThread()
  const createUploadThreadRef = useRef(createUploadThread)
  createUploadThreadRef.current = createUploadThread
  /**
   * A chat upload is stored against a conversation, so the first file of a new conversation
   * creates it. The conversation is named after the file; the first message does not rename it.
   */
  const ensureUploadThread = useCallback(
    async (firstFile: File) => {
      const ownerTenantScopeId = tenantScopeId
      const thread = await createUploadThreadRef.current.mutateAsync({
        context_type: 'none',
        context_id: null,
        title: firstFile.name.slice(0, 120),
        ai_settings: currentOverrides,
      })
      queryClient.setQueryData(
        chatQueryKeys.messages(thread.id),
        (current: ChatMessage[] | undefined) => current ?? []
      )
      handleThreadCreated(thread.id, ownerTenantScopeId)
      return thread.id
    },
    [handleThreadCreated, queryClient, tenantScopeId, currentOverrides]
  )
  const assetPicks = useChatAssetPicks(discussion?.draftKey)
  const addExistingAsset = useCallback(
    (match: AssetDuplicateMatch) => {
      assetPicks.add([
        {
          assetId: match.asset_id,
          name: match.name,
          mime: match.mime ?? 'application/octet-stream',
          sizeBytes: match.size_bytes,
          durationSeconds: null,
        },
      ])
    },
    [assetPicks.add]
  )
  const discardUploadedDuplicate = useCallback(
    (assetId: string, name: string) => {
      const pendingTimer = duplicateDeleteTimersRef.current.get(assetId)
      if (pendingTimer) clearTimeout(pendingTimer)
      let undone = false
      const timer = setTimeout(() => {
        if (undone) return
        duplicateDeleteTimersRef.current.delete(assetId)
        void assetsAPI.deleteAsset(assetId).catch((error: unknown) => {
          toast.error({
            title: t('uploads.duplicate.deleteFailed'),
            description:
              error instanceof Error ? error.message : t('uploads.duplicate.unknownError'),
          })
        })
      }, 6_000)
      duplicateDeleteTimersRef.current.set(assetId, timer)
      toast.success({
        title: t('uploads.duplicate.deleteScheduled', { name }),
        description: t('uploads.duplicate.deleteUndoHint'),
        duration: 6_000,
        action: (
          <ToastAction
            altText={t('uploads.duplicate.undoDelete')}
            onClick={(event) => {
              event.preventDefault()
              undone = true
              const timer = duplicateDeleteTimersRef.current.get(assetId)
              if (timer) clearTimeout(timer)
              duplicateDeleteTimersRef.current.delete(assetId)
              toast.success({ title: t('uploads.duplicate.deleteUndone') })
            }}
          >
            {t('uploads.duplicate.undoDelete')}
          </ToastAction>
        ),
      })
    },
    [t, toast]
  )
  const uploads = useChatUploads({
    draftKey: discussion?.draftKey,
    threadId,
    tenantScopeId,
    actorUserId: user?.id ?? null,
    limits: uploadLimits,
    ensureThread: ensureUploadThread,
    onExistingAsset: addExistingAsset,
    onDiscardUploadedAsset: discardUploadedDuplicate,
  })
  const fileInputRef = useRef<HTMLInputElement>(null)
  /* A conversation named by the URL that is not authorized yet may not take a file either. */
  const canAttachFiles = !sendDisabled && !((isFixedConversation || selectedThreadId) && !threadId)
  const addUploadFiles = uploads.addFiles
  const refetchAudioSettings = audioSettingsQuery.refetch
  const audioLimitKnown = maxAudioUploadMb !== null
  const handleFilesPicked = useCallback(
    (files: FileList | readonly File[] | null) => {
      if (!files || files.length === 0 || !canAttachFiles) return
      const picked = Array.from(files)
      /* Every file is checked against its limit before a request is made. If the audio limit has
         not been read yet, it is read first; if that read fails, Core's refusal names the number. */
      if (audioLimitKnown) addUploadFiles(picked)
      else void refetchAudioSettings().finally(() => addUploadFiles(picked))
    },
    [addUploadFiles, audioLimitKnown, canAttachFiles, refetchAudioSettings]
  )

  /**
   * A paste into the composer that carries files — a screenshot off the clipboard.
   *
   * It takes the one upload path the file pick and the pane's drop already take, so the type and
   * size refusals are the file input's own and no second upload door exists. A clipboard image
   * arrives with no name at all and the upload check reads the extension from the name, so it is
   * named first; the word comes from the catalogue, the stamp from the clock.
   */
  const handlePasteFiles = useCallback(
    (files: readonly File[]) => {
      handleFilesPicked(namePastedFiles(files, t('composer.paste.screenshotLabel'), new Date()))
    },
    [handleFilesPicked, t]
  )

  /**
   * A paste of text into the composer.
   *
   * The field has already taken the characters; this only remembers where the stretch sits. It is
   * read at send time, not here: the reader may still edit or insert around it, and the sent text
   * is the only coordinate that travels.
   */
  const handlePasteText = useCallback((block: ComposerPastedBlock) => {
    pastedBlocksRef.current = [...pastedBlocksRef.current, { ...block, draftKey: discussion?.draftKey }]
  }, [discussion?.draftKey])

  /**
   * Dropping files on the pane.
   *
   * The target is the whole chat pane — the conversation column and the composer under it — not the
   * door alone: a reader carrying a file from the desktop aims at the conversation, and a target the
   * size of one input is a target that gets missed. The retired chat window behaved the same way
   * (`components/chat/ChatWindow.tsx`'s `onDrop={handleFileDrop}` on its outer div).
   *
   * One counter decides whether the overlay is up, and it counts enters against leaves because both
   * fire per element: crossing from the column into the composer reports a leave for the column,
   * which read as a boolean would blink the overlay off and on under the pointer.
   */
  const [fileDragDepth, setFileDragDepth] = useState(0)
  const fileDragActive = isFileDragActive(fileDragDepth)
  const handlePaneDragEnter = useCallback((event: DragEvent<HTMLDivElement>) => {
    if (!dragCarriesFiles(event.dataTransfer.types)) return
    event.preventDefault()
    setFileDragDepth((current) => nextFileDragDepth(current, 'enter'))
  }, [])
  const handlePaneDragLeave = useCallback((event: DragEvent<HTMLDivElement>) => {
    if (!dragCarriesFiles(event.dataTransfer.types)) return
    event.preventDefault()
    setFileDragDepth((current) => nextFileDragDepth(current, 'leave'))
  }, [])
  const handlePaneDragOver = useCallback(
    (event: DragEvent<HTMLDivElement>) => {
      /* Without this the browser shows no drop cursor and fires no `drop` at all. Dragged text
         keeps its own behaviour: this target is for files, and so is the overlay. */
      if (!dragCarriesFiles(event.dataTransfer.types)) return
      event.preventDefault()
      event.dataTransfer.dropEffect = canAttachFiles ? 'copy' : 'none'
    },
    [canAttachFiles]
  )
  const handlePaneDrop = useCallback(
    (event: DragEvent<HTMLDivElement>) => {
      if (!dragCarriesFiles(event.dataTransfer.types)) return
      /* Swallowed whether or not this conversation may take the file: a drop here must never become
         a navigation to it. The refusals themselves are the ones the pick path already speaks. */
      event.preventDefault()
      setFileDragDepth(0)
      handleFilesPicked(event.dataTransfer.files)
    },
    [handleFilesPicked]
  )

  /* A file dropped anywhere else — the sources rail, the shell's sidebar, the space beside the
     measure — is, in the browser's default reading, a navigation to that file. The chat screen
     takes that default away for file drags while it is mounted, and for nothing else: a dragged
     selection still drags as text. */
  useEffect(() => {
    const swallowFileDrag = (event: globalThis.DragEvent) => {
      if (!dragCarriesFiles(event.dataTransfer?.types)) return
      event.preventDefault()
    }
    window.addEventListener('dragover', swallowFileDrag)
    window.addEventListener('drop', swallowFileDrag)
    return () => {
      window.removeEventListener('dragover', swallowFileDrag)
      window.removeEventListener('drop', swallowFileDrag)
    }
  }, [])

  /* The two ways out no `dragleave` of the pane answers: a drag abandoned with Escape, and a drag
     carried back out of the window. Both leave the counter standing above zero, so the overlay is
     taken down directly — a leave that leaves the document has no related target, and no matching
     enter is coming. */
  useEffect(() => {
    if (!fileDragActive) return undefined
    const clearDrag = () => setFileDragDepth(0)
    const handleDocumentLeave = (event: globalThis.DragEvent) => {
      if (event.relatedTarget === null) clearDrag()
    }
    window.addEventListener('dragend', clearDrag)
    window.addEventListener('dragleave', handleDocumentLeave)
    return () => {
      window.removeEventListener('dragend', clearDrag)
      window.removeEventListener('dragleave', handleDocumentLeave)
    }
  }, [fileDragActive])

  /* Files that are already in the DAM: picked, never uploaded. A pick is ready the moment it is
     chosen — there is no transfer to wait for and no size limit to check in the browser, because
     Core owns who may see the file and says so when the answer is no. */
  const handleAssetsPicked = useCallback(
    (picked: readonly ChatAssetPick[]) => {
      if (!canAttachFiles) return
      assetPicks.add(picked)
    },
    [assetPicks, canAttachFiles]
  )
  const handleUseExistingUpload = useCallback(
    (uploadId: string) => {
      const match = uploads.useExisting(uploadId)
      if (match) addExistingAsset(match)
    },
    [addExistingAsset, uploads]
  )
  const handleUploadDuplicateAnyway = useCallback(
    (uploadId: string) => uploads.uploadDuplicateAnyway(uploadId),
    [uploads]
  )
  const handleKeepBothUploads = useCallback(
    (uploadId: string) => uploads.keepBoth(uploadId),
    [uploads]
  )
  /* One chip list, one remove handler: the id prefix says which owner a chip belongs to. */
  const handleRemoveChip = useCallback(
    (chipId: string) => {
      if (chipId.startsWith(ASSET_PICK_CHIP_PREFIX)) {
        assetPicks.remove(chipId.slice(ASSET_PICK_CHIP_PREFIX.length))
        return
      }
      uploads.remove(chipId)
    },
    [assetPicks, uploads]
  )
  const handleUploadsReturned = useCallback(
    (...args: Parameters<typeof uploads.restore>) => {
      uploads.restore(...args)
      /* The turn was not stored, so a picked DAM file is not attached either: its chip comes back. */
      assetPicks.restore(args[3])
    },
    [assetPicks, uploads]
  )
  const [editedUnconfirmedKey, setEditedUnconfirmedKey] = useState<string | null>(null)
  /* A waiting message that is taken back returns at once, with its files, in front of what stands in the
     field (decided 2026-12-29): nothing the reader wrote is replaced, and nothing waits unseen for an empty
     field. Its Today card opens again only over an empty field, because a card would hide what is in it. */
  const handleDraftWithdrawn = useCallback((draft: WithdrawnDraft) => {
    const fieldIsEmpty = !discussion && !composerValue.trim() &&
      uploads.items.length === 0 && assetPicks.picks.length === 0
    const card = fieldIsEmpty && draft.discussion?.scope === todayScope ? draft.discussion : null
    const into = (discussion ?? card)?.draftKey
    const before = (inField: string) => {
      // The field already holds the reader's edited copy of this very message.
      if (editedUnconfirmedKey === draft.key && inField.includes(draft.text)) return inField
      if (!inField.trim()) return draft.text
      return draft.text ? `${draft.text}\n${inField}` : inField
    }
    if (discussion) {
      setSelection(current => current?.draftKey === discussion.draftKey
        ? { ...current, request: before(current.request), edited: true } : current)
    } else if (card) setSelection({ ...card, request: draft.text })
    else {
      const ownerKey = conversationOwnerKey(draft.tenantScopeId, draft.threadId)
      setComposerDraftsByThread(current => ({ ...current, [ownerKey]: before(current[ownerKey] ?? '') }))
    }
    uploads.restore(draft.uploads, draft.threadId, draft.tenantScopeId, into)
    assetPicks.takeBack(draft.assetIds, into)
    pastedBlocksRef.current = [...pastedBlocksRef.current, ...draft.pastedBlocks.map(block => ({
      ...block, text: draft.text.slice(block.start, block.end), draftKey: into,
    }))]
    if (draft.selectedAnswerId && !selectedAnswerId) setAnswerPick({ scope: composerScope, id: draft.selectedAnswerId })
  }, [assetPicks, composerScope, composerValue, discussion, editedUnconfirmedKey, selectedAnswerId, todayScope, uploads])
  const handleSendAccepted = useCallback(
    (attached: readonly ChatUploadAttachment[]) => {
      uploads.markAttached(attached)
    },
    [uploads.markAttached]
  )

  const uploadChips = useMemo<ComposerUpload[]>(
    () =>
      uploads.items.map((item) => {
        const size = formatFileSize(locale, item.sizeBytes)
        const sent = item.loadedBytes === null ? null : formatFileSize(locale, item.loadedBytes)
        const kind = item.isAudio ? t('files.kindAudio') : null
        const duplicate = item.duplicateMatches[0]
        const extraMatches = Math.max(0, item.duplicateMatchCount - 1)
        const date = duplicate ? formatDisplayDate(locale, duplicate.uploaded_at) : ''
        const duplicateMessage = duplicate
          ? item.duplicateState === 'post-upload'
            ? t('uploads.duplicate.uploaded', { name: duplicate.name, date })
            : t('uploads.duplicate.probable', { name: duplicate.name, date })
          : ''
        return {
          id: item.id,
          name: item.name,
          status: item.status,
          /* Sent completely and not answered yet: no percentage, the bar runs without an end. */
          progressPercent:
            item.status === 'uploading' &&
            !item.saving &&
            item.loadedBytes !== null &&
            item.sizeBytes > 0
              ? Math.min(100, Math.floor((item.loadedBytes / item.sizeBytes) * 100))
              : null,
          detail:
            item.status === 'checking'
              ? t('uploads.duplicate.checking')
              : item.status === 'uploading'
                ? item.saving
                  ? t('uploads.saving')
                  : sent && size
                    ? t('uploads.sentOf', { sent, total: size })
                    : size
                : [kind, size].filter(Boolean).join(' · ') || null,
          previewUrl: item.previewUrl,
          duplicateAfterUpload: item.duplicateState === 'post-upload',
          duplicateQuestion:
            item.status === 'needs-choice' && duplicate
              ? {
                  message:
                    duplicateMessage +
                    (extraMatches > 0
                      ? ` ${t('uploads.duplicate.more', { count: extraMatches })}`
                      : ''),
                  detail:
                    item.duplicateState === 'post-upload'
                      ? t('uploads.duplicate.newCopyRemains')
                      : item.duplicateMatches
                          .map(
                            (match) =>
                              `${match.name} · ${formatDisplayDate(locale, match.uploaded_at)}`
                          )
                          .join(' · '),
                  matchCount: item.duplicateMatchCount,
                  useExistingLabel: t('uploads.duplicate.useExisting'),
                  uploadLabel:
                    item.duplicateState === 'post-upload'
                      ? t('uploads.duplicate.keepBoth')
                      : t('uploads.duplicate.uploadAnyway'),
                }
              : null,
          errorText: item.rejection
            ? tRoot(item.rejection.messageKey, {
                name: item.name,
                ...(item.rejection.params ?? {}),
              })
            : null,
          errorLink:
            item.rejection?.settingsHref && mayOpenProcessSettings
              ? { href: item.rejection.settingsHref, label: t('uploads.openLimitSetting') }
              : null,
          canRetry: item.canRetry,
        }
      }),
    [mayOpenProcessSettings, locale, t, tRoot, uploads.items]
  )
  /*
   * Picked DAM files are chips in the same row, in the same design — one visible list, never a
   * second chip shape. They are ready the moment they are picked: no transfer runs for them, so
   * there is no percentage and no bar, only the name and what the list API already carried (size,
   * and a duration only when the API gave one).
   */
  const assetPickChips = useMemo<ComposerUpload[]>(
    () =>
      assetPicks.picks.map((pick) => {
        const size = formatFileSize(locale, pick.sizeBytes)
        const kind = isAudioUploadMime(pick.mime) ? t('files.kindAudio') : null
        const duration =
          pick.durationSeconds === null
            ? null
            : t('files.duration', {
                duration: Math.max(1, Math.round(pick.durationSeconds / 60)),
              })
        return {
          id: `${ASSET_PICK_CHIP_PREFIX}${pick.assetId}`,
          name: pick.name,
          status: 'ready' as const,
          progressPercent: null,
          detail: [kind, size, duration].filter(Boolean).join(' · ') || null,
        }
      }),
    [assetPicks.picks, locale, t]
  )
  const composerUploads = useMemo<ComposerUpload[]>(
    () => [...uploadChips, ...assetPickChips],
    [assetPickChips, uploadChips]
  )
  /** Stop for a message Core had not confirmed yet: the same outcome as the ordinary Stop, for its turn only. */
  const stopSentMessage = useCallback(async (sentThreadId: string, messageRequestKey: string) => {
    const isVisible = () => visibleConversationIdRef.current === sentThreadId
    try {
      const outcome = await stopSentChatMessage(sentThreadId, messageRequestKey)
      if (outcome.message_accepted) {
        // The next message waits for this answer, so the open stream can only be the stopped turn's.
        if (outcome.cancelled && session.getState().threadId === sentThreadId) session.cancel()
        if (isVisible()) {
          setScreenEventKey(outcome.cancelled ? 'chat.events.cancelSucceeded' : 'chat.events.cancelNoActiveRun')
        }
      }
      return outcome.message_accepted
    } catch (error) {
      if (isVisible()) setScreenEventKey('chat.events.cancelFailed')
      throw error
    } finally {
      void queryClient.invalidateQueries({ queryKey: chatQueryKeys.thread(sentThreadId) }).catch(() => undefined)
    }
  }, [queryClient, session])

  const sendController = useChatSend({
    stopSentMessage,
    companionPage: isCompanion ? companionPage : undefined,
    actorUserId: user?.id ?? null,
    threadId,
    visibleThreadId: visibleConversationId,
    tenantScopeId,
    session,
    history: messages,
    enginePresetKey: null,
    aiSettings: isProactive ? undefined : currentOverrides,
    isOffline,
    isTurnInFlight,
    persistedMessage: streamState.persistedMessage,
    streamThreadId: streamState.threadId,
    streamPhase: streamState.phase,
    onThreadCreated: handleThreadCreated,
    onProvisionalThreadDeleted: handleProvisionalThreadDeleted,
    onSendFailed: handleSendFailed,
    onUploadsReturned: handleUploadsReturned,
    onDraftWithdrawn: handleDraftWithdrawn,
    onSendAccepted: handleSendAccepted,
  })

  const composerDelivering = useRef(false)
  composerDelivering.current = sendController.isSending || sendController.awaitingAcceptance

  // Core already owns dispatch. Both a feedback click and a cold open attach to
  // the admitted message without posting a question or replacing a local send.
  const observeTurn = useCallback((messageId: string, feedback: boolean) => {
    const actorId = user?.id
    const current = session.getState()
    if (!threadId || !tenantScopeId || !actorId || composerDelivering.current || isChatStreamOpen(threadId) ||
        current.phase === 'starting' || current.phase === 'streaming' || current.phase === 'resuming' ||
        (current.threadId === threadId && current.turnMessageId === messageId)) return
    const workspaceId = getActiveWorkspaceId(actorId)
    const isCurrent = () => timingOwnerRef.current?.actorId === actorId &&
      visibleConversationIdRef.current === threadId && visibleTenantScopeIdRef.current === tenantScopeId &&
      getActiveWorkspaceId(actorId) === workspaceId
    feedbackStreamMessageId.current = feedback ? messageId : null
    void session.start({
      threadId,
      message_id: messageId,
      messages: [],
      context_type: 'none',
      context_id: null,
      resume_active_run: true,
      sessionGetter: async () => {
        const auth = await getAuthenticatedSession()
        return isCurrent() && auth?.user.id === actorId ? auth : null
      },
      onTurnAccepted: event => isCurrent() && event.thread_id === threadId &&
        event.tenant_id === tenantScopeId && event.user_message_id === messageId,
    }).catch(() => undefined).finally(() => {
      if (isCurrent()) void queryClient.invalidateQueries({ queryKey: chatQueryKeys.thread(threadId) })
    })
  }, [queryClient, session, tenantScopeId, threadId, user?.id])

  useEffect(() => () => session.leaveObservation(), [session, threadId, tenantScopeId, user?.id])

  useEffect(() => {
    if (!serverRunIsCancellable || !storedTurn || storedTurn.final_message_id ||
        (storedTurn.status !== 'running' && storedTurn.status !== 'background') ||
        selectedThreadQuery.data?.tenant_id !== tenantScopeId ||
        latestStartedUserMessage?.id !== storedTurn.user_message_id) return
    // Only the committed screen attaches, including when React immediately replays the effect.
    let visible = true
    queueMicrotask(() => {
      if (visible) observeTurn(storedTurn.user_message_id, serverFeedbackRunning)
    })
    return () => { visible = false }
  }, [serverRunIsCancellable, storedTurn, selectedThreadQuery.data?.tenant_id, tenantScopeId,
    latestStartedUserMessage?.id, serverFeedbackRunning, observeTurn, streamState.phase,
    sendController.isSending, sendController.awaitingAcceptance])

  const handleRateMessage = useCallback(async (messageId: string, request: ChatOwnerFeedbackRequest) => {
    const actorId = user?.id
    if (!threadId || !tenantScopeId || !actorId) return
    const ownsConversation = () => timingOwnerRef.current?.actorId === actorId &&
      visibleConversationIdRef.current === threadId && visibleTenantScopeIdRef.current === tenantScopeId

    try {
      const workspaceId = getActiveWorkspaceId(actorId)
      const isCurrent = () => ownsConversation() && getActiveWorkspaceId(actorId) === workspaceId
      const accepted = await rateChatMessage(queryClient, { actorId, threadId, messageId, isCurrent }, request)
      if (!accepted?.message_id || !accepted.chat_turn_id || !isCurrent()) return
      observeTurn(accepted.message_id, true)
    } catch {
      if (ownsConversation()) toast({ variant: 'destructive', title: t('feedback.failed') })
    }
  }, [observeTurn, queryClient, t, tenantScopeId, threadId, toast, user?.id])

  const { unconfirmedSend } = sendController
  // Show the preserved draft when the user has not started writing another one. Keep it separate
  // from their edits so confirming the send only removes the read-back of the submitted text.
  const unconfirmedText = unconfirmedSend && editedUnconfirmedKey !== unconfirmedSend.key
    ? unconfirmedSend.text
    : ''
  const composerDisplayValue = discussion?.request ?? (composerValue || unconfirmedText)
  // The companion draws no error view of its own: what the reader may no longer see leaves it just the same.
  const accessIsLost = isCompanion && Boolean(threadError)
  // While delivery is unconfirmed the composer holds the only safe copy of the question, so the
  // optimistic row (`pending-<key>`, see use-chat-send.ts) stays out of the history until the
  // backend accepts it and the cache swaps it for the saved row.
  const historyMessages = useMemo(
    () => accessIsLost ? [] : unconfirmedSend
      ? messages.filter((message) => message.id !== `pending-${unconfirmedSend.key}`)
      : messages,
    [accessIsLost, messages, unconfirmedSend]
  )
  const handleComposerChange = useCallback((value: string) => {
    if (unconfirmedSend) setEditedUnconfirmedKey(unconfirmedSend.key)
    if (discussion) {
      setSelection(value ? { ...discussion, request: value, edited: true } : null)
    } else setComposerValue(value)
  }, [discussion, setComposerValue, unconfirmedSend])

  /* Recordings attached to this conversation, and what "Audio → Präsentation" is doing with them. */
  const audioAssetIds = useMemo(() => {
    const ids = new Set<string>()
    for (const message of allMessages) {
      for (const file of message.files ?? []) {
        if (isAudioUploadMime(file.mime)) ids.add(file.assetId)
      }
    }
    return ids.size > 0 ? Array.from(ids) : NO_ASSET_IDS
  }, [allMessages])
  const audioPresentation = useAudioPresentationJobs({
    threadId,
    tenantScopeId,
    assetIds: audioAssetIds,
    /* Unknown legacy card types may need the template catalogue; SemanticMessage exposes the
       action only after the canonical artifact read proves artifact_type === 'presentation'. */
    hasPresentationCard: allMessages.some((message) => message.semanticType === 'artifact_revision'),
    /* SARA starts a job during a turn: read the recordings again when a row arrives or a stream ends. */
    refreshKey: messagesQuery.isPending ? '' : `${rows.length}:${streamState.phase}`,
    canOpenProcessSettings: mayOpenProcessSettings,
  })

  /**
   * The job API does not identify the source message, so a matching attachment cannot prove which
   * turn started a later run. Keep each visible job in its own timestamped tail line rather than
   * back-inserting it beneath an older message that happens to carry the same asset.
   */
  const presentationPlacement = useMemo(() => {
    const byMessageId = new Map<string, AudioPresentationJob[]>()
    const jobsBySourceMessageId = new Map<string, Map<string, AudioPresentationJob>>()
    const unplaced = [...audioPresentation.visibleJobs]
    /* Finished `done` jobs are represented by their artifact card and are excluded from
       `visibleJobs`; the source attachment still needs that job to show its ready state. */
    for (const job of audioPresentation.latestJobByAssetId.values()) {
      const jobAt = Date.parse(job.created_at)
      let ownerIndex = -1
      for (let index = allMessages.length - 1; index >= 0; index -= 1) {
        const message = allMessages[index]
        if (message.role !== 'user') continue
        const carries = (message.files ?? []).some((file) => file.assetId === job.asset_id)
        if (!carries) continue
        const sentAt = message.createdAt ? Date.parse(message.createdAt) : Number.NaN
        if (Number.isFinite(sentAt) && Number.isFinite(jobAt) && sentAt > jobAt) continue
        ownerIndex = index
        break
      }
      const sourceMessageId = ownerIndex >= 0 ? allMessages[ownerIndex]?.id : null
      if (sourceMessageId) {
        const sourceJobs = jobsBySourceMessageId.get(sourceMessageId)
        if (sourceJobs) sourceJobs.set(job.asset_id, job)
        else jobsBySourceMessageId.set(sourceMessageId, new Map([[job.asset_id, job]]))
      }
    }
    return { byMessageId, jobsBySourceMessageId, unplaced }
  }, [allMessages, audioPresentation.latestJobByAssetId, audioPresentation.visibleJobs])

  /** The jobs still running in this conversation: what the one quiet line under the composer says. */
  const runningPresentationJobs = useMemo(
    () => audioPresentation.visibleJobs.filter((job) => !isAudioPresentationJobFinished(job)),
    [audioPresentation.visibleJobs]
  )
  const firstRunningPresentationJob = runningPresentationJobs[0] ?? null

  const visibleIsSending =
    sendController.isSending &&
    sendController.sendingThreadId === threadId &&
    sendController.sendingTenantScopeId === tenantScopeId

  /**
   * The run the conversation is currently showing, which stops being the last one the moment the
   * reader sends again.
   *
   * The session only clears its events in `start()`, and `start()` is the last step of a send —
   * after the thread-create and the message-persist. So for the whole pre-flight window a second
   * turn is already on screen while the previous turn's events are still the session's state, and
   * the pane anchors the work timeline under the newest user turn: the steps of the answer *before*
   * this one would appear underneath the message the reader just wrote, as though they belonged to
   * it. They also crowd out `ChatLeadIn`, which stands aside for real progress and cannot tell that
   * this progress is not about this turn.
   *
   * Both follow from the same wrong premise, so both are answered in the same place: while a send is
   * in flight there is no current run to describe yet.
   */
  // An early observer can disconnect before the POST is acknowledged. The composer owns
  // that transport wait, while an error on an accepted turn still belongs to the conversation.
  const showingBackgroundFeedback = !isStreaming && !visibleIsSending && serverFeedbackRunning &&
    latestStartedUserMessage.id !== feedbackStreamMessageId.current
  const streamOwnsVisibleThread = !showingBackgroundFeedback && (!visibleIsSending || streamState.observing) &&
    sessionOwnsVisibleThread &&
    !(sendController.awaitingAcceptance && streamState.phase === 'interrupted')
  const runtimeEvents = streamOwnsVisibleThread ? streamState.runtimeEvents : NO_RUNTIME_EVENTS
  const visibleLatestEvent = latestRuntimeEvent(runtimeEvents)
  const activity = runtimeActivity({ events: runtimeEvents, nowMs })
  const retryAvailable = runtimeRetryAvailable(visibleLatestEvent)
  const observingFeedback = Boolean(streamOwnsVisibleThread && streamState.turnMessageId &&
    streamState.turnMessageId === feedbackStreamMessageId.current)
  // The branch POST admits the turn in Core. Its persisted question and thread status
  // feed the existing chat lifecycle while the browser is observing it through reads.
  const backgroundAnswerVersionMessageId = serverRunIsCancellable && latestStartedUserMessage &&
    allMessages.some(message => message.id === latestStartedUserMessage.id &&
      message.messageParams.answer_variant_question === true) ? latestStartedUserMessage.id : null
  const visibleStreamPhase = showingBackgroundFeedback || visibleIsSending ||
    (backgroundAnswerVersionMessageId && !streamOwnsVisibleThread)
    ? 'starting'
    : streamOwnsVisibleThread ? streamState.phase : 'idle'

  /**
   * Stops the active server run for the authoritative thread.
   *
   * Core owns the cancellation outcome. The local stream closes only after Core confirms that it
   * stopped something; otherwise the surface would say "cancelled" while the model kept running.
   * The thread status also keeps this control available after a background handoff, when this tab
   * no longer has a foreground request to close.
   */
  const handleCancelRun = useCallback(async () => {
    if (!threadId || cancelRunPendingRef.current) return
    cancelRunPendingRef.current = true
    setScreenEventKey(null)
    const cancelThreadId = threadId

    try {
      const outcome = await cancelActiveChatRun(cancelThreadId)
      if (outcome.cancelled) {
        if (sessionOwnsVisibleThread) session.cancel()
        setScreenEventKey('chat.events.cancelSucceeded')
      } else {
        setScreenEventKey('chat.events.cancelNoActiveRun')
      }
      void queryClient
        .invalidateQueries({ queryKey: chatQueryKeys.thread(cancelThreadId) })
        .catch(() => undefined)
    } catch {
      setScreenEventKey('chat.events.cancelFailed')
    } finally {
      cancelRunPendingRef.current = false
    }
  }, [queryClient, session, sessionOwnsVisibleThread, threadId])

  /** What Stop does right now: take back a message SARA has not accepted yet, or end her run. */
  const stopRun = sendController.awaitingAcceptance || (!canCancelRun && sendController.hasPendingSend)
    ? sendController.cancelUnconfirmedSend
    : canCancelRun ? handleCancelRun : undefined
  /* While the button in the field sends, Stop stands in SARA's own status line, if she has one on screen. */
  const [stopHasPlace, setStopHasPlace] = useState(false)
  const [stopMoved, setStopMoved] = useState(false)

  const handleWithdrawWaitingTurn = useCallback(async (turn: ChatWaitingTurn) => {
    if (!threadId) return
    try {
      const outcome = await cancelActiveChatRun(threadId, turn.id)
      const current = session.getState()
      if (outcome.cancelled && current.threadId === threadId && current.turnMessageId === turn.user_message_id) {
        session.cancel()
      }
      if (visibleRunOwnerKeyRef.current === visibleRunOwnerKey) {
        setScreenEventKey(outcome.cancelled ? 'chat.events.withdrawSucceeded' : 'chat.events.cancelNoActiveRun')
      }
    } catch {
      if (visibleRunOwnerKeyRef.current === visibleRunOwnerKey) setScreenEventKey('chat.events.cancelFailed')
    } finally {
      void queryClient.invalidateQueries({ queryKey: chatQueryKeys.thread(threadId) }).catch(() => undefined)
    }
  }, [queryClient, session, threadId, visibleRunOwnerKey])

  /**
   * ⏎ with a draft in the field.
   *
   * The field clears as the request leaves: a draft that stays put while a turn opens
   * reads as a message that did not send. `send` decides between sending now and queuing — offline,
   * or while this tab already owns a turn, the draft waits rather than being refused, which is what
   * keeps ⏎ working while the Send button says Stop.
   */
  const handleSubmit = useCallback(
    /* `draft` is the field's own text when the turn text differs from it (picked context adds a
       trailing line), so the field is cleared exactly when it still holds what was sent. The answer
       tells the composer whether the turn was taken: `false` keeps its picked context with the
       draft that stays in the field. */
    async (text: string, draft?: string, sentDiscussion?: CompanionDiscussion): Promise<boolean> => {
      /* A URL-selected conversation owns the composer before its tenant-scoped detail query has
         resolved, but it may not own a delivery yet. Preserve the draft until that authority is
         known instead of treating the temporary empty `threadId` as permission to create a new
         conversation behind the loading route. */
      if (sendDisabled || ((isFixedConversation || selectedThreadId) && !threadId)) return false
      // The resolved configuration is display-only. Core resolves inheritance for the send;
      // a missing, failed or refreshing preview must never prevent a message reaching Core.

      /* A file that is still on its way would be left behind by this turn. The draft stays in the
         field and the footer says why; nothing is sent without the file the reader attached. */
      if (uploads.isUploading) {
        setScreenEventKey('chat.events.uploadInProgress')
        return false
      }

      const attached = uploads.readyAttachments
      const pickedAssets = assetPicks.picks
      /* Each pasted stretch keeps its mark only where its words still stand exactly once in the
         sent turn; a block that was edited, doubled or removed simply drops out. */
      const pastedBlocks = pastedBlocksRef.current.flatMap((block) => {
        if (block.draftKey !== sentDiscussion?.draftKey) return []
        const first = text.indexOf(block.text)
        if (first < 0 || text.indexOf(block.text, first + 1) >= 0) return []
        return [{ start: first, end: first + block.text.length }]
      })
      if (beforeSend && !await prepareSendInCurrentScope()) return false
      // Queued drafts leave immediately. On a direct send the browser takes the
      // request first, before clearing the field can force a synchronous render.
      const clearDraft = (reused = false) => {
        if (selectedAnswerId) setAnswerPick(current => current === answerPick ? null : current)
        if (sentDiscussion) setSelection(current => current === sentDiscussion ? null : current)
        else setComposerValue((current) => current === (draft ?? text) ? '' : current)
        /* The chips leave with the text, not seconds later when the server confirms the turn. A turn
           that is not stored brings them back (`onUploadsReturned`). */
        uploads.markAttached(attached)
        assetPicks.markAttached(pickedAssets)
        if (reused) return

        setSendFailureFeedbackByOwner((current) => {
          if (!current[visibleConversationOwnerKey]) return current
          const next = { ...current }
          delete next[visibleConversationOwnerKey]
          return next
        })
        // A message that waits stands in the conversation and says so there, with its way back.
        setScreenEventKey(null)
      }
      const outcome = sendController.send(
        text,
        attached,
        pickedAssets.map((pick) => pick.assetId),
        () => assetPicks.confirm(pickedAssets),
        undefined,
        pastedBlocks,
        sentDiscussion,
        selectedAnswerId,
        clearDraft
      )
      if (outcome === 'empty') return false
      pastedBlocksRef.current = pastedBlocksRef.current.filter(block => block.draftKey !== sentDiscussion?.draftKey)
      if (outcome !== 'sent') clearDraft(outcome === 'reused')
      return true
    },
    [
      answerPick,
      selectedAnswerId,
      sendController,
      isFixedConversation,
      beforeSend,
      prepareSendInCurrentScope,
      sendDisabled,
      selectedThreadId,
      setComposerValue,
      threadId,
      uploads,
      assetPicks,
      visibleConversationOwnerKey,
    ]
  )

  const openAnswerConversation = useCallback((targetThreadId: string, messageId?: string) => {
    const query = new URLSearchParams({ conversation: targetThreadId })
    if (messageId) query.set('message', messageId)
    if (isCompanion) requestHandoff(targetThreadId)
    router.push(`${CHAT_ROUTE}?${query}`, { scroll: false })
  }, [isCompanion, router])

  const handleOpenAnswerVersion = useCallback((target: AnswerVersionTarget, direction?: 'previous' | 'next') => {
    answerVersionFocus.current = { target, direction }
    void queryClient.invalidateQueries({ queryKey: chatQueryKeys.thread(target.thread_id), refetchType: 'none' })
    openAnswerConversation(target.thread_id, target.message_id)
  }, [openAnswerConversation, queryClient])

  const answerRetryClicks = useRef(new Map<string, { key: string; sending: boolean }>())
  const [retryingAnswerIds, setRetryingAnswerIds] = useState<ReadonlySet<string>>(() => new Set())
  const handleRetrySelected = useCallback(async (messageId: string) => {
    const actorId = user?.id
    if (sendDisabled || isProactive || !threadId || !tenantScopeId || !actorId) return
    const workspaceId = getActiveWorkspaceId(actorId)
    const isCurrent = () => timingOwnerRef.current?.actorId === actorId &&
      visibleConversationIdRef.current === threadId && visibleTenantScopeIdRef.current === tenantScopeId &&
      getActiveWorkspaceId(actorId) === workspaceId
    const scopeKey = JSON.stringify([actorId, tenantScopeId, threadId, messageId])
    const prior = answerRetryClicks.current.get(scopeKey)
    if (prior?.sending) return
    const key = prior?.key ?? crypto.randomUUID()
    answerRetryClicks.current.set(scopeKey, { key, sending: true })
    setRetryingAnswerIds(ids => new Set(ids).add(messageId))
    try {
      const created = await retryChatAnswer({ actorId, threadId, tenantId: tenantScopeId, isCurrent }, messageId, key)
      answerRetryClicks.current.delete(scopeKey)
      if (!created || !isCurrent()) return
      void queryClient.invalidateQueries({ queryKey: chatQueryKeys.threads })
      openAnswerConversation(created.id)
    } catch (error) {
      // An uncertain delivery reuses the same key. A definite refusal settles this click.
      if (error instanceof ChatApiRequestError && error.status < 500) answerRetryClicks.current.delete(scopeKey)
      else answerRetryClicks.current.set(scopeKey, { key, sending: false })
      if (isCurrent()) toast.error({ title: t('answerFooter.retryFailed') })
    } finally {
      setRetryingAnswerIds(ids => {
        const next = new Set(ids)
        next.delete(messageId)
        return next
      })
    }
  }, [isProactive, openAnswerConversation, queryClient, sendDisabled, t, tenantScopeId, threadId, toast, user?.id])

  /**
   * A prepared request from a recording's "⋯" menu (Zusammenfassung, Protokoll, Zitate finden):
   * inserted AND sent as the reader's own turn, with the recording attached by reference — the
   * same `asset_ids` path a DAM file picked in the palette takes, no upload and no second owner.
   */
  const handleSendAudioRequest = useCallback(
    async (request: ChatAudioRequest) => {
      if (sendDisabled || ((isFixedConversation || selectedThreadId) && !threadId)) return
      if (beforeSend && !await prepareSendInCurrentScope()) return
      sendController.send(t(`files.${request.messageKey}`), [], [request.assetId])
    },
    [isFixedConversation, beforeSend, prepareSendInCurrentScope, sendDisabled, sendController, selectedThreadId, t, threadId]
  )

  /**
   * The one-shot Help/Start handoff — `/chat?prompt=<text>&submit=1`.
   *
   * A plain prompt still inserts a draft, exactly as a starter does: it hands the draft over and
   * this screen inserts it into the composer, never sending it. The explicit submit marker follows
   * the exact same `handleSubmit` path as the composer button instead — it creates/adopts the
   * thread, persists the user's turn and starts the canonical stream. No synthetic keyboard event
   * and no second send owner.
   *
   * - **Once.** The ref, not the dependency list, is what guarantees that: `useSearchParams`
   *   returns a new object on every render, and re-inserting or re-sending on a later one would
   *   act on whatever the reader had typed since.
   * - **A plain prompt never overwrites a draft.** A field that already holds something keeps it.
   * - **Both parameters are stripped.** `history.replaceState` takes them out of the address so a
   *   reload does not repeat the handoff. It is a `replaceState` rather than `router.replace` on
   *   purpose: this is the same document and the same thread, and asking the router to navigate
   *   would re-render the screen to remove a query parameter.
   */
  useEffect(() => {
    if (isFixedConversation || promptHandoffRef.current) return
    promptHandoffRef.current = true

    const handoff = searchParams.get(PROMPT_PARAM)?.trim() ?? ''
    if (!handoff) return

    if (searchParams.get(PROMPT_SUBMIT_PARAM) === '1') {
      handleSubmit(handoff)
    } else {
      setComposerValue((current) => (current.trim() ? current : handoff))
    }

    if (typeof window === 'undefined') return
    const url = new URL(window.location.href)
    url.searchParams.delete(PROMPT_PARAM)
    url.searchParams.delete(PROMPT_SUBMIT_PARAM)
    window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`)
  }, [handleSubmit, isFixedConversation, searchParams, setComposerValue])

  const handleToggleMessageContext = useCallback(
    (messageId: string, nextInContext: boolean) => {
      toggleMessageContext.mutate({ messageId, threadId, aiContextEnabled: nextInContext })
    },
    [threadId, toggleMessageContext]
  )

  /**
   * Deleting never opens a confirm dialogue. The message leaves the surface at once and the
   * request is issued when the undo window closes, so an undone delete never reached the backend
   * at all — which is also why the backend needs no restore route, and has none.
   */
  const handleDeleteMessage = useCallback(
    (messageId: string) => {
      setPendingDeleteIds((ids) => (ids.indexOf(messageId) >= 0 ? ids : [...ids, messageId]))
      const handle = window.setTimeout(() => {
        deleteTimersRef.current.delete(messageId)
        deleteMessage.mutate({ messageId, threadId })
      }, UNDO_WINDOW_MS)
      deleteTimersRef.current.set(messageId, handle)
    },
    [deleteMessage, threadId]
  )

  const handleUndoDeleteMessage = useCallback((messageId: string) => {
    const handle = deleteTimersRef.current.get(messageId)
    if (handle !== undefined) {
      window.clearTimeout(handle)
      deleteTimersRef.current.delete(messageId)
    }
    setPendingDeleteIds((ids) => ids.filter((id) => id !== messageId))
  }, [])

  useEffect(() => {
    const timers = deleteTimersRef.current
    return () => {
      /* Leaving the screen abandons a delete that is still inside its undo window. Nothing was
         destroyed, so the safe outcome is the message staying. */
      for (const handle of timers.values()) window.clearTimeout(handle)
      timers.clear()
    }
  }, [])

  const handleForkFromMessage = useCallback(
    (messageId: string) => {
      const ownerTenantScopeId = tenantScopeId
      const ownerConversationId = visibleConversationIdRef.current
      branchThread.mutate({ threadId, untilMessageId: messageId }, {
        onSuccess: (created) => {
          // A late fork response must not navigate a reader who has changed tenant or chat.
          if (visibleConversationIdRef.current !== ownerConversationId ||
              visibleTenantScopeIdRef.current !== ownerTenantScopeId) return
          router.push(`${CHAT_ROUTE}?conversation=${encodeURIComponent(created.id)}`, { scroll: false })
        },
      })
    },
    [branchThread, router, tenantScopeId, threadId]
  )

  const handleAnswerWriteProposal = useCallback(
    (messageId: string, answer: WriteProposalAnswer) => {
      const proposal = proposalsByMessageId.get(messageId)
      if (!proposal) return
      answerWriteProposal.mutate({ threadId, proposal, answer })
    },
    [answerWriteProposal, proposalsByMessageId, threadId]
  )

  /* A run opens its one card at the original turn, never a second result at the chat tail. */
  const handleOpenRun = useCallback(
    (runId: string) => {
      const ownerKey = visibleRunOwnerKey
      if (!ownerKey) return
      pendingRunFocusRef.current = { ownerKey, runId }
      setActiveRunSelection({ ownerKey, runId })
      setActiveSourceMessageId(null)
      requestAnimationFrame(() => focusDossier(runId, ownerKey))
    },
    [focusDossier, visibleRunOwnerKey]
  )

  const handleOpenPalette = useCallback((_scope: ComposerPaletteScope) => undefined, [])

  /* "Kontext anhängen" (decided 2026-12-09, K1): Core's visibility-scoped record search, filtered by
     type on the server and paged through `next_offset`. */
  const searchComposerContext = useCallback<ComposerContextSearch>(
    (query, { types, offset, signal }) => assetsAPI.searchRecordPage(query, { types, offset, signal }),
    []
  )

  const handleSelectPaletteEntry = useCallback(
    (section: ComposerPaletteSection, entryId: string) => {
      if (section === 'skills') {
        router.push(`/operations/capabilities?capabilityId=${encodeURIComponent(entryId)}`)
        return
      }
      if (section === 'access') {
        if (entryId === 'new-conversation' && !isFixedConversation) startNewConversation(router)
        if (entryId === 'attach-file') fileInputRef.current?.click()
        if (entryId === 'skill-library') router.push('/operations/capabilities')
        if (entryId === 'model-settings') router.push('/settings/integrations#ai-models')
        return
      }
      if (section !== 'model' || isProactive) return
      if (modelEntries.some((model) => model.id === entryId)) {
        /* A new model starts from its own defaults: the previous model's thinking and effort need
           not exist on it. */
        void saveChatSelection({ model: entryId })
      }
    },
    [isProactive, isFixedConversation, modelEntries, saveChatSelection, router]
  )

  /* The composer owns the focus half of the footer grammar — the typing hint, the right slot and
     the silence when the field is blurred and empty — so the screen keeps no focus state. */
  const handleComposerFocusChange = useCallback((_focused: boolean) => undefined, [])

  const sendError = sendFailureFeedbackByOwner[visibleConversationOwnerKey]?.error ?? null
  /* A refused stored file is named by id only; its name is the one the reader picked it by. */
  const refusedAssetId = sendError?.params.asset_id
  const visibleSendError = sendError && typeof refusedAssetId === 'string'
    ? { ...sendError, params: { ...sendError.params,
        name: assetPicks.nameOf(refusedAssetId) ?? t('files.attachedFile') } }
    : sendError
  /* The notice lives in the composer, and the send arrow resends. Only what leads to the settings keeps
     the block above the composer, for its button. */
  const sendErrorInComposer = !!visibleSendError && !CHAT_RUNTIME_SETTINGS_ROUTES[visibleSendError.code]
  const sendErrorAction = useMemo(() => {
    if (!visibleSendError) return null
    const route = CHAT_RUNTIME_SETTINGS_ROUTES[visibleSendError.code]
    if (!route) return null
    return {
      labelKey:
        visibleSendError.code === 'CHAT_RUNTIME_MODEL_NOT_CONFIGURED'
          ? 'chat.actions.configureAiRuntime'
          : 'chat.actions.configureProviderCredentials',
      onAction: () => router.push(route),
    }
  }, [router, visibleSendError])

  /* The line about the connection says that new messages appear: until a read succeeds, and while the page is
     seen, what got no answer is read once more every 30 seconds (decided 2026-12-29). Also while another line
     stands before it. */
  const hasUnansweredRead = Boolean(unansweredRead)
  const readAgainRef = useRef(() => {})
  readAgainRef.current = () => {
    for (const query of unansweredReads) void query.refetch({ cancelRefetch: false })
  }
  useEffect(() => {
    if (!hasUnansweredRead) return
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') readAgainRef.current()
    }, NO_CONNECTION_READ_MS)
    return () => window.clearInterval(timer)
  }, [hasUnansweredRead])

  /* A question that never got through has no answer that could break off: its own line has said it. */
  /* A run the reader stopped has not broken off: nothing is said about it (decided 2026-12-30). */
  const answerFault = streamState.turnMessageId && streamState.phase !== 'cancelled' ? streamFault : null
  const isReconnecting = streamOwnsVisibleThread && streamState.reconnecting
  /* One line at a time: the reader's own message, then SARA's answer, then the connection. Red is what the
     reader can act on, amber what goes on by itself. */
  const deliveryNotice: ComposerProps['deliveryNotice'] = unconfirmedSend
    ? { tone: 'warning', text: t('composer.deliveryWaiting'), holdsText: true }
    : sendErrorInComposer && visibleSendError
      ? {
          tone: 'error',
          text:
            visibleSendError.code === 'CHAT_UNAVAILABLE'
              ? t('composer.sendFailedUnavailable')
              : tRoot(visibleSendError.messageKey, toTranslationValues(visibleSendError.params)),
          traceId: visibleSendError.traceId ?? null,
        }
      : visibleSendError
        ? undefined
        : answerFault && answerFault.error.kind !== 'transport'
          ? {
              tone: 'error',
              text: tRoot(answerFault.error.messageKey),
              traceId: answerFault.error.diagnostic,
              action: answerFault.onRetry
                ? { label: t('composer.tryAgain'), onAction: answerFault.onRetry } : undefined,
            }
          : unansweredRead
            ? { tone: 'warning', text: t('composer.noConnection'), traceId: toChatAppError(unansweredRead).traceId ?? null }
            : answerFault || isReconnecting
              ? { tone: 'warning', text: tRoot('errors.CHAT_CONNECTION_INTERRUPTED') }
              : undefined
  /* A draft keeps the input there. Without one it may be away on a phone: then the line stands beside its handle. */
  const inputIsAway = useInputDockAway(dock) && isMobileViewport

  /* ---------------------------------------------------------------------------------------- */
  /* Composition                                                                                */
  /* ---------------------------------------------------------------------------------------- */

  /* The entry screen belongs to a conversation with no messages, not to a route with no
     conversation: attaching a file creates the thread before the first turn, so an upload leaves a
     message-less conversation standing, and the greeting with the starters is what a reader watches
     a 63 MB transfer next to. `model/entry-visibility.ts` carries the decision and the two cases
     that keep the entry screen away — a thread that failed to load, and a cold URL whose emptiness
     is not established yet. The count is read from the thread rather than from what is on screen: a
     message inside its undo window is hidden, and a hidden message must not turn the screen back
     into the entry screen. */
  const showEntry = !isFixedConversation && showsEntryScreen({
    messageCount: allMessages.length,
    messageListResolved: !messagesQuery.isLoading,
    threadFailed: Boolean(threadError),
    threadAuthorityPending: selectedThreadId.length > 0 && !selectedThreadIsAuthoritative,
    threadCreatedHere: selectedRouteOwnsCreatedThread,
  })
  /* Another conversation begins with its input: what the reader decided by hand belongs to the one before. */
  useLayoutEffect(() => dock.reset(), [dock, showEntry, visibleConversationOwnerKey])
  const visibleTurnMessageId = streamState.turnMessageId
  const hasVisibleReplyText = !showEntry && (!threadError || isCompanion) && sessionOwnsVisibleThread &&
    (Boolean(streamOwnsVisibleThread && streamState.draft) ||
      messages.some(message => message.id === persistedReplyId && !message.isSuperseded &&
        message.semanticType !== 'error_notice' && message.semanticType !== 'runtime_status' &&
        Boolean(message.content)))
  useLayoutEffect(() => {
    if (!hasVisibleReplyText) return
    let timer: ReturnType<typeof setTimeout> | undefined
    let frame: number | undefined
    const markAfterPaint = () => {
      /* A hidden tab does not run requestAnimationFrame. Wait for visibility rather than record
         a paint the reader never saw, then mark the first visible answer after the next paint. */
      if (document.hidden) return
      if (frame !== undefined) cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => {
        timer = setTimeout(() => {
          const current = session.getState()
          if (current.threadId === threadId && current.turnMessageId === visibleTurnMessageId &&
              (current.draft || current.persistedMessage?.content)) {
            session.markFirstTextRendered()
          }
        }, 0)
      })
    }
    const onVisibilityChange = () => { if (!document.hidden) markAfterPaint() }
    markAfterPaint()
    document.addEventListener('visibilitychange', onVisibilityChange)
    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange)
      if (frame !== undefined) cancelAnimationFrame(frame)
      if (timer !== undefined) clearTimeout(timer)
    }
  }, [session, hasVisibleReplyText, threadId, visibleTurnMessageId])

  /* The composer's stage follows the pane it sits under, so an empty conversation reads as one
     surface in both: same greeting above the door, same footer grammar below it. */
  const savedInitialStarters = scopedInitialStarters
  const starterActorId = user?.id ?? savedInitialStarters?.actorId ?? null
  const starterTenantId = savedInitialStarters?.tenantId ?? tenantScopeId
  const entryStartersQuery = useQuery({
    queryKey: ['briefing', 'starters', starterTenantId, starterActorId],
    queryFn: ({ signal }) => getBriefingStarters(signal),
    initialData: savedInitialStarters?.data,
    enabled: showEntry && !savedInitialStarters && Boolean(user?.id && tenantScopeId) &&
      currentTenantQuery.isSuccess && !currentTenantQuery.isFetching,
    retry: false,
    refetchOnWindowFocus: false,
  })
  useEffect(() => {
    if (!savedInitialStarters) return
    queryClient.setQueryData(['briefing', 'starters', savedInitialStarters.tenantId, savedInitialStarters.actorId], savedInitialStarters.data)
  }, [queryClient, savedInitialStarters])
  const entryStarterData = savedInitialStarters?.data ?? entryStartersQuery.data
  // A saved view stays visible during a later read; hydration never replaces it with blank chips.
  const entryStartersLoading = !entryStarterData && (entryStartersQuery.isPending || entryStartersQuery.isFetching)
  const entryStartersError = !savedInitialStarters && entryStartersQuery.isError
  // Core supplies daytime questions for a non-ready empty view. A failed request can only offer
  // the two neutral questions explicitly approved by the owner, never factual sample content.
  const entryStarters = entryStartersError ||
    (entryStarterData?.starter_status.state !== 'ready' && entryStarterData?.starters.length === 0)
    ? [
        { id: 'daytime-morning', text: t('entry.daytime.morning') },
        { id: 'daytime-evening', text: t('entry.daytime.evening') },
      ]
    : localizedStarters(entryStarterData?.starters ?? [], t)
  const stage: ComposerStage = showEntry ? 'entry' : isStreaming ? 'working' : 'done'

  const primary = (
    /* The whole pane is the drop target — the conversation column and the composer under it. */
    <div
      className={styles.column}
      data-sara-chat-drop-zone=""
      data-file-drag={fileDragActive || undefined}
      onDragEnter={handlePaneDragEnter}
      onDragOver={handlePaneDragOver}
      onDragLeave={handlePaneDragLeave}
      onDrop={handlePaneDrop}
    >
      <div ref={conversationRef} className={`${styles.measure} ${styles.conversation}`}>
        {threadError && !isCompanion && !linkedHistoryUnavailable ? (
          <div className={styles.states}>
            <ChatStateNotice
              kind={threadErrorKind}
              messageKey={threadError.messageKey}
              params={threadError.params}
              /* One action, and only on a failure that reloading can answer. A denial is not a
                 fault, so `forbidden` is offered nothing — the notice would drop it anyway. */
              action={threadErrorKind === 'error' ? reloadThreadAction : null}
              traceId={threadError.traceId ?? null}
            />
          </div>
        ) : showEntry ? (
          <EntryPane
            starters={entryStarters}
            startersLoading={entryStartersLoading}
            startersError={entryStartersError}
            onInsertStarter={(starter) => setComposerValue(starter.text)}
            portraitSrc={SARA_PORTRAIT_SRC}
            userName={readerGivenName}
          />
        ) : (
          <>
            <ConversationPane
              key={`${user?.id ?? ''}:${visibleConversationOwnerKey}`}
              messages={historyMessages}
              scrollToLatestRequest={messagesQuery.isSuccess || unansweredRead ? composerFocusRequest : undefined}
              currentUserAvatarUrl={readerAvatarUrl}
              streamingDraft={streamOwnsVisibleThread ? streamState.draft : null}
              previousDraft={sessionOwnsVisibleThread ? streamState.previousDraft : undefined}
              streamingReasoning={streamOwnsVisibleThread ? streamState.reasoningDraft : null}
              persistedReplyContent={
                streamOwnsVisibleThread && typeof persistedReplyMessage?.content === 'string'
                  ? persistedReplyMessage.content
                  : null
              }
              persistedReplyMessage={streamOwnsVisibleThread && persistedReplyMessage &&
                pendingDeleteIds.indexOf(persistedReplyMessage.id) < 0 ? persistedReplyMessage : null}
              streamPhase={visibleStreamPhase}
              answerLoading={streamOwnsVisibleThread && streamState.answerStored}
              runtimeEvents={runtimeEvents}
              runtimeActivity={activity}
              streamError={streamOwnsVisibleThread ? streamState.error : null}
              onStreamFault={setStreamFault}
              streamTurnMessageId={streamOwnsVisibleThread ? streamState.turnMessageId : backgroundAnswerVersionMessageId}
              feedbackRun={observingFeedback || showingBackgroundFeedback}
              waitingTurns={waitingTurns}
              nowMs={nowMs}
              onWithdrawWaitingTurn={selectedThreadQuery.data?.can_withdraw_waiting_turn
                ? handleWithdrawWaitingTurn : undefined}
              onRetry={!sendDisabled && retryAvailable ? handleRetry : null}
              onRetrySelected={!sendDisabled && !isProactive ? handleRetrySelected : null}
              retryingAnswerIds={retryingAnswerIds}
              answerVersionsByMessage={answerVersionsByMessage}
              originalAnswer={originalAnswer}
              onOpenAnswerVersion={handleOpenAnswerVersion}
              onSelectMessageSources={handleSelectMessageSources}
              onOpenSourcePeek={handleOpenSourcePeek}
              activeSourceMessageId={activeSourceMessageId}
              isLoading={!isCompanion && conversationIsLoading}
              isSending={visibleIsSending}
              isWorking={canCancelRun}
              queuedDrafts={sendController.queuedDrafts}
              ownSend={sendController.ownSend}
              isOffline={isOffline}
              onWithdrawQueuedDraft={sendController.withdrawQueuedDraft}
              onStop={stopMoved ? stopRun ?? null : null}
              onStopPlace={setStopHasPlace}
              onReading={handleReading}
              arrowPlace={dockCorner}
              hasPersistedReply={streamOwnsVisibleThread && Boolean(streamState.persistedMessage)}
              olderMessages={olderMessages.page?.hasOlder
                ? {
                    count: olderMessages.page.olderCount,
                    isLoading: olderMessages.isLoading,
                    hasFailed: olderMessages.hasFailed,
                    onLoad: (beforePrepend) => void olderMessages.loadOlder({ beforePrepend }),
                  }
                : null}
              onRateMessage={threadId && tenantScopeId && user?.id ? handleRateMessage : undefined}
              onReferToAnswer={sendDisabled || isProactive ? undefined : id => setAnswerPick({ scope: composerScope, id })}
              onCopyMessage={handleCopyMessage}
              onForkFromMessage={isProactive ? null : handleForkFromMessage}
              onToggleMessageContext={isProactive ? null : handleToggleMessageContext}
              onDeleteMessage={isProactive ? null : handleDeleteMessage}
              onUndoDeleteMessage={handleUndoDeleteMessage}
              onAnswerWriteProposal={handleAnswerWriteProposal}
              onOpenRun={handleOpenRun}
              onSubmitResponseChoice={handleSubmit}
              presentationJobsByMessageId={presentationPlacement.byMessageId}
              presentationJobsBySourceMessageId={presentationPlacement.jobsBySourceMessageId}
              presentationJobsUnplaced={presentationPlacement.unplaced}
              onSendAudioRequest={handleSendAudioRequest}
            />
          </>
        )}
      </div>

      {visibleSendError && !sendErrorInComposer ? (
        <div className={`${styles.measure} ${styles.states}`}>
          <ChatStateNotice
            kind="error"
            messageKey={
              visibleSendError.code === 'CHAT_UNAVAILABLE'
                ? 'chat.sendFailure.unavailable'
                : visibleSendError.messageKey
            }
            params={visibleSendError.params}
            action={sendErrorAction}
            traceId={visibleSendError.traceId ?? null}
          />
        </div>
      ) : null}

      {/* The file dialog behind the palette's "Datei anhängen". Dropping files on the composer
          takes the same path. The audio limit is in the palette row's description and in every
          refusal. */}
      <input
        ref={fileInputRef}
        type="file"
        multiple
        accept={CHAT_UPLOAD_ACCEPT}
        hidden
        tabIndex={-1}
        aria-hidden="true"
        data-sara-chat-file-input=""
        onChange={(event) => {
          handleFilesPicked(event.target.files)
          event.target.value = ''
        }}
      />

      {/* The DAM list lives inside the palette's "Aus Dateien" sub-view (U5): the picks still
          arrive here, as ids, through the composer's one attach path. */}
      <InputDock
        ref={composerDockRef}
        dock={dock}
        holds={composerDisplayValue.trim() !== '' || composerUploads.length > 0 ||
          Boolean(selectedAnswerId || discussion)}
        labels={{ show: t('composer.edge.show'), hide: t('composer.edge.hide') }}
        cornerRef={setDockCorner}
        className={`${styles.measure} ${styles.composer}`}
        /* The one quiet line beside the composer (dummy line 1083, screenshot 246): the runs
            themselves are cards inside the conversation, so nothing stacks above the composer —
            a single muted line says that something is running, and how far by step, not percent. */
        line={inputIsAway && deliveryNotice ? <DeliveryNotice {...deliveryNotice} /> : runningPresentationJobs.length > 0 ? (
          <p className={audioPresentationStyles.runningLine} data-sara-audio-presentation-line="">
            {runningPresentationJobs.length > 1
              ? t('audioPresentation.footerRunningCount', {
                  count: runningPresentationJobs.length,
                })
              : firstRunningPresentationJob
                ? t(
                    `audioPresentation.footerRunning.${
                      audioPresentationCurrentStepKey(firstRunningPresentationJob) ?? 'none'
                    }`
                  )
                : null}
          </p>
        ) : null}
      >
        <div
          onCompositionUpdate={() => { if (isMobileViewport && !restoredMobileDraftScope) setComposing(true) }}
          onCompositionEnd={() => setComposing(false)}
        >
          {/* Attaching goes through the palette's "Datei anhängen"; the limits appear only when a
              pick exceeds them (decided 2026-10-16: no standing limits line above the composer). */}
          <div>
            {uploads.items.some(
              (item) => item.rejection?.messageKey === 'chat.uploads.rejected.deferred'
            ) ? (
              <span role="status">
                {t('uploads.deferred', {
                  count: uploads.items.filter(
                    (item) => item.rejection?.messageKey === 'chat.uploads.rejected.deferred'
                  ).length,
                  limit: CHAT_UPLOAD_HARD_MAX_FILES_PER_MESSAGE,
                })}
              </span>
            ) : null}
          </div>
        <Composer
          uploads={composerUploads}
          canSubmitEmpty={uploads.readyAttachments.length > 0 || assetPicks.picks.length > 0}
          onCancelUpload={uploads.cancel}
          onRetryUpload={uploads.retry}
          onRemoveUpload={handleRemoveChip}
          onUseExistingUpload={handleUseExistingUpload}
          onUploadDuplicateAnyway={handleUploadDuplicateAnyway}
          onKeepBothUploads={handleKeepBothUploads}
          onPasteFiles={canAttachFiles ? handlePasteFiles : undefined}
          onPasteText={handlePasteText}
          onAddFiles={canAttachFiles ? handleFilesPicked : undefined}
          onSearchContext={searchComposerContext}
          conversationKey={visibleConversationId ? visibleConversationOwnerKey : null}
          sendDisabled={sendDisabled}
          deliveryNotice={deliveryNotice}
          stage={stage}
          value={composerDisplayValue}
          onChange={handleComposerChange}
          discussionKey={discussion?.draftKey}
          answerSelection={selectedAnswerId ? {
            name: selectedAnswer?.createdAt
              ? t('actions.selectedAnswer', answerStamp(locale, selectedAnswer.createdAt))
              : t('actions.referToAnswer'),
            text: selectedAnswer?.content ?? t('actions.referToAnswer'),
            onRemove: () => setAnswerPick(null),
          } : undefined}
          pageSelection={discussion?.card ? {
            ...discussion.card,
            onRemove: () => setSelection(discussion.edited ? { ...discussion, card: undefined } : null),
          } : undefined}
          onSubmit={discussion ? (text, draft) => handleSubmit(text, draft, discussion) : handleSubmit}
          onInsert={handleComposerChange}
          onCancelRun={stopRun}
          stopHasPlace={stopHasPlace}
          onStopMoved={setStopMoved}
          onFocusChange={handleComposerFocusChange}
          onOpenPalette={handleOpenPalette}
          footerNotice={isCompanion ? { kind: 'empty' } : footerNotice}
          showVocabulary
          enginePresetKey={activeEnginePresetKey}
          enginePresets={enginePresets}
          onSelectEnginePreset={selectEnginePreset}
          enginePresetModelCode={activeModelCode}
          isOffline={isOffline}
          models={isProactive ? [] : modelEntries}
          skills={skillEntries}
          accessEntries={isCompanion ? commandEntries.filter(entry => entry.id !== 'new-conversation') : isProactive ? commandEntries.filter((entry) => entry.id !== 'new-conversation' && entry.id !== 'model-settings') : commandEntries}
          snippetsNotice={t('composer.palette.snippetsUnavailable')}
          paletteNotice={
            enginePresetsQuery.isError
              ? t('composer.palette.dataFailed')
              : enginePresetsQuery.isLoading
                ? t('composer.palette.loading')
                : undefined
          }
          onPaletteOpenChange={(open) => {
            if (open && enginePresetsQuery.isError) void enginePresetsQuery.refetch()
            if (open && thinkingOptionsQuery.isError) void thinkingOptionsQuery.refetch()
          }}
          onSelectPaletteEntry={handleSelectPaletteEntry}
          onPickAssets={handleAssetsPicked}
          configuration={isProactive ? null : configurationControl}
          onChangeConfiguration={(change) => void changeChatConfiguration(change)}
        />
        </div>
      </InputDock>

      {/* The pane's answer to a file drag: one quiet card over the column, never inserted into it,
          so nothing around it shifts. The limit line is the palette row's own — one sentence, one
          owner. A drag is a pointer act and the palette is the keyboard's way in, so the cue stays
          out of the accessibility tree rather than announcing a state no reader can reach. It is
          not offered where a drop would be refused: a conversation the route has not authorized
          shows no invitation. */}
      {fileDragActive && canAttachFiles ? (
        <div className={styles.dropTarget} data-sara-chat-drop-target="" aria-hidden="true">
          <p className={styles.dropTargetTitle}>{t('drop.title')}</p>
          <p className={styles.dropTargetHint}>
            {t('composer.palette.commands.attachFileHint', { limitMb: audioLimitMbLabel })}
          </p>
        </div>
      ) : null}
    </div>
  )

  const secondary = (
    <SourcesRail
      sources={activeSources}
      messageId={activeSourceMessageId}
      activeSourceId={activeSourceId}
      onSelectSource={setActiveSourceId}
      onOpenPeek={openPeek}
      onClose={handleCloseSources}
      /* The rail only names what it is loading once a turn is open; before that it has nothing
         to load and says so instead. */
      isLoading={messagesQuery.isLoading && Boolean(activeSourceMessageId)}
      emptyReason={sourcesEmptyReason({
        messageId: activeSourceMessageId,
        sourceCount: activeSources.length,
        coverage: activeCoverage,
      })}
      partialCoverageDetail={partialCoverageDetail(activeCoverage)}
      onRetryCoverage={null}
    />
  )

  return (
    <>
      {/* What can be done with the whole conversation belongs to the bar above it, so the menu goes up into
          the shell's header on a wide viewport and into the phone bar on a narrow one. */}
      {!isCompanion ? (
        <ChatHeaderMenu
          chat={{
            id: visibleConversationId || null,
            title: selectedThreadQuery.data?.title?.trim() ?? '',
            // A conversation this screen has just created is the reader's own before Core says so.
            owned: selectedThreadQuery.data ? selectedThreadQuery.data.is_owner !== false : !selectedThreadId,
            shared: selectedThreadQuery.data?.visibility === 'tenant',
            archived: selectedThreadQuery.data?.is_archived === true,
            empty: !messages.some((message) => message.content?.trim()),
            fixed: isProactive,
          }}
          list={chatList}
          configured={activeModelLabel ? {
            model: activeModelLabel,
            thinking: activeThinking === 'off' ? t('menu.effort.none')
              : activeEffort ? effortLabel : t('composer.palette.configuration.on'),
          } : undefined}
        />
      ) : null}

      {/* New conversation lives in the phone footer (`ChatFooterControls`) and in `TopHeader` on a wide
          viewport; the phone bar draws none. The bar shows the conversation's name after "Chat". */}
      {!isCompanion && !isFixedConversation && selectedThreadQuery.data?.title ? (
        <TopBarSlot at="bar-subtitle">{selectedThreadQuery.data.title}</TopBarSlot>
      ) : null}

      <SplitLayout
        primary={
          <AudioPresentationChatProvider value={audioPresentation}>
            {primary}
          </AudioPresentationChatProvider>
        }
        secondary={secondary}
        mobileScrollFeedback
        primaryLabel={t('screen.conversationLabel')}
        secondaryLabel={t('screen.sourcesLabel')}
        secondaryOpen={sourcesOpen}
        closeSecondaryLabel={t('screen.closeSourcesLabel')}
        onSecondaryClose={handleCloseSources}
      />

      {/* A sibling of the layout, never a child of the rail: the rail unmounts when it closes and
          the peek is specified to stay open at `right: 16px` when it does. */}
      <SourcePeek source={peekSource} railOpen={sourcesOpen} onClose={handleClosePeek} />
    </>
  )
}
