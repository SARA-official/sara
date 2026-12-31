'use client'

import * as React from 'react'

import { SaraIcon } from '../../icons'
import type { IconName } from '../../icons'
import { cn } from '../../utilities/cn'

import styles from './RichTextToolbar.module.css'

/** Every command the toolbar can send to the editor. `block` carries a RichTextBlock as value. */
export type RichTextCommand =
  | 'bold'
  | 'italic'
  | 'underline'
  | 'strike'
  | 'bulletList'
  | 'orderedList'
  | 'alignLeft'
  | 'alignCenter'
  | 'alignRight'
  | 'alignJustify'
  | 'indent'
  | 'outdent'
  | 'block'
  | 'undo'
  | 'redo'
  | 'fontFamily'
  | 'fontSize'
  | 'textColor'
  | 'highlight'
  | 'table'
  | 'image'
  | 'horizontalRule'
  | 'clearFormatting'
  | 'taskList'
  | 'blockquote'
  | 'inlineCode'
  | 'codeBlock'

export type RichTextBlock = 'paragraph' | 'h1' | 'h2' | 'h3' | 'h4'
export type RichTextDensity = 'compact' | 'wide' | 'touch'

/** Commands of the "More" popover that may be switched on one by one with `implemented`. */
export type RichTextMoreCommand =
  | 'fontFamily'
  | 'fontSize'
  | 'textColor'
  | 'highlight'
  | 'table'
  | 'image'
  | 'horizontalRule'
  | 'clearFormatting'

export interface RichTextToolbarState {
  bold?: boolean
  italic?: boolean
  underline?: boolean
  strike?: boolean
  bulletList?: boolean
  orderedList?: boolean
  alignLeft?: boolean
  alignCenter?: boolean
  alignRight?: boolean
  alignJustify?: boolean
  block?: RichTextBlock
  link?: boolean
  taskList?: boolean
  blockquote?: boolean
  inlineCode?: boolean
  canUndo?: boolean
  canRedo?: boolean
}

/** A group is rendered unless its flag is exactly `false`. */
export interface RichTextFeatures {
  format?: boolean
  block?: boolean
  lists?: boolean
  align?: boolean
  indent?: boolean
  link?: boolean
  history?: boolean
  more?: boolean
}

export interface RichTextToolbarCopy {
  toolbar: string
  bold: string
  italic: string
  underline: string
  strike: string
  block: string
  paragraph: string
  h1: string
  h2: string
  h3: string
  bulletList: string
  orderedList: string
  alignLeft: string
  alignCenter: string
  alignRight: string
  alignJustify: string
  indent: string
  outdent: string
  link: string
  linkUrl: string
  linkPlaceholder: string
  linkApply: string
  linkCancel: string
  linkRemove: string
  more: string
  undo: string
  redo: string
  fontFamily: string
  fontSize: string
  textColor: string
  highlight: string
  table: string
  image: string
  horizontalRule: string
  clearFormatting: string
  /** Only for the commands of a note editor; needed when `commands` names them. */
  h4?: string
  taskList?: string
  blockquote?: string
  inlineCode?: string
  codeBlock?: string
  /** Tooltip of a More item that has no implementation yet. */
  unavailable: string
}

