import * as React from 'react'

import { SaraIcon } from '../../icons/SaraIcon'
import { cn } from '../../utilities/cn'
import type { BasePrimitiveProps } from '../../primitives/_contract'

import styles from './ItemCard.module.css'

export interface ItemCardProps extends BasePrimitiveProps {
  /** Round or square mark on the left (avatar, logo, icon). */
  lead?: React.ReactNode
  kicker: React.ReactNode
  /** Chip and time on the right of the kicker row. */
  meta?: React.ReactNode
  title: React.ReactNode
  /** Body: paragraphs, evidence, proposal. */
  children?: React.ReactNode
  /** Basis line ("confirmed · source"). */
  basis?: React.ReactNode
  /** Action buttons row. */
  actions?: React.ReactNode
  /** The question the decision actions answer; drawn directly above them. */
  decisionQuestion?: React.ReactNode
  /** Answers to a decision, a block of their own above the fixed actions. */
  decisionActions?: React.ReactNode
  /** Quiet follow-up line. */
  footnote?: React.ReactNode
  /** Collapsible sources. */
  sources?: React.ReactNode
  /** Warm surface for items that need the user. */
  tone?: 'default' | 'attention'
  /** Calm card reading scale, shared across desktop and phone. */
  typography?: 'default' | 'compact'
  /** Compact brief with header actions, a shared desktop baseline and a wrapping action row. */
  layout?: 'brief'
  /** Inside a sheet: no card chrome, the action row sticks to the bottom of the scroller. */
  flat?: boolean
  /** An open card that can be folded: the whole top band (mark, kicker, chip) becomes the fold button. */
  onToggle?: () => void
  /** Accessible name of the fold button. */
  toggleLabel?: string
}

/** One entry of the Today page: who/what it is about, what SARA found, what it proposes. */
export const ItemCard = React.forwardRef<HTMLElement, ItemCardProps>(function ItemCard(
  { lead, kicker, meta, title, children, basis, actions, decisionQuestion, decisionActions, footnote, sources, tone = 'default', typography = 'default', layout, flat = false, onToggle, toggleLabel, className, 'data-testid': testId },
  ref
) {
  const titleInHeader = layout === 'brief' && !kicker
  const questionId = React.useId()
  return (
    <article
      ref={ref}
      data-testid={testId}
      data-tone={tone}
      data-typography={typography}
      data-layout={layout}
      data-flat={flat || undefined}
      className={cn(styles.root, tone === 'attention' && styles.attention, className)}
    >
      {onToggle ? (
        <button type="button" className={styles.toggle} aria-expanded="true" aria-label={toggleLabel} onClick={onToggle} />
      ) : null}
      {lead ? <div className={styles.lead}>{lead}</div> : null}
      <div className={styles.main}>
        <header className={styles.header}>
          {titleInHeader ? <h3 className={styles.title}>{title}</h3> : <span className={styles.kicker}>{kicker}</span>}
          {meta || onToggle ? (
            <span className={styles.meta}>
              {meta}
              {onToggle ? <SaraIcon name="action.expand" size="sm" decorative className={styles.fold} /> : null}
            </span>
          ) : null}
        </header>
        {!titleInHeader ? <h3 className={styles.title}>{title}</h3> : null}
        {children ? <div className={styles.body}>{children}</div> : null}
        {basis ? <p className={styles.basis}>{basis}</p> : null}
        {decisionActions ? (
          <div className={styles.decision} role="group" aria-labelledby={decisionQuestion ? questionId : undefined}>
            {decisionQuestion ? <p id={questionId} className={styles.decisionQuestion}>{decisionQuestion}</p> : null}
            <div className={styles.decisionActions}>{decisionActions}</div>
          </div>
        ) : null}
        {actions ? <div className={styles.actions} data-after-decision={decisionActions ? '' : undefined}>{actions}</div> : null}
        {footnote ? <p className={styles.footnote}>{footnote}</p> : null}
        {sources ? <div className={styles.sources}>{sources}</div> : null}
      </div>
    </article>
  )
})
