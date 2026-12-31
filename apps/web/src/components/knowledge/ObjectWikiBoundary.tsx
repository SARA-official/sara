'use client'

/**
 * Data boundary for the object wiki page.
 *
 * It owns the read, the per-item action state machine, and the mapping from wire failure to a
 * visible mode. The panel below it is pure, so every state it can show is reachable from props.
 * The loader props are the test seam, following `AtomicContextBoundary`.
 */

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useLocale } from 'next-intl'
import {
  ObjectWikiApiError,
  getObjectWikiPage,
  newWikiRequestId,
  submitWikiItemAction,
  type GetObjectWikiPageInput,
  type SubmitWikiItemActionInput,
} from '@/lib/api/object-wiki'
import type {
  ObjectWikiObjectType,
  ObjectWikiPage,
  WikiChangeReport,
  WikiLanguage,
} from '@sara/contracts'
import { ObjectWikiEditorArticle } from '@/components/knowledge/ObjectWikiEditorArticle'
import { ObjectWikiPanel, type ObjectWikiPanelMode } from '@/components/knowledge/ObjectWikiPanel'
import type {
  ObjectWikiItemActionInput,
  ObjectWikiItemActionState,
} from '@/components/knowledge/ObjectWikiItemActions'

export interface ObjectWikiBoundaryProps {
  enabled: boolean
  mode?: 'default' | 'editor'
  objectType: ObjectWikiObjectType
  objectId: string
  /** Heading name before the route answers; the page's own subject name wins once it arrives. */
  displayName?: string
  legacyFallback: ReactNode
  /** The AU4 atomic-context block, shown under "Raw units" once the wiki has rendered. */
  rawUnits?: ReactNode
  loadPage?: (input: GetObjectWikiPageInput) => Promise<ObjectWikiPage>
  submitAction?: (input: SubmitWikiItemActionInput) => Promise<WikiChangeReport>
}

function failureMode(error: unknown): ObjectWikiPanelMode {
  if (error instanceof ObjectWikiApiError) {
    if (error.kind === 'disabled') return 'disabled'
    if (error.kind === 'forbidden') return 'forbidden'
    if (error.kind === 'pending') return 'pending'
  }
  return 'error'
}

function failureMessage(error: unknown): string | null {
  if (error instanceof ObjectWikiApiError) return error.message
  if (error instanceof Error && error.message.trim()) return error.message
  return null
}

function failureReason(error: unknown): string | null {
  return error instanceof ObjectWikiApiError ? error.code : null
}

export function ObjectWikiBoundary({
  enabled,
  mode: displayMode = 'default',
  objectType,
  objectId,
  displayName,
  legacyFallback,
  rawUnits,
  loadPage = getObjectWikiPage,
  submitAction = submitWikiItemAction,
}: ObjectWikiBoundaryProps) {
  const locale = useLocale()
  const language: WikiLanguage = locale === 'de' ? 'de' : 'en'

  const [page, setPage] = useState<ObjectWikiPage | null>(null)
  const [mode, setMode] = useState<ObjectWikiPanelMode>('loading')
  const [message, setMessage] = useState<string | null>(null)
  const [reason, setReason] = useState<string | null>(null)
  const [retryKey, setRetryKey] = useState(0)
  const pageIdentity = useRef<string | null>(null)
  const [itemActionStates, setItemActionStates] = useState<
    Record<string, ObjectWikiItemActionState>
  >({})

  useEffect(() => {
    if (!enabled) return
    let active = true
    let pollTimer: ReturnType<typeof setTimeout> | undefined
    const identity = `${objectType}:${objectId}:${language}`
    // Keep the already admitted page visible during a same-page refresh. A rejected read below
    // clears it: an old client copy must never bypass the server's current source admission.
    if (pageIdentity.current !== identity) {
      setMode('loading')
      setPage(null)
    }
    setMessage(null)
    setReason(null)
    setItemActionStates({})

    const read = async () => {
      try {
        const response = await loadPage({ objectType, objectId, language })
        if (!active) return
        pageIdentity.current = identity
        setPage(response)
        setMode('ready')
      } catch (error: unknown) {
        if (!active) return
        pageIdentity.current = null
        setPage(null)
        const nextMode = failureMode(error)
        setMode(nextMode)
        setMessage(failureMessage(error))
        setReason(failureReason(error))
        if (nextMode === 'pending') pollTimer = setTimeout(() => void read(), 5_000)
      }
    }
    void read()

    return () => {
      active = false
      if (pollTimer !== undefined) clearTimeout(pollTimer)
    }
  }, [enabled, language, loadPage, objectId, objectType, retryKey])

  const reload = useCallback(() => setRetryKey((value) => value + 1), [])

  const dismissItemAction = useCallback((itemKey: string) => {
    setItemActionStates((current) => ({ ...current, [itemKey]: { phase: 'idle' } }))
  }, [])

  const runItemAction = useCallback(
    (input: ObjectWikiItemActionInput) => {
      const projection = page?.projection
      if (!projection) return

      setItemActionStates((current) => ({
        ...current,
        [input.itemKey]: { phase: 'in_flight', action: input.action },
      }))

      void submitAction({
        objectType,
        objectId,
        itemKey: input.itemKey,
        request: {
          request_id: newWikiRequestId(),
          action: input.action,
          unit_id: input.unitId,
          expected: {
            projection_id: projection.projection_id,
            head_version: projection.head_version,
            unit_set_hash: projection.unit_set_hash,
            unit_head: input.unitHead,
          },
          ...(input.correctionText ? { correction_text: input.correctionText } : {}),
        },
      })
        .then(() => {
          setItemActionStates((current) => ({
            ...current,
            [input.itemKey]: { phase: 'applied', action: input.action },
          }))
        })
        .catch((error: unknown) => {
          const conflict = error instanceof ObjectWikiApiError && error.kind === 'conflict'
          setItemActionStates((current) => ({
            ...current,
            [input.itemKey]: {
              phase: conflict ? 'conflict' : 'failed',
              action: input.action,
              message: failureMessage(error),
            },
          }))
        })
    },
    [objectId, objectType, page, submitAction]
  )

  /**
   * Without a projection there is nothing to fence an edit against, so the actions are off and say
   * so rather than failing after the click.
   */
  const shownPage = useMemo<ObjectWikiPage | null>(() => {
    if (pageIdentity.current !== `${objectType}:${objectId}:${language}`) return null
    if (!page || page.projection) return page
    return {
      ...page,
      actions: { enabled: false, reason: page.actions.reason ?? 'PROJECTION_MISSING' },
    }
  }, [language, objectId, objectType, page])

  if (!enabled) return <>{legacyFallback}</>

  return (
    <div className="min-w-0 space-y-4">
      {displayMode === 'editor' && mode === 'ready' && shownPage ? (
        <ObjectWikiEditorArticle
          page={shownPage}
          language={language}
          onReload={reload}
          itemActionStates={itemActionStates}
          onItemAction={runItemAction}
          onDismissItemAction={dismissItemAction}
        />
      ) : (
        <ObjectWikiPanel
          mode={mode}
          page={shownPage}
          displayName={displayName}
          message={message}
          reason={reason}
          onRetry={reload}
          onReload={reload}
          itemActionStates={itemActionStates}
          onItemAction={runItemAction}
          onDismissItemAction={dismissItemAction}
          rawUnits={mode === 'ready' ? rawUnits : undefined}
        />
      )}
      {mode === 'ready' || mode === 'pending' ? null : legacyFallback}
    </div>
  )
}
