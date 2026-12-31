import * as React from 'react'

/** At most three toasts at once, one below the other; the rest wait and come in one by one. */
export const TOAST_LIMIT = 3
const TOAST_REMOVE_DELAY = 400

/** How long a toast stays when the caller gives no duration (ms). Errors go too, after 5 s. */
export function defaultToastDuration(
  toast: Pick<ToasterToast, 'variant' | 'action'>
): number {
  if (toast.variant === 'destructive') return 5000
  if (toast.action) return 5000
  switch (toast.variant) {
    case 'warning':
      return 5000
    case 'info':
    case 'default':
    case undefined:
      return 4000
    default:
      return 2500
  }
}

/**
 * `confirmation` is the quiet one-line acknowledgement ("Short bio saved"): compact, dark, as wide
 * as its text. The others are cards for something the reader has to read.
 */
export type ToastVariant =
  | 'default'
  | 'success'
  | 'info'
  | 'warning'
  | 'destructive'
  | 'confirmation'

/**
 * `kind` is kept for callers; both kinds are drawn the same way now (the tab on the header bar,
 * top right). It still decides the announcement order and the key in tests, nothing visual.
 */
export type ToastKind = 'notice' | 'action'

const NOTICE_VARIANTS: ReadonlySet<ToastVariant> = new Set(['warning', 'destructive', 'info'])

export function resolveToastKind(
  toast: Pick<ToasterToast, 'kind' | 'variant' | 'description'>
): ToastKind {
  if (toast.kind) return toast.kind
  if (toast.variant && NOTICE_VARIANTS.has(toast.variant)) return 'notice'
  const description = toast.description
  if (description !== undefined && description !== null && description !== false && description !== '')
    return 'notice'
  return 'action'
}

export type ToasterToast = {
  id: string
  title?: React.ReactNode
  description?: React.ReactNode
  action?: React.ReactNode
  variant?: ToastVariant
  /** Forces a kind; normally derived by `resolveToastKind`. */
  kind?: ToastKind
  duration?: number
  /**
   * How assistive technology announces the toast. `foreground` (the default) interrupts, as the
   * result of something the reader just did; `background` waits its turn — for a confirmation
   * that arrives while they are still typing.
   */
  type?: 'foreground' | 'background'
  open?: boolean
  onOpenChange?: (open: boolean) => void
  /** Called only by the mounted foreground renderer, never merely on enqueue. */
  onShown?: () => void
  onDismiss?: () => void
}

const actionTypes = {
  ADD_TOAST: 'ADD_TOAST',
  UPDATE_TOAST: 'UPDATE_TOAST',
  DISMISS_TOAST: 'DISMISS_TOAST',
  REMOVE_TOAST: 'REMOVE_TOAST',
} as const

let count = 0

function genId() {
  count = (count + 1) % Number.MAX_VALUE
  return count.toString()
}

type ActionType = typeof actionTypes

type Action =
  | {
      type: ActionType['ADD_TOAST']
      toast: ToasterToast
    }
  | {
      type: ActionType['UPDATE_TOAST']
      toast: Partial<ToasterToast>
    }
  | {
      type: ActionType['DISMISS_TOAST']
      toastId?: ToasterToast['id']
    }
  | {
      type: ActionType['REMOVE_TOAST']
      toastId?: ToasterToast['id']
    }

interface State {
  toasts: ToasterToast[]
}

const toastTimeouts = new Map<string, ReturnType<typeof setTimeout>>()

const addToRemoveQueue = (toastId: string) => {
  if (toastTimeouts.has(toastId)) {
    return
  }

  const timeout = setTimeout(() => {
    toastTimeouts.delete(toastId)
    dispatch({
      type: actionTypes.REMOVE_TOAST,
      toastId: toastId,
    })
  }, TOAST_REMOVE_DELAY)

  toastTimeouts.set(toastId, timeout)
}

export const reducer = (state: State, action: Action): State => {
  switch (action.type) {
    case actionTypes.ADD_TOAST: {
      const hasToast = state.toasts.some((toast) => toast.id === action.toast.id)
      if (hasToast) return state
      return {
        ...state,
        // FIFO: queued work remains intact until it has had its own visible slot.
        toasts: [...state.toasts, action.toast],
      }
    }

    case actionTypes.UPDATE_TOAST:
      return {
        ...state,
        toasts: state.toasts.map((t) => (t.id === action.toast.id ? { ...t, ...action.toast } : t)),
      }

    case actionTypes.DISMISS_TOAST: {
      const { toastId } = action
      state.toasts.forEach((toast) => {
        if (toast.open !== false && (toastId === undefined || toast.id === toastId))
          toast.onDismiss?.()
      })

      if (toastId) {
        addToRemoveQueue(toastId)
      } else {
        state.toasts.forEach((toast) => {
          addToRemoveQueue(toast.id)
        })
      }

      return {
        ...state,
        toasts: state.toasts.map((t) =>
          t.id === toastId || toastId === undefined
            ? {
                ...t,
                open: false,
              }
            : t
        ),
      }
    }
    case actionTypes.REMOVE_TOAST: {
      if (action.toastId === undefined) {
        return {
          ...state,
          toasts: [],
        }
      }
      return {
        ...state,
        toasts: state.toasts.filter((t) => t.id !== action.toastId),
      }
    }
  }
}

const listeners = new Set<() => void>()

const EMPTY_STATE: State = { toasts: [] }
let memoryState: State = EMPTY_STATE

function dispatch(action: Action) {
  memoryState = reducer(memoryState, action)
  listeners.forEach((listener) => listener())
}

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

function getSnapshot() {
  return memoryState
}

type ToastOptions = Omit<ToasterToast, 'id' | 'open' | 'onOpenChange'>
type ToastResult = { id: string; dismiss: () => void; update: (props: ToasterToast) => void }

function createToast({ ...props }: ToastOptions): ToastResult {
  const id = genId()

  const update = (props: ToasterToast) =>
    dispatch({
      type: actionTypes.UPDATE_TOAST,
      toast: { ...props, id },
    })
  const dismiss = () => dispatch({ type: actionTypes.DISMISS_TOAST, toastId: id })

  dispatch({
    type: actionTypes.ADD_TOAST,
    toast: {
      ...props,
      id,
      duration: props.duration ?? defaultToastDuration(props),
      open: true,
      onOpenChange: (open) => {
        if (!open) dismiss()
      },
    },
  })

  return {
    id: id,
    dismiss,
    update,
  }
}

type SemanticToastOptions = Omit<ToastOptions, 'variant'>

const toast = Object.assign((props: ToastOptions) => createToast(props), {
  success: (props: SemanticToastOptions) => createToast({ ...props, variant: 'success' }),
  confirmation: (props: SemanticToastOptions) => createToast({ ...props, variant: 'confirmation' }),
  info: (props: SemanticToastOptions) => createToast({ ...props, variant: 'info' }),
  warning: (props: SemanticToastOptions) => createToast({ ...props, variant: 'warning' }),
  error: (props: SemanticToastOptions) => createToast({ ...props, variant: 'destructive' }),
})

function useToast() {
  const state = React.useSyncExternalStore(subscribe, getSnapshot, () => EMPTY_STATE)

  return {
    ...state,
    toast,
    dismiss: (toastId?: string) => dispatch({ type: actionTypes.DISMISS_TOAST, toastId }),
  }
}

export { useToast, toast }
