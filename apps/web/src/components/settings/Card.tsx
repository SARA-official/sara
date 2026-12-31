import type { ReactNode } from 'react'
import type { LucideIcon } from 'lucide-react'

import {
  Card as CanonicalCard,
  InfoPopover,
  SaraIcon,
  cn,
  type IconName,
} from '@/design-system'

import styles from './Card.module.css'

interface CardProps {
  title?: string
  /** A name of the icon registry. Pages that still hand over a vendor glyph keep working. */
  icon?: IconName | LucideIcon
  children: ReactNode
  /** Placement in the host only (order, column span, margin). */
  className?: string
  id?: string
  helpTitle?: string
  helpBody?: string
}

/** Titled section card of the settings and operations pages: a thin wrapper on the canonical Card. */
export function Card({
  title,
  icon: Icon,
  children,
  className,
  id,
  helpTitle,
  helpBody,
}: CardProps) {
  return (
    <CanonicalCard id={id} className={cn(styles.host, className)}>
      <div className={styles.content}>
        {title ? (
          <div className={styles.header}>
            <h3 className={styles.title}>
              {typeof Icon === 'string' ? (
                <SaraIcon name={Icon} size="sm" decorative className={styles.icon} />
              ) : Icon ? (
                <Icon className={styles.icon} aria-hidden="true" />
              ) : null}
              <span className={styles.titleText}>{title}</span>
            </h3>
            {helpTitle && helpBody ? (
              <InfoPopover label={helpTitle}>
                <span className={styles.helpTitle}>{helpTitle}</span>
                <span className={styles.helpBody}>{helpBody}</span>
              </InfoPopover>
            ) : null}
          </div>
        ) : null}
        {children}
      </div>
    </CanonicalCard>
  )
}
