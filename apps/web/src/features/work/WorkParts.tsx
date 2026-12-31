'use client'

import type { ReactNode } from 'react'

import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
  Skeleton,
} from '@/design-system'

import ui from './WorkUi.module.css'

const OPEN = 'open'

/** Test records stay reachable behind one closed line; closed, they are not in the document. */
export function TestDataFold({
  label,
  marker,
  open,
  onOpenChange,
  children,
}: {
  label: string
  marker: string
  open: boolean
  onOpenChange(open: boolean): void
  children: ReactNode
}) {
  return (
    <Accordion
      type="single"
      collapsible
      variant="plain"
      className={ui.fold}
      data-work-el={marker}
      value={open ? OPEN : ''}
      onValueChange={(value) => onOpenChange(value === OPEN)}
    >
      <AccordionItem value={OPEN}>
        <AccordionTrigger>
          <span className={ui.foldLabel}>{label}</span>
        </AccordionTrigger>
        <AccordionContent>{children}</AccordionContent>
      </AccordionItem>
    </Accordion>
  )
}

/** A list on its way: the shape of its rows. The sentence is for assistive technology. */
export function ListLoading({ label, rows = 2 }: { label: string; rows?: number }) {
  return (
    <div className={ui.loading} role="status" aria-busy="true">
      <span className={ui.srOnly}>{label}</span>
      {Array.from({ length: rows }, (_, row) => (
        <div key={row} className={ui.loadingRow} aria-hidden="true">
          <span className={ui.loadingTitle}>
            <Skeleton size="sm" />
          </span>
          <span className={ui.loadingMeta}>
            <Skeleton size="xs" />
          </span>
        </div>
      ))}
    </div>
  )
}
