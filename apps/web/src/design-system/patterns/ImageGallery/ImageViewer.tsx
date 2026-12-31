'use client'

import * as React from 'react'

import { Button } from '../../primitives/Button'
import { DialogSurface } from '../../primitives/Dialog'
import { Spinner } from '../../primitives/Spinner'
import { cn } from '../../utilities'
import styles from './ImageViewer.module.css'

export interface ImageViewerImage {
  id: string
  name: string
  /** Null while the picture loads. */
  src: string | null
  /** The picture cannot be shown. */
  failed?: boolean
  /** Drawn instead of the plain name, for example the name as a link. */
  caption?: React.ReactNode
  /** The quiet line under the name (the size). */
  meta?: React.ReactNode
}

export interface ImageViewerLabels {
  title: string
  close: string
  download: string
  previous: string
  next: string
  loading: string
  failed: string
  /** "3 of 9". */
  position: (current: number, count: number) => string
}

/** Mount it to open it. The caller owns which picture is shown and loads the bytes. */
export interface ImageViewerProps {
  images: readonly ImageViewerImage[]
  index: number
  onIndexChange: (index: number) => void
  onClose: () => void
  onDownload: (index: number) => void
  labels: ImageViewerLabels
}

interface View {
  scale: number
  x: number
  y: number
}

interface Gesture {
  mode: 'page' | 'dismiss' | 'pan' | 'pinch' | null
  startX: number
  startY: number
  startTime: number
  dx: number
  dy: number
  moved: boolean
  /** The zoom when the gesture began. */
  from: View
  /** Pinch: the distance and the middle of the two fingers when it began. */
  spread: number
  middle: { x: number; y: number }
}

const REST: View = { scale: 1, x: 0, y: 0 }
const MIN_MAX_SCALE = 4
const DOUBLE_TAP_SCALE = 2.5
const DOUBLE_TAP_MS = 300
const clamp = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value))
/** Past an edge a picture follows the finger only a third of the way. */
const resist = (value: number, bound: number) =>
  Math.abs(value) <= bound ? value : Math.sign(value) * (bound + (Math.abs(value) - bound) * 0.3)

/**
 * Pictures over the whole screen: swipe or arrow keys to page, swipe down, Esc or the button to close, pinch or
 * double tap to zoom. A zoomed picture moves under the finger instead of paging. Focus stays inside and returns.
 */
export function ImageViewer(props: ImageViewerProps) {
  if (!props.images[props.index]) return null
  return (
    // Dark in both themes, like every picture viewer: the page behind must not colour the picture.
    <DialogSurface title={props.labels.title} onClose={props.onClose} className="dark">
      <ViewerSurface {...props} />
    </DialogSurface>
  )
}

