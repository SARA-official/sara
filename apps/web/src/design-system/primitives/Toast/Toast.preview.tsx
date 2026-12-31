'use client'

import type * as React from 'react'

import { SaraIcon } from '../../icons/SaraIcon'
import { Toast, ToastAction, ToastDescription, ToastProvider, ToastTitle, ToastViewport } from './Toast'

export interface ToastPreviewProps {
  providerLabel: string
  viewportLabel: string
  title: React.ReactNode
  description: React.ReactNode
  actionLabel: React.ReactNode
  actionAltText: string
  closeLabel: string
}

/** Static preview of the live toast DOM (success variant, stacked layout, with an action). */
export function ToastPreview({
  providerLabel,
  viewportLabel,
  title,
  description,
  actionLabel,
  actionAltText,
}: ToastPreviewProps) {
  return (
    <ToastProvider label={providerLabel}>
      <Toast defaultOpen variant="success" kind="notice" data-stacked="true">
        <SaraIcon name="status.success" size="md" className="sara-toast__icon" decorative />
        <div className="sara-toast__text" data-has-description="true">
          <ToastTitle>{title}</ToastTitle>
          <ToastDescription>{description}</ToastDescription>
        </div>
        <div className="sara-toast__side">
          <ToastAction altText={actionAltText}>{actionLabel}</ToastAction>
        </div>
      </Toast>
      <ToastViewport kind="notice" label={viewportLabel} />
    </ToastProvider>
  )
}
