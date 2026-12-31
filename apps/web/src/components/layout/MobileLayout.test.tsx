import { act, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { MobileLayoutProvider, useMobileLayout } from './MobileLayout'

const keyboard = vi.hoisted(() => ({ open: false }))

vi.mock('@/lib/hooks/useKeyboardOpen', () => ({
  useKeyboardOpen: () => keyboard.open,
}))

function Consumer() {
  const { keyboardOpen } = useMobileLayout()
  return <output>{keyboardOpen ? 'keyboard-open' : 'keyboard-closed'}</output>
}

describe('MobileLayoutProvider', () => {
  afterEach(() => vi.unstubAllGlobals())
  it('publishes actual visual viewport changes without rerendering for unchanged scroll metrics', () => {
    const viewport = Object.assign(new EventTarget(), { height: 844, offsetTop: 0 })
    vi.stubGlobal('visualViewport', viewport)
    const renders = vi.fn()
    function ViewportConsumer() {
      const { visualViewport } = useMobileLayout()
      renders()
      return (
        <output>
          {visualViewport ? `${visualViewport.height}:${visualViewport.offsetTop}` : 'unmeasured'}
        </output>
      )
    }
    render(
      <MobileLayoutProvider>
        <ViewportConsumer />
      </MobileLayoutProvider>
    )
    expect(screen.getByText('844:0')).toBeInTheDocument()
    const count = renders.mock.calls.length
    act(() => viewport.dispatchEvent(new Event('scroll')))
    expect(renders).toHaveBeenCalledTimes(count)
    act(() => {
      viewport.height = 390
      viewport.offsetTop = 12
      viewport.dispatchEvent(new Event('resize'))
    })
    expect(screen.getByText('390:12')).toBeInTheDocument()
  })

  beforeEach(() => {
    keyboard.open = false
  })

  it('preserves the keyboard context without adding a footer or padding wrapper', () => {
    const { container, rerender } = render(
      <MobileLayoutProvider>
        <Consumer />
      </MobileLayoutProvider>
    )

    expect(screen.getByText('keyboard-closed')).toBeInTheDocument()
    expect(container.firstElementChild?.tagName).toBe('OUTPUT')

    keyboard.open = true
    rerender(
      <MobileLayoutProvider>
        <Consumer />
      </MobileLayoutProvider>
    )
    expect(screen.getByText('keyboard-open')).toBeInTheDocument()
    expect(container.querySelector('nav')).not.toBeInTheDocument()
  })

  it('rejects consumers outside the provider', () => {
    expect(() => render(<Consumer />)).toThrow(
      'useMobileLayout must be used within MobileLayoutProvider'
    )
  })
})
