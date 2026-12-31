'use client'

import { useId, useState, type ReactNode } from 'react'

import { Button, SaraIcon, cn } from '@/design-system'

import styles from './knowledge.module.css'

/**
 * A quiet fold inside a knowledge page: the arrow stands right before the words. The closed content stays in the
 * document on purpose: sources, technical ids and cut lists are disclosures, never something the page silently left
 * out. A page carries hundreds of these, so it is one button and one plain element: no heading, nothing measured.
 */
export function Disclosure({
  label,
  children,
  className,
  'data-testid': testId,
}: {
  label: ReactNode
  children: ReactNode
  /** Placement only. */
  className?: string
  'data-testid'?: string
}) {
  const [open, setOpen] = useState(false)
  const contentId = useId()
  return (
    <div data-testid={testId} className={cn(styles.disclosure, className)}>
      <Button
        variant="ghost"
        appearance="link"
        flush
        size="sm"
        aria-expanded={open}
        aria-controls={contentId}
        onClick={() => setOpen((current) => !current)}
      >
        {/* The arrow belongs to the first line, also when the words run over several. */}
        <span className={styles.disclosureLabel}>
          <span className={styles.disclosureArrow}>
            <SaraIcon
              name={open ? 'action.expand' : 'navigation.chevronRight'}
              size="sm"
              decorative
            />
          </span>
          <span className={styles.disclosureText}>{label}</span>
        </span>
      </Button>
      <div id={contentId} hidden={!open} className={styles.disclosureBody}>
        {children}
      </div>
    </div>
  )
}

/** Several folds in one row; what is opened stands below the row in full width. */
export function DisclosureRow({ children }: { children: ReactNode }) {
  return <div className={styles.disclosureRow}>{children}</div>
}
