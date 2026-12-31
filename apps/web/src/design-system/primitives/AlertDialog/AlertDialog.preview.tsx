'use client'

import type * as React from 'react'

import { AlertDialog, AlertDialogContent, AlertDialogTrigger } from './AlertDialog'

export interface AlertDialogPreviewProps {
  triggerLabel: React.ReactNode
  title: React.ReactNode
  verb: React.ReactNode
  target: React.ReactNode
  consequence: React.ReactNode
  cancelLabel: React.ReactNode
  confirmLabel: React.ReactNode
}

export function AlertDialogPreview({
  triggerLabel,
  title,
  verb,
  target,
  consequence,
  cancelLabel,
  confirmLabel,
}: AlertDialogPreviewProps) {
  return (
    <AlertDialog>
      <AlertDialogTrigger>{triggerLabel}</AlertDialogTrigger>
      <AlertDialogContent
        title={title}
        verb={verb}
        target={target}
        consequence={consequence}
        cancelLabel={cancelLabel}
        confirmLabel={confirmLabel}
        onConfirm={() => undefined}
      />
    </AlertDialog>
  )
}
