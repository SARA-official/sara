'use client'

import type { ReactNode } from 'react'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/design-system'
import styles from './MailComposer.module.css'

interface Props {
  /** Why the wrapped element is not wired yet (already translated). */
  hint: string
  children: ReactNode
  /** The wrapped element is a block (toolbar, bar) instead of an inline control. */
  block?: boolean
}

/**
 * Marks a visible but not yet wired element: the content is inert, the wrapper is the one focus stop
 * and carries the tooltip and an accessible description. Never hides the element.
 */
export function MarkedHint({ hint, children, block = false }: Props) {
  return (
    <TooltipProvider delayDuration={200}>
      <Tooltip>
        <TooltipTrigger asChild appearance="bare">
          <span
            tabIndex={0}
            className={block ? styles.markedBlock : styles.marked}
            data-marked=""
            {...({ 'aria-description': hint } as Record<string, string>)}
          >
            <span className={styles.markedInner} {...({ inert: '' } as Record<string, string>)}>
              {children}
            </span>
          </span>
        </TooltipTrigger>
        <TooltipContent>{hint}</TooltipContent>
      </Tooltip>
    </TooltipProvider>
  )
}
