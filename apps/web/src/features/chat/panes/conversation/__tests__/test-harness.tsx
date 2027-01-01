/**
 * Shared harness for the conversation pane's component tests.
 *
 * Only two things are faked: the transport-shaped rows the read model maps, and the catalogue the
 * i18n layer reads. Everything else — the semantic registry, the runtime-event model, the supersede
 * resolver, the design-system primitives — is the real implementation, because a hand-built double
 * of those is exactly how a rule drifts out of the product without a test noticing.
 */

import type { ComponentProps, ReactElement } from 'react'
import { fireEvent, render, screen, within, type RenderResult } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { NextIntlClientProvider } from 'next-intl'
import errorMessages from '../../../../../../messages/en/errors.json'
import chatMessages from '../../../../../../messages/en/chat.json'

import type { ApiErrorParam } from '@sara/contracts'

import { AuthContext } from '@/lib/supabase/auth-context'

import type { ChatMessageView, ChatSourceView } from '../../../model/read-model'
import type { ChatRuntimeEventView } from '../../../model/runtime-event'

/**
 * The chat catalogue the pane needs, plus the two root namespaces the backend addresses directly:
 * `status.*` for the frozen status vocabulary and `chat.runtime.*` for handoff copy.
 *
 * The English text here mirrors what the report asks T5 to add to `messages/{en,de}/chat.json`.
 */
