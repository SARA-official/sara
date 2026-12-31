'use client'

import Link from 'next/link'
import { useTranslations } from 'next-intl'
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Button,
  Skeleton,
  type IconName,
} from '@/design-system'

interface ReviewCenterStateProps {
  icon?: IconName
  title: string
  description: string
  tone?: 'neutral' | 'warning' | 'danger'
  busy?: boolean
  onRetry?: () => void
  actionLabel?: string
  backHref?: string
  backLabel?: string
  className?: string
}

export function ReviewCenterState({
  icon = 'status.warning',
  title,
  description,
  tone = 'neutral',
  busy = false,
  onRetry,
  actionLabel = 'Retry',
  backHref,
  backLabel = 'Return to workspace',
  className,
}: ReviewCenterStateProps) {
  const t = useTranslations('settings.reviewCenter')
  if (busy) {
    return (
      <div className={className} role="status" aria-live="polite" aria-busy="true">
        <span className="sr-only">
          {title}. {description}
        </span>
        <div className="grid gap-sara-3" aria-hidden="true">
          <Skeleton size="md" className="max-w-xs" />
          <Skeleton size="sm" className="max-w-2xl" />
          <Skeleton size="lg" />
          <Skeleton size="lg" />
        </div>
      </div>
    )
  }

  return (
    <Alert
      tone={tone}
      icon={icon}
      role={tone === 'neutral' ? 'status' : 'alert'}
      aria-live="polite"
      className={className}
    >
      <AlertTitle>
        <h1>{title}</h1>
      </AlertTitle>
      <AlertDescription>{description}</AlertDescription>
      {onRetry || backHref ? (
        <div className="mt-sara-3 flex flex-wrap gap-sara-2">
          {onRetry ? (
            <Button variant="neutral" size="sm" leadingIcon="action.refresh" onClick={onRetry}>
              {actionLabel === 'Retry' ? t('actions.retry') : actionLabel}
            </Button>
          ) : null}
          {backHref ? (
            <Button asChild variant="ghost" size="sm" leadingIcon="navigation.back">
              <Link href={backHref}>
                {backLabel === 'Return to workspace' ? t('actions.returnToWorkspace') : backLabel}
              </Link>
            </Button>
          ) : null}
        </div>
      ) : null}
    </Alert>
  )
}

export function ForbiddenReviewCenterState({ admin = false }: { admin?: boolean }) {
  const t = useTranslations('settings.reviewCenter')
  return (
    <ReviewCenterState
      icon="action.lock"
      title={admin ? t('forbidden.platformTitle') : t('states.unavailableTitle')}
      description={admin ? t('forbidden.platformDescription') : t('forbidden.workspaceDescription')}
      tone="warning"
      backHref="/"
    />
  )
}
