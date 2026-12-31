'use client'

/**
 * The door (decided 2026-12-09, approved code M0-B1-E1-C2-R1-S2-K1-G1-J1-A1-V1-U1-F1-O0-Z1).
 *
 * The owner retired the old "one door" rule (D-6: field, ⌘ button and Send, nothing else) on
 * 09.12.2026: "Genau so auf live bauen im canonical Design System." The box now follows the
 * approved prototype:
 *
 * - Empty (no text, no attachment, no context): one row, a round outlined ＋ on the left, the field,
 *   the dictation mic on the right. No Send while there is nothing to send.
 * - With text, attachments or context: two rows. Pills and thumbnails above the text, the text,
 *   and under it the bar: ＋ | "Frage" chip | model chip | spacer | mic | Send (round).
 * - ＋ opens the palette; the ⌘ button is gone from the row. ⌘J, `/` and `@` still work on a
 *   keyboard: ⌘J opens the palette, `/` as the first character lists the slash commands above the
 *   box, `@` in an empty field opens the context picker.
 * - The model chip names the active model and opens the palette straight in its engine view.
 * - The "Frage" chip is display only (decided 09.12.2026).
 * - From about six lines a grip sits on top of the box: Kompakt, Halb, Groß, Vollbild.
 *
 * The box is one CSS grid whose areas are computed per state, so the field is the same element in
 * both layouts and never loses its focus or caret when the box switches from one row to two.
 *
 * The footer is a fixed 16px band. Its left slot follows one priority order (`footer-slots.ts`) and
 * never carries reassurance, a tip, or a character count. Its right slot carries the vocabulary only
 * while the cursor is in the field, and yields whenever a notice holds the left slot. Blurred and
 * empty, both slots are silent.
 *
 * Keys (`composer-keys.ts`): under a mouse ⏎ sends and ⇧⏎ opens a line; under a finger
 * (`pointer-kind.ts`) ⏎ opens a line and the send button is the only way to send.
 *
 * Every path out of the palette goes through `onInsert` or `onSelectPaletteEntry`. The palette has
 * no send path at all, so a pick can never become a turn on its own.
 */

import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type CSSProperties,
  type KeyboardEvent,
  type MouseEvent,
  type RefObject,
} from 'react'
import { useLocale, useTranslations } from 'next-intl'
import type { ApiErrorParam } from '@sara/contracts'

import { Button, DrawerHandle, SaraIcon } from '@/design-system'
import { useTakenOver } from '@/features/tasks/project/first-paint'
import { useKeyboardOpen } from '@/lib/hooks/useKeyboardOpen'

import {
  COMPOSER_FIELD_MIN_BLOCK_SIZE,
  COMPOSER_KEYS,
  isEmptyDraft,
  isPaletteChord,
  paletteSectionForScope,
  resolveComposerKey,
  resolveFieldBox,
  resolveStableFieldLayout,
} from './composer-keys'
import {
  CONTEXT_TYPE_ICONS,
  composeTurnText,
  filterSlashCommands,
  isSlashDraft,
  SLASH_COMMAND_ORDER,
  shortModelLabel,
  type ComposerSlashCommandId,
} from './composer-door'
import { ComposerPalette } from './ComposerPalette'
import { consumeComposerPaletteRequest, onComposerPaletteRequest } from './composer-palette-request'
import { ComposerUploads } from './ComposerUploads'
import type {
  ComposerContextPick,
  ComposerEnginePresetKey,
  ComposerPaletteScope,
  ComposerPaletteSection,
  ComposerProps,
} from './contract'
import {
  noticeIdentity,
  resolveFooterSlots,
  resolveNoticeDecayMs,
  type ComposerOfflineReport,
} from './footer-slots'
import { placeholderKeyForStage } from './placeholders'
import { StopButton } from './StopButton'
import { usePointerKind } from './pointer-kind'
import { useDictation } from './use-dictation'
import { useDoorStage } from './use-door-stage'
import styles from './Composer.module.css'
/* The panel hangs off the door, so the door and the panel share one positioned box. */
import paletteStyles from './ComposerPalette.module.css'

export type {
  ComposerContextHit,
  ComposerContextPage,
  ComposerContextPick,
  ComposerContextSearch,
  ComposerContextType,
  ComposerEnginePreset,
  ComposerEnginePresetKey,
  ComposerFooterNotice,
  ComposerOfflineSendBehavior,
  ComposerPaletteEntry,
  ComposerPaletteScope,
  ComposerPaletteSection,
  ComposerPastedBlock,
  ComposerProps,
  ComposerStage,
  ComposerUpload,
} from './contract'

const ENGINE_LABEL_KEYS: Record<ComposerEnginePresetKey, string> = {
  auto: 'composer.palette.engine.auto',
  fast: 'composer.palette.engine.fast',
  deep: 'composer.palette.engine.deep',
}

const STAGE_NAME_KEYS = [
  'composer.stage.compact',
  'composer.stage.half',
  'composer.stage.large',
  'composer.stage.full',
] as const

const SLASH_KEYS: Record<ComposerSlashCommandId, { token: string; label: string }> = {
  new: { token: 'composer.slash.new.token', label: 'composer.slash.new.label' },
  skill: { token: 'composer.slash.skill.token', label: 'composer.slash.skill.label' },
  file: { token: 'composer.slash.file.token', label: 'composer.slash.file.label' },
  contact: { token: 'composer.slash.contact.token', label: 'composer.slash.contact.label' },
  model: { token: 'composer.slash.model.token', label: 'composer.slash.model.label' },
  task: { token: 'composer.slash.task.token', label: 'composer.slash.task.label' },
}

/** From about six lines the box carries its grip. */
const GRIP_LINES = 6

const NOTICE_DECAY_PROPERTY = '--sara-motion-notice-decay'
const FIELD_MAX_PROPERTY = '--composer-field-max-block-size'
const EMPTY_ENTRIES: never[] = []

/** ICU values never carry null or boolean, so the transport's looser param type is narrowed here. */
function toMessageValues(
  params: Record<string, ApiErrorParam> | undefined
): Record<string, string | number> | undefined {
  if (!params) return undefined
  const values: Record<string, string | number> = {}
  for (const [key, value] of Object.entries(params)) {
    values[key] = typeof value === 'number' ? value : value === null ? '' : String(value)
  }
  return values
}

function readCssProperty(element: Element | null, property: string): string | null {
  if (!element || typeof window === 'undefined') return null
  return window.getComputedStyle(element).getPropertyValue(property) || null
}

