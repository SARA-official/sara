import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from './Accordion'
import styles from './Accordion.module.css'

export interface AccordionPreviewItem {
  value: string
  trigger: string
  content: React.ReactNode
}

export interface AccordionPreviewProps {
  singleLabel: string
  multipleLabel: string
  disabledLabel: string
  items: readonly AccordionPreviewItem[]
}

function renderItems(items: readonly AccordionPreviewItem[], disabled = false) {
  return items.map((item) => (
    <AccordionItem key={item.value} value={item.value} disabled={disabled}>
      <AccordionTrigger>{item.trigger}</AccordionTrigger>
      <AccordionContent>{item.content}</AccordionContent>
    </AccordionItem>
  ))
}

export function AccordionPreview({
  singleLabel,
  multipleLabel,
  disabledLabel,
  items,
}: AccordionPreviewProps) {
  return (
    <div className={styles.previewGrid}>
      <section aria-label={singleLabel}>
        <Accordion type="single" collapsible defaultValue={items[0]?.value}>
          {renderItems(items)}
        </Accordion>
      </section>
      <section aria-label={multipleLabel}>
        <Accordion type="multiple" defaultValue={items.slice(0, 2).map((item) => item.value)}>
          {renderItems(items)}
        </Accordion>
      </section>
      <section aria-label={disabledLabel}>
        <Accordion type="single" collapsible>
          {renderItems(items, true)}
        </Accordion>
      </section>
    </div>
  )
}
