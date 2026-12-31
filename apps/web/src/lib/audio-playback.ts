'use client'

import { useCallback, useEffect, useRef, useState } from 'react'

import { assetsAPI } from '@/lib/api/assets'

/**
 * One shared audio element for the whole page, so exactly one recording plays at a time: starting a
 * second one stops the first. The playable URL is requested on the FIRST click only — the signed
 * download link Core already issues for a private asset (`GET /api/assets/:id/download`, the route
 * `assetsAPI.fetchAssetFile` and the mail inline media use) — and the element streams it, so a long
 * ordinary recording streams directly. Chat attachments require an authenticated byte read,
 * so those use the existing file fetch and an object URL. Nothing is loaded before a click.
 *
 * Position, duration and playback rate live next to that element rather than in a row, because they
 * are properties of the one recording that is playing: a row that is not the active one reports no
 * position and no duration, so two rows can never show the same clock. The element's own
 * `timeupdate`/`loadedmetadata` events are the source — nothing here ticks on a timer, and seeking
 * writes `currentTime` and lets the element confirm it.
 */
type PlaybackPhase = 'idle' | 'loading' | 'playing' | 'paused'

let element: HTMLAudioElement | null = null
let activeKey: string | null = null
/** Seconds into the active recording; 0 while none is active. */
let position = 0
/** Seconds of the active recording; `null` until its metadata has loaded. */
let duration: number | null = null
/** The one element's playback rate, kept across a src change so a rate survives re-signing. */
let rate = 1
const listeners = new Set<() => void>()

function notify() {
  listeners.forEach((listener) => listener())
}

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** Read the element's own clock into the module state. `duration` is NaN before metadata loads. */
function readClock() {
  if (element === null) return
  position = Number.isFinite(element.currentTime) ? element.currentTime : 0
  duration = Number.isFinite(element.duration) && element.duration > 0 ? element.duration : null
}

function sharedElement(): HTMLAudioElement {
  if (element) return element
  const next = new Audio()
  // Nothing is fetched until a click sets a src.
  next.preload = 'none'
  next.playbackRate = rate
  for (const event of [
    'play',
    'pause',
    'ended',
    'timeupdate',
    'loadedmetadata',
    'durationchange',
  ] as const) {
    next.addEventListener(event, () => {
      readClock()
      notify()
    })
  }
  element = next
  return next
}

function release(key: string) {
  if (activeKey !== key) return
  element?.pause()
  activeKey = null
  // The clock belongs to the active recording only, so it goes with it.
  position = 0
  duration = null
  notify()
}

export function useAudioPlayback(key: string, assetId: string | null) {
  const [phase, setPhase] = useState<PlaybackPhase>('idle')
  const [failed, setFailed] = useState(false)
  const [isActive, setIsActive] = useState(false)
  const [positionSeconds, setPositionSeconds] = useState(0)
  const [durationSeconds, setDurationSeconds] = useState<number | null>(null)
  const [playbackRate, setPlaybackRate] = useState(rate)
  const url = useRef<string | null>(null)
  const pending = useRef<AbortController | null>(null)

  useEffect(() => {
    const sync = () => {
      const active = activeKey === key
      if (!active) pending.current?.abort()
      const playing = active && element !== null && !element.paused && !element.ended
      setIsActive(active)
      setPositionSeconds(active ? position : 0)
      setDurationSeconds(active ? duration : null)
      setPlaybackRate(rate)
      setPhase((current) => {
        if (playing) return 'playing'
        // The signed link is still being fetched; a notify from another row must not clear it.
        if (current === 'loading') return active ? current : 'idle'
        return active || current === 'playing' ? 'paused' : current
      })
    }
    // Read once on mount: a row that remounts while its recording plays must not show 0:00.
    sync()
    return subscribe(sync)
  }, [key])

  // A row that goes away (page change, list refresh) must not leave its recording playing.
  useEffect(
    () => () => {
      release(key)
      pending.current?.abort()
      if (url.current?.startsWith('blob:')) URL.revokeObjectURL(url.current)
      url.current = null
    },
    [key, assetId]
  )

  const toggle = useCallback(async () => {
    if (assetId === null) return
    const target = sharedElement()
    if (activeKey === key && target.src) {
      if (target.paused) {
        setFailed(false)
        try {
          await target.play()
        } catch {
          setFailed(true)
          release(key)
        }
      } else target.pause()
      return
    }
    setFailed(false)
    setPhase('loading')
    activeKey = key
    notify()
    const controller = new AbortController()
    pending.current = controller
    try {
      if (!url.current) {
        const link = await assetsAPI.createDownloadUrl(assetId)
        if (controller.signal.aborted || activeKey !== key) return
        if (link.requires_auth) {
          const file = await assetsAPI.fetchAssetFile(assetId, { signal: controller.signal })
          if (controller.signal.aborted || activeKey !== key) return
          url.current = URL.createObjectURL(file.blob)
        } else url.current = link.url
        pending.current = null
      }
      // Another row may have taken over while the link was being signed.
      if (activeKey !== key) return
      target.src = url.current
      // A new src resets the element's own rate; the reader's choice is not part of the file.
      target.playbackRate = rate
      await target.play()
    } catch {
      if (controller.signal.aborted || activeKey !== key) return
      setFailed(true)
      setPhase('idle')
      release(key)
      target.removeAttribute('src')
    }
  }, [assetId, key])

  /** Move the active recording to `seconds`, clamped to what the element reports. */
  const seek = useCallback(
    (seconds: number) => {
      if (activeKey !== key || element === null || !Number.isFinite(seconds)) return
      const clamped = Math.max(0, duration === null ? seconds : Math.min(seconds, duration))
      position = clamped
      element.currentTime = clamped
      notify()
    },
    [key]
  )

  const changeRate = useCallback((next: number) => {
    rate = next
    if (element !== null) element.playbackRate = next
    notify()
  }, [])

  /** Stop and give the page its single audio element back — the player row's close control. */
  const stop = useCallback(() => {
    release(key)
    setPhase('idle')
  }, [key])

  return {
    phase,
    failed,
    toggle,
    isActive,
    position: positionSeconds,
    duration: durationSeconds,
    rate: playbackRate,
    seek,
    changeRate,
    stop,
  }
}
