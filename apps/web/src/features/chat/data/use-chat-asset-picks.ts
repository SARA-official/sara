'use client'

/**
 * Files already in the DAM that this turn attaches.
 *
 * The mirror of `use-chat-uploads` for the case where nothing is transferred: a recording or any
 * other stored asset is picked, becomes a chip immediately, and leaves as an id on the send. There
 * is no progress, no retry and no draft — so this hook holds only the picks and the two transitions
 * the composer needs (the turn took them; the turn was not stored, they come back).
 *
 * Chips stay in the composer's one visible list: the owner maps these picks into the same
 * `ComposerUpload` view model an upload uses, and this hook never renders anything.
 */

import { useCallback, useRef, useState } from 'react'

/**
 * A picked DAM file shares the composer's one chip list with an upload, so its chip id has to be
 * distinguishable from an upload's — one remove handler serves both. The prefix is the whole
 * mechanism; the asset id follows it unchanged.
 */
export const ASSET_PICK_CHIP_PREFIX = 'asset-pick:'

/** One stored asset the reader picked for the next turn. Every field came from the list API. */
export interface ChatAssetPick {
  assetId: string
  /** The file name exactly as stored. User content — never translated, never parsed. */
  name: string
  mime: string
  sizeBytes: number | null
  /** Only set when the list API already carried it; nothing here computes or fetches a duration. */
  durationSeconds: number | null
}

export interface ChatAssetPicksController {
  picks: ChatAssetPick[]
  /** Adds picks, skipping an asset already waiting. Picking the same file twice attaches it once. */
  add: (assets: readonly ChatAssetPick[]) => void
  remove: (assetId: string) => void
  /** The turn took these picks; their chips leave the composer. */
  markAttached: (attached: readonly ChatAssetPick[]) => void
  /** The turn was accepted: the picks taken at submit are final and cannot come back. */
  confirm: (attached: readonly ChatAssetPick[]) => void
  /** The turn was not stored, so nothing was attached. The picks are chips again. */
  restore: (draftKey?: string) => void
  /** One waiting turn was taken back: only its picks are chips again, in the draft that takes it. */
  takeBack: (assetIds: readonly string[], draftKey?: string) => void
  clear: () => void
  /** The stored file name of a pick of this session, also after the turn took it. */
  nameOf: (assetId: string) => string | undefined
}

type DraftPick = ChatAssetPick & { draftKey?: string }

export function useChatAssetPicks(draftKey?: string): ChatAssetPicksController {
  const [picks, setPicks] = useState<DraftPick[]>([])

  const namesRef = useRef(new Map<string, string>())
  const nameOf = useCallback((assetId: string) => namesRef.current.get(assetId), [])

  const add = useCallback((assets: readonly ChatAssetPick[]) => {
    if (assets.length === 0) return
    for (const asset of assets) namesRef.current.set(asset.assetId, asset.name)
    setPicks((current) => {
      const known = new Set(current.filter(pick => pick.draftKey === draftKey).map((pick) => pick.assetId))
      const added = assets.filter((asset) => !known.has(asset.assetId)).map(asset => draftKey ? { ...asset, draftKey } : asset)
      return added.length === 0 ? current : [...current, ...added]
    })
  }, [draftKey])

  const remove = useCallback((assetId: string) => {
    setPicks((current) => current.filter((pick) => pick.draftKey !== draftKey || pick.assetId !== assetId))
  }, [draftKey])

  /* Picks taken at submit wait here until the turn is accepted, so a failed send can bring them back. */
  const takenRef = useRef<DraftPick[]>([])

  const markAttached = useCallback((attached: readonly ChatAssetPick[]) => {
    if (attached.length === 0) return
    const taken = new Set(attached)
    takenRef.current = [...takenRef.current, ...attached.filter((pick) => !takenRef.current.includes(pick))]
    setPicks((current) => current.filter((pick) => !taken.has(pick)))
  }, [])

  const confirm = useCallback((attached: readonly ChatAssetPick[]) => {
    takenRef.current = takenRef.current.filter((pick) => !attached.includes(pick))
  }, [])

  const restore = useCallback((key?: string) => {
    const back = takenRef.current.filter(pick => pick.draftKey === key)
    takenRef.current = takenRef.current.filter(pick => pick.draftKey !== key)
    if (back.length === 0) return
    setPicks((current) => {
      const known = new Set(current.filter(pick => pick.draftKey === key).map((pick) => pick.assetId))
      const added = back.filter((pick) => !known.has(pick.assetId))
      return added.length === 0 ? current : [...current, ...added]
    })
  }, [])

  const takeBack = useCallback((assetIds: readonly string[], key?: string) => {
    const back = assetIds.flatMap((assetId) => {
      const index = takenRef.current.findIndex((pick) => pick.assetId === assetId)
      // Two waiting turns may carry the same file: each takes one of the two back.
      return index < 0 ? [] : takenRef.current.splice(index, 1)
    })
    if (back.length === 0) return
    setPicks((current) => {
      const known = new Set(current.filter(pick => pick.draftKey === key).map((pick) => pick.assetId))
      const added = back.filter((pick) => !known.has(pick.assetId)).map((pick) => ({ ...pick, draftKey: key }))
      return added.length === 0 ? current : [...current, ...added]
    })
  }, [])

  const clear = useCallback(() => {
    setPicks([])
  }, [])

  return { picks: picks.filter(pick => pick.draftKey === draftKey), add, remove, markAttached, confirm, restore, takeBack, clear, nameOf }
}
