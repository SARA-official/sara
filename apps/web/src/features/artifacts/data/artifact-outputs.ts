'use client'

/**
 * Authenticated download of one sealed artifact output (PPW L04 fix boundary).
 *
 * Bytes come ONLY from `GET /api/artifact-outputs/:id/content` through the app's authenticated
 * request path (`authFetch`, the same seam as the AI-usage export). The server pins the canonical
 * mime and a sanitized attachment disposition; the client reads that filename instead of
 * reconstructing one, and falls back to the slot format only when the header carries none.
 */

import { getApiBaseUrl } from '@/lib/api-config'
import { authFetch } from '@/lib/auth-utils'
import { useEffect, useMemo, useRef, useState } from 'react'

import type { ArtifactOutputFormat } from '../types'

/** Same disposition parsing as the AI-usage export precedent. */
function outputFilename(disposition: string | null, format: ArtifactOutputFormat): string {
  const match = disposition?.match(/filename="([^"\r\n]+)"/u)
  return match?.[1] ?? `artifact.${format}`
}

export async function getArtifactOutputBytes(
  outputRef: string,
  format: ArtifactOutputFormat
): Promise<{ blob: Blob; filename: string }> {
  const response = await authFetch(
    `${getApiBaseUrl()}/api/artifact-outputs/${encodeURIComponent(outputRef)}/content`,
    { cache: 'no-store' }
  )
  if (!response.ok) {
    throw new Error(`Artifact output could not be downloaded (${response.status}).`)
  }
  return {
    blob: await response.blob(),
    filename: outputFilename(response.headers.get('content-disposition'), format),
  }
}

export type OutputBlobState =
  | { kind: 'loading'; outputRef?: string | null }
  | { kind: 'ready'; url: string; outputRef?: string }
  | { kind: 'unavailable'; outputRef?: string | null }

const NO_PRELOAD_OUTPUTS: readonly string[] = []

/** Authorized sealed bytes; release their object URL when the preview leaves the document. */
export function useOutputBlob(
  outputRef: string | null,
  format: ArtifactOutputFormat = 'png'
): OutputBlobState {
  const [state, setState] = useState<OutputBlobState>({ kind: 'loading' })

  useEffect(() => {
    setState({ kind: outputRef === null ? 'unavailable' : 'loading' })
    if (outputRef === null) return undefined
    let cancelled = false
    let objectUrl: string | null = null

    void (async () => {
      try {
        const { blob } = await getArtifactOutputBytes(outputRef, format)
        if (cancelled) return
        objectUrl = URL.createObjectURL(blob)
        setState({ kind: 'ready', url: objectUrl })
      } catch {
        if (!cancelled) setState({ kind: 'unavailable' })
      }
    })()

    return () => {
      cancelled = true
      if (objectUrl !== null) URL.revokeObjectURL(objectUrl)
    }
  }, [outputRef, format])

  return state
}

/**
 * The same sealed read as `useOutputBlob`, for a preview that pages through several outputs of one
 * revision and revisits them.
 *
 * `useOutputBlob` revokes its object URL the moment the ref changes, which is right for one pinned
 * preview and wrong for a pager: every step back would re-request bytes this reader already holds.
 * The URLs are therefore kept per `cacheKey` — one revision — and are still owned by this hook
 * instance alone: a new `cacheKey` and unmount both revoke every URL it created and nothing else.
 * A small deck prefetch window may be requested alongside the current output. Each sealed ref is
 * fetched at most once per revision, and every resulting URL stays owned by this hook until the
 * revision changes or the preview unmounts.
 */
export function useCachedOutputBlob(
  outputRef: string | null,
  format: ArtifactOutputFormat,
  cacheKey: string,
  preloadOutputRefs: readonly string[] = NO_PRELOAD_OUTPUTS
): OutputBlobState & { cachedOutputs: ReadonlyMap<string, OutputBlobState> } {
  const [state, setState] = useState<OutputBlobState>({ kind: 'loading' })
  const [snapshot, setSnapshot] = useState({ cacheKey, states: new Map<string, OutputBlobState>() })
  const currentOutputRef = useRef(outputRef)
  currentOutputRef.current = outputRef
  const generation = useRef<{
    cacheKey: string
    active: boolean
    urls: Map<string, string>
    pending: Set<string>
    states: Map<string, OutputBlobState>
  } | null>(null)

  useEffect(() => {
    // One cache generation owns every URL and in-flight read for this revision. Navigation may
    // change the prefetch window without cancelling/restarting those reads.
    const owned = {
      cacheKey,
      active: true,
      urls: new Map<string, string>(),
      pending: new Set<string>(),
      states: new Map<string, OutputBlobState>(),
    }
    generation.current = owned
    setSnapshot({ cacheKey, states: new Map() })
    return () => {
      owned.active = false
      for (const url of owned.urls.values()) URL.revokeObjectURL(url)
      if (generation.current === owned) generation.current = null
    }
  }, [cacheKey])

  useEffect(() => {
    if (outputRef === null) {
      setState({ kind: 'unavailable', outputRef: null })
    }
    const owned = generation.current
    if (!owned || owned.cacheKey !== cacheKey) return undefined
    const targets = [...new Set([...(outputRef ? [outputRef] : []), ...preloadOutputRefs])]
    const cached = outputRef ? owned.urls.get(outputRef) : undefined
    if (cached !== undefined && outputRef !== null) {
      setState({ kind: 'ready', url: cached, outputRef })
    } else if (outputRef !== null) {
      setState({ kind: 'loading', outputRef })
    }

    for (const ref of targets) {
      if (owned.urls.has(ref) || owned.pending.has(ref)) continue
      owned.pending.add(ref)
      owned.states.set(ref, { kind: 'loading', outputRef: ref })
      void getArtifactOutputBytes(ref, format)
        .then(({ blob }) => {
          if (!owned.active) return
          const url = URL.createObjectURL(blob)
          owned.urls.set(ref, url)
          owned.states.set(ref, { kind: 'ready', url, outputRef: ref })
          setSnapshot({ cacheKey, states: new Map(owned.states) })
          if (ref === currentOutputRef.current) setState({ kind: 'ready', url, outputRef: ref })
        })
        .catch(() => {
          if (!owned.active) return
          owned.states.set(ref, { kind: 'unavailable', outputRef: ref })
          setSnapshot({ cacheKey, states: new Map(owned.states) })
          if (ref === currentOutputRef.current) setState({ kind: 'unavailable', outputRef: ref })
        })
        .finally(() => {
          owned.pending.delete(ref)
        })
    }

    setSnapshot({ cacheKey, states: new Map(owned.states) })
    return undefined
    // `cacheKey` belongs here: a new revision revoked the cached URL for this very ref.
  }, [outputRef, format, cacheKey, preloadOutputRefs])

  return useMemo(
    () => ({
      ...state,
      cachedOutputs:
        snapshot.cacheKey === cacheKey ? snapshot.states : new Map<string, OutputBlobState>(),
    }),
    [state, snapshot, cacheKey]
  )
}

/** Fetches the sealed bytes and saves them under the server-confirmed name. */
export async function downloadArtifactOutput(
  outputRef: string,
  format: ArtifactOutputFormat
): Promise<void> {
  const { blob, filename } = await getArtifactOutputBytes(outputRef, format)
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  link.click()
  URL.revokeObjectURL(url)
}
