/**
 * The composition seam.
 *
 * Only the transport is faked — the query hooks and the two request functions the dossier needs.
 * Every pane, every model helper, every design-system primitive and next-intl itself is the real
 * implementation, because a hand-built double of a pane is exactly how a prop contract drifts out
 * of the product without a test noticing.
 *
 * The catalogue is assembled from the panes' own test catalogues plus the screen's own keys, so a
 * key one pane renames is a failure here rather than a silent fallback.
 */

import { readFileSync } from 'node:fs'
import path from 'node:path'

import type { ComponentProps } from 'react'
import type { ReactElement } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ChatApiRequestError, chatQueryKeys } from '@/lib/chat-queries'
import * as activityDestination from '@/lib/activity/destination'
import * as assetsApiModule from '@/lib/api/assets'
import * as chatUploadApi from '@/lib/chat-upload'

import { ChatScreen } from '../ChatScreen'
import * as chatSendModule from '../data/use-chat-send'
import { AuthContext } from '@/lib/supabase/auth-context'
import { clearChatSnapshot, getChatSnapshotGeneration, saveChatSnapshot } from '@/lib/chat-snapshot'
import { SARA_PORTRAIT_SRC } from '../model/portrait'
import {
  EN_COMPOSER_MESSAGES,
  installPaletteEnvironment,
} from '../panes/composer/__tests__/fixtures'
import { openMessageActions, selectMessageAction, testMessages as CONVERSATION_MESSAGES } from '../panes/conversation/__tests__/test-harness'
import { chatMessagesEn as ENTRY_MESSAGES } from '../panes/entry/__tests__/render'
import { chatMessagesEn as SOURCES_MESSAGES } from '../panes/sources/__tests__/render'

// The provider's own messages prop type — test catalogues are structural fragments.
type ProviderMessages = ComponentProps<typeof NextIntlClientProvider>['messages']

const chatMessagesDe = JSON.parse(
  readFileSync(path.resolve(process.cwd(), 'messages/de/chat.json'), 'utf8')
) as Record<string, unknown>
const chatMessagesEn = JSON.parse(
  readFileSync(path.resolve(process.cwd(), 'messages/en/chat.json'), 'utf8')
) as Record<string, unknown>

/* -------------------------------------------------------------------------------------------- */
/* Transport double                                                                               */
/* -------------------------------------------------------------------------------------------- */

const transport = vi.hoisted(() => ({
  messages: [] as unknown[],
  isLoading: false,
  isError: false,
  error: null as unknown,
  enginePresets: [] as unknown[],
  models: undefined as Array<{ model: string; label: string; provider: string }> | undefined,
  skills: [] as Array<{
    id: string
    name: string
    slug: string
    description: string
    version: number
  }>,
  effectiveDefault: null as { model: string; provider: string } | null,
  employees: [] as unknown[],
  audioJob: null as unknown,
  /** `undefined` until Core has said which workspace this is. */
  tenantId: 'tenant-new' as string | undefined,
  tenantFetching: false,
  threads: [{ id: 'thread-1' }] as Array<{
    id: string
    title?: string | null
    agent_status?: 'idle' | 'processing' | 'yielding' | 'escalated' | null
    turn?: { user_message_id: string; status: string; final_message_id: string | null }
  }>,
  threadsFetching: false,
  threadDetailAvailable: true,
  threadDetailError: null as unknown,
  run: null as unknown,
  /** The conversation in the query string. '' is a screen that has no thread yet. */
  search: 'conversation=thread-1',
  /** The signed-in session, exactly as much of it as the screen reads. */
  user: null as { id?: string; user_metadata?: Record<string, unknown> } | null,
  toggleContext: vi.fn(),
  deleteMessage: vi.fn(),
  branchThread: vi.fn(),
  refetch: vi.fn(),
  getRun: vi.fn(),
  createExport: vi.fn(),
  createThread: vi.fn(),
  createMessage: vi.fn(),
  updateThread: vi.fn(),
  stream: vi.fn(),
  readStoredReply: vi.fn(),
  cancelActiveRun: vi.fn(),
  stopSentMessage: vi.fn(),
  localSessionCancel: vi.fn(),
  routerReplace: vi.fn(),
  routerPush: vi.fn(),
}))

const notifications = vi.hoisted(() => {
  const toast = vi.fn()
  return { toast: Object.assign(toast, { success: vi.fn(), error: vi.fn() }) }
})

vi.mock('@/lib/toast', () => ({
  useToast: () => ({ toast: notifications.toast }),
}))

vi.mock('@/lib/api/briefing', () => ({
  getBriefingStarters: async () => ({
    starters: Array.from({ length: 5 }, (_, index) => ({
      id: `saved-${index + 1}`, text: `Saved question ${index + 1}`, reason_kind: 'frequent_question',
    })),
    starter_status: { state: 'ready', as_of: null },
  }),
}))

vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(transport.search),
  useRouter: () => ({
    replace: transport.routerReplace,
    push: transport.routerPush,
    refresh: vi.fn(),
  }),
}))

/**
 * The session, faked to exactly the shape the screen reads.
 *
 * `AuthProvider` owns a Supabase client, so standing the real one up here would drag the whole auth
 * transport into a composition test. What the screen consumes is one field — `user.user_metadata` —
 * and the derivation itself is unit-tested in `model/__tests__/reader-name.test.ts`.
 */
vi.mock('@/lib/supabase/auth-context', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/supabase/auth-context')>()),
  useAuth: () => ({ user: transport.user }),
}))

/**
 * The transport, and only the transport.
 *
 * Two things here are more than a stub on purpose:
 *
 * - `useChatMessages` is backed by a real `useQuery` entry seeded with `initialData`. The screen
 *   writes its optimistic turn into that cache entry and the persisted row replaces it, so a fake
 *   that just returned an array would hide the entire reconcile.
 * - `useCreateMessage` reproduces the real hook's cache append, because the optimistic reconcile is
 *   only correct if the persisted row lands where the real one lands.
 */
vi.mock('@/lib/chat-queries', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/chat-queries')>()
  const { useQuery, useQueryClient } = await import('@tanstack/react-query')

  return {
    ...actual,
    useChatMessages: (threadId: string) => {
      const query = useQuery({
        queryKey: actual.chatQueryKeys.messages(threadId),
        queryFn: async () => transport.messages,
        initialData: threadId ? transport.messages : [],
        staleTime: Infinity,
        enabled: Boolean(threadId),
      })

      return {
        data: query.data,
        isLoading: transport.isLoading,
        isError: transport.isError,
        error: transport.error,
        /* The real hook's re-read. The error state's single action calls it, so a double without
           it would let the screen ship an action that throws when pressed. */
        refetch: transport.refetch,
      }
    },
    useCurrentChatTenantId: () => ({
      data: transport.tenantId,
      isSuccess: transport.tenantId !== undefined,
      isFetching: transport.tenantFetching,
    }),
    useChatThread: (id: string) => ({
      data: transport.threadDetailAvailable
        ? (transport.threads.find((thread) => thread.id === id) ?? null)
        : undefined,
      isSuccess: transport.threadDetailAvailable && !transport.threadDetailError,
      isError: Boolean(transport.threadDetailError),
      error: transport.threadDetailError,
      refetch: transport.refetch,
      isFetching: transport.threadsFetching,
    }),
    useChatThreads: () => ({
      data: { threads: transport.threads, total: transport.threads.length },
      isSuccess: true,
      isFetching: transport.threadsFetching,
    }),
    useChatThinkingOptions: () => ({ data: undefined }),
    useChatEnginePresets: () => ({
      data: {
        presets: transport.enginePresets,
        effective_default: transport.effectiveDefault,
        models: transport.models,
        skills: transport.skills,
      },
    }),
    useChatEmployees: () => ({ data: transport.employees }),
    useToggleMessageContext: () => ({ mutate: transport.toggleContext }),
    useDeleteMessage: () => ({ mutate: transport.deleteMessage }),
    useBranchThread: () => ({ mutate: transport.branchThread }),
    useCreateThread: () => ({
      mutateAsync: (input: unknown) => transport.createThread(input),
    }),
    useUpdateThread: () => ({
      mutateAsync: (input: unknown) => transport.updateThread(input),
    }),
    useCreateMessage: () => {
      const queryClient = useQueryClient()
      return {
        mutateAsync: async (variables: { threadId: string; data: unknown }) => {
          const saved = await transport.createMessage(variables)
          /* The backend row is durable before the mutation resolves. Keep the transport's next
             query read in sync with that fact; otherwise an invalidation can unrealistically
             erase the just-persisted turn from this composition test. */
          transport.messages = [...transport.messages, saved]
          queryClient.setQueryData(
            actual.chatQueryKeys.messages(variables.threadId),
            (rows: unknown[] = []) => [...rows, saved]
          )
          return saved
        },
      }
    },
    getEvidenceResearchRun: (runId: string) => transport.getRun(runId),
    createEvidenceResearchExport: (runId: string, formats: string[]) =>
      transport.createExport(runId, formats),
    cancelActiveChatRun: (threadId: string) => transport.cancelActiveRun(threadId),
    stopSentChatMessage: (...args: unknown[]) => transport.stopSentMessage(...args),
    streamChatCompletion: (options: unknown) => transport.stream(options),
    readStoredReply: (...args: unknown[]) => transport.readStoredReply(...args),
  }
})

vi.mock('../data/stream-session', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../data/stream-session')>()
  return {
    ...actual,
    createChatStreamSession: (...args: Parameters<typeof actual.createChatStreamSession>) => {
      const session = actual.createChatStreamSession(...args)
      return {
        ...session,
        cancel: () => {
          transport.localSessionCancel()
          session.cancel()
        },
      }
    },
  }
})

vi.mock('../data/audio-presentation-jobs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../data/audio-presentation-jobs')>()
  const audioState = () => {
    const job = transport.audioJob as {
      asset_id?: string
      artifact?: { revision_ref?: string }
    } | null
    const latestJobByAssetId = new Map<string, never>()
    const jobByRevisionRef = new Map<string, never>()
    if (job?.asset_id) latestJobByAssetId.set(job.asset_id, job as never)
    if (job?.artifact?.revision_ref) jobByRevisionRef.set(job.artifact.revision_ref, job as never)
    return {
      latestJobByAssetId,
      jobByRevisionRef,
      visibleJobs: job ? [job as never] : [],
      templateName: () => null,
      canOpenProcessSettings: false,
      templateChoices: null,
      start: vi.fn(),
      transcriptChoice: null,
      chooseTranscript: vi.fn(),
      cancel: vi.fn(),
      pendingId: null,
      actionError: null,
    }
  }
  return {
    ...actual,
    useAudioPresentationJobs: audioState,
    useAudioPresentationChat: audioState,
  }
})

/* -------------------------------------------------------------------------------------------- */
/* Catalogue                                                                                      */
/* -------------------------------------------------------------------------------------------- */

type Catalogue = Record<string, unknown>

function isPlainObject(value: unknown): value is Catalogue {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function mergeCatalogues(left: Catalogue, right: Catalogue): Catalogue {
  const merged: Catalogue = { ...left }
  for (const [key, value] of Object.entries(right)) {
    const existing = merged[key]
    merged[key] =
      isPlainObject(existing) && isPlainObject(value) ? mergeCatalogues(existing, value) : value
  }
  return merged
}

/** Keys the screen itself addresses. Handed to T5 with the panes' fragments. */
const SCREEN_MESSAGES: Catalogue = {
  chat: {
    actions: {
      /* The single action a failed thread read carries. */
      reload: 'Reload the conversation',
      configureAiRuntime: 'Configure the AI runtime',
      configureProviderCredentials: 'Open provider credentials',
      /* Unconditional (unlike `copyTranscript`, gated on a transcript existing), so every render
         in this file needs the key or the suite prints `IntlError MISSING_MESSAGE` beside every
         passing assertion. */
      newConversation: 'New conversation',
    },
    composer: EN_COMPOSER_MESSAGES,
    dossier: { byline: 'Completed {date}' },
    run: {
      delivery: {
        waiting_for_chat_thread: 'Waiting for this chat to become free before posting the result.',
        inbox_only_thread_unavailable:
          'The result was saved to your inbox because this chat thread is no longer available.',
        inbox_only_requester_access_unavailable:
          'The result was saved to your inbox because access to this chat was no longer available.',
      },
    },
    events: {
      cancelFailed: 'Run not stopped — cancellation could not be confirmed',
      cancelNoActiveRun: 'Nothing stopped — no active run was found',
      cancelSucceeded: 'Run stopped',
      copyFailed: 'The message could not be copied',
      sendFailed: 'Not sent — the draft is back in the field',
      uploadInProgress: 'Not sent yet — a file is still uploading',
    },
    write: {
      consequence: {
        mutation: 'A record changes for everyone.',
        destructive: 'A record is removed for everyone.',
        external: 'Something leaves this workspace.',
      },
    },
  },
  /*
   * Verbatim from `messages/en/errors.json`. `HTTP_403` and `HTTP_500` are what a bare denial and a
   * bare fault normalize to, and the failed-thread tests below render both; without the keys the
   * run printed `IntlError MISSING_MESSAGE` beside passing assertions.
   *
   * `CHAT_THREAD_ACCESS_DENIED` is deliberately still absent. `data/api-errors.ts` treats it as a
   * denial, but the shipped catalogue has no such key — so its missing-message notice is a real
   * product gap, and inventing copy for it here would hide the gap rather than close it.
   */
  errors: {
    UNKNOWN_ERROR: 'Something went wrong',
    HTTP_403: 'This is not available to you — the workspace decides who can open it',
    HTTP_500: 'The request failed on the server — trying again is safe',
    CHAT_PROVIDER_CREDENTIAL_MISSING:
      'The configured AI model has no matching provider credential in this workspace, so chat cannot start a reply.',
    CHAT_RUNTIME_MODEL_NOT_CONFIGURED:
      'No AI model is configured for this workspace, so chat cannot start a reply.',
    CHAT_RUNTIME_NOT_CONFIGURED:
      'No AI runtime is set up for this workspace, so chat cannot start a reply.',
  },
}

const MESSAGES = [
  CONVERSATION_MESSAGES as unknown as Catalogue,
  { chat: SOURCES_MESSAGES } as unknown as Catalogue,
  { chat: ENTRY_MESSAGES } as unknown as Catalogue,
  SCREEN_MESSAGES,
].reduce<Catalogue>((left, right) => mergeCatalogues(left, right), {})

/* -------------------------------------------------------------------------------------------- */
/* Fixtures                                                                                       */
/* -------------------------------------------------------------------------------------------- */

const SOURCE_ROW = {
  title: 'Rahmenvertrag 2024',
  url: 'https://example.test/contract',
  kind: 'email',
  purpose: 'source',
  description: 'Die Kündigungsfrist beträgt drei Monate zum Quartalsende.',
}

function messageRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 'message-1',
    thread_id: 'thread-1',
    role: 'assistant',
    content: 'Die Kündigungsfrist beträgt drei Monate zum Quartalsende.',
    reasoning_content: null,
    used_snippets: [],
    created_at: '2026-08-12T09:00:00.000Z',
    semantic_type: 'plain',
    message_key: null,
    message_params: {},
    sources: [SOURCE_ROW],
    ...overrides,
  }
}

function requiredHTMLElement(element: Element | null): HTMLElement {
  if (!(element instanceof HTMLElement)) throw new Error('Expected an HTML element for the selector')
  return element
}

function canonicalRuntime(overrides: Record<string, unknown>) {
  return {
    runtime_trace: {
      status: 'complete',
      currentLabel: null,
      currentToolName: null,
      currentPhase: 'completed',
      log: [],
      canonical_runtime: {
        schema: 'sara.chat.canonical-runtime-state.v1',
        state: 'completed',
        title: 'Run',
        detail: null,
        coverage_gaps: [],
        partial: false,
        cancellable: false,
        write_proposals: [],
        ...overrides,
      },
    },
  }
}

const COMPLETED_RUN = {
  id: 'run-7',
  status: 'completed',
  question: 'Welche Fristen nennt der Rahmenvertrag?',
  coverage_status: 'complete',
  completed_at: '2026-08-12T09:30:00.000Z',
  report_available: true,
  sources: [
    {
      ref: 'email_message:1',
      kind: 'evidence_ref',
      source_kind: 'email_message',
      title: 'Rahmenvertrag 2024',
    },
  ],
  coverage: { status: 'complete', completed: { count: 1, scopes: [] } },
  interim_result: {
    findings: [
      {
        finding_key: 'finding-1',
        finding_kind: 'fact',
        summary: 'Die Kündigungsfrist beträgt drei Monate.',
        source_refs: ['email_message:1'],
      },
    ],
    limitations: [],
  },
}

/** A cache a test can hand to two successive renders, the way one tab keeps one across navigations. */
function makeQueryClient() {
  return new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  })
}

function screenTree(
  client: QueryClient = makeQueryClient(),
  locale = 'en',
  messages: Catalogue = MESSAGES,
  chatProps: ComponentProps<typeof ChatScreen> = {}
) {
  return (
    <QueryClientProvider client={client}>
      <NextIntlClientProvider
        locale={locale}
        messages={messages as ProviderMessages}
        timeZone="Europe/Berlin"
      >
        <ChatScreen {...chatProps} />
      </NextIntlClientProvider>
    </QueryClientProvider>
  )
}

function renderScreen(
  client: QueryClient = makeQueryClient(),
  locale = 'en',
  messages: Catalogue = MESSAGES,
  chatProps: ComponentProps<typeof ChatScreen> = {}
) {
  return render(screenTree(client, locale, messages, chatProps))
}

function rail(): HTMLElement | null {
  return document.querySelector('[data-sara-chat-pane="sources"]')
}

function peek(): HTMLElement | null {
  return document.querySelector('[data-sara-chat-overlay="source-peek"]')
}