export const testMessages = {
  status: {
    running: 'Running',
    completed: 'Completed',
    completedWithWarnings: 'Completed with warnings',
    failed: 'Failed',
    queued: 'Queued',
    needsInput: 'Needs input',
    cancelled: 'Cancelled',
  },
  /* The two error codes the timeline's failure rows resolve, copied verbatim from
     `messages/en/errors.json` — a paraphrase here would test the paraphrase. */
  errors: {
    ...errorMessages,
    CHAT_STREAM_INTERRUPTED: 'The connection was interrupted. Trying again can help.',
    CHAT_CONNECTION_INTERRUPTED: 'The connection was interrupted. The request status is unconfirmed.',
    CHAT_UNAVAILABLE: 'Chat is unavailable right now. The draft is kept.',
    CHAT_FORBIDDEN: 'This account cannot open this conversation.',
  },
  chat: {
    runtime: {
      capabilityHandoff: 'Starting a capability run for this.',
      evidenceResearchHandoff: 'Starting evidence research for this.',
      stopped: 'Run stopped',
      stoppedInterim: 'Partial result',
      terminalStatus: 'This run ended before an answer was ready.',
    },
    notice: {
      runFailed:
        '{reason, select, provider_timeout {The AI provider did not answer within the time limit. Ask again.} tool_error {A tool failed while this run was working. Ask again. If the same tool keeps failing, name the people, dates, or documents it should use.} cancelled {This run was cancelled before an answer was ready.} worker_failed {This run hit a technical error and could not finish. Ask again.} other {This run ended before an answer was ready. Ask again.}}',
    },
    write: {
      verb: { update: 'Update' },
      consequence: { updateContact: 'The contact record changes for everyone.' },
    },
    router: {
      resembles: 'This resembles {title}.',
      resolved: 'Kept as a separate conversation.',
      keepSeparate: 'Keep separate',
      continueThere: 'Continue there instead',
    },
    states: {
      loadingConversation: 'Loading this conversation',
      stalled: 'No progress reported for a while',
      supportDetail: 'Support detail',
    },
    actions: chatMessages.actions,
    turn: {
      userLabel: 'You',
      agentLabel: 'SARA',
      thinking: chatMessages.turn.thinking,
      thoughts: chatMessages.turn.thoughts,
      closeThoughts: chatMessages.turn.closeThoughts,
      systemLabel: 'System',
      draftLabel: 'SARA is answering',
      leadIn: 'Sending this to SARA…',
      waitingForSara: 'Your message is waiting for SARA.',
      waitingElapsed: '{minutes, plural, =0 {For less than a minute} one {For one minute} other {For # minutes}}',
      withdrawWaiting: 'Withdraw',
      queued: chatMessages.turn.queued,
      queuedFiles: chatMessages.turn.queuedFiles,
      expandMessage: chatMessages.turn.expandMessage,
      collapseMessage: chatMessages.turn.collapseMessage,
      excludedFromContext: chatMessages.turn.excludedFromContext,
      cascade: {
        status: '{status}',
        openDebug: '{status}. Open debug details',
        starting: "Let's get started",
        writing: 'Writing the answer',
      },
    },
    /* AU5 C13-a: the verified-facts injection renders on every SARA turn, including its dark
       states, so every consumer of this harness needs the catalogue entries it addresses. Copied
       from `messages/en/chat.json` -- a paraphrase here would test the paraphrase. */
    gaps: {
      injection: {
        budget: 'Budget for verified facts: {chars, number} characters.',
        cell: 'Cell {cell}, stage {stage}.',
        continuation: 'More verified facts exist than the budget allowed — ask for the rest.',
        decision: 'Rollout decision {revision}.',
        disabled: 'No verified facts were added to this answer.',
        included:
          '{count, plural, =0 {No verified facts were added to this answer.} one {One verified fact was added to this answer.} other {# verified facts were added to this answer.}}',
        includedUnknown: 'Verified facts were added to this answer; how many was not reported.',
        notLoaded: 'Whether verified facts were added was not loaded for this answer.',
        notRecorded: 'The verified-facts step recorded nothing for this answer.',
        omittedItems:
          '{count, plural, one {One entry was} other {# entries were}} left out at the budget cap.',
        omittedUnits: '{count, plural, one {One fact was} other {# facts were}} left out.',
        stage: {
          canary_read: 'canary',
          default: 'on for everyone',
          disabled: 'off',
          fixture_only: 'fixtures only',
          preferred_with_fallback: 'preferred, with fallback',
          retired: 'retired',
          shadow: 'shadow',
          unavailable: 'not available',
        },
        title: 'Verified facts',
      },
    },
    citation: { label: 'Source {ordinal, number}' },
    sources: { trigger: '{count, plural, one {# source} other {# sources}}' },
    scroll: chatMessages.scroll,
    undo: { messageDeleted: 'Message deleted', action: 'Undo' },
    timeline: {
      sourceStep: '{activity} ({source})',
      working: "I’m working on it.",
      label: 'What SARA did',
      debug: {
        errorCode: 'Error code',
        event: 'Runtime event {sequence, number}',
        eventsLabel: 'Runtime events',
        label: 'Debug details',
        occurredAt: 'Occurred at',
        phase: 'Phase',
        progress: 'Progress key',
        runtimeText: 'Runtime output',
        state: 'State',
        status: 'Status key',
        tool: 'Tool',
      },
      step: 'Step {sequence, number}',
      toggleDetail: 'Show what this step covered',
      retryable: 'Trying again can help',
      notRetryable: 'Trying again will not help',
      repeatCount: 'Repeated {count, number} times',
      detail: {
        scope: 'Scope',
        terms: 'Terms',
        ignored: 'Ignored',
        kept: 'Kept',
        files: 'Files',
        dropped: 'Dropped',
        rule: 'Rule',
        complete: 'Complete',
        breaks: 'Breaks',
      },
    },
    tools: {
      chatMessageCreate: 'Writing reply',
      workspaceRead: "I'm reading the information for this.",
      toolBrokerRead: 'Reading workspace data',
      /* Copied verbatim from `messages/en/chat.json`. It is the catalogue string five consecutive
         connector reads used to collapse into, which is what makes it the right fixture for the
         row that now also prints what the runtime said about each of them. */
      uconnectorConnectionAction: 'Working with connection',
    },
    artefact: {
      open: 'Open',
      reopen: 'Reopen',
      openLabel: 'Open {title}',
    },
    run: {
      label: 'Run',
      open: 'Open the run',
      progressLabel: 'Run progress',
      progressStatus: '{percent, number}% done',
      counts:
        '{sources, plural, one {# source} other {# sources}} · {gaps, plural, =0 {no gaps} one {# gap} other {# gaps}}',
      coveragePending: 'Looking for sources · coverage pending',
      noSources: 'No sources found · coverage unknown',
      sourcesCoverageUnknown:
        '{sources, plural, one {# source} other {# sources}} · coverage unknown',
      sourcesPending:
        '{sources, plural, one {# source found so far} other {# sources found so far}} · coverage pending',
      stateNotObserved: 'Not observed',
      research: { label: 'Research' },
      control: {
        label: 'Control',
        cancel: 'Cancel this run',
        cancelPending: 'Sending cancellation request…',
        finish: 'Finish now',
        finishPending: 'Sending finish request…',
        finishRetry: 'Retry finish request',
        finishAcknowledged: 'Finish request acknowledged; research status is shown separately.',
        finishUnknown:
          'Finish request outcome not observed. Retry to safely check the same request.',
        finishStale: 'The run changed before that request. Refreshing its control version.',
        finishRejected: 'The finish request was not accepted. Refresh the run before trying again.',
        inputFormLabel: 'Answer the research question',
        inputLabel: 'Your answer',
        inputSubmit: 'Send answer',
        inputPending: 'Sending answer…',
        inputRetry: 'Retry sending the same answer',
        inputUnknown: 'The answer result was not observed. Retry to safely check the same answer.',
        inputStale:
          'This request changed before the answer was accepted. Refreshing the current request.',
        inputRejected: 'The answer was not accepted. Refresh the run before trying again.',
        inputUnavailable:
          'This run is waiting for input, but its current question is unavailable. Refresh the run.',
        inputVersionUnavailable:
          'The current control version could not be verified. Refresh the run before answering.',
        operationIdLabel: 'Operation ID',
        notObserved: 'No control response observed',
        outcomeUnknown: 'Control outcome not observed; research state may have changed.',
        responseObserved: 'Response observed:',
      },
      delivery: {
        label: 'Delivery',
        pending: 'Final reply pending',
        delivered: 'Final reply delivered',
        not_observed: 'Delivery not observed',
      },
    },
    dossier: {
      lifecycle: {
        label: 'Run states',
        research: 'Research',
        control: 'Control',
        delivery: 'Delivery',
        notObserved: 'Not observed',
      },
    },
    writeProposal: {
      label: 'Proposed change',
      verb: 'Action',
      target: 'Target',
      consequence: 'Effect',
      confirmationRequired: 'Needs your confirmation before it runs',
      confirmationNotRequired: 'Runs without a further confirmation',
      approve: 'Approve',
      decline: 'Decline',
      decided: 'Already answered',
    },
  },
}

