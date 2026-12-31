import { Avatar } from '../Avatar'
import { Button } from './Button'

const variants = ['primary', 'secondary', 'neutral', 'ghost', 'soft', 'danger'] as const
const sizes = ['xs', 'sm', 'md', 'lg'] as const
const tones = ['success', 'amber', 'alert'] as const
const toneVariants = ['primary', 'secondary', 'ghost'] as const

export interface ButtonPreviewProps {
  disabledLabel: string
  iconOnlyAccessibleName: string
  idleLabel: string
  loadingLabel: string
  thumbsUpLabel: string
  thumbsDownLabel: string
}

export function ButtonPreview({
  disabledLabel,
  iconOnlyAccessibleName,
  idleLabel,
  loadingLabel,
  thumbsUpLabel,
  thumbsDownLabel,
}: ButtonPreviewProps) {
  return (
    <div>
      <Button variant="neutral" size="lg" compactPadding>{idleLabel}</Button>
      {/* Decided 2026-12-04: ghost icon-only buttons (chevrons) never paint a fill: rest, expanded, pressed. */}
      <div data-preview="button-ghost-icon">
        <Button variant="ghost" iconOnly icon="action.expand" aria-label={iconOnlyAccessibleName} />
        <Button variant="ghost" iconOnly icon="navigation.chevronUp" aria-label={iconOnlyAccessibleName} aria-expanded />
        <Button variant="ghost" appearance="toolbar" iconOnly icon="navigation.chevronUp" aria-label={iconOnlyAccessibleName} />
        <Button variant="ghost" appearance="toolbar" iconOnly icon="navigation.chevronUp" aria-label={iconOnlyAccessibleName} aria-expanded />
        <Button variant="ghost" appearance="toolbar" iconOnly icon="navigation.chevronLeft" aria-label={iconOnlyAccessibleName} aria-pressed />
        <Button variant="ghost" size="sm" iconOnly icon="navigation.more" aria-label={iconOnlyAccessibleName} disabled />
      </div>
      <div data-preview="button-quiet-icon-toggle">
        <Button appearance="quiet" iconOnly icon="action.thumbsUp" aria-label={thumbsUpLabel} aria-pressed={false} />
        <Button appearance="quiet" iconOnly icon="action.thumbsDown" aria-label={thumbsDownLabel} aria-pressed />
      </div>
      <div data-preview="button-dense">
        <Button variant="ghost" appearance="toolbar" leadingIcon="action.filterList">
          {idleLabel}
        </Button>
        <Button variant="ghost" appearance="toolbar" leadingIcon="action.sort" aria-expanded>
          {idleLabel}
        </Button>
        <Button variant="ghost" appearance="toolbar" iconOnly icon="navigation.more" aria-label={iconOnlyAccessibleName} />
        <Button variant="neutral" appearance="toolbar" leadingIcon="action.structureGrouped" trailingIcon="action.expand">
          {idleLabel}
        </Button>
        <Button variant="neutral" size="3xs">
          {idleLabel}
        </Button>
        <Button variant="ghost" size="3xs" shape="pill" iconOnly icon="action.cancel" aria-label={iconOnlyAccessibleName} />
      </div>
      <div>
        <Button variant="neutral" shape="pill" size="xs" aria-pressed={false}>
          {idleLabel}
        </Button>
        <Button variant="neutral" shape="pill" size="xs" aria-pressed>
          {idleLabel}
        </Button>
        <Button variant="neutral" shape="pill" size="xs" tone="amber" aria-pressed>
          {idleLabel}
        </Button>
        <Button variant="neutral" shape="pill" size="2xs">
          {idleLabel}
        </Button>
        <Button variant="primary" tone="ink" shape="pill" size="compact" iconOnly icon="action.sendUp" aria-label={iconOnlyAccessibleName} />
        <Button variant="primary" tone="ink" shape="pill" size="compact" iconOnly icon="action.sendUp" aria-label={iconOnlyAccessibleName} disabled disabledLook="dimmed" />
        <Button variant="ghost" align="start" trailingIcon="action.approve">
          {idleLabel}
        </Button>
        <Button variant="ghost" appearance="link" flush size="lg">
          {idleLabel}
        </Button>
        <Button variant="ghost" appearance="link" flush size="xs" leadingIcon="action.expand" aria-expanded={false}>
          {idleLabel}
        </Button>
        <Button variant="ghost" appearance="quiet">
          {idleLabel}
        </Button>
        <Button variant="ghost" size="sm" disabled disabledLook="dimmed" leadingAvatar={<Avatar size="2xs" variant="primary" decorative />}>
          {disabledLabel}
        </Button>
        <Button variant="ghost" size="md" align="start" leadingIcon="navigation.inbox" disabled disabledLook="dimmed">
          {disabledLabel}
        </Button>
      </div>
      {variants.flatMap((variant) =>
        sizes.map((size) => (
          <div key={`${variant}-${size}`}>
            <Button variant={variant} size={size}>
              {idleLabel}
            </Button>
            <Button variant={variant} size={size} loading>
              {loadingLabel}
            </Button>
            <Button variant={variant} size={size} disabled>
              {disabledLabel}
            </Button>
            <Button
              variant={variant}
              size={size}
              iconOnly
              icon="action.create"
              aria-label={iconOnlyAccessibleName}
            />
          </div>
        ))
      )}
      {tones.flatMap((tone) =>
        toneVariants.map((variant) => (
          <div key={`tone-${tone}-${variant}`}>
            <Button variant={variant} tone={tone} size="md">
              {idleLabel}
            </Button>
            <Button variant={variant} tone={tone} size="md" iconOnly icon="action.approve" aria-label={iconOnlyAccessibleName} />
          </div>
        ))
      )}
    </div>
  )
}
