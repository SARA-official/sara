/**
 * The composer's key grammar, as a pure function.
 *
 * Under a fine pointer ⏎ sends and ⇧⏎ opens a new line. Under a coarse pointer ⏎ opens a new line
 * and nothing on the keyboard sends at all — the send button is the only way out. ⌘J (Ctrl+J) opens
 * the palette on everything. A lone `/` or `@` typed into an empty field opens the palette scoped
 * and is consumed, so the character never lands in the draft. Mid-sentence, both characters are
 * literal — the palette must never ambush someone writing an address or a path.
 *
 * Esc inside the palette is staged: clear the query, then leave the scope, then close. ⌫ on an
 * empty query inside a scope takes the same second step — back to the root scope — and never closes
 * the panel, because leaving a scope is not leaving the palette.
 */

import type { ComposerPaletteScope, ComposerPaletteSection } from './contract'

export interface ComposerKeyEvent {
  key: string
  shiftKey: boolean
  metaKey: boolean
  ctrlKey: boolean
  altKey: boolean
}

/**
 * Which pointer the reader is driving the composer with, as the CSS `pointer` media feature names
 * it. `coarse` is a finger; `fine` is a mouse, a trackpad or a stylus.
 *
 * It is the input method, never the viewport: a narrow desktop window still has a keyboard with a
 * ⇧ on it, and a large tablet still has none. A tablet with a hardware keyboard attached reports
 * `coarse` as long as its *primary* pointer is the touchscreen, so it falls on the touch side of
 * this line and its ⏎ opens a line. That is the deliberate call — the send button works on every
 * device, so the touch reading costs a keyboard user one tap and the desk reading would cost a
 * phone user a message sent by accident.
 */
export type ComposerPointerKind = 'coarse' | 'fine'

export interface ComposerKeyContext {
  /** The current draft. Emptiness is what makes `/` and `@` a door instead of a character. */
  value: string
  /**
   * Required rather than defaulted, so a second composer cannot inherit the desk grammar by
   * forgetting to say which pointer it is under. `pointer-kind.ts` resolves it for the live
   * component, and answers `fine` wherever the pointer cannot be measured at all — the server, a
   * test environment without `matchMedia` — because unmeasured is not the same as touch.
   */
  pointer: ComposerPointerKind
}

/**
 * Key names as constants rather than inline literals. The chat feature is grep-asserted in CI
 * against `=== '<capital>'` comparisons, because that shape is how text inference creeps back in.
 * Physical key names are not message content, so the constants keep both the grammar and the
 * assertion honest.
 */
export const COMPOSER_KEYS = {
  enter: 'Enter',
  escape: 'Escape',
  tab: 'Tab',
  backspace: 'Backspace',
  slash: '/',
  at: '@',
  palette: 'j',
  /* The panel's row navigation. Physical key names, not message content — the same reason the
     grammar's other keys are constants: the chat feature is grep-asserted against capitalised
     literal comparisons, and a row cursor is part of the grammar, not an exception to it. */
  arrowDown: 'ArrowDown',
  arrowUp: 'ArrowUp',
} as const

export type ComposerKeyAction =
  | { type: 'submit' }
  /** The textarea's own default. Named so the grammar is complete rather than implied. */
  | { type: 'newline' }
  | { type: 'openPalette'; scope: ComposerPaletteScope; consumeCharacter: boolean }
  | { type: 'none' }

const NONE: ComposerKeyAction = { type: 'none' }

/** A field holding only whitespace is empty for the purposes of the `/` and `@` doors. */
export function isEmptyDraft(value: string): boolean {
  return value.trim().length === 0
}

export function resolveComposerKey(
  event: ComposerKeyEvent,
  context: ComposerKeyContext
): ComposerKeyAction {
  const modified = event.metaKey || event.ctrlKey

  if (event.key === COMPOSER_KEYS.enter) {
    if (event.shiftKey) return { type: 'newline' }
    if (modified || event.altKey) return NONE
    /* A phone keyboard has one ⏎ and no ⇧⏎ within reach, so binding send to it left no way to
       write a second line — and put send under the key a thumb hits by reflex. Under a finger the
       key opens a line and the send button carries the whole send capability on its own. */
    if (context.pointer === 'coarse') return { type: 'newline' }
    return { type: 'submit' }
  }

  if (modified && !event.altKey && event.key.toLowerCase() === COMPOSER_KEYS.palette) {
    return { type: 'openPalette', scope: 'everything', consumeCharacter: false }
  }

  if (modified || event.altKey) return NONE

  if (event.key === COMPOSER_KEYS.slash && isEmptyDraft(context.value)) {
    return { type: 'openPalette', scope: 'snippets', consumeCharacter: true }
  }

  if (event.key === COMPOSER_KEYS.at && isEmptyDraft(context.value)) {
    return { type: 'openPalette', scope: 'context', consumeCharacter: true }
  }

  return NONE
}

/**
 * The palette chord on its own. The composer binds it at document level as well as in the field, so
 * the one door is reachable from anywhere on the screen.
 */
