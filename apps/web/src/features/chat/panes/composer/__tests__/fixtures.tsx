/**
 * Test inputs for the composer pane.
 *
 * The catalogue below is the exact set of keys this pane needs. `apps/web/messages/{en,de}/chat.json`
 * has a single writer (T5), so the tests carry the catalogue as an input rather than reaching into
 * the shipped file — which also means these tests pass before and after the keys land, and the two
 * objects here are the request itself.
 *
 * Nothing else is faked: the component, the design-system primitives, the state machines and
 * next-intl are all the real modules.
 */

import { render, type RenderResult } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { NextIntlClientProvider } from 'next-intl'
import type { ReactElement } from 'react'
import { vi } from 'vitest'

import { Composer } from '../Composer'
import type { ComposerPointerKind } from '../composer-keys'
import type { ComposerProps } from '../contract'
import { COARSE_POINTER_QUERY } from '../pointer-kind'

export const EN_COMPOSER_MESSAGES = {
  edge: {
    hide: 'Hide the input',
    show: 'Show the input',
  },
  placeholder: {
    entry: 'Ask anything',
    task: 'Give SARA a task',
  },
  stage: {
    compact: 'Compact',
    half: 'Half',
    large: 'Large',
    full: 'Full screen',
    grip: 'Make the box larger or smaller, now {stage}',
  },
  slash: {
    label: 'Commands',
    empty: 'No command found',
    new: { token: '/new', label: 'New conversation' },
    skill: { token: '/skill', label: 'Use a skill' },
    file: { token: '/file', label: 'Attach from Files' },
    contact: { token: '/contact', label: 'Contact as context' },
    model: { token: '/model', label: 'Choose a model' },
    task: { token: '/task', label: 'As a task for Work' },
  },
  intent: {
    question: 'Question',
    task: 'Task',
  },
  modelChip: {
    label: 'Model {model}, open the selection',
  },
  dictation: {
    start: 'Start dictation',
    stop: 'Stop dictation',
    denied: 'Dictation is not allowed. Give the browser access to the microphone.',
  },
  context: {
    picked: 'Context for this message',
    remove: 'Remove {name}',
    turnItem: '{name} ({type})',
    turnLine: 'Context: {items}',
    types: {
      contact: 'Contact',
      company: 'Company',
      project: 'Project',
      initiative: 'Initiative',
      task: 'Task',
    },
    filters: {
      all: 'All',
      contact: 'Contact',
      company: 'Company',
      project: 'Project',
      task: 'Task',
    },
    filterLabel: 'Kind of context',
    searchPlaceholder: 'Search context',
    rowDetail: '{type}, {extra}',
    loading: 'Loading context…',
    failed: 'The context could not be loaded. Try again.',
    empty: 'Nothing found',
    loadMore: 'Load more',
    loadingMore: 'Loading more…',
  },
  field: {
    label: 'Message',
  },
  actions: {
    send: 'Send',
    stop: 'Stop this run',
    openPalette: 'Add',
    openPaletteTitle: 'Add (⌘J)',
  },
  hint: {
    send: 'send',
    newLine: 'new line',
  },
  vocabulary: {
    snippets: 'snippets',
    commands: 'commands',
    context: 'context',
    everything: 'everything',
  },
  offline: {
    line: 'Offline: nothing leaves this device until the connection returns',
    queued: 'Queued: it sends when the connection returns',
    refused: 'Not sent: you are offline and the draft is kept',
  },
  engine: {
    indicatorLabel: 'Engine {preset}, model {code}',
    indicatorLabelNoModel: 'Engine {preset}',
  },
  uploads: {
    label: 'Attachments',
    percent: '{percent, number}%',
    status: {
      uploading: 'Uploading',
      ready: 'Ready',
      failed: 'Upload failed',
    },
    cancel: 'Cancel the upload of {name}',
    retry: 'Retry the upload of {name}',
    remove: 'Remove {name}',
  },
  palette: {
    title: 'Chat options',
    description: 'Search and choose the options available for this message',
    label: 'Search chat options',
    searchPlaceholder: 'Commands, skills, models',
    closeLabel: 'Close the palette',
    empty: 'Nothing matches that search',
    unconfigured: 'No chat options are configured in this workspace yet.',
    snippetsUnavailable: 'Saved snippets are not connected to chat yet.',
    dataFailed: 'Models and skills could not be loaded.',
    loading: 'Loading models and skills…',
    backLabel: 'Back',
    backTo: 'Back to {view}',
    backTitle: 'Back · ⌫',
    rows: {
      upload: 'Upload a file',
      fromFiles: 'From Files',
      fromFilesHint: 'Already in Files, no new upload',
      skillsHint: '{count, plural, one {# in your library} other {# in your library}}',
      newConversationHint: 'Starts clean — this one stays as it is',
      context: 'Attach context',
      contextHint: 'Contact, company, project or task',
      contextPicked: '{count, plural, one {# chosen} other {# chosen}}',
      model: 'Model',
      modelHint: '{engine}, thinking {thinking}, effort {effort}',
    },
    views: {
      files: 'From Files',
      skills: 'Skills',
      model: 'Model',
      context: 'Context',
    },
    tiles: {
      camera: 'Camera',
      photos: 'Photos',
      file: 'File',
    },
    commands: {
      skills: 'Open the skill library',
      attachFile: 'Attach file',
      attachFileHint: 'Documents, images and audio. Audio up to {limitMb} MB.',
    },
    resultCount: '{count, plural, =0 {No rows} one {# row} other {# rows}}',
    sectionsLabel: 'Palette scope',
    section: {
      all: 'All',
      addToMessage: 'Add to this message',
      do: 'Do',
      snippets: 'Snippets',
      context: 'Context',
      access: 'Access',
      whoAnswers: 'Who answers',
      model: 'Model',
      models: 'Models',
      skills: 'Skills',
    },
    clearSearch: 'Clear search',
    modelRowSubtitle: 'Model',
    engine: {
      legend: 'Selection for this conversation',
      auto: 'Auto',
      fast: 'Fast',
      deep: 'Deep',
      custom: 'Custom',
      unavailable: '{preset} has no usable model in this workspace.',
    },
    configuration: {
      thinking: 'Thinking',
      effort: 'Effort',
      on: 'On',
      off: 'Off',
      providerDefault: 'Provider default',
      scope: 'Applies to this conversation only.',
      model: 'Model',
      summaryToggle: 'Show or hide the settings of this selection',
      legend: 'Thinking and effort for this conversation',
      unavailable: 'The request configuration is not available yet.',
    },
    assetPicker: {
      addedAt: 'Added {date} · {time}',
      duration: 'Duration {duration}',
      durationUnavailable: 'Duration unavailable',
      copies:
        '{count, plural, one {# exact copy in these results} other {# exact copies in these results}}',
      copyAccess: 'Choose another matching file',
      searchPlaceholder: 'Search files',
      filterLabel: 'File kind',
      filterAudio: 'Recordings',
      filterAll: 'All',
      moreAvailable: 'Showing {count, number} file groups. More files are available.',
      allLoaded: 'All {count, number} matching file groups are loaded.',
      loadMore: 'Load more',
      loadingMore: 'Loading more…',
      retry: 'Retry',
      loading: 'Loading files…',
      loadFailed: 'The files could not be loaded. Try again.',
      empty: 'No file found.',
      confirm: '{count, plural, =0 {Attach} one {Attach # file} other {Attach # files}}',
    },
    thinking: {
      legend: 'Thinking',
      default: 'Standard',
      off: 'Off',
      on: 'On',
      low: 'Low',
      medium: 'Medium',
      high: 'High',
      max: 'Max',
    },
  },
} as const

