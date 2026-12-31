import { Separator } from './Separator'

export interface SeparatorPreviewProps {
  metadata: string
  regionLabel: string
  records: string
}

export function SeparatorPreview({ metadata, regionLabel, records }: SeparatorPreviewProps) {
  return (
    <div>
      <span>{metadata}</span>
      <Separator />
      <section aria-label={regionLabel}>
        <Separator decorative={false} />
        {records}
      </section>
    </div>
  )
}
