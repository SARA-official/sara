import { ScrollArea } from './ScrollArea'
import styles from './ScrollArea.module.css'

export interface ScrollAreaPreviewProps {
  verticalLabel: string
  horizontalLabel: string
  bothLabel: string
  items: readonly string[]
}

function PreviewItems({
  items,
  horizontal = false,
}: {
  items: readonly string[]
  horizontal?: boolean
}) {
  return (
    <ul className={horizontal ? styles.previewHorizontalContent : styles.previewList}>
      {items.map((item, index) => (
        <li key={`${index}-${item}`} className={styles.previewItem}>
          {item}
        </li>
      ))}
    </ul>
  )
}

export function ScrollAreaPreview({
  verticalLabel,
  horizontalLabel,
  bothLabel,
  items,
}: ScrollAreaPreviewProps) {
  return (
    <div className={styles.previewGrid}>
      <ScrollArea
        className={styles.previewFrame}
        orientation="vertical"
        type="always"
        viewportProps={{ role: 'region', 'aria-label': verticalLabel }}
      >
        <PreviewItems items={items} />
      </ScrollArea>
      <ScrollArea
        className={styles.previewFrame}
        orientation="horizontal"
        type="always"
        viewportProps={{ role: 'region', 'aria-label': horizontalLabel }}
      >
        <PreviewItems items={items} horizontal />
      </ScrollArea>
      <ScrollArea
        className={styles.previewFrame}
        orientation="both"
        type="always"
        viewportProps={{ role: 'region', 'aria-label': bothLabel }}
      >
        <PreviewItems items={items} horizontal />
      </ScrollArea>
    </div>
  )
}
