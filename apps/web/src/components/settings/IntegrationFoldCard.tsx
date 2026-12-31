'use client'

import { useEffect, useState, type ReactNode } from 'react'

import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from '@/design-system'

/** One folded card whose content stays mounted, so drafts in its fields and links into it survive folding. */
export function FoldCard({
  title,
  description,
  aside,
  defaultOpen = false,
  nested = false,
  children,
}: {
  title: ReactNode
  description?: ReactNode
  aside?: ReactNode
  defaultOpen?: boolean
  /** Inside a card: a quiet fold instead of a second frame. */
  nested?: boolean
  children: ReactNode
}) {
  const [open, setOpen] = useState(defaultOpen)
  useEffect(() => setOpen(defaultOpen), [defaultOpen])
  return (
    <Accordion
      type="single"
      collapsible
      variant={nested ? 'plain' : 'card'}
      value={open ? 'open' : ''}
      onValueChange={(value) => setOpen(value === 'open')}
    >
      <AccordionItem value="open">
        <AccordionTrigger description={description} aside={aside}>
          {title}
        </AccordionTrigger>
        <AccordionContent keepMounted>
          {children}
        </AccordionContent>
      </AccordionItem>
    </Accordion>
  )
}
