'use client'

import * as React from 'react'

import { ImageRows } from './ImageRows'
import { ImageViewer, type ImageViewerLabels } from './ImageViewer'

export interface ImageGalleryPreviewProps {
  label: string
  name: (index: number) => string
  more: (hidden: number) => string
  labels: ImageViewerLabels
}

const SHAPES: readonly (readonly [number, number, string])[] = [
  [440, 956, 'text-link'],
  [1200, 900, 'accent-sand'],
  [440, 956, 'label-blue'],
  [1280, 720, 'label-orange'],
  [440, 956, 'label-green'],
  [900, 1200, 'label-pink'],
  [1440, 900, 'label-purple'],
]

/** A plain picture in a token colour, drawn on the client: the design system ships no photos. */
function draw(width: number, height: number, token: string): string {
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const context = canvas.getContext('2d')
  if (!context) return ''
  const color = getComputedStyle(document.documentElement).getPropertyValue(`--sara-color-${token}`).trim()
  context.fillStyle = `hsl(${color.split(/\s+/).join(', ')})`
  context.fillRect(0, 0, width, height)
  return canvas.toDataURL('image/png')
}

/** Seven pictures: two rows, "+2" on the last place, and the viewer over all of them. */
export function ImageGalleryPreview({ label, name, more, labels }: ImageGalleryPreviewProps) {
  const [sources, setSources] = React.useState<readonly string[]>([])
  const [index, setIndex] = React.useState<number | null>(null)
  React.useEffect(() => setSources(SHAPES.map(([width, height, token]) => draw(width, height, token))), [])
  return (
    <>
      <ImageRows
        label={label}
        imageLabel={name}
        moreLabel={more}
        onOpen={setIndex}
        images={SHAPES.map(([width, height], i) => ({ id: String(i), ratio: width / height, src: sources[i] || null }))}
      />
      {index !== null ? (
        <ImageViewer
          images={SHAPES.map(([width, height], i) => ({
            id: String(i),
            name: name(i),
            src: sources[i] || null,
            meta: `${width} × ${height}`,
          }))}
          index={index}
          onIndexChange={setIndex}
          onClose={() => setIndex(null)}
          onDownload={() => {}}
          labels={labels}
        />
      ) : null}
    </>
  )
}
