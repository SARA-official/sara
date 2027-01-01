'use client'

/**
 * The palette: a panel anchored above the composer on wide viewports, a bottom sheet below 768px.
 *
 * Decided 2026-12-09 (approved code S2-K1-G1-U1): the root view opens with three tiles, Kamera,
 * Fotos and Datei, then "Aus Dateien" and "Kontext anhängen", one hairline (no section headings),
 * "Skills" and a "Modell" row, and the search field at the bottom. "Neue Unterhaltung" left the
 * sheet (it stays reachable through `/neu`, the header button and a typed search). The engine block
 * (segments, summary line, card, scope line) moved out of the root into its own engine view with
 * "Zurück" at the bottom; the model chip in the box opens the same view as a small sheet without a
 * way back. A model picked from the list opened in the engine view returns to the engine view.
 *
 * Rows are rendered only where a real destination exists behind them (decided 2026-10-10,
 * U5): a row whose read model does not exist is not rendered at all rather than rendered dead.
 *
 * List sub-views (files, skills, model list, context) keep the height the root sheet had; the
 * engine view fits its content up to that height. Height changes inside an open sheet glide.
 *
 * The palette cannot send. It has no `onSubmit`: every pick either reports itself through
 * `onSelectEntry`, hands files to the one upload path, or changes the next turn's context. A pick
 * never becomes a turn on its own. That is a structural guarantee, not a convention.
 */

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react'
import { createPortal } from 'react-dom'
import { useTranslations } from 'next-intl'

import {
  Button,
  SaraIcon,
  Select,
  SelectTrigger,
  SelectValue,
  SelectContent,
  SelectItem,
  Switch,
  type IconName,
} from '@/design-system'

import type { ChatAssetPick } from '../../data/use-chat-asset-picks'
import { ComposerAssetPickerPanel } from './ComposerAssetPicker'
import { ComposerContextFilters, ComposerContextList, type ComposerContextFilter } from './ComposerContextPicker'
import { COMPOSER_KEYS, resolvePaletteBackspace, resolvePaletteEscape } from './composer-keys'
import {
  MODELS_UNAVAILABLE_PALETTE_ENTRY_ID,
  type ComposerContextPick,
  type ComposerContextSearch,
  type ComposerEnginePreset,
  type ComposerEnginePresetKey,
  type ComposerPaletteEntry,
  type ComposerPaletteSection,
  type ComposerThinkingChoice,
  type ComposerThinkingControl,
  type ComposerChatConfiguration,
} from './contract'
import styles from './ComposerPalette.module.css'

/** The views the panel owns. Anything else a caller passes lands on the base view. */
const PANEL_VIEWS: readonly ComposerPaletteSection[] = ['all', 'files', 'skills', 'model', 'engine', 'context']

/** The list sub-views: they keep the root sheet's height. The engine view fits its content. */
const LIST_VIEWS: readonly ComposerPaletteSection[] = ['files', 'skills', 'model', 'context']

const VIEW_LABEL_KEYS: Record<'files' | 'skills' | 'model' | 'context', string> = {
  files: 'composer.palette.views.files',
  skills: 'composer.palette.views.skills',
  model: 'composer.palette.views.model',
  context: 'composer.palette.views.context',
}

type Segment = ComposerEnginePresetKey | 'custom'
const SEGMENTS: readonly Segment[] = ['auto', 'fast', 'deep', 'custom']
const SEGMENT_LABEL_KEYS: Record<Segment, string> = {
  auto: 'composer.palette.engine.auto',
  fast: 'composer.palette.engine.fast',
  deep: 'composer.palette.engine.deep',
  custom: 'composer.palette.engine.custom',
}

/** The width below which the palette is a bottom sheet (the same breakpoint as the stylesheet). */
const SHEET_QUERY = '(width < 768px)'

/** The visual viewport is this much shorter than the layout viewport: a keyboard is open. */
const KEYBOARD_MIN_HEIGHT = 120

/** A sheet dragged down by a quarter of its height is let go of. */
const SHEET_DISMISS_FRACTION = 0.25

/** Height changes inside an open sheet glide instead of jumping (the prototype's glideHeight). */
const HEIGHT_GLIDE = 'height .28s cubic-bezier(.4,0,.2,1)'

/** One line in the panel: a section head, a hairline, or a row the keyboard can land on. */
type PanelLine =
  | { kind: 'head'; id: string; label: string }
  | { kind: 'divider'; id: string }
  | {
      kind: 'row'
      id: string
      icon: IconName
      title: string
      description: string | null
      modelCode?: string
      /** `drill` draws the chevron into a sub-view, `check` marks the chosen model. */
      affordance: 'drill' | 'check' | null
      run: () => void
      /** Label, description and id, pre-lowercased for the search field. */
      haystack: string
    }
type PanelRow = Extract<PanelLine, { kind: 'row' }>

/** Keeps the rows that match and a head only while a row still sits under it. */
function filterLines(lines: PanelLine[], query: string): PanelLine[] {
  if (query.length === 0) return lines
  const out: PanelLine[] = []
  let pendingHead: PanelLine | null = null
  for (const line of lines) {
    if (line.kind === 'divider') continue
    if (line.kind === 'head') {
      pendingHead = line
      continue
    }
    if (line.haystack.indexOf(query) < 0) continue
    if (pendingHead) {
      out.push(pendingHead)
      pendingHead = null
    }
    out.push(line)
  }
  return out
}