/** Its own component: the portal renders a step later, and the first placement needs the elements to be there. */
function ViewerSurface({ images, index, onIndexChange, onClose, onDownload, labels }: ImageViewerProps) {
  const rootRef = React.useRef<HTMLDivElement>(null)
  const stageRef = React.useRef<HTMLDivElement>(null)
  const trackRef = React.useRef<HTMLDivElement>(null)
  const pictures = React.useRef(new Map<number, HTMLImageElement>())
  const pointers = React.useRef(new Map<number, { x: number; y: number }>())
  const gesture = React.useRef<Gesture | null>(null)
  const view = React.useRef<View>(REST)
  const lastTap = React.useRef<{ time: number; x: number; y: number } | null>(null)
  const count = images.length
  const current = images[index]!

  const placeTrack = React.useCallback(
    (animate: boolean, dx = 0) => {
      const track = trackRef.current
      if (!track) return
      track.dataset.animate = String(animate)
      track.style.transform = `translateX(calc(${-index * 100}% + ${dx}px))`
    },
    [index]
  )

  const placeStage = (y: number, animate: boolean) => {
    const stage = stageRef.current
    if (!stage) return
    stage.dataset.animate = String(animate)
    stage.style.transform = y > 0 ? `translateY(${y}px) scale(${1 - Math.min(y / 2400, 0.15)})` : ''
    rootRef.current?.style.setProperty('--viewer-opacity', String(y > 0 ? Math.max(0.15, 1 - y / 420) : 1))
  }

  /** How far the picture may be zoomed and moved, from its size at rest. */
  const bounds = () => {
    const picture = pictures.current.get(index)
    const stage = stageRef.current
    const width = picture?.offsetWidth || 1
    const height = picture?.offsetHeight || 1
    const room = { width: stage?.clientWidth ?? 0, height: stage?.clientHeight ?? 0 }
    // A long narrow screenshot has to become readable too: up to twice the width of the screen.
    const max = Math.max(MIN_MAX_SCALE, (room.width / width) * 2, (picture?.naturalWidth ?? 0) / width)
    return {
      max,
      tap: Math.min(max, Math.max(DOUBLE_TAP_SCALE, room.width / width)),
      reach: (scale: number) => ({
        x: Math.max(0, (width * scale - room.width) / 2),
        y: Math.max(0, (height * scale - room.height) / 2),
      }),
    }
  }

  const show = (next: View, animate: boolean) => {
    view.current = next
    const picture = pictures.current.get(index)
    if (!picture) return
    picture.dataset.animate = String(animate)
    picture.style.transform =
      next.scale === 1 && !next.x && !next.y ? '' : `translate(${next.x}px, ${next.y}px) scale(${next.scale})`
    if (stageRef.current) stageRef.current.dataset.zoomed = String(next.scale > 1)
  }

  /** The same point of the picture stays under (`x`, `y`), a point of the screen. */
  const zoomAt = (from: View, scale: number, x: number, y: number, toX = x, toY = y): View => {
    const box = stageRef.current?.getBoundingClientRect()
    const centre = box ? { x: box.left + box.width / 2, y: box.top + box.height / 2 } : { x, y }
    const factor = scale / from.scale
    return {
      scale,
      x: toX - centre.x - (x - centre.x - from.x) * factor,
      y: toY - centre.y - (y - centre.y - from.y) * factor,
    }
  }

  const settle = () => {
    const { max, reach } = bounds()
    const scale = clamp(view.current.scale, 1, max)
    if (scale === 1) return show(REST, true)
    const box = stageRef.current?.getBoundingClientRect()
    const at = box ? { x: box.left + box.width / 2, y: box.top + box.height / 2 } : { x: 0, y: 0 }
    const next = zoomAt(view.current, scale, at.x, at.y)
    const edge = reach(scale)
    show({ scale, x: clamp(next.x, -edge.x, edge.x), y: clamp(next.y, -edge.y, edge.y) }, true)
  }

  // A new picture starts at rest; the track glides there, except on opening.
  const mounted = React.useRef(false)
  React.useLayoutEffect(() => {
    view.current = REST
    for (const picture of pictures.current.values()) picture.style.transform = ''
    if (stageRef.current) stageRef.current.dataset.zoomed = 'false'
    placeTrack(mounted.current)
    mounted.current = true
  }, [placeTrack])

  const step = (by: number) => {
    const next = clamp(index + by, 0, count - 1)
    if (next !== index) onIndexChange(next)
    else placeTrack(true)
  }

  const begin = (event: { clientX: number; clientY: number; timeStamp: number }, moved = false) => {
    gesture.current = {
      mode: null,
      startX: event.clientX,
      startY: event.clientY,
      startTime: event.timeStamp,
      dx: 0,
      dy: 0,
      moved,
      from: view.current,
      spread: 0,
      middle: { x: 0, y: 0 },
    }
  }

  const twoFingers = () => {
    const [a, b] = [...pointers.current.values()]
    if (!a || !b) return null
    return { spread: Math.hypot(a.x - b.x, a.y - b.y) || 1, middle: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 } }
  }

  const onPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button || pointers.current.size >= 2) return
    pointers.current.set(event.pointerId, { x: event.clientX, y: event.clientY })
    try {
      event.currentTarget.setPointerCapture(event.pointerId)
    } catch {
      // Without the capture the gesture still works inside the stage.
    }
    if (pointers.current.size === 1) return begin(event)
    const fingers = twoFingers()
    if (!fingers || !pictures.current.get(index)) return
    placeTrack(true)
    placeStage(0, true)
    begin(event, true)
    Object.assign(gesture.current!, { mode: 'pinch', ...fingers })
  }

  const onPointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const active = gesture.current
    if (!active || !pointers.current.has(event.pointerId)) return
    pointers.current.set(event.pointerId, { x: event.clientX, y: event.clientY })
    if (active.mode === 'pinch') {
      const fingers = twoFingers()
      if (!fingers) return
      const { max } = bounds()
      const wanted = active.from.scale * (fingers.spread / active.spread)
      const scale = wanted < 1 ? 1 - (1 - wanted) * 0.4 : wanted > max ? max + (wanted - max) * 0.2 : wanted
      show(zoomAt(active.from, scale, active.middle.x, active.middle.y, fingers.middle.x, fingers.middle.y), false)
      return
    }
    active.dx = event.clientX - active.startX
    active.dy = event.clientY - active.startY
    if (!active.mode && Math.hypot(active.dx, active.dy) > 8) {
      active.moved = true
      active.mode =
        active.from.scale > 1 ? 'pan' : Math.abs(active.dx) > Math.abs(active.dy) ? 'page' : 'dismiss'
    }
    if (active.mode === 'pan') {
      const edge = bounds().reach(active.from.scale)
      show(
        {
          scale: active.from.scale,
          x: resist(active.from.x + active.dx, edge.x),
          y: resist(active.from.y + active.dy, edge.y),
        },
        false
      )
    } else if (active.mode === 'page') {
      const atEnd = (index === 0 && active.dx > 0) || (index === count - 1 && active.dx < 0)
      placeTrack(false, atEnd ? active.dx * 0.3 : active.dx)
    } else if (active.mode === 'dismiss') {
      placeStage(Math.max(0, active.dy), false)
    }
  }

  const onPointerEnd = (event: React.PointerEvent<HTMLDivElement>) => {
    const active = gesture.current
    if (!pointers.current.delete(event.pointerId) || !active) return
    if (active.mode === 'pinch') {
      // The finger that stays goes on moving the zoomed picture.
      const rest = [...pointers.current.values()][0]
      if (rest && view.current.scale > 1) begin({ clientX: rest.x, clientY: rest.y, timeStamp: event.timeStamp }, true)
      else {
        gesture.current = null
        pointers.current.clear()
        settle()
      }
      return
    }
    gesture.current = null
    const done = event.type === 'pointerup'
    const elapsed = Math.max(1, event.timeStamp - active.startTime)
    if (active.mode === 'pan' || (active.moved && !active.mode)) return settle()
    if (active.mode === 'page') {
      const far = Math.abs(active.dx) > event.currentTarget.clientWidth * 0.25
      const flick = Math.abs(active.dx) > 24 && Math.abs(active.dx) / elapsed > 0.35
      return step(done && (far || flick) ? (active.dx < 0 ? 1 : -1) : 0)
    }
    if (active.mode === 'dismiss') {
      if (done && (active.dy > 110 || (active.dy > 36 && active.dy / elapsed > 0.5))) onClose()
      else placeStage(0, true)
      return
    }
    if (!done || elapsed > DOUBLE_TAP_MS || !pictures.current.get(index)) return
    const tap = { time: event.timeStamp, x: event.clientX, y: event.clientY }
    const before = lastTap.current
    if (!before || tap.time - before.time > DOUBLE_TAP_MS || Math.hypot(tap.x - before.x, tap.y - before.y) > 30) {
      lastTap.current = tap
      return
    }
    lastTap.current = null
    if (view.current.scale > 1) return show(REST, true)
    const { tap: scale, reach } = bounds()
    const next = zoomAt(REST, scale, tap.x, tap.y)
    const edge = reach(scale)
    show({ scale, x: clamp(next.x, -edge.x, edge.x), y: clamp(next.y, -edge.y, edge.y) }, true)
  }

  return (
    <div
      ref={rootRef}
      className={styles.viewer}
      onKeyDown={(event) => {
        const by = { ArrowLeft: -1, ArrowRight: 1 }[event.key]
        if (!by) return
        event.preventDefault()
        event.stopPropagation()
        step(by)
      }}
    >
      <div className={cn(styles.bar, styles.top)}>
        <Button variant="ghost" size="lg" shape="pill" iconOnly icon="action.close" aria-label={labels.close} onClick={onClose} />
        <span className={styles.middle} aria-live="polite">
          {count > 1 ? labels.position(index + 1, count) : null}
        </span>
        <Button variant="ghost" size="lg" shape="pill" iconOnly icon="action.download" aria-label={labels.download} onClick={() => onDownload(index)} />
      </div>
      <div
        ref={stageRef}
        className={styles.stage}
        data-image-stage=""
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerEnd}
        onPointerCancel={onPointerEnd}
      >
        <div ref={trackRef} className={styles.track}>
          {images.map((image, i) => (
            <div key={image.id} className={styles.slide} aria-hidden={i !== index || undefined}>
              {image.failed ? (
                <p className={styles.notice}>{labels.failed}</p>
              ) : image.src ? (
                // eslint-disable-next-line @next/next/no-img-element -- bytes the caller loaded with the reader's rights
                <img
                  ref={(node) => {
                    if (node) pictures.current.set(i, node)
                    else pictures.current.delete(i)
                  }}
                  src={image.src}
                  alt={image.name}
                  draggable={false}
                />
              ) : (
                <Spinner label={labels.loading} />
              )}
            </div>
          ))}
        </div>
      </div>
      <div className={cn(styles.bar, styles.bottom)}>
        {count > 1 ? (
          <Button variant="ghost" size="lg" shape="pill" iconOnly icon="navigation.chevronLeft" aria-label={labels.previous} disabled={index === 0} disabledLook="dimmed" onClick={() => step(-1)} />
        ) : null}
        <span className={styles.middle}>
          <span className={styles.name}>{current.caption ?? current.name}</span>
          {current.meta ? <span className={styles.meta}>{current.meta}</span> : null}
        </span>
        {count > 1 ? (
          <Button variant="ghost" size="lg" shape="pill" iconOnly icon="navigation.chevronRight" aria-label={labels.next} disabled={index === count - 1} disabledLook="dimmed" onClick={() => step(1)} />
        ) : null}
      </div>
    </div>
  )
}
