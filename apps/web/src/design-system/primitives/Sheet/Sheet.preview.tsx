'use client'

import type * as React from 'react'

import { Sheet, SheetContent, SheetFooter, SheetTrigger } from './Sheet'

export interface SheetPreviewProps {
  triggerLabel: React.ReactNode
  title: React.ReactNode
  description: React.ReactNode
  searchLabel: React.ReactNode
  applyLabel: React.ReactNode
  closeLabel: string
}

export function SheetPreview({
  triggerLabel,
  title,
  description,
  searchLabel,
  applyLabel,
  closeLabel,
}: SheetPreviewProps) {
  return (
    <Sheet>
      <SheetTrigger>{triggerLabel}</SheetTrigger>
      <SheetContent
        side="bottom"
        size="md"
        title={title}
        description={description}
        closeLabel={closeLabel}
      >
        <label>
          {searchLabel}
          <input name="search" />
        </label>
        <SheetFooter>
          <button type="button">{applyLabel}</button>
        </SheetFooter>
      </SheetContent>
    </Sheet>
  )
}
