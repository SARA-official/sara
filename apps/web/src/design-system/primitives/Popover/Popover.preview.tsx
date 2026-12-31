'use client'

import type * as React from 'react'

import { Button } from '../Button'
import { Popover, PopoverContent, PopoverTrigger, type PopoverWidth } from './Popover'

/** Boards v7 widths shown in the preview (2026-12-03). */
const DENSE_WIDTHS: readonly PopoverWidth[] = ['2xs', 'xs', 'sm', 'md', 'lg', 'xl', '2xl']

export interface PopoverPreviewProps {
  triggerLabel: React.ReactNode
  options: readonly React.ReactNode[]
}

export function PopoverPreview({ triggerLabel, options }: PopoverPreviewProps) {
  return (
    <div>
      <Popover>
        <PopoverTrigger asChild>
          <Button variant="secondary">{triggerLabel}</Button>
        </PopoverTrigger>
        <PopoverContent>
          {options.map((option, index) => (
            <button key={index} type="button">
              {option}
            </button>
          ))}
        </PopoverContent>
      </Popover>
      <div data-preview="popover-widths">
        {DENSE_WIDTHS.map((width) => (
          <Popover key={width}>
            <PopoverTrigger asChild>
              <Button variant="ghost" appearance="toolbar">
                {`width ${width}`}
              </Button>
            </PopoverTrigger>
            <PopoverContent width={width} inset="compact" align="start" aria-label={`width ${width}`}>
              {options.map((option, index) => (
                <Button key={index} variant="ghost" appearance="toolbar" align="start">
                  {option}
                </Button>
              ))}
            </PopoverContent>
          </Popover>
        ))}
      </div>
    </div>
  )
}
