'use client'

import * as React from 'react'

import { cn } from '../../utilities'
import { IMAGE_ROW_LIMIT, IMAGE_SINGLE_MAX_HEIGHT, layoutImageRows } from './imageRowLayout'
import styles from './ImageRows.module.css'

/** About half a phone screen ahead, so a picture is usually there when the reader reaches it. */
const NEAR_MARGIN = '400px 0px'

export interface ImageRowsImage {
  id: string
  /** Width divided by height. It is the picture's place before its bytes are there. */
  ratio: number
  /** Null while the picture loads: its place is held, nothing moves when it arrives. */
  src: string | null
}

export interface ImageRowsProps {
  images: readonly ImageRowsImage[]
  /** Name of the group. */
  label: string
  /** Name of one picture's button, for example "Picture 2 of 9, name". */
  imageLabel: (index: number) => string
  /** Name of the last place when more pictures wait behind it. */
  moreLabel: (hidden: number) => string
  onOpen: (index: number) => void
  /** A picture's place came near the visible part of the page: the time to load it. May be told again. */
  onNear?: (id: string) => void
  className?: string
}

/** A scrolling ancestor clips what is outside it, so a margin only counts when it is measured from that ancestor. */
function scrollerOf(element: HTMLElement): HTMLElement | null {
  for (let parent = element.parentElement; parent; parent = parent.parentElement) {
    if (parent.scrollHeight > parent.clientHeight && /auto|scroll/.test(getComputedStyle(parent).overflowY)) return parent
  }
  return null
}

/** The pictures of one entry, whole and in their own shapes, in rows that fill the width. A tap opens one. */
export function ImageRows({ images, label, imageLabel, moreLabel, onOpen, onNear, className }: ImageRowsProps) {
  const { rows, hidden } = layoutImageRows(images.map((image) => image.ratio))
  const single = images.length === 1

  const root = React.useRef<HTMLDivElement>(null)
  const near = React.useRef(onNear)
  React.useEffect(() => {
    near.current = onNear
  })
  // Another grouping puts a picture into a new element, so it is part of what is watched.
  const places = [...images.slice(0, IMAGE_ROW_LIMIT).map((image) => image.id), ...rows.map((row) => row.count)].join(' ')
  React.useEffect(() => {
    const tiles = [...(root.current?.querySelectorAll<HTMLElement>('[data-image-id]') ?? [])]
    const tell = (tile: Element) => near.current?.((tile as HTMLElement).dataset.imageId!)
    if (!root.current || typeof IntersectionObserver === 'undefined') return tiles.forEach(tell)
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue
          observer.unobserve(entry.target)
          tell(entry.target)
        }
      },
      { root: scrollerOf(root.current), rootMargin: NEAR_MARGIN }
    )
    for (const tile of tiles) observer.observe(tile)
    return () => observer.disconnect()
  }, [places])

  const tile = (index: number, rowRatio?: number) => {
    const image = images[index]!
    const more = hidden > 0 && index === images.length - hidden
    const style: React.CSSProperties & Record<`--${string}`, string> = {
      '--image-ratio': String(image.ratio),
      ...(rowRatio
        ? { '--image-share': String(image.ratio / rowRatio) }
        : { maxInlineSize: `${IMAGE_SINGLE_MAX_HEIGHT * image.ratio}px` }),
    }
    return (
      <button
        key={image.id}
        type="button"
        data-image-id={image.id}
        className={cn(styles.tile, single && styles.single)}
        style={style}
        aria-label={more ? moreLabel(hidden) : imageLabel(index)}
        aria-haspopup="dialog"
        onClick={(event) => {
          // Safari does not focus a button on click; the viewer returns the focus to where it was.
          event.currentTarget.focus({ preventScroll: true })
          onOpen(index)
        }}
      >
        {image.src ? (
          // eslint-disable-next-line @next/next/no-img-element -- bytes the caller loaded with the reader's rights
          <img src={image.src} alt="" draggable={false} />
        ) : null}
        {more ? <span className={cn('dark', styles.more)}>+{hidden}</span> : null}
      </button>
    )
  }

  if (images.length === 0) return null
  return (
    <div ref={root} className={cn(styles.rows, className)} role="group" aria-label={label}>
      {single
        ? tile(0)
        : rows.map((row) => (
            <div
              key={row.start}
              className={styles.row}
              style={{ '--image-gaps': row.count - 1, maxInlineSize: `${row.maxWidth}px` } as React.CSSProperties}
            >
              {Array.from({ length: row.count }, (_, i) => tile(row.start + i, row.ratio))}
            </div>
          ))}
    </div>
  )
}