function readPixelProperty(element: Element | null, property: string): number | null {
  const raw = readCssProperty(element, property)
  const match = raw?.trim().match(/^(\d+(?:\.\d+)?)px$/)
  return match ? Number(match[1]) : null
}

/**
 * A notice holds the slot for one decay window and then leaves.
 *
 * The window is a dwell, not an animation, so `prefers-reduced-motion` never shortens it: a notice
 * appears, stays, and disappears perceptibly in both motion modes. Only the crossfade is motion, and
 * the stylesheet is where that gets reduced. The duration comes from `--sara-motion-notice-decay`
 * with a 9s fallback, because the token itself lands with the shell task.
 */
function useNoticeDecay(identity: string | null, rootRef: RefObject<HTMLElement | null>): boolean {
  const [decayed, setDecayed] = useState(false)

  useEffect(() => {
    setDecayed(false)
    if (!identity) return undefined

    const decayMs = resolveNoticeDecayMs(readCssProperty(rootRef.current, NOTICE_DECAY_PROPERTY))
    const timeout = window.setTimeout(() => setDecayed(true), decayMs)
    return () => window.clearTimeout(timeout)
  }, [identity, rootRef])

  return decayed
}

/** Dictated text joins the draft with one space, or starts it. */
function appendDictation(draft: string, text: string): string {
  if (!draft) return text
  return /\s$/.test(draft) ? `${draft}${text}` : `${draft} ${text}`
}

/** The status line of the box. While the input is away on a phone the page shows it beside the handle. */
export function DeliveryNotice({ tone, text, traceId, action }: NonNullable<ComposerProps['deliveryNotice']>) {
  const tRoot = useTranslations()
  const [traceOpen, setTraceOpen] = useState(false)
  useEffect(() => setTraceOpen(false), [traceId])
  return (
    <div className={styles.deliveryBlock}>
      <p className={styles.deliveryNotice} data-kind={tone} role="status">
        <SaraIcon name={tone === 'error' ? 'status.failed' : 'status.warning'} size="xs" decorative />
        <span className={styles.deliveryText}>
          {text}{' '}
          {action ? (
            <span className={styles.deliveryAction}>
              <Button variant="ghost" appearance="link" flush size="xs" onClick={action.onAction}>
                {action.label}
              </Button>
            </span>
          ) : null}
        </span>
        {traceId ? (
          <span className={styles.deliveryInfo}>
            <Button
              iconOnly
              icon="status.info"
              size="xs"
              variant="ghost"
              aria-label={tRoot('chat.states.supportDetail')}
              aria-expanded={traceOpen}
              onClick={() => setTraceOpen((open) => !open)}
            />
          </span>
        ) : null}
      </p>
      {traceId && traceOpen ? <code className={styles.deliveryTrace}>{traceId}</code> : null}
    </div>
  )
}

