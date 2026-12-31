/**
 * The composer's prop contract.
 *
 * `Composer.tsx` re-exports every type here, so `ChatScreen` and `features/chat/index.ts` keep
 * importing them from `./panes/composer/Composer`. The types live in their own module only so the
 * pure state machines (`footer-slots.ts`, `composer-keys.ts`) can consume them without importing the
 * component.
 *
 * Everything added after the Wave-0 stub is optional, so the stub's usage in `ChatScreen` keeps
 * compiling unchanged. Every added shape is view-model shaped: the composer never fetches, and it
 * never imports `@/lib/chat-queries`.
 */

import type { ApiErrorParam, StatusTone } from '@sara/contracts'

import type { IconName } from '@/design-system'

import type { ChatAssetPick } from '../../data/use-chat-asset-picks'

/** Placeholder catalogue selector. There is no hardcoded placeholder text anywhere. */
export type ComposerStage = 'entry' | 'working' | 'done'

/**
 * Left slot, in priority order: typing hint → a real event with a 12px glyph → an agent status →
 * empty. A notice decays after ~9s (`--sara-motion-notice-decay`) and must still appear and
 * disappear perceptibly under `prefers-reduced-motion`.
 */
export type ComposerFooterNotice =
  | { kind: 'typingHint' }
  | {
      kind: 'event'
      iconName: IconName
      messageKey: string
      params?: Record<string, ApiErrorParam>
    }
  | { kind: 'agentStatus'; statusTranslationKey: string; tone: StatusTone }
  | { kind: 'empty' }

/** Scopes the palette opens in. A lone `/` or `@` in an empty field opens the scoped palette. */
export type ComposerPaletteScope = 'everything' | 'snippets' | 'context'

/**
 * The palette's own views. `all` is the root the door and ⌘J open into; `files`, `skills` and
 * `model` are sub-views inside the same panel, each with one back row. The three legacy section
 * names stay in the union so older callers and stored state keep compiling; the panel renders no
 * row for a view whose read model does not exist (U5, 2026-10-10).
 */
export type ComposerPaletteSection =
  | 'all'
  | 'files'
  | 'snippets'
  | 'context'
  | 'access'
  | 'whoAnswers'
  | 'model'
  | 'skills'
  /** The engine view (decided 2026-12-09, G1): segments, summary, card and scope line. */
  | 'engine'

/** Engine preset keys. The palette footer is the only place one can be chosen. */
export type ComposerEnginePresetKey = 'auto' | 'fast' | 'deep'

/**
 * One chip in the upload row above the field, inside the door. Presentational only: the owner runs
 * the transfer and reports its state here.
 */
export interface ComposerUpload {
  id: string
  /** The file name exactly as it arrived. User content — never translated, never parsed. */
  name: string
  status: 'checking' | 'uploading' | 'needs-choice' | 'ready' | 'failed'
  /** 0–100 while `status` is `uploading`; null otherwise. */
  progressPercent: number | null
  /** Catalogue key for the failure line, resolved by the owner from `normalizeApiError`. */
  errorMessageKey?: string | null
  /**
   * One already-localised line under the name: real sent bytes while uploading ("120 von 300 MB"),
   * what the file is once it is ready ("Audio · 24 MB"). Absent keeps the plain status word.
   */
  detail?: string | null
  /**
   * The failure in the reader's language, with its numbers (a limit, the file's size). Takes
   * precedence over `errorMessageKey`. Rendered in full — a refusal is never clipped.
   */
  errorText?: string | null
  /** False hides Retry on a failed chip that trying again cannot help (too large, wrong type). */
  canRetry?: boolean
  /** Where the limit named in `errorText` is shown and changed. Rendered as a link beside it. */
  errorLink?: { href: string; label: string } | null
  duplicateQuestion?: {
    message: string
    matchCount: number
    useExistingLabel: string
    uploadLabel: string
    detail?: string | null
  } | null
  duplicateAfterUpload?: boolean
  duplicateCheckUnavailable?: boolean
  /** Object URL of an attached image. Rendered as a small thumbnail beside the name. */
  previewUrl?: string | null
}