beforeEach(() => {
  /* Re-installed per test: the viewport stub below is removed after each one, and the palette's
     browser APIs travel on the same global stubbing mechanism. */
  installPaletteEnvironment()
  transport.messages = [messageRow()]
  transport.user = null
  transport.isLoading = false
  transport.isError = false
  transport.error = null
  transport.enginePresets = []
  transport.models = undefined
  transport.skills = []
  transport.effectiveDefault = null
  transport.employees = []
  transport.audioJob = null
  transport.tenantId = 'tenant-new'
  transport.tenantFetching = false
  transport.threads = [{ id: 'thread-1' }]
  transport.threadsFetching = false
  transport.threadDetailAvailable = true
  transport.threadDetailError = null
  transport.getRun.mockReset()
  transport.getRun.mockResolvedValue(COMPLETED_RUN)
  transport.createExport.mockReset()
  transport.toggleContext.mockReset()
  transport.deleteMessage.mockReset()
  transport.branchThread.mockReset()
  transport.refetch.mockReset()
  notifications.toast.mockReset()
  notifications.toast.success.mockReset()
  notifications.toast.error.mockReset()

  transport.search = 'conversation=thread-1'
  transport.routerReplace.mockReset()
  transport.routerPush.mockReset()
  transport.createThread.mockReset()
  transport.createThread.mockResolvedValue({ id: 'thread-new' })
  transport.updateThread.mockReset()
  transport.updateThread.mockResolvedValue({ id: 'thread-new' })
  transport.createMessage.mockReset()
  /* A distinct id per persisted row, exactly as the backend gives one — two turns in one test must
     not collide on a key. */
  let persisted = 0
  transport.createMessage.mockImplementation(
    async ({ threadId, data }: { threadId: string; data: { content: string } }) => {
      persisted += 1
      return messageRow({
        id: persisted === 1 ? 'message-sent' : `message-sent-${persisted}`,
        thread_id: threadId,
        role: 'user',
        content: data.content,
        sources: [],
      })
    }
  )
  transport.stream.mockReset()
  transport.cancelActiveRun.mockReset()
  transport.cancelActiveRun.mockResolvedValue({
    ok: true,
    cancelled: true,
    session_id: 'session-1',
    run_id: 'run-1',
    removed_queued_jobs: 0,
    cancelled_evidence_research_runs: 0,
  })
  transport.localSessionCancel.mockReset()
  /* The turn finishes as soon as it opens. A double that never reported `done` would leave the
     session in flight forever, and every later send would queue behind a run that never ends. */
  transport.stream.mockImplementation(async (options: { onDone?: () => void }) => {
    options.onDone?.()
    return () => undefined
  })
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

it.each(['deepseek-flash',
  'chat-model:v1:deepseek:deepseek_chat_completions:tLDnI965-vfsdjRMRjHQGia-YxYkk9oPGLHq8B0j04A:ZGVlcHNlZWstZmxhc2g',
])('retries the selected model using the attributed turn question without changing the conversation selection: %s', async catalogModel => {
  const question = '  Fasse den Rechnungsentwurf exakt so zusammen.  '
  transport.messages = [
    messageRow({ id: 'question-original', role: 'user', content: question, sources: [] }),
    messageRow({ id: 'question-other', role: 'user', content: 'A different later question', sources: [] }),
    messageRow({ id: 'answer-fallback', chat_turn_user_message_id: 'question-original', sources: [],
      message_params: { answered_by: JSON.stringify({ provider: 'qwen', model: 'qwen-flash', model_label: 'Qwen Flash',
        preset: null, prompt_id: 'prompt-retry-418', thinking_enabled: true, thinking_effort: 'max', thinking_budget: null,
        failed_over_from: { model: 'DeepSeek Flash', model_id: catalogModel, provider: 'deepseek',
          reason: 'PROVIDER_HTTP_ERROR', http_status: 401 } }) } }),
  ]
  const originalUseChatSend = chatSendModule.useChatSend
  const send = vi.fn()
  const sendHook = vi.spyOn(chatSendModule, 'useChatSend').mockImplementation(input => {
    const controller = originalUseChatSend(input)
    return { ...controller, send: (...args: Parameters<typeof controller.send>) => {
      send(...args)
      return controller.send(...args)
    } }
  })
  try {
    renderScreen(makeQueryClient(), 'en', mergeCatalogues(MESSAGES, { chat: chatMessagesEn,
      settings: JSON.parse(readFileSync(path.resolve(process.cwd(), 'messages/en/settings.json'), 'utf8')),
    }))
    const selectedConversation = transport.search
    fireEvent.click(await screen.findByRole('button', { name: 'retry with DeepSeek Flash' }))
    await waitFor(() => expect(transport.createMessage).toHaveBeenCalledOnce())
    expect(send).toHaveBeenCalledOnce()
    expect(send).toHaveBeenCalledWith(question, [], [], undefined, {
      model: catalogModel, thinking: 'on', effort: 'max',
    })
    expect(transport.createMessage).toHaveBeenCalledWith(expect.objectContaining({ threadId: 'thread-1', data: {
      content: question.trim(), model: catalogModel, thinking: 'on', effort: 'max', preserve_thread_settings: true,
    } }))
    await waitFor(() => expect(transport.stream).toHaveBeenCalledOnce())
    expect(lastStreamRequest()).not.toHaveProperty('resume_active_run', true)
    expect(transport.search).toBe(selectedConversation)
    expect(transport.updateThread).not.toHaveBeenCalled()
    expect(transport.createThread).not.toHaveBeenCalled()
    expect(transport.routerReplace).not.toHaveBeenCalled()
    expect(transport.routerPush).not.toHaveBeenCalled()
  } finally {
    sendHook.mockRestore()
  }
})

it('lets Undo cancel deletion of a server-confirmed duplicate upload copy', async () => {
  const precheck = vi
    .spyOn(assetsApiModule, 'checkAssetDuplicates')
    .mockResolvedValue({ status: 'checked', matches: [], matches_count: 0 })
  const upload = vi.spyOn(chatUploadApi, 'uploadChatFile').mockResolvedValue({
    upload_draft_id: 'draft-new',
    asset_id: 'uploaded-new',
    asset_version_id: 'version-new',
    filename: 'recording.mp3',
    mime: 'audio/mpeg',
    size_bytes: 8,
    uploaded_at: '2026-10-10T10:00:00.000Z',
    readiness: 'ready',
    duplicate_check_status: 'checked',
    duplicate_of: {
      asset_id: 'existing-asset',
      name: 'recording.mp3',
      uploaded_at: '2026-10-09T10:00:00.000Z',
    },
  })
  const deleteAsset = vi
    .spyOn(assetsApiModule.assetsAPI, 'deleteAsset')
    .mockResolvedValue({} as never)

  const { container } = renderScreen(
    makeQueryClient(),
    'en',
    mergeCatalogues(MESSAGES, { chat: chatMessagesEn })
  )
  const fileInput = container.querySelector<HTMLInputElement>('[data-sara-chat-file-input]')!
  fireEvent.change(fileInput, {
    target: { files: [new File(['recording'], 'recording.mp3', { type: 'audio/mpeg' })] },
  })
  await screen.findByRole('button', { name: 'Use existing and discard new copy' })
  expect(precheck).toHaveBeenCalledTimes(1)
  expect(upload).toHaveBeenCalledTimes(1)

  vi.useFakeTimers()
  fireEvent.click(screen.getByRole('button', { name: 'Use existing and discard new copy' }))
  expect(deleteAsset).not.toHaveBeenCalled()
  const undoToast = notifications.toast.success.mock.calls.find(([value]) =>
    String(value.title).startsWith('The new copy')
  )?.[0]
  expect(undoToast).toBeDefined()
  const action = undoToast!.action as ReactElement<{
    onClick: (event: { preventDefault: () => void }) => void
  }>
  const preventDefault = vi.fn()
  act(() => {
    action.props.onClick({ preventDefault })
    vi.advanceTimersByTime(6_000)
  })
  expect(preventDefault).toHaveBeenCalledOnce()
  expect(deleteAsset).not.toHaveBeenCalled()
})

/* -------------------------------------------------------------------------------------------- */

/* Sources and citations live inside the message's Info disclosure; open it once, idempotently. */
function openMessageDetails() {
  selectMessageAction('Details')
}

describe('the source peek', () => {
  it('opens from a citation while the rail is closed, as a sibling of the layout', () => {
    renderScreen()

    openMessageDetails()
    fireEvent.click(screen.getByRole('button', { name: 'Source 1' }))

    expect(rail()).toBeNull()
    expect(peek()).not.toBeNull()
    /* The 412px panel sits at right:16px in exactly this state, which is why it can never be a
       child of the rail. */
    expect(peek()?.dataset.railOpen).toBe('false')
  })

  it('opens from a rail row, whose opener hands over an id rather than a source', () => {
    renderScreen()

    openMessageDetails()
    fireEvent.click(screen.getByRole('button', { name: '1 source' }))
    const openRail = rail()
    expect(openRail).not.toBeNull()

    fireEvent.click(within(openRail as HTMLElement).getByRole('button', { name: /Source 1/ }))

    expect(peek()).not.toBeNull()
    expect(peek()?.dataset.railOpen).toBe('true')
  })

  it('survives the rail closing underneath it', () => {
    renderScreen()

    openMessageDetails()
    fireEvent.click(screen.getByRole('button', { name: '1 source' }))
    fireEvent.click(within(rail() as HTMLElement).getByRole('button', { name: /Source 1/ }))
    fireEvent.click(within(rail() as HTMLElement).getByRole('button', { name: 'Close sources' }))

    expect(rail()).toBeNull()
    expect(peek()).not.toBeNull()
    expect(peek()?.dataset.railOpen).toBe('false')
  })

  it('closes on its own without closing anything else', () => {
    renderScreen()

    openMessageDetails()
    fireEvent.click(screen.getByRole('button', { name: 'Source 1' }))
    fireEvent.click(within(peek() as HTMLElement).getByRole('button', { name: 'Close' }))

    expect(peek()).toBeNull()
  })
})

describe('the sources rail state', () => {
  it('says nothing is missing when the turn cited sources and coverage is complete', () => {
    transport.messages = [messageRow(canonicalRuntime({ partial: false }))]
    renderScreen()

    openMessageDetails()
    fireEvent.click(screen.getByRole('button', { name: '1 source' }))

    expect(rail()?.dataset.emptyReason).toBeUndefined()
  })

  it('names partial coverage, and carries the backend sentence through', () => {
    transport.messages = [
      messageRow(
        canonicalRuntime({
          partial: true,
          detail: 'Two mailboxes were not reachable.',
          coverage_gaps: ['Postfach Vertrieb'],
        })
      ),
    ]
    renderScreen()

    openMessageDetails()
    fireEvent.click(screen.getByRole('button', { name: '1 source' }))

    expect(rail()?.dataset.emptyReason).toBe('partial_coverage')
    expect(screen.getByText('Two mailboxes were not reachable.')).toBeInTheDocument()
  })

  it('drops the handoff run pointer instead of numbering it as a citation', () => {
    transport.messages = [
      messageRow({
        sources: [{ kind: 'evidence_research_run', research_run_id: 'run-7' }, SOURCE_ROW],
      }),
    ]
    renderScreen()

    /* Two rows in the transport, one openable citation on screen. */
    openMessageDetails()
    expect(screen.getByRole('button', { name: '1 source' })).toBeInTheDocument()
  })
})

describe('screen-level states', () => {
  it('gives an untitled new chat a non-empty activity opening title', () => {
    transport.threads = [{ id: 'thread-1', title: null }]
    const destinationSpy = vi.spyOn(activityDestination, 'useActivityDestination')

    try {
      renderScreen()
      expect(destinationSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          objectType: 'chat_thread',
          objectId: 'thread-1',
          objectTitle: 'New conversation',
        })
      )
    } finally {
      destinationSpy.mockRestore()
    }
  })

  it('renders no state notice of its own while the conversation is healthy', () => {
    const { container } = renderScreen()

    expect(container.querySelectorAll('[data-sara-chat-pane="state"]')).toHaveLength(0)
  })

  it('renders exactly one notice when the thread itself cannot be read', () => {
    transport.isError = true
    transport.error = new Error('Request failed')
    transport.messages = []

    const { container } = renderScreen()

    const notices = container.querySelectorAll('[data-sara-chat-pane="state"]')
    expect(notices).toHaveLength(1)
    expect(notices[0].getAttribute('data-state-kind')).toBe('error')
    /* The conversation is not drawn at all, so there is no second place for an error to appear. */
    expect(container.querySelector('[data-sara-chat-pane="conversation"]')).toBeNull()
  })

  it('reserves a busy ConversationPane on the first cold URL frame without a body loader', () => {
    transport.messages = []
    transport.isLoading = false
    transport.threadsFetching = true
    transport.threadDetailAvailable = false
    const cold = renderScreen()

    const conversation = cold.container.querySelector('[data-sara-chat-pane="conversation"]')
    expect(conversation).not.toBeNull()
    expect(conversation).toHaveAttribute('aria-busy', 'true')
    expect(cold.container.querySelector('[data-sara-chat-pane="entry"]')).toBeNull()
    expect(cold.container.querySelector('[data-state-kind="loading"]')).toBeNull()
    const composer = cold.container.querySelector('[data-sara-chat-pane="composer"]')
    expect(composer).toHaveAttribute('data-stage', 'done')
    expect(composer?.querySelector('textarea')).toBeInTheDocument()
  })

  it('shows the entry pane only after the route without a conversation has resolved empty', () => {
    transport.search = ''
    transport.messages = []
    const loaded = renderScreen()
    expect(loaded.container.querySelector('[data-sara-chat-pane="entry"]')).not.toBeNull()
  })

  it('hands the entry pane the still portrait rather than an empty portrait slot', () => {
    transport.search = ''
    transport.messages = []
    transport.isLoading = false

    const { container } = renderScreen()
    const portrait = container.querySelector('[data-sara-chat-pane="entry"] [data-portrait]')

    /* The owner supplied the asset on 2026-08-13; before that the slot stood blank by D-10, so the
       attribute is the difference the reader actually sees. */
    expect(portrait).toHaveAttribute('data-portrait', 'still')
    expect(portrait?.querySelector('img')).toHaveAttribute('src', SARA_PORTRAIT_SRC)
  })
})

describe('the dossier card', () => {
  const messages = mergeCatalogues(MESSAGES, { chat: chatMessagesEn })
  const renderDossier = (client = makeQueryClient()) => renderScreen(client, 'en', messages)

  beforeEach(() => {
    transport.user = { id: 'actor-1' }
    transport.getRun.mockResolvedValue({
      ...COMPLETED_RUN,
      tenant_id: transport.tenantId,
      thread_id: 'thread-1',
    })
    transport.messages = [
      messageRow({
        semantic_type: 'evidence_research_handoff',
        message_key: 'chat.runtime.evidenceResearchHandoff',
        message_params: { runId: 'run-7' },
        content: null,
        attachments: [{ type: 'evidence_research', ref_id: 'run-7' }],
      }),
    ]
  })

  it('renders one inline run card with Sources closed, never in the rail', async () => {
    const { container } = renderDossier()

    await waitFor(
      () => expect(container.querySelector('[data-sara-chat-dossier]')).not.toBeNull(),
      { timeout: 10_000 }
    )

    const pane = container.querySelector('[data-sara-chat-pane="conversation"]') as HTMLElement
    const card = container.querySelector('[data-sara-chat-dossier]') as HTMLElement
    const run = pane.querySelector('[data-sara-chat-run="run-7"]') as HTMLElement
    const sources = run.querySelector('details[data-research-sources]') as HTMLDetailsElement

    expect(container.querySelectorAll('[data-sara-chat-run]')).toHaveLength(1)
    expect(container.querySelectorAll('[data-sara-chat-dossier]')).toHaveLength(1)
    expect(pane.contains(card)).toBe(true)
    expect(run.contains(card)).toBe(true)
    expect(rail()?.contains(card) ?? false).toBe(false)
    expect(sources.querySelector('summary')).toHaveTextContent('Sources (1)')
    expect(sources.open).toBe(false)
    expect(card).not.toBeVisible()
  }, 30_000)

  it('reads the run the backend attached, not one guessed from the message', async () => {
    renderDossier()
    await waitFor(() => expect(transport.getRun).toHaveBeenCalledWith('run-7'))
  })

  it.each([
    ['thread-1', null, 'pending'],
    ['thread-1', 'final-1', 'delivered'],
    [null, null, 'not_observed'],
  ] as const)('keeps research and control separate from delivery for thread %s and reply %s',
    async (threadId, finalId, delivery) => {
      transport.getRun.mockResolvedValue({
        ...COMPLETED_RUN,
        tenant_id: transport.tenantId,
        thread_id: threadId,
        handoff_message_id: 'handoff-1',
        final_message_id: finalId,
        status_message: null,
      })
      const { container } = renderDossier()
      await waitFor(() => {
        expect(container.querySelector('[data-run-state="research"]')).toHaveTextContent('Completed')
        expect(container.querySelector('[data-run-state="control"] [data-control-status]'))
          .toHaveAttribute('data-control-status', 'not_observed')
        expect(container.querySelector('[data-run-state="delivery"] [data-delivery-status]'))
          .toHaveAttribute('data-delivery-status', delivery)
      })
    }
  )

  it.each([
    [
      'waiting_for_chat_thread',
      'waiting_for_chat_thread',
      'Waiting for this chat to become free before posting the result.',
    ],
    [
      'chat_result_inbox_only_thread_unavailable',
      'inbox_only_thread_unavailable',
      'The result was saved to your inbox because this chat thread is no longer available.',
    ],
    [
      'chat_result_inbox_only_requester_access_unavailable',
      'inbox_only_requester_access_unavailable',
      'The result was saved to your inbox because access to this chat was no longer available.',
    ],
  ] as const)(
    'shows the exact backend delivery outcome %s in the dossier DOM',
    async (statusMessage, expectedStatus, copy) => {
      transport.getRun.mockResolvedValue({
        ...COMPLETED_RUN,
        tenant_id: transport.tenantId,
        thread_id: 'thread-1',
        handoff_message_id: 'handoff-1',
        final_message_id: null,
        status_message: statusMessage,
      })

      const { container } = renderDossier()
      await waitFor(() =>
        expect(
          container.querySelector('[data-run-state="delivery"] [data-delivery-status]')
        ).toHaveAttribute('data-delivery-status', expectedStatus)
      )
      expect(
        container.querySelector('[data-run-state="delivery"] [data-delivery-status]')
      ).toHaveTextContent(copy)
    }
  )

  it('does not reuse a previous actor dossier while the new actor read is pending', async () => {
    const client = makeQueryClient()
    const view = renderDossier(client)
    await waitFor(() => expect(view.container.querySelector('[data-sara-chat-dossier]')).not.toBeNull())
    transport.getRun.mockClear()
    let resolveRun!: (value: unknown) => void
    transport.getRun.mockImplementation(() => new Promise((resolve) => { resolveRun = resolve }))

    transport.user = { id: 'actor-2' }
    view.rerender(screenTree(client, 'en', messages))

    await waitFor(() => expect(transport.getRun).toHaveBeenCalledWith('run-7'))
    expect(view.container.querySelector('[data-sara-chat-dossier]')).toBeNull()
    await act(async () => {
      resolveRun({ ...COMPLETED_RUN, tenant_id: transport.tenantId, thread_id: 'thread-1' })
    })
    await waitFor(() => expect(view.container.querySelector('[data-sara-chat-dossier]')).not.toBeNull())
    expect(view.container.querySelectorAll('[data-sara-chat-run]')).toHaveLength(1)
  })

  it('does not show a dossier returned for another tenant', async () => {
    transport.getRun.mockResolvedValue({ ...COMPLETED_RUN, tenant_id: 'tenant-other' })
    const { container } = renderDossier()
    await waitFor(() => expect(transport.getRun).toHaveBeenCalledWith('run-7'))
    expect(container.querySelector('[data-sara-chat-dossier]')).toBeNull()
    expect(container.querySelector('details[data-research-sources]')).toBeNull()
  })

  it('opens Sources within the same inline card', async () => {
    const { container } = renderDossier()
    await waitFor(() => expect(container.querySelector('[data-sara-chat-dossier]')).not.toBeNull())
    const sources = container.querySelector('details[data-research-sources]') as HTMLDetailsElement
    fireEvent.click(within(sources).getByText('Sources (1)', { selector: 'summary' }))
    expect(sources.open).toBe(true)
    expect(container.querySelector('[data-sara-chat-dossier]')).toBeVisible()
    expect(container.querySelectorAll('[data-sara-chat-run]')).toHaveLength(1)
  })

  it('opens the source peek directly from the folded run sources', async () => {
    renderDossier()
    await waitFor(() => expect(document.querySelector('[data-sara-chat-dossier]')).not.toBeNull(), {
      timeout: 10_000,
    })

    fireEvent.click(screen.getByText('Sources (1)', { selector: 'summary' }))
    fireEvent.click(screen.getByRole('button', { name: '#1 Rahmenvertrag 2024' }))

    expect(peek()).not.toBeNull()
    expect(within(peek() as HTMLElement).getByText('Rahmenvertrag 2024')).toBeInTheDocument()
  }, 30_000)

  it('offers an export only while the backend reports a report', async () => {
    renderDossier()
    await waitFor(() => expect(document.querySelector('details[data-research-sources]')).not.toBeNull(), {
      timeout: 10_000,
    })

    expect(screen.getByRole('group', { name: 'Export' })).not.toBeVisible()
    fireEvent.click(screen.getByText('Sources (1)', { selector: 'summary' }))
    expect(screen.getByRole('group', { name: 'Export' })).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'Export as PDF' }))
    await waitFor(() => expect(transport.createExport).toHaveBeenCalledWith('run-7', ['pdf']))
  }, 30_000)

  it('keeps one working run card without a completed dossier', async () => {
    transport.getRun.mockResolvedValue({ ...COMPLETED_RUN, status: 'running' })
    const { container } = renderDossier()

    await waitFor(() => expect(transport.getRun).toHaveBeenCalled())
    expect(container.querySelector('[data-sara-chat-dossier]')).toBeNull()
    expect(container.querySelectorAll('[data-sara-chat-run]')).toHaveLength(1)
    expect(container.querySelector('details[data-research-sources]')).toBeNull()
  })
})