export function Composer(props: ComposerProps) {
  const {
    stage,
    value,
    onChange,
    onSubmit,
    onInsert,
    onFocusChange,
    onOpenPalette,
    onCancelRun,
    stopHasPlace = false,
    onStopMoved,
    deliveryNotice,
    footerNotice,
    hideEmptyFooter = false,
    showVocabulary,
    enginePresetKey,
    enginePresetModelCode,
    isOffline,
    uploads = EMPTY_ENTRIES,
    onCancelUpload,
    onRetryUpload,
    onRemoveUpload,
    onUseExistingUpload,
    onUploadDuplicateAnyway,
    onKeepBothUploads,
    onPasteFiles,
    onPasteText,
    onAddFiles,
    onSearchContext,
    answerSelection,
    pageSelection,
    discussionKey,
    snippets = EMPTY_ENTRIES,
    contextEntities = EMPTY_ENTRIES,
    accessEntries = EMPTY_ENTRIES,
    models = EMPTY_ENTRIES,
    skills = EMPTY_ENTRIES,
    paletteNotice,
    onSelectPaletteEntry,
    onPaletteOpenChange,
    onPickAssets,
    enginePresets = EMPTY_ENTRIES,
    onSelectEnginePreset,
    configuration = null,
    onChangeConfiguration,
    thinking = null,
    onSelectThinking,
    offlineSendBehavior = 'queue',
    canSubmitEmpty = false,
    sendDisabled = false,
    conversationKey,
  } = props

  const t = useTranslations('chat')
  const tRoot = useTranslations()
  const locale = useLocale()

  const formId = useId()
  const rootRef = useRef<HTMLDivElement | null>(null)
  const doorRef = useRef<HTMLDivElement | null>(null)
  const fieldRef = useRef<HTMLTextAreaElement | null>(null)
  const slashRef = useRef<HTMLDivElement | null>(null)
  const paletteDoorRef = useRef<HTMLButtonElement | null>(null)
  /* S2: the camera and photo tiles open these. They live here, not in the sheet, so a file chosen
     after the sheet has closed still arrives. */
  const cameraInputRef = useRef<HTMLInputElement | null>(null)
  const photosInputRef = useRef<HTMLInputElement | null>(null)
  /**
   * Where the focus was when the palette opened, so a modal can behave like one on the way out.
   *
   * The panel is a dialog with no trigger of its own (＋, the model chip, ⌘J and the slash list all
   * open it), so the composer remembers the arrival and returns it, falling back to ＋ when the
   * opener cannot be named or has since left the document.
   */
  const paletteOpenerRef = useRef<HTMLElement | null>(null)
  /** The element the focus goes back to, held until the panel has unmounted (see the effect). */
  const paletteReturnRef = useRef<HTMLElement | null>(null)

  /* Read at render, not at keydown: a subscription re-renders when the answer changes, so a
     rotation or a keyboard being attached cannot leave the grammar wedged on the first paint. */
  const pointer = usePointerKind()
  /* With the on-screen keyboard open the box sits close above it (decided 10.12.2026): the empty hint
     line under the box goes, the stylesheet keeps one small gap. Same signal as the shell footer. */
  const keyboardOpen = useKeyboardOpen({ thresholdPx: 150, focusedThresholdPx: 50 })

  const [isFocused, setIsFocused] = useState(false)
  const [layout, setLayout] = useState<'row' | 'column'>('row')
  const [isLong, setIsLong] = useState(false)
  const [paletteOpen, setPaletteOpen] = useState(false)
  const [paletteSection, setPaletteSection] = useState<ComposerPaletteSection>('all')
  /** Opened from the model chip: the small sheet with only the engine view, no back button. */
  const [paletteCompact, setPaletteCompact] = useState(false)
  /**
   * "Frage" or "Auftrag". DISPLAY ONLY by owner order 09.12.2026: it changes the chip, the placeholder and the send glyph, and nothing in the
   * send path. Do not wire it into `onSubmit` without a new owner decision.
   */
  const [intent, setIntent] = useState<'question' | 'task'>('question')
  const ordinaryPicks = useState<ComposerContextPick[]>([])
  const discussionPicks = useState<ComposerContextPick[]>([])
  const [contextPicks, setContextPicks] = discussionKey ? discussionPicks : ordinaryPicks
  const clearDiscussionPicks = discussionPicks[1]
  useLayoutEffect(() => { clearDiscussionPicks([]) }, [discussionKey, clearDiscussionPicks])
  const [slashDismissed, setSlashDismissed] = useState(false)
  const [slashActive, setSlashActive] = useState(0)
  /** Counts refused dictation sessions, so each refusal is a new footer event with its own decay. */
  const [dictationRefusals, setDictationRefusals] = useState(0)
  const [offlineReport, setOfflineReport] = useState<{
    report: ComposerOfflineReport
    attempt: number
  } | null>(null)

  const valueRef = useRef(value)
  valueRef.current = value

  /* The server's HTML already carries this field, so a reader types into it before React is there. React
     knows nothing of that text, and its next render would write the owner's (empty) value over it. So the
     commit that takes the field over reports the text like typing. The next render then finds what already
     stands there and writes nothing: the cursor, marked text and a composition under way stay as they are.
     A field that is mounted in the browser is never taken over, so no text gets from one into another. */
  const takenOver = useTakenOver()
  useLayoutEffect(() => {
    const field = fieldRef.current
    if (takenOver || !field) return
    if (field.value !== value) onChange(field.value)
    /* Not `onFocusChange`: Today answers a focus by opening the companion, away from who is typing. */
    setIsFocused(document.activeElement === field)
  }, [takenOver, value, onChange])

  /** How tall the field would be at Kompakt: one line, growing to its ceiling, then scrolling. */
  const naturalFieldHeight = useCallback((): number => {
    const field = fieldRef.current
    if (!field) return COMPOSER_FIELD_MIN_BLOCK_SIZE
    const keep = field.style.height
    field.style.height = `${COMPOSER_FIELD_MIN_BLOCK_SIZE}px`
    const maxBlockSize = readPixelProperty(field, FIELD_MAX_PROPERTY) ?? undefined
    const box = resolveFieldBox(field.scrollHeight, maxBlockSize)
    field.style.height = keep
    return box.blockSize
  }, [])

  const doorStage = useDoorStage(doorRef, fieldRef, naturalFieldHeight)
  const resetDoorStage = doorStage.resetStage
  const staged = doorStage.stage > 0 || doorStage.dragging

  // The field owns its own height: reset to one line, measure, then clamp. Staged, the box sets it.
  const measureField = useCallback(() => {
    const field = fieldRef.current
    if (!field) return

    field.style.height = `${COMPOSER_FIELD_MIN_BLOCK_SIZE}px`
    const scrollHeight = field.scrollHeight
    const maxBlockSize = readPixelProperty(field, FIELD_MAX_PROPERTY) ?? undefined
    const box = resolveFieldBox(scrollHeight, maxBlockSize)
    /* Staged, the grid stretches the field over its track; a percentage height is left unresolved
       by iOS Safari (measured 09.12.2026: the text was cut off half way down the box). */
    field.style.height = staged ? '' : `${box.blockSize}px`
    setLayout((current) => resolveStableFieldLayout(current, box.layout, !isEmptyDraft(value)))

    /* "About six lines": measured where a layout engine exists, counted by line breaks otherwise. */
    const lineHeight = Number.parseFloat(readCssProperty(field, 'line-height') ?? '') || 22
    const measuredLines = Math.round((scrollHeight - (COMPOSER_FIELD_MIN_BLOCK_SIZE - lineHeight)) / lineHeight)
    setIsLong(measuredLines >= GRIP_LINES || value.split('\n').length >= GRIP_LINES)
  }, [staged, value])

  useLayoutEffect(() => {
    measureField()
  }, [measureField, value])

  /**
   * The same measurement, whenever the box it was made in changes.
   *
   * A draft's height is a function of the field's *width*, not only of its text: a rotation, a
   * split-screen resize, or crossing the 768px band rewraps every line without touching `value`.
   * `ResizeObserver` watches the element itself, so it also catches a width change the window never
   * sees.
   */
  useEffect(() => {
    const field = fieldRef.current
    if (!field || typeof ResizeObserver === 'undefined') return undefined

    let lastInlineSize = field.clientWidth
    const observer = new ResizeObserver(() => {
      if (field.clientWidth === lastInlineSize) return
      lastInlineSize = field.clientWidth
      measureField()
    })
    observer.observe(field)
    return () => observer.disconnect()
  }, [measureField])

  const noticeDecayed = useNoticeDecay(
    footerNotice.kind === 'event' ? noticeIdentity(footerNotice) : null,
    rootRef
  )
  const offlineReportDecayed = useNoticeDecay(
    offlineReport ? `offline:${offlineReport.report}:${offlineReport.attempt}` : null,
    rootRef
  )
  const dictationRefusalDecayed = useNoticeDecay(
    dictationRefusals > 0 ? `dictation:${dictationRefusals}` : null,
    rootRef
  )

  const slots = useMemo(
    () =>
      resolveFooterSlots({
        stage,
        isFocused,
        hasDraft: !isEmptyDraft(value),
        notice: footerNotice,
        noticeDecayed,
        isOffline,
        offlineReport: offlineReport?.report ?? null,
        offlineReportDecayed,
        composerEvent:
          dictationRefusals > 0
            ? { iconName: 'status.warning', messageKey: 'composer.dictation.denied' }
            : null,
        composerEventDecayed: dictationRefusalDecayed,
        vocabularyAllowed: showVocabulary,
      }),
    [
      dictationRefusalDecayed,
      dictationRefusals,
      footerNotice,
      isFocused,
      isOffline,
      noticeDecayed,
      offlineReport,
      offlineReportDecayed,
      showVocabulary,
      stage,
      value,
    ]
  )

  /** Opens the panel in one view. `compact` is the model chip's small sheet. */
  const openPaletteView = useCallback(
    (view: ComposerPaletteSection, compact = false) => {
      /* Read before the panel opens and traps the focus, or the answer is the panel itself. */
      const opener = document.activeElement
      paletteOpenerRef.current =
        opener instanceof HTMLElement && opener !== document.body ? opener : null

      setPaletteSection(view)
      setPaletteCompact(compact)
      setPaletteOpen(true)
      onOpenPalette(view === 'context' ? 'context' : 'everything')
      onPaletteOpenChange?.(true)
    },
    [onOpenPalette, onPaletteOpenChange]
  )

  /**
   * The palette from a typed key or ⌘J.
   *
   * `everything` always opens: the palette is the composer's one growth path. `@` opens the context
   * picker where a record search is wired, or a scope whose rows exist; otherwise the character
   * stays literal, because swallowing a keystroke for an empty scope would eat it mid-thought.
   */
  const openPalette = useCallback(
    (scope: ComposerPaletteScope) => {
      if (scope === 'context' && onSearchContext) {
        openPaletteView('context')
        return true
      }
      const scopeAvailable =
        scope === 'everything' ||
        (scope === 'snippets' && snippets.length > 0) ||
        (scope === 'context' && contextEntities.length > 0)
      if (!scopeAvailable) return false
      openPaletteView(paletteSectionForScope(scope))
      return true
    },
    [contextEntities.length, onSearchContext, openPaletteView, snippets.length]
  )

  const handlePaletteOpenChange = useCallback(
    (next: boolean) => {
      setPaletteOpen(next)
      onPaletteOpenChange?.(next)
      if (!next) {
        setPaletteSection('all')
        setPaletteCompact(false)
        const opener = paletteOpenerRef.current
        paletteOpenerRef.current = null
        /* ＋ is the fallback, never the field: a phone reader who tapped the sheet shut would
           otherwise get the on-screen keyboard back for nothing. */
        paletteReturnRef.current =
          opener && document.contains(opener) ? opener : paletteDoorRef.current
      }
    },
    [onPaletteOpenChange]
  )

  /**
   * Hands the focus back once the panel is really gone.
   *
   * Not inside the close handler: the dialog's focus trap is still mounted there, and a trap that
   * sees the focus leave pulls it straight back into a panel that is about to be removed. After the
   * unmount the trap is gone and the focus stays where it is put.
   */
  useEffect(() => {
    if (paletteOpen) return
    const target = paletteReturnRef.current
    paletteReturnRef.current = null
    target?.focus()
  }, [paletteOpen])

  /* A request from outside (the Today phone field's ⌘) opens the palette, also when this composer was
     only just mounted by that very tap. */
  useEffect(() => {
    const run = () => {
      if (consumeComposerPaletteRequest()) openPalette('everything')
    }
    run()
    return onComposerPaletteRequest(run)
  }, [openPalette])

  const pickMedia = useCallback((kind: 'camera' | 'photos') => {
    const input = kind === 'camera' ? cameraInputRef.current : photosInputRef.current
    input?.click()
  }, [])

  /* ------------------------------------------------------------------------------------------ */
  /* Dictation (R1)                                                                              */
  /* ------------------------------------------------------------------------------------------ */

  const dictation = useDictation(
    locale,
    (text) => {
      /* The ref moves with the change, so a second final arriving before the re-render appends to
         the text the first one produced instead of replacing it. */
      const next = appendDictation(valueRef.current, text)
      valueRef.current = next
      onChange(next)
    },
    () => setDictationRefusals((count) => count + 1)
  )

  /* ------------------------------------------------------------------------------------------ */
  /* Context picks (K1)                                                                          */
  /* ------------------------------------------------------------------------------------------ */

  const toggleContextPick = useCallback((pick: ComposerContextPick) => {
    setContextPicks((current) =>
      current.some((candidate) => candidate.type === pick.type && candidate.id === pick.id)
        ? current.filter((candidate) => !(candidate.type === pick.type && candidate.id === pick.id))
        : [...current, pick]
    )
  }, [setContextPicks])

  const contextTypeLabel = useCallback(
    (type: ComposerContextPick['type']) => t(`composer.context.types.${type}`),
    [t]
  )

  /**
   * Offline never drops a draft. `queue` hands it on and says so; `refuse` keeps it in the field and
   * says why. Either way the answer lands in the footer's event slot, never in a modal or a banner.
   *
   * A turn sent while dictating takes the words the recogniser is still showing: the visible interim
   * is folded into the text and the session is aborted, so nothing it would still deliver turns up
   * afterwards as a new draft.
   *
   * The picks and the box's stage are released only once the owner has taken the turn. The owner
   * holds a send back for its own reasons (an upload still running, a conversation not resolved
   * yet) and reports that by answering `false`; the draft then stays and so do its pills.
   */
  const submitDraft = useCallback(() => {
    const interim = dictation.listening ? dictation.interim.trim() : ''
    const draft = interim ? appendDictation(value, interim) : value
    /* An empty field sends nothing, unless a file or a record is attached: those can go alone. */
    if (sendDisabled || (isEmptyDraft(draft) && !canSubmitEmpty && contextPicks.length === 0)) return

    /* The field is where writing continues, so the caret goes back there before the send itself
       re-renders the surface. */
    fieldRef.current?.focus()
    if (dictation.listening) dictation.abort()

    const turnText = composeTurnText(
      draft,
      contextPicks,
      (pick) => t('composer.context.turnItem', { name: pick.name, type: contextTypeLabel(pick.type) }),
      (items) => t('composer.context.turnLine', { items })
    )
    const sentPicks = contextPicks
    const release = () => {
      /* Only the picks that went with this turn leave: one added while the turn was on its way stays. */
      setContextPicks((current) => current.filter((pick) => !sentPicks.includes(pick)))
      resetDoorStage()
    }
    const send = () => {
      const answer = turnText === value ? onSubmit(value) : onSubmit(turnText, value)
      /* A held-back turn keeps the dictated words too: they go back into the field. */
      const settle = (accepted: boolean | void) => {
        if (accepted !== false) release()
        else if (interim) onChange(draft)
      }
      if (answer instanceof Promise) void answer.then(settle, () => undefined)
      else settle(answer)
    }

    if (isOffline) {
      setOfflineReport((previous) => ({
        report: offlineSendBehavior === 'queue' ? 'queued' : 'refused',
        attempt: (previous?.attempt ?? 0) + 1,
      }))
      if (offlineSendBehavior === 'queue') send()
      else if (interim) onChange(draft)
      return
    }

    send()
  }, [
    canSubmitEmpty,
    contextPicks,
    setContextPicks,
    contextTypeLabel,
    dictation,
    isOffline,
    offlineSendBehavior,
    onChange,
    onSubmit,
    resetDoorStage,
    sendDisabled,
    t,
    value,
  ])

  /*
   * A new conversation starts clean: its picks, the Frage chip and the box's stage belong to the
   * conversation they were made in (drafts are already kept per conversation by the owner). The one
   * change that is not a new conversation is a fresh one adopting the thread its first turn created,
   * so a key arriving from `null` keeps what is there.
   */
  const previousConversationKeyRef = useRef(conversationKey)
  const abortDictation = dictation.abort
  useEffect(() => {
    const previous = previousConversationKeyRef.current
    previousConversationKeyRef.current = conversationKey
    if (previous === conversationKey || previous === null || previous === undefined) return
    setContextPicks([])
    setIntent('question')
    setSlashDismissed(false)
    resetDoorStage()
    abortDictation()
  }, [abortDictation, conversationKey, resetDoorStage, setContextPicks])

  /* ------------------------------------------------------------------------------------------ */
  /* The slash list (J1)                                                                         */
  /* ------------------------------------------------------------------------------------------ */

  const commandAvailable = useCallback(
    (id: string) => accessEntries.some((entry) => entry.id === id),
    [accessEntries]
  )

  const slashCommands = useMemo(() => {
    const available: Record<ComposerSlashCommandId, boolean> = {
      new: commandAvailable('new-conversation'),
      skill: skills.length > 0,
      file: commandAvailable('pick-dam-asset'),
      contact: Boolean(onSearchContext),
      model: Boolean(configuration),
      task: true,
    }
    return SLASH_COMMAND_ORDER.filter((id) => available[id]).map((id) => ({
      id,
      token: t(SLASH_KEYS[id].token),
      label: t(SLASH_KEYS[id].label),
    }))
  }, [commandAvailable, configuration, onSearchContext, skills.length, t])

  const slashVisible = isSlashDraft(value) && !slashDismissed
  const slashMatches = slashVisible ? filterSlashCommands(slashCommands, value) : []
  const boundedSlashActive = Math.min(slashActive, Math.max(0, slashMatches.length - 1))

  useEffect(() => {
    if (!isSlashDraft(value)) setSlashDismissed(false)
    setSlashActive(0)
  }, [value])

  const runSlashCommand = useCallback(
    (id: ComposerSlashCommandId) => {
      onChange('')
      setSlashDismissed(false)
      switch (id) {
        case 'new':
          onSelectPaletteEntry?.('access', 'new-conversation')
          return
        case 'skill':
          openPaletteView('skills')
          return
        case 'file':
          openPaletteView('files')
          return
        case 'contact':
          openPaletteView('context')
          return
        case 'model':
          openPaletteView('engine', true)
          return
        case 'task':
          /* Display only, like the chip itself (decided 09.12.2026). */
          setIntent('task')
          fieldRef.current?.focus()
          return
      }
    },
    [onChange, onSelectPaletteEntry, openPaletteView]
  )

  /* A tap anywhere outside the list and the field closes it. */
  useEffect(() => {
    if (!slashVisible) return undefined
    const dismiss = (event: PointerEvent) => {
      const target = event.target
      if (!(target instanceof Node)) return
      if (slashRef.current?.contains(target) || fieldRef.current?.contains(target)) return
      setSlashDismissed(true)
    }
    document.addEventListener('pointerdown', dismiss, { capture: true })
    return () => document.removeEventListener('pointerdown', dismiss, { capture: true })
  }, [slashVisible])

  /**
   * A paste into the field.
   *
   * Files keep priority: a paste that carries files is an attachment, not text, and goes to the
   * owner's one upload path. A paste of plain text is inserted here instead of by the browser, so
   * the exact stretch is known: the characters go in at the caret, the caret lands after them, and
   * the block is reported to the owner. The text reaches the owner only after the field has taken
   * it, so the owner never has to guess what the field now holds.
   */
  const handleFieldPaste = useCallback(
    (event: ClipboardEvent<HTMLTextAreaElement>) => {
      const files = event.clipboardData?.files
      if (files && files.length > 0) {
        if (!onPasteFiles) return
        event.preventDefault()
        onPasteFiles(Array.from(files))
        return
      }
      const text = event.clipboardData?.getData('text/plain') ?? ''
      if (!text) return
      event.preventDefault()
      const start = event.currentTarget.selectionStart ?? value.length
      const end = event.currentTarget.selectionEnd ?? start
      onChange(value.slice(0, start) + text + value.slice(end))
      onPasteText({ start, end: start + text.length, text })
      const caret = start + text.length
      requestAnimationFrame(() => fieldRef.current?.setSelectionRange(caret, caret))
    },
    [onChange, onPasteFiles, onPasteText, value]
  )

  const handleFieldKeyDown = useCallback(
    (event: KeyboardEvent<HTMLTextAreaElement>) => {
      if (slashVisible) {
        if (event.key === COMPOSER_KEYS.escape) {
          event.preventDefault()
          setSlashDismissed(true)
          return
        }
        if (slashMatches.length > 0) {
          if (event.key === COMPOSER_KEYS.arrowDown || event.key === COMPOSER_KEYS.arrowUp) {
            event.preventDefault()
            const delta = event.key === COMPOSER_KEYS.arrowDown ? 1 : -1
            setSlashActive((current) => (current + delta + slashMatches.length) % slashMatches.length)
            return
          }
          if (event.key === COMPOSER_KEYS.enter && !event.shiftKey) {
            event.preventDefault()
            const active = slashMatches[boundedSlashActive]
            if (active) runSlashCommand(active.id)
            return
          }
        }
      }

      const action = resolveComposerKey(event, { value, pointer })

      if (action.type === 'submit') {
        event.preventDefault()
        submitDraft()
        return
      }

      if (action.type === 'openPalette') {
        /* `/` belongs to the slash list now: it lands in the field and the list opens above it. */
        if (action.scope === 'snippets') return
        // Swallow the character only when its scope has something real to choose.
        if (openPalette(action.scope)) event.preventDefault()
      }
    },
    [boundedSlashActive, openPalette, pointer, runSlashCommand, slashMatches, slashVisible, submitDraft, value]
  )

  // ⌘J is a screen-level door, so it works whether or not the cursor is in the field. The field
  // handler runs first and marks the event handled, so one press never opens the palette twice.
  useEffect(() => {
    const handleDocumentKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.defaultPrevented || !isPaletteChord(event)) return
      if (openPalette('everything')) event.preventDefault()
    }

    document.addEventListener('keydown', handleDocumentKeyDown)
    return () => document.removeEventListener('keydown', handleDocumentKeyDown)
  }, [openPalette])

  /* Esc folds a staged box back to Kompakt, once nothing above it (palette, slash list) is open. */
  const paletteOpenRef = useRef(paletteOpen)
  paletteOpenRef.current = paletteOpen
  const setDoorStage = doorStage.setStage
  useEffect(() => {
    if (doorStage.stage === 0) return undefined
    const fold = (event: globalThis.KeyboardEvent) => {
      if (event.key !== COMPOSER_KEYS.escape || event.defaultPrevented || paletteOpenRef.current) return
      setDoorStage(0)
    }
    document.addEventListener('keydown', fold)
    return () => document.removeEventListener('keydown', fold)
  }, [doorStage.stage, setDoorStage])

  /**
   * How the field took focus: `pointer` after a click or a tap into the door, `keyboard` otherwise.
   *
   * A text field matches `:focus-visible` however it was reached, so the door remembers the arrival
   * instead and the frame follows that memory: a keyboard reader keeps a visible indicator
   * (WCAG 2.4.7), a mouse reader types with none.
   */
  const [fieldFocusOrigin, setFieldFocusOrigin] = useState<'keyboard' | 'pointer' | null>(null)
  const pointerDownInDoorRef = useRef(false)

  const handleDoorPointerDown = useCallback(() => {
    pointerDownInDoorRef.current = true
    setFieldFocusOrigin('pointer')
  }, [])

  useEffect(() => {
    const clearPointerArrival = () => {
      pointerDownInDoorRef.current = false
    }
    document.addEventListener('keydown', clearPointerArrival, true)
    return () => document.removeEventListener('keydown', clearPointerArrival, true)
  }, [])

  const handleFocus = useCallback(() => {
    setIsFocused(true)
    // Focus moved here by code (Today hands over to the companion, a sheet opens) is not a keyboard
    // arrival either: the app-wide modality (RootExperienceBoundary) knows the last input was a tap.
    const pointerModality = document.documentElement.dataset.saraFocusModality === 'pointer'
    setFieldFocusOrigin(pointerDownInDoorRef.current || pointerModality ? 'pointer' : 'keyboard')
    onFocusChange(true)
  }, [onFocusChange])

  const handleBlur = useCallback(() => {
    setIsFocused(false)
    setFieldFocusOrigin(null)
    onFocusChange(false)
  }, [onFocusChange])

  // Clicking anywhere in the door puts the cursor in the field; the controls keep their own.
  const handleDoorClick = useCallback((event: MouseEvent<HTMLDivElement>) => {
    if ((event.target as HTMLElement).closest('button, a, [role="slider"]')) return
    fieldRef.current?.focus()
  }, [])

  const canCancelRun = Boolean(onCancelRun)
  const engineDescriptionId = 'sara-chat-composer-engine'
  const engineIndication = configuration?.detail ?? (enginePresetKey
    ? enginePresetModelCode
      ? t('composer.engine.indicatorLabel', {
          preset: t(ENGINE_LABEL_KEYS[enginePresetKey]),
          code: enginePresetModelCode,
        })
      : t('composer.engine.indicatorLabelNoModel', {
          preset: t(ENGINE_LABEL_KEYS[enginePresetKey]),
        })
    : null)

  /* ------------------------------------------------------------------------------------------ */
  /* The box's grid (B1)                                                                          */
  /* ------------------------------------------------------------------------------------------ */

  const hasPills = Boolean(pageSelection || answerSelection) || contextPicks.length > 0
  const oneRow = value.length === 0 && uploads.length === 0 && !hasPills && !staged && !deliveryNotice
  const showMic = dictation.supported && !canCancelRun
  const hasSomethingToSend =
    !isEmptyDraft(value) || dictation.interim.trim() !== '' || canSubmitEmpty || contextPicks.length > 0
  /* While SARA works the button is Stop. As soon as there is something to send it sends (the message waits
     for its turn), and Stop goes to SARA's own status line. Without such a line it stays beside it. */
  const stopMoved = canCancelRun && hasSomethingToSend && stopHasPlace
  const showStop = canCancelRun && !stopMoved
  const showAction = canCancelRun ? hasSomethingToSend : !oneRow
  useLayoutEffect(() => onStopMoved?.(stopMoved), [onStopMoved, stopMoved])
  const showGrip = !oneRow && (isLong || staged)
  const showInterim = !oneRow && dictation.listening && dictation.interim.length > 0
  const sendBlocked = sendDisabled || !hasSomethingToSend

  const gridStyle = useMemo<CSSProperties>(() => {
    const controls = [...(showMic ? ['mic'] : []), ...(showStop ? ['stop'] : []), ...(showAction ? ['action'] : [])]
    const cells = ['plus', oneRow ? 'field' : 'chips', ...controls]
    const columns = cells.map((cell) => (cell === 'field' || cell === 'chips' ? 'minmax(0, 1fr)' : 'auto'))
    if (oneRow) {
      return {
        gridTemplateColumns: columns.join(' '),
        gridTemplateAreas: `"${cells.join(' ')}"`,
      }
    }
    const fullRows = [
      ...(deliveryNotice ? ['notice'] : []),
      ...(hasPills ? ['pills'] : []),
      ...(uploads.length > 0 ? ['uploads'] : []),
      ...(showInterim ? ['interim'] : []),
      'field',
    ]
    return {
      gridTemplateColumns: columns.join(' '),
      gridTemplateRows: [
        ...fullRows.map((row) => (row === 'field' && staged ? 'minmax(0, 1fr)' : 'auto')),
        'auto',
      ].join(' '),
      gridTemplateAreas: [
        ...fullRows.map((row) => `"${cells.map(() => row).join(' ')}"`),
        `"${cells.join(' ')}"`,
      ].join(' '),
    }
  }, [hasPills, deliveryNotice, oneRow, showAction, showInterim, showMic, showStop, staged, uploads.length])

  /* C2: the model chip's short name, effort appended muted when it is not the provider default. */
  const modelChipLabel = shortModelLabel(configuration?.modelLabel)
  const modelChipEffort = configuration?.effort
    ? (configuration.effortOptions.find((option) => option.value === configuration.effort)?.label ??
      configuration.effort)
    : null

  const placeholder =
    dictation.listening && dictation.interim
      ? dictation.interim
      : intent === 'task'
        ? t('composer.placeholder.task')
        : t(placeholderKeyForStage(stage))

  return (
    <div
      ref={rootRef}
      className={styles.root}
      data-sara-chat-pane="composer"
      data-stage={stage}
      data-footer-notice={slots.left.kind}
      data-keyboard-open={keyboardOpen || undefined}
      data-vocabulary={slots.vocabulary}
      data-offline={isOffline}
      data-layout={layout}
      data-engine-preset={enginePresetKey ?? undefined}
      data-thinking={thinking?.active ?? undefined}
    >
      {/* On the way back to an old page a browser refills its fields, also for the next person in a shared tab.
          The setting stands on a form because Safari ignores it on a textarea, and Android would drop its
          word suggestions if it stood there. */}
      <form id={formId} autoComplete="off" hidden />
      {/* The door and the palette share one positioned box: the panel and the slash list hang off
          this box's top edge, so they float above the door. */}
      <div className={paletteStyles.anchor}>
        {slashVisible ? (
          <div
            ref={slashRef}
            className={styles.slash}
            role="listbox"
            aria-label={t('composer.slash.label')}
            data-sara-chat-slash=""
          >
            {slashMatches.length > 0 ? (
              slashMatches.map((command, index) => (
                <button
                  key={command.id}
                  type="button"
                  role="option"
                  aria-selected={index === boundedSlashActive}
                  className={styles.slashRow}
                  data-active={index === boundedSlashActive ? 'true' : undefined}
                  onMouseEnter={() => setSlashActive(index)}
                  onPointerDown={(event) => event.preventDefault()}
                  onClick={() => runSlashCommand(command.id)}
                >
                  <code className={styles.slashToken}>{command.token}</code>
                  <span>{command.label}</span>
                </button>
              ))
            ) : (
              <p className={styles.slashEmpty}>{t('composer.slash.empty')}</p>
            )}
          </div>
        ) : null}

        {/* The door is a text target, not a control: clicking its padding puts the cursor in the
            field. Every control inside it keeps its own semantics and its own hit box. */}
        <div
          ref={doorRef}
          className={styles.door}
          style={gridStyle}
          data-door-layout={oneRow ? 'one' : 'two'}
          data-input-dock-box=""
          data-staged={staged ? 'true' : undefined}
          data-dragging={doorStage.dragging ? 'true' : undefined}
          data-grip={showGrip ? 'true' : undefined}
          data-delivery-waiting={deliveryNotice?.holdsText ? 'true' : undefined}
          data-focus-origin={fieldFocusOrigin ?? undefined}
          onPointerDownCapture={handleDoorPointerDown}
          onClick={handleDoorClick}
        >
          {showGrip ? (
            <div className={styles.gripSlot} data-sara-chat-grip="">
              <DrawerHandle
                snap={doorStage.snap}
                label={t('composer.stage.grip')}
                stopCount={STAGE_NAME_KEYS.length}
                valueText={t(STAGE_NAME_KEYS[doorStage.stage] ?? STAGE_NAME_KEYS[0])}
              />
            </div>
          ) : null}

          {deliveryNotice ? <DeliveryNotice {...deliveryNotice} /> : null}

          {!oneRow && hasPills ? (
            <ul className={styles.pills} aria-label={t('composer.context.picked')}>
              {[
                ...(answerSelection ? [{ ...answerSelection, key: 'answer', icon: 'entity.thread' as const }] : []),
                ...(pageSelection ? [{ ...pageSelection, key: 'page', icon: 'status.info' as const }] : []),
                ...contextPicks.map(pick => ({
                  key: `${pick.type}:${pick.id}`, name: pick.name, text: pick.name,
                  icon: CONTEXT_TYPE_ICONS[pick.type], onRemove: () => toggleContextPick(pick),
                })),
              ].map((pick) => (
                <li key={pick.key} className={styles.pill}>
                  <SaraIcon name={pick.icon} size="xs" decorative />
                  <span className={styles.pillName} title={pick.text}>
                    {pick.name}
                  </span>
                  <button
                    type="button"
                    className={styles.pillRemove}
                    aria-label={t('composer.context.remove', { name: pick.name })}
                    onClick={() => {
                      pick.onRemove()
                      /* The button leaves with its pill; the focus goes on in the field. */
                      fieldRef.current?.focus()
                    }}
                  >
                    <SaraIcon name="action.close" size="xs" decorative />
                  </button>
                </li>
              ))}
            </ul>
          ) : null}

          {!oneRow && uploads.length > 0 ? (
            <div className={styles.uploads}>
              <ComposerUploads
                uploads={uploads}
                onCancelUpload={onCancelUpload}
                onRetryUpload={onRetryUpload}
                onRemoveUpload={onRemoveUpload}
                onUseExistingUpload={onUseExistingUpload}
                onUploadDuplicateAnyway={onUploadDuplicateAnyway}
                onKeepBothUploads={onKeepBothUploads}
              />
            </div>
          ) : null}

          {showInterim ? (
            <p className={styles.interim} aria-live="polite">
              {dictation.interim}
            </p>
          ) : null}

          <textarea
            ref={fieldRef}
            form={formId}
            rows={1}
            className={styles.field}
            aria-label={t('composer.field.label')}
            placeholder={placeholder}
            value={value}
            onChange={(event) => onChange(event.target.value)}
            onFocus={handleFocus}
            onBlur={handleBlur}
            onKeyDown={handleFieldKeyDown}
            onPaste={handleFieldPaste}
            aria-autocomplete={slashVisible ? 'list' : undefined}
          />

          {/* E1: ＋ opens the palette. It replaces the ⌘ button (decided 2026-12-09). */}
          <button
            type="button"
            ref={paletteDoorRef}
            className={`${styles.control} ${styles.plusButton}`}
            aria-label={t('composer.actions.openPalette')}
            aria-haspopup="dialog"
            aria-expanded={paletteOpen && !paletteCompact}
            aria-describedby={engineIndication ? engineDescriptionId : undefined}
            title={t('composer.actions.openPaletteTitle')}
            onClick={() => openPaletteView('all')}
          >
            <SaraIcon name="action.create" size="md" decorative />
          </button>

          {!oneRow ? (
            <div className={styles.chips}>
              {/* Z1: DISPLAY ONLY by owner order 09.12.2026. Toggles locally between "Frage" and
                  "Auftrag"; it changes nothing in the send path. */}
              <button
                type="button"
                className={styles.chip}
                data-intent={intent}
                onClick={() => setIntent((current) => (current === 'task' ? 'question' : 'task'))}
              >
                <SaraIcon name={intent === 'task' ? 'entity.task' : 'navigation.chat'} size="sm" decorative />
                <span>{intent === 'task' ? t('composer.intent.task') : t('composer.intent.question')}</span>
              </button>
              {configuration && modelChipLabel ? (
                <button
                  type="button"
                  className={styles.chip}
                  aria-haspopup="dialog"
                  aria-expanded={paletteOpen && paletteCompact}
                  aria-label={t('composer.modelChip.label', {
                    model: modelChipEffort ? `${modelChipLabel} ${modelChipEffort}` : modelChipLabel,
                  })}
                  onClick={() => openPaletteView('engine', true)}
                >
                  <span className={styles.chipLabel}>{modelChipLabel}</span>
                  {modelChipEffort ? <span className={styles.chipMuted}>{modelChipEffort}</span> : null}
                </button>
              ) : null}
            </div>
          ) : null}

          {showMic ? (
            <button
              type="button"
              className={`${styles.control} ${styles.micButton}`}
              aria-label={dictation.listening ? t('composer.dictation.stop') : t('composer.dictation.start')}
              aria-pressed={dictation.listening}
              data-listening={dictation.listening ? 'true' : undefined}
              onClick={dictation.toggle}
            >
              <SaraIcon name="action.record" size="md" decorative />
            </button>
          ) : null}

          {showStop && onCancelRun ? (
            <StopButton place="field" className={styles.stopButton} onStop={onCancelRun} />
          ) : null}

          {showAction ? (
            <button
              type="button"
              className={`${styles.control} ${styles.sendButton}`}
              data-mode="send"
              disabled={sendBlocked}
              aria-label={t('composer.actions.send')}
              onClick={submitDraft}
            >
              <SaraIcon name={intent === 'task' ? 'entity.task' : 'action.send'} size="md" decorative />
            </button>
          ) : null}
        </div>

        {engineIndication ? (
          <p id={engineDescriptionId} className={styles.srOnly}>
            {engineIndication}
          </p>
        ) : null}

        {hideEmptyFooter && slots.left.kind === 'empty' && !slots.vocabulary ? null : (
        <div className={styles.footer}>
          <span className={styles.footerLeft}>
            {slots.left.kind === 'typingHint' ? (
              /* `⏎ send · ⇧⏎ new line`. The dot is punctuation and hidden from assistive technology.
                 Under a finger both halves are false, so the stylesheet drops the sentence there. */
              <span className={`${styles.hintGroup} ${styles.typingHint}`}>
                <span className={styles.hint}>
                  <span className={styles.hintGlyph}>⏎</span> {t('composer.hint.send')}
                </span>
                <span aria-hidden="true" className={styles.hintSeparator}>
                  ·
                </span>
                <span className={styles.hint}>
                  <span className={styles.hintGlyph}>⇧⏎</span> {t('composer.hint.newLine')}
                </span>
              </span>
            ) : null}

            {slots.left.kind === 'event' ? (
              <span className={styles.notice}>
                <SaraIcon name={slots.left.iconName} size="xs" decorative />
                <span className={styles.noticeText}>
                  {slots.left.catalogue === 'chat'
                    ? t(slots.left.messageKey, toMessageValues(slots.left.params))
                    : tRoot(slots.left.messageKey, toMessageValues(slots.left.params))}
                </span>
              </span>
            ) : null}

            {slots.left.kind === 'agentStatus' ? (
              <span className={styles.noticeText} data-tone={slots.left.tone}>
                {tRoot(slots.left.statusTranslationKey)}
              </span>
            ) : null}
          </span>

          {slots.vocabulary ? (
            /* `/ commands · @ context · ⌘J everything`: only the doors that actually open. */
            <span className={`${styles.footerRight} ${styles.hintGroup}`}>
              <span className={styles.hint}>
                <span className={styles.hintGlyph}>/</span> {t('composer.vocabulary.commands')}
              </span>
              {onSearchContext || contextEntities.length > 0 ? (
                <>
                  <span aria-hidden="true" className={styles.hintSeparator}>
                    ·
                  </span>
                  <span className={styles.hint}>
                    <span className={styles.hintGlyph}>@</span> {t('composer.vocabulary.context')}
                  </span>
                </>
              ) : null}
              <span aria-hidden="true" className={styles.hintSeparator}>
                ·
              </span>
              {/* The one segment a finger cannot use; the stylesheet drops it under `pointer: coarse`. */}
              <span className={`${styles.hint} ${styles.paletteHint}`}>
                <span className={styles.hintGlyph}>⌘J</span> {t('composer.vocabulary.everything')}
              </span>
            </span>
          ) : null}
        </div>
        )}

        {onAddFiles ? (
          <>
            <input
              ref={cameraInputRef}
              type="file"
              accept="image/*"
              capture="environment"
              hidden
              tabIndex={-1}
              aria-hidden="true"
              data-sara-chat-camera-input=""
              onChange={(event) => {
                if (event.target.files?.length) onAddFiles(Array.from(event.target.files))
                event.target.value = ''
              }}
            />
            <input
              ref={photosInputRef}
              type="file"
              accept="image/*"
              multiple
              hidden
              tabIndex={-1}
              aria-hidden="true"
              data-sara-chat-photos-input=""
              onChange={(event) => {
                if (event.target.files?.length) onAddFiles(Array.from(event.target.files))
                event.target.value = ''
              }}
            />
          </>
        ) : null}

        <ComposerPalette
          open={paletteOpen}
          section={paletteSection}
          compact={paletteCompact}
          onSectionChange={setPaletteSection}
          onOpenChange={handlePaletteOpenChange}
          accessEntries={accessEntries}
          models={models}
          skills={skills}
          paletteNotice={paletteNotice}
          onSelectEntry={onSelectPaletteEntry}
          onPickAssets={onPickAssets}
          onPickMedia={onAddFiles ? pickMedia : undefined}
          onSearchContext={onSearchContext}
          contextPicks={contextPicks}
          onToggleContextPick={toggleContextPick}
          enginePresets={enginePresets}
          activeEnginePresetKey={enginePresetKey}
          activeModelCode={enginePresetModelCode}
          onSelectEnginePreset={onSelectEnginePreset}
          configuration={configuration}
          onChangeConfiguration={onChangeConfiguration}
          thinking={thinking}
          onSelectThinking={onSelectThinking}
        />
      </div>
    </div>
  )
}
