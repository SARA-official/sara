import { Button, EmptyState } from '@/design-system'

interface ActionableEmptyStateProps {
  title: string
  description: string
  ctaLabel?: string
  onCta?: () => void
  secondaryCtaLabel?: string
  onSecondaryCta?: () => void
  /** Placement only. */
  className?: string
}

export function ActionableEmptyState({
  title,
  description,
  ctaLabel,
  onCta,
  secondaryCtaLabel,
  onSecondaryCta,
  className,
}: ActionableEmptyStateProps) {
  const primary =
    ctaLabel && onCta ? (
      <Button size="sm" onClick={onCta}>
        {ctaLabel}
      </Button>
    ) : null
  const secondary =
    secondaryCtaLabel && onSecondaryCta ? (
      <Button size="sm" variant="secondary" onClick={onSecondaryCta}>
        {secondaryCtaLabel}
      </Button>
    ) : null

  return (
    <EmptyState
      state="empty"
      density="compact"
      className={className}
      title={title}
      description={description}
      action={
        primary || secondary ? (
          <>
            {primary}
            {secondary}
          </>
        ) : undefined
      }
    />
  )
}
