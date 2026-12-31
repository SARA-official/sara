import * as React from 'react'

import { SaraIcon, type IconName } from '../../icons'
import type { BasePrimitiveProps } from '../../primitives/_contract'
import { cn } from '../../utilities/cn'

import styles from './PhoneFooterAction.module.css'

export interface PhoneFooterActionProps
  extends BasePrimitiveProps, Omit<React.HTMLAttributes<HTMLElement>, 'children' | 'className'> {
  icon: IconName
  /** Accessible name; the cell shows no text. */
  label: string
  /** `primary`: the one main action of the bar, on the accent disc. */
  emphasis?: 'default' | 'primary'
  /** Count at the top end of the glyph. Say it in `label` too: the mark itself is decorative. */
  badge?: number | string
  disabled?: boolean
  href?: string
  /** Link component for `href`, for example Next's `Link`. Default `a`. */
  as?: React.ElementType
}

/** One 44 px cell of the phone footer pill (`PhoneFooter`, `AppFooter`), a button or a link. */
export const PhoneFooterAction = React.forwardRef<HTMLElement, PhoneFooterActionProps>(function PhoneFooterAction(
  { icon, label, emphasis = 'default', badge, disabled = false, href, as: LinkComponent = 'a', className, ...props },
  ref
) {
  const glyph = <SaraIcon decorative name={icon} size="toolbar" />
  const hasBadge = badge !== undefined && badge !== 0 && badge !== ''
  const content =
    emphasis === 'primary' ? (
      <span className={styles.disc}>{glyph}</span>
    ) : (
      <span className={styles.glyph}>
        {glyph}
        {hasBadge ? (
          <span aria-hidden="true" className={styles.badge}>
            {badge}
          </span>
        ) : null}
      </span>
    )
  const shared = { ...props, 'aria-label': label, className: cn(styles.root, className) }
  if (href !== undefined && !disabled) {
    return (
      <LinkComponent {...shared} ref={ref} href={href}>
        {content}
      </LinkComponent>
    )
  }
  return (
    <button {...shared} ref={ref as React.Ref<HTMLButtonElement>} type="button" disabled={disabled}>
      {content}
    </button>
  )
})
