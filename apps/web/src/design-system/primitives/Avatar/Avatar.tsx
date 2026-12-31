'use client'

import * as AvatarPrimitive from '@radix-ui/react-avatar'
import { cva, type VariantProps } from 'class-variance-authority'
import * as React from 'react'

import { SaraIcon } from '../../icons/SaraIcon'
import { cn } from '../../utilities/cn'
import type { BasePrimitiveProps, PrimitiveSize, PrimitiveVariant } from '../_contract'

import styles from './Avatar.module.css'

const avatarVariants = cva(styles.root, {
  variants: {
    variant: {
      primary: styles.primary,
      secondary: styles.secondary,
      ghost: styles.ghost,
      danger: styles.danger,
    } satisfies Record<PrimitiveVariant, string>,
    size: {
      '2xs': styles.xxs,
      compact: styles.compact,
      chat: styles.chat,
      xs: styles.xs,
      sm: styles.sm,
      md: styles.md,
      lg: styles.lg,
      xl: styles.xl,
      disc: styles.disc,
      stage: styles.stage,
    } satisfies Record<PrimitiveSize | '2xs' | 'compact' | 'chat' | 'xl' | 'disc' | 'stage', string>,
  },
  defaultVariants: { variant: 'secondary', size: 'md' },
})

type AvatarIdentity =
  | { decorative: true; name?: string; label?: never }
  | { decorative?: false; name: string; label?: string }
  | { decorative?: false; name?: string; label: string }

export type AvatarProps = BasePrimitiveProps &
  Omit<React.ComponentPropsWithoutRef<typeof AvatarPrimitive.Root>, 'children'> &
  VariantProps<typeof avatarVariants> &
  AvatarIdentity & {
    src?: string
    /** `square` is the mark of a company; people stay round. */
    shape?: 'round' | 'square'
    /** Initials from the backend, when the first letters of `name` are not the right ones (an address as name). */
    initials?: string
    /** `lazy`: only pictures near the screen are read (a list of hundreds). The initials stay until it is decoded. */
    loading?: 'eager' | 'lazy'
  }

function initialsFor(name: string | undefined): string {
  if (!name?.trim()) return ''
  return name
    .trim()
    .split(/\s+/)
    .slice(0, 2)
    .map((part) => part[0]?.toLocaleUpperCase())
    .join('')
}

export const Avatar = React.forwardRef<React.ElementRef<typeof AvatarPrimitive.Root>, AvatarProps>(
  (
    {
      src,
      name,
      label,
      decorative = false,
      variant = 'secondary',
      size = 'md',
      shape = 'round',
      initials: suppliedInitials,
      loading = 'eager',
      className,
      ...props
    },
    ref
  ) => {
    const [imageFailed, setImageFailed] = React.useState(false)
    React.useEffect(() => setImageFailed(false), [src])
    const [lazyLoaded, setLazyLoaded] = React.useState(false)
    React.useEffect(() => setLazyLoaded(false), [src])
    const initials = suppliedInitials?.trim() || initialsFor(name)
    const accessibleLabel = label?.trim() || name?.trim() || undefined
    if (!decorative && !accessibleLabel && process.env.NODE_ENV !== 'production') {
      console.warn('[Avatar] A non-decorative avatar requires a name or localized label.')
    }

    return (
      <AvatarPrimitive.Root
        {...props}
        // Radix keeps its loading status in the Root; when the image unmounts (src -> undefined)
        // the status stays 'loaded' and hides the initials fallback. Remount per src.
        key={src ?? ''}
        ref={ref}
        role={decorative ? undefined : 'img'}
        aria-label={decorative ? undefined : accessibleLabel}
        aria-hidden={decorative || undefined}
        data-shape={shape === 'square' ? 'square' : undefined}
        data-image-failed={imageFailed || undefined}
        className={cn(avatarVariants({ variant, size }), className)}
      >
        <AvatarPrimitive.Fallback key="fallback" className={styles.fallback} aria-hidden="true">
          {initials || <SaraIcon name="entity.contact" size="md" decorative />}
        </AvatarPrimitive.Fallback>
        {src && loading === 'lazy' && !imageFailed ? (
          <img
            key="lazy-image"
            src={src}
            alt=""
            loading="lazy"
            decoding="async"
            className={styles.image}
            data-pending={lazyLoaded ? undefined : true}
            onLoad={(event) => {
              // A 1 px answer is a "no picture" placeholder of the source, not a portrait.
              if (event.currentTarget.naturalWidth <= 1) setImageFailed(true)
              else setLazyLoaded(true)
            }}
            onError={() => setImageFailed(true)}
          />
        ) : src && loading !== 'lazy' ? (
          <AvatarPrimitive.Image
            key="image"
            src={src}
            alt=""
            className={styles.image}
            onLoadingStatusChange={(status) => setImageFailed(status === 'error')}
          />
        ) : null}
      </AvatarPrimitive.Root>
    )
  }
)
Avatar.displayName = 'Avatar'

export { avatarVariants }