export const DE_COMPOSER_MESSAGES = {
  placeholder: {
    entry: 'Frage etwas',
  },
  field: {
    label: 'Nachricht',
  },
  actions: {
    send: 'Senden',
    stop: 'Diesen Lauf stoppen',
    openPalette: 'Hinzufügen',
    openPaletteTitle: 'Hinzufügen (⌘J)',
  },
  hint: {
    send: 'senden',
    newLine: 'neue Zeile',
  },
  vocabulary: {
    snippets: 'Textbausteine',
    context: 'Kontext',
    everything: 'alles',
  },
  offline: {
    line: 'Offline: bis die Verbindung zurück ist, wird nichts gesendet',
    queued: 'Vorgemerkt: wird gesendet, sobald die Verbindung zurück ist',
    refused: 'Nicht gesendet: du bist offline, der Entwurf bleibt erhalten',
  },
  engine: {
    indicatorLabel: 'Engine {preset}, Modell {code}',
    indicatorLabelNoModel: 'Engine {preset}',
  },
  uploads: {
    label: 'Anhänge',
    percent: '{percent, number} %',
    status: {
      uploading: 'Wird hochgeladen',
      ready: 'Bereit',
      failed: 'Upload fehlgeschlagen',
    },
    cancel: 'Upload von {name} abbrechen',
    retry: 'Upload von {name} wiederholen',
    remove: '{name} entfernen',
  },
  palette: {
    title: 'Chat-Optionen',
    description: 'Verfügbare Optionen für diese Nachricht durchsuchen und auswählen',
    label: 'Chat-Optionen durchsuchen',
    searchPlaceholder: 'Chat-Optionen durchsuchen',
    closeLabel: 'Palette schließen',
    empty: 'Nichts entspricht dieser Suche',
    unconfigured: 'In diesem Arbeitsbereich sind noch keine Chat-Optionen eingerichtet.',
    resultCount: '{count, plural, =0 {Keine Zeilen} one {# Zeile} other {# Zeilen}}',
    sectionsLabel: 'Palettenbereich',
    section: {
      all: 'Alles',
      snippets: 'Textbausteine',
      context: 'Kontext',
      access: 'Zugriff',
      whoAnswers: 'Wer antwortet',
      model: 'Modell',
      skills: 'Skills',
    },
    engine: {
      legend: 'Engine',
      auto: 'Auto',
      fast: 'Schnell',
      deep: 'Gründlich',
      unavailable: 'Für {preset} ist in diesem Arbeitsbereich kein nutzbares Modell eingerichtet.',
      modelLine: 'Modell {code}',
      noModel: 'Kein Modell festgelegt',
      pickModel: 'Modell wählen',
    },
  },
} as const

