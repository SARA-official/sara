import { act, renderHook } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { useNotesKeyboardShortcuts } from '../hooks/useNotesKeyboardShortcuts'

const makeOptions = (overrides: Record<string, unknown> = {}) => ({
  createNote: vi.fn(),
  setEditorMode: vi.fn(),
  isMobileViewport: false,
  mobileContextOpen: false,
  mobileLinksOpen: false,
  mobileCheckpointOpen: false,
  mobileActionNote: null,
  setMobileContextOpen: vi.fn(),
  setMobileLinksOpen: vi.fn(),
  setMobileCheckpointOpen: vi.fn(),
  setMobileActionNote: vi.fn(),
  setMobileVisualMoreOpen: vi.fn(),
  searchOpen: false,
  setSearchOpen: vi.fn(),
  showContext: false,
  setShowContext: vi.fn(),
  ...overrides,
})

describe('useNotesKeyboardShortcuts', () => {
  it('creates a note and toggles editor mode from keyboard shortcuts', () => {
    const options = makeOptions()
    renderHook(() => useNotesKeyboardShortcuts(options))
    act(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', ctrlKey: true })))
    act(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: '/', ctrlKey: true })))
    expect(options.createNote).toHaveBeenCalledOnce()
    expect(options.setEditorMode).toHaveBeenCalledOnce()
  })

  it('leaves the sheets alone when a drawer already handled Escape', () => {
    const options = makeOptions({ isMobileViewport: true, mobileContextOpen: true })
    renderHook(() => useNotesKeyboardShortcuts(options))
    const escape = new KeyboardEvent('keydown', { key: 'Escape', cancelable: true })
    escape.preventDefault()
    act(() => window.dispatchEvent(escape))
    expect(options.setMobileContextOpen).not.toHaveBeenCalled()
  })

  it('closes mobile surfaces before search and context on Escape', () => {
    const options = makeOptions({ isMobileViewport: true, mobileContextOpen: true })
    renderHook(() => useNotesKeyboardShortcuts(options))
    act(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })))
    expect(options.setMobileContextOpen).toHaveBeenCalledWith(false)
    expect(options.setMobileVisualMoreOpen).toHaveBeenCalledWith(false)
  })
})
