'use client'

import { useState, type ReactNode } from 'react'
import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from '@/design-system'
import local from './dossier.module.css'

/**
 * A quiet in-card disclosure ("12 raw units behind this page"). The body mounts only while open,
 * so a lazy read inside it starts when the reader asks for it and not before.
 */
export function DossierFold({
  label,
  hint,
  nested,
  testId,
  defaultOpen = false,
  children,
}: {
  label: ReactNode
  hint?: ReactNode
  nested?: boolean
  testId?: string
  defaultOpen?: boolean
  children: ReactNode
}) {
  return (
    <Accordion
      type="single"
      collapsible
      variant="plain"
      defaultValue={defaultOpen ? 'fold' : undefined}
      className={nested ? local.nested : undefined}
      data-testid={testId}
    >
      <AccordionItem value="fold">
        <AccordionTrigger description={hint}>{label}</AccordionTrigger>
        <AccordionContent contentClassName={local.foldBody}>{children}</AccordionContent>
      </AccordionItem>
    </Accordion>
  )
}

export { usePagedList } from '@/lib/hooks/usePagedList'