function reducedMotion(): boolean {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
}

export interface ComposerPaletteProps {
  open: boolean
  /** The view the panel shows. `all` is the root; the rest are sub-views with a back control. */
  section: ComposerPaletteSection
  /**
   * The model chip's small sheet: only the engine view, without a way back. Its base view is the
   * engine view, so Esc and ⌫ from the model list return there and Esc there closes.
   */
  compact?: boolean
  onSectionChange: (section: ComposerPaletteSection) => void
  onOpenChange: (open: boolean) => void
  /**
   * Rows the screen still shapes for the palette. The panel reads the command rows it owns
   * (`attach-file`, `pick-dam-asset`, `new-conversation`, `model-settings`, `skill-library`) out of
   * this list, so the sentence that names the audio limit keeps its one owner in `ChatScreen`.
   */
  accessEntries: ComposerPaletteEntry[]
  models: ComposerPaletteEntry[]
  skills?: ComposerPaletteEntry[]
  paletteNotice?: string
  onSelectEntry?: (section: ComposerPaletteSection, entryId: string) => void
  /** The confirmed DAM picks of the files sub-view, handed to the screen's one attach path. */
  onPickAssets?: (picks: readonly ChatAssetPick[]) => void
  /**
   * The camera and photo tiles. Present only where files may be attached; the composer owns the two
   * file inputs (so they outlive the sheet), this only opens them.
   */
  onPickMedia?: (kind: 'camera' | 'photos') => void
  /** The record search behind "Kontext anhängen". Absent hides the row and the view. */
  onSearchContext?: ComposerContextSearch
  contextPicks?: readonly ComposerContextPick[]
  onToggleContextPick?: (pick: ComposerContextPick) => void
  enginePresets: ComposerEnginePreset[]
  /** The preset the conversation's selection equals; null when it equals none ("Custom"). */
  activeEnginePresetKey: ComposerEnginePresetKey | null
  activeModelCode: string | null
  onSelectEnginePreset?: (key: ComposerEnginePresetKey) => void
  configuration?: ComposerChatConfiguration | null
  onChangeConfiguration?: (change: { thinking?: 'on' | 'off'; effort?: string | null }) => void
  thinking?: ComposerThinkingControl | null
  onSelectThinking?: (choice: ComposerThinkingChoice) => void
}

const NO_PICKS: readonly ComposerContextPick[] = []

