import { act, cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { toast, useToast } from '@/lib/toast'
import { Toaster } from './Toaster'

vi.mock('next-intl', () => ({ useTranslations: () => (key: string) => key }))
vi.mock('@/design-system/primitives/Toast/Toast', async () => {
  const React = await import('react')
  return {
    ToastProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
    ToastViewport: () => null,
    Toast: React.forwardRef<HTMLLIElement, any>(({ children, open, ...props }, ref) => (
      <li ref={ref} data-toast-id={props['data-toast-id']} hidden={open === false}>
        {children}
      </li>
    )),
    ToastTitle: ({ children }: { children: React.ReactNode }) => <span>{children}</span>,
    ToastDescription: ({ children }: { children: React.ReactNode }) => <span>{children}</span>,
    ToastClose: () => null,
  }
})
function Reset() {
  const { dismiss } = useToast()
  return <button onClick={() => dismiss()}>reset</button>
}
describe('foreground toast delivery', () => {
  let visibility: DocumentVisibilityState
  beforeEach(() => {
    vi.useFakeTimers()
    visibility = 'visible'
    vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility)
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue({
      x: 16,
      y: 16,
      top: 16,
      left: 16,
      right: 316,
      bottom: 96,
      width: 300,
      height: 80,
      toJSON() {},
    })
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) =>
      setTimeout(() => callback(performance.now()), 1)
    )
    vi.stubGlobal('cancelAnimationFrame', (id: number) => clearTimeout(id))
  })
  afterEach(async () => {
    cleanup()
    const reset = render(<Reset />)
    act(() => screen.getByText('reset').click())
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500)
    })
    reset.unmount()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })
  it('shows three at once, waits for display, and lets the fourth in only when a slot is free', async () => {
    const shown = [vi.fn(), vi.fn(), vi.fn(), vi.fn()]
    let entries: ReturnType<typeof toast>[] = []
    act(() => {
      entries = shown.map((onShown, i) => toast({ title: `Toast ${i + 1}`, onShown }))
    })
    render(<Toaster />)
    expect(screen.getAllByRole('listitem')).toHaveLength(3)
    expect(screen.queryByText('Toast 4')).toBeNull()
    shown.forEach((callback) => expect(callback).not.toHaveBeenCalled())
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3)
    })
    expect(shown[0]).toHaveBeenCalledOnce()
    expect(shown[1]).toHaveBeenCalledOnce()
    expect(shown[2]).toHaveBeenCalledOnce()
    expect(shown[3]).not.toHaveBeenCalled()
    act(() => entries[0].dismiss())
    await act(async () => {
      await vi.advanceTimersByTimeAsync(400)
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3)
    })
    expect(screen.getAllByRole('listitem')).toHaveLength(3)
    expect(screen.queryByText('Toast 1')).toBeNull()
    expect(screen.getByText('Toast 4')).toBeVisible()
    expect(shown[3]).toHaveBeenCalledOnce()
  })
  it('does not confirm a background toast until it has actually become visible', async () => {
    visibility = 'hidden'
    const onShown = vi.fn()
    act(() => {
      toast({ title: 'Background', onShown })
    })
    render(<Toaster />)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3)
    })
    expect(onShown).not.toHaveBeenCalled()
    visibility = 'visible'
    act(() => document.dispatchEvent(new Event('visibilitychange')))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3)
    })
    expect(onShown).toHaveBeenCalledOnce()
  })
})

describe('one list, three slots', () => {
  it('shows the first three in order and queues the rest, whatever their kind', () => {
    act(() => {
      toast({ title: 'Notice A', variant: 'info' })
      toast({ title: 'Notice B', variant: 'destructive' })
      toast({ title: 'Moved' })
      toast({ title: 'Trashed', variant: 'success' })
    })
    render(<Toaster />)
    expect(screen.getAllByRole('listitem')).toHaveLength(3)
    expect(screen.getByText('Notice A')).toBeVisible()
    expect(screen.getByText('Notice B')).toBeVisible()
    expect(screen.getByText('Moved')).toBeVisible()
    expect(screen.queryByText('Trashed')).toBeNull()
  })
})
