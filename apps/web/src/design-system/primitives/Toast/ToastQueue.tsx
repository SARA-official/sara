import * as React from 'react'

import type { PrimitiveTone } from '../_contract'

export const DEFAULT_TOAST_DURATION = 7000
export const DEFAULT_TOAST_LIMIT = 3

export interface ToastQueueItem {
  id: string
  tone: PrimitiveTone
  title?: React.ReactNode
  description?: React.ReactNode
  closeLabel: string
  action?: React.ReactNode
  duration?: number
}

export interface ToastQueueState {
  visible: readonly ToastQueueItem[]
  pending: readonly ToastQueueItem[]
}

export function createToastQueueState(): ToastQueueState {
  return { visible: [], pending: [] }
}

function removeOldestNonDanger(items: readonly ToastQueueItem[]): readonly ToastQueueItem[] | null {
  const index = items.findIndex((item) => item.tone !== 'danger')
  if (index < 0) return null
  return [...items.slice(0, index), ...items.slice(index + 1)]
}

export function enqueueToast(
  state: ToastQueueState,
  item: ToastQueueItem,
  limit = DEFAULT_TOAST_LIMIT
): ToastQueueState {
  const boundedLimit = Math.max(1, limit)
  if (
    state.visible.some(({ id }) => id === item.id) ||
    state.pending.some(({ id }) => id === item.id)
  ) {
    return state
  }
  if (state.visible.length < boundedLimit) {
    return { ...state, visible: [...state.visible, item] }
  }

  const withoutOldestNonDanger = removeOldestNonDanger(state.visible)
  if (withoutOldestNonDanger) {
    return { ...state, visible: [...withoutOldestNonDanger, item] }
  }

  return { ...state, pending: [...state.pending, item] }
}

export function dismissToast(state: ToastQueueState, id: string): ToastQueueState {
  const visible = state.visible.filter((item) => item.id !== id)
  const pending = state.pending.filter((item) => item.id !== id)
  if (visible.length === state.visible.length || pending.length === 0) {
    return { visible, pending }
  }
  return { visible: [...visible, pending[0]], pending: pending.slice(1) }
}

export function useToastQueue(limit = DEFAULT_TOAST_LIMIT) {
  const [state, setState] = React.useState<ToastQueueState>(createToastQueueState)
  const push = React.useCallback(
    (item: ToastQueueItem) => setState((current) => enqueueToast(current, item, limit)),
    [limit]
  )
  const dismiss = React.useCallback(
    (id: string) => setState((current) => dismissToast(current, id)),
    []
  )

  return { ...state, push, dismiss }
}