describe('conversation actions', () => {
  it('pins only the selected answer identity to one send and lets the user remove it', async () => {
    transport.messages = [messageRow({ chat_turn_id: 'old-turn' })]
    renderScreen(makeQueryClient(), 'en', mergeCatalogues(MESSAGES, { chat: chatMessagesEn }))
    selectMessageAction('Refer to this answer')
    fireEvent.click(screen.getByRole('button', { name: /remove.*answer on/i }))
    expect(screen.queryByText(/^Answer on/)).toBeNull()
    selectMessageAction('Refer to this answer')
    typeAndSend('Check this answer')
    await waitFor(() => expect(transport.createMessage).toHaveBeenCalledOnce())
    expect(transport.createMessage.mock.calls[0]![0].data).toEqual({ content: 'Check this answer', selected_answer_id: 'message-1' })
    expect(screen.queryByText(/^Answer on/)).toBeNull()
    typeAndSend('Another request')
    await waitFor(() => expect(transport.createMessage).toHaveBeenCalledTimes(2))
    expect(transport.createMessage.mock.calls[1]![0].data).not.toHaveProperty('selected_answer_id')
  })

  it.each([
    ['en', chatMessagesEn, 'Copy message', 'Copied'],
    ['de', chatMessagesDe, 'Nachricht kopieren', 'Kopiert'],
  ] as const)(
    'reports a successful message copy through the canonical %s toast',
    async (locale, chatMessages, copyLabel, successTitle) => {
      const writeText = vi.fn().mockResolvedValue(undefined)
      vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText }, onLine: true })
      renderScreen(makeQueryClient(), locale, mergeCatalogues(MESSAGES, { chat: chatMessages }))

      fireEvent.click(screen.getByRole('button', { name: copyLabel }))

      await waitFor(() => expect(writeText).toHaveBeenCalledWith(messageRow().content))
      expect(notifications.toast).toHaveBeenCalledWith({
        variant: 'success',
        title: successTitle,
      })
    }
  )

  it('takes a message out of context through the transport, in the backend own words', () => {
    renderScreen()

    selectMessageAction('Hide from SARA')

    expect(transport.toggleContext).toHaveBeenCalledWith({
      messageId: 'message-1',
      threadId: 'thread-1',
      aiContextEnabled: false,
    })
  })

  it('branches a conversation from one turn', () => {
    renderScreen()

    selectMessageAction('Branch')

    expect(transport.branchThread).toHaveBeenCalledWith({
      threadId: 'thread-1',
      untilMessageId: 'message-1',
    })
  })

  it('deletes without a dialogue, and an undone delete never reaches the backend', () => {
    vi.useFakeTimers()
    try {
      renderScreen()

      selectMessageAction('Delete')
      expect(screen.getByText('Message deleted')).toBeInTheDocument()
      expect(transport.deleteMessage).not.toHaveBeenCalled()

      fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
      vi.advanceTimersByTime(10_000)

      expect(transport.deleteMessage).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it('issues the delete once the undo window closes', () => {
    vi.useFakeTimers()
    try {
      renderScreen()

      selectMessageAction('Delete')
      vi.advanceTimersByTime(6_000)

      expect(transport.deleteMessage).toHaveBeenCalledWith({
        messageId: 'message-1',
        threadId: 'thread-1',
      })
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('the composer', () => {
  it.each([
    ['Summary', 'menuSummaryRequest'],
    ['Minutes', 'menuMinutesRequest'],
    ['Find quotes', 'menuQuotesRequest'],
  ])('sends the prepared %s request as localized text with its recording', async (label, key) => {
    const assetId = '11111111-1111-4111-8111-111111111111'
    transport.messages = [
      messageRow({
        id: 'audio-source',
        role: 'user',
        content: 'Audio',
        created_at: '2026-10-10T09:00:00.000Z',
        attachments: [
          {
            id: 'audio-attachment',
            type: 'asset',
            asset_id: assetId,
            ref_id: assetId,
            filename: 'Jour fixe.mp3',
            mime: 'audio/mpeg',
            size_bytes: 8,
          },
        ],
        sources: [],
      }),
    ]
    transport.audioJob = {
      job_id: 'job-audio',
      asset_id: assetId,
      status: 'done',
      progress: { segments_done: 1, segments_total: 1, percent: 100 },
      created_at: '2026-10-10T09:01:00.000Z',
      started_at: '2026-10-10T09:01:00.000Z',
      finished_at: '2026-10-10T09:02:00.000Z',
      updated_at: '2026-10-10T09:02:00.000Z',
      origin: { kind: 'chat', conversation_id: 'thread-1' },
      recording: { name: 'Jour fixe.mp3', is_work_capture: false },
      title: 'Jour fixe',
      template: { key: 'default', version: 1, pin: 'default@1' },
      outputs: ['pdf'],
      artifact_id: null,
      artifact: null,
      transcript_asset_id: '22222222-2222-4222-8222-222222222222',
      transcript: {
        status: 'complete',
        language: 'de',
        duration_seconds: 60,
        reused: false,
      },
      missing_ranges: [],
    }
    renderScreen(makeQueryClient(), 'en', mergeCatalogues(MESSAGES, { chat: chatMessagesEn }))
    const menuTrigger = await screen.findByRole('button', {
      name: 'With this recording: Jour fixe.mp3',
    })
    fireEvent.click(menuTrigger)
    fireEvent.click(await screen.findByText(label))

    await waitFor(() => expect(transport.createMessage).toHaveBeenCalledOnce())
    expect(transport.createMessage.mock.calls[0]?.[0]).toMatchObject({
      threadId: 'thread-1',
      data: {
        content: (chatMessagesEn.files as Record<string, string>)[key],
        asset_ids: [assetId],
      },
    })
    expect(String(transport.createMessage.mock.calls[0]?.[0].data.content)).not.toContain('menu')
  })

  it('shows a ready presentation only on the attachment turn that started its job', () => {
    const assetId = '11111111-1111-4111-8111-111111111111'
    const attachment = {
      id: 'audio-attachment',
      type: 'asset',
      asset_id: assetId,
      ref_id: assetId,
      filename: 'Jour fixe.mp3',
      mime: 'audio/mpeg',
      size_bytes: 8,
    }
    transport.messages = [
      messageRow({
        id: 'original-audio-send',
        role: 'user',
        created_at: '2026-10-10T09:00:00.000Z',
        attachments: [attachment],
        sources: [],
      }),
      messageRow({
        id: 'later-audio-mention',
        role: 'user',
        created_at: '2026-10-10T09:05:00.000Z',
        attachments: [attachment],
        sources: [],
      }),
    ]
    transport.audioJob = {
      job_id: 'job-audio',
      asset_id: assetId,
      status: 'done',
      progress: { segments_done: 1, segments_total: 1, percent: 100 },
      created_at: '2026-10-10T09:01:00.000Z',
      started_at: '2026-10-10T09:01:00.000Z',
      finished_at: '2026-10-10T09:02:00.000Z',
      updated_at: '2026-10-10T09:02:00.000Z',
      origin: { kind: 'chat', conversation_id: 'thread-1' },
      recording: { name: 'Jour fixe.mp3', is_work_capture: false },
      title: 'Jour fixe',
      template: { key: 'default', version: 1, pin: 'default@1' },
      outputs: ['pdf'],
      artifact_id: null,
      artifact: null,
      transcript_asset_id: '22222222-2222-4222-8222-222222222222',
      transcript: { status: 'complete', language: 'de', duration_seconds: 60, reused: false },
      missing_ranges: [],
    }

    const { container } = renderScreen(
      makeQueryClient(),
      'en',
      mergeCatalogues(MESSAGES, { chat: chatMessagesEn })
    )
    const original = requiredHTMLElement(container.querySelector('[data-sara-chat-message="original-audio-send"]'))
    const later = requiredHTMLElement(container.querySelector('[data-sara-chat-message="later-audio-mention"]'))
    expect(within(original).getByRole('button', { name: 'Presentation ready' })).toBeInTheDocument()
    expect(within(later).getByRole('button', { name: 'Create presentation' })).toBeInTheDocument()
  })

  it('keeps a later job in its own timestamped tail line when the same file appeared earlier', async () => {
    const assetId = '11111111-1111-4111-8111-111111111111'
    const attachment = {
      id: 'audio-attachment',
      type: 'asset',
      asset_id: assetId,
      ref_id: assetId,
      filename: 'Jour fixe.mp3',
      mime: 'audio/mpeg',
      size_bytes: 8,
    }
    transport.messages = [
      messageRow({
        id: 'original-audio-send',
        role: 'user',
        created_at: '2026-10-10T09:00:00.000Z',
        attachments: [attachment],
        sources: [],
      }),
      messageRow({
        id: 'later-audio-mention',
        role: 'user',
        created_at: '2026-10-10T09:05:00.000Z',
        attachments: [attachment],
        sources: [],
      }),
    ]
    transport.audioJob = {
      job_id: 'job-audio-later',
      asset_id: assetId,
      status: 'transcribing',
      progress: { segments_done: 1, segments_total: 4, percent: 25 },
      created_at: '2026-10-10T09:03:00.000Z',
      started_at: '2026-10-10T09:03:00.000Z',
      finished_at: null,
      updated_at: '2026-10-10T09:04:00.000Z',
      origin: { kind: 'chat', conversation_id: 'thread-1' },
      recording: { name: 'Jour fixe.mp3', is_work_capture: false },
      title: null,
      template: { key: 'default', version: 1, pin: 'default@1' },
      outputs: ['pdf'],
      artifact_id: null,
      artifact: null,
      transcript_asset_id: null,
      transcript: null,
      missing_ranges: [],
    }

    const { container } = renderScreen(
      makeQueryClient(),
      'en',
      mergeCatalogues(MESSAGES, { chat: chatMessagesEn })
    )
    await waitFor(() =>
      expect(
        container.querySelector('[data-audio-presentation-job="job-audio-later"]')
      ).not.toBeNull()
    )
    const job = requiredHTMLElement(container.querySelector('[data-audio-presentation-job="job-audio-later"]'))
    const pane = requiredHTMLElement(container.querySelector('[data-sara-chat-pane="conversation"]'))
    expect(pane).toContainElement(job)
    expect(
      requiredHTMLElement(container.querySelector('[data-sara-chat-message="original-audio-send"]'))
    ).not.toContainElement(job)
    expect(
      requiredHTMLElement(container.querySelector('[data-sara-chat-message="later-audio-mention"]'))
    ).not.toContainElement(job)
    expect(job.querySelector('time')).toHaveAttribute('dateTime', '2026-10-10T09:03:00.000Z')
  })

  it('keeps upload and DAM chips through one 503 retry and clears them only after acceptance', async () => {
    vi.spyOn(assetsApiModule.assetsAPI, 'listAssets').mockResolvedValue({
      items: [
        {
          id: 'picked-asset',
          owner_id: 'owner',
          title: null,
          description: null,
          original_filename: 'Saved recording.mp3',
          mime: 'audio/mpeg',
          size_bytes: 8,
          current_version: 1,
          status: 'ready',
          created_at: '2026-10-10T10:00:00.000Z',
          updated_at: '2026-10-10T10:00:00.000Z',
          type: 'audio',
          tags: [],
          folders: [],
          entity_links: [],
          current_version_info: null,
        },
      ],
      next_cursor: null,
    } as never)
    vi.spyOn(assetsApiModule, 'checkAssetDuplicates').mockResolvedValue({
      status: 'checked',
      matches: [],
      matches_count: 0,
    })
    vi.spyOn(chatUploadApi, 'uploadChatFile').mockResolvedValue({
      upload_draft_id: 'draft-kept',
      asset_id: 'uploaded-file',
      asset_version_id: 'uploaded-version',
      filename: 'new-recording.mp3',
      mime: 'audio/mpeg',
      size_bytes: 8,
      uploaded_at: '2026-10-10T10:00:00.000Z',
      readiness: 'ready',
    })
    const unavailable = () =>
      new ChatApiRequestError('Unavailable', 503, {
        error: { code: 'CHAT_UNAVAILABLE', message: 'Unavailable', retryable: true },
      })
    transport.createMessage
      .mockRejectedValueOnce(unavailable())
      .mockRejectedValueOnce(unavailable())

    transport.search = ''
    const { container } = renderScreen(
      makeQueryClient(),
      'en',
      mergeCatalogues(MESSAGES, { chat: chatMessagesEn })
    )
    fireEvent.click(screen.getByRole('button', { name: 'Add' }))
    fireEvent.click(screen.getByText('From Files'))
    await screen.findByText('Saved recording.mp3')
    fireEvent.click(screen.getByRole('button', { name: /Saved recording.mp3/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Attach 1 file' }))

    fireEvent.change(container.querySelector<HTMLInputElement>('[data-sara-chat-file-input]')!, {
      target: { files: [new File(['new file'], 'new-recording.mp3', { type: 'audio/mpeg' })] },
    })
    await screen.findByText('new-recording.mp3')

    const field = screen.getByRole('textbox', { name: 'Message' })
    fireEvent.change(field, { target: { value: 'Keep this message with both files' } })
    fireEvent.keyDown(field, { key: 'Enter' })

    await waitFor(() => expect(transport.createMessage).toHaveBeenCalledTimes(2), {
      timeout: 7_000,
    })
    await waitFor(() => expect(field).toHaveValue('Keep this message with both files'))
    const composer = document.querySelector('[data-sara-chat-pane="composer"]')!
    const attachedChips = () => composer.querySelector('[data-sara-chat-uploads]')
    expect(
      within(attachedChips() as HTMLElement).getByText('Saved recording.mp3')
    ).toBeInTheDocument()
    expect(
      within(attachedChips() as HTMLElement).getByText('new-recording.mp3')
    ).toBeInTheDocument()
    expect(
      screen.getByText('SARA is unavailable right now. Your message and file are still here.')
    ).toBeInTheDocument()
    const resend = screen.getByRole('button', { name: 'Send again' })

    let acceptRetry: ((row: unknown) => void) | null = null
    transport.createMessage.mockImplementationOnce(
      () => new Promise((resolve) => (acceptRetry = resolve))
    )
    fireEvent.click(resend)
    await waitFor(() => expect(transport.createMessage).toHaveBeenCalledTimes(3))
    expect(transport.createMessage.mock.calls[1]?.[0]).toMatchObject({
      threadId: 'thread-new',
      data: {
        content: 'Keep this message with both files',
        asset_ids: ['picked-asset'],
        upload_draft_ids: ['draft-kept'],
      },
    })
    expect(transport.createMessage.mock.calls[2]?.[0]).toMatchObject({
      threadId: 'thread-new',
      data: {
        content: 'Keep this message with both files',
        asset_ids: ['picked-asset'],
        upload_draft_ids: ['draft-kept'],
      },
    })
    expect(transport.createThread).toHaveBeenCalledTimes(1)
    expect(
      within(attachedChips() as HTMLElement).getByText('Saved recording.mp3')
    ).toBeInTheDocument()
    expect(
      within(attachedChips() as HTMLElement).getByText('new-recording.mp3')
    ).toBeInTheDocument()
    fireEvent.click(
      within(attachedChips() as HTMLElement).getByRole('button', {
        name: 'Remove Saved recording.mp3',
      })
    )
    fireEvent.click(screen.getByRole('button', { name: 'Add' }))
    fireEvent.click(screen.getByText('From Files'))
    fireEvent.click(screen.getByRole('button', { name: /Saved recording.mp3/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Attach 1 file' }))
    expect(
      within(attachedChips() as HTMLElement).getByText('Saved recording.mp3')
    ).toBeInTheDocument()
    fireEvent.change(field, { target: { value: 'A newer draft typed during delivery' } })

    act(() => {
      acceptRetry?.(
        messageRow({
          id: 'accepted-after-retry',
          thread_id: 'thread-new',
          role: 'user',
          content: 'Keep this message with both files',
          sources: [],
        })
      )
    })
    await waitFor(() =>
      expect(within(attachedChips() as HTMLElement).queryByText('new-recording.mp3')).toBeNull()
    )
    expect(
      within(attachedChips() as HTMLElement).getByText('Saved recording.mp3')
    ).toBeInTheDocument()
    expect(field).toHaveValue('A newer draft typed during delivery')
  }, 15_000)

  it('keeps the one generic placeholder in every stage (decided 2026-08-14)', () => {
    transport.messages = []
    const entry = renderScreen()
    expect(entry.container.querySelector('textarea')?.placeholder).toBe('Ask anything')
    entry.unmount()

    transport.messages = [messageRow()]
    const done = renderScreen()
    expect(done.container.querySelector('textarea')?.placeholder).toBe('Ask anything')
  })

  it('carries workspace engine presets into both engine controls and model choices without dead agent choices', () => {
    transport.enginePresets = [
      { preset: 'auto', label: 'Auto', model: 'sonnet-4', provider: 'anthropic' },
      { preset: 'deep', label: 'Deep', model: 'opus-4', provider: 'anthropic' },
    ]
    transport.employees = [
      { id: 'employee-1', name: 'Mara', role: 'analyst', role_name: 'Analyst', status: 'active' },
      { id: 'employee-2', name: 'Archived', role: 'analyst', status: 'archived' },
    ]

    renderScreen()
    fireEvent.click(screen.getByRole('button', { name: 'Add' }))

    /* Agent selection has no typed write contract, so neither active nor archived rows are offered. */
    expect(screen.queryByText('Mara')).toBeNull()
    expect(screen.queryByText('Archived')).toBeNull()

    const engine = screen.getByRole('group', { name: 'Engine' })
    expect(
      within(engine)
        .getAllByRole('button')
        .map((button) => button.textContent)
    ).toEqual(['Auto', 'Deep'])

    fireEvent.click(screen.getByRole('button', { name: 'Pick a model' }))
    expect(screen.getByText('sonnet-4')).toBeInTheDocument()
    fireEvent.click(screen.getByText('opus-4'))

    fireEvent.click(screen.getByRole('button', { name: 'Add' }))
    expect(screen.getByText('Model opus-4')).toBeInTheDocument()
    expect(within(screen.getByRole('group', { name: 'Engine' })).getByText('Deep')).toHaveAttribute(
      'aria-pressed',
      'true'
    )
  })

  // Der Name dieses Tests beschreibt die Regel, sein Rumpf hat sie zwischenzeitlich nicht mehr
  // geprueft. Historie, gemessen: 32b7e9b8e fuehrte am 2026-08-24 um 01:23 `hasPaletteActions`
  // ein und liess den Palettenknopf verschwinden, sobald keine Sektion Inhalt hat. Zehneinhalb
  // Stunden spaeter schrieb 023e9a830 ("align tests with current chat contracts") diesen Test
  // um: der Klick, der die Palette oeffnet, und die beiden Zusicherungen, die die Regel wirklich
  // pruefen, wurden geloescht und durch "der Knopf muss fehlen" ersetzt -- und der Test bekam
  // genau den Namen der Regel, die er ab da nicht mehr prueft. Der Ledger haelt jene Umschreibung
  // als "aligning stale assertions with already-shipped contracts" fest; die Praemisse war also,
  // die Regression sei der Vertrag.
  //
  // Wiederhergestellt sind die drei Zusicherungen von vor der Regression. Das ist STRENGER als
  // die zwischenzeitliche Fassung, die weder "Pick a model" noch die Engine-Gruppe geprueft hat.
  // Die Regel lautet: die Tuer steht offen, und dahinter wird aus einem rein informativen
  // Vorschlag keine Handlung erfunden -- nicht: die Tuer verschwindet.
  it('does not invent a palette action from an informational workspace default', () => {
    transport.effectiveDefault = { model: 'deepseek-v4-flash', provider: 'deepseek' }

    renderScreen()
    fireEvent.click(screen.getByRole('button', { name: 'Add' }))

    expect(screen.getByText('Model deepseek-v4-flash')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Pick a model' })).toBeNull()
    expect(screen.queryByRole('group', { name: 'Engine' })).toBeNull()
  })

  it('offers resolver models and active skills and carries the picked model in message admission', async () => {
    transport.models = [
      { model: 'tenant-model-1', label: 'Tenant model one', provider: 'openai' },
      { model: 'tenant-model-2', label: 'Tenant model two', provider: 'anthropic' },
    ]
    transport.skills = [
      {
        id: 'skill-1',
        name: 'Thread summary',
        slug: 'thread-summary',
        description: 'Review a thread',
        version: 1,
      },
    ]
    renderScreen()
    fireEvent.click(screen.getByRole('button', { name: 'Add' }))
    expect(screen.getByText('Thread summary')).toBeInTheDocument()
    expect(screen.getByText('Saved snippets are not connected to chat yet.')).toBeInTheDocument()
    fireEvent.click(screen.getByText('Tenant model two'))
    fireEvent.change(screen.getByRole('textbox', { name: 'Message' }), {
      target: { value: 'Use the selected model' },
    })
    fireEvent.keyDown(screen.getByRole('textbox', { name: 'Message' }), { key: 'Enter' })
    await waitFor(() => expect(transport.createMessage).toHaveBeenCalled())
    expect(transport.createMessage.mock.calls[0][0].data.model).toBe('tenant-model-2')
  })

  it('opens existing skill details without activating or granting a skill', () => {
    transport.skills = [
      {
        id: 'skill-1',
        name: 'Thread summary',
        slug: 'thread-summary',
        description: 'Review a thread',
        version: 1,
      },
    ]
    renderScreen()
    fireEvent.click(screen.getByRole('button', { name: 'Add' }))
    fireEvent.click(screen.getByText('Thread summary'))
    expect(transport.routerPush).toHaveBeenCalledWith(
      '/operations/capabilities?capabilityId=skill-1'
    )
    expect(transport.createMessage).not.toHaveBeenCalled()
  })
})

describe('cancelling a run', () => {
  function keepLocalRunOpen() {
    transport.stream.mockImplementation(
      async (options: { onContent?: (content: string) => void }) => {
        options.onContent?.('Still working')
        return () => undefined
      }
    )
  }

  it('stops the exact server thread before closing the local session', async () => {
    keepLocalRunOpen()
    const client = makeQueryClient()
    const invalidate = vi.spyOn(client, 'invalidateQueries')
    renderScreen(client)
    typeAndSend('Keep working until I stop this')

    fireEvent.click(await screen.findByRole('button', { name: 'Stop this run' }))

    await waitFor(() => expect(transport.cancelActiveRun).toHaveBeenCalledWith('thread-1'))
    expect(transport.localSessionCancel).toHaveBeenCalledTimes(1)
    expect(transport.cancelActiveRun.mock.invocationCallOrder[0]).toBeLessThan(
      transport.localSessionCancel.mock.invocationCallOrder[0] as number
    )
    expect(await screen.findByText('Run stopped')).toBeInTheDocument()
    expect(invalidate).toHaveBeenCalledWith({ queryKey: chatQueryKeys.thread('thread-1') })
  })

  it('keeps the local run open when Core reports that nothing was cancelled', async () => {
    keepLocalRunOpen()
    transport.cancelActiveRun.mockResolvedValueOnce({
      ok: true,
      cancelled: false,
      session_id: null,
      run_id: null,
      removed_queued_jobs: 0,
      cancelled_evidence_research_runs: 0,
    })
    const client = makeQueryClient()
    const invalidate = vi.spyOn(client, 'invalidateQueries')
    renderScreen(client)
    typeAndSend('Keep this run truthful')

    fireEvent.click(await screen.findByRole('button', { name: 'Stop this run' }))

    expect(await screen.findByText('Nothing stopped — no active run was found')).toBeInTheDocument()
    expect(transport.localSessionCancel).not.toHaveBeenCalled()
    expect(invalidate).toHaveBeenCalledWith({ queryKey: chatQueryKeys.thread('thread-1') })
    expect(screen.getByRole('button', { name: 'Stop this run' })).toBeInTheDocument()
  })

  it('keeps Stop available when server cancellation cannot be confirmed', async () => {
    keepLocalRunOpen()
    transport.cancelActiveRun.mockRejectedValueOnce(new Error('Network unavailable'))
    renderScreen()
    typeAndSend('Do not pretend this stopped')

    fireEvent.click(await screen.findByRole('button', { name: 'Stop this run' }))

    expect(
      await screen.findByText('Run not stopped — cancellation could not be confirmed')
    ).toBeInTheDocument()
    expect(transport.localSessionCancel).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'Stop this run' })).toBeInTheDocument()
  })

  it('offers Stop for an idle local session while the selected thread is yielding', () => {
    transport.threads = [{ id: 'thread-1', agent_status: 'yielding' }]
    transport.messages = [messageRow({ role: 'user', content: 'This active turn is still open.' })]

    renderScreen()

    expect(screen.getByRole('button', { name: 'Stop this run' })).toBeInTheDocument()
  })

  it('hides stale Stop state once the transcript already owns the answer', () => {
    transport.threads = [{ id: 'thread-1', agent_status: 'yielding' }]

    renderScreen()

    expect(screen.queryByRole('button', { name: 'Stop this run' })).toBeNull()
  })

  it('hides stale Stop state once a persisted stopped notice owns the tail', () => {
    transport.threads = [{ id: 'thread-1', agent_status: 'yielding' }]
    transport.messages = [
      messageRow({
        role: 'system',
        semantic_type: 'system_notice',
        message_key: 'chat.runtime.stopped',
        content: null,
      }),
    ]

    renderScreen()

    expect(screen.queryByRole('button', { name: 'Stop this run' })).toBeNull()
  })

  it.each([true, false])('stops a message before its confirmation (arrived: %s)', async (arrived) => {
    keepLocalRunOpen()
    let settle!: () => void
    transport.createMessage.mockImplementationOnce((variables: { sendScope: { onPosted: () => void } }) =>
      new Promise((resolve, reject) => {
        variables.sendScope.onPosted()
        settle = () => arrived
          ? resolve({ id: 'message-sent', thread_id: 'thread-1', role: 'user', content: 'Stop me early', sources: [] })
          : reject(new TypeError('Failed to fetch'))
      }))
    transport.stopSentMessage.mockReset()
    transport.stopSentMessage.mockResolvedValue({ cancelled: arrived, message_accepted: arrived })
    renderScreen()
    const field = typeAndSend('Stop me early')
    await waitFor(() => expect(field.value).toBe(''))
    fireEvent.click(await screen.findByRole('button', { name: 'Stop this run' }))
    await act(async () => { settle() })

    await waitFor(() => expect(transport.stopSentMessage).toHaveBeenCalledTimes(1))
    expect(transport.stopSentMessage).toHaveBeenCalledWith('thread-1', expect.any(String))
    // Never the stop of the whole chat.
    expect(transport.cancelActiveRun).not.toHaveBeenCalled()
    await waitFor(() => expect(field.value).toBe(arrived ? '' : 'Stop me early'))
    await waitFor(() => expect(screen.queryAllByText('Run stopped')).toHaveLength(arrived ? 1 : 0))
    expect(screen.queryByText('Run not stopped — cancellation could not be confirmed')).toBeNull()
    expect(screen.queryByText('Nothing stopped — no active run was found')).toBeNull()
  })

  it('sends only one cancellation request across duplicate clicks', async () => {
    keepLocalRunOpen()
    let resolveCancellation!: (value: { cancelled: boolean }) => void
    transport.cancelActiveRun.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveCancellation = resolve
        })
    )
    renderScreen()
    typeAndSend('Stop once')
    const stop = await screen.findByRole('button', { name: 'Stop this run' })

    fireEvent.click(stop)
    fireEvent.click(stop)

    expect(transport.cancelActiveRun).toHaveBeenCalledTimes(1)
    await act(async () => {
      resolveCancellation({ cancelled: false })
    })
    expect(await screen.findByText('Nothing stopped — no active run was found')).toBeInTheDocument()
  })
})

describe('the mobile sheet', () => {
  function stubMobileViewport() {
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: true,
      media: query,
      onchange: null,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      addListener: () => undefined,
      removeListener: () => undefined,
      dispatchEvent: () => false,
    }))
  }

  it('expands sources inline on touch-first input without opening the rail', () => {
    stubMobileViewport()
    renderScreen()

    openMessageDetails()
    fireEvent.click(screen.getByRole('button', { name: '1 source' }))

    expect(rail()).toBeNull()
    const inlineSource = screen.getByText('Rahmenvertrag 2024').closest('li')
    expect(inlineSource).not.toBeNull()
    expect(
      within(inlineSource as HTMLElement).getByText(
        'Die Kündigungsfrist beträgt drei Monate zum Quartalsende.'
      )
    ).toBeInTheDocument()

    openMessageDetails()
    fireEvent.click(screen.getByRole('button', { name: 'Source 1' }))

    expect(peek()).not.toBeNull()
  })
})

describe('text typed while the workspace is still unknown', () => {
  const DRAFTS = 'sara.chat.mobile-drafts.v1:["user-a","tenant-new"]'
  const field = () => document.querySelector('textarea') as HTMLTextAreaElement
  /** Core has not said yet which workspace this is; `arrive` is its answer. */
  function renderEarly(client = makeQueryClient()) {
    transport.user = { id: 'user-a' }
    transport.tenantId = undefined
    const view = renderScreen(client)
    return () => {
      transport.tenantId = 'tenant-new'
      view.rerender(screenTree(client))
    }
  }
  function type(text: string, cursor = text.length) {
    field().focus()
    fireEvent.change(field(), { target: { value: text } })
    field().setSelectionRange(cursor, cursor)
  }
  function phoneWithDraft(drafts: Record<string, string>) {
    vi.stubGlobal('matchMedia', (media: string) => ({ matches: true, media,
      addEventListener: () => undefined, removeEventListener: () => undefined }))
    localStorage.setItem(DRAFTS, JSON.stringify(drafts))
  }
  afterEach(() => localStorage.clear())

  it.each([['a new chat', ''], ['an existing chat', 'conversation=thread-1']])('stays in %s when it arrives', (_name, search) => {
    transport.search = search
    const arrive = renderEarly()
    type('Typed early', 5)
    const before = field()
    arrive()

    expect(field()).toBe(before)
    expect(field()).toHaveValue('Typed early')
    expect(field().selectionStart).toBe(5)
  })

  it('stands behind the draft stored on the phone, with the cursor where it was', async () => {
    transport.search = ''
    phoneWithDraft({ 'tenant-new:': 'Stored', 'tenant-new:thread-2': 'Elsewhere' })
    const arrive = renderEarly()
    type('Typed early', 5)
    arrive()

    expect(field()).toHaveValue('Stored\nTyped early')
    expect(field().selectionStart).toBe('Stored\n'.length + 5)
    await waitFor(() => expect(JSON.parse(localStorage.getItem(DRAFTS) ?? '{}')).toEqual({
      'tenant-new:': 'Stored\nTyped early', 'tenant-new:thread-2': 'Elsewhere',
    }))
  })

  it('does not have a word broken off by the stored draft while it is being composed', () => {
    transport.search = ''
    phoneWithDraft({ 'tenant-new:': 'Stored' })
    const arrive = renderEarly()
    type('に')
    fireEvent.compositionUpdate(field(), { data: 'に' })
    arrive()
    expect(field()).toHaveValue('に')

    fireEvent.change(field(), { target: { value: '日' } })
    fireEvent.compositionEnd(field(), { data: '日' })
    expect(field()).toHaveValue('Stored\n日')
  })

  it('comes back into the field when it was sent and the arriving workspace broke the sending off', async () => {
    transport.search = ''
    let created: (thread: { id: string }) => void = () => undefined
    transport.createThread.mockImplementation(() => new Promise((resolve) => { created = resolve }))
    const arrive = renderEarly()
    typeAndSend('Sent early')
    await waitFor(() => expect(transport.createThread).toHaveBeenCalledTimes(1))
    expect(field()).toHaveValue('')
    arrive()
    await act(async () => created({ id: 'thread-late' }))

    await waitFor(() => expect(field()).toHaveValue('Sent early'))
    expect(transport.createMessage).not.toHaveBeenCalled()
  })

  it('gives way to the stored draft when it was deleted again', () => {
    transport.search = ''
    phoneWithDraft({ 'tenant-new:': 'Stored' })
    const arrive = renderEarly()
    type('x')
    type('')
    arrive()
    expect(field()).toHaveValue('Stored')
  })
})

/* -------------------------------------------------------------------------------------------- */
/* Sending                                                                                        */
/* -------------------------------------------------------------------------------------------- */

/** Types a draft into the composer and presses ⏎. */
function typeAndSend(text: string): HTMLTextAreaElement {
  const field = document.querySelector('textarea') as HTMLTextAreaElement
  fireEvent.change(field, { target: { value: text } })
  fireEvent.keyDown(field, { key: 'Enter' })
  return field
}

/** The options the screen handed to the streaming transport. */
function lastStreamRequest(): Record<string, unknown> {
  const call = transport.stream.mock.calls.at(-1)
  return (call?.[0] ?? {}) as Record<string, unknown>
}

describe('sending a turn', () => {
  it('submits a persisted assistant choice through the ordinary user-message and stream path', async () => {
    transport.messages = [
      messageRow({
        id: 'assistant-choice-question',
        role: 'assistant',
        content: 'Soll ich diesen Text als E-Mail-Entwurf vorbereiten?',
        message_params: {
          response_choices: JSON.stringify([
            { label: 'Als Entwurf vorbereiten', value: 'Bitte als Entwurf vorbereiten.' },
          ]),
        },
      }),
    ]
    renderScreen()

    fireEvent.click(screen.getByRole('button', { name: 'Als Entwurf vorbereiten' }))

    await waitFor(() => expect(transport.stream).toHaveBeenCalled(), { timeout: 10_000 })
    expect(transport.createMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        threadId: 'thread-1',
        data: { content: 'Bitte als Entwurf vorbereiten.' },
      })
    )
    expect(lastStreamRequest()).toMatchObject({
      threadId: 'thread-1',
      message_id: 'message-sent',
    })
  }, 30_000)

  it.each([
    {
      code: 'CHAT_PROVIDER_CREDENTIAL_MISSING',
      message: 'Missing provider credential',
      action: 'Open provider credentials',
      route: '/settings/integrations#ai-providers',
    },
    {
      code: 'CHAT_RUNTIME_MODEL_NOT_CONFIGURED',
      message: 'Missing runtime model',
      action: 'Configure the AI runtime',
      route: '/settings/integrations#ai-models',
    },
    {
      code: 'CHAT_RUNTIME_NOT_CONFIGURED',
      message: 'Legacy runtime not configured',
      action: 'Open provider credentials',
      route: '/settings/integrations#ai-providers',
    },
  ])('shows $code with its one settings action and restores the draft', async (failure) => {
    transport.createMessage.mockRejectedValueOnce(
      new ChatApiRequestError(failure.message, 409, {
        error: { code: failure.code, message: failure.message, retryable: false },
      })
    )
    renderScreen()

    const field = typeAndSend('Bitte antworten')

    expect(
      await screen.findByText((MESSAGES.errors as Record<string, string>)[failure.code] as string)
    ).toBeInTheDocument()
    expect(field).toHaveValue('Bitte antworten')

    fireEvent.click(screen.getByRole('button', { name: failure.action }))
    expect(transport.routerReplace).not.toHaveBeenCalled()
    expect(transport.routerPush).toHaveBeenCalledWith(failure.route)
  })

  it('replaces settings feedback when a later thread has a generic send failure', async () => {
    transport.threads = [{ id: 'thread-1' }, { id: 'thread-2' }]
    transport.createMessage
      .mockRejectedValueOnce(
        new ChatApiRequestError('Missing runtime model', 409, {
          error: {
            code: 'CHAT_RUNTIME_MODEL_NOT_CONFIGURED',
            message: 'Missing runtime model',
            retryable: false,
          },
        })
      )
      .mockRejectedValueOnce(new Error('Generic persistence failure'))
    const client = makeQueryClient()
    const view = renderScreen(client)

    typeAndSend('Fail with settings guidance')
    const settingsErrorCopy = (MESSAGES.errors as Record<string, string>)[
      'CHAT_RUNTIME_MODEL_NOT_CONFIGURED'
    ] as string
    expect(await screen.findByText(settingsErrorCopy)).toBeInTheDocument()

    client.setQueryData(chatQueryKeys.messages('thread-2'), [
      messageRow({ id: 'thread-two-feedback-history', thread_id: 'thread-2' }),
    ])
    transport.search = 'conversation=thread-2'
    view.rerender(screenTree(client))
    await waitFor(() =>
      expect(
        view.container.querySelector('[data-sara-chat-message="thread-two-feedback-history"]')
      ).not.toBeNull()
    )
    typeAndSend('Fail generically in thread two')

    await waitFor(() => expect(transport.createMessage).toHaveBeenCalledTimes(2))
    await waitFor(() =>
      expect(view.container.querySelector('textarea')).toHaveValue('Fail generically in thread two')
    )
    fireEvent.change(view.container.querySelector('textarea') as HTMLTextAreaElement, {
      target: { value: '' },
    })
    expect(await screen.findByText('Not sent — the draft is back in the field')).toBeInTheDocument()
    expect(screen.queryByText(settingsErrorCopy)).not.toBeInTheDocument()
  }, 30_000)

  it('persists the message and opens the stream against the persisted row', async () => {
    renderScreen()

    typeAndSend('Welche Fristen nennt der Rahmenvertrag?')

    await waitFor(() => expect(transport.stream).toHaveBeenCalled(), { timeout: 10_000 })

    expect(transport.createMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        threadId: 'thread-1',
        data: { content: 'Welche Fristen nennt der Rahmenvertrag?' },
      })
    )
    expect(lastStreamRequest()).toMatchObject({
      threadId: 'thread-1',
      message_id: 'message-sent',
      client_route: '/chat',
      context_type: 'none',
    })
    /* The thread already existed, so nothing was created and nothing was renamed. */
    expect(transport.createThread).not.toHaveBeenCalled()
    expect(transport.updateThread).not.toHaveBeenCalled()
  }, 30_000)

  it('keeps the completed reply visible while the successful exact-thread read refreshes', async () => {
    const reply = messageRow({
      id: 'message-smoke-reply',
      role: 'assistant',
      content: 'Smoke OK',
      sources: [],
    })
    transport.stream.mockImplementationOnce(
      async (options: { onPersistedMessage?: (message: unknown) => void; onDone?: () => void }) => {
        transport.messages = [...transport.messages, reply]
        /* Completion refreshes the thread prefix. React Query keeps the settled exact-thread data
           while that background request is in flight, so the URL remains authoritative. */
        transport.threadsFetching = true
        options.onPersistedMessage?.(reply)
        options.onDone?.()
        return () => undefined
      }
    )

    renderScreen()
    typeAndSend('Confirm the smoke test')

    await waitFor(
      () =>
        expect(document.querySelector('[data-sara-chat-pane="conversation"]')).toHaveTextContent(
          'Smoke OK'
        ),
      { timeout: 10_000 }
    )
    expect(transport.routerReplace).not.toHaveBeenCalledWith('/chat', { scroll: false })
  }, 30_000)

  it('keeps query context changes visible through the screen and pane while SSE still owns the body', async () => {
    const reply = messageRow({ id: 'screen-context-reply', role: 'assistant',
      content: 'Stable committed SSE body', sources: [], ai_context_enabled: true })
    transport.stream.mockImplementationOnce(
      async (options: { onPersistedMessage?: (message: unknown) => void; onDone?: () => void }) => {
        options.onPersistedMessage?.(reply)
        options.onDone?.()
        return () => undefined
      }
    )
    const client = makeQueryClient()
    const view = renderScreen(client)
    typeAndSend('Context action on the fresh answer')
    const row = () => view.container.querySelector('[data-sara-chat-message="screen-context-reply"]') as HTMLElement
    await waitFor(() => expect(row()).toHaveTextContent('Stable committed SSE body'), { timeout: 10_000 })
    for (const enabled of [false, true]) {
      await act(async () => {
        const key = chatQueryKeys.messages('thread-1')
        const previous = client.getQueryData<ReturnType<typeof messageRow>[]>(key) ?? []
        client.setQueryData(key, [...previous.filter((message) => message.id !== reply.id),
          { ...reply, content: 'Older query body must not replace the committed answer', ai_context_enabled: enabled }])
      })
      await waitFor(() => expect(row()).toHaveAttribute('data-in-context', String(enabled)))
      expect(row()).toHaveTextContent('Stable committed SSE body')
      expect(row()).not.toHaveTextContent('Older query body')
      expect(view.container.querySelectorAll('[data-sara-chat-message="screen-context-reply"]')).toHaveLength(1)
    }
  }, 30_000)

  it('invalidates a persisted reply once when the completed session survives navigation', async () => {
    const reply = messageRow({
      id: 'message-once-reply',
      role: 'assistant',
      content: 'One refresh is enough.',
      sources: [],
    })
    transport.stream.mockImplementationOnce(
      async (options: { onPersistedMessage?: (message: unknown) => void; onDone?: () => void }) => {
        transport.messages = [...transport.messages, reply]
        options.onPersistedMessage?.(reply)
        options.onDone?.()
        return () => undefined
      }
    )
    const client = makeQueryClient()
    const invalidate = vi.spyOn(client, 'invalidateQueries')

    renderScreen(client)
    typeAndSend('Complete this once')
    await waitFor(
      () =>
        expect(document.querySelector('[data-sara-chat-pane="conversation"]')).toHaveTextContent(
          'One refresh is enough.'
        ),
      { timeout: 10_000 }
    )
    await waitFor(() => expect(invalidate).toHaveBeenCalledTimes(2))

    transport.threads = [...transport.threads, { id: 'thread-2' }]
    transport.search = 'conversation=thread-2'
    fireEvent.change(document.querySelector('textarea') as HTMLTextAreaElement, {
      target: { value: 'A draft in another conversation' },
    })

    expect(invalidate).toHaveBeenCalledTimes(2)
    expect(invalidate.mock.calls.map(([filters]) => filters?.queryKey)).toEqual([
      ['chat', 'threads', 'thread-1', 'messages'],
      ['chat', 'threads'],
    ])
  }, 30_000)

  it('clears the field the moment the draft leaves it', async () => {
    renderScreen()

    const field = typeAndSend('Eine Frage')

    expect(field.value).toBe('')
    await waitFor(() => expect(transport.stream).toHaveBeenCalled(), { timeout: 10_000 })
  }, 30_000)

  it('carries the conversation and the new turn as the transport history', async () => {
    renderScreen()

    typeAndSend('Und die Kündigungsfrist?')
    await waitFor(() => expect(transport.stream).toHaveBeenCalled(), { timeout: 10_000 })

    expect(lastStreamRequest().messages).toEqual([
      { role: 'assistant', content: 'Die Kündigungsfrist beträgt drei Monate zum Quartalsende.' },
      { role: 'user', content: 'Und die Kündigungsfrist?' },
    ])
  }, 30_000)

  it('shows the turn in the conversation before the stream answers', async () => {
    renderScreen()

    typeAndSend('Sofort sichtbar')

    /* The optimistic row is in the conversation before any await resolves. */
    expect(screen.getByText('Sofort sichtbar')).toBeInTheDocument()

    await waitFor(() => expect(transport.stream).toHaveBeenCalled(), { timeout: 10_000 })
    /* And exactly one copy of it survives the persisted row landing in the same list. */
    expect(screen.getAllByText('Sofort sichtbar')).toHaveLength(1)
  }, 30_000)

  it('sends the engine preset the reader picked, and nothing when none is picked', async () => {
    transport.enginePresets = [
      { preset: 'deep', label: 'Deep', model: 'opus-4', provider: 'anthropic' },
    ]
    renderScreen()

    typeAndSend('Ohne Preset')
    await waitFor(() => expect(transport.stream).toHaveBeenCalled(), { timeout: 10_000 })
    expect(lastStreamRequest()).not.toHaveProperty('engine_preset')

    fireEvent.click(screen.getByRole('button', { name: 'Add' }))
    fireEvent.click(within(screen.getByRole('group', { name: 'Engine' })).getByText('Deep'))
    fireEvent.keyDown(document, { key: 'Escape' })

    typeAndSend('Mit Preset')
    await waitFor(() => expect(transport.stream).toHaveBeenCalledTimes(2), { timeout: 10_000 })
    expect(lastStreamRequest()).toMatchObject({ engine_preset: 'deep' })
  }, 30_000)
})

