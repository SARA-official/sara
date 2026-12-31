'use client'

import * as React from 'react'

import { cn } from '../../utilities'
import { Button } from '../Button'
import styles from './InfoButton.module.css'

export interface InfoButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  'aria-label': string
  children?: never
}

/** Quiet information trigger: a small glyph with an invisible full-size touch target. */
export const InfoButton = React.forwardRef<HTMLButtonElement, InfoButtonProps>(function InfoButton(
  { className, ...props },
  ref
) {
  return (
    <Button
      {...props}
      ref={ref}
      variant="ghost"
      tone="muted"
      size="xs"
      iconOnly
      icon="status.info"
      className={cn(styles.root, className)}
      data-sara-info-button=""
    />
  )
})
