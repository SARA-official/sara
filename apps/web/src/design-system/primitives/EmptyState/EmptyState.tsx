import * as React from 'react'

import { SaraIcon } from '../../icons/SaraIcon'
import type { IconName } from '../../icons/icon-types'
import { cn } from '../../utilities/cn'
import type { BasePrimitiveProps } from '../_contract'

import styles from './EmptyState.module.css'

export type EmptyStateKind = 'loading' | 'empty' | 'forbidden' | 'partial' | 'failure'

interface EmptyStateBaseProps
  extends BasePrimitiveProps, Omit<React.HTMLAttributes<HTMLDivElement>, 'title'> {
  title: React.ReactNode
  description: React.ReactNode
  action?: React.ReactNode
  icon?: IconName
  /** Centered first-use layout for empty collections. */
  presentation?: 'panel' | 'first-use'
  /** `compact` for a card or a list section: small glyph beside the text, small paddings. */
  density?: 'default' | 'compact'
}

interface LoadingEmptyStateProps extends EmptyStateBaseProps {
  state: 'loading'
  missing?: never
  errorCode?: never
}

interface EmptyEmptyStateProps extends EmptyStateBaseProps {
  state: 'empty' | 'forbidden'
  missing?: never
  errorCode?: never
}

interface PartialEmptyStateProps extends EmptyStateBaseProps {
  state: 'partial'
  /** Localized copy identifying exactly what is missing. */
  missing: React.ReactNode
  errorCode?: never
}

interface FailureEmptyStateProps extends EmptyStateBaseProps {
  state: 'failure'
  missing?: never
  /** Stable, language-neutral support code. */
  errorCode: string
}

export type EmptyStateProps =
  | LoadingEmptyStateProps
  | EmptyEmptyStateProps
  | PartialEmptyStateProps
  | FailureEmptyStateProps

const stateIcon: Record<EmptyStateKind, IconName> = {
  loading: 'status.running',
  empty: 'entity.file',
  forbidden: 'status.blocked',
  partial: 'status.warning',
  failure: 'status.failed',
}

const stateShape: Record<EmptyStateKind, string> = {
  loading: 'spinner',
  empty: 'circle',
  forbidden: 'octagon',
  partial: 'triangle',
  failure: 'diamond',
}

export const EmptyState = React.forwardRef<HTMLDivElement, EmptyStateProps>(
  (
    {
      state,
      title,
      description,
      action,
      icon,
      presentation,
      density = 'default',
      className,
      missing,
      errorCode,
      ...props
    },
    ref
  ) => {
    const liveProps =
      state === 'failure'
        ? ({ role: 'alert', 'aria-live': 'assertive' } as const)
        : ({ role: 'status', 'aria-live': 'polite' } as const)

    return (
      <div
        {...props}
        {...liveProps}
        ref={ref}
        aria-busy={state === 'loading' || undefined}
        data-state={state}
        data-presentation={presentation}
        data-density={density === 'compact' ? 'compact' : undefined}
        className={cn(styles.root, styles[state], className)}
      >
        <span
          className={styles.icon}
          data-state-shape={`${state}:${stateShape[state]}`}
          aria-hidden="true"
        >
          <SaraIcon name={icon ?? stateIcon[state]} size={density === 'compact' ? 'md' : 'xl'} decorative />
        </span>
        <div className={styles.copy}>
          <h3 className={styles.title}>{title}</h3>
          <div className={styles.description}>{description}</div>
          {state === 'partial' ? <div className={styles.detail}>{missing}</div> : null}
          {state === 'failure' ? <code className={styles.code}>{errorCode}</code> : null}
        </div>
        {action ? <div className={styles.action}>{action}</div> : null}
      </div>
    )
  }
)
EmptyState.displayName = 'EmptyState'