/**
 * The second message of a conversation, and the run it is not part of.
 *
 * The session clears its runtime events in `start()`, and `start()` is the last step of a send —
 * after the thread-create and the message-persist. So during the whole pre-flight window the
 * previous turn's events are still the session's state while a new user turn is already on screen,
 * and the pane anchors the work timeline under the newest user turn. Left alone, the steps of the
 * previous answer appear under the message the reader has just written, and they crowd out the
 * lead-in, which stands aside for real progress and cannot tell that this progress is not about
 * this turn.
 */
describe('sending again while the last run is still on screen', () => {
  it('keeps the completed answer visible while the next lead-in takes ownership', async () => {
    let releasePersist: (row: unknown) => void = () => undefined

    renderScreen()
    const completedAnswer = 'Die Kündigungsfrist beträgt drei Monate zum Quartalsende.'
    expect(screen.getByText(completedAnswer)).toBeInTheDocument()

    /* The next send is held open at the persist, which is where a real one spends most of its
       pre-flight window — and the only state in which any of this is observable. */
    transport.createMessage.mockImplementation(
      () =>
        new Promise((resolve) => {
          releasePersist = resolve
        })
    )
    typeAndSend('Und die Kündigungsfrist?')

    await waitFor(() => expect(document.querySelector('[data-sara-chat-lead-in]')).not.toBeNull())
    /* The next preflight must not erase the answer that already belongs to the transcript. */
    expect(screen.getByText(completedAnswer)).toBeInTheDocument()
    expect(document.querySelectorAll('[data-sara-chat-lead-in]')).toHaveLength(1)

    releasePersist(
      messageRow({ id: 'message-second-user', role: 'user', content: 'Und die Kündigungsfrist?' })
    )
  }, 30_000)

  it('keeps a deferred preflight owned by its delivery thread after navigation', async () => {
    let releasePersist: (row: unknown) => void = () => undefined
    transport.threads = [{ id: 'thread-1' }, { id: 'thread-2' }]
    transport.createMessage.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releasePersist = resolve
        })
    )
    const client = makeQueryClient()
    const view = renderScreen(client)

    typeAndSend('A deferred turn in thread one')
    await waitFor(() =>
      expect(view.container.querySelector('[data-sara-chat-lead-in]')).not.toBeNull()
    )

    const threadTwoMessage = messageRow({
      id: 'thread-two-message',
      thread_id: 'thread-2',
      content: 'Thread two remains visually independent.',
    })
    client.setQueryData(chatQueryKeys.messages('thread-2'), [threadTwoMessage])
    transport.search = 'conversation=thread-2'
    view.rerender(screenTree(client))

    expect(await screen.findByText('Thread two remains visually independent.')).toBeInTheDocument()
    expect(view.container.querySelector('[data-sara-chat-lead-in]')).toBeNull()

    await act(async () => {
      releasePersist(
        messageRow({
          id: 'thread-one-user',
          thread_id: 'thread-1',
          role: 'user',
          content: 'A deferred turn in thread one',
          sources: [],
        })
      )
    })
    await waitFor(() => expect(transport.stream).toHaveBeenCalledTimes(1))
    expect(view.container.querySelector('[data-sara-chat-lead-in]')).toBeNull()
  }, 30_000)

  it('never flushes a queued prompt into the thread selected later', async () => {
    let finishFirstRun: () => void = () => undefined
    transport.threads = [{ id: 'thread-1' }, { id: 'thread-2' }, { id: 'thread-3' }]
    transport.stream.mockImplementation(async (options: { onDone?: () => void }) => {
      if (transport.stream.mock.calls.length === 1) {
        finishFirstRun = () => options.onDone?.()
      } else {
        options.onDone?.()
      }
      return () => undefined
    })
    const client = makeQueryClient()
    const view = renderScreen(client)

    typeAndSend('Keep thread one busy')
    await waitFor(() => expect(transport.stream).toHaveBeenCalledTimes(1))

    client.setQueryData(chatQueryKeys.messages('thread-2'), [
      messageRow({ id: 'thread-two-history', thread_id: 'thread-2' }),
    ])
    transport.search = 'conversation=thread-2'
    view.rerender(screenTree(client))
    typeAndSend('This prompt belongs only to thread two')
    expect(transport.createMessage).toHaveBeenCalledTimes(1)

    client.setQueryData(chatQueryKeys.messages('thread-3'), [
      messageRow({ id: 'thread-three-history', thread_id: 'thread-3' }),
    ])
    transport.search = 'conversation=thread-3'
    view.rerender(screenTree(client))
    await act(async () => finishFirstRun())

    expect(transport.createMessage).toHaveBeenCalledTimes(1)
    expect(
      transport.createMessage.mock.calls.some(
        ([call]) => (call as { threadId: string }).threadId === 'thread-3'
      )
    ).toBe(false)

    transport.search = 'conversation=thread-2'
    view.rerender(screenTree(client))
    await waitFor(() => expect(transport.createMessage).toHaveBeenCalledTimes(2))
    expect(transport.createMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({
        threadId: 'thread-2',
        data: { content: 'This prompt belongs only to thread two' },
      })
    )
  }, 30_000)

  it('invalidates the owning thread when its reply finishes in the background', async () => {
    let finishInBackground: (reply: unknown) => void = () => undefined
    transport.threads = [{ id: 'thread-1' }, { id: 'thread-2' }]
    transport.stream.mockImplementationOnce(
      async (options: { onPersistedMessage?: (reply: unknown) => void; onDone?: () => void }) => {
        finishInBackground = (reply) => {
          options.onPersistedMessage?.(reply)
          options.onDone?.()
        }
        return () => undefined
      }
    )
    const client = makeQueryClient()
    const invalidate = vi.spyOn(client, 'invalidateQueries')
    const view = renderScreen(client)

    typeAndSend('Finish this in thread one')
    await waitFor(() => expect(transport.stream).toHaveBeenCalledTimes(1))

    client.setQueryData(chatQueryKeys.messages('thread-2'), [
      messageRow({ id: 'thread-two-background-view', thread_id: 'thread-2' }),
    ])
    transport.search = 'conversation=thread-2'
    view.rerender(screenTree(client))

    await act(async () => {
      finishInBackground(
        messageRow({
          id: 'thread-one-background-reply',
          thread_id: 'thread-1',
          role: 'assistant',
          content: 'The background answer is durable.',
        })
      )
    })

    await waitFor(() =>
      expect(invalidate).toHaveBeenCalledWith({
        queryKey: chatQueryKeys.messages('thread-1'),
      })
    )
    expect(invalidate).not.toHaveBeenCalledWith({
      queryKey: chatQueryKeys.messages('thread-2'),
    })
  }, 30_000)

  it('restores a failed draft only in the thread that sent it', async () => {
    let rejectPersist: (error: Error) => void = () => undefined
    transport.threads = [{ id: 'thread-1' }, { id: 'thread-2' }]
    transport.createMessage.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          rejectPersist = reject
        })
    )
    const client = makeQueryClient()
    const view = renderScreen(client)

    typeAndSend('Return this draft only to thread one')
    await waitFor(() => expect(transport.createMessage).toHaveBeenCalledTimes(1))

    client.setQueryData(chatQueryKeys.messages('thread-2'), [
      messageRow({ id: 'thread-two-failure-view', thread_id: 'thread-2' }),
    ])
    transport.search = 'conversation=thread-2'
    view.rerender(screenTree(client))
    await act(async () => rejectPersist(new Error('Persistence failed')))

    expect(view.container.querySelector('textarea')).toHaveValue('')
    expect(screen.queryByText('Not sent — the draft is back in the field')).toBeNull()

    transport.search = 'conversation=thread-1'
    view.rerender(screenTree(client))

    await waitFor(() =>
      expect(view.container.querySelector('textarea')).toHaveValue(
        'Return this draft only to thread one'
      )
    )
  }, 30_000)

  it('retains both the failed draft and its feedback independently per thread', async () => {
    transport.threads = [{ id: 'thread-1' }, { id: 'thread-2' }]
    transport.createMessage
      .mockRejectedValueOnce(new Error('Thread one persistence failed'))
      .mockRejectedValueOnce(new Error('Thread two persistence failed'))
    const client = makeQueryClient()
    const view = renderScreen(client)

    typeAndSend('Thread one draft')
    await waitFor(() =>
      expect(view.container.querySelector('textarea')).toHaveValue('Thread one draft')
    )
    const field = view.container.querySelector('textarea') as HTMLTextAreaElement
    fireEvent.change(field, { target: { value: '' } })
    expect(await screen.findByText('Not sent — the draft is back in the field')).toBeVisible()
    fireEvent.change(field, { target: { value: 'Thread one draft' } })

    client.setQueryData(chatQueryKeys.messages('thread-2'), [
      messageRow({ id: 'thread-two-owner-history', thread_id: 'thread-2' }),
    ])
    transport.search = 'conversation=thread-2'
    view.rerender(screenTree(client))
    await waitFor(() =>
      expect(
        view.container.querySelector('[data-sara-chat-message="thread-two-owner-history"]')
      ).not.toBeNull()
    )
    typeAndSend('Thread two draft')
    await waitFor(() =>
      expect(view.container.querySelector('textarea')).toHaveValue('Thread two draft')
    )
    fireEvent.change(field, { target: { value: '' } })
    expect(await screen.findByText('Not sent — the draft is back in the field')).toBeVisible()
    fireEvent.change(field, { target: { value: 'Thread two draft' } })

    transport.search = 'conversation=thread-1'
    view.rerender(screenTree(client))

    expect(view.container.querySelector('textarea')).toHaveValue('Thread one draft')
    fireEvent.change(field, { target: { value: '' } })
    expect(await screen.findByText('Not sent — the draft is back in the field')).toBeVisible()
  }, 30_000)

  it('retains a failed draft while newer text already occupies the same composer', async () => {
    let rejectPersist: (error: Error) => void = () => undefined
    transport.createMessage.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          rejectPersist = reject
        })
    )
    renderScreen()

    typeAndSend('The first draft must survive')
    await waitFor(() => expect(transport.createMessage).toHaveBeenCalledTimes(1))
    fireEvent.change(document.querySelector('textarea') as HTMLTextAreaElement, {
      target: { value: 'Newer text the reader is still writing' },
    })
    await act(async () => rejectPersist(new Error('Persistence failed')))

    expect(document.querySelector('textarea')).toHaveValue('Newer text the reader is still writing')

    typeAndSend('Newer text the reader is still writing')
    await waitFor(() =>
      expect(document.querySelector('textarea')).toHaveValue('The first draft must survive')
    )
  }, 30_000)

  it('does not let a late new-thread creation adopt a different loading route', async () => {
    let releaseThread: (thread: { id: string }) => void = () => undefined
    transport.search = ''
    transport.messages = []
    transport.threads = [{ id: 'thread-loading' }]
    transport.createThread.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseThread = resolve
        })
    )
    const client = makeQueryClient()
    const view = renderScreen(client)

    typeAndSend('Create this thread without stealing another route')
    await waitFor(() => expect(transport.createThread).toHaveBeenCalledTimes(1))

    transport.search = 'conversation=thread-loading'
    transport.threadDetailAvailable = false
    transport.threadsFetching = true
    view.rerender(screenTree(client))
    await act(async () => releaseThread({ id: 'thread-created-late' }))
    await waitFor(() => expect(transport.stream).toHaveBeenCalledTimes(1))

    expect(transport.routerReplace).not.toHaveBeenCalledWith(
      '/chat?conversation=thread-created-late',
      { scroll: false }
    )
  }, 30_000)

  it('keeps a draft unsent while its selected conversation is still loading', () => {
    transport.search = 'conversation=thread-loading'
    transport.threads = [{ id: 'thread-loading' }]
    transport.threadDetailAvailable = false
    transport.threadsFetching = true
    renderScreen()

    const field = typeAndSend('Wait for the selected conversation authority')

    expect(field).toHaveValue('Wait for the selected conversation authority')
    expect(transport.createThread).not.toHaveBeenCalled()
    expect(transport.createMessage).not.toHaveBeenCalled()
  }, 30_000)
})

