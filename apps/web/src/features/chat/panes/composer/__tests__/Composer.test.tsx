import { act, fireEvent, screen, within } from '@testing-library/react'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { NextIntlClientProvider } from 'next-intl'
import type { ReactElement } from 'react'

import { Composer } from '../Composer'
import {
  TEST_MESSAGES,
  installPaletteEnvironment,
  installPointerKind,
  renderComposer,
  stubFieldScrollHeight,
} from './fixtures'

beforeAll(() => {
  installPaletteEnvironment()
})

afterEach(() => {
  vi.useRealTimers()
})

function field(): HTMLTextAreaElement {
  return screen.getByRole('textbox', { name: 'Message' })
}

const CONFIGURATION = {
  thinking: 'on' as const,
  thinkingValues: ['on' as const, 'off' as const],
  thinkingDisabled: false,
  thinkingReason: null,
  effort: null,
  effortOptions: [],
  effortDisabled: true,
  effortReason: null,
  detail: 'sara-auto-1, thinking On, effort Provider default.',
  modelLabel: 'sara-auto-1',
  saving: false,
}

/* Decided 2026-12-09 (B1, E1): the box is one row while it is empty and two rows once it holds
   something. The old "one door" rule (field, ⌘ and Send only, D-6) was retired by the owner. */