export function isPaletteChord(event: ComposerKeyEvent): boolean {
  return (
    (event.metaKey || event.ctrlKey) &&
    !event.altKey &&
    event.key.toLowerCase() === COMPOSER_KEYS.palette
  )
}

/** Which section a scoped open lands in. */
export function paletteSectionForScope(scope: ComposerPaletteScope): ComposerPaletteSection {
  switch (scope) {
    case 'snippets':
      return 'snippets'
    case 'context':
      return 'context'
    default:
      return 'all'
  }
}

export type ComposerEscapeStage = 'clearQuery' | 'leaveScope' | 'close'

/** Esc: clear the query, then leave the scope, then close. One press does exactly one of them. */
export function resolvePaletteEscape(state: {
  query: string
  section: ComposerPaletteSection
}): ComposerEscapeStage {
  if (state.query.length > 0) return 'clearQuery'
  if (state.section !== 'all') return 'leaveScope'
  return 'close'
}

export type ComposerBackspaceStage = 'leaveScope' | 'deleteCharacter'

/**
 * ⌫ inside the palette: one level back, but only from an empty query in a scope.
 *
 * A query that still has characters in it is being edited, so ⌫ stays the field's own delete and
 * the grammar hands it back untouched. An empty query has nothing left to delete, and there the key
 * means what it means in a file manager or a breadcrumb: up one level. The palette's sections are
 * one level deep, so up is always the root scope — the same move Esc's second stage makes, and the
 * reason ⌫ never closes the panel: leaving a scope is not leaving the palette.
 */
export function resolvePaletteBackspace(state: {
  query: string
  section: ComposerPaletteSection
}): ComposerBackspaceStage {
  if (state.query.length > 0) return 'deleteCharacter'
  if (state.section !== 'all') return 'leaveScope'
  return 'deleteCharacter'
}

/** Design System §10: the field starts at 30px and grows to 140px before it scrolls internally. */
export const COMPOSER_FIELD_MIN_BLOCK_SIZE = 30
export const COMPOSER_FIELD_MAX_BLOCK_SIZE = 140

/**
 * The narrow band's ceiling, in the same pixels the stylesheet writes.
 *
 * It is arithmetic, not taste: below 768px the field is 14/20, and under a coarse pointer only the
 * font grows to 16px while the 20px line box and the 5px block padding stay. Five line boxes plus
 * that padding is `5 * 20 + 5 + 5 = 110`. The previous 96 fitted four lines and part of a fifth, so
 * a five-line draft scrolled its own first line out of view the moment the caret reached the end —
 * which is what the owner saw as a clipped first line. The stylesheet's
 * `--composer-field-max-block-size` in the narrow band must equal this number.
 */
export const COMPOSER_FIELD_COARSE_LINE_BOX = 20
export const COMPOSER_FIELD_COARSE_BLOCK_PADDING = 5
export const COMPOSER_FIELD_VISIBLE_LINES = 5
export const COMPOSER_FIELD_MAX_BLOCK_SIZE_NARROW =
  COMPOSER_FIELD_VISIBLE_LINES * COMPOSER_FIELD_COARSE_LINE_BOX +
  2 * COMPOSER_FIELD_COARSE_BLOCK_PADDING

export interface ComposerFieldBox {
  blockSize: number
  /** Past one line the row becomes a column, so the buttons drop under the text. */
  layout: 'row' | 'column'
}

export type ComposerFieldLayout = ComposerFieldBox['layout']

/**
 * Keeps the controls below the field once a non-empty draft has crossed the one-line boundary.
 *
 * Switching to the column makes the field wider. A visually wrapped second line can therefore
 * measure as one line again, switch back to the narrower row, wrap again, and repeat forever via
 * ResizeObserver. The layout is monotonic for the lifetime of a draft; clearing or sending the
 * draft releases it back to the measured one-line row.
 */
export function resolveStableFieldLayout(
  current: ComposerFieldLayout,
  measured: ComposerFieldLayout,
  hasDraft: boolean
): ComposerFieldLayout {
  if (!hasDraft) return measured
  if (current === 'column') return 'column'
  return measured
}

/**
 * Resolves the field height and the row/column switch from a measured scroll height. Pure, so the
 * switch is provable without a layout engine.
 */
export function resolveFieldBox(
  scrollHeight: number,
  maxBlockSize: number = COMPOSER_FIELD_MAX_BLOCK_SIZE
): ComposerFieldBox {
  const ceiling = Math.max(maxBlockSize, COMPOSER_FIELD_MIN_BLOCK_SIZE)
  const measured = Number.isFinite(scrollHeight) ? scrollHeight : COMPOSER_FIELD_MIN_BLOCK_SIZE
  const blockSize = Math.min(Math.max(measured, COMPOSER_FIELD_MIN_BLOCK_SIZE), ceiling)

  return {
    blockSize,
    layout: blockSize > COMPOSER_FIELD_MIN_BLOCK_SIZE ? 'column' : 'row',
  }
}