/**
 * The turn the server hands to the background (owner-reported, thread 633a0f8d, 2026-08-17).
 *
 * A run that outlives the server's request window (25s at the time of this incident; restored to
 * the intended 180s on 2026-08-19, see `chatForegroundBudget.test.ts`) gets a `working_state`
 * naming the step
 * `chat_background_handoff` and then `done`; the reply is persisted by the worker seconds later, on
 * no open request. The turn read as finished, nothing re-read the thread, and the reader was left
 * looking at a conversation that never showed an answer the database already held.
 *
 * The screen assertion requires the reattached content to reach the rendered writing owner and the
 * canonical query row to join the transcript, rather than accepting a transport call as proof.
 * `ConversationPane`'s fake-timer regression then verifies that this exact content-before-row
 * sequence releases into the final bubble without a blank frame.
 */
describe('a turn that continues in the background', () => {
  /** The step the server sends when it stops holding the request open. */
  function handOffToBackground(options: {
    onWorkingState?: (event: unknown) => void
    onDone?: () => void
  }) {
    options.onWorkingState?.({
      thread_id: 'thread-1',
      session_id: 'session-1',
      run_id: 'run-1',
      tool_name: 'chat_background_handoff',
      label: 'Continuing in background',
      phase: 'started',
      status: 'running',
      step_index: 0,
      created_at: '2026-08-17T18:00:53.000Z',
    })
    options.onDone?.()
  }

  it('shows the reply the worker persisted after the stream had already ended', async () => {
    const reply = messageRow({
      id: 'message-background-reply',
      role: 'assistant',
      content: 'Ich konnte deine letzten 3 Dolibarr-Rechnungen nicht abrufen.',
      sources: [],
    })

    transport.stream.mockReset()
    transport.stream.mockImplementation(
      async (options: {
        onWorkingState?: (event: unknown) => void
        onPersistedMessage?: (message: unknown) => void
        onDone?: () => void
      }) => {
        if (transport.stream.mock.calls.length === 1) {
          handOffToBackground(options)
          /* The worker writes the reply once this request is already over. */
          transport.messages = [...(transport.messages as unknown[]), reply]
          return () => undefined
        }

        // The re-attach rejoins the run, and the server hands over the finished reply.
        options.onPersistedMessage?.(reply)
        options.onDone?.()
        return () => undefined
      }
    )

    renderScreen()
    typeAndSend('Was sind meine letzten 3 Dolibarr Rechnungen?')

    await waitFor(
      () => {
        const leadIn = document.querySelector('[data-sara-chat-lead-in]')
        expect(leadIn).toHaveAttribute('data-writing', 'true')
        expect(document.querySelector('[data-message-count="3"]')).not.toBeNull()
      },
      { timeout: 10_000 }
    )
    // Delivered by re-attaching to the run, not by opening a second one.
    expect(transport.stream).toHaveBeenCalledTimes(2)
    expect(lastStreamRequest()).toMatchObject({
      message_id: 'message-sent',
      resume_active_run: true,
    })
  }, 30_000)
})

