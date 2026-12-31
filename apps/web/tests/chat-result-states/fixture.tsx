import { useState } from 'react'
import { createRoot } from 'react-dom/client'
import { NextIntlClientProvider } from 'next-intl'

import '../../src/assets/fonts/fonts.css'
import '../../src/app/globals.css'
import '../../src/design-system/tokens/index.css'
import '../../src/design-system/adapters/chat-motion/index.css'
import chat from '../../messages/en/chat.json'
import errors from '../../messages/en/errors.json'
import status from '../../messages/en/status.json'
import { Composer } from '../../src/features/chat/panes/composer/Composer'
import { MessageTurn } from '../../src/features/chat/panes/conversation/MessageTurn'
import { WorkTimeline } from '../../src/features/chat/panes/conversation/WorkTimeline'
import type { ChatMessageView, ChatSourceView } from '../../src/features/chat/model/read-model'
import type { ChatRuntimeEventView } from '../../src/features/chat/model/runtime-event'
import { Dossier } from '../../src/features/chat/panes/sources/Dossier'
import type { DossierView } from '../../src/features/chat/panes/sources/dossier-model'
import {
  CHAT_STATE_KINDS,
  ChatStateNotice,
  type ChatStateKind,
} from '../../src/features/chat/panes/states/ChatStateNotice'

type FixtureState =
  | ChatStateKind
  | 'runtime-live'
  | 'runtime-stalled'
  | 'runtime-terminal'
  | 'result'
  | 'cancellable'
  | 'deliberate-overflow'

const STATE_MESSAGE: Record<ChatStateKind, string> = {
  loading: 'chat.states.loadingConversation',
  empty: 'chat.states.empty',
  partial: 'chat.states.partial',
  forbidden: 'chat.states.forbidden',
  error: 'errors.CHAT_STREAM_INTERRUPTED',
  offline: 'chat.states.offline',
  stalled: 'chat.states.stalled',
}

const SOURCE: ChatSourceView = {
  id: 'source-1',
  ordinal: 1,
  title: 'Customer request with a deliberately long but wrappable title',
  url: null,
  kind: 'email',
  purpose: 'source',
  entityType: null,
  entityId: null,
  excerpt: 'The source detail stays collapsed until its disclosure is deliberately opened.',
}

const MESSAGE: ChatMessageView = {
  id: 'message-1',
  threadId: 'thread-1',
  role: 'assistant',
  content: 'A source-linked result.',
  semanticType: 'plain',
  messageKey: null,
  messageParams: {},
  supersededByMessageId: null,
  isSuperseded: false,
  createdAt: '2026-09-06T00:00:00.000Z',
  sources: [SOURCE],
}

const DOSSIER: DossierView = {
  id: 'dossier-1',
  title: 'A bounded result whose words wrap without pushing the conversation sideways',
  summary:
    'The current dossier component carries facts, evidence, explicit limitations, and source references inside the reading measure.',
  facts: [
    {
      id: 'fact-1',
      label: 'Measured outcome',
      value: 'A deliberately-long-unbroken-result-identifier-that-must-stay-inside-the-card',
      source: { sourceId: SOURCE.id, ordinal: SOURCE.ordinal },
    },
  ],
  evidence: [
    {
      id: 'evidence-1',
      claim: 'The result stays tied to its evidence.',
      quote: 'The fixture uses the current result card, not the deleted Agent Box.',
      attribution: 'Current chat projection',
      source: { sourceId: SOURCE.id, ordinal: SOURCE.ordinal },
    },
  ],
  coverage: { status: 'partial', sourceCount: 1, gapCount: 1 },
  gaps: [
    {
      id: 'gap-1',
      missing: 'Archive mailbox evidence with a long explanation that must wrap on a 320px phone',
      needed: 'Permission to read the archive mailbox',
    },
  ],
  byline: 'Completed 6 September 2026',
}

const actions = {
  onCopyMessage: null,
  onCopyTranscript: null,
  onFork: null,
  onToggleContext: null,
  onDelete: null,
}

function runtimeEvent(phase: 'running' | 'completed'): ChatRuntimeEventView {
  const terminal = phase === 'completed'
  return {
    sequence: 1,
    statusKey: terminal ? 'completed' : 'running',
    statusTranslationKey: terminal ? 'status.completed' : 'status.running',
    statusTone: terminal ? 'success' : 'progress',
    phase,
    state: terminal ? 'completed' : 'working_state',
    liveness: terminal ? 'terminal' : 'healthy',
    presentationScope: 'primary',
    retryable: false,
    errorCode: null,
    errorMessageKey: null,
    params: { scope: 'source-linked records' },
    occurredAt: '2026-09-06T00:00:00.000Z',
    detail: 'Bounded runtime detail for the collapsed support disclosure.',
    toolName: 'connected_system_read',
    progressKey: null,
  }
}

