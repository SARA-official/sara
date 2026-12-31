'use client'

import { Slider } from './Slider'

export interface SliderPreviewProps {
  label: string
}

export function SliderPreview({ label }: SliderPreviewProps) {
  return (
    <div style={{ display: 'grid', gap: 'var(--sara-space-3)' }}>
      <Slider defaultValue={[40]} max={100} step={1} thumbLabel={label} />
      <Slider defaultValue={[20, 70]} max={100} step={1} thumbLabels={[label, label]} />
      <Slider defaultValue={[40]} max={100} step={1} thumbLabel={label} disabled />
    </div>
  )
}