describe('a turn that ended while its stream fell silent', () => {
  it('stops the wait with the stored state alone, says the answer is loading, and then shows it', async () => {
    let closed = false
    const question = '00000000-0000-4000-8000-00000000b001'
    transport.createMessage.mockImplementation(async ({ threadId, data }: { threadId: string; data: { content: string } }) =>
      messageRow({ id: question, thread_id: threadId, role: 'user', content: data.content, sources: [] }))
    transport.stream.mockReset()
    transport.stream.mockImplementation((options: { abortSignal: AbortSignal; onWorkingState?: (event: unknown) => void }) =>
      new Promise((resolve) => {
        options.abortSignal.addEventListener('abort', () => { closed = true; resolve(() => undefined) }, { once: true })
      }))
    let answer!: (row: unknown) => void
    transport.readStoredReply.mockReset()
    transport.readStoredReply.mockImplementation(() => new Promise((resolve) => { answer = resolve }))
    const client = makeQueryClient()
    const view = render(screenTree(client))
    typeAndSend('What does the contract say?')
    await waitFor(() => expect(document.querySelector('[data-stream-phase="starting"] [data-sara-chat-lead-in]')).not.toBeNull())
    await waitFor(() => expect(transport.createMessage).toHaveBeenCalled())
    expect(document.querySelector('[data-answer-loading]')).toBeNull()

    transport.threads = [{ id: 'thread-1', tenant_id: 'tenant-new', agent_status: 'idle',
      turn: { user_message_id: question, status: 'completed', final_message_id: 'message-stored' },
    } as (typeof transport.threads)[number]]
    view.rerender(screenTree(client))
    await waitFor(() => expect(document.querySelector('[data-answer-loading]')).not.toBeNull())
    expect(closed).toBe(true)
    expect(document.querySelector('[data-chat-wait-elapsed]')).toBeNull()
    expect(transport.readStoredReply).toHaveBeenCalledWith('thread-1', 'tenant-new', 'message-stored')

    await act(async () => answer(messageRow({ id: 'message-stored', role: 'assistant', content: 'Until the end of the quarter.',
      sources: [], chat_turn_id: 'turn-1', chat_turn_user_message_id: question })))
    await waitFor(() => expect(screen.getAllByText('Until the end of the quarter.').length).toBeGreaterThan(0))
    expect(document.querySelector('[data-answer-loading]')).toBeNull()
  }, 30_000)
})

describe('the first message of a new conversation', () => {
  beforeEach(() => {
    transport.search = ''
    transport.messages = []
  }, 30_000)

  it('keeps a locally created conversation while its tenant-scoped list is refreshing', async () => {
    transport.createThread.mockImplementationOnce(async () => {
      transport.threadsFetching = true
      return { id: 'thread-new' }
    })
    renderScreen()
    typeAndSend('Keep this turn in the conversation')

    await waitFor(() => expect(transport.createMessage).toHaveBeenCalled())
    expect(transport.routerReplace).toHaveBeenCalledWith('/chat?conversation=thread-new', {
      scroll: false,
    })
    expect(transport.routerReplace).not.toHaveBeenCalledWith('/chat', { scroll: false })
    expect(transport.createMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        threadId: 'thread-new',
        data: { content: 'Keep this turn in the conversation', provisional_thread: true },
      })
    )
  })

  it('keeps the conversation while its confirmed workspace id is read again, and waits for a doubtful one', () => {
    transport.search = 'conversation=thread-1'
    transport.messages = [messageRow()]
    const client = makeQueryClient()
    client.setQueryData(['chat', 'current-tenant'], 'tenant-new')
    const view = renderScreen(client)
    const row = view.container.querySelector('[data-sara-chat-message]')
    expect(row).not.toBeNull()

    transport.tenantFetching = true
    view.rerender(screenTree(client))
    expect(view.container.querySelector('[data-sara-chat-message]')).toBe(row)
    expect(view.container.querySelector('[aria-busy="true"]')).toBeNull()

    void client.invalidateQueries({ queryKey: ['chat', 'current-tenant'], refetchType: 'none' })
    view.rerender(screenTree(client))
    expect(view.container.querySelector('[data-sara-chat-message]')).toBeNull()

    view.unmount()
    renderScreen(makeQueryClient())
    expect(document.querySelector('[data-sara-chat-message]')).toBeNull()
  })

  it('clears a selected thread outside the authoritative tenant before sending', async () => {
    transport.search = 'conversation=thread-from-old-tenant'
    transport.threads = []
    const client = makeQueryClient()
    client.setQueryData(['chat', 'current-tenant'], 'tenant-old')
    client.setQueryData(
      ['chat', 'threads', 'thread-from-old-tenant', 'messages'],
      transport.messages
    )

    const view = renderScreen(client)

    await waitFor(() =>
      expect(transport.routerReplace).toHaveBeenCalledWith('/chat', { scroll: false })
    )
    transport.search = ''
    view.rerender(screenTree(client))
    typeAndSend('Start in the current workspace')

    await waitFor(() => expect(transport.createMessage).toHaveBeenCalled())
    expect(transport.createThread).toHaveBeenCalledTimes(1)
    expect(
      client.getQueryData(['chat', 'threads', 'thread-from-old-tenant', 'messages'])
    ).toBeUndefined()
    expect(transport.createMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        threadId: 'thread-new',
        data: { content: 'Start in the current workspace', provisional_thread: true },
      })
    )
  })

  it('does not carry a locally created thread or its cache across tenants', async () => {
    transport.createThread
      .mockResolvedValueOnce({ id: 'thread-old-tenant' })
      .mockResolvedValueOnce({ id: 'thread-new-tenant' })
    const client = makeQueryClient()
    const view = renderScreen(client)

    typeAndSend('A turn in the old tenant')
    await waitFor(() => expect(transport.createMessage).toHaveBeenCalledTimes(1))
    expect(transport.createMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({
        threadId: 'thread-old-tenant',
        data: { content: 'A turn in the old tenant', provisional_thread: true },
      })
    )

    transport.tenantId = 'tenant-other'
    /* A real tenant switch updates the authority query before the reader can type. Mirror that
       render boundary so the draft is created under the new tenant owner from its first byte. */
    view.rerender(screenTree(client))
    typeAndSend('A turn in the new tenant')

    await waitFor(() => expect(transport.createMessage).toHaveBeenCalledTimes(2))
    expect(transport.createThread).toHaveBeenCalledTimes(2)
    expect(transport.createMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({
        threadId: 'thread-new-tenant',
        data: { content: 'A turn in the new tenant', provisional_thread: true },
      })
    )
    expect(
      client.getQueryData(['chat', 'threads', 'thread-old-tenant', 'messages'])
    ).toBeUndefined()
  })

  it('lets a selected route replace the locally created conversation owner', async () => {
    const client = makeQueryClient()
    const view = renderScreen(client)

    typeAndSend('Create conversation A')
    await waitFor(() => expect(transport.createMessage).toHaveBeenCalledTimes(1))

    transport.threads = [...transport.threads, { id: 'thread-b' }]
    client.setQueryData(chatQueryKeys.messages('thread-b'), [
      messageRow({ id: 'thread-b-history', thread_id: 'thread-b', content: 'Conversation B' }),
    ])
    transport.search = 'conversation=thread-b'
    view.rerender(screenTree(client))

    expect(await screen.findByText('Conversation B')).toBeInTheDocument()
    typeAndSend('This belongs to conversation B')
    await waitFor(() => expect(transport.createMessage).toHaveBeenCalledTimes(2))
    expect(transport.createMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({
        threadId: 'thread-b',
        data: { content: 'This belongs to conversation B' },
      })
    )
  }, 30_000)

  it('creates the thread, names it from the draft, and adopts the canonical URL', async () => {
    renderScreen()

    typeAndSend('Dokumentiere das Maschinengeschäft')

    await waitFor(() => expect(transport.stream).toHaveBeenCalled(), { timeout: 10_000 })

    expect(transport.createThread).toHaveBeenCalledWith(
      expect.objectContaining({
        context_type: 'none',
        context_id: null,
      })
    )
    expect(transport.createMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        threadId: 'thread-new',
        data: { content: 'Dokumentiere das Maschinengeschäft', provisional_thread: true },
      })
    )
    expect(transport.updateThread).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'thread-new',
        data: { title: 'Dokumentiere das Maschinengeschäft' },
      })
    )
    expect(transport.routerReplace).toHaveBeenCalledWith('/chat?conversation=thread-new', {
      scroll: false,
    })
    expect(lastStreamRequest()).toMatchObject({ threadId: 'thread-new' })
  }, 30_000)

  it('returns to empty Chat only when Core confirms the provisional thread was deleted', async () => {
    transport.createMessage.mockRejectedValueOnce(
      new ChatApiRequestError('Message admission failed', 503, {
        error: {
          code: 'CHAT_INTERNAL_ERROR',
          message: 'Message admission failed',
          retryable: true,
          params: { provisional_thread_cleanup: 'deleted' },
        },
      })
    )
    const client = makeQueryClient()
    client.setQueryData(chatQueryKeys.threads, { threads: [{ id: 'thread-new' }], total: 1 })
    renderScreen(client)

    const field = typeAndSend('Please keep this draft')

    await waitFor(() =>
      expect(transport.routerReplace).toHaveBeenCalledWith('/chat', { scroll: false })
    )
    expect(transport.createMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        threadId: 'thread-new',
        data: { content: 'Please keep this draft', provisional_thread: true },
      })
    )
    expect(field).toHaveValue('Please keep this draft')
    expect(client.getQueryData(chatQueryKeys.messages('thread-new'))).toBeUndefined()
    expect(client.getQueryState(chatQueryKeys.threads)?.isInvalidated).toBe(true)
    expect(transport.stream).not.toHaveBeenCalled()
  }, 30_000)

  it.each([
    ['retained', 'retained'],
    ['cleanup failure', 'failed'],
    ['unknown typed outcome', 'future-outcome'],
    ['missing cleanup outcome', null],
  ])('preserves the provisional thread after %s', async (_label, cleanupOutcome) => {
    transport.createMessage.mockRejectedValueOnce(
      new ChatApiRequestError('Message admission failed', 503, {
        error: {
          code: 'CHAT_INTERNAL_ERROR',
          message: 'Message admission failed',
          retryable: true,
          params: cleanupOutcome === null ? {} : { provisional_thread_cleanup: cleanupOutcome },
        },
      })
    )
    const client = makeQueryClient()
    renderScreen(client)

    const field = typeAndSend('Retry this in the same thread')

    await waitFor(() => expect(field).toHaveValue('Retry this in the same thread'))
    expect(transport.routerReplace).toHaveBeenCalledWith('/chat?conversation=thread-new', {
      scroll: false,
    })
    expect(transport.routerReplace).not.toHaveBeenCalledWith('/chat', { scroll: false })
    expect(client.getQueryData(chatQueryKeys.messages('thread-new'))).toEqual([])
    expect(transport.stream).not.toHaveBeenCalled()
  })

  it('preserves the provisional thread when transport certainty is unavailable', async () => {
    transport.createMessage.mockRejectedValueOnce(new Error('Network connection lost'))
    const client = makeQueryClient()
    renderScreen(client)

    const field = typeAndSend('Retry after reconnect')

    await waitFor(() => expect(field).toHaveValue('Retry after reconnect'))
    expect(transport.routerReplace).toHaveBeenCalledWith('/chat?conversation=thread-new', {
      scroll: false,
    })
    expect(transport.routerReplace).not.toHaveBeenCalledWith('/chat', { scroll: false })
    expect(client.getQueryData(chatQueryKeys.messages('thread-new'))).toEqual([])
  })

  it('names the thread only once, not on every later turn', async () => {
    renderScreen()

    typeAndSend('Erste Nachricht')
    await waitFor(() => expect(transport.stream).toHaveBeenCalled(), { timeout: 10_000 })
    expect(transport.updateThread).toHaveBeenCalledTimes(1)

    typeAndSend('Zweite Nachricht')
    await waitFor(() => expect(transport.createMessage).toHaveBeenCalledTimes(2), {
      timeout: 10_000,
    })
    expect(transport.updateThread).toHaveBeenCalledTimes(1)
    expect(transport.createThread).toHaveBeenCalledTimes(1)
  }, 30_000)

  /*
   * The lead-in: what the reader sees between the Enter press and the first server-sent event.
   *
   * Measured against dev-preview (release ab160cc1c588) before this changed: on the first message
   * of a conversation the user's own bubble appeared 1031-2606ms after Enter, because the
   * optimistic write sat below the `createThread` await, and the entry screen stood unchanged for
   * the whole of it. The two tests below hold the thread-create open on purpose — that is the only
   * state in which the difference is observable, and a test that lets it resolve first cannot tell
   * the fixed code from the code it replaced.
   */
  it('shows the turn and the lead-in before the thread it belongs to exists', async () => {
    let releaseThread: (thread: { id: string }) => void = () => undefined
    transport.createThread.mockImplementation(
      () =>
        new Promise<{ id: string }>((resolve) => {
          releaseThread = resolve
        })
    )

    renderScreen()
    typeAndSend('Dokumentiere das Maschinengeschäft')

    /* No await on the network: the reader's own words and her turn are both on screen while the
       thread-create is still open, which is the whole claim. */
    await waitFor(() =>
      expect(screen.getByText('Dokumentiere das Maschinengeschäft')).toBeInTheDocument()
    )
    const leadIn = document.querySelector('[data-sara-chat-lead-in]')
    expect(leadIn).not.toBeNull()
    /* It stands where her reply will stand — same role, so the swap is a swap and not a reflow. */
    expect(leadIn).toHaveAttribute('data-role', 'assistant')
    expect(screen.getByRole('status', { name: 'Sending this to SARA…' })).toBeInTheDocument()
    expect(transport.createMessage).not.toHaveBeenCalled()

    releaseThread({ id: 'thread-new' })
    await waitFor(() => expect(transport.stream).toHaveBeenCalled(), { timeout: 10_000 })

    /* And it survives the adoption: the turn written before the thread had an id is still the one
       on screen afterwards, not a second copy of it. */
    expect(screen.getAllByText('Dokumentiere das Maschinengeschäft')).toHaveLength(1)
  }, 30_000)

  it('takes the turn back off screen when the thread cannot be created', async () => {
    transport.createThread.mockRejectedValue(new Error('nope'))
    renderScreen()

    typeAndSend('Geht nicht durch')

    /* Asserted on the turn nodes rather than on the text: the draft is by then back in the
       composer, and a textarea's value is text content too — a `getByText` here would pass on the
       field alone and prove nothing about the conversation. */
    await waitFor(() =>
      expect(document.querySelectorAll('[data-sara-chat-message]')).toHaveLength(0)
    )
    /* A draft that failed goes back to the composer, so the message must not also be left standing
       in the conversation as though it had been sent. */
    expect(document.querySelector('[data-sara-chat-lead-in]')).toBeNull()
    expect((document.querySelector('textarea') as HTMLTextAreaElement).value).toBe(
      'Geht nicht durch'
    )
  }, 30_000)

  it('leaves nothing behind for the next conversation started in this tab', async () => {
    /*
     * The turn is written before the thread exists, so for a moment it lives under the cache entry
     * the screen reads while no conversation is open. If it were still there afterwards, opening a
     * new conversation would show the previous one's first message sitting in an empty thread — so
     * the two renders below deliberately share one cache, which is what a tab does.
     */
    const client = makeQueryClient()
    const first = renderScreen(client)

    typeAndSend('Dokumentiere das Maschinengeschäft')
    await waitFor(() => expect(transport.stream).toHaveBeenCalled(), { timeout: 10_000 })
    first.unmount()

    transport.search = ''
    transport.messages = []
    renderScreen(client)

    expect(document.querySelectorAll('[data-sara-chat-message]')).toHaveLength(0)
    expect(screen.queryByText('Dokumentiere das Maschinengeschäft')).not.toBeInTheDocument()
  }, 30_000)

  it('gives the draft back when the thread cannot be created', async () => {
    transport.createThread.mockRejectedValue(new Error('nope'))
    renderScreen()

    const field = typeAndSend('Geht nicht durch')

    await waitFor(() => expect(field.value).toBe('Geht nicht durch'), { timeout: 10_000 })
    expect(transport.stream).not.toHaveBeenCalled()
  }, 30_000)
})

