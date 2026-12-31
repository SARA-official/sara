/**
 * The empty pane and the drop target: two decisions the screen makes while a file is on its way in.
 *
 * Both are pure, and both are proven here without a browser because a browser is exactly where they
 * went unnoticed: the entry screen belongs to a conversation with no messages (an upload creates its
 * thread before the first turn, so "a conversation is selected" is not "a conversation has
 * content"), and the drag overlay belongs to a counter rather than to a boolean (dragenter and
 * dragleave fire per element, so a pointer crossing into the composer reports a leave for the pane).
 *
 * The composer's focus frame joins them because it is the third thing a reader meets while typing
 * the first message into a conversation that only exists because a file was attached.
 */

import { fireEvent, screen } from '@testing-library/react'
import { beforeAll, describe, expect, it } from 'vitest'

import styles from '../panes/composer/Composer.module.css'
import { installPaletteEnvironment, renderComposer } from '../panes/composer/__tests__/fixtures'
import { showsEntryScreen, type EntryVisibilityInput } from '../model/entry-visibility'
import { dragCarriesFiles, isFileDragActive, nextFileDragDepth } from '../model/file-drag'

/** What a browser reports for a drag that carries files, and for one that carries a selection. */
const FILE_DRAG_TYPES = ['Files']
const TEXT_DRAG_TYPES = ['text/plain']

/** A brand-new `/chat` whose message list has resolved empty: the case everything else is measured against. */
function entryState(overrides: Partial<EntryVisibilityInput> = {}): EntryVisibilityInput {
  return {
    messageCount: 0,
    messageListResolved: true,
    threadFailed: false,
    threadAuthorityPending: false,
    threadCreatedHere: false,
    ...overrides,
  }
}

beforeAll(() => {
  installPaletteEnvironment()
})

describe('which pane a message-less conversation shows', () => {
  it('shows the entry screen when the thread holds no messages', () => {
    expect(showsEntryScreen(entryState())).toBe(true)
  })

  it('shows the message list from the first message on', () => {
    expect(showsEntryScreen(entryState({ messageCount: 1 }))).toBe(false)
    expect(showsEntryScreen(entryState({ messageCount: 42 }))).toBe(false)
  })

  it('shows the entry screen during an upload, whose thread this tab just created', () => {
    /* The first file creates the conversation (Core stores an upload against a thread) and the
       route adopts its id before the thread's own detail lookup has answered. The messages cache
       was seeded empty at creation, so the emptiness is known and nothing has to be awaited. */
    expect(
      showsEntryScreen(entryState({ threadAuthorityPending: true, threadCreatedHere: true }))
    ).toBe(true)
  })

  it('shows the entry screen for a draft conversation read again after a reload', () => {
    /* The route names the conversation, the detail lookup authorized it, and it is still empty:
       the same greeting as a brand-new chat, not a blank column. */
    expect(showsEntryScreen(entryState({ threadAuthorityPending: false }))).toBe(true)
  })

  it('reserves the message list for a cold URL whose emptiness is not established', () => {
    expect(showsEntryScreen(entryState({ threadAuthorityPending: true }))).toBe(false)
    expect(showsEntryScreen(entryState({ messageListResolved: false }))).toBe(false)
  })

  it('shows the notice, never the greeting, when the thread cannot be read', () => {
    expect(showsEntryScreen(entryState({ threadFailed: true }))).toBe(false)
  })

  it('keeps the list standing for a message hidden inside its undo window', () => {
    /* The count is the thread's, not the screen's: a deleted message is hidden for six seconds and
       the undo has to have somewhere to live. */
    expect(showsEntryScreen(entryState({ messageCount: 1 }))).toBe(false)
  })
})

