import { describe, expect, it } from 'vitest'

import {
  COMPOSER_FIELD_COARSE_LINE_BOX,
  COMPOSER_FIELD_MAX_BLOCK_SIZE,
  COMPOSER_FIELD_MAX_BLOCK_SIZE_NARROW,
  COMPOSER_FIELD_MIN_BLOCK_SIZE,
  COMPOSER_FIELD_VISIBLE_LINES,
  isEmptyDraft,
  isPaletteChord,
  paletteSectionForScope,
  resolveComposerKey,
  resolveFieldBox,
  resolvePaletteBackspace,
  resolvePaletteEscape,
  resolveStableFieldLayout,
  type ComposerKeyContext,
  type ComposerKeyEvent,
} from '../composer-keys'

function keyEvent(overrides: Partial<ComposerKeyEvent> & { key: string }): ComposerKeyEvent {
  return { shiftKey: false, metaKey: false, ctrlKey: false, altKey: false, ...overrides }
}

/** The desk: a mouse, a keyboard with a ⇧ on it, and ⏎ as the send key. */
function desk(value: string): ComposerKeyContext {
  return { value, pointer: 'fine' }
}

/** A finger. ⏎ opens a line and nothing on the keyboard sends. */
function touch(value: string): ComposerKeyContext {
  return { value, pointer: 'coarse' }
}

describe('the send and new-line keys under a fine pointer', () => {
  it('sends on ⏎', () => {
    expect(resolveComposerKey(keyEvent({ key: 'Enter' }), desk('ship it'))).toEqual({
      type: 'submit',
    })
  })

  it('opens a line on ⇧⏎ and never sends', () => {
    expect(resolveComposerKey(keyEvent({ key: 'Enter', shiftKey: true }), desk('a'))).toEqual({
      type: 'newline',
    })
  })

  it('leaves a modified ⏎ alone', () => {
    expect(resolveComposerKey(keyEvent({ key: 'Enter', metaKey: true }), desk('a'))).toEqual({
      type: 'none',
    })
  })
})

/**
 * The owner's rule, stated as the grammar rather than as a component behaviour: a finger has one
 * ⏎ within reach, so it must open a line, and the send button carries the send capability alone.
 */
describe('the send and new-line keys under a coarse pointer', () => {
  it('opens a line on ⏎ and never sends', () => {
    expect(resolveComposerKey(keyEvent({ key: 'Enter' }), touch('ship it'))).toEqual({
      type: 'newline',
    })
  })

  it('never resolves to a send on any ⏎, modified or not', () => {
    for (const overrides of [
      {},
      { shiftKey: true },
      { metaKey: true },
      { ctrlKey: true },
      { altKey: true },
      { shiftKey: true, metaKey: true },
    ]) {
      expect(
        resolveComposerKey(keyEvent({ key: 'Enter', ...overrides }), touch('ship it')).type
      ).not.toBe('submit')
    }
  })

  it('leaves the rest of the grammar exactly where the desk has it', () => {
    // The doors and the palette are typed, so a finger with a keyboard keeps every one of them.
    expect(resolveComposerKey(keyEvent({ key: '/' }), touch(''))).toEqual({
      type: 'openPalette',
      scope: 'snippets',
      consumeCharacter: true,
    })
    expect(resolveComposerKey(keyEvent({ key: '@' }), touch(''))).toEqual({
      type: 'openPalette',
      scope: 'context',
      consumeCharacter: true,
    })
    expect(resolveComposerKey(keyEvent({ key: 'j', metaKey: true }), touch('a'))).toEqual({
      type: 'openPalette',
      scope: 'everything',
      consumeCharacter: false,
    })
    expect(resolveComposerKey(keyEvent({ key: '/' }), touch('apps/web'))).toEqual({ type: 'none' })
  })
})

describe('the palette chord', () => {
  it('opens everything on ⌘J and on Ctrl+J, in either case', () => {
    for (const event of [
      keyEvent({ key: 'j', metaKey: true }),
      keyEvent({ key: 'J', metaKey: true }),
      keyEvent({ key: 'j', ctrlKey: true }),
    ]) {
      expect(resolveComposerKey(event, desk('anything at all'))).toEqual({
        type: 'openPalette',
        scope: 'everything',
        consumeCharacter: false,
      })
      expect(isPaletteChord(event)).toBe(true)
    }
  })

  it('is not a bare j and not ⌥⌘J', () => {
    expect(isPaletteChord(keyEvent({ key: 'j' }))).toBe(false)
    expect(isPaletteChord(keyEvent({ key: 'j', metaKey: true, altKey: true }))).toBe(false)
  })
})

describe('the / and @ doors', () => {
  it('opens the scoped palette from an empty field and swallows the character', () => {
    expect(resolveComposerKey(keyEvent({ key: '/' }), desk(''))).toEqual({
      type: 'openPalette',
      scope: 'snippets',
      consumeCharacter: true,
    })
    expect(resolveComposerKey(keyEvent({ key: '@' }), desk('   '))).toEqual({
      type: 'openPalette',
      scope: 'context',
      consumeCharacter: true,
    })
  })

  it('is a literal character mid-sentence', () => {
    expect(resolveComposerKey(keyEvent({ key: '/' }), desk('apps/web'))).toEqual({
      type: 'none',
    })
    expect(resolveComposerKey(keyEvent({ key: '@' }), desk('write to sara'))).toEqual({
      type: 'none',
    })
  })

  it('treats a whitespace-only field as empty', () => {
    expect(isEmptyDraft(' \n\t')).toBe(true)
    expect(isEmptyDraft('.')).toBe(false)
  })

  it('lands a scoped open in its own section', () => {
    expect(paletteSectionForScope('snippets')).toBe('snippets')
    expect(paletteSectionForScope('context')).toBe('context')
    expect(paletteSectionForScope('everything')).toBe('all')
  })
})