describe('offline', () => {
  function setConnection(online: boolean) {
    Object.defineProperty(window.navigator, 'onLine', { value: online, configurable: true })
    fireEvent(window, new Event(online ? 'online' : 'offline'))
  }

  afterEach(() => setConnection(true))

  it('queues the draft while offline and sends it when the connection returns', async () => {
    renderScreen()
    setConnection(false)

    typeAndSend('Wartet auf die Verbindung')

    /* Nothing left the device, and the draft is out of the field rather than stuck in it. */
    expect(transport.createMessage).not.toHaveBeenCalled()
    expect((document.querySelector('textarea') as HTMLTextAreaElement).value).toBe('')

    setConnection(true)

    await waitFor(() => expect(transport.stream).toHaveBeenCalled(), { timeout: 10_000 })
    expect(transport.createMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        threadId: 'thread-1',
        data: { content: 'Wartet auf die Verbindung' },
      })
    )
  }, 30_000)

  it('gives a waiting message back at once, with its file, in front of what is in the field', async () => {
    vi.spyOn(assetsApiModule, 'checkAssetDuplicates')
      .mockResolvedValue({ status: 'checked', matches: [], matches_count: 0 })
    vi.spyOn(chatUploadApi, 'uploadChatFile').mockResolvedValue({
      upload_draft_id: 'draft-1', asset_id: 'asset-1', asset_version_id: 'version-1',
      filename: 'plan.pdf', mime: 'application/pdf', size_bytes: 8,
      uploaded_at: '2026-10-10T10:00:00.000Z', readiness: 'ready',
      duplicate_check_status: 'checked', duplicate_of: null,
    } as never)
    const { container } = renderScreen(
      makeQueryClient(), 'en', mergeCatalogues(MESSAGES, { chat: chatMessagesEn })
    )
    const field = container.querySelector('textarea') as HTMLTextAreaElement
    fireEvent.change(container.querySelector('[data-sara-chat-file-input]')!, {
      target: { files: [new File(['plan'], 'plan.pdf', { type: 'application/pdf' })] },
    })
    const door = () => container.querySelector('[data-input-dock-box]') as HTMLElement
    await waitFor(() => expect(within(door()).getByText('plan.pdf')).toBeInTheDocument(), { timeout: 10_000 })
    await waitFor(() => expect(chatUploadApi.uploadChatFile).toHaveBeenCalled(), { timeout: 10_000 })
    setConnection(false)
    // While the file is still on its way nothing is sent: try until it has gone out into the queue.
    await waitFor(() => {
      if (!container.querySelector('[data-chat-queued]')) typeAndSend('First, with a file')
      expect(container.querySelector('[data-chat-queued]')).not.toBeNull()
    }, { timeout: 10_000 })
    typeAndSend('Second')
    expect(within(door()).queryByText('plan.pdf')).toBeNull()
    fireEvent.change(field, { target: { value: 'and this too' } })

    const waiting = () => [...container.querySelectorAll<HTMLElement>('[data-chat-queued]')]
    expect(waiting()).toHaveLength(2)
    fireEvent.click(within(waiting()[0]!).getByRole('button', { name: 'Withdraw' }))

    expect(field.value).toBe('First, with a file\nand this too')
    expect(within(door()).getByText('plan.pdf')).toBeInTheDocument()
    // The other one goes on waiting.
    expect(waiting().map((row) => row.textContent)).toEqual([expect.stringContaining('Second')])

    fireEvent.click(within(waiting()[0]!).getByRole('button', { name: 'Withdraw' }))
    expect(field.value).toBe('Second\nFirst, with a file\nand this too')
    expect(transport.createMessage).not.toHaveBeenCalled()
  }, 60_000)

  it('flushes queued drafts in the order they were written', async () => {
    renderScreen()
    setConnection(false)

    typeAndSend('Erste')
    typeAndSend('Zweite')
    setConnection(true)

    await waitFor(() => expect(transport.createMessage).toHaveBeenCalledTimes(2), {
      timeout: 10_000,
    })
    expect(
      transport.createMessage.mock.calls.map(
        (call) => (call[0] as { data: { content: string } }).data.content
      )
    ).toEqual(['Erste', 'Zweite'])
  }, 30_000)

  it('flushes the visible tenant without letting a foreign queued head block it', async () => {
    transport.search = ''
    transport.messages = []
    transport.createThread
      .mockResolvedValueOnce({ id: 'thread-b' })
      .mockResolvedValueOnce({ id: 'thread-a' })
    const client = makeQueryClient()
    const view = renderScreen(client)
    setConnection(false)

    typeAndSend('This blank-route draft belongs to tenant A')
    transport.tenantId = 'tenant-b'
    view.rerender(screenTree(client))
    typeAndSend('This blank-route draft belongs to tenant B')
    setConnection(true)

    await waitFor(() => expect(transport.createMessage).toHaveBeenCalledTimes(1))
    expect(transport.createMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({
        threadId: 'thread-b',
        data: {
          content: 'This blank-route draft belongs to tenant B',
          provisional_thread: true,
        },
      })
    )

    transport.tenantId = 'tenant-new'
    view.rerender(screenTree(client))
    await waitFor(() => expect(transport.createMessage).toHaveBeenCalledTimes(2))
    expect(transport.createMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({
        threadId: 'thread-a',
        data: {
          content: 'This blank-route draft belongs to tenant A',
          provisional_thread: true,
        },
      })
    )
  }, 30_000)
})

describe('the entry starters', () => {
  beforeEach(() => {
    transport.search = ''
    transport.messages = []
    transport.user = { id: 'actor-1' }
  })

  it('offers the five saved chips and inserts their exact text without sending it', async () => {
    renderScreen()

    const starters = screen.getByRole('list', { name: 'Ways to start' })
    const chips = await within(starters).findAllByRole('button')
    expect(chips).toHaveLength(5)

    fireEvent.click(chips[0])

    expect((document.querySelector('textarea') as HTMLTextAreaElement).value).toBe(
      'Saved question 1'
    )
    /* Insert-only: a starter fills the field and never opens a turn. */
    expect(transport.createMessage).not.toHaveBeenCalled()
    expect(transport.stream).not.toHaveBeenCalled()
  })

  it('addresses the reader by the given name the session carries', () => {
    transport.user = { user_metadata: { full_name: 'Erika Muster' } }
    renderScreen()

    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent(
      'What should I look into, Erika?'
    )
  })

  it('asks the question unaddressed rather than greeting a placeholder', () => {
    /* A session with no name at all — the headline must not fall back to an email or a stand-in. */
    transport.user = { user_metadata: {} }
    renderScreen()

    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('What should I look into?')
  })
})

describe('a failed thread read', () => {
  it('renders a denial as a denial, not as a fault', () => {
    transport.isError = true
    transport.error = new ChatApiRequestError('Forbidden', 403, null)
    transport.messages = []

    const { container } = renderScreen()

    expect(container.querySelector('[data-state-kind="forbidden"]')).not.toBeNull()
    expect(container.querySelector('[data-state-kind="error"]')).toBeNull()
  })

  it('renders a server fault as an error', () => {
    transport.isError = true
    transport.error = new ChatApiRequestError('Boom', 500, null)
    transport.messages = []

    const { container } = renderScreen()

    expect(container.querySelector('[data-state-kind="error"]')).not.toBeNull()
    expect(container.querySelector('[data-state-kind="forbidden"]')).toBeNull()
  })

  it('prefers the code the backend named over the status', () => {
    transport.isError = true
    transport.error = new ChatApiRequestError('Denied', 400, {
      error: { code: 'CHAT_THREAD_ACCESS_DENIED', message: 'Denied', retryable: false },
    })
    transport.messages = []

    const { container } = renderScreen()

    expect(container.querySelector('[data-state-kind="forbidden"]')).not.toBeNull()
  })

  /* The canon gives an error exactly one action, and gives a denial none — the action a denial
     would offer is the one that was refused. */
  it('offers one action on a fault and none on a denial', () => {
    transport.isError = true
    transport.error = new ChatApiRequestError('Boom', 500, null)
    transport.messages = []

    const fault = renderScreen()
    const reload = fault.getByRole('button', { name: 'Reload the conversation' })
    fireEvent.click(reload)
    expect(transport.refetch).toHaveBeenCalledTimes(1)
    expect(
      fault.container.querySelector('[data-state-kind="error"]')?.getAttribute('data-has-action')
    ).toBe('true')
    fault.unmount()

    transport.error = new ChatApiRequestError('Forbidden', 403, null)
    const denial = renderScreen()
    expect(denial.queryByRole('button', { name: 'Reload the conversation' })).toBeNull()
    expect(
      denial.container
        .querySelector('[data-state-kind="forbidden"]')
        ?.getAttribute('data-has-action')
    ).toBe('false')
  })

  const catalogue = mergeCatalogues(MESSAGES, { chat: chatMessagesEn })
  const LINE = 'No connection to SARA right now. New messages appear as soon as it is back.'
  const unavailable = () => new ChatApiRequestError('Unavailable', 503, {
    error: { code: 'CHAT_UNAVAILABLE', message: 'Unavailable', retryable: false }, trace_id: 'trace-1',
  })

  it.each(['messages', 'thread'] as const)(
    'leaves the conversation and the draft alone when nobody answered the %s read, and says so in the input',
    (read) => {
      const client = makeQueryClient()
      const view = renderScreen(client, 'en', catalogue)
      const row = view.container.querySelector('[data-sara-chat-message]')
      const field = view.container.querySelector('textarea') as HTMLTextAreaElement
      fireEvent.change(field, { target: { value: 'A draft' } })

      if (read === 'thread') transport.threadDetailError = new TypeError('Load failed')
      else Object.assign(transport, { isError: true, error: unavailable() })
      view.rerender(screenTree(client, 'en', catalogue))
      expect(view.container.querySelector('[data-sara-chat-message]')).toBe(row)
      expect(view.container.querySelector('[data-sara-chat-pane="state"]')).toBeNull()
      expect(field).toHaveValue('A draft')
      expect(field.closest('[data-delivery-waiting]')).toBeNull()
      expect(screen.getByText(LINE).closest('[data-sara-chat-pane="composer"]')).not.toBeNull()

      Object.assign(transport, { isError: false, error: null, threadDetailError: null })
      view.rerender(screenTree(client, 'en', catalogue))
      expect(screen.queryByText(LINE)).toBeNull()
      expect(view.container.querySelector('[data-sara-chat-message]')).toBe(row)
    }
  )

  it('reads again every 30 seconds while the line stands and the page is seen, until a read succeeds', () => {
    vi.useFakeTimers()
    const visibility = vi.spyOn(document, 'visibilityState', 'get')
    try {
      const client = makeQueryClient()
      Object.assign(transport, { isError: true, error: unavailable() })
      const view = renderScreen(client, 'en', catalogue)
      act(() => { vi.advanceTimersByTime(29_000) })
      expect(transport.refetch).not.toHaveBeenCalled()
      act(() => { vi.advanceTimersByTime(31_000) })
      expect(transport.refetch).toHaveBeenCalledTimes(2)

      visibility.mockReturnValue('hidden')
      act(() => { vi.advanceTimersByTime(90_000) })
      expect(transport.refetch).toHaveBeenCalledTimes(2)

      visibility.mockReturnValue('visible')
      Object.assign(transport, { isError: false, error: null })
      view.rerender(screenTree(client, 'en', catalogue))
      act(() => { vi.advanceTimersByTime(90_000) })
      expect(transport.refetch).toHaveBeenCalledTimes(2)
      expect(screen.queryByText(LINE)).toBeNull()
    } finally {
      visibility.mockRestore()
      vi.useRealTimers()
    }
  })

  const variants = (variant: 'chat' | 'companion') =>
    variant === 'companion' ? { variant, fixedThreadId: 'thread-1' } : {}
  const boxes = () => document.querySelectorAll('[data-sara-chat-pane="state"]')
  const leadIn = () => document.querySelector('[data-sara-chat-lead-in]')
  const inInput = async (text: string) => expect(
    (await screen.findByText(text, {}, { timeout: 9_000 })).closest('[data-sara-chat-pane="composer"]')
  ).not.toBeNull()

  it.each(['chat', 'companion'] as const)(
    'says in the input that the answer broke off, and joins the same run again from there: %s', async (variant) => {
      type Stream = { resume_active_run?: boolean; onError?: (error: string, context: unknown) => void }
      const streams: Stream[] = []
      transport.stream.mockImplementation(async (options: Stream) => {
        streams.push(options)
        return () => undefined
      })
      // Only a question Core has accepted, by its real id, has an answer that can break off.
      transport.createMessage.mockResolvedValue(messageRow({
        id: '00000000-0000-4000-8000-000000000001', role: 'user', content: 'What is open?', sources: [],
      }))
      renderScreen(makeQueryClient(), 'en', catalogue, variants(variant))
      typeAndSend('What is open?')
      await waitFor(() => expect(transport.createMessage).toHaveBeenCalledTimes(1), { timeout: 9_000 })
      await act(async () => {
        streams[0]!.onError?.('provider said no', { source: 'backend', code: 'CHAT_PROVIDER_STREAM_FAILED', retryable: true })
      })

      await inInput('The AI provider ended the reply before it was finished. What arrived so far is kept.')
      expect(boxes()).toHaveLength(0)
      // Red: she works on nothing until the reader asks for it.
      expect(leadIn()).toBeNull()
      fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
      await waitFor(() => expect(streams).toHaveLength(2))
      expect(leadIn()).not.toBeNull()
      expect(streams[1]!.resume_active_run).toBe(true)
      expect(transport.createMessage).toHaveBeenCalledTimes(1)
      expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull()
    }, 20_000)

  it('says in amber and without a button that the app reconnects by itself, until the stream stands', async () => {
    type Stream = { onReconnect?: () => void; onConnected?: () => void }
    let stream: Stream = {}
    transport.stream.mockImplementation(async (options: Stream) => {
      stream = options
      return new Promise(() => undefined)
    })
    renderScreen(makeQueryClient(), 'en', catalogue)
    typeAndSend('What is open?')
    await waitFor(() => expect(transport.createMessage).toHaveBeenCalledTimes(1), { timeout: 9_000 })
    const sentence = 'The connection was interrupted. The request status is unconfirmed.'
    act(() => { stream.onReconnect?.() })
    expect(screen.queryByText(sentence)).toBeNull()
    act(() => { stream.onReconnect?.() })
    await inInput(sentence)
    expect(screen.getByText(sentence).closest('[data-kind]')).toHaveAttribute('data-kind', 'warning')
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull()
    expect(boxes()).toHaveLength(0)
    // Amber: it goes on by itself, and so does the row that waits.
    expect(leadIn()).not.toBeNull()
    act(() => { stream.onConnected?.() })
    expect(screen.queryByText(sentence)).toBeNull()
  }, 20_000)

  it.each(['chat', 'companion'] as const)(
    'says once in the input that a message was not sent, whether or not it can be sent again: %s', async (variant) => {
      transport.stream.mockImplementation(async (options: { onError?: (error: string, context: unknown) => void }) => {
        options.onError?.('no', { source: 'http', httpStatus: 413, code: 'CHAT_PAYLOAD_TOO_LARGE', retryable: false })
        return () => undefined
      })
      transport.createMessage.mockRejectedValue(new ChatApiRequestError('Too large', 413, {
        error: { code: 'CHAT_PAYLOAD_TOO_LARGE', message: 'Too large', retryable: false },
      }))
      const view = renderScreen(makeQueryClient(), 'en', catalogue, variants(variant))
      typeAndSend('A very long message')

      await inInput('The message is larger than chat accepts. Nothing was sent.')
      expect(screen.getAllByText('The message is larger than chat accepts. Nothing was sent.')).toHaveLength(1)
      expect(boxes()).toHaveLength(0)
      expect(view.container.querySelector('textarea')).toHaveValue('A very long message')
    }, 20_000)

  it('keeps the block above the input for what leads to the settings, and no line beside it', async () => {
    transport.createMessage.mockRejectedValue(new ChatApiRequestError('No model', 409, {
      error: { code: 'CHAT_RUNTIME_MODEL_NOT_CONFIGURED', message: 'No model', retryable: false },
    }))
    renderScreen(makeQueryClient(), 'en', catalogue)
    typeAndSend('Hello')
    await waitFor(() => expect(boxes()).toHaveLength(1), { timeout: 9_000 })
    expect(document.querySelector('[data-kind][role="status"]')).toBeNull()
  }, 20_000)

  it.each(['chat', 'companion'] as const)('takes the conversation away at once when access is lost: %s', (variant) => {
    const props = variant === 'companion' ? { variant, fixedThreadId: 'thread-1' } : {}
    const client = makeQueryClient()
    const view = renderScreen(client, 'en', catalogue, props)
    expect(view.container.querySelector('[data-sara-chat-message]')).not.toBeNull()

    Object.assign(transport, { isError: true, error: new ChatApiRequestError('Forbidden', 403, null) })
    view.rerender(screenTree(client, 'en', catalogue, props))
    expect(view.container.querySelector('[data-sara-chat-message]')).toBeNull()
    expect(screen.queryByText(LINE)).toBeNull()

    Object.assign(transport, { isError: false, error: null })
    transport.threadDetailError = new ChatApiRequestError('Forbidden', 403, null)
    view.rerender(screenTree(client, 'en', catalogue, props))
    expect(view.container.querySelector('[data-sara-chat-message]')).toBeNull()
  })

  it('shows one line at a time, and a failed send goes first', async () => {
    // 502 to 504 wait and go out by themselves; a fault is tried once more and then has failed.
    transport.createMessage.mockRejectedValue(new ChatApiRequestError('Unavailable', 500, {
      error: { code: 'CHAT_UNAVAILABLE', message: 'Unavailable', retryable: true },
    }))
    Object.assign(transport, { isError: true, error: unavailable() })
    renderScreen(makeQueryClient(), 'en', catalogue)
    expect(screen.getByText(LINE)).toBeInTheDocument()

    typeAndSend('Not going out')
    expect(await screen.findByText('Not sent. SARA is not reachable right now.', {}, { timeout: 9_000 })).toBeInTheDocument()
    expect(screen.queryByText(LINE)).toBeNull()
  }, 15_000)
})

/* -------------------------------------------------------------------------------------------- */
/* The Start handoff — /chat?prompt=… (6A OD-4)                                                   */
/* -------------------------------------------------------------------------------------------- */