describe('the drag over the pane', () => {
  it('takes a file drag and leaves a dragged selection alone', () => {
    expect(dragCarriesFiles(FILE_DRAG_TYPES)).toBe(true)
    expect(dragCarriesFiles(['text/uri-list', 'Files'])).toBe(true)
    expect(dragCarriesFiles(TEXT_DRAG_TYPES)).toBe(false)
    expect(dragCarriesFiles([])).toBe(false)
    expect(dragCarriesFiles(null)).toBe(false)
    expect(dragCarriesFiles(undefined)).toBe(false)
  })

  it('holds the overlay while the pointer crosses a child of the pane', () => {
    /* enter pane -> enter composer -> leave pane (reported for the pane as the pointer crosses
       into the child) -> leave composer. A boolean read of dragleave would blink at the third
       step; the counter does not. */
    let depth = 0
    expect(isFileDragActive(depth)).toBe(false)

    depth = nextFileDragDepth(depth, 'enter') // the pane
    expect(depth).toBe(1)
    expect(isFileDragActive(depth)).toBe(true)

    depth = nextFileDragDepth(depth, 'enter') // the composer inside it
    expect(depth).toBe(2)

    depth = nextFileDragDepth(depth, 'leave') // the pane, left for its own child
    expect(depth).toBe(1)
    expect(isFileDragActive(depth)).toBe(true)

    depth = nextFileDragDepth(depth, 'leave') // the composer
    expect(depth).toBe(0)
    expect(isFileDragActive(depth)).toBe(false)
  })

  it('drops the overlay when the pointer leaves the pane itself', () => {
    let depth = nextFileDragDepth(0, 'enter')
    depth = nextFileDragDepth(depth, 'leave')
    expect(isFileDragActive(depth)).toBe(false)
  })

  it('never counts below zero, so a stray leave cannot wedge the overlay on', () => {
    expect(nextFileDragDepth(0, 'leave')).toBe(0)
    expect(isFileDragActive(nextFileDragDepth(0, 'leave'))).toBe(false)
  })

  it('takes several files at once — the depth is about the pointer, not the payload', () => {
    const depth = nextFileDragDepth(0, 'enter')
    expect(isFileDragActive(depth)).toBe(true)
  })
})

describe('the composer focus frame while typing', () => {
  function door(): HTMLElement {
    const found = document.querySelector(`.${styles.door}`)
    expect(found).not.toBeNull()
    return found as HTMLElement
  }

  it('records a keyboard arrival, which is the only one the frame follows', () => {
    renderComposer({ value: '' })
    const field = screen.getByRole('textbox', { name: 'Message' })

    fireEvent.focus(field)

    expect(door()).toHaveAttribute('data-focus-origin', 'keyboard')
  })

  it('records a pointer arrival and keeps it while the reader types', () => {
    renderComposer({ value: '' })
    const field = screen.getByRole('textbox', { name: 'Message' })

    fireEvent.pointerDown(door())
    fireEvent.focus(field)
    expect(door()).toHaveAttribute('data-focus-origin', 'pointer')

    /* The regression the owner reported: the first character used to flip the app root's modality
       to `keyboard` and the thick frame came back for the rest of the turn. */
    fireEvent.change(field, { target: { value: 'w' } })
    fireEvent.keyDown(field, { key: 'w' })
    fireEvent.change(field, { target: { value: 'wieder' } })
    expect(door()).toHaveAttribute('data-focus-origin', 'pointer')
  })

  it('gives the frame back to a reader who tabs in after a click', () => {
    renderComposer({ value: '' })
    const field = screen.getByRole('textbox', { name: 'Message' })

    fireEvent.pointerDown(door())
    fireEvent.focus(field)
    expect(door()).toHaveAttribute('data-focus-origin', 'pointer')

    /* A key press retires the pointer answer: Tab away and back is keyboard focus. */
    fireEvent.keyDown(field, { key: 'Tab' })
    fireEvent.blur(field)
    fireEvent.focus(field)
    expect(door()).toHaveAttribute('data-focus-origin', 'keyboard')
  })

  it('carries no arrival at all once the field is left', () => {
    renderComposer({ value: '' })
    const field = screen.getByRole('textbox', { name: 'Message' })

    fireEvent.focus(field)
    fireEvent.blur(field)

    expect(door()).not.toHaveAttribute('data-focus-origin')
  })
})