export interface RichTextToolbarProps extends Omit<React.HTMLAttributes<HTMLDivElement>, 'children'> {
  state: RichTextToolbarState
  onCommand: (name: RichTextCommand, value?: string) => void
  copy: RichTextToolbarCopy
  density?: RichTextDensity
  /**
   * `default` keeps the bar as it is. `plain` is a flat row for a host that owns the surface: a hairline
   * above and below the full width, the buttons inset by one content step, no radius or frame.
   * `bare` has no ground and no line at all and is as wide as its content, for a host bar that owns the surface.
   */
  appearance?: 'default' | 'plain' | 'bare'
  /**
   * The commands the editor knows. Without it the bar shows the mail set. With it exactly these exist, in the order of
   * the bar; `taskList`, `blockquote`, `inlineCode` and `codeBlock` appear only this way.
   */
  commands?: readonly (RichTextCommand | 'link')[]
  /** These move into the More popover while the bar is narrower than `narrowBelow`; otherwise every command is inline. */
  moreCommands?: readonly (RichTextCommand | 'link')[]
  /** Width in px under which `moreCommands` move. Default 620. */
  narrowBelow?: number
  /** Highest heading of the block select is always h1; `4` adds h4 (needs `copy.h4`). Default 3. */
  headingLevels?: 3 | 4
  features?: RichTextFeatures
  /** Shortcut text per command, for example `{ bold: 'Cmd/Ctrl+B' }`; appended to the tooltip. */
  shortcuts?: Partial<Record<RichTextCommand | 'link', string>>
  /** More items that are wired up. Default: horizontalRule and clearFormatting only. */
  implemented?: Partial<Record<RichTextMoreCommand, boolean>>
  /** Pins the toolbar to the top of its scroll container. */
  sticky?: boolean
  /** The link row is controlled by the host. */
  linkOpen?: boolean
  onLinkOpenChange?: (open: boolean) => void
  /** URL of the link under the selection, if any; seeds the field when the row opens. */
  linkUrl?: string
  onApplyLink?: (url: string) => void
  onRemoveLink?: () => void
  /** Where the More popover opens. Default: below, above in touch density. */
  popoverSide?: 'below' | 'above'
}

const DEFAULT_IMPLEMENTED: Record<RichTextMoreCommand, boolean> = {
  fontFamily: false,
  fontSize: false,
  textColor: false,
  highlight: false,
  table: false,
  image: false,
  horizontalRule: true,
  clearFormatting: true,
}

interface ToolDef {
  key: RichTextCommand | 'link'
  icon: IconName
  label: keyof RichTextToolbarCopy
  pressed?: keyof RichTextToolbarState
}

const FORMAT: ToolDef[] = [
  { key: 'bold', icon: 'editor.bold', label: 'bold', pressed: 'bold' },
  { key: 'italic', icon: 'editor.italic', label: 'italic', pressed: 'italic' },
  { key: 'underline', icon: 'editor.underline', label: 'underline', pressed: 'underline' },
  { key: 'strike', icon: 'editor.strike', label: 'strike', pressed: 'strike' },
]
const LISTS: ToolDef[] = [
  { key: 'bulletList', icon: 'editor.bulletList', label: 'bulletList', pressed: 'bulletList' },
  { key: 'orderedList', icon: 'editor.orderedList', label: 'orderedList', pressed: 'orderedList' },
  { key: 'taskList', icon: 'editor.taskList', label: 'taskList', pressed: 'taskList' },
]
const QUOTES: ToolDef[] = [
  { key: 'blockquote', icon: 'editor.blockquote', label: 'blockquote', pressed: 'blockquote' },
  { key: 'inlineCode', icon: 'editor.inlineCode', label: 'inlineCode', pressed: 'inlineCode' },
  { key: 'codeBlock', icon: 'editor.codeBlock', label: 'codeBlock' },
]
const LINK: ToolDef = { key: 'link', icon: 'editor.link', label: 'link', pressed: 'link' }
/** Not part of the mail set: they exist only when `commands` names them. */
const OPT_IN: ReadonlySet<string> = new Set(['taskList', 'blockquote', 'inlineCode', 'codeBlock'])
const ALIGN: ToolDef[] = [
  { key: 'alignLeft', icon: 'editor.alignLeft', label: 'alignLeft', pressed: 'alignLeft' },
  { key: 'alignCenter', icon: 'editor.alignCenter', label: 'alignCenter', pressed: 'alignCenter' },
  { key: 'alignRight', icon: 'editor.alignRight', label: 'alignRight', pressed: 'alignRight' },
  { key: 'alignJustify', icon: 'editor.alignJustify', label: 'alignJustify', pressed: 'alignJustify' },
]
const INDENT: ToolDef[] = [
  { key: 'outdent', icon: 'editor.outdent', label: 'outdent' },
  { key: 'indent', icon: 'editor.indent', label: 'indent' },
]
const MORE_GROUPS: ToolDef[][] = [
  [
    { key: 'fontFamily', icon: 'editor.fontFamily', label: 'fontFamily' },
    { key: 'fontSize', icon: 'editor.fontSize', label: 'fontSize' },
    { key: 'textColor', icon: 'editor.textColor', label: 'textColor' },
    { key: 'highlight', icon: 'editor.highlight', label: 'highlight' },
  ],
  [
    { key: 'table', icon: 'editor.table', label: 'table' },
    { key: 'image', icon: 'editor.image', label: 'image' },
    { key: 'horizontalRule', icon: 'editor.horizontalRule', label: 'horizontalRule' },
    { key: 'clearFormatting', icon: 'editor.clearFormatting', label: 'clearFormatting' },
  ],
]

