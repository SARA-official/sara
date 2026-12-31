import * as React from 'react'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { DrawerHeader, MobileDrawer, MobileDrawerCoordinator, drawerGeometry, drawerRoom } from './MobileDrawer'

const labels = { compact: 'Small', half: 'Medium', full: 'Large' }

describe('MobileDrawer', () => {
  it('shares the docked header, remembers explicit choices and allows the transcript to scroll', () => {
    const onClose = vi.fn()
    const onPointChange = vi.fn()
    render(
      <MobileDrawer open onOpenChange={vi.fn()} title="SARA" resizeLabel="Resize" pointLabels={labels}
        initialPoint="compact" onPointChange={onPointChange}
        header={<DrawerHeader title={<span>SARA</span>} actions={<a href="/chat">Open</a>} closeLabel="Close" onClose={onClose} />}>
        <div data-sara-scroll-owner="split-primary">Transcript</div>
      </MobileDrawer>
    )
    expect(screen.getByRole('heading', { name: 'SARA' })).toBeVisible()
    expect(screen.getByRole('link')).toHaveAttribute('href', '/chat')
    const handle = screen.getByRole('slider')
    expect(handle).toHaveAttribute('aria-valuetext', 'Small')
    fireEvent.keyDown(handle, { key: 'End' })
    expect(onPointChange).toHaveBeenCalledWith('full')
    const transcript = screen.getByText('Transcript')
    Object.defineProperties(transcript, { scrollHeight: { value: 500 }, clientHeight: { value: 200 } })
    fireEvent.touchStart(transcript, { touches: [{ clientY: 100 }] })
    expect(fireEvent.touchMove(transcript, { touches: [{ clientY: 70 }] })).toBe(true)
    expect(fireEvent.touchMove(transcript, { touches: [{ clientY: 130 }] })).toBe(false)
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    expect(onClose).toHaveBeenCalledOnce()
  })

  it('keeps a scope switcher and an action before the close button in a single header', () => {
    const onClose = vi.fn()
    render(<DrawerHeader title={<button type="button">Recent</button>}
      actions={<button type="button">Folders</button>} closeLabel="Close" onClose={onClose} />)
    const buttons = screen.getAllByRole('button')
    expect(buttons.map((button) => button.textContent || button.getAttribute('aria-label'))).toEqual(['Recent', 'Folders', 'Close'])
    fireEvent.click(buttons[2]!)
    expect(onClose).toHaveBeenCalledOnce()
  })

  it('keeps a focused drawer control visible when the visual viewport changes', () => {
    const viewport = new EventTarget()
    vi.stubGlobal('visualViewport', viewport)
    const view = render(
      <MobileDrawer open onOpenChange={vi.fn()} title="Task" resizeLabel="Resize" pointLabels={labels}>
        <input aria-label="Comment" />
      </MobileDrawer>
    )
    const input = screen.getByRole('textbox', { name: 'Comment' })
    const scrollIntoView = vi.fn()
    input.scrollIntoView = scrollIntoView
    input.focus()
    viewport.dispatchEvent(new Event('resize'))
    expect(scrollIntoView).toHaveBeenCalledWith({ block: 'nearest', inline: 'nearest' })
    view.unmount()
    vi.unstubAllGlobals()
  })

  it('remembers the chosen point across search and closing, and lets an editor consume Escape', () => {
    const onOpenChange = vi.fn()
    const onEscapeKeyDown = vi.fn((event: KeyboardEvent) => event.preventDefault())
    const drawer = (open: boolean, requestedPoint: 'full' | null = null) => (
      <MobileDrawer open={open} onOpenChange={onOpenChange} title="History" resizeLabel="Resize"
        pointLabels={labels} requestedPoint={requestedPoint} onEscapeKeyDown={onEscapeKeyDown}>
        <div>Content</div>
      </MobileDrawer>
    )
    const view = render(drawer(true))
    fireEvent.keyDown(screen.getByRole('slider'), { key: 'Home' })
    expect(screen.getByRole('slider')).toHaveAttribute('aria-valuetext', 'Small')
    view.rerender(drawer(true, 'full'))
    expect(screen.getByRole('slider')).toHaveAttribute('aria-valuetext', 'Large')
    view.rerender(drawer(true))
    expect(screen.getByRole('slider')).toHaveAttribute('aria-valuetext', 'Small')
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(onEscapeKeyDown).toHaveBeenCalledOnce()
    expect(onOpenChange).not.toHaveBeenCalled()
    view.rerender(drawer(false))
    view.rerender(drawer(true))
    expect(screen.getByRole('slider')).toHaveAttribute('aria-valuetext', 'Small')
  })

  it('keeps the room unchanged without a pan and clamps it below the status bar when the page is panned', () => {
    // 390 x 844, top inset 59: a room of 623 px that ends at 758.
    expect(drawerRoom({ height: 623, bottom: 758, viewportOffsetTop: 0, topReserve: 83 })).toBe(623)
    // Keyboard open, the visual viewport panned 300 px down: only 758 - 300 - 83 px stay visible.
    expect(drawerRoom({ height: 623, bottom: 758, viewportOffsetTop: 300, topReserve: 83 })).toBe(375)
    expect(drawerRoom({ height: 623, bottom: 758, viewportOffsetTop: 900, topReserve: 83 })).toBe(0)
  })

  it('never lets the tallest point reach under the top safe area while the visual viewport is panned', () => {
    const viewport = Object.assign(new EventTarget(), { offsetTop: 0 })
    vi.stubGlobal('visualViewport', viewport)
    const rect = (height: number, bottom: number) =>
      ({ height, bottom, top: bottom - height, left: 0, right: 0, width: 0, x: 0, y: bottom - height, toJSON: () => ({}) }) as DOMRect
    const spy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.hasAttribute('data-sara-mobile-drawer-reserve')) return rect(83, 83)
      if (this.hasAttribute('data-sara-mobile-drawer-probe')) return rect(623, 758)
      return rect(0, 0)
    })
    const view = render(
      <MobileDrawer open onOpenChange={vi.fn()} title="History" resizeLabel="Resize" pointLabels={labels}
        requestedPoint="full">
        <div>Content</div>
      </MobileDrawer>
    )
    const sheet = screen.getByRole('dialog', { name: 'History' })
    expect(sheet.style.blockSize).toBe('623px')
    viewport.offsetTop = 300
    act(() => {
      viewport.dispatchEvent(new Event('scroll'))
    })
    expect(sheet.style.blockSize).toBe('375px')
    view.unmount()
    spy.mockRestore()
    vi.unstubAllGlobals()
  })

  it('puts the drawer on the keyboard and caps it below the status bar while the keyboard is open', () => {
    // 844 layout, keyboard plus accessory bar 380: visual viewport 464 tall, iOS panned it 120 down.
    expect(drawerGeometry({ probeHeight: 623, probeBottom: 758, layoutHeight: 844,
      viewport: { height: 464, offsetTop: 120 }, topReserve: 83 })).toEqual({ available: 381, lift: 260 })
    // No keyboard: the footer room, no lift.
    expect(drawerGeometry({ probeHeight: 623, probeBottom: 758, layoutHeight: 844,
      viewport: { height: 844, offsetTop: 0 }, topReserve: 83 })).toEqual({ available: 623, lift: null })
  })

  it('anchors to the visible keyboard edge even if the installed fixed containing block shortens', () => {
    vi.stubGlobal('matchMedia', (media: string) => ({ matches: media === '(display-mode: standalone)' }))
    const viewport = Object.assign(new EventTarget(), { height: 542, offsetTop: 0 })
    vi.stubGlobal('visualViewport', viewport)
    vi.stubGlobal('innerHeight', 956)
    try {
      const view = render(<MobileDrawer open title="Search" onOpenChange={vi.fn()} resizeLabel="Resize" pointLabels={labels}>
        <input aria-label="Search" />
      </MobileDrawer>)
      const panel = screen.getByRole('dialog', { name: 'Search' })
      expect(panel.style.insetBlockEnd).toBe('calc(100% - 542px)')
      viewport.offsetTop = 20
      act(() => viewport.dispatchEvent(new Event('scroll')))
      expect(panel.style.insetBlockEnd).toBe('calc(100% - 562px)')
      view.unmount()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('lifts the sheet onto the visual viewport bottom and focuses a tapped field without scrolling', () => {
    const viewport = Object.assign(new EventTarget(), { height: window.innerHeight, offsetTop: 0 })
    vi.stubGlobal('visualViewport', viewport)
    const rect = (height: number, bottom: number) =>
      ({ height, bottom, top: bottom - height, left: 0, right: 0, width: 0, x: 0, y: bottom - height, toJSON: () => ({}) }) as DOMRect
    const spy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.hasAttribute('data-sara-mobile-drawer-reserve')) return rect(83, 83)
      if (this.hasAttribute('data-sara-mobile-drawer-probe')) return rect(600, window.innerHeight - 86)
      return rect(0, 0)
    })
    const view = render(
      <MobileDrawer open onOpenChange={vi.fn()} title="History" resizeLabel="Resize" pointLabels={labels}
        initialPoint={235} expandOnKeyboard>
        <input aria-label="Search" />
      </MobileDrawer>
    )
    const sheet = screen.getByRole('dialog', { name: 'History' })
    expect(sheet.style.insetBlockEnd).toBe('')
    expect(sheet.style.blockSize).toBe('240px')
    viewport.height = window.innerHeight - 380
    act(() => {
      viewport.dispatchEvent(new Event('resize'))
    })
    expect(sheet.style.insetBlockEnd).toBe('380px')
    expect(sheet.style.blockSize).toBe(`${window.innerHeight - 380 - 83}px`)
    const input = screen.getByRole('textbox', { name: 'Search' })
    const focus = vi.spyOn(input, 'focus')
    const event = new Event('touchend', { bubbles: true, cancelable: true })
    input.dispatchEvent(event)
    expect(event.defaultPrevented).toBe(true)
    expect(focus).toHaveBeenCalledWith({ preventScroll: true })
    viewport.height = window.innerHeight
    act(() => { viewport.dispatchEvent(new Event('resize')) })
    expect(sheet.style.blockSize).toBe('240px')
    view.unmount()
    spy.mockRestore()
    vi.unstubAllGlobals()
  })

  const rect = (height: number) => ({ height, bottom: 844, top: 844 - height, left: 0, right: 0, width: 0, x: 0, y: 844 - height, toJSON: () => ({}) }) as DOMRect
  const drawer = (props: Partial<React.ComponentProps<typeof MobileDrawer>> = {}, children: React.ReactNode = <button type="button">Rename</button>) => (
    <MobileDrawer open onOpenChange={vi.fn()} title="Menu" resizeLabel="Pull down to close" pointLabels={labels} {...props}>{children}</MobileDrawer>
  )

  it('is as high as its content, up to the tallest point, and its handle only closes', () => {
    let content = 400
    // 60 px of handle, border and home indicator stand around a body of 440.
    const spy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.hasAttribute('data-sara-mobile-drawer-probe')) return rect(700)
      if (this.hasAttribute('data-sara-mobile-drawer')) return rect(500)
      if (this.className.includes('body')) return rect(440)
      return rect(this.className.includes('content') ? content : 0)
    })
    const onOpenChange = vi.fn()
    const onPointChange = vi.fn()
    const view = render(drawer({ fit: 'content', onOpenChange, onPointChange }))
    expect(screen.getByRole('dialog').style.blockSize).toBe('460px')
    expect(screen.queryByRole('slider')).toBeNull()
    const handle = screen.getByRole('button', { name: 'Pull down to close' })
    fireEvent.keyDown(handle, { key: 'ArrowUp' })
    fireEvent.keyDown(handle, { key: 'End' })
    expect(onOpenChange).not.toHaveBeenCalled()
    fireEvent.keyDown(handle, { key: 'Enter' })
    expect(onOpenChange).toHaveBeenCalledWith(false)
    expect(onPointChange).not.toHaveBeenCalled()
    view.unmount()
    content = 2000
    render(drawer({ fit: 'content' }))
    expect(screen.getByRole('dialog').style.blockSize).toBe('700px')
    spy.mockRestore()
  })

  it('keeps what is in it while it changes between three heights and the height of its content', () => {
    const view = render(drawer({ initialPoint: 'compact' }))
    const button = screen.getByRole('button', { name: 'Rename' })
    view.rerender(drawer({ initialPoint: 'compact', fit: 'content' }))
    expect(screen.getByRole('button', { name: 'Rename' })).toBe(button)
    view.rerender(drawer({ initialPoint: 'compact' }))
    expect(screen.getByRole('button', { name: 'Rename' })).toBe(button)
    expect(screen.getByRole('slider')).toHaveAttribute('aria-valuetext', 'Small')
  })

  it('closes from outside, takes the focus, keeps Tab inside, hides what it covers but no toast, and gives the focus back', () => {
    const toasts = document.createElement('div')
    toasts.innerHTML = '<ol class="sara-toast__viewport"></ol>'
    document.body.append(toasts)
    const onOpenChange = vi.fn()
    const page = (open: boolean) => <><button type="button">Open</button>{drawer({ open, onOpenChange }, <><button type="button">One</button><button type="button" disabled>Off</button><button type="button">Two</button></>)}</>
    const view = render(page(false))
    const opener = screen.getByRole('button', { name: 'Open' })
    opener.focus()
    view.rerender(page(true))
    const sheet = screen.getByRole('dialog', { name: 'Menu' })
    expect(sheet).toHaveFocus()
    expect(view.container).toHaveAttribute('aria-hidden', 'true')
    expect(toasts).not.toHaveAttribute('aria-hidden')
    fireEvent.click(sheet.previousElementSibling!.previousElementSibling!)
    expect(onOpenChange).toHaveBeenCalledWith(false)

    for (const node of sheet.querySelectorAll('*')) node.getClientRects = () => [rect(10)] as unknown as DOMRectList
    screen.getByRole('button', { name: 'Two' }).focus()
    fireEvent.keyDown(document.activeElement!, { key: 'Tab' })
    expect(screen.getByRole('slider')).toHaveFocus()
    fireEvent.keyDown(document.activeElement!, { key: 'Tab', shiftKey: true })
    expect(screen.getByRole('button', { name: 'Two' })).toHaveFocus()

    view.rerender(page(false))
    expect(view.container).not.toHaveAttribute('aria-hidden')
    expect(opener).toHaveFocus()
    toasts.remove()
  })

  it('is not left by the dropdown that opened it, and returns the focus to that dropdown’s button', () => {
    const page = (open: boolean) => <><button type="button">More</button>{drawer({ open })}</>
    const view = render(page(false))
    view.rerender(page(true))
    const sheet = screen.getByRole('dialog', { name: 'Menu' })
    // The dropdown closes after its choice has opened the drawer, and hands the focus to its button.
    screen.getByText('More').focus()
    expect(sheet).toHaveFocus()
    view.rerender(page(false))
    expect(screen.getByText('More')).toHaveFocus()
  })

  it('leaves the focus where its caller put it, and never returns it to a text field', () => {
    const page = (open: boolean) => <>{open ? null : <input aria-label="Name" autoFocus />}<button type="button">Open</button>{drawer({ open })}</>
    const view = render(<><button type="button">Open</button>{drawer({ open: false })}</>)
    view.rerender(page(true))
    view.rerender(page(false))
    expect(screen.getByRole('textbox', { name: 'Name' })).toHaveFocus()
    view.unmount()

    const search = (open: boolean) => <><input aria-label="Search" />{drawer({ open })}</>
    const second = render(search(false))
    screen.getByRole('textbox', { name: 'Search' }).focus()
    second.rerender(search(true))
    second.rerender(search(false))
    expect(document.body).toHaveFocus()
  })
  it('closes on route change and focuses the new route content', async () => {
    function Fixture() {
      const [open, setOpen] = React.useState(true)
      const [routeKey, setRouteKey] = React.useState('today')
      const targetRef = React.useRef<HTMLHeadingElement>(null)
      return (
        <>
          <button type="button" onClick={() => setRouteKey('work')}>
            Change route
          </button>
          <h1 ref={targetRef} tabIndex={-1}>
            Work route
          </h1>
          <MobileDrawer resizeLabel="Resize" pointLabels={labels}
            open={open}
            onOpenChange={setOpen}
            routeKey={routeKey}
            getRouteFocusTarget={() => targetRef.current}
            title="Menu"
            closeLabel="Close menu"
          >
            <button type="button" onClick={() => setRouteKey('work')}>
              Open Work
            </button>
          </MobileDrawer>
        </>
      )
    }
    render(<Fixture />)
    fireEvent.click(await screen.findByRole('button', { name: 'Open Work' }))
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'Menu' })).not.toBeInTheDocument()
    )
    expect(screen.getByRole('heading', { name: 'Work route' })).toHaveFocus()
  })

  it('serializes sibling requests instead of nesting dialogs', async () => {
    function Fixture() {
      const [first, setFirst] = React.useState(false)
      const [second, setSecond] = React.useState(false)
      return (
        <MobileDrawerCoordinator>
          <button type="button" onClick={() => setFirst(true)}>
            Open first
          </button>
          <button type="button" onClick={() => setSecond(true)}>
            Open second
          </button>
          <MobileDrawer resizeLabel="Resize" pointLabels={labels}
            id="first"
            open={first}
            onOpenChange={setFirst}
            title="First"
            closeLabel="Close first"
          >
            <button>First action</button>
          </MobileDrawer>
          <MobileDrawer resizeLabel="Resize" pointLabels={labels}
            id="second"
            open={second}
            onOpenChange={setSecond}
            title="Second"
            closeLabel="Close second"
          >
            <button>Second action</button>
          </MobileDrawer>
        </MobileDrawerCoordinator>
      )
    }
    render(<Fixture />)
    fireEvent.click(screen.getByRole('button', { name: 'Open first' }))
    expect(await screen.findByRole('dialog', { name: 'First' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Open second', hidden: true }))
    await waitFor(() => expect(screen.getAllByRole('dialog')).toHaveLength(1))
    expect(screen.getByRole('dialog', { name: 'Second' })).toBeInTheDocument()
  })

  it('serializes simultaneous sibling requests without render-phase updates', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    function SheetOwner({ name }: { name: string }) {
      const [open, setOpen] = React.useState(true)
      return (
        <MobileDrawer resizeLabel="Resize" pointLabels={labels}
          id={name}
          open={open}
          onOpenChange={setOpen}
          title={name}
          closeLabel={`Close ${name}`}
        >
          <button type="button">{name} action</button>
        </MobileDrawer>
      )
    }
    render(
      <MobileDrawerCoordinator>
        <SheetOwner name="First" />
        <SheetOwner name="Second" />
      </MobileDrawerCoordinator>
    )
    expect(await screen.findByRole('dialog', { name: 'Second' })).toBeInTheDocument()
    expect(screen.getAllByRole('dialog')).toHaveLength(1)
    expect(
      consoleError.mock.calls.filter(([message]) =>
        String(message).includes('Cannot update a component')
      )
    ).toEqual([])
  })

  it('switches from sheet A to B and restores focus to a connected persistent trigger', async () => {
    function Fixture() {
      const [active, setActive] = React.useState<'first' | 'second' | null>(null)
      const triggerRef = React.useRef<HTMLButtonElement>(null)
      const getReturnFocusTarget = () => triggerRef.current
      return (
        <MobileDrawerCoordinator>
          <button ref={triggerRef} type="button" onClick={() => setActive('first')}>
            Open more
          </button>
          <MobileDrawer resizeLabel="Resize" pointLabels={labels}
            id="first"
            open={active === 'first'}
            onOpenChange={(open) => setActive(open ? 'first' : null)}
            getReturnFocusTarget={getReturnFocusTarget}
            title="First"
            closeLabel="Close first"
          >
            <button type="button" onClick={() => setActive('second')}>
              Open selector
            </button>
          </MobileDrawer>
          <MobileDrawer resizeLabel="Resize" pointLabels={labels}
            id="second"
            open={active === 'second'}
            onOpenChange={(open) => setActive(open ? 'second' : null)}
            getReturnFocusTarget={getReturnFocusTarget}
            title="Second"
            closeLabel="Close second"
          >
            <button type="button">Selector action</button>
          </MobileDrawer>
        </MobileDrawerCoordinator>
      )
    }

    render(<Fixture />)
    const persistentTrigger = screen.getByRole('button', { name: 'Open more' })
    persistentTrigger.focus()
    fireEvent.click(persistentTrigger)
    fireEvent.click(await screen.findByRole('button', { name: 'Open selector' }))

    expect(await screen.findByRole('dialog', { name: 'Second' })).toBeInTheDocument()
    expect(screen.getAllByRole('dialog')).toHaveLength(1)
    fireEvent.click(screen.getByRole('button', { name: 'Close second' }))
    await waitFor(() => expect(persistentTrigger).toHaveFocus())
    expect(persistentTrigger.isConnected).toBe(true)
  })

  it('keeps a persistent companion open and mounted while the route changes', () => {
    const change = vi.fn()
    const show = (routeKey: string) => drawer({ routeKey, preserveOnNavigation: true, onOpenChange: change, initialPoint: 'full' })
    const view = render(show('/contacts'))
    const dialog = screen.getByRole('dialog')
    view.rerender(show('/tasks'))
    expect(screen.getByRole('dialog')).toBe(dialog)
    expect(dialog).toHaveAttribute('data-sara-preserve-on-navigation')
    expect(change).not.toHaveBeenCalled()
  })
})
