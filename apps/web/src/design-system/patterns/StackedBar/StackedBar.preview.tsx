import { StackedBar, type StackedBarSegment } from './StackedBar'

export interface StackedBarPreviewProps {
  /** Localized name of the whole; the parts bring their own. */
  label: string
  segments: readonly StackedBarSegment[]
}

/** Both sizes with the same parts. */
export function StackedBarPreview({ label, segments }: StackedBarPreviewProps) {
  return (
    <>
      <StackedBar label={label} segments={segments} />
      <StackedBar label={label} segments={segments} size="sm" />
    </>
  )
}
