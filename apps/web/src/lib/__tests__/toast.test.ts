import { describe, expect, it } from 'vitest'

import {
  reducer as canonicalReducer,
  toast as canonicalToast,
  useToast as useCanonicalToast,
} from '@/design-system/primitives/Toast/toast-store'
import { TOAST_LIMIT, reducer, toast, useToast } from '../toast'

describe('toast compatibility entry point', () => {
  it('re-exports the canonical event store instead of creating a second queue', () => {
    expect(canonicalReducer).toBe(reducer)
    expect(canonicalToast).toBe(toast)
    expect(useCanonicalToast).toBe(useToast)
  })
})

describe('three visible toasts, the rest queued', () => {
  it('retains all four entries in arrival order instead of discarding the fourth', () => {
    let state = { toasts: [] as Array<{ id: string }> }
    for (const id of ['first', 'second', 'third', 'fourth'])
      state = reducer(state, { type: 'ADD_TOAST', toast: { id } })
    expect(TOAST_LIMIT).toBe(3)
    expect(state.toasts.map((item) => item.id)).toEqual(['first', 'second', 'third', 'fourth'])
    expect(state.toasts.slice(0, TOAST_LIMIT).map((item) => item.id)).toEqual(['first', 'second', 'third'])
    state = reducer(state, { type: 'REMOVE_TOAST', toastId: 'first' })
    expect(state.toasts.slice(0, TOAST_LIMIT).map((item) => item.id)).toEqual(['second', 'third', 'fourth'])
  })
})
