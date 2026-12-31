import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import * as React from 'react'
import { beforeAll, describe, expect, it, vi } from 'vitest'

import { layoutImageRows } from './imageRowLayout'
import { ImageRows } from './ImageRows'
import { ImageViewer } from './ImageViewer'

const PHONE = 440 / 956
const counts = (ratios: number[]) => layoutImageRows(ratios).rows.map((row) => row.count)

describe('layoutImageRows', () => {
  it('puts six equal shapes into two rows of three and mixed shapes into four and two', () => {
    expect(counts(Array(6).fill(PHONE))).toEqual([3, 3])
    expect(counts([1.6, 4 / 3, 16 / 9, 1.5, 1.6, 1.5])).toEqual([3, 3])
    expect(counts([PHONE, 4 / 3, PHONE, PHONE, 16 / 9, 1.6])).toEqual([4, 2])
  })

  it('never makes more than two rows, and a row never higher than 260 px', () => {
    for (let count = 2; count <= 12; count += 1) {
      const ratios = Array.from({ length: count }, (_, i) => [PHONE, 1.6, 0.75, 1][i % 4]!)
      const { rows } = layoutImageRows(ratios)
      expect(rows.length).toBeLessThanOrEqual(2)
      expect(rows.reduce((total, row) => total + row.count, 0)).toBe(Math.min(6, count))
      for (const row of rows) expect((row.maxWidth - 6 * (row.count - 1)) / row.ratio).toBeCloseTo(260)
    }
  })

  it('counts the covered picture in the number: six show, seven say +2, nine say +4', () => {
    expect([6, 7, 9].map((count) => layoutImageRows(Array(count).fill(1)).hidden)).toEqual([0, 2, 4])
  })
})

const picture = (i: number) => ({ id: `p${i}`, name: `IMG_${i}.png`, src: `blob:${i}`, meta: `${i} KB` })
const labels = {
  title: 'Bild im Vollbild', close: 'Schließen', download: 'Herunterladen', previous: 'Vorheriges Bild',
  next: 'Nächstes Bild', loading: 'Lädt', failed: 'Geht nicht', position: (n: number, of: number) => `${n} von ${of}`,
}

function Gallery({ count = 9, onDownload = () => {} }: { count?: number; onDownload?: (index: number) => void }) {
  const [index, setIndex] = React.useState<number | null>(null)
  const images = Array.from({ length: count }, (_, i) => picture(i + 1))
  return (
    <>
      <ImageRows
        images={images.map(({ id, src }) => ({ id, src, ratio: PHONE }))}
        label="Bilder"
        imageLabel={(i) => `Bild ${i + 1}`}
        moreLabel={(hidden) => `${hidden} weitere Bilder ansehen`}
        onOpen={setIndex}
      />
      {index !== null ? (
        <ImageViewer images={images} index={index} onIndexChange={setIndex} onClose={() => setIndex(null)} onDownload={onDownload} labels={labels} />
      ) : null}
    </>
  )
}

/* jsdom has no PointerEvent; without one the coordinates of a finger are lost. */
class TestPointerEvent extends MouseEvent {
  pointerId: number
  constructor(type: string, init: PointerEventInit = {}) {
    super(type, init)
    this.pointerId = init.pointerId ?? 0
  }
}
beforeAll(() => {
  window.PointerEvent ??= TestPointerEvent as unknown as typeof PointerEvent
})

const stage = () => document.querySelector<HTMLElement>('[data-image-stage]')!
const shown = () => document.querySelector<HTMLImageElement>('[data-image-stage] > div > div:not([aria-hidden]) img')!

type Point = readonly [number, number]
/** One finger down, moved in two steps and up again, `ms` later. */
function finger(from: Point, to: Point, ms = 400) {
  const at = ([clientX, clientY]: Point, time: number) => {
    const init = { pointerId: 1, pointerType: 'touch', clientX, clientY, button: 0 }
    return (type: 'pointerDown' | 'pointerMove' | 'pointerUp') => {
      const now = vi.spyOn(Event.prototype, 'timeStamp', 'get').mockReturnValue(time)
      fireEvent[type](stage(), init)
      now.mockRestore()
    }
  }
  clock += 1000
  at(from, clock)('pointerDown')
  at([(from[0] + to[0]) / 2, (from[1] + to[1]) / 2], clock + ms / 2)('pointerMove')
  at(to, clock + ms)('pointerMove')
  at(to, clock + ms)('pointerUp')
}
let clock = 0
function doubleTap(point: Point) {
  finger(point, point, 40)
  clock -= 900
  finger(point, point, 40)
}