export function ComposerPalette({
  open,
  section,
  compact = false,
  onSectionChange,
  onOpenChange,
  accessEntries,
  models,
  skills = [],
  paletteNotice,
  onSelectEntry,
  onPickAssets,
  onPickMedia,
  onSearchContext,
  contextPicks = NO_PICKS,
  onToggleContextPick,
  enginePresets,
  activeEnginePresetKey,
  activeModelCode,
  onSelectEnginePreset,
  configuration = null,
  onChangeConfiguration,
}: ComposerPaletteProps) {
  const t = useTranslations('chat')
  const tRoot = useTranslations()
  const [query, setQuery] = useState('')
  const [activeIndex, setActiveIndex] = useState(0)
  const [contextFilter, setContextFilter] = useState<ComposerContextFilter>('all')
  /* "Custom" is a choice the reader makes, not only the absence of a matching preset. */
  const [userCustom, setUserCustom] = useState(false)
  /* null = the card follows the segment; true / false = the reader opened or closed it. */
  const [cardOverride, setCardOverride] = useState<boolean | null>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const frameRef = useRef<HTMLDivElement>(null)
  const effortContentRef = useRef<HTMLDivElement>(null)
  const searchRef = useRef<HTMLInputElement>(null)
  const dragRef = useRef<{ startY: number } | null>(null)
  /** Where the model list returns to: the engine view when it was opened from there. */
  const modelReturnRef = useRef<ComposerPaletteSection | null>(null)
  const isInsidePalette = useCallback(
    (target: EventTarget | null) =>
      target instanceof Node &&
      [panelRef.current, effortContentRef.current].some((node) => node?.contains(target)),
    []
  )

  const baseView: ComposerPaletteSection = compact ? 'engine' : 'all'
  const requested: ComposerPaletteSection = PANEL_VIEWS.indexOf(section) >= 0 ? section : baseView
  const view: ComposerPaletteSection =
    requested === 'all' ? baseView : requested === 'context' && !onSearchContext ? baseView : requested
  const isRoot = view === 'all'
  const isBase = view === baseView
  /** The staged keys read the base view as their root. */
  const keySection: ComposerPaletteSection = isBase ? 'all' : view

  const entryText = useCallback(
    (entry: ComposerPaletteEntry): string =>
      entry.label ?? (entry.labelKey ? tRoot(entry.labelKey) : entry.id),
    [tRoot]
  )
  const entryDescription = useCallback(
    (entry: ComposerPaletteEntry): string | null =>
      entry.description ?? (entry.descriptionKey ? tRoot(entry.descriptionKey) : null),
    [tRoot]
  )
  const commandEntry = useCallback(
    (id: string): ComposerPaletteEntry | undefined =>
      accessEntries.find((candidate) => candidate.id === id),
    [accessEntries]
  )

  /* A bottom sheet belongs to the screen, not to the composer: it is mounted on <body>, so no
     ancestor's transform or stacking context can shrink it or keep it under the navigation bar. */
  const [asSheet, setAsSheet] = useState(false)
  useEffect(() => {
    const query = typeof window.matchMedia === 'function' ? window.matchMedia(SHEET_QUERY) : null
    if (!query) return
    const sync = () => setAsSheet(query.matches)
    sync()
    query.addEventListener('change', sync)
    return () => query.removeEventListener('change', sync)
  }, [])

  /* The palette reads as it was opened: Custom is not remembered across openings. */
  useEffect(() => {
    if (open) return
    setUserCustom(false)
    setCardOverride(null)
    setQuery('')
    setContextFilter('all')
    modelReturnRef.current = null
  }, [open])

  const close = useCallback(() => onOpenChange(false), [onOpenChange])

  /* "Modell" row and the chip's sheet: engine, thinking and effort in one line. */
  const thinkingLabel = (value: 'on' | 'off') =>
    t(value === 'on' ? 'composer.palette.configuration.on' : 'composer.palette.configuration.off')
  const effortLabel = configuration?.effort
    ? (configuration.effortOptions.find((option) => option.value === configuration.effort)?.label ??
      configuration.effort)
    : t('composer.palette.configuration.providerDefault')
  const engineName = activeEnginePresetKey && !userCustom
    ? t(SEGMENT_LABEL_KEYS[activeEnginePresetKey])
    : (configuration?.modelLabel ?? t(SEGMENT_LABEL_KEYS.custom))
  const modelRowSubtitle = configuration
    ? t('composer.palette.rows.modelHint', {
        engine: engineName,
        thinking: thinkingLabel(configuration.thinking),
        effort: effortLabel,
      })
    : null

  /* --------------------------------------------------------------------------------------------
   * The root view's rows. A row exists only where a wired destination exists.
   * ------------------------------------------------------------------------------------------ */
  const makeRow = useCallback(
    (
      id: string,
      icon: IconName,
      title: string,
      description: string | null,
      affordance: 'drill' | 'check' | null,
      run: () => void
    ): PanelRow => ({
      kind: 'row',
      id,
      icon,
      title,
      description,
      affordance,
      run,
      haystack: `${title} ${description ?? ''} ${id}`.toLowerCase(),
    }),
    []
  )

  const rootLines = useMemo<PanelLine[]>(() => {
    const add: PanelLine[] = []
    const act: PanelLine[] = []

    if (commandEntry('pick-dam-asset')) {
      add.push(
        makeRow('pick-dam-asset', 'navigation.files', t('composer.palette.rows.fromFiles'),
          t('composer.palette.rows.fromFilesHint'), 'drill', () => onSectionChange('files'))
      )
    }
    if (onSearchContext) {
      add.push(
        makeRow('attach-context', 'action.mention', t('composer.palette.rows.context'),
          contextPicks.length > 0
            ? t('composer.palette.rows.contextPicked', { count: contextPicks.length })
            : t('composer.palette.rows.contextHint'),
          'drill', () => onSectionChange('context'))
      )
    }
    if (skills.length > 0) {
      act.push(
        makeRow('skills', 'entity.automation', t('composer.palette.section.skills'),
          t('composer.palette.rows.skillsHint', { count: skills.length }), 'drill',
          () => onSectionChange('skills'))
      )
    }
    if (configuration && modelRowSubtitle) {
      act.push(
        makeRow('engine', 'entity.aiModel', t('composer.palette.rows.model'), modelRowSubtitle, 'drill',
          () => onSectionChange('engine'))
      )
    }
    /* U1: one hairline between adding and doing, never a heading. */
    return add.length > 0 && act.length > 0 ? [...add, { kind: 'divider', id: 'divider' }, ...act] : [...add, ...act]
  }, [commandEntry, configuration, contextPicks.length, makeRow, modelRowSubtitle, onSearchContext, onSectionChange, skills.length, t])

  /* Commands the root no longer shows as rows but a typed search still finds. */
  const commandLines = useMemo<PanelLine[]>(() => {
    const lines: PanelLine[] = []
    const upload = commandEntry('attach-file')
    if (upload) {
      lines.push(
        makeRow('attach-file', 'action.upload', t('composer.palette.rows.upload'), entryDescription(upload), null,
          () => {
            onSelectEntry?.('access', 'attach-file')
            close()
          })
      )
    }
    const newConversation = commandEntry('new-conversation')
    if (newConversation) {
      lines.push(
        makeRow('new-conversation', 'action.create', entryText(newConversation),
          t('composer.palette.rows.newConversationHint'), null,
          () => onSelectEntry?.('access', 'new-conversation'))
      )
    }
    return lines
  }, [close, commandEntry, entryDescription, entryText, makeRow, onSelectEntry, t])

  const skillRows = useMemo<PanelRow[]>(
    () =>
      skills.map((skill) =>
        makeRow(skill.id, 'entity.automation', entryText(skill), entryDescription(skill), null,
          () => onSelectEntry?.('skills', skill.id))
      ),
    [entryDescription, entryText, makeRow, onSelectEntry, skills]
  )

  const skillLines = useMemo<PanelLine[]>(() => {
    const lines: PanelLine[] = [...skillRows]
    if (commandEntry('skill-library')) {
      lines.push(
        makeRow('skill-library', 'action.peek', t('composer.palette.commands.skills'), null, 'drill',
          () => onSelectEntry?.('access', 'skill-library'))
      )
    }
    return lines
  }, [commandEntry, makeRow, onSelectEntry, skillRows, t])

  /* Choosing a model starts a selection of the reader's own: the sheet returns to where the list was
     opened from (the engine view, or the root after a typed search), where the summary line and the
     card now say what was chosen. */
  const chooseModel = useCallback(
    (id: string) => {
      onSelectEntry?.('model', id)
      setQuery('')
      setUserCustom(true)
      setCardOverride(null)
      const back = modelReturnRef.current ?? baseView
      modelReturnRef.current = null
      onSectionChange(back)
    },
    [baseView, onSectionChange, onSelectEntry]
  )

  const modelRows = useMemo<PanelRow[]>(
    () =>
      models.map((model) => ({
        ...makeRow(model.id, 'entity.aiModel', entryText(model),
          entryDescription(model) ?? t('composer.palette.modelRowSubtitle'),
          model.id === activeModelCode ? 'check' : null, () => chooseModel(model.id)),
        modelCode: model.id,
      })),
    [activeModelCode, chooseModel, entryDescription, entryText, makeRow, models, t]
  )

  const modelLines = useMemo<PanelLine[]>(() => {
    const lines: PanelLine[] = [...modelRows]
    if (commandEntry('model-settings')) {
      lines.push(
        makeRow('model-settings', 'navigation.settings', t('actions.configureAiRuntime'), null, null,
          () => onSelectEntry?.('access', 'model-settings'))
      )
    }
    return lines
  }, [commandEntry, makeRow, modelRows, onSelectEntry, t])

  const trimmedQuery = query.trim().toLowerCase()

  /* A typed query on the root view searches everything the panel can do: the models first, then
     the skills, then the commands. */
  const searchLines = useMemo<PanelLine[]>(() => {
    if (trimmedQuery.length === 0) return []
    return filterLines(
      [
        { kind: 'head', id: 'head-models', label: t('composer.palette.section.models') },
        ...modelRows,
        { kind: 'head', id: 'head-skills', label: t('composer.palette.section.skills') },
        ...skillRows,
        { kind: 'head', id: 'head-access', label: t('composer.palette.section.access') },
        ...rootLines.filter((line) => line.kind === 'row'),
        ...commandLines,
      ],
      trimmedQuery
    )
  }, [commandLines, modelRows, rootLines, skillRows, t, trimmedQuery])

  const lines = useMemo<PanelLine[]>(() => {
    if (view === 'files' || view === 'engine' || view === 'context') return []
    if (view === 'all') return trimmedQuery ? searchLines : rootLines
    return filterLines(view === 'skills' ? skillLines : modelLines, trimmedQuery)
  }, [modelLines, rootLines, searchLines, skillLines, trimmedQuery, view])

  const rows = lines.filter((line): line is PanelRow => line.kind === 'row')
  const listView = view !== 'files' && view !== 'engine' && view !== 'context'
  const rowCount = listView ? rows.length : 0
  const boundedActive = Math.min(activeIndex, Math.max(0, rows.length - 1))

  useEffect(() => {
    setActiveIndex(0)
  }, [view, trimmedQuery])

  /* The panel is its own focus scope: the search field takes the arrival on a desk, the panel on a
     touch screen (the keyboard must not open by itself and take half the screen). */
  useEffect(() => {
    if (!open) return
    const touch = typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches
    if (touch || !searchRef.current) panelRef.current?.focus({ preventScroll: true })
    else searchRef.current.focus()
  }, [open])

  /* On a phone the sheet is pinned to the VISUAL viewport. iOS Safari keeps the layout viewport and
     scrolls it under the keyboard, so the frame sits at `offsetTop + height` of the visual viewport
     and the sheet hangs upward from there. */
  useEffect(() => {
    if (!open) return
    const frame = frameRef.current
    const viewport = window.visualViewport
    if (!frame || !viewport) return
    const follow = () => {
      frame.style.setProperty('--palette-vv-top', `${viewport.offsetTop}px`)
      frame.style.setProperty('--palette-vv-height', `${viewport.height}px`)
      frame.dataset.keyboard = window.innerHeight - viewport.height > KEYBOARD_MIN_HEIGHT ? 'true' : 'false'
    }
    follow()
    viewport.addEventListener('resize', follow)
    viewport.addEventListener('scroll', follow)
    window.addEventListener('scroll', follow)
    return () => {
      viewport.removeEventListener('resize', follow)
      viewport.removeEventListener('scroll', follow)
      window.removeEventListener('scroll', follow)
      frame.style.removeProperty('--palette-vv-top')
      frame.style.removeProperty('--palette-vv-height')
      delete frame.dataset.keyboard
    }
  }, [open, asSheet])

  /* --------------------------------------------------------------------------------------------
   * Sub-view heights (decided 2026-12-09): a list sub-view keeps the root sheet's height, the engine
   * view fits its content up to it, and every change glides unless motion is reduced.
   * ------------------------------------------------------------------------------------------ */
  const lastHeightRef = useRef(0)
  const rootHeightRef = useRef<number | null>(null)
  const previousViewRef = useRef(view)
  const [baseHeight, setBaseHeight] = useState<number | null>(null)

  useLayoutEffect(() => {
    const previous = previousViewRef.current
    previousViewRef.current = view
    if (previous === view) return
    if (previous === baseView && view !== baseView) {
      rootHeightRef.current = lastHeightRef.current || null
      setBaseHeight(rootHeightRef.current)
    } else if (view === baseView) {
      rootHeightRef.current = null
      setBaseHeight(null)
    }
  }, [baseView, view])

  useEffect(() => {
    if (open) return
    rootHeightRef.current = null
    setBaseHeight(null)
    lastHeightRef.current = 0
  }, [open])

  const panelSizeStyle: CSSProperties | undefined =
    baseHeight && view !== baseView
      ? LIST_VIEWS.indexOf(view) >= 0
        ? { height: `${baseHeight}px` }
        : { maxHeight: `${baseHeight}px` }
      : undefined
  /** The inline height this render asks for; a glide always hands the panel back to it. */
  const renderedHeightRef = useRef('')
  renderedHeightRef.current = typeof panelSizeStyle?.height === 'string' ? panelSizeStyle.height : ''
  /** The glide in flight, so the next commit can cancel it instead of leaving the height pinned. */
  const glideRef = useRef<{ panel: HTMLDivElement; done: (event: TransitionEvent) => void } | null>(null)

  const cancelGlide = useCallback(() => {
    const glide = glideRef.current
    if (!glide) return
    glideRef.current = null
    glide.panel.removeEventListener('transitionend', glide.done)
    glide.panel.style.transition = ''
    glide.panel.style.height = renderedHeightRef.current
  }, [])

  /* Glide from the height the panel showed to the one this commit gives it. A glide still running
     is cancelled first: its current height is where the next one starts, and the panel goes back to
     the height React asks for, so a later change (the card opening) still resizes it. */
  useLayoutEffect(() => {
    const panel = panelRef.current
    if (!panel) {
      cancelGlide()
      return
    }
    const from = glideRef.current ? panel.getBoundingClientRect().height : lastHeightRef.current
    cancelGlide()
    const to = panel.offsetHeight
    lastHeightRef.current = to
    if (!from || Math.abs(to - from) < 2 || reducedMotion() || dragRef.current) return
    panel.style.height = `${from}px`
    void panel.offsetHeight
    panel.style.transition = HEIGHT_GLIDE
    panel.style.height = `${to}px`
    const done = (event: TransitionEvent) => {
      if (event.propertyName !== 'height') return
      cancelGlide()
    }
    glideRef.current = { panel, done }
    panel.addEventListener('transitionend', done)
  })

  /* A closing panel leaves no glide behind. */
  useEffect(() => () => cancelGlide(), [cancelGlide])

  // Dismiss immediately for both mouse and touch. A delayed outside dismissal is consumed by the
  // mobile keyboard; the close still goes through the same open-change path.
  useEffect(() => {
    if (!open) return
    const dismissOutside = (event: PointerEvent) => {
      const dialog = panelRef.current
      if (event.target instanceof Node && dialog && !isInsidePalette(event.target)) {
        onOpenChange(false)
      }
    }
    document.addEventListener('pointerdown', dismissOutside, { capture: true })
    return () => document.removeEventListener('pointerdown', dismissOutside, { capture: true })
  }, [open, onOpenChange, isInsidePalette])

  const goBack = useCallback(() => {
    setQuery('')
    if (view === 'model' && modelReturnRef.current) {
      const back = modelReturnRef.current
      modelReturnRef.current = null
      onSectionChange(back)
      return
    }
    onSectionChange(baseView)
  }, [baseView, onSectionChange, view])

  /**
   * Esc is staged: clear the query, then leave the sub-view, then close. One press does exactly
   * one of them, so a reader never loses a typed query and the panel in one key.
   *
   * The listener sits on the document in the capture phase, not on the panel: a click on a row
   * that unmounts (a drill) leaves the focus on `<body>`, and a panel that only hears keys inside
   * itself would swallow the one key that gets the reader out.
   */
  const escapeStateRef = useRef({ open, query, keySection })
  escapeStateRef.current = { open, query, keySection }
  const goBackRef = useRef(goBack)
  goBackRef.current = goBack

  useEffect(() => {
    const handleEscapeCapture = (event: globalThis.KeyboardEvent) => {
      const state = escapeStateRef.current
      if (!state.open || event.key !== COMPOSER_KEYS.escape) return
      if (panelRef.current?.querySelector('[role="combobox"][aria-expanded="true"]')) return

      const stage = resolvePaletteEscape({ query: state.query, section: state.keySection })
      if (stage === 'close') {
        onOpenChange(false)
        return
      }
      event.preventDefault()
      event.stopPropagation()
      if (stage === 'clearQuery') setQuery('')
      else goBackRef.current()
    }

    document.addEventListener('keydown', handleEscapeCapture, true)
    return () => document.removeEventListener('keydown', handleEscapeCapture, true)
  }, [onOpenChange])

  const handlePanelKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>) => {
      // React bubbles portal events through this panel; Radix owns its option navigation.
      if (
        event.target instanceof Node &&
        !panelRef.current?.contains(event.target) &&
        isInsidePalette(event.target)
      )
        return
      if (event.key === COMPOSER_KEYS.tab) {
        const focusables = Array.from(
          panelRef.current?.querySelectorAll<HTMLElement>('button:not([disabled]), input, a[href]') ?? []
        )
        if (focusables.length === 0) return
        const first = focusables[0]
        const last = focusables[focusables.length - 1]
        const current = document.activeElement
        if (event.shiftKey && current === first) {
          event.preventDefault()
          last?.focus()
        } else if (!event.shiftKey && current === last) {
          event.preventDefault()
          first?.focus()
        }
        return
      }

      /* Enter on a focused row is that row's own click; only the search field drives the active
         row, so one press never runs two rows. */
      const fromSearch = event.target === searchRef.current
      if (event.key === COMPOSER_KEYS.enter && fromSearch) {
        const active = rows[boundedActive]
        if (!active) return
        event.preventDefault()
        active.run()
        return
      }

      if (event.key === COMPOSER_KEYS.arrowDown || event.key === COMPOSER_KEYS.arrowUp) {
        if (rows.length === 0) return
        event.preventDefault()
        const delta = event.key === COMPOSER_KEYS.arrowDown ? 1 : -1
        setActiveIndex((current) => (current + delta + rows.length) % rows.length)
      }
    },
    [boundedActive, rows, isInsidePalette]
  )

  /**
   * ⌫ on an empty query in a sub-view goes back one level. With characters in the query the key is
   * left alone and deletes them, which is what a search field owes.
   */
  const handleSearchKeyDown = useCallback(
    (event: KeyboardEvent<HTMLInputElement>) => {
      if (event.key !== COMPOSER_KEYS.backspace) return
      if (resolvePaletteBackspace({ query, section: keySection }) !== 'leaveScope') return
      event.preventDefault()
      goBack()
    },
    [goBack, keySection, query]
  )

  /** The engine block is not a row list. Its own keys must not reach the row navigation. */
  const handleEngineKeyDown = useCallback((event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === COMPOSER_KEYS.escape || event.key === COMPOSER_KEYS.tab) return
    event.stopPropagation()
  }, [])

  /* The sheet's grabber: a pull downwards follows the finger and lets go of the sheet past a
     quarter of its height. */
  const handleGrabStart = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    dragRef.current = { startY: event.clientY }
    event.currentTarget.setPointerCapture(event.pointerId)
  }, [])
  const handleGrabMove = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    const panel = panelRef.current
    if (!dragRef.current || !panel) return
    const pull = Math.max(0, event.clientY - dragRef.current.startY)
    panel.style.animation = 'none'
    panel.style.transform = `translateY(${pull}px)`
  }, [])
  const handleGrabEnd = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      const panel = panelRef.current
      if (!dragRef.current || !panel) return
      const pull = Math.max(0, event.clientY - dragRef.current.startY)
      dragRef.current = null
      panel.style.transform = ''
      panel.style.animation = ''
      if (pull > panel.offsetHeight * SHEET_DISMISS_FRACTION) onOpenChange(false)
    },
    [onOpenChange]
  )

  if (!open) return null

  const viewLabel =
    view === 'files' || view === 'skills' || view === 'model' || view === 'context'
      ? t(VIEW_LABEL_KEYS[view])
      : null
  const descriptionId = 'sara-chat-palette-description'
  const cardId = 'sara-chat-palette-card'

  const activeSegment: Segment = userCustom ? 'custom' : (activeEnginePresetKey ?? 'custom')
  const cardOpen = cardOverride ?? activeSegment === 'custom'
  const showCard = Boolean(configuration) && cardOpen
  const presetAvailable = (key: ComposerEnginePresetKey) =>
    enginePresets.some((preset) => preset.key === key)
  const chooseSegment = (segment: Segment) => {
    setCardOverride(null)
    if (segment === 'custom') {
      setUserCustom(true)
      return
    }
    if (!presetAvailable(segment)) return
    setUserCustom(false)
    onSelectEnginePreset?.(segment)
  }

  const fileTile = Boolean(onPickMedia) && Boolean(commandEntry('attach-file'))
  const showTiles = isRoot && trimmedQuery.length === 0 && Boolean(onPickMedia)
  const showSearch = view !== 'engine'
  const unavailableModelsEntry = commandEntry(MODELS_UNAVAILABLE_PALETTE_ENTRY_ID)
  const unavailableModelsAction = unavailableModelsEntry?.href ? (
    <Button asChild variant="ghost" appearance="link" size="md" align="start" data-models-unavailable="">
      {/* The compatibility redirect sets the API providers fragment on document navigation. */}
      <a href={unavailableModelsEntry.href}>{entryText(unavailableModelsEntry)}</a>
    </Button>
  ) : null

  const engineBlock = configuration ? (
    <div
      className={styles.engine}
      onKeyDown={handleEngineKeyDown}
      data-sara-chat-engine=""
      data-sara-chat-configuration=""
    >
      <div className={styles.segments} role="group" aria-label={t('composer.palette.engine.legend')}>
        {SEGMENTS.map((segment) => (
          <button
            key={segment}
            type="button"
            className={styles.segment}
            aria-pressed={segment === activeSegment}
            aria-describedby={segment !== 'custom' && !presetAvailable(segment) ? `${cardId}-${segment}` : undefined}
            disabled={segment !== 'custom' && !presetAvailable(segment)}
            onClick={() => chooseSegment(segment)}
          >
            {t(SEGMENT_LABEL_KEYS[segment])}
          </button>
        ))}
      </div>
      {/* A greyed choice says why. An empty list is still loading, so nothing is claimed about it. */}
      {SEGMENTS.map((segment) => segment !== 'custom' && enginePresets.length > 0 && !presetAvailable(segment) ? (
        <p key={segment} id={`${cardId}-${segment}`} className={styles.cardHint}>
          {t('composer.palette.engine.unavailable', { preset: t(SEGMENT_LABEL_KEYS[segment]) })}
        </p>
      ) : null)}
      {/* Chevron rule (owner): the chevron shows the state AFTER the tap. Collapsed it points down
          (tap opens the card), expanded it points up (tap folds it). */}
      <button
        type="button"
        className={styles.summary}
        aria-expanded={cardOpen}
        aria-controls={cardId}
        title={t('composer.palette.configuration.summaryToggle')}
        onClick={() => setCardOverride(!cardOpen)}
      >
        <span className={styles.summaryText} aria-live="polite">
          {configuration.detail}
        </span>
        <span className={styles.summaryChevron}>
          <SaraIcon name={cardOpen ? 'navigation.chevronUp' : 'action.expand'} size="md" decorative />
        </span>
      </button>

      {showCard ? (
        <>
          <div
            id={cardId}
            className={styles.card}
            role="group"
            aria-label={t('composer.palette.configuration.legend')}
          >
            <button
              type="button"
              className={styles.cardRow}
              onClick={() => {
                modelReturnRef.current = 'engine'
                onSectionChange('model')
              }}
              disabled={models.length === 0 && !unavailableModelsAction}
            >
              <span className={styles.cardLabel}>{t('composer.palette.configuration.model')}</span>
              <span className={styles.cardValue}>
                {configuration.modelLabel ?? ''}
                <SaraIcon name="action.collapse" size="md" decorative />
              </span>
            </button>
            <div className={styles.cardRow}>
              <span className={styles.cardLabel} id="chat-thinking-label">
                {t('composer.palette.configuration.thinking')}
              </span>
              <Switch
                checked={configuration.thinking === 'on'}
                disabled={configuration.saving || configuration.thinkingDisabled}
                aria-labelledby="chat-thinking-label"
                onCheckedChange={(checked) =>
                  onChangeConfiguration?.({ thinking: checked ? 'on' : 'off' })
                }
              />
            </div>
            <div className={styles.cardRow}>
              <span className={styles.cardLabel} id="chat-effort-label">
                {t('composer.palette.configuration.effort')}
              </span>
              <div className={styles.cardSelect}>
                <Select
                  value={configuration.effort ?? '__provider_default__'}
                  disabled={configuration.saving || configuration.effortDisabled}
                  onValueChange={(effort) =>
                    onChangeConfiguration?.({
                      effort: effort === '__provider_default__' ? null : effort,
                    })
                  }
                >
                  <SelectTrigger size="md" className={styles.cardTrigger} aria-labelledby="chat-effort-label">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent ref={effortContentRef}>
                    <SelectItem value="__provider_default__">
                      {t('composer.palette.configuration.providerDefault')}
                    </SelectItem>
                    {configuration.effortOptions.map((option) => (
                      <SelectItem key={option.value} value={option.value}>
                        {option.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            </div>
          </div>
          {configuration.thinkingDisabled && configuration.thinkingReason ? (
            <p className={styles.cardHint}>{configuration.thinkingReason}</p>
          ) : configuration.effortDisabled && configuration.effortReason ? (
            <p className={styles.cardHint}>{configuration.effortReason}</p>
          ) : null}
        </>
      ) : null}
      <p className={styles.scope}>{t('composer.palette.configuration.scope')}</p>
      {unavailableModelsAction}
    </div>
  ) : (
    <p className={styles.unconfigured}>{t('composer.palette.configuration.unavailable')}</p>
  )

  const surface = (
    <>
      <div className={styles.scrim} aria-hidden="true" data-sara-chat-palette-scrim="" />
      <div ref={frameRef} className={styles.frame} data-sara-chat-palette-frame="">
      <div
        ref={panelRef}
        className={styles.panel}
        style={panelSizeStyle}
        role="dialog"
        aria-modal="true"
        aria-label={t('composer.palette.label')}
        aria-describedby={descriptionId}
        tabIndex={-1}
        onKeyDown={handlePanelKeyDown}
        data-sara-chat-palette=""
        data-view={view}
        data-compact={compact ? 'true' : undefined}
      >
        <div
          className={styles.grabber}
          aria-hidden="true"
          onPointerDown={handleGrabStart}
          onPointerMove={handleGrabMove}
          onPointerUp={handleGrabEnd}
          onPointerCancel={handleGrabEnd}
          data-sara-chat-palette-grabber=""
        />
        <p id={descriptionId} className={styles.srOnly}>
          {t('composer.palette.description')}
        </p>
        {listView ? (
          <p className={styles.srOnly} role="status">
            {t('composer.palette.resultCount', { count: rowCount })}
          </p>
        ) : null}

        {paletteNotice ? (
          <p className={styles.notice} role="status">
            {paletteNotice}
          </p>
        ) : null}

        {view === 'engine' ? (
          <div className={styles.engineView} data-sara-chat-palette-list="">
            {engineBlock}
          </div>
        ) : (
          <div className={styles.list} data-sara-chat-palette-list="">
            {view === 'files' ? (
              <ComposerAssetPickerPanel active={open} search={query} onPick={onPickAssets} />
            ) : view === 'context' && onSearchContext ? (
              <ComposerContextList
                active={open}
                query={query}
                filter={contextFilter}
                search={onSearchContext}
                picks={contextPicks}
                onTogglePick={(pick) => onToggleContextPick?.(pick)}
              />
            ) : (
              <>
                {showTiles ? (
                  /* S2: three tiles on top. They feed the one upload path the file pick and a
                     paste use; the panel closes on a tap, the file dialog takes over. */
                  <div className={styles.tiles}>
                    <button
                      type="button"
                      className={styles.tile}
                      onClick={() => {
                        onPickMedia?.('camera')
                        close()
                      }}
                    >
                      <SaraIcon name="action.camera" size="md" decorative />
                      <span>{t('composer.palette.tiles.camera')}</span>
                    </button>
                    <button
                      type="button"
                      className={styles.tile}
                      onClick={() => {
                        onPickMedia?.('photos')
                        close()
                      }}
                    >
                      <SaraIcon name="editor.image" size="md" decorative />
                      <span>{t('composer.palette.tiles.photos')}</span>
                    </button>
                    {fileTile ? (
                      <button
                        type="button"
                        className={styles.tile}
                        title={entryDescription(commandEntry('attach-file')!) ?? undefined}
                        onClick={() => {
                          onSelectEntry?.('access', 'attach-file')
                          close()
                        }}
                      >
                        <SaraIcon name="action.upload" size="md" decorative />
                        <span>{t('composer.palette.tiles.file')}</span>
                      </button>
                    ) : null}
                  </div>
                ) : null}
                {lines.map((line) =>
                  line.kind === 'head' ? (
                    <p key={line.id} className={styles.head}>
                      {line.label}
                    </p>
                  ) : line.kind === 'divider' ? (
                    <div key={line.id} className={styles.divider} role="separator" />
                  ) : (
                    <button
                      key={line.id}
                      type="button"
                      className={styles.row}
                      data-active={rows.indexOf(line) === boundedActive ? 'true' : undefined}
                      data-selected={line.affordance === 'check' ? 'true' : undefined}
                      data-palette-model={line.modelCode}
                      aria-current={line.affordance === 'check' ? 'true' : undefined}
                      onMouseEnter={() => setActiveIndex(rows.indexOf(line))}
                      onClick={line.run}
                    >
                      <span className={styles.iconTile}>
                        <SaraIcon name={line.icon} size="md" decorative />
                      </span>
                      <span className={styles.rowText}>
                        <span className={styles.rowTitle}>{line.title}</span>
                        {line.description ? (
                          <span className={styles.rowDescription}>{line.description}</span>
                        ) : null}
                      </span>
                      {line.affordance === 'drill' ? (
                        <span className={styles.rowChevron}>
                          <SaraIcon name="action.collapse" size="md" decorative />
                        </span>
                      ) : null}
                      {line.affordance === 'check' ? (
                        <span className={styles.rowCheck}>
                          <SaraIcon name="action.approve" size="md" decorative />
                        </span>
                      ) : null}
                    </button>
                  )
                )}
                {rowCount === 0 && !showTiles && !paletteNotice ? (
                  <p className={styles.unconfigured}>
                    {trimmedQuery ? t('composer.palette.empty') : t('composer.palette.unconfigured')}
                  </p>
                ) : null}
                {view === 'model' || (isRoot && !trimmedQuery && configuration)
                  ? unavailableModelsAction
                  : null}
              </>
            )}
          </div>
        )}

        {view === 'context' && onSearchContext ? (
          <ComposerContextFilters filter={contextFilter} onFilterChange={setContextFilter} />
        ) : null}

        {showSearch ? (
          <div className={styles.searchBlock}>
            {viewLabel ? (
              <button
                type="button"
                className={styles.backButton}
                onClick={goBack}
                aria-label={t('composer.palette.backTo', { view: viewLabel })}
                title={t('composer.palette.backTitle')}
              >
                <SaraIcon name="navigation.back" size="sm" decorative />
                <span>{viewLabel}</span>
              </button>
            ) : null}
            <div className={styles.searchBox}>
              <SaraIcon name="action.search" size="lg" decorative />
              <input
                ref={searchRef}
                type="text"
                className={styles.searchField}
                value={query}
                onChange={(event) => {
                  setQuery(event.target.value)
                  setActiveIndex(0)
                }}
                onKeyDown={handleSearchKeyDown}
                placeholder={
                  view === 'files'
                    ? t('composer.palette.assetPicker.searchPlaceholder')
                    : view === 'context'
                      ? t('composer.context.searchPlaceholder')
                      : t('composer.palette.searchPlaceholder')
                }
                aria-label={t('composer.palette.label')}
              />
              {query ? (
                <button
                  type="button"
                  className={styles.searchClear}
                  aria-label={t('composer.palette.clearSearch')}
                  onClick={() => {
                    setQuery('')
                    searchRef.current?.focus()
                  }}
                >
                  <SaraIcon name="action.close" size="md" decorative />
                </button>
              ) : (
                <span className={styles.escHint} aria-hidden="true">
                  esc
                </span>
              )}
            </div>
          </div>
        ) : !compact ? (
          /* G1: the engine view's way back sits at the bottom, where the search field would be. */
          <div className={styles.engineBack}>
            <button
              type="button"
              className={styles.backButton}
              onClick={goBack}
              title={t('composer.palette.backTitle')}
            >
              <SaraIcon name="navigation.back" size="sm" decorative />
              <span>{t('composer.palette.backLabel')}</span>
            </button>
          </div>
        ) : null}
      </div>
      </div>
    </>
  )

  return asSheet ? createPortal(surface, document.body) : surface
}
