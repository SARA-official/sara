'use client'

import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
  CodeBlock,
} from '@/design-system'

import styles from './TechnicalDetails.module.css'

/** The raw history entries, folded: for support, not for reading. */
export function TechnicalDetails({ label, data }: { label: string; data: unknown }) {
  return (
    <div className={styles.fold}>
      <Accordion collapsible type="single" variant="plain">
        <AccordionItem value="technical-details">
          <AccordionTrigger>
            <span className={styles.label}>{label}</span>
          </AccordionTrigger>
          <AccordionContent>
            <CodeBlock label={label} maxHeight="md">
              {JSON.stringify(
                data,
                (key, value) => (key === 'principal_mail_provenance' ? undefined : value),
                2
              )}
            </CodeBlock>
          </AccordionContent>
        </AccordionItem>
      </Accordion>
    </div>
  )
}
