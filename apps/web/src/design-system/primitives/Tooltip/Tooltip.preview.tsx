'use client'

import type * as React from 'react'

import { Button } from '../Button'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from './Tooltip'

export interface TooltipPreviewProps {
  accessibleLabel: string
  visibleLabel: React.ReactNode
  content: React.ReactNode
  /** `bare` previews the quiet ghost Button; the default previews a secondary Button. */
  appearance?: 'framed' | 'bare'
}

export function TooltipPreview({ accessibleLabel, visibleLabel, content, appearance }: TooltipPreviewProps) {
  return (
    <TooltipProvider>
      <Tooltip>
        <TooltipTrigger asChild appearance={appearance}>
          <Button variant={appearance === 'bare' ? 'ghost' : 'secondary'} aria-label={accessibleLabel}>
            {visibleLabel}
          </Button>
        </TooltipTrigger>
        <TooltipContent>{content}</TooltipContent>
      </Tooltip>
    </TooltipProvider>
  )
}