/** Keys the composer resolves through the root translator, exactly as the screen supplies them. */
export const TEST_MESSAGES = {
  chat: {
    composer: EN_COMPOSER_MESSAGES,
    actions: {
      newConversation: 'New conversation',
      configureAiRuntime: 'Configure the AI runtime',
    },
    files: {
      duration: '{duration} min',
    },
  },
  status: { running: 'Running', completed: 'Completed' },
  errors: { CHAT_STREAM_INTERRUPTED: 'The stream stopped before the answer finished' },
} as const

export function composerProps(overrides: Partial<ComposerProps> = {}): ComposerProps {
  return {
    stage: 'entry',
    value: '',
    onChange: vi.fn(),
    onSubmit: vi.fn(),
    onInsert: vi.fn(),
    onFocusChange: vi.fn(),
    onOpenPalette: vi.fn(),
    footerNotice: { kind: 'empty' },
    showVocabulary: true,
    enginePresetKey: null,
    enginePresetModelCode: null,
    isOffline: false,
    ...overrides,
  }
}

export function renderWithMessages(ui: ReactElement): RenderResult {
  /* The palette's files sub-view reads the DAM through react-query, like the dialog it replaced,
     so every render sits under a provider of its own: no cache is shared between tests. */
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  })
  return render(
    <QueryClientProvider client={queryClient}>
      <NextIntlClientProvider locale="en" messages={TEST_MESSAGES} timeZone="Europe/Berlin">
        {ui}
      </NextIntlClientProvider>
    </QueryClientProvider>
  )
}

export function renderComposer(overrides: Partial<ComposerProps> = {}) {
  const props = composerProps(overrides)
  const result = renderWithMessages(<Composer {...props} />)
  return { ...result, props }
}

/** cmdk and the dialog layer need these two browser APIs that jsdom does not implement. */
export function installPaletteEnvironment(): void {
  vi.stubGlobal(
    'ResizeObserver',
    class ResizeObserverMock {
      disconnect() {}
      observe() {}
      unobserve() {}
    }
  )
  HTMLElement.prototype.scrollIntoView = vi.fn()
}

/**
 * Answers `(pointer: coarse)` for one test, because jsdom has no media engine to answer it with.
 *
 * The returned list is a real event target as far as the composer is concerned: `pointer-kind.ts`
 * subscribes to `change` on it, so a stub that only carried `matches` would pass this suite while
 * leaving the live subscription unproven. The default in this environment — no stub at all — is a
 * fine pointer either way: jsdom's own `matchMedia`, where it exists, reports `matches: false`, and
 * where it does not exist the hook's guard answers `fine`. Returns its own undo.
 */
export function installPointerKind(kind: ComposerPointerKind): () => void {
  const original = Object.getOwnPropertyDescriptor(window, 'matchMedia')
  const listeners = new Set<() => void>()

  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: (media: string) => ({
      matches: media === COARSE_POINTER_QUERY && kind === 'coarse',
      media,
      onchange: null,
      addEventListener: (_type: string, listener: () => void) => {
        listeners.add(listener)
      },
      removeEventListener: (_type: string, listener: () => void) => {
        listeners.delete(listener)
      },
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }),
  })

  return () => {
    if (original) Object.defineProperty(window, 'matchMedia', original)
    else delete (window as unknown as Record<string, unknown>).matchMedia
  }
}

/** jsdom reports a zero scroll height, so the autogrow measurement is driven explicitly. */
export function stubFieldScrollHeight(scrollHeight: number): () => void {
  const original = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'scrollHeight')
  Object.defineProperty(HTMLTextAreaElement.prototype, 'scrollHeight', {
    configurable: true,
    get: () => scrollHeight,
  })
  return () => {
    if (original) Object.defineProperty(HTMLTextAreaElement.prototype, 'scrollHeight', original)
    else delete (HTMLTextAreaElement.prototype as unknown as Record<string, unknown>).scrollHeight
  }
}
