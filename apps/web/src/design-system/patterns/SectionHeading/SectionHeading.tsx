import * as React from 'react'

import { cn } from '../../utilities/cn'
import type { BasePrimitiveProps } from '../../primitives/_contract'

import styles from './SectionHeading.module.css'

export interface SectionHeadingProps extends BasePrimitiveProps {
  title: React.ReactNode
  description?: React.ReactNode
  /** An information trigger beside the trailing description. */
  descriptionAction?: React.ReactNode
  /** Count, set right after the title. The description sits at the right edge. */
  aside?: React.ReactNode
  tone?: 'default' | 'attention'
  as?: 'h2' | 'h3'
  /** Phone: keep the description on the title's line (the day card's date) instead of below it. */
  inlineDescription?: boolean
}

export function SectionHeading({
  title,
  description,
  descriptionAction,
  aside,
  tone = 'default',
  as: Heading = 'h2',
  inlineDescription = false,
  className,
  'data-testid': testId,
}: SectionHeadingProps) {
  return (
    <div data-testid={testId} data-inline-description={inlineDescription || undefined} className={cn(styles.root, className)}>
      <Heading className={cn(styles.title, tone === 'attention' && styles.attention)}>{title}</Heading>
      {aside ? <span className={styles.aside}>{aside}</span> : null}
      {descriptionAction ? (
        <span className={styles.descriptionGroup}>
          {description ? <span className={styles.description}>{description}</span> : null}
          {descriptionAction}
        </span>
      ) : description ? <span className={styles.description}>{description}</span> : null}
    </div>
  )
}
