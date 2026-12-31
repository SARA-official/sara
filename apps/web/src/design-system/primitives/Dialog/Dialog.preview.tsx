'use client'

import type * as React from 'react'

import { Dialog, DialogContent, DialogFooter, DialogTrigger } from './Dialog'

export interface DialogPreviewProps {
  triggerLabel: React.ReactNode
  title: React.ReactNode
  description: React.ReactNode
  body: React.ReactNode
  continueLabel: React.ReactNode
  closeLabel: string
}

export function DialogPreview({
  triggerLabel,
  title,
  description,
  body,
  continueLabel,
  closeLabel,
}: DialogPreviewProps) {
  return (
    <Dialog>
      <DialogTrigger>{triggerLabel}</DialogTrigger>
      <DialogContent title={title} description={description} closeLabel={closeLabel} width="wide">
        <p>{body}</p>
        <DialogFooter>
          <button type="button">{continueLabel}</button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