/** The model picker's link to the API key settings. */
export const MODELS_UNAVAILABLE_PALETTE_ENTRY_ID = 'models-unavailable'

/**
 * One selectable palette row. A row inserts; a row never sends.
 *
 * `label` carries verbatim user content (a snippet title, an entity name, a model code) and is never
 * translated. `labelKey` carries a fully qualified catalogue key for chrome rows and is resolved
 * with the root translator, the same convention `ComposerFooterNotice['messageKey']` uses.
 */
export interface ComposerPaletteEntry {
  id: string
  label?: string | null
  labelKey?: string | null
  description?: string | null
  descriptionKey?: string | null
  iconName?: IconName
  href?: string
  /** Text handed to `onInsert`. Null or absent makes the row a pure action row. */
  insertText?: string | null
  /** Extra filter terms. Never rendered. */
  keywords?: string[]
  /**
   * Label and description are shown in full: the description wraps onto further lines instead of
   * being shortened. For a row whose description states a limit.
   */
  showFullText?: boolean
}

/** An engine preset and the model it currently resolves to. Indication only outside the palette. */
export interface ComposerEnginePreset {
  key: ComposerEnginePresetKey
  /** Model identifier, e.g. a vendor code. User-visible content — never translated. */
  modelCode: string | null
}

/**
 * The conversation's thinking control, already shaped by the owner from the effective model's
 * capability record. `default` is the workspace profile's setting. Options the model does not
 * offer are simply absent; a model without thinking passes no control at all.
 */
export type ComposerThinkingChoice =
  | 'default'
  | 'off'
  | 'provider_default'
  | 'low'
  | 'medium'
  | 'high'
  | 'max'

export interface ComposerThinkingControl {
  /** In display order, `default` first. */
  options: ComposerThinkingChoice[]
  active: ComposerThinkingChoice
  /** One already-localised line saying what the active choice sends to the provider. */
  detail: string
}

/** Model controls and labels come from Core's Z-KM1 configuration. */
export interface ComposerChatConfiguration {
  thinking: 'on' | 'off'
  thinkingValues: Array<'on' | 'off'>
  thinkingDisabled: boolean
  thinkingReason: string | null
  effort: string | null
  effortOptions: Array<{ value: string; label: string }>
  effortDisabled: boolean
  effortReason: string | null
  /** The one summary line: model, thinking and effort exactly as the controls show them. */
  detail: string
  /** The selected model's label, already resolved by the owner. */
  modelLabel: string | null
  saving: boolean
}

/** Record types the context picker offers (Core's record search, `GET /api/search/records`). */
export type ComposerContextType = 'contact' | 'company' | 'project' | 'initiative' | 'task'

/** One record picked as context for the next turn. Shown as a pill in the box. */
export interface ComposerContextPick {
  type: ComposerContextType
  id: string
  /** The record's name. User content, rendered verbatim. */
  name: string
}

/** One hit of the context search, with the record's distinguishing extra (company, board, ...). */
export interface ComposerContextHit extends ComposerContextPick {
  extra: string | null
}

/** One page of the context search. `nextOffset` is non-null while more records exist. */
export interface ComposerContextPage {
  items: ComposerContextHit[]
  hasMore: boolean
  nextOffset: number | null
}

/**
 * The owner's record search. The composer never fetches on its own: the screen hands it this
 * function, and the palette calls it debounced. An empty query asks for the first records.
 */
export type ComposerContextSearch = (
  query: string,
  options: { types: readonly ComposerContextType[]; offset: number; signal: AbortSignal }
) => Promise<ComposerContextPage>

/**
 * What Send does while offline. Both branches are loud: one reports the draft as queued, the other
 * reports the refusal and keeps the draft. Neither drops it silently, and neither opens a modal.
 */
