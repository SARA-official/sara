import { afterEach, describe, expect, it, vi } from 'vitest'

import { keepInList } from '../revealInList'

function row() {
  const list = document.createElement('div')
  const item = document.createElement('button')
  list.append(item)
  let right = 90
  Object.defineProperty(list, 'clientWidth', { value: 100 })
  Object.defineProperty(list, 'scrollWidth', { value: 200 })
  list.getBoundingClientRect = () => ({ left: 0, right: 100 }) as DOMRect
  item.getBoundingClientRect = () => ({ left: 50 - list.scrollLeft, right: right - list.scrollLeft }) as DOMRect
  return { list, item, grow: (to: number) => (right = to) }
}

describe('keepInList', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('reveals the item again when a width changes later, until the reader moves the row', () => {
    let resized = () => undefined as void
    const disconnect = vi.fn(() => (resized = () => undefined))
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(callback: () => void) {
          resized = callback
        }
        observe() {}
        disconnect = disconnect
      }
    )
    const { list, item, grow } = row()
    const stop = keepInList(list, item)
    expect(list.scrollLeft).toBe(0)
    grow(131)
    resized()
    expect(list.scrollLeft).toBe(31)

    list.dispatchEvent(new Event('touchstart'))
    expect(disconnect).toHaveBeenCalledTimes(1)
    grow(170)
    resized()
    expect(list.scrollLeft).toBe(31)
    stop()
  })

  it('reveals once where ResizeObserver does not exist', () => {
    vi.stubGlobal('ResizeObserver', undefined)
    const { list, item, grow } = row()
    grow(120)
    keepInList(list, item)()
    expect(list.scrollLeft).toBe(20)
  })
})
