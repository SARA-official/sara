'use client'

import type { ReactNode } from 'react'

import { Button } from '../../primitives/Button'
import { InfoButton, type InfoButtonProps } from '../../primitives/InfoButton'
import { Popover, PopoverContent, PopoverTrigger } from '../../primitives/Popover'

export interface InfoPopoverProps {
  /** Localized accessible name for both the trigger and its information panel. With `trigger="text"` it is the visible text. */
  label: string
  children: ReactNode
  /** `icon` (default): the quiet (i). `text`: the label itself is the target, a link in the line of text with a chevron. */
  trigger?: 'icon' | 'text'
  /** Native trigger events/attributes; visual appearance belongs to the trigger. */
  triggerProps?: Omit<InfoButtonProps, 'aria-label'> & {
    [attribute: `data-${string}`]: string | number | boolean | undefined
  }
}

/** The canonical information composition: a quiet trigger and its named panel, without feature-level styling. */
export function InfoPopover({ label, children, trigger = 'icon', triggerProps }: InfoPopoverProps) {
  return (
    <Popover>
      <PopoverTrigger asChild appearance="bare">
        {trigger === 'text' ? (
          <Button {...triggerProps} variant="ghost" appearance="link" flush trailingIcon="action.expand">
            {label}
          </Button>
        ) : (
          <InfoButton {...triggerProps} aria-label={label} />
        )}
      </PopoverTrigger>
      <PopoverContent align={trigger === 'text' ? 'start' : undefined} aria-label={label}>
        {children}
      </PopoverContent>
    </Popover>
  )
}