export type ComposerOfflineSendBehavior = 'queue' | 'refuse'

/**
 * One stretch of text the reader pasted into the field, in the field's own coordinates at the
 * moment of the paste. `text` is what the clipboard carried, verbatim.
 *
 * The screen uses it only after sending: it re-finds `text` in the sent turn and drops the block
 * when the words no longer appear exactly once, so a later edit can never mislabel other words.
 */
export interface ComposerPastedBlock {
  start: number
  end: number
  text: string
}

export interface ComposerProps {
  /** A page selection is removable independently of the editable message. */
  discussionKey?: string
  answerSelection?: { name: string; text: string; onRemove: () => void }
  pageSelection?: { name: string; text: string; onRemove: () => void }
  /** Setup readiness can block sending while preserving the visible field and its draft. */
  sendDisabled?: boolean
  stage: ComposerStage
  value: string
  onChange: (value: string) => void
  /**
   * ⏎ sends. Starters and snippets are insert-only and never reach this.
   *
   * `value` is the turn text: the draft plus, when records were picked as context, one readable
   * trailing line naming them. `draft` is the field's own text, so the owner can tell whether the
   * field still holds what was sent; it is absent when the two are the same.
   *
   * The answer says whether the turn was taken. `false` (or a promise of it) means the owner held
   * it back: the composer then keeps the picked context and the box's stage with the draft.
   * Anything else counts as taken.
   */
  onSubmit: (value: string, draft?: string) => void | boolean | Promise<void | boolean>
  /** Insert-only path used by starters, snippets, and palette picks. */
  onInsert: (value: string) => void
  onFocusChange: (focused: boolean) => void
  onOpenPalette: (scope: ComposerPaletteScope) => void
  /**
   * One status line inside the box, above the text. Warning: a sent draft waits for delivery (text
   * shown muted). Error: the send failed at once and is retryable; the text is back in the field
   * and the send arrow resends. The optional trace id sits behind a small info button.
   * `holdsText`: the text in the field is the sent draft that waits, shown muted. `action`: the one thing the
   * send arrow cannot do, a second try at an answer whose question is stored already.
   */
  deliveryNotice?: {
    tone: 'warning' | 'error'
    text: string
    traceId?: string | null
    holdsText?: boolean
    action?: { label: string; onAction: () => void }
  }
  /** Present only while a run this tab owns is cancellable. */
  onCancelRun?: () => void
  /** SARA's own status line is on screen and can take Stop while the button in the field sends. */
  stopHasPlace?: boolean
  /** Told when Stop has left the field for that line, and when it is back. */
  onStopMoved?: (moved: boolean) => void
  footerNotice: ComposerFooterNotice
  /** Drop the footer row while it has nothing to show (a hand-over field such as Today's, which never shows hints). Default: the row stays reserved. */
  hideEmptyFooter?: boolean
  /**
   * Screen-level permission for the right slot. The composer still applies the grammar itself —
   * focus, an active notice, and the done stage all suppress the vocabulary regardless of this flag
   * — so the flag can only ever take the vocabulary away, never force it on.
   */
  showVocabulary: boolean
  /**
   * Engine indication only. No engine control lives in any header; the palette footer picks the
   * preset and this chip reports it.
   */
  enginePresetKey: ComposerEnginePresetKey | null
  enginePresetModelCode: string | null
  /**
   * Offline keeps Send enabled and the draft intact; the offline line goes to the footer event
   * slot, never to a modal or a red banner.
   */
  isOffline: boolean

  // ---------------------------------------------------------------------------------------------
  // Additive extensions (T2). Every one is optional; the Wave-0 call site keeps compiling.
  // ---------------------------------------------------------------------------------------------

