'use client'

import { createContext, useCallback, useEffect, useMemo, useRef } from 'react'
import { useTranslations } from 'next-intl'

import { ToastAction, toast } from '@/design-system'

/**
 * Saving on the settings pages that save by themselves (Profile, Notifications).
 *
 * There is no standing "all changes saved" line: a statement that never changes proves nothing.
 * Each save reports once, when the server has answered — a toast naming what was saved, or a toast
 * that stays until it is dealt with when something could not be saved.
 */

export type SettingsSaveState = 'saved' | 'saving' | 'error'

/** Time a typed edit waits for the next keystroke before it is sent. */
export const AUTOSAVE_DELAY_MS = 700

/**
 * Waits between attempts when the server is briefly away (a deploy, a gateway hiccup) or the
 * network drops: three attempts in all, then the save counts as failed and says so.
 */
export const SAVE_RETRY_DELAYS_MS: readonly number[] = [700, 2000]

function isTransientStatus(status: number): boolean {
  return status === 502 || status === 503 || status === 504
}

/**
 * Runs one save request and repeats it after a network error or a 502/503/504.
 * Any other answer — success or a refusal the server meant — is returned as it is.
 */
export async function saveWithRetry(
  run: () => Promise<Response>,
  delays: readonly number[] = SAVE_RETRY_DELAYS_MS
): Promise<Response> {
  for (let attempt = 0; ; attempt += 1) {
    const last = attempt >= delays.length
    try {
      const response = await run()
      if (last || !isTransientStatus(response.status)) return response
    } catch (error) {
      if (last) throw error
    }
    await new Promise<void>((resolve) => window.setTimeout(resolve, delays[attempt]))
  }
}

/**
 * Calls `flush` when the tab is hidden or the page is left, so an edit that is still inside its
 * delay is sent rather than dropped. `flush` must start its request synchronously and with
 * `keepalive`, because nothing asynchronous is guaranteed to run once the page is going away.
 */
export function useFlushOnPageExit(flush: () => void): void {
  const flushRef = useRef(flush)
  flushRef.current = flush
  useEffect(() => {
    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') flushRef.current()
    }
    const onPageHide = () => flushRef.current()
    document.addEventListener('visibilitychange', onVisibilityChange)
    window.addEventListener('pagehide', onPageHide)
    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange)
      window.removeEventListener('pagehide', onPageHide)
    }
  }, [])
}

/**
 * The rows whose value in the field has not reached the server, by row label, and the words that
 * mark them. Rows read it themselves, so a page only has to say which labels are affected.
 */
export interface UnsavedRows {
  labels: ReadonlySet<string>
  marker: string
}

export const UnsavedRowsContext = createContext<UnsavedRows | null>(null)

export interface SaveToasts {
  /** One toast for one finished save: what was saved, by the labels the reader sees. */
  saved: (labels: readonly string[]) => void
  /**
   * A toast that stays: what could not be saved, and a way to try again. A later failure on the
   * same `channel` replaces it instead of piling up beside it.
   */
  failed: (channel: string, labels: readonly string[], onRetry: () => void) => void
  /** Takes the failure toast of `channel` away once its changes did reach the server. */
  clearFailed: (channel: string) => void
}

export function useSaveToasts(): SaveToasts {
  const t = useTranslations('settings.accountPages.save')
  const failureToasts = useRef(new Map<string, { dismiss: () => void }>())

  // A failure toast offers a retry that belongs to this page; it must not outlive it.
  useEffect(() => {
    const toasts = failureToasts.current
    return () => {
      toasts.forEach((handle) => handle.dismiss())
      toasts.clear()
    }
  }, [])

  const saved = useCallback(
    (labels: readonly string[]) => {
      const unique = [...new Set(labels)]
      if (unique.length === 0) return
      toast.confirmation({
        title:
          unique.length === 1
            ? t('savedOne', { field: unique[0] })
            : t('savedMany', { count: unique.length }),
        description: unique.length > 1 ? unique.join(', ') : undefined,
        // Arrives while the reader may still be typing: announced politely, never interrupting.
        type: 'background',
      })
    },
    [t]
  )

  const clearFailed = useCallback((channel: string) => {
    failureToasts.current.get(channel)?.dismiss()
    failureToasts.current.delete(channel)
  }, [])

  const failed = useCallback(
    (channel: string, labels: readonly string[], onRetry: () => void) => {
      const unique = [...new Set(labels)]
      failureToasts.current.get(channel)?.dismiss()
      const detail =
        unique.length > 1 ? `${unique.join(', ')}. ${t('failedKeep')}` : t('failedKeep')
      const handle = toast.error({
        title:
          unique.length === 1
            ? t('failedOne', { field: unique[0] })
            : t('failedMany', { count: unique.length }),
        // The retry sits under the text, not beside it: beside it, it takes the width the
        // sentence needs and the title breaks into one word per line.
        description: (
          <span className="grid gap-2">
            <span>{detail}</span>
            <ToastAction altText={t('retry')} onClick={onRetry} className="justify-self-start">
              {t('retry')}
            </ToastAction>
          </span>
        ),
        duration: Number.POSITIVE_INFINITY,
      })
      failureToasts.current.set(channel, handle)
    },
    [t]
  )

  return useMemo(() => ({ saved, failed, clearFailed }), [saved, failed, clearFailed])
}

/** The value for `UnsavedRowsContext`: which row labels are unsaved, and how that is worded. */
export function useUnsavedRows(labels: readonly string[]): UnsavedRows {
  const t = useTranslations('settings.accountPages.save')
  // Joined, so a new array with the same labels keeps the same value and rows do not re-render.
  const key = labels.join('\u0000')
  const marker = t('unsaved')
  return useMemo(() => ({ labels: new Set(key ? key.split('\u0000') : []), marker }), [key, marker])
}