const BLOCKS: RichTextBlock[] = ['paragraph', 'h1', 'h2', 'h3', 'h4']

function enabledItems(root: HTMLElement | null, selector: string): HTMLElement[] {
  if (!root) return []
  return Array.from(root.querySelectorAll<HTMLElement>(selector)).filter(
    (el) => !(el as HTMLButtonElement).disabled && el.getAttribute('aria-disabled') !== 'true'
  )
}

export const RichTextToolbar = React.forwardRef<HTMLDivElement, RichTextToolbarProps>(
  function RichTextToolbar(
    {
      state,
      onCommand,
      copy,
      density = 'compact',
      appearance = 'default',
      features,
      shortcuts,
      implemented,
      sticky = false,
      linkOpen = false,
      onLinkOpenChange,
      linkUrl = '',
      onApplyLink,
      onRemoveLink,
      popoverSide,
      commands,
      moreCommands,
      narrowBelow = 620,
      headingLevels = 3,
      className,
      ...rest
    },
    ref
  ) {
    const on = (key: keyof RichTextFeatures) => features?.[key] !== false
    const inline = density !== 'compact'
    const touch = density === 'touch'
    const side = popoverSide ?? (touch ? 'above' : 'below')
    const impl = { ...DEFAULT_IMPLEMENTED, ...implemented }
    const uid = React.useId()
    const allowed = (key: ToolDef['key']) => (commands ? commands.includes(key) : !OPT_IN.has(key))
    const [narrow, setNarrow] = React.useState(false)
    const moved = (key: ToolDef['key']) => narrow && (moreCommands?.includes(key) ?? false)
    const inBar = (defs: ToolDef[]) => defs.filter((def) => allowed(def.key) && !moved(def.key))
    const inMore = (defs: ToolDef[]) => defs.filter((def) => allowed(def.key) && moved(def.key))

    const rootRef = React.useRef<HTMLDivElement | null>(null)
    const barRef = React.useRef<HTMLDivElement | null>(null)
    const moreBtnRef = React.useRef<HTMLButtonElement | null>(null)
    const popRef = React.useRef<HTMLDivElement | null>(null)
    const urlRef = React.useRef<HTMLInputElement | null>(null)
    const measures = moreCommands !== undefined
    React.useEffect(() => {
      const root = rootRef.current
      // The room of the host decides: a bare bar is only as wide as its own buttons.
      const room = appearance === 'bare' ? root?.parentElement : root
      if (!measures || !room || typeof ResizeObserver === 'undefined') return
      const observer = new ResizeObserver(() => setNarrow(room.clientWidth > 0 && room.clientWidth < narrowBelow))
      observer.observe(room)
      return () => observer.disconnect()
    }, [appearance, measures, narrowBelow])
    const setRoot = (node: HTMLDivElement | null) => {
      rootRef.current = node
      if (typeof ref === 'function') ref(node)
      else if (ref) (ref as React.MutableRefObject<HTMLDivElement | null>).current = node
    }

    const [active, setActive] = React.useState<string>('bold')
    const [moreOpen, setMoreOpen] = React.useState(false)
    const [popLeft, setPopLeft] = React.useState(0)
    const [draftUrl, setDraftUrl] = React.useState(linkUrl)

    // Roving tabindex: exactly one enabled item of the bar is a tab stop.
    React.useEffect(() => {
      const keys = enabledItems(barRef.current, '[data-rt-item]').map((el) => el.dataset.rtItem ?? '')
      if (keys.length > 0 && !keys.includes(active)) setActive(keys[0])
    })

    // The link row seeds its field each time it opens, then takes focus (it is a text field).
    React.useEffect(() => {
      if (!linkOpen) return
      setDraftUrl(linkUrl)
      urlRef.current?.focus()
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [linkOpen])

    // More popover: anchored under (or above) its button, clamped to the toolbar width.
    React.useLayoutEffect(() => {
      if (!moreOpen) return
      const root = rootRef.current
      const btn = moreBtnRef.current
      const pop = popRef.current
      if (!root || !btn || !pop) return
      const r = root.getBoundingClientRect()
      const b = btn.getBoundingClientRect()
      const left = b.left - r.left
      setPopLeft(Math.max(0, Math.min(left, r.width - pop.offsetWidth)))
    }, [moreOpen, density])

    React.useEffect(() => {
      if (!moreOpen) return
      const onDown = (event: Event) => {
        if (!rootRef.current?.contains(event.target as Node)) setMoreOpen(false)
      }
      document.addEventListener('pointerdown', onDown)
      document.addEventListener('mousedown', onDown)
      return () => {
        document.removeEventListener('pointerdown', onDown)
        document.removeEventListener('mousedown', onDown)
      }
    }, [moreOpen])

    const tip = (label: string, command: RichTextCommand | 'link') => {
      const shortcut = shortcuts?.[command]
      return shortcut ? `${label} (${shortcut})` : label
    }

    // Contract: pressing a toolbar control must not move focus or the selection out of the editor.
    // Text fields and the select keep their native mousedown.
    const keepSelection = (event: React.MouseEvent) => {
      const target = event.target as HTMLElement
      if (target.closest('input, select, textarea')) return
      event.preventDefault()
    }

    const closeMore = (restoreFocus: boolean) => {
      setMoreOpen(false)
      if (restoreFocus) moreBtnRef.current?.focus()
    }

    const onBarKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
      const items = enabledItems(barRef.current, '[data-rt-item]')
      const index = items.indexOf(event.target as HTMLElement)
      if (index < 0) return
      let next = -1
      if (event.key === 'ArrowRight') next = (index + 1) % items.length
      else if (event.key === 'ArrowLeft') next = (index - 1 + items.length) % items.length
      else if (event.key === 'Home') next = 0
      else if (event.key === 'End') next = items.length - 1
      if (next < 0) return
      event.preventDefault()
      items[next].focus()
    }

    const onPopKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
      if (event.key === 'Escape') {
        event.stopPropagation()
        closeMore(true)
        return
      }
      const items = enabledItems(popRef.current, 'button')
      const all = Array.from(popRef.current?.querySelectorAll<HTMLElement>('button') ?? [])
      const index = all.indexOf(event.target as HTMLElement)
      if (index < 0 || all.length === 0) return
      let next = -1
      if (event.key === 'ArrowRight' || event.key === 'ArrowDown') next = (index + 1) % all.length
      else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') next = (index - 1 + all.length) % all.length
      else if (event.key === 'Home') next = 0
      else if (event.key === 'End') next = all.length - 1
      if (next < 0 || items.length === 0) return
      event.preventDefault()
      all[next].focus()
    }

    const onRootKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
      if (event.key === 'Escape' && moreOpen) {
        event.stopPropagation()
        closeMore(true)
      }
    }

    React.useEffect(() => {
      if (moreOpen) popRef.current?.querySelector<HTMLElement>('button:not([aria-disabled="true"])')?.focus()
    }, [moreOpen])

    const renderTool = (def: ToolDef, inPopover = false) => {
      const label = copy[def.label] ?? def.key
      const isMore = inPopover && !moreCommands && def.key in impl
      const unavailable = isMore && !impl[def.key as RichTextMoreCommand]
      const pressed = def.pressed ? Boolean(state[def.pressed]) : undefined
      const historyOff =
        (def.key === 'undo' && !state.canUndo) || (def.key === 'redo' && !state.canRedo)
      return (
        <button
          key={def.key}
          type="button"
          className={styles.button}
          data-rt-item={inPopover ? undefined : def.key}
          tabIndex={inPopover ? -1 : active === def.key ? 0 : -1}
          aria-label={label}
          aria-pressed={pressed}
          aria-disabled={unavailable ? true : undefined}
          disabled={historyOff}
          title={unavailable ? `${label} (${copy.unavailable})` : tip(label, def.key)}
          onFocus={() => !inPopover && setActive(def.key)}
          onClick={() => {
            if (unavailable) return
            if (def.key === 'link') onLinkOpenChange?.(!linkOpen)
            else onCommand(def.key)
            if (inPopover) setMoreOpen(false)
          }}
        >
          <SaraIcon name={def.icon} size="md" decorative />
        </button>
      )
    }

    const group = (defs: ToolDef[], label?: string) => (
      <div className={styles.group} role="group" aria-label={label}>
        {defs.map((d) => renderTool(d))}
      </div>
    )

    const sep = (key: string) => <span key={key} className={styles.sep} aria-hidden="true" />

    const parts: React.ReactNode[] = []
    const push = (node: React.ReactNode, key: string) => {
      if (parts.length > 0) parts.push(sep(`sep-${key}`))
      parts.push(<React.Fragment key={key}>{node}</React.Fragment>)
    }

    const pushTools = (defs: ToolDef[], key: string) => {
      const shown = inBar(defs)
      if (shown.length > 0) push(group(shown), key)
    }

    if (on('format')) pushTools(FORMAT, 'format')
    if (on('block') && allowed('block')) {
      push(
        <select
          className={styles.select}
          data-rt-item="block"
          tabIndex={active === 'block' ? 0 : -1}
          aria-label={copy.block}
          title={copy.block}
          value={state.block ?? 'paragraph'}
          onFocus={() => setActive('block')}
          onChange={(e) => onCommand('block', e.target.value)}
          onKeyDown={(e) => {
            // Left and Right leave the select; Up and Down keep changing its value natively.
            if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
              e.preventDefault()
              onBarKeyDown(e as unknown as React.KeyboardEvent<HTMLDivElement>)
            }
          }}
        >
          {BLOCKS.slice(0, headingLevels + 1).map((b) => (
            <option key={b} value={b}>
              {copy[b] ?? b}
            </option>
          ))}
        </select>,
        'block'
      )
    }
    if (on('lists')) pushTools(LISTS, 'lists')
    pushTools(QUOTES, 'quotes')
    if (inline && on('align')) pushTools(ALIGN, 'align')
    if (inline && on('indent')) pushTools(INDENT, 'indent')
    // With `moreCommands` the host decides what folds: the rest of the More set stands in the bar.
    if (moreCommands) MORE_GROUPS.forEach((defs, index) => pushTools(defs, `rest-${index}`))
    if (on('link') && allowed('link') && !moved('link')) {
      push(
        <button
          type="button"
          className={styles.button}
          data-rt-item="link"
          tabIndex={active === 'link' ? 0 : -1}
          aria-label={copy.link}
          aria-pressed={Boolean(state.link)}
          aria-expanded={linkOpen}
          aria-controls={linkOpen ? `${uid}-link` : undefined}
          title={tip(copy.link, 'link')}
          onFocus={() => setActive('link')}
          onClick={() => onLinkOpenChange?.(!linkOpen)}
        >
          <SaraIcon name="editor.link" size="md" decorative />
        </button>,
        'link'
      )
    }
    const moreGroups = (
      !on('more')
        ? []
        : moreCommands
          ? [FORMAT, LISTS, QUOTES, ALIGN, INDENT, ...MORE_GROUPS, [LINK]].map(inMore)
          : [
              ...(!inline && on('align') ? [ALIGN] : []),
              ...(!inline && on('indent') ? [INDENT] : []),
              ...MORE_GROUPS,
            ].map((defs) => defs.filter((def) => allowed(def.key)))
    ).filter((defs) => defs.length > 0)
    const hasMore = moreGroups.length > 0
    if (hasMore) {
      push(
        <button
          ref={moreBtnRef}
          type="button"
          className={styles.button}
          data-rt-item="more"
          tabIndex={active === 'more' ? 0 : -1}
          aria-label={copy.more}
          aria-haspopup="true"
          aria-expanded={moreOpen}
          aria-controls={moreOpen ? `${uid}-more` : undefined}
          title={copy.more}
          onFocus={() => setActive('more')}
          onClick={() => setMoreOpen((v) => !v)}
        >
          <SaraIcon name="action.more" size="md" decorative />
        </button>,
        'more'
      )
    }

    const history = on('history') ? (
      <div className={styles.group} role="group">
        {renderTool({ key: 'undo', icon: 'editor.undo', label: 'undo' })}
        {renderTool({ key: 'redo', icon: 'editor.redo', label: 'redo' })}
      </div>
    ) : null

    const applyLink = () => {
      const url = draftUrl.trim()
      if (url) onApplyLink?.(url)
    }

    return (
      <div
        {...rest}
        ref={setRoot}
        className={cn(styles.root, className)}
        data-density={density}
        data-appearance={appearance === 'default' ? undefined : appearance}
        data-sticky={sticky ? 'true' : undefined}
        onMouseDown={keepSelection}
        onKeyDown={onRootKeyDown}
      >
        <div
          ref={barRef}
          className={styles.bar}
          role="toolbar"
          aria-label={copy.toolbar}
          aria-orientation="horizontal"
          onKeyDown={onBarKeyDown}
        >
          {parts}
          <span className={styles.spacer} aria-hidden="true" />
          {history}
        </div>

        {linkOpen ? (
          <div
            id={`${uid}-link`}
            className={styles.linkRow}
            role="group"
            aria-label={copy.link}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                e.stopPropagation()
                onLinkOpenChange?.(false)
              }
            }}
          >
            <input
              ref={urlRef}
              className={styles.urlField}
              type="url"
              inputMode="url"
              aria-label={copy.linkUrl}
              placeholder={copy.linkPlaceholder}
              value={draftUrl}
              onChange={(e) => setDraftUrl(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault()
                  applyLink()
                }
              }}
            />
            <button
              type="button"
              className={cn(styles.textButton, styles.primary)}
              disabled={draftUrl.trim() === ''}
              onClick={applyLink}
            >
              {copy.linkApply}
            </button>
            {state.link && onRemoveLink ? (
              <button type="button" className={styles.textButton} onClick={onRemoveLink}>
                {copy.linkRemove}
              </button>
            ) : null}
            <button type="button" className={styles.textButton} onClick={() => onLinkOpenChange?.(false)}>
              {copy.linkCancel}
            </button>
          </div>
        ) : null}

        {moreOpen && hasMore ? (
          <div
            id={`${uid}-more`}
            ref={popRef}
            className={styles.popover}
            data-side={side}
            role="group"
            aria-label={copy.more}
            style={{ insetInlineStart: popLeft }}
            onKeyDown={onPopKeyDown}
          >
            {moreGroups.map((defs, i) => (
              <div key={i} className={styles.popGroup}>
                {defs.map((d) => renderTool(d, true))}
              </div>
            ))}
          </div>
        ) : null}
      </div>
    )
  }
)