  /** Chips above the field, inside the door. Empty or absent renders no row at all. */
  uploads?: ComposerUpload[]
  /** Cancels an in-flight upload. Absent hides the cancel control. */
  onCancelUpload?: (uploadId: string) => void
  /** Retries a failed upload. Absent hides the retry control. */
  onRetryUpload?: (uploadId: string) => void
  /** Drops a finished or failed chip. Absent hides the remove control. */
  onRemoveUpload?: (uploadId: string) => void
  onUseExistingUpload?: (uploadId: string) => void
  onUploadDuplicateAnyway?: (uploadId: string) => void
  onKeepBothUploads?: (uploadId: string) => void
  /**
   * Files a paste into the field carried (a screenshot from the clipboard). The owner runs them
   * through the same upload path the file pick and the pane's drop use, so the type and size
   * refusals are the file input's own. Absent means a paste carrying files is left to the browser.
   * Files keep priority: a paste that carries files never reaches `onPasteText`.
   */
  onPasteFiles?: (files: readonly File[]) => void
  /**
   * Text a paste into the field carried. The composer inserts it itself so it can hold the block's
   * exact place; the screen remembers that place and carries it into the sent turn as a foreign
   * stretch. Only a paste with no files reaches this.
   */
  onPasteText: (block: ComposerPastedBlock) => void

  /**
   * Palette rows, already shaped for display by the owner.
   *
   * U5 (2026-10-10): the panel builds its own rows from `accessEntries`, `models` and `skills` and
   * renders a row only where a wired destination exists. `snippets`, `contextEntities` and
   * `answerEntries` stay in the contract because the screen and the `/`/`@` grammar still read
   * them — the panel renders no row for them while no store behind them exists.
   */
  snippets?: ComposerPaletteEntry[]
  contextEntities?: ComposerPaletteEntry[]
  accessEntries?: ComposerPaletteEntry[]
  answerEntries?: ComposerPaletteEntry[]
  models?: ComposerPaletteEntry[]
  skills?: ComposerPaletteEntry[]
  snippetsNotice?: string
  paletteNotice?: string
  /** A row without `insertText`. The composer never guesses what such a row does. */
  onSelectPaletteEntry?: (section: ComposerPaletteSection, entryId: string) => void
  /** Fires whenever the palette opens or closes, including Esc and a pick. */
  onPaletteOpenChange?: (open: boolean) => void
  /** The files sub-view's confirmed DAM picks, handed to the screen's one attach path. */
  onPickAssets?: (picks: readonly ChatAssetPick[]) => void

  /** Palette footer. The engine segment lives there and nowhere else. */
  enginePresets?: ComposerEnginePreset[]
  onSelectEnginePreset?: (key: ComposerEnginePresetKey) => void
  /** "Pick a model" — moves the palette into its model section. */
  onOpenModelPicker?: () => void

  /** Palette footer, beside the engine segment. Absent or null renders no thinking control. */
  configuration?: ComposerChatConfiguration | null
  onChangeConfiguration?: (change: { thinking?: 'on' | 'off'; effort?: string | null }) => void
  thinking?: ComposerThinkingControl | null
  /** Applies from the next turn; the owner stores it with that turn. */
  onSelectThinking?: (choice: ComposerThinkingChoice) => void

  /**
   * Files from the add sheet's camera and photo tiles. The owner runs them through the same upload
   * path as the file pick and a paste. Absent hides both tiles (no attaching here).
   */
  onAddFiles?: (files: readonly File[]) => void

  /**
   * Which conversation the composer writes into. When it changes to another conversation, the
   * picked context, the Frage chip and the box's stage start over; a change from `null` (a new
   * conversation adopting the thread its first turn created) keeps them.
   */
  conversationKey?: string | null

  /** The record search behind "Kontext anhängen" and `@`. Absent hides the context row. */
  onSearchContext?: ComposerContextSearch

  /**
   * Send also works with an empty field — set while a finished upload is waiting, so a file can be
   * sent on its own. Without it an empty field sends nothing, as before.
   */
  canSubmitEmpty?: boolean

  /** Defaults to `queue`. See `ComposerOfflineSendBehavior`. */
  offlineSendBehavior?: ComposerOfflineSendBehavior
}