describe('the door', () => {
  it('is one row while empty: ＋ and the field, and no Send while there is nothing to send', () => {
    const { container } = renderComposer({ value: '' })
    const door = container.querySelector('[data-door-layout]') as HTMLElement

    expect(door).toHaveAttribute('data-door-layout', 'one')
    /* jsdom has no Web Speech API, so the mic is not rendered here (R1: hidden where missing). */
    expect(within(door).getAllByRole('button').map((button) => button.getAttribute('aria-label'))).toEqual([
      'Add',
    ])
    expect(within(door).getAllByRole('textbox')).toHaveLength(1)
    expect(screen.queryByRole('button', { name: 'Send' })).not.toBeInTheDocument()
    expect(screen.queryByText('⌘')).not.toBeInTheDocument()
  })

  it('becomes two rows with text: ＋, the Question chip, the model chip and Send', () => {
    const { container } = renderComposer({ value: 'Test', configuration: CONFIGURATION })
    const door = container.querySelector('[data-door-layout]') as HTMLElement

    expect(door).toHaveAttribute('data-door-layout', 'two')
    expect(screen.getByRole('button', { name: 'Add' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Question' })).not.toHaveAttribute('aria-pressed')
    expect(screen.getByRole('button', { name: 'Model Sara Auto 1, open the selection' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Send' })).toBeEnabled()
  })

  it('toggles the Question chip to Task for display only: the send path is unchanged', () => {
    const { props } = renderComposer({ value: 'ship it' })

    fireEvent.click(screen.getByRole('button', { name: 'Question' }))
    expect(screen.getByRole('button', { name: 'Task' })).not.toHaveAttribute('aria-pressed')
    expect(field()).toHaveAttribute('placeholder', 'Give SARA a task')

    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    expect(props.onSubmit).toHaveBeenCalledWith('ship it')
  })

  it('opens the engine view from the model chip, without a way back', async () => {
    renderComposer({ value: 'Test', configuration: CONFIGURATION })

    fireEvent.click(screen.getByRole('button', { name: 'Model Sara Auto 1, open the selection' }))
    const dialog = await screen.findByRole('dialog')

    expect(dialog).toHaveAttribute('data-view', 'engine')
    expect(within(dialog).getByRole('group', { name: 'Selection for this conversation' })).toBeInTheDocument()
    expect(within(dialog).getByText('Applies to this conversation only.')).toBeInTheDocument()
    expect(within(dialog).queryByRole('button', { name: 'Back' })).not.toBeInTheDocument()
  })

  it('shows the one generic placeholder in every stage (decided 2026-08-14)', () => {
    const entry = renderComposer({ stage: 'entry' })
    expect(field()).toHaveAttribute('placeholder', 'Ask anything')
    entry.unmount()

    const working = renderComposer({ stage: 'working' })
    expect(field()).toHaveAttribute('placeholder', 'Ask anything')
    working.unmount()

    renderComposer({ stage: 'done' })
    expect(field()).toHaveAttribute('placeholder', 'Ask anything')
  })

  it('puts the cursor back in the field after Send is pressed', () => {
    /* ⏎ never leaves the field, so this is the button's own gap: it used to park the caret on a
       control that turns into Stop a moment later, and writing the next message then cost a click
       before a single character could be typed. */
    const onSubmit = vi.fn()
    renderComposer({ value: 'Was steht im Rahmenvertrag?', onSubmit })

    const send = screen.getByRole('button', { name: 'Send' })
    send.focus()
    fireEvent.click(send)

    expect(onSubmit).toHaveBeenCalledWith('Was steht im Rahmenvertrag?')
    expect(field()).toHaveFocus()
  })

  it('disables Send while the draft is only whitespace', () => {
    /* An empty draft is not a send (F1 prototype: Send dims until there is something to send). */
    const onSubmit = vi.fn()
    renderComposer({ value: '   ', onSubmit })

    const send = screen.getByRole('button', { name: 'Send' })
    expect(send).toBeDisabled()
    fireEvent.click(send)

    expect(onSubmit).not.toHaveBeenCalled()
  })

  it('puts the cursor in the field when the door itself is clicked', () => {
    const { container } = renderComposer()
    const door = container.querySelector('[data-door-layout]')

    fireEvent.click(door as HTMLElement)

    expect(field()).toHaveFocus()
  })

  it('indicates the engine without putting a control in the row', () => {
    renderComposer({
      enginePresetKey: 'deep',
      enginePresetModelCode: 'sara-deep-1',
      enginePresets: [{ key: 'deep', modelCode: 'sara-deep-1' }],
    })

    expect(screen.getByRole('button', { name: 'Add' })).toHaveAccessibleDescription(
      'Engine Deep, model sara-deep-1'
    )
  })
})

describe('the key grammar, wired to the field', () => {
  /* An unconfigured workspace is the ordinary state of this product — 44 of 45 tenants have no
     `chat_preset.*` runtime profile — so this is the case the ⌘ door has to survive. It keeps the
     button and ⌘J, because a configuration state is not the absence of the capability (CHAT-018),
     and it keeps `/` and `@` literal, because swallowing a character whose scope has nothing to
     choose would eat a keystroke the user meant to type. */
  it('keeps the ＋ door open when the read model has no selectable action', async () => {
    const { props } = renderComposer({
      value: '',
      enginePresetKey: 'auto',
      enginePresetModelCode: 'workspace-default-1',
    })

    expect(screen.getByRole('button', { name: 'Add' })).toBeInTheDocument()
    expect(screen.getByText('Engine Auto, model workspace-default-1')).toBeInTheDocument()

    expect(fireEvent.keyDown(field(), { key: '/' })).toBe(true)
    expect(fireEvent.keyDown(field(), { key: '@' })).toBe(true)
    expect(props.onOpenPalette).not.toHaveBeenCalled()

    expect(fireEvent.keyDown(document.body, { key: 'j', metaKey: true })).toBe(false)
    expect(props.onOpenPalette).toHaveBeenCalledWith('everything')
    const dialog = await screen.findByRole('dialog')
    expect(
      within(dialog).getByText('No chat options are configured in this workspace yet.')
    ).toBeInTheDocument()
  })

  it('opens the palette from the ＋ button with nothing configured', async () => {
    const { props } = renderComposer({ value: '' })

    fireEvent.click(screen.getByRole('button', { name: 'Add' }))

    expect(props.onOpenPalette).toHaveBeenCalledWith('everything')
    const dialog = await screen.findByRole('dialog')
    expect(
      within(dialog).getByText('No chat options are configured in this workspace yet.')
    ).toBeInTheDocument()
  })

  it('sends on ⏎ under a fine pointer and consumes the key', () => {
    const { props } = renderComposer({ value: 'ship it' })

    expect(fireEvent.keyDown(field(), { key: 'Enter' })).toBe(false)
    expect(props.onSubmit).toHaveBeenCalledWith('ship it')
  })

  it('never sends on ⇧⏎ and leaves the new line to the field', () => {
    const { props } = renderComposer({ value: 'first line' })

    expect(fireEvent.keyDown(field(), { key: 'Enter', shiftKey: true })).toBe(true)
    expect(props.onSubmit).not.toHaveBeenCalled()
  })

  it('never sends an empty or whitespace-only draft', () => {
    const { props } = renderComposer({ value: '   ' })

    fireEvent.keyDown(field(), { key: 'Enter' })

    expect(props.onSubmit).not.toHaveBeenCalled()
  })

  /* J1 (decided 2026-12-09): `/` as the first character lands in the field and lists the commands
     above the box; it no longer opens the snippet scope of the palette. */
  it('leaves a lone / in the field and lists the slash commands above the box', () => {
    const empty = renderComposer({ value: '', snippets: [{ id: 'brief', label: 'Brief' }] })
    expect(fireEvent.keyDown(field(), { key: '/' })).toBe(true)
    expect(empty.props.onOpenPalette).not.toHaveBeenCalled()
    empty.unmount()

    renderComposer({ value: '/' })
    const list = screen.getByRole('listbox', { name: 'Commands' })
    /* Only the commands whose destination exists: no new-conversation entry, no skills, no files,
       no context search and no model configuration were handed in. */
    expect(within(list).getAllByRole('option').map((option) => option.textContent)).toEqual([
      '/taskAs a task for Work',
    ])
  })

  it('filters the slash list while typing and runs the active command on Enter', () => {
    const { props } = renderComposer({
      value: '/ne',
      accessEntries: [{ id: 'new-conversation', label: 'New conversation' }],
      onSelectPaletteEntry: vi.fn(),
    })

    const list = screen.getByRole('listbox', { name: 'Commands' })
    expect(within(list).getAllByRole('option').map((option) => option.textContent)).toEqual([
      '/newNew conversation',
    ])

    expect(fireEvent.keyDown(field(), { key: 'Enter' })).toBe(false)
    expect(props.onChange).toHaveBeenCalledWith('')
    expect(props.onSelectPaletteEntry).toHaveBeenCalledWith('access', 'new-conversation')
    expect(props.onSubmit).not.toHaveBeenCalled()
  })

  it('closes the slash list on Escape and on a tap outside', () => {
    const first = renderComposer({ value: '/' })
    fireEvent.keyDown(field(), { key: 'Escape' })
    expect(screen.queryByRole('listbox', { name: 'Commands' })).not.toBeInTheDocument()
    first.unmount()

    renderComposer({ value: '/' })
    fireEvent.pointerDown(document.body)
    expect(screen.queryByRole('listbox', { name: 'Commands' })).not.toBeInTheDocument()
  })

  it('opens the context scope from a lone @', () => {
    const { props } = renderComposer({
      value: '',
      contextEntities: [{ id: 'acme', label: 'Acme' }],
    })

    fireEvent.keyDown(field(), { key: '@' })

    expect(props.onOpenPalette).toHaveBeenCalledWith('context')
  })

  it('leaves / and @ literal mid-sentence', () => {
    const { props } = renderComposer({ value: 'apps/web' })

    expect(fireEvent.keyDown(field(), { key: '/' })).toBe(true)
    expect(fireEvent.keyDown(field(), { key: '@' })).toBe(true)
    expect(props.onOpenPalette).not.toHaveBeenCalled()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('opens everything on ⌘J from the field, exactly once', () => {
    const { props } = renderComposer({
      value: 'mid sentence',
      snippets: [{ id: 'brief', label: 'Brief' }],
    })

    fireEvent.keyDown(field(), { key: 'j', metaKey: true })

    expect(props.onOpenPalette).toHaveBeenCalledTimes(1)
    expect(props.onOpenPalette).toHaveBeenCalledWith('everything')
  })

  it('opens everything on ⌘J from anywhere on the screen', () => {
    const { props } = renderComposer({ snippets: [{ id: 'brief', label: 'Brief' }] })

    fireEvent.keyDown(document.body, { key: 'j', ctrlKey: true })

    expect(props.onOpenPalette).toHaveBeenCalledWith('everything')
  })
})

/**
 * The owner's rule for a phone, wired end to end: under a coarse pointer ⏎ writes a line and the
 * only way to send anything at all is the send button.
 *
 * Asserted through the live `matchMedia` subscription rather than by handing the component a prop,
 * because the prop version would pass while the real page still read the desk grammar.
 */
describe('the key grammar under a coarse pointer', () => {
  let restorePointer: (() => void) | null = null

  beforeEach(() => {
    restorePointer = installPointerKind('coarse')
  })

  afterEach(() => {
    restorePointer?.()
    restorePointer = null
  })

  it('opens a line on ⏎, never sends, and leaves the key to the field', () => {
    const { props } = renderComposer({ value: 'first line' })

    // Not consumed: the textarea's own default is what writes the line break.
    expect(fireEvent.keyDown(field(), { key: 'Enter' })).toBe(true)
    expect(props.onSubmit).not.toHaveBeenCalled()
  })

  it('never sends on ⇧⏎ either, so no key on the keyboard sends', () => {
    const { props } = renderComposer({ value: 'first line' })

    expect(fireEvent.keyDown(field(), { key: 'Enter', shiftKey: true })).toBe(true)
    expect(fireEvent.keyDown(field(), { key: 'Enter', metaKey: true })).toBe(true)
    expect(props.onSubmit).not.toHaveBeenCalled()
  })

  it('still sends from the send button — the one way out on a phone', () => {
    const { props } = renderComposer({ value: 'ship it' })

    fireEvent.click(screen.getByRole('button', { name: 'Send' }))

    expect(props.onSubmit).toHaveBeenCalledWith('ship it')
  })

  it('keeps / literal for the slash list and ⌘J for the palette, which a keyboard still reaches', () => {
    const { props } = renderComposer({ value: '', snippets: [{ id: 'brief', label: 'Brief' }] })

    expect(fireEvent.keyDown(field(), { key: '/' })).toBe(true)
    expect(props.onOpenPalette).not.toHaveBeenCalled()
    fireEvent.keyDown(document.body, { key: 'j', metaKey: true })
    expect(props.onOpenPalette).toHaveBeenCalledWith('everything')
  })
})

/** The button is the send path on every pointer, so it is proven on the desk as well. */
describe('the send button', () => {
  it('sends under a fine pointer too', () => {
    const restorePointer = installPointerKind('fine')
    try {
      const { props } = renderComposer({ value: 'ship it' })

      fireEvent.click(screen.getByRole('button', { name: 'Send' }))

      expect(props.onSubmit).toHaveBeenCalledWith('ship it')
    } finally {
      restorePointer()
    }
  })
})

describe('picks never send', () => {
  it('reports a command row to the owner and never to onSubmit', async () => {
    const { props } = renderComposer({
      accessEntries: [{ id: 'new-conversation', label: 'New conversation' }],
      onSelectPaletteEntry: vi.fn(),
    })

    fireEvent.keyDown(document.body, { key: 'j', metaKey: true })
    const dialog = await screen.findByRole('dialog')
    /* "New conversation" left the root rows (decided 2026-12-09); a typed search still finds it. */
    expect(within(dialog).queryByText('New conversation')).not.toBeInTheDocument()
    fireEvent.change(within(dialog).getByRole('textbox', { name: 'Search chat options' }), {
      target: { value: 'new' },
    })
    fireEvent.click(within(dialog).getByText('New conversation'))

    expect(props.onSelectPaletteEntry).toHaveBeenCalledWith('access', 'new-conversation')
    expect(props.onSubmit).not.toHaveBeenCalled()
  })

  it('reports a model row behind the model sub-view instead of guessing', async () => {
    const { props } = renderComposer({
      models: [{ id: 'model-deep', label: 'sara-deep-1' }],
      configuration: CONFIGURATION,
      onSelectPaletteEntry: vi.fn(),
    })

    fireEvent.keyDown(document.body, { key: 'j', metaKey: true })
    const dialog = await screen.findByRole('dialog')
    /* G1: the root's Model row opens the engine view. No preset equals the selection, so it shows
       Custom and its card with the Model row. */
    fireEvent.click(within(dialog).getByRole('button', { name: /^Model\s*sara-auto-1, thinking On/ }))
    expect(dialog).toHaveAttribute('data-view', 'engine')
    fireEvent.click(within(dialog).getByRole('button', { name: /^Model\s*sara-auto-1$/ }))
    fireEvent.click(within(dialog).getByText('sara-deep-1'))

    expect(props.onSelectPaletteEntry).toHaveBeenCalledWith('model', 'model-deep')
    expect(props.onSubmit).not.toHaveBeenCalled()
  })
})

describe('context for the next turn (K1)', () => {
  it('opens the context picker from a lone @, shows a pick as a pill and sends it as one readable line', async () => {
    const onSearchContext = vi.fn().mockResolvedValue({
      items: [{ type: 'contact', id: 'c-1', name: 'Anna Berger', extra: 'Hofer GmbH' }],
      hasMore: false,
      nextOffset: null,
    })
    const { props } = renderComposer({ value: '', onSearchContext })

    expect(fireEvent.keyDown(field(), { key: '@' })).toBe(false)
    expect(props.onOpenPalette).toHaveBeenCalledWith('context')
    const dialog = await screen.findByRole('dialog')
    fireEvent.click(await within(dialog).findByRole('button', { name: /Anna Berger/ }, { timeout: 2000 }))
    fireEvent.keyDown(document.body, { key: 'Escape' })
    fireEvent.keyDown(document.body, { key: 'Escape' })

    const pills = screen.getByRole('list', { name: 'Context for this message' })
    expect(within(pills).getByText('Anna Berger')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    expect(props.onSubmit).toHaveBeenCalledWith('Context: Anna Berger (Contact)', '')
    expect(screen.queryByRole('list', { name: 'Context for this message' })).not.toBeInTheDocument()
  })
})

describe('context that waits for the owner (K1)', () => {
  async function pickAnna(overrides: Parameters<typeof renderComposer>[0] = {}) {
    const onSearchContext = vi.fn().mockResolvedValue({
      items: [{ type: 'contact', id: 'c-1', name: 'Anna Berger', extra: null }],
      hasMore: false,
      nextOffset: null,
    })
    const result = renderComposer({ value: 'Fass zusammen', onSearchContext, ...overrides })
    fireEvent.keyDown(document.body, { key: 'j', metaKey: true })
    const dialog = await screen.findByRole('dialog')
    fireEvent.click(within(dialog).getByText('Attach context'))
    fireEvent.click(await within(dialog).findByRole('button', { name: /Anna Berger/ }, { timeout: 2000 }))
    fireEvent.keyDown(document.body, { key: 'Escape' })
    fireEvent.keyDown(document.body, { key: 'Escape' })
    return result
  }

  it('keeps the pills when the owner holds the turn back', async () => {
    const onSubmit = vi.fn().mockResolvedValue(false)
    await pickAnna({ onSubmit })

    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    expect(onSubmit).toHaveBeenCalledWith('Fass zusammen\n\nContext: Anna Berger (Contact)', 'Fass zusammen')
    await act(async () => undefined)
    expect(screen.getByRole('list', { name: 'Context for this message' })).toBeInTheDocument()
  })

  it('starts over in another conversation and keeps the picks when a new one adopts its thread', async () => {
    const { rerender, props } = await pickAnna({ conversationKey: null })
    /* The same provider tree the fixture renders, so the composer itself is kept across rerenders. */
    const client = new QueryClient()
    const wrap = (ui: ReactElement) => (
      <QueryClientProvider client={client}>
        <NextIntlClientProvider locale="en" messages={TEST_MESSAGES} timeZone="Europe/Berlin">
          {ui}
        </NextIntlClientProvider>
      </QueryClientProvider>
    )

    rerender(wrap(<Composer {...props} conversationKey="tenant:thread-1" />))
    expect(screen.getByRole('list', { name: 'Context for this message' })).toBeInTheDocument()

    rerender(wrap(<Composer {...props} conversationKey="tenant:thread-2" />))
    expect(screen.queryByRole('list', { name: 'Context for this message' })).not.toBeInTheDocument()
  })
})

describe('autogrow', () => {
  it('stays a row on one line and becomes a column past it', () => {
    const restoreShort = stubFieldScrollHeight(30)
    const short = renderComposer({ value: 'one line' })
    expect(short.container.querySelector('[data-sara-chat-pane="composer"]')).toHaveAttribute(
      'data-layout',
      'row'
    )
    short.unmount()
    restoreShort()

    const restoreTall = stubFieldScrollHeight(74)
    const tall = renderComposer({ value: 'a draft that has grown past one line' })
    expect(tall.container.querySelector('[data-sara-chat-pane="composer"]')).toHaveAttribute(
      'data-layout',
      'column'
    )
    expect(field().style.height).toBe('74px')
    tall.unmount()
    restoreTall()
  })

  it('stops at the bounded height and then scrolls internally', () => {
    const restore = stubFieldScrollHeight(600)
    renderComposer({ value: 'a very long draft' })

    expect(field().style.height).toBe('140px')
    restore()
  })

  it('carries the grip from about six lines and cycles the stages on a tap', () => {
    const restore = stubFieldScrollHeight(30)
    const short = renderComposer({ value: 'one line' })
    expect(screen.queryByRole('button', { name: /Make the box larger or smaller/ })).not.toBeInTheDocument()
    short.unmount()

    renderComposer({ value: 'one\ntwo\nthree\nfour\nfive\nsix' })
    const grip = screen.getByRole('button', { name: 'Make the box larger or smaller, now Compact' })
    /* A click without a pointer behind it is the keyboard's tap. */
    fireEvent.click(grip, { detail: 0 })
    expect(
      screen.getByRole('button', { name: 'Make the box larger or smaller, now Half' })
    ).toBeInTheDocument()
    restore()
  })
})

describe('the footer', () => {
  it('is silent in both slots when the field is blurred and empty', () => {
    const { container } = renderComposer({ value: '' })

    expect(screen.queryByText('send')).not.toBeInTheDocument()
    expect(screen.queryByText('commands')).not.toBeInTheDocument()
    expect(container.querySelector('[data-sara-chat-pane="composer"]')).toHaveAttribute(
      'data-footer-notice',
      'empty'
    )
  })

  it('shows only the doors that open while no typed row exists', () => {
    renderComposer({ value: '' })

    fireEvent.focus(field())

    /* `/` always opens the slash list (J1); `@` advertises itself only while it opens something. */
    expect(screen.getByText('commands')).toBeInTheDocument()
    expect(screen.queryByText('context')).not.toBeInTheDocument()
    expect(screen.getByText('everything')).toBeInTheDocument()
  })

  it('shows the typed doors again once their rows exist', () => {
    renderComposer({
      value: '',
      snippets: [{ id: 'brief', label: 'Brief' }],
      contextEntities: [{ id: 'acme', label: 'Acme' }],
    })

    fireEvent.focus(field())

    expect(screen.getByText('commands')).toBeInTheDocument()
    expect(screen.getByText('context')).toBeInTheDocument()
    expect(screen.getByText('everything')).toBeInTheDocument()
  })

  it('shows the typing hint beside the vocabulary once there is a draft', () => {
    renderComposer({ value: 'a draft' })

    fireEvent.focus(field())

    expect(screen.getByText('send')).toBeInTheDocument()
    expect(screen.getByText('new line')).toBeInTheDocument()
    expect(screen.getByText('everything')).toBeInTheDocument()
  })

  it('yields the vocabulary to a notice and suppresses it at the done stage', () => {
    const notice = renderComposer({
      footerNotice: {
        kind: 'event',
        iconName: 'status.success',
        messageKey: 'errors.CHAT_STREAM_INTERRUPTED',
      },
    })
    fireEvent.focus(field())
    expect(screen.getByText('The stream stopped before the answer finished')).toBeInTheDocument()
    expect(screen.queryByText('commands')).not.toBeInTheDocument()
    notice.unmount()

    renderComposer({ stage: 'done' })
    fireEvent.focus(field())
    expect(screen.queryByText('commands')).not.toBeInTheDocument()
  })

  it('renders an agent status from its status key, never from text', () => {
    renderComposer({
      footerNotice: {
        kind: 'agentStatus',
        statusTranslationKey: 'status.running',
        tone: 'progress',
      },
    })

    expect(screen.getByText('Running')).toBeInTheDocument()
  })

  it('lets a notice decay after the window and then returns the slot', () => {
    vi.useFakeTimers()
    renderComposer({
      footerNotice: {
        kind: 'event',
        iconName: 'status.success',
        messageKey: 'errors.CHAT_STREAM_INTERRUPTED',
      },
    })

    expect(screen.getByText('The stream stopped before the answer finished')).toBeInTheDocument()

    act(() => {
      vi.advanceTimersByTime(8_000)
    })
    expect(screen.getByText('The stream stopped before the answer finished')).toBeInTheDocument()

    act(() => {
      vi.advanceTimersByTime(1_500)
    })
    expect(
      screen.queryByText('The stream stopped before the answer finished')
    ).not.toBeInTheDocument()
  })
})

describe('offline', () => {
  it('keeps Send enabled and puts one line in the event slot', () => {
    renderComposer({ isOffline: true, value: 'a draft' })

    expect(screen.getByRole('button', { name: 'Send' })).toBeEnabled()
    expect(
      screen.getByText('Offline: nothing leaves this device until the connection returns')
    ).toBeInTheDocument()
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
  })

  it('queues the draft and says so', () => {
    const { props } = renderComposer({ isOffline: true, value: 'send me later' })

    fireEvent.click(screen.getByRole('button', { name: 'Send' }))

    expect(props.onSubmit).toHaveBeenCalledWith('send me later')
    expect(screen.getByText('Queued: it sends when the connection returns')).toBeInTheDocument()
  })

  it('refuses out loud and keeps the draft when the owner asked it to refuse', () => {
    const { props } = renderComposer({
      isOffline: true,
      value: 'send me later',
      offlineSendBehavior: 'refuse',
    })

    fireEvent.click(screen.getByRole('button', { name: 'Send' }))

    expect(props.onSubmit).not.toHaveBeenCalled()
    expect(screen.getByText('Not sent: you are offline and the draft is kept')).toBeInTheDocument()
    expect(field()).toHaveValue('send me later')
  })
})

describe('a cancellable run', () => {
  it('turns Send into Stop with its own accessible name', () => {
    const onCancelRun = vi.fn()
    const { props } = renderComposer({ value: '', onCancelRun })

    const stop = screen.getByRole('button', { name: 'Stop this run' })
    fireEvent.click(stop)

    expect(onCancelRun).toHaveBeenCalledTimes(1)
    expect(props.onSubmit).not.toHaveBeenCalled()
    expect(screen.queryByRole('button', { name: 'Send' })).not.toBeInTheDocument()
  })

  it('sends as soon as there is text, and gives Stop to the status line', () => {
    const onStopMoved = vi.fn()
    const { props } = renderComposer({ value: 'one more question', onCancelRun: vi.fn(), stopHasPlace: true, onStopMoved })

    expect(onStopMoved).toHaveBeenLastCalledWith(true)
    expect(screen.queryByRole('button', { name: 'Stop this run' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    expect(props.onSubmit).toHaveBeenCalledWith('one more question')
  })

  it('keeps Stop beside Send when no status line can take it', () => {
    renderComposer({ value: 'one more question', onCancelRun: vi.fn() })
    expect(screen.getByRole('button', { name: 'Stop this run' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Send' })).toBeInTheDocument()
  })
})

describe('the upload row', () => {
  it('reports progress, cancel and retry per chip without performing a transfer', () => {
    const onCancelUpload = vi.fn()
    const onRetryUpload = vi.fn()
    renderComposer({
      uploads: [
        { id: 'a', name: 'brief.pdf', status: 'uploading', progressPercent: 40 },
        { id: 'b', name: 'notes.md', status: 'failed', progressPercent: null },
      ],
      onCancelUpload,
      onRetryUpload,
    })

    expect(screen.getByRole('list', { name: 'Attachments' })).toBeInTheDocument()
    expect(screen.getByRole('progressbar', { name: 'brief.pdf' })).toHaveAttribute(
      'aria-valuenow',
      '40'
    )

    fireEvent.click(screen.getByRole('button', { name: 'Cancel the upload of brief.pdf' }))
    fireEvent.click(screen.getByRole('button', { name: 'Retry the upload of notes.md' }))

    expect(onCancelUpload).toHaveBeenCalledWith('a')
    expect(onRetryUpload).toHaveBeenCalledWith('b')
  })

  it('renders no row at all when there is nothing attached', () => {
    renderComposer()

    expect(screen.queryByRole('list', { name: 'Attachments' })).not.toBeInTheDocument()
  })
})

/**
 * The palette is a modal, and a modal owes the reader two things on the way out: the focus trap
 * holds while it is open, and the focus goes back to where it came from once it is not. The panel
 * has no Radix trigger of its own — the door is a plain button and ⌘J can arrive from anywhere on
 * the screen — so nothing returns the focus unless the composer says where it came from.
 */
describe('the palette as a modal', () => {
  const ROWS = [
    { id: 'kickoff', label: 'Kickoff brief', insertText: 'Draft a kickoff brief' },
    { id: 'standup', label: 'Standup note', insertText: 'Write a standup note' },
  ]

  it('holds the focus inside the panel while it is open', async () => {
    renderComposer({ snippets: ROWS })
    fireEvent.click(screen.getByRole('button', { name: 'Add' }))
    const dialog = await screen.findByRole('dialog')

    expect(dialog.contains(document.activeElement)).toBe(true)
    expect(document.activeElement).not.toBe(document.body)
  })

  it('returns the focus to the door that opened it', async () => {
    renderComposer({ snippets: ROWS })
    const door = screen.getByRole('button', { name: 'Add' })
    fireEvent.click(door)
    const dialog = await screen.findByRole('dialog')

    fireEvent.keyDown(dialog, { key: 'Escape' })

    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(document.activeElement).toBe(door)
  })

  it('returns the focus to the field when ⌘J opened the palette from the field', async () => {
    renderComposer({ snippets: ROWS })
    /* A real `.focus()`, not `fireEvent.focus`: the opener is read off `document.activeElement`,
       and a dispatched focus event never moves it. */
    field().focus()
    expect(document.activeElement).toBe(field())
    fireEvent.keyDown(field(), { key: 'j', metaKey: true })
    const dialog = await screen.findByRole('dialog')

    fireEvent.keyDown(dialog, { key: 'Escape' })

    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(document.activeElement).toBe(field())
  })

  /* The rows are the palette's substance. Their order is the product's own priority — the file
     pick above the DAM pick, the DAM pick above the library — so a modal pass must not reorder
     them, and the assertion is on the sequence, not on a count. */
  it('keeps every wired row, in order, behind the modal', async () => {
    renderComposer({
      accessEntries: [
        { id: 'new-conversation', label: 'New conversation' },
        {
          id: 'attach-file',
          label: 'Attach file',
          description: 'Documents, images and audio.',
        },
        { id: 'pick-dam-asset', label: 'Pick from Files' },
      ],
      skills: [{ id: 'skill-1', label: 'Thread summary' }],
      models: [{ id: 'model-deep', label: 'sara-deep-1' }],
    })
    fireEvent.click(screen.getByRole('button', { name: 'Add' }))
    const dialog = await screen.findByRole('dialog')

    /* Row buttons only: a row carries a two-line text column, the footer's and the back row's
       buttons do not, so the sequence below is the row order and nothing else. */
    const titles = Array.from(dialog.querySelectorAll('button'))
      .filter((button) => button.querySelector('span > span'))
      .map((button) => (button.textContent ?? '').trim())
    /* Decided 2026-12-09 (S2, U1): the upload is the Datei tile (only where files may be attached),
       "New conversation" left the sheet, and no heading separates the groups. */
    expect(titles).toEqual([
      'From FilesAlready in Files, no new upload',
      'Skills1 in your library',
    ])

    /* The DAM row drills inside the panel (U5) instead of opening a second dialog beside it. */
    fireEvent.click(within(dialog).getByText('From Files'))
    expect(within(dialog).getByRole('button', { name: 'Back to From Files' })).toBeInTheDocument()
  })

  it('closes on Escape from the root scope and keeps the draft', async () => {
    const { props } = renderComposer({ value: 'half a sentence', snippets: ROWS })
    fireEvent.keyDown(document.body, { key: 'j', metaKey: true })
    const dialog = await screen.findByRole('dialog')

    fireEvent.keyDown(dialog, { key: 'Escape' })

    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(props.onSubmit).not.toHaveBeenCalled()
    expect(field()).toHaveValue('half a sentence')
  })
})
