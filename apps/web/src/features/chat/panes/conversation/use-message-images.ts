import { useCallback, useEffect, useRef, useState } from 'react'

import { assetsAPI } from '@/lib/api/assets'

import { readImageSize, rememberImageRatio } from '../../model/image-ratios'
import type { ChatMessageFileView } from '../../model/read-model'

/** The preview is for the row, the original for the full screen viewer. */
export type PictureSize = 'preview' | 'original'

/** Object URLs of bytes read with the reader's own rights; null until they are there. */
export interface MessagePicture {
  preview: string | null
  original: string | null
  /** Nothing asked for could be read or shown: the file stands as a row instead. */
  failed: boolean
}

interface Load {
  signature: string
  controller: AbortController
  url: string | null
  failed: boolean
}

/** A failed picture is asked for again once Core says something new about the file. */
const signatureOf = (file: ChatMessageFileView) => `${file.readiness ?? ''}:${file.thumbnail ? 'thumbnail' : ''}`

/** The bytes of a message's pictures, each size loaded once when it is first wanted and kept until the message goes. */
export function useMessageImages() {
  const [pictures, setPictures] = useState<ReadonlyMap<string, MessagePicture>>(() => new Map())
  const loads = useRef(new Map<string, Partial<Record<PictureSize, Load>>>())

  const load = useCallback((file: ChatMessageFileView, size: PictureSize) => {
    const { assetId } = file
    const sizes = loads.current.get(assetId) ?? {}
    const before = sizes[size]
    const signature = signatureOf(file)
    if (before && (!before.failed || before.signature === signature)) return
    const entry: Load = { signature, controller: new AbortController(), url: null, failed: false }
    sizes[size] = entry
    loads.current.set(assetId, sizes)
    const { signal } = entry.controller
    const publish = () => {
      const { preview, original } = sizes
      const failed = [preview, original].every((one) => !one || one.failed)
      setPictures((now) =>
        new Map(now).set(assetId, { preview: preview?.url ?? null, original: original?.url ?? null, failed })
      )
    }
    if (before) publish()

    void assetsAPI
      .fetchAssetFile(assetId, { signal, preview: size === 'preview' })
      .then(async ({ blob }) => {
        if (signal.aborted) return
        const url = URL.createObjectURL(blob)
        const shape = await readImageSize(url)
        // jsdom has no decoder; a browser that cannot show the bytes has no size for them.
        const shown = Boolean(shape) || typeof Image.prototype.decode !== 'function'
        if (signal.aborted || !shown) URL.revokeObjectURL(url)
        if (signal.aborted) return
        if (!shown) throw new Error('Image cannot be shown')
        if (shape) rememberImageRatio(assetId, shape.width, shape.height)
        entry.url = url
        publish()
      })
      .catch(() => {
        if (signal.aborted) return
        entry.failed = true
        publish()
      })
  }, [])

  useEffect(() => {
    const running = loads.current
    return () => {
      for (const entry of [...running.values()].flatMap((sizes) => Object.values(sizes))) {
        entry.controller.abort()
        if (entry.url) URL.revokeObjectURL(entry.url)
      }
      running.clear()
    }
  }, [])

  return { pictures, load }
}
