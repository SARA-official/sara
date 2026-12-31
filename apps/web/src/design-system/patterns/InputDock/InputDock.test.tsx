import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { createInputDock, InputDock, type InputDockController, type InputDockRest } from '.'
import { decidesDrag } from './use-dock-drag'

/* jsdom has no PointerEvent: without one, fireEvent drops pointerType and the coordinates. */
class TestPointerEvent extends MouseEvent {
  pointerType: string
  pointerId: number
  constructor(type: string, init: PointerEventInit = {}) {
    super(type, init)
    this.pointerType = init.pointerType ?? 'mouse'
    this.pointerId = init.pointerId ?? 1
  }
}

const css = readFileSync(resolve(process.cwd(), 'src/design-system/patterns/InputDock/InputDock.module.css'), 'utf8')
const page = (scrollTop: number) => ({ scrollTop, clientHeight: 600, scrollHeight: 3000 })
const END = 2400

function dockAt(rest: InputDockRest, top: number): InputDockController {
  const dock = createInputDock(rest)
  dock.read(page(top), 'view')
  return dock
}

describe('where the field is there and where only its handle', () => {
  it('goes once the reader has scrolled more than 24px away, in either direction, and is back at the end', () => {
    const dock = dockAt('end', END)
    dock.read(page(END - 24))
    expect(dock.getState().away).toBe(false)
    dock.read(page(END - 25))
    expect(dock.getState().away).toBe(true)
    // Downwards is no reason to come back before the end is reached.
    dock.read(page(END - 200))
    dock.read(page(END - 60))
    expect(dock.getState().away).toBe(true)
    dock.read(page(END - 8))
    expect(dock.getState().away).toBe(false)
  })

  it('goes on the way down too', () => {
    const dock = dockAt('end', 1000)
    dock.read(page(1025))
    expect(dock.getState().away).toBe(true)
  })

  it('rests at its end only, or at both ends for a page that opens at its top', () => {
    const chat = dockAt('end', 1000)
    chat.read(page(1100))
    chat.read(page(0))
    expect(chat.getState().away).toBe(true)
    const today = dockAt('both-ends', 0)
    expect(today.getState().away).toBe(false)
    today.read(page(300))
    expect(today.getState().away).toBe(true)
    today.read(page(0))
    expect(today.getState().away).toBe(false)
    today.read(page(300))
    today.read(page(END))
    expect(today.getState().away).toBe(false)
  })

  it('stays while scrolling once opened by hand, and stays away once wiped away, until the page rests', () => {
    const dock = dockAt('end', 1000)
    dock.read(page(900))
    dock.byHand(false)
    dock.read(page(300))
    expect(dock.getState()).toMatchObject({ away: false, hand: 'open' })
    dock.read(page(END))
    expect(dock.getState().hand).toBeNull()

    dock.byHand(true)
    // Being at the end is not arriving there.
    dock.read(page(END + 3))
    expect(dock.getState()).toMatchObject({ away: true, hand: 'away' })
    dock.read(page(1000))
    dock.read(page(END))
    expect(dock.getState()).toMatchObject({ away: false, hand: null })
  })

  it('always stays while something is in it or somebody writes in it', () => {
    const dock = dockAt('end', 1000)
    dock.holds(true)
    dock.read(page(200))
    dock.giveWay()
    expect(dock.getState().away).toBe(false)
    dock.holds(false)
    dock.read(page(600))
    expect(dock.getState().away).toBe(true)
    dock.writing(true)
    expect(dock.getState().away).toBe(false)
  })

  it('does not take a move of the page for the reader’s scrolling', () => {
    const dock = dockAt('end', END)
    dock.read(page(1200), 'view')
    expect(dock.getState().away).toBe(false)
    dock.read(page(1190))
    expect(dock.getState().away).toBe(false)
    dock.viewMoves()
    dock.read(page(400))
    expect(dock.getState().away).toBe(false)
  })

  it('makes room for something long that is to be read, and begins anew with another page', () => {
    const dock = dockAt('end', END)
    // At its end the page shows all of it.
    dock.giveWay()
    expect(dock.getState().away).toBe(false)
    dock.read(page(1000), 'view')
    dock.giveWay()
    expect(dock.getState().away).toBe(true)
    dock.reset()
    expect(dock.getState()).toMatchObject({ away: false, hand: null })
  })
})