describe('ImageRows and ImageViewer', () => {
  it('names a picture when its place comes near, also after another grouping gave it a new element', () => {
    const watched = new Set<Element>()
    let tell: IntersectionObserverCallback = () => {}
    let options: IntersectionObserverInit | undefined
    vi.stubGlobal('IntersectionObserver', class {
      constructor(callback: IntersectionObserverCallback, init?: IntersectionObserverInit) {
        tell = callback
        options = init
      }
      observe = (tile: Element) => watched.add(tile)
      unobserve = (tile: Element) => watched.delete(tile)
      disconnect = () => watched.clear()
    })
    const onNear = vi.fn()
    const rows = (ratios: number[]) => (
      <div data-testid="scroller" style={{ overflowY: 'auto' }}>
        <ImageRows
          images={ratios.map((ratio, i) => ({ id: `p${i}`, ratio, src: null }))}
          label="Bilder" imageLabel={(i) => `Bild ${i + 1}`} moreLabel={String} onOpen={() => {}} onNear={onNear}
        />
      </div>
    )
    const scrollHeight = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(2000)
    const { rerender } = render(rows(Array(6).fill(PHONE)))
    scrollHeight.mockRestore()
    expect(options).toMatchObject({ root: screen.getByTestId('scroller'), rootMargin: '400px 0px' })
    expect(watched.size).toBe(6)
    const near = (name: string, isIntersecting: boolean) => {
      const target = screen.getByRole('button', { name })
      expect(watched.has(target)).toBe(true)
      tell([{ target, isIntersecting } as never], {} as never)
    }
    near('Bild 2', false)
    expect(onNear).not.toHaveBeenCalled()
    near('Bild 2', true)
    expect(onNear.mock.calls).toEqual([['p1']])
    rerender(rows([PHONE, 4 / 3, PHONE, PHONE, 16 / 9, 1.6]))
    near('Bild 4', true)
    expect(onNear.mock.calls).toEqual([['p1'], ['p3']])
    vi.unstubAllGlobals()
  })

  it('opens all pictures from "+4" at the sixth and pages by button and arrow key up to the ends', () => {
    render(<Gallery />)
    expect(screen.getAllByRole('button')).toHaveLength(6)
    fireEvent.click(screen.getByRole('button', { name: '4 weitere Bilder ansehen' }))
    expect(screen.getByText('6 von 9')).toBeInTheDocument()
    expect(screen.getByText('IMG_6.png')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Nächstes Bild' }))
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowRight' })
    fireEvent.keyDown(document.activeElement!, { key: 'ArrowRight' })
    expect(screen.getByText('9 von 9')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Nächstes Bild' })).toBeDisabled()
    fireEvent.keyDown(stage(), { key: 'ArrowRight' })
    fireEvent.keyDown(stage(), { key: 'ArrowLeft' })
    expect(screen.getByText('8 von 9')).toBeInTheDocument()
  })

  it('closes on Esc and gives the focus back to the picture', async () => {
    render(<Gallery count={3} />)
    const second = screen.getByRole('button', { name: 'Bild 2' })
    fireEvent.click(second)
    await waitFor(() => expect(screen.getByRole('button', { name: 'Schließen' })).toHaveFocus())
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    await waitFor(() => expect(second).toHaveFocus())
  })

  it('swipes to the neighbour, stays on a short pull, and closes on a pull down', () => {
    render(<Gallery count={3} />)
    fireEvent.click(screen.getByRole('button', { name: 'Bild 1' }))
    Object.defineProperty(stage(), 'clientWidth', { value: 440 })
    finger([300, 400], [150, 405])
    expect(screen.getByText('2 von 3')).toBeInTheDocument()
    finger([300, 400], [270, 402], 900)
    expect(screen.getByText('2 von 3')).toBeInTheDocument()
    finger([200, 300], [205, 340], 900)
    expect(screen.getByRole('dialog')).toBeInTheDocument()
    finger([200, 300], [205, 430])
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('zooms on a double tap; then a finger moves the picture and does not page, until it is back at rest', () => {
    render(<Gallery count={3} />)
    fireEvent.click(screen.getByRole('button', { name: 'Bild 1' }))
    Object.defineProperties(stage(), { clientWidth: { value: 440 }, clientHeight: { value: 800 } })
    Object.defineProperties(shown(), { offsetWidth: { value: 380 }, offsetHeight: { value: 790 } })
    doubleTap([200, 300])
    expect(shown().style.transform).toContain('scale(2.5)')
    finger([300, 400], [100, 405])
    expect(screen.getByText('1 von 3')).toBeInTheDocument()
    expect(shown().style.transform).toContain('scale(2.5)')
    finger([200, 300], [205, 460])
    expect(screen.getByRole('dialog')).toBeInTheDocument()
    doubleTap([200, 300])
    expect(shown().style.transform).toBe('')
    finger([300, 400], [150, 405])
    expect(screen.getByText('2 von 3')).toBeInTheDocument()
  })

  it('hands the picture on screen to the download, and one picture has neither number nor arrows', () => {
    const onDownload = vi.fn()
    render(<Gallery count={1} onDownload={onDownload} />)
    fireEvent.click(screen.getByRole('button', { name: 'Bild 1' }))
    fireEvent.click(screen.getByRole('button', { name: 'Herunterladen' }))
    expect(onDownload).toHaveBeenCalledWith(0)
    expect(screen.queryByText('1 von 1')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Nächstes Bild' })).not.toBeInTheDocument()
  })
})
