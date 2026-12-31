import * as React from 'react'

import { SaraIcon, type IconName } from '../../icons'
import { cn } from '../../utilities/cn'
import type { BasePrimitiveProps } from '../../primitives/_contract'

import styles from './PanelCard.module.css'

export interface PanelCardProps
  extends BasePrimitiveProps, Omit<React.HTMLAttributes<HTMLElement>, 'title' | 'className'> {
  title: React.ReactNode
  /** Heading level of the title. Use `h3` when the card sits under a section heading, `h5` for a card inside a card. Default `h2`. */
  as?: 'h2' | 'h3' | 'h4' | 'h5'
  /** Id of the heading, for `aria-labelledby`. */
  titleId?: string
  /** One or two quiet lines under the title. */
  description?: React.ReactNode
  /** Leading glyph of the title. */
  icon?: IconName
  /** Quiet text or count at the end of the title line. */
  aside?: React.ReactNode
  /** Buttons, a switch or a badge at the end of the title line; they wrap below the title when space is short. */
  actions?: React.ReactNode
  /** Leave it out for a card that only has a header (a setting with one switch). */
  children?: React.ReactNode
  /** Link or button under the content. */
  footer?: React.ReactNode
  /** `inset` tints the card for a group that holds white cards of its own. */
  tone?: 'surface' | 'inset'
  /** Rows run edge to edge under a hairline: the body has no padding and no gap. The header keeps its inset. */
  flush?: boolean
  /** `lg`: a section of a page (settings, operations): 16 px title and 16 px padding. Default is the side panel size. */
  size?: 'md' | 'lg'
}

/** A titled block: side panel groups, settings cards, dashboard panels. */
export const PanelCard = React.forwardRef<HTMLElement, PanelCardProps>(function PanelCard(
  {
    title,
    as: Heading = 'h2',
    titleId,
    description,
    icon,
    aside,
    actions,
    children,
    footer,
    tone = 'surface',
    flush = false,
    size = 'md',
    className,
    ...props
  },
  ref
) {
  const heading = (
    <Heading id={titleId} className={cn(styles.title, icon && styles.titleWithIcon)}>
      {icon ? (
        <span className={styles.icon}>
          <SaraIcon name={icon} size="md" decorative />
        </span>
      ) : null}
      {icon ? <span className={styles.titleText}>{title}</span> : title}
    </Heading>
  )
  return (
    <section {...props} ref={ref} data-tone={tone} data-size={size === 'lg' ? 'lg' : undefined} data-flush={flush || undefined} className={cn(styles.root, className)}>
      <header className={cn(styles.header, actions ? styles.headerWithActions : undefined)}>
        {description ? (
          <div className={styles.lead}>
            {heading}
            <div className={styles.description}>{description}</div>
          </div>
        ) : (
          heading
        )}
        {aside ? <span className={styles.aside}>{aside}</span> : null}
        {actions ? <div className={styles.actions}>{actions}</div> : null}
      </header>
      {children !== undefined && children !== null && children !== false ? (
        <div className={styles.body}>{children}</div>
      ) : null}
      {footer ? <footer className={styles.footer}>{footer}</footer> : null}
    </section>
  )
})
