'use client'

import type { ReactNode } from 'react'
import { Accordion, AccordionContent, AccordionItem, AccordionTrigger, TestMarkerInfo } from '@/design-system'


export { TestMarkerInfo }
/** Existing Testdaten inventory, collapsed by default; classification details open only in (i). */
export function TestDataDisclosure({ label, reasons, children }: { label: string; reasons: readonly (string | null | undefined)[]; children: ReactNode }) {
  return (
    <Accordion type="single" collapsible>
      <AccordionItem value="test-data">
        <AccordionTrigger>{label}</AccordionTrigger>
        <AccordionContent>
          <TestMarkerInfo label={label} reasons={reasons} />
          {children}
        </AccordionContent>
      </AccordionItem>
    </Accordion>
  )
}
