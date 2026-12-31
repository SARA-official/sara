import * as React from 'react'

import type { BasePrimitiveProps } from '../../primitives/_contract'
import { cn } from '../../utilities/cn'

import styles from './CodeBlock.module.css'

export interface CodeBlockProps
  extends BasePrimitiveProps, Omit<React.HTMLAttributes<HTMLPreElement>, 'className'> {
  /** Accessible name of the scroll region: what the block holds. */
  label: string
  children: React.ReactNode
  /** Cap of the height; longer content scrolls inside. Without it the block shows everything. */
  maxHeight?: 'sm' | 'md' | 'lg'
  /** Break long lines instead of scrolling sideways. */
  wrap?: boolean
  tone?: 'default' | 'danger'
  /** A copy or download `Button`, set at the top end corner above the text. */
  action?: React.ReactNode
}

/** Preformatted machine text: JSON, a log, a command, a stack trace. Never for running text. */
export const CodeBlock = React.forwardRef<HTMLPreElement, CodeBlockProps>(function CodeBlock(
  { label, children, maxHeight, wrap = false, tone = 'default', action, className, ...props },
  ref
) {
  return (
    <div className={cn(styles.root, className)} data-tone={tone === 'danger' ? 'danger' : undefined}>
      {action ? <div className={styles.action}>{action}</div> : null}
      <pre
        {...props}
        ref={ref}
        role="region"
        aria-label={label}
        // A scroll region must be reachable by keyboard.
        tabIndex={props.tabIndex ?? 0}
        data-max-height={maxHeight}
        data-wrap={wrap || undefined}
        className={styles.code}
      >
        <code>{children}</code>
      </pre>
    </div>
  )
})