/** Wrapped through `wrapper` rather than by nesting, so `rerender` keeps the catalogue in scope. */
export function openMessageActions(
  scope: Pick<typeof screen, 'getByRole'> = screen,
  groupLabel: string = chatMessages.actions.groupLabel,
) {
  const trigger = scope.getByRole('button', { name: groupLabel })
  if (trigger.getAttribute('aria-expanded') !== 'true') fireEvent.keyDown(trigger, { key: 'Enter' })
  return within(screen.getByRole('menu'))
}

export function selectMessageAction(name: string, groupLabel?: string) {
  fireEvent.click(openMessageActions(screen, groupLabel).getByRole('menuitem', { name }))
}

export function renderWithIntl(ui: ReactElement, locale = 'en'): RenderResult {
  return render(ui, {
    wrapper: ({ children }) => (
      <QueryClientProvider client={harnessQueryClient}>
        <AuthContext.Provider value={harnessAuthValue}>
          <NextIntlClientProvider locale={locale} messages={testMessages} timeZone="Europe/Vienna">
            {children}
          </NextIntlClientProvider>
        </AuthContext.Provider>
      </QueryClientProvider>
    ),
  })
}

/** The app shell always carries both providers; a leaf that reads them must not throw here. */
const harnessQueryClient = new QueryClient({
  defaultOptions: { queries: { retry: false, gcTime: Number.POSITIVE_INFINITY } },
})

const harnessAuthValue: ComponentProps<typeof AuthContext.Provider>['value'] = {
  user: null,
  session: null,
  loading: false,
  signIn: async () => {},
  signUp: async () => {},
  signOut: async () => {},
  resetPassword: async () => {},
}

let messageCounter = 0

export function messageView(overrides: Partial<ChatMessageView> = {}): ChatMessageView {
  messageCounter += 1
  return {
    id: `message-${messageCounter}`,
    threadId: 'thread-1',
    role: 'assistant',
    content: 'A stored reply.',
    semanticType: 'plain',
    messageKey: null,
    messageParams: {},
    supersededByMessageId: null,
    isSuperseded: false,
    createdAt: '2026-08-12T17:27:00.000Z',
    sources: [],
    ...overrides,
  }
}

export function sourceView(overrides: Partial<ChatSourceView> = {}): ChatSourceView {
  return {
    id: 'source-1',
    ordinal: 1,
    title: 'Rahmenvertrag 2019',
    url: null,
    kind: null,
    purpose: 'source',
    entityType: null,
    entityId: null,
    excerpt: null,
    ...overrides,
  }
}

export function runtimeEventView(
  overrides: Partial<ChatRuntimeEventView> = {}
): ChatRuntimeEventView {
  return {
    sequence: 1,
    statusKey: 'running',
    statusTranslationKey: 'status.running',
    statusTone: 'progress',
    phase: 'running',
    state: 'working_state',
    liveness: 'healthy',
    presentationScope: 'primary',
    retryable: false,
    errorCode: null,
    errorMessageKey: null,
    params: {} as Record<string, ApiErrorParam>,
    occurredAt: '2026-08-12T17:26:00.000Z',
    detail: null,
    /* Every `working_state` frame carries a `tool_name`; a fixture that leaves both null is a
       payload that named no step at all, which is the timeline's last-resort case. */
    toolName: null,
    progressKey: null,
    ...overrides,
  }
}