describe('the Start handoff', () => {
  /** Puts a URL in the address bar, which is what the screen strips the parameter out of. */
  function visit(search: string): void {
    transport.search = search
    window.history.replaceState(null, '', `/chat?${search}`)
  }

  it('inserts the draft, sends nothing, and takes the parameter out of the address', () => {
    visit(`conversation=thread-1&prompt=${encodeURIComponent('What did the night do?')}`)

    renderScreen()

    expect((document.querySelector('textarea') as HTMLTextAreaElement).value).toBe(
      'What did the night do?'
    )
    /* Insert-only, exactly as a starter is: a prompt the reader has not yet seen in the field must
       not become a turn. */
    expect(transport.createMessage).not.toHaveBeenCalled()
    expect(transport.stream).not.toHaveBeenCalled()

    /* Stripped, so a reload does not re-insert a prompt the reader has already dealt with — and
       the conversation stays in the address, because that is the canonical URL (D-8). */
    const params = new URLSearchParams(window.location.search)
    expect(params.get('prompt')).toBeNull()
    expect(params.get('conversation')).toBe('thread-1')
  })

  it('sends the handoff at once when the submit marker is present', async () => {
    visit(`conversation=thread-1&prompt=${encodeURIComponent('What did the night do?')}&submit=1`)

    renderScreen()

    await waitFor(() => expect(transport.stream).toHaveBeenCalled(), { timeout: 10_000 })

    expect(transport.createMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        threadId: 'thread-1',
        data: { content: 'What did the night do?' },
      })
    )
    /* The field is cleared, exactly as pressing the composer's own send does — a handed-off
       question that was auto-started must not also sit behind it as a leftover draft. */
    expect((document.querySelector('textarea') as HTMLTextAreaElement).value).toBe('')

    /* Both parameters are stripped, so a reload does not repeat the send — and the conversation
       stays in the address, because that is the canonical URL (D-8). */
    const params = new URLSearchParams(window.location.search)
    expect(params.get('prompt')).toBeNull()
    expect(params.get('submit')).toBeNull()
    expect(params.get('conversation')).toBe('thread-1')
  }, 30_000)

  it('leaves the address and the field alone when no draft was handed over', () => {
    visit('conversation=thread-1')

    renderScreen()

    expect((document.querySelector('textarea') as HTMLTextAreaElement).value).toBe('')
    expect(window.location.search).toBe('?conversation=thread-1')
  })

  it('ignores a parameter that carries nothing but whitespace', () => {
    visit(`conversation=thread-1&prompt=${encodeURIComponent('   ')}`)

    renderScreen()

    expect((document.querySelector('textarea') as HTMLTextAreaElement).value).toBe('')
    expect(transport.stream).not.toHaveBeenCalled()
  })
})


describe('Proactive fixed conversation', () => {
  it('keeps the actual composer visible but refuses sends until Proactive setup is ready', async () => {
    const client = makeQueryClient()
    const view = renderScreen(client, 'en', MESSAGES, { variant: 'proactive', fixedThreadId: 'thread-1', proactiveSendDisabled: true })
    const field = typeAndSend('Draft before setup')
    expect(field).toBeVisible()
    expect(field).toHaveValue('Draft before setup')
    expect(document.querySelector('button[data-mode="send"]')).toBeDisabled()
    expect(transport.createMessage).not.toHaveBeenCalled()
    expect(transport.createThread).not.toHaveBeenCalled()
    view.rerender(screenTree(client, 'en', MESSAGES, { variant: 'proactive', fixedThreadId: 'thread-1', proactiveSendDisabled: false }))
    expect(document.querySelector('button[data-mode="send"]')).toBeEnabled()
    expect(field).toHaveValue('Draft before setup')
    fireEvent.keyDown(field, { key: 'Enter' })
    await waitFor(() => expect(transport.createMessage).toHaveBeenCalledWith(expect.objectContaining({ threadId: 'thread-1', data: expect.objectContaining({ content: 'Draft before setup' }) })))
  })

  it('refuses sends and attachments when a fixed binding is missing', async () => {
    renderScreen(makeQueryClient(), 'en', MESSAGES, { variant: 'proactive', fixedThreadId: '' })
    typeAndSend('Do not create another conversation')
    fireEvent.change(document.querySelector('input[type="file"]')!, {
      target: { files: [new File(['content'], 'notes.txt', { type: 'text/plain' })] },
    })
    await act(async () => { await Promise.resolve() })
    expect(transport.createThread).not.toHaveBeenCalled()
    expect(transport.createMessage).not.toHaveBeenCalled()
  })

  it('ignores URL thread and prompt handoffs and sends to the server-bound thread', async () => {
    transport.search = 'conversation=foreign-thread&prompt=Untrusted+handoff&submit=1'
    renderScreen(makeQueryClient(), 'en', MESSAGES, { variant: 'proactive', fixedThreadId: 'thread-1' })
    expect(transport.createMessage).not.toHaveBeenCalled()
    const trigger = screen.queryByRole('button', { name: 'Message actions' })
    if (trigger) {
      const menu = openMessageActions()
      for (const name of ['Branch', 'Delete', 'Hide from SARA']) {
        expect(menu.queryByRole('menuitem', { name })).not.toBeInTheDocument()
      }
      fireEvent.keyDown(trigger, { key: 'Escape' })
    }
    typeAndSend('Continue in the fixed session')
    await waitFor(() => expect(transport.createMessage).toHaveBeenCalledWith(expect.objectContaining({ threadId: 'thread-1', data: expect.objectContaining({ content: 'Continue in the fixed session' }) })))
    expect(transport.createThread).not.toHaveBeenCalled()
    expect(transport.routerReplace).not.toHaveBeenCalled()
  })

  it('does not create a thread before the fixed thread has been authorized', () => {
    transport.threadDetailAvailable = false
    renderScreen(makeQueryClient(), 'en', MESSAGES, { variant: 'proactive', fixedThreadId: 'thread-1' })
    typeAndSend('Keep this draft until authority resolves')
    expect(transport.createThread).not.toHaveBeenCalled()
    expect(transport.createMessage).not.toHaveBeenCalled()
  })
})

describe('Companion fixed conversation', () => {
  it('uses its own thread, leaves route and activity alone and waits for the page notice before sending', async () => {
    transport.search = 'conversation=foreign-thread&prompt=Ignore&submit=1'
    let release!: () => void
    const beforeSend = vi.fn(() => new Promise<void>(resolve => { release = resolve }))
    const destination = vi.spyOn(activityDestination, 'useActivityDestination')
    renderScreen(makeQueryClient(), 'en', MESSAGES, { variant: 'companion', fixedThreadId: 'thread-1', beforeSend })
    expect(destination).toHaveBeenLastCalledWith(null)
    typeAndSend('Who is on this page?')
    await waitFor(() => expect(beforeSend).toHaveBeenCalledOnce())
    expect(transport.createMessage).not.toHaveBeenCalled()
    await act(async () => release())
    await waitFor(() => expect(transport.createMessage).toHaveBeenCalledWith(expect.objectContaining({
      threadId: 'thread-1', data: expect.objectContaining({ content: 'Who is on this page?' }),
    })))
    expect(transport.createThread).not.toHaveBeenCalled()
    expect(transport.routerReplace).not.toHaveBeenCalled()
    destination.mockRestore()
  })

  it('still sends when the optional context request fails', async () => {
    renderScreen(makeQueryClient(), 'en', MESSAGES, { variant: 'companion', fixedThreadId: 'thread-1',
      beforeSend: async () => { throw new Error('offline context') } })
    typeAndSend('Please continue')
    await waitFor(() => expect(transport.createMessage).toHaveBeenCalled())
  })

  it('stops waiting for context after 1.5 seconds and sends without an inline failure', async () => {
    let signal: AbortSignal | undefined
    renderScreen(makeQueryClient(), 'en', MESSAGES, { variant: 'companion', fixedThreadId: 'thread-1',
      beforeSend: abort => { signal = abort; return new Promise(() => {}) } })
    typeAndSend('Context may be slow')
    await waitFor(() => expect(transport.createMessage).toHaveBeenCalled(), { timeout: 2500 })
    expect(signal?.aborted).toBe(true)
    expect(document.querySelector('[data-sara-chat-pane="state"]')).toBeNull()
  })
})

describe('5.61 cold-route snapshot composition', () => {
 it.each(['user-a', 'user-b'])('paints only the exact scoped finished snapshot before authority: %s', userId => {
  clearChatSnapshot()
  const cached = messageRow({id:'snapshot-message',thread_id:'thread-1',role:'assistant',content:'TEST scoped snapshot before authority',attachments:[],sources:null})
  expect(saveChatSnapshot({userId:'user-a',tenantId:'tenant-new',threadId:'thread-1'}, {
   messages:[cached],updatedAt:'2026-11-05T00:00:00Z',isComplete:true,generation:getChatSnapshotGeneration(),
  })).toBe(true)
  transport.messages=[]
  transport.threadsFetching=true
  transport.threadDetailAvailable=false
  const user={id:userId,app_metadata:{tenant_id:'tenant-new'},user_metadata:{}}
  transport.user=user
  const auth:any={user,session:{user},loading:false}
  const view=render(<AuthContext.Provider value={auth}>{screenTree()}</AuthContext.Provider>)
  expect(view.container.querySelector('[data-sara-chat-pane="entry"]')).toBeNull()
  expect(view.container.querySelector('[data-state-kind="loading"]')).toBeNull()
  if(userId==='user-a') expect(screen.getByText('TEST scoped snapshot before authority')).toBeVisible()
  else expect(screen.queryByText('TEST scoped snapshot before authority')).toBeNull()
  view.unmount();clearChatSnapshot()
 })
})

describe('cold chat open', () => {
  const question = '00000000-0000-4000-8000-000000000101'
  const second = '00000000-0000-4000-8000-000000000102'
  const scope = { tenant_id: 'tenant-new', thread_id: 'thread-1', chat_turn_id: 'turn-1',
    user_message_id: question, session_id: 'session', run_id: 'run' }
  const turn = { user_message_id: question, status: 'running', final_message_id: null }
  const active = { id: 'thread-1', tenant_id: scope.tenant_id, agent_status: 'processing' as const, turn }
  const catalogue = mergeCatalogues(MESSAGES, { chat: chatMessagesEn })
  const stream = () => transport.stream.mock.calls[0]?.[0] as import('@/lib/chat-queries').StreamChatOptions
  const stage = () => document.querySelector('[data-chat-wait-stage]')
  const asked = (overrides = {}) => messageRow({ id: question, role: 'user', sources: [],
    created_at: new Date(Date.now() - 125_000).toISOString(), content: 'What is open?', ...overrides })

  // jsdom does not implement the media playback promise used by StagePortrait.
  beforeEach(() => {
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined)
    return () => { play.mockRestore() }
  })

  beforeEach(() => {
    transport.user = { id: 'actor-1' }
    transport.threads = [active]
    transport.messages = [asked()]
    transport.stream.mockImplementation(async () => () => undefined)
  })

  it('resumes thinking at the original time, keeps the second question queued and attaches once on pageshow', async () => {
    const waiting = { ...active, waiting_turns: [{ id: 'queued', user_message_id: second, created_at: new Date().toISOString() }] }
    transport.threads = [waiting]
    transport.messages.push(asked({ id: second, content: 'And tomorrow?' }))
    const client = makeQueryClient()
    const view = renderScreen(client, 'en', catalogue)
    await waitFor(() => expect(transport.stream).toHaveBeenCalledOnce())
    expect(stream()).toMatchObject({ threadId: 'thread-1', message_id: question, messages: [], resume_active_run: true })
    expect(transport.createMessage).not.toHaveBeenCalled()
    await waitFor(() => expect(stage()?.querySelector('[data-place="right"]')).toBeTruthy())
    expect(stage()?.querySelector('[role="timer"]')).toHaveTextContent(/^2:/)
    act(() => { window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })) })
    transport.threads = [{ ...waiting, turn: { ...turn } }]
    view.rerender(screenTree(client, 'en', catalogue))
    await act(async () => {})
    expect(transport.stream).toHaveBeenCalledOnce()
  })

  it('shows both replayed reads, then the saved answer without another request', async () => {
    transport.stream.mockImplementation(async options => {
      for (const [index, area] of ['note', 'task'].entries()) options.onWorkingState({
        ...scope, tool_name: 'workspace_read', phase: 'started', step_index: 0, presentation_scope: 'primary',
        params: { read_number: String(index + 1), workspace_read_key: `chat.workspaceRead.${area}.list` },
      })
      return () => undefined
    })
    renderScreen(makeQueryClient(), 'en', catalogue)
    await waitFor(() => expect(transport.stream).toHaveBeenCalledOnce())
    await waitFor(() => expect(stage()?.querySelector('[data-place="upper"]')).toHaveAttribute('data-chat-wait-kind', 'note'))
    await waitFor(() => expect(stage()?.querySelector('[data-place="lower"]')).toHaveAttribute('data-chat-wait-kind', 'task'),
      { timeout: 5000 })
    const answer = messageRow({ id: 'answer', content: 'Your two tasks.', sources: [],
      chat_turn_user_message_id: question, chat_turn_id: scope.chat_turn_id })
    transport.messages.push(answer)
    await act(async () => { stream().onPersistedMessage?.(answer as never, { ...scope, terminal: true } as never) })
    await waitFor(() => expect(document.body).toHaveTextContent('Your two tasks.'))
    expect(document.querySelector('[data-place]')).toBeNull()
    expect(transport.stream).toHaveBeenCalledOnce()
  }, 15000)

  it('accepts a prefix replay while writing and does not duplicate its overlapping continuation', async () => {
    transport.stream.mockImplementation(async options => {
      const prefix = { ...scope, offset: 0, stream_id: 'reply' }
      options.onReplyDelta({ ...prefix, content: 'Already written' })
      options.onReplyDelta({ ...prefix, content: 'Already written text.' })
      return () => undefined
    })
    renderScreen(makeQueryClient(), 'en', catalogue)
    await waitFor(() => expect(document.body).toHaveTextContent('Already written text.'))
    expect(document.body.textContent?.match(/Already written/g)).toHaveLength(1)
    expect(stage()).toBeNull()
  })

  it('releases the stage when the turn ends during attach and never reattaches to stale status', async () => {
    const client = makeQueryClient()
    const view = renderScreen(client, 'en', catalogue)
    await waitFor(() => expect(transport.stream).toHaveBeenCalledOnce())
    transport.threads = [{ ...active, agent_status: 'idle', turn: { ...turn, status: 'cancelled' } }]
    view.rerender(screenTree(client, 'en', catalogue))
    transport.threads = [active]
    view.rerender(screenTree(client, 'en', catalogue))
    await act(async () => {})
    expect(document.querySelector('[data-sara-chat-lead-in]')).toBeNull()
    expect(transport.stream).toHaveBeenCalledOnce()
  })

  it.each(['idle', 'another member', 'stopped', 'answered'])('does not attach for %s', async state => {
    if (state === 'idle') transport.threads = [{ ...active, agent_status: 'idle' }]
    if (state === 'another member') transport.threads = [{ ...active, turn: undefined }]
    if (state === 'stopped') transport.messages.push(messageRow({ id: 'stop', role: 'system',
      semantic_type: 'system_notice', message_key: 'chat.runtime.stopped', content: null }))
    if (state === 'answered') transport.messages.push(messageRow({ id: 'answer', chat_turn_user_message_id: question }))
    renderScreen(makeQueryClient(), 'en', catalogue)
    await act(async () => {})
    expect(transport.stream).not.toHaveBeenCalled()
    expect(stage()).toBeNull()
  })

  it('observes a feedback turn once without exposing the hidden feedback question', async () => {
    transport.messages = [messageRow(), asked({ message_key: 'chat.owner_feedback', content: 'Hidden rating' })]
    renderScreen(makeQueryClient(), 'en', catalogue)
    await waitFor(() => expect(transport.stream).toHaveBeenCalledOnce())
    expect(stream()).toMatchObject({ message_id: question, resume_active_run: true })
    expect(document.body).not.toHaveTextContent('Hidden rating')
  })

  it('posts a follow-up immediately and keeps the observed prefix until the saved answer arrives', async () => {
    const client = makeQueryClient()
    const saved = asked({ id: second, content: 'And tomorrow?' })
    transport.createMessage.mockResolvedValue(saved)
    const close = vi.fn()
    transport.stream.mockImplementationOnce(async options => {
      options.onReplyDelta({ ...scope, stream_id: 'reply', offset: 0, content: 'First public prefix' })
      return close
    })
    renderScreen(client, 'en', catalogue)
    await waitFor(() => expect(document.body).toHaveTextContent('First public prefix'))
    const previous = stream()
    typeAndSend('And tomorrow?')
    await waitFor(() => expect(transport.createMessage).toHaveBeenCalledOnce())
    await waitFor(() => expect(transport.stream).toHaveBeenCalledTimes(2))
    expect(close).toHaveBeenCalledOnce()
    expect(lastStreamRequest().resume_active_run).not.toBe(true)
    expect(previous.onReplyDelta?.({ ...scope, stream_id: 'reply', offset: 0, content: 'Late' })).toBe(false)
    expect(document.body).toHaveTextContent('First public prefix')
    const answer = messageRow({ id: 'answer', content: 'First saved answer', sources: [],
      chat_turn_user_message_id: question, chat_turn_id: scope.chat_turn_id })
    await act(async () => { client.setQueryData(chatQueryKeys.messages('thread-1'), [asked(), saved, answer]) })
    await waitFor(() => expect(document.body).toHaveTextContent('First saved answer'))
    expect(document.body).not.toHaveTextContent('First public prefix')
    expect(transport.cancelActiveRun).not.toHaveBeenCalled()
  })

  it('attaches through a persisted understanding of the same question', async () => {
    transport.messages.push(messageRow({ id: 'understood', semantic_type: 'understanding',
      content: 'I will check.', sources: [], chat_turn_user_message_id: question }))
    renderScreen(makeQueryClient(), 'en', catalogue)
    await waitFor(() => expect(transport.stream).toHaveBeenCalledOnce())
    expect(stream().message_id).toBe(question)
    await waitFor(() => expect(stage()).not.toBeNull())
  })

  it('anchors the second running question before a later answer to the first', async () => {
    const ago = (seconds: number) => new Date(Date.now() - seconds * 1000).toISOString()
    transport.messages = [asked({ created_at: ago(210) }), asked({ id: second, created_at: ago(125), content: 'And tomorrow?' }),
      messageRow({ id: 'first-answer', content: 'First saved answer', sources: [],
        chat_turn_user_message_id: question, created_at: ago(50) })]
    transport.threads = [{ ...active, turn: { ...turn, user_message_id: second } }]
    renderScreen(makeQueryClient(), 'en', catalogue)
    await waitFor(() => expect(transport.stream).toHaveBeenCalledOnce())
    expect(stream().message_id).toBe(second)
    await waitFor(() => expect(stage()?.querySelector('[role="timer"]')).toHaveTextContent(/^2:/))
    expect(document.body).toHaveTextContent('First saved answer')
  })

  it('leaves a normal send in charge when its thread detail arrives', async () => {
    transport.threads = [{ ...active, agent_status: 'idle', turn: undefined }]
    transport.messages = [messageRow()]
    transport.createMessage.mockResolvedValue(asked())
    const client = makeQueryClient()
    const view = renderScreen(client, 'en', catalogue)
    typeAndSend('What is open?')
    await waitFor(() => expect(transport.stream).toHaveBeenCalledOnce())
    transport.threads = [active]
    view.rerender(screenTree(client, 'en', catalogue))
    await act(async () => {})
    expect(stream().resume_active_run).not.toBe(true)
    expect(transport.stream).toHaveBeenCalledOnce()
  })
})