describe('decidesDrag', () => {
  it('needs a way or a flick, each in its own direction', () => {
    expect(decidesDrag('field', 57, 1000)).toBe(true)
    expect(decidesDrag('field', 40, 1000)).toBe(false)
    expect(decidesDrag('field', 40, 60)).toBe(true)
    expect(decidesDrag('handle', -31, 1000)).toBe(true)
    expect(decidesDrag('handle', -20, 1000)).toBe(false)
    expect(decidesDrag('handle', 60, 60)).toBe(false)
  })
})

describe('InputDock', () => {
  beforeEach(() => {
    vi.stubGlobal('PointerEvent', TestPointerEvent)
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query.includes('768'),
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    }))
    window.localStorage.clear()
  })
  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  function mount(dock = createInputDock('end'), onSend = vi.fn()) {
    const corner = { current: null as HTMLDivElement | null }
    const view = render(
      <div data-testid="beside">
        <div data-testid="scroller" style={{ overflowY: 'auto' }}>
          <InputDock dock={dock} labels={{ show: 'Show', hide: 'Hide' }} line={<p>Audio runs</p>} cornerRef={corner}>
            <div data-input-dock-box="">
              <textarea aria-label="Message" defaultValue="" />
              <button type="button" onClick={onSend}>Send</button>
            </div>
          </InputDock>
        </div>
      </div>
    )
    const root = view.container.querySelector<HTMLElement>('[data-input-dock]')!
    const layer = view.container.querySelector<HTMLElement>('[data-input-dock-layer]')!
    return { ...view, root, layer, corner, dock, onSend }
  }
  const finger = (el: Element, dx: number, dy = 0, release = true) => {
    fireEvent.pointerDown(el, { pointerType: 'touch', clientX: 100, clientY: 500 })
    fireEvent.pointerMove(el, { pointerType: 'touch', clientX: 100 + dx, clientY: 500 + dy })
    if (release) fireEvent.pointerUp(el, { pointerType: 'touch', clientX: 100 + dx, clientY: 500 + dy })
  }

  const path = (el: Element, points: Array<[number, number]>, end: 'up' | 'cancel' = 'up') => {
    fireEvent.pointerDown(el, { pointerType: 'touch', clientX: 100, clientY: 500 })
    for (const [dx, dy] of points) fireEvent.pointerMove(el, { pointerType: 'touch', clientX: 100 + dx, clientY: 500 + dy })
    const [dx, dy] = points[points.length - 1]!
    const event = { pointerType: 'touch', clientX: 100 + dx, clientY: 500 + dy }
    if (end === 'up') fireEvent.pointerUp(el, event)
    else fireEvent.pointerCancel(el, event)
  }

  it('is wiped away although the thumb begins on a slant', () => {
    const { dock } = mount()
    path(screen.getByLabelText('Message'), [[6, 9], [30, 16], [90, 22]])
    expect(dock.getState().away).toBe(true)
  })

  it('is wiped away although the browser takes the touch over in the middle', () => {
    const { dock } = mount()
    path(screen.getByLabelText('Message'), [[20, 4], [90, 12]], 'cancel')
    expect(dock.getState().away).toBe(true)
  })

  it('stays when the finger goes up or down', () => {
    const { dock } = mount()
    path(screen.getByLabelText('Message'), [[3, 20], [10, 90]])
    expect(dock.getState().away).toBe(false)
    path(screen.getByLabelText('Message'), [[3, 20], [6, 60]], 'cancel')
    expect(dock.getState().away).toBe(false)
  })

  it('keeps the handle and the corner beside the scroller, not in it', () => {
    const { layer, corner } = mount()
    expect(layer.parentElement).toBe(screen.getByTestId('beside'))
    expect(screen.getByTestId('scroller')).not.toContainElement(layer)
    expect(layer).toContainElement(corner.current)
    expect(layer.querySelector('[data-input-dock-part="handle"]')).toHaveAttribute('tabindex', '-1')
  })

  it('takes the first marked scroll owner around it, whatever its own style says', () => {
    const { container } = render(
      <div data-testid="outer" style={{ overflowY: 'auto' }}>
        <div data-testid="beside">
          <div data-sara-scroll-owner="page">
            <InputDock dock={createInputDock('end')} labels={{ show: 'Show', hide: 'Hide' }}><textarea /></InputDock>
          </div>
        </div>
      </div>
    )
    expect(container.querySelector('[data-input-dock-layer]')!.parentElement).toBe(screen.getByTestId('beside'))
  })

  it('lies over the dock, measured when a size changes and never because the page scrolls', () => {
    const sizes: Array<() => void> = []
    vi.stubGlobal('ResizeObserver', class {
      constructor(tell: () => void) { sizes.push(tell) }
      observe() {}
      disconnect() {}
    })
    let top = 700
    const place = (y: number, height: number, width = 408) => new DOMRect(16, y, width, height)
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      if (this.matches('[data-input-dock]')) return place(top, 800 - top)
      if (this.matches('[data-input-dock-box]')) return place(top, 784 - top)
      if (this.matches('[data-input-dock-layer]')) {
        // Placed against a box that ends at 440 x 850.
        const { style } = this as HTMLElement
        return new DOMRect(0, 0, 440 - (parseFloat(style.right) || 0), 850 - (parseFloat(style.bottom) || 0))
      }
      return new DOMRect()
    })
    const { root, layer } = mount()
    const at = () => ['right', 'bottom', 'width', 'height', '--input-dock-box', '--input-dock-below']
      .map((name) => layer.style.getPropertyValue(name))
    expect(at()).toEqual(['16px', '50px', '408px', '100px', '84px', '16px'])

    const write = vi.spyOn(layer.style, 'setProperty')
    top = 640
    fireEvent.scroll(screen.getByTestId('scroller'))
    expect(write).not.toHaveBeenCalled()
    act(() => sizes.forEach((tell) => tell()))
    expect(at()).toEqual(['16px', '50px', '408px', '160px', '144px', '16px'])

    // A page that scrolls holds the dock at its lower edge. Pulled past its end it takes the dock along (iOS);
    // the layer keeps the place the dock springs back to.
    const scroller = screen.getByTestId('scroller')
    scroller.style.paddingBottom = '50px'
    vi.spyOn(scroller, 'scrollHeight', 'get').mockReturnValue(3000)
    vi.spyOn(scroller, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 52, 440, 798))
    const pulled = 40
    vi.spyOn(root, 'getBoundingClientRect').mockReturnValue(place(top - pulled, 800 - top))
    vi.spyOn(root.querySelector('[data-input-dock-box]')!, 'getBoundingClientRect')
      .mockReturnValue(place(top - pulled, 784 - top))
    write.mockClear()
    fireEvent(window, new Event('resize'))
    expect(write).not.toHaveBeenCalled()
  })

  it('does not paint the field while it is away and nothing moves', async () => {
    const { root, dock } = mount()
    const ways: Array<{ playState: string; finished: Promise<unknown> }> = []
    let arrive = () => {}
    root.getAnimations = () => ways as unknown as Animation[]
    const setOut = () => {
      ways.length = 0
      ways.push({ playState: 'running', finished: new Promise<void>((done) => { arrive = done }) })
    }
    const arrives = async () => {
      ways.length = 0
      await act(async () => arrive())
    }
    setOut()
    act(() => dock.byHand(true))
    expect(root).not.toHaveAttribute('data-gone')
    await arrives()
    expect(root).toHaveAttribute('data-gone')

    // A finger that pulls the handle has the field back at once, and gone again after the way back.
    const handle = screen.getByRole('button', { name: 'Show' })
    finger(handle, -20, 0, false)
    expect(root).not.toHaveAttribute('data-gone')
    setOut()
    fireEvent.pointerCancel(handle, { pointerType: 'touch' })
    await act(async () => { await new Promise((next) => requestAnimationFrame(next)) })
    expect(root).not.toHaveAttribute('data-gone')
    await arrives()
    expect(root).toHaveAttribute('data-gone')

    act(() => dock.reset())
    expect(root).not.toHaveAttribute('data-gone')
  })

  it('follows the finger, decides when it leaves, and remembers nothing', () => {
    const { root, layer } = mount()
    finger(screen.getByRole('textbox'), 80, 4, false)
    expect(root).toHaveAttribute('data-drag')
    expect(layer).toHaveAttribute('data-drag')
    expect(Number(root.style.getPropertyValue('--input-dock-p'))).toBeGreaterThan(0)
    expect(layer.style.getPropertyValue('--input-dock-p')).toBe(root.style.getPropertyValue('--input-dock-p'))
    expect(root.dataset.inputDock).toBe('here')
    fireEvent.pointerUp(screen.getByRole('textbox'), { pointerType: 'touch', clientX: 180, clientY: 504 })
    expect(root).not.toHaveAttribute('data-drag')
    expect(root.style.getPropertyValue('--input-dock-p')).toBe('')
    expect(layer).not.toHaveAttribute('data-drag')
    expect(layer.style.getPropertyValue('--input-dock-p')).toBe('')
    expect(root.dataset.inputDock).toBe('away')
    expect(layer.dataset.inputDockLayer).toBe('away')
    expect(window.localStorage).toHaveLength(0)
  })

  it('leaves a scroll, a mouse and a writing finger alone', () => {
    const { root } = mount()
    finger(screen.getByRole('textbox'), 60, 80)
    fireEvent.pointerDown(screen.getByRole('textbox'), { pointerType: 'mouse', clientX: 0, clientY: 0 })
    fireEvent.pointerMove(screen.getByRole('textbox'), { pointerType: 'mouse', clientX: 200, clientY: 0 })
    fireEvent.pointerUp(screen.getByRole('textbox'), { pointerType: 'mouse', clientX: 200, clientY: 0 })
    act(() => screen.getByRole('textbox').focus())
    finger(screen.getByRole('textbox'), 90)
    expect(root.dataset.inputDock).toBe('here')
  })

  it('does not press what the wipe ended on', () => {
    const { onSend } = mount()
    const send = screen.getByRole('button', { name: 'Send' })
    finger(send, 90)
    fireEvent.click(send)
    expect(onSend).not.toHaveBeenCalled()
  })

  it('comes back with a tap on the handle or a pull, without opening the keyboard', () => {
    const { root, dock } = mount()
    act(() => dock.byHand(true))
    fireEvent.click(screen.getByRole('button', { name: 'Show' }), { detail: 1 })
    expect(root.dataset.inputDock).toBe('here')
    expect(screen.getByRole('textbox')).not.toHaveFocus()
    act(() => dock.byHand(true))
    finger(screen.getByRole('button', { name: 'Show' }), -50)
    expect(root.dataset.inputDock).toBe('here')
  })

  it('offers the same without a finger, and keeps the quiet line out of the moving field', async () => {
    const { root, container } = mount()
    const nextFrame = () => act(async () => { await new Promise((next) => requestAnimationFrame(next)) })
    fireEvent.click(screen.getByRole('button', { name: 'Hide' }))
    expect(root.dataset.inputDock).toBe('away')
    await nextFrame()
    expect(screen.getByRole('button', { name: 'Show' })).toHaveFocus()
    fireEvent.click(screen.getByRole('button', { name: 'Show' }))
    await nextFrame()
    expect(screen.getByRole('button', { name: 'Hide' })).toHaveFocus()
    fireEvent.click(screen.getByRole('button', { name: 'Hide' }))
    const field = container.querySelector('[data-input-dock-part="field"]')!
    expect(field).toHaveAttribute('inert')
    expect(field.contains(screen.getByText('Audio runs'))).toBe(false)
  })

  it('does nothing of this from 768px on', () => {
    vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: () => undefined, removeEventListener: () => undefined }))
    const { root, dock } = mount()
    finger(screen.getByRole('textbox'), 90)
    act(() => dock.byHand(true))
    expect(root.dataset.inputDock).toBe('here')
  })

  it('draws the whole movement from one registered number and changes no layout box with it', () => {
    expect(css).toMatch(/@property --input-dock-p\s*\{[^}]*syntax:\s*'<number>'/s)
    expect(css).toContain('transition: --input-dock-p 280ms')
    expect(css).toContain('filter: blur(calc(var(--input-dock-p) * 10px))')
    expect(css).toContain('--input-dock-gap: calc(var(--sara-space-4) - var(--sara-footer-strip, 0px))')
    const away = [...css.matchAll(/data-input-dock='away'\][^{]*\{([^}]*)\}/g)].map((rule) => rule[1]).join('')
    expect(away).not.toMatch(/size|height|width|position|overflow/)
    // Gone means not painted, never without its box: the layer is measured from it.
    expect(css).toMatch(/\[data-gone\] \.field\s*\{\s*visibility: hidden;\s*filter: none;\s*\}/)
  })
})
