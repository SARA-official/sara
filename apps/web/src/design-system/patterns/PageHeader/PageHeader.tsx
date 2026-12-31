import * as React from 'react'

import { cn } from '../../utilities/cn'
import type { BasePrimitiveProps } from '../../primitives/_contract'

import styles from './PageHeader.module.css'

export interface PageHeaderProps extends BasePrimitiveProps {
  /** The page title, already translated. */
  title: React.ReactNode
  /** One calm line under the title, already translated. */
  description?: React.ReactNode
  /** Page level actions (buttons), shown at the right edge on desktop and below the title on phone. */
  actions?: React.ReactNode
  /**
   * Optional back control placed before the title. Pass a canonical `Button` (iconOnly, `navigation.back`)
   * or a link; it needs its own accessible name. The pattern never imports routing.
   */
  back?: React.ReactNode
  /** Mark of the record between `back` and the title: an `Avatar` (square for a company) or a logo. */
  leading?: React.ReactNode
  /** A `Badge` or an (i) right after the title. */
  titleAside?: React.ReactNode
  /**
   * `h1` is the route title and the focus target AppFrame moves to after navigation. Use `h2` only when the
   * header is shown inside a surface that already has an h1 (the gallery preview).
   */
  as?: 'h1' | 'h2'
  /** Set on the heading id so the surrounding region can reference it with aria-labelledby. */
  titleId?: string
}

export function PageHeader({
  title,
  description,
  actions,
  back,
  leading,
  titleAside,
  as: Heading = 'h1',
  titleId,
  className,
  'data-testid': testId,
}: PageHeaderProps) {
  const heading = (
    <Heading
      id={titleId}
      className={styles.title}
      data-sara-route-heading={Heading === 'h1' ? '' : undefined}
      tabIndex={Heading === 'h1' ? -1 : undefined}
    >
      {title}
    </Heading>
  )
  return (
    <header data-testid={testId} className={cn(styles.root, className)}>
      <div className={styles.lead}>
        {back ? <div className={styles.back}>{back}</div> : null}
        {leading ? <div className={styles.leading}>{leading}</div> : null}
        <div className={styles.text}>
          {titleAside ? (
            <div className={styles.titleLine}>
              {heading}
              <span className={styles.titleAside}>{titleAside}</span>
            </div>
          ) : (
            heading
          )}
          {description ? <p className={styles.description}>{description}</p> : null}
        </div>
      </div>
      {actions ? <div className={styles.actions}>{actions}</div> : null}
    </header>
  )
}