describe('Esc inside the palette', () => {
  it('clears the query first', () => {
    expect(resolvePaletteEscape({ query: 'inv', section: 'snippets' })).toBe('clearQuery')
  })

  it('leaves the scope next', () => {
    expect(resolvePaletteEscape({ query: '', section: 'snippets' })).toBe('leaveScope')
  })

  it('closes last', () => {
    expect(resolvePaletteEscape({ query: '', section: 'all' })).toBe('close')
  })
})

describe('the field box', () => {
  it('stays a row at one line', () => {
    expect(resolveFieldBox(COMPOSER_FIELD_MIN_BLOCK_SIZE)).toEqual({
      blockSize: COMPOSER_FIELD_MIN_BLOCK_SIZE,
      layout: 'row',
    })
    expect(resolveFieldBox(12).layout).toBe('row')
  })

  it('becomes a column past one line', () => {
    expect(resolveFieldBox(52)).toEqual({ blockSize: 52, layout: 'column' })
  })

  it('holds the second-line column until the draft is cleared', () => {
    const secondLine = resolveFieldBox(COMPOSER_FIELD_MIN_BLOCK_SIZE + 1).layout
    expect(secondLine).toBe('column')
    expect(resolveStableFieldLayout('row', secondLine, true)).toBe('column')
    expect(resolveStableFieldLayout('column', 'row', true)).toBe('column')
    expect(resolveStableFieldLayout('column', 'row', false)).toBe('row')
  })

  it('stops growing at the ceiling and then scrolls internally', () => {
    expect(resolveFieldBox(900)).toEqual({
      blockSize: COMPOSER_FIELD_MAX_BLOCK_SIZE,
      layout: 'column',
    })
    expect(resolveFieldBox(900, COMPOSER_FIELD_MAX_BLOCK_SIZE_NARROW).blockSize).toBe(
      COMPOSER_FIELD_MAX_BLOCK_SIZE_NARROW
    )
  })

  /**
   * The narrow ceiling is the whole point of the fix: it has to be a whole number of line boxes.
   * A ceiling that lands part-way through a line is what scrolled the first line out of view.
   */
  it('shows five whole lines in the narrow band before it scrolls', () => {
    // The number the stylesheet writes, kept honest here rather than in a reviewer's head.
    expect(COMPOSER_FIELD_MAX_BLOCK_SIZE_NARROW).toBe(110)

    // A five-line draft measures exactly the ceiling, so nothing is scrolled away.
    const blockPadding =
      COMPOSER_FIELD_MAX_BLOCK_SIZE_NARROW -
      COMPOSER_FIELD_VISIBLE_LINES * COMPOSER_FIELD_COARSE_LINE_BOX
    expect(blockPadding).toBe(10)
    expect(
      resolveFieldBox(COMPOSER_FIELD_MAX_BLOCK_SIZE_NARROW, COMPOSER_FIELD_MAX_BLOCK_SIZE_NARROW)
        .blockSize
    ).toBe(COMPOSER_FIELD_MAX_BLOCK_SIZE_NARROW)

    // A sixth line is where internal scrolling starts, and it starts on a whole line boundary.
    const sixLines = COMPOSER_FIELD_MAX_BLOCK_SIZE_NARROW + COMPOSER_FIELD_COARSE_LINE_BOX
    expect(resolveFieldBox(sixLines, COMPOSER_FIELD_MAX_BLOCK_SIZE_NARROW).blockSize).toBe(
      COMPOSER_FIELD_MAX_BLOCK_SIZE_NARROW
    )
  })

  it('survives a measurement a layout engine could not make', () => {
    expect(resolveFieldBox(Number.NaN).blockSize).toBe(COMPOSER_FIELD_MIN_BLOCK_SIZE)
  })
})

/**
 * ⌫ is the palette's one level up, and only from an empty query in a scope.
 *
 * The two halves matter separately: a query with characters in it is being edited, so the key stays
 * the field's own delete; an empty query in the root scope has nowhere to go up to, so the key must
 * not become a second close — Esc owns closing, and a reader deleting nothing expects nothing.
 */
describe('⌫ inside the palette', () => {
  it('leaves the scope on an empty query', () => {
    expect(resolvePaletteBackspace({ query: '', section: 'snippets' })).toBe('leaveScope')
    expect(resolvePaletteBackspace({ query: '', section: 'context' })).toBe('leaveScope')
    expect(resolvePaletteBackspace({ query: '', section: 'access' })).toBe('leaveScope')
    expect(resolvePaletteBackspace({ query: '', section: 'model' })).toBe('leaveScope')
    expect(resolvePaletteBackspace({ query: '', section: 'skills' })).toBe('leaveScope')
  })

  it('deletes a character while the query has one', () => {
    expect(resolvePaletteBackspace({ query: 'd', section: 'access' })).toBe('deleteCharacter')
    expect(resolvePaletteBackspace({ query: 'datei', section: 'all' })).toBe('deleteCharacter')
  })

  it('never closes the palette from the root scope', () => {
    expect(resolvePaletteBackspace({ query: '', section: 'all' })).toBe('deleteCharacter')
  })

  /* Esc and ⌫ agree on the move they share, so one press of either leaves a scope the same way. */
  it('takes the same step Esc takes once the query is already empty', () => {
    expect(resolvePaletteEscape({ query: '', section: 'access' })).toBe('leaveScope')
    expect(resolvePaletteBackspace({ query: '', section: 'access' })).toBe('leaveScope')
  })
})