function RuntimeState({
  state,
}: {
  state: 'runtime-live' | 'runtime-stalled' | 'runtime-terminal'
}) {
  const terminal = state === 'runtime-terminal'
  return (
    <WorkTimeline
      activity={terminal ? 'terminal' : state === 'runtime-stalled' ? 'stalled' : 'live'}
      events={[runtimeEvent(terminal ? 'completed' : 'running')]}
      onRetry={null}
      disclosureResetKey={state}
    />
  )
}

function ResultState() {
  return (
    <div data-result-state="complete-partial-coverage">
      <MessageTurn
        message={MESSAGE}
        isSourceTurnActive={false}
        onSelectMessageSources={() => undefined}
        onOpenSourcePeek={() => undefined}
        actions={actions}
      >
        A source-linked answer whose details remain closed on first paint.
      </MessageTurn>
      <Dossier
        dossier={DOSSIER}
        onOpenSource={() => undefined}
        onRetryGaps={() => undefined}
        onExportPdf={null}
        onExportMarkdown={null}
      />
    </div>
  )
}

function CancellableState() {
  const persistedStopped = window.localStorage.getItem('m12-result-state') === 'stopped'
  const [stopped, setStopped] = useState(persistedStopped)
  const [draft, setDraft] = useState('')
  if (stopped) {
    return <ChatStateNotice kind="empty" messageKey="chat.runtime.stopped" />
  }
  return (
    <div data-runtime-state="cancellable">
      <ChatStateNotice kind="loading" messageKey="chat.states.loadingConversation" />
      <Composer
        stage="working"
        value={draft}
        onChange={setDraft}
        onSubmit={() => undefined}
        onInsert={setDraft}
        onFocusChange={() => undefined}
        onOpenPalette={() => undefined}
        onCancelRun={() => {
          window.localStorage.setItem('m12-result-state', 'stopped')
          setStopped(true)
        }}
        footerNotice={{
          kind: 'agentStatus',
          statusTranslationKey: 'status.running',
          tone: 'progress',
        }}
        showVocabulary={false}
        enginePresetKey={null}
        enginePresetModelCode={null}
        isOffline={false}
      />
    </div>
  )
}

function Fixture() {
  const requested = new URLSearchParams(window.location.search).get('state')
  const state: FixtureState =
    requested &&
    [
      ...CHAT_STATE_KINDS,
      'runtime-live',
      'runtime-stalled',
      'runtime-terminal',
      'result',
      'cancellable',
      'deliberate-overflow',
    ].includes(requested)
      ? (requested as FixtureState)
      : 'result'

  return (
    <NextIntlClientProvider
      locale="en"
      messages={{ chat, errors, status }}
      timeZone="Europe/Vienna"
    >
      <main
        data-fixture-state={state}
        data-testid="fixture-root"
        style={{ minHeight: '100vh', overflowX: 'clip', padding: '16px', background: '#f7f5f2' }}
      >
        <div style={{ width: '100%', maxWidth: '640px', margin: '0 auto' }}>
          {CHAT_STATE_KINDS.includes(state as ChatStateKind) ? (
            <ChatStateNotice
              kind={state as ChatStateKind}
              messageKey={STATE_MESSAGE[state as ChatStateKind]}
              params={state === 'partial' ? { missing: 'the archive mailbox evidence' } : undefined}
              action={
                state === 'error'
                  ? { labelKey: 'chat.actions.retry', onAction: () => undefined }
                  : null
              }
              traceId={state === 'error' ? 'trace-safe-redacted-boundary' : null}
              isSlow={state === 'loading'}
            />
          ) : null}
          {state === 'result' ? <ResultState /> : null}
          {state === 'runtime-live' ||
          state === 'runtime-stalled' ||
          state === 'runtime-terminal' ? (
            <RuntimeState state={state} />
          ) : null}
          {state === 'cancellable' ? <CancellableState /> : null}
          {state === 'deliberate-overflow' ? (
            <div data-seeded-overflow="true" style={{ width: 'calc(100vw + 80px)', height: 40 }}>
              Positive control
            </div>
          ) : null}
        </div>
      </main>
    </NextIntlClientProvider>
  )
}

createRoot(document.getElementById('root')!).render(<Fixture />)
