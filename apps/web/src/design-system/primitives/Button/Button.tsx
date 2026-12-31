'use client'

import * as React from 'react'
import { Slot } from '@radix-ui/react-slot'
import { cva, type VariantProps } from 'class-variance-authority'

import { SaraIcon, type IconName } from '../../icons'
import { cn, useAccessibleName } from '../../utilities'
import type { BasePrimitiveProps, InteractiveStateProps } from '../_contract'
import styles from './Button.module.css'

const buttonVariants = cva(styles.button, {
  variants: {
    variant: {
      primary: styles.variantPrimary,
      secondary: styles.variantSecondary,
      neutral: styles.variantNeutral,
      ghost: styles.variantGhost,
      // A quiet filled ground without a frame: a lone secondary action, e.g. "More" under a list.
      soft: styles.variantSoft,
      danger: styles.variantDanger,
    },
    size: {
      '3xs': styles.sizeXxxs,
      '2xs': styles.sizeXxs,
      xs: styles.sizeXs,
      compact: styles.sizeCompact,
      sm: styles.sizeSm,
      md: styles.sizeMd,
      lg: styles.sizeLg,
      // 56 px, only for the one floating action of a phone page: use `FloatingAction`, not this step.
      floating: styles.sizeFloating,
    },
  },
  defaultVariants: {
    variant: 'primary',
    size: 'md',
  },
})

type NativeButtonProps = Omit<
  React.ButtonHTMLAttributes<HTMLButtonElement>,
  'children' | 'className' | 'color' | 'disabled'
>

type ButtonVariant = NonNullable<VariantProps<typeof buttonVariants>['variant']>
/** Status tone for primary (filled), secondary (outline) and ghost buttons; colours come only from the status tokens. */
export type ButtonTone = 'success' | 'amber' | 'alert' | 'ink' | 'accent' | 'muted'
type ButtonSize = NonNullable<VariantProps<typeof buttonVariants>['size']>

interface ButtonCommonProps
  extends
    BasePrimitiveProps,
    Pick<InteractiveStateProps, 'disabled' | 'loading'>,
    NativeButtonProps {
  variant?: ButtonVariant
  size?: ButtonSize
  /** Keeps a full-height button compact horizontally in a dense action row. `block`: two lines at `md` stay 44 px high. */
  compactPadding?: boolean | 'block'
  /** `iconOnly`: the glyph is filled instead of outlined, for a play mark on a coloured disc. */
  iconFilled?: boolean
  /**
   * `accent` belongs to `appearance="link"`: the teal text action of a card head or a row ("Edit", "Show all").
   * `muted` is for `neutral` and `ghost`: quieter at rest (a toggle chip that is off, the info glyph), hover, open and
   * pressed look as without it.
   */
  tone?: ButtonTone
  /**
   * `link` turns a ghost button into a quiet inline link: muted, body-small, regular weight, one line.
   * It is for secondary toggles inside a row (for example Cc / Bcc); only valid with `variant="ghost"`.
   * `quiet` is the same look with no fill at all (not even on hover or press); hover only strengthens the
   * weight of a plain-text label, and the width of the stronger weight is reserved so nothing moves.
   * With `iconOnly` and `aria-pressed`, it renders a frameless toggle with an xs glyph that fills when pressed.
   * `title` (ghost only) is the name of a row or lane that opens it: body text, no box and no inset, start aligned,
   * wraps over as many lines as it needs, link colour on hover.
   * `toolbar` (2026-12-03, Boards v7) is the quiet toolbar button of a dense desktop bar: 30 px tall
   * (30 x 30 icon-only), 9 px side padding, 6 px gap, 8 px radius, 12.5 px regular text in the secondary
   * text colour, 14 px icons; hover, pressed (`aria-pressed`) and open (`aria-expanded`) paint the hover
   * fill. It ignores `size`. Touch keeps the invisible 44 px target. With `variant="neutral"` it is the bordered
   * toolbar button (v7 "Views" / "Today"): white, hairline default border, 12.5 px / 500 secondary text,
   * 9 px start and 7 px end padding (for a trailing chevron), no teal; hover and open strengthen the border.
   */
  appearance?: 'default' | 'link' | 'quiet' | 'toolbar' | 'title'
  /**
   * `stacked` sets the icon above a small label (3 to 5 equal actions of a phone bar). Default is one line.
   * `tile` (with `variant="ghost"`) is the same on a quiet filled ground, 64 px high (68 px on a phone) and as wide as
   * its cell: the few frequent actions at the top of a menu, side by side.
   */
  layout?: 'inline' | 'stacked' | 'tile'
  /** Stands in one row with a field: `sm` is 32 px for a mouse and 44 px on touch, exactly like the field. */
  besideField?: boolean
  /**
   * `always` keeps the invisible 44 px reach for a mouse on a wide screen too, without the cap towards neighbours. For a
   * small button that stands alone. Default: only on touch and on a phone width.
   */
  hitArea?: 'touch' | 'always'
  /** Removes inline insets for text-edge alignment; only applies to ghost links. */
  flush?: boolean
  /** `pill` rounds the button fully (chips). Default keeps the standard radius. */
  shape?: 'default' | 'pill'
  /**
   * `start` makes the button fill its row and sets the label at the start edge, a trailing icon at the end
   * edge (a selectable list row, for example a sort option with a check mark). Default centres the content.
   */
  align?: 'center' | 'start'
  /**
   * `dimmed` shows a disabled button as its normal look at half strength (a Send button that waits for
   * input) instead of the dashed muted look. Default is the dashed muted look.
   */
  disabledLook?: 'default' | 'dimmed'
  /**
   * Why the action is not possible right now. The button looks disabled and does nothing, but keeps its place in the
   * tab order and says the reason (tooltip and description), which `disabled` cannot. To answer the tap yourself (a
   * toast), pass `aria-disabled` instead: same look, `onClick` still runs.
   */
  disabledReason?: string
  /**
   * The label leaves the picture where the bar is narrow (window bar under 580 px, viewport under 768 px): the button
   * becomes a square with its `leadingIcon`, the name stays for assistive technology. Needs `leadingIcon`.
   */
  foldLabel?: boolean
}

interface TextButtonProps {
  asChild?: false
  children: React.ReactNode
  iconOnly?: false
  icon?: never
  avatar?: never
  leadingIcon?: IconName
  trailingIcon?: IconName
  /** An avatar (use `<Avatar size="2xs" decorative />`) placed inline before the label, centred, one gap wide. */
  leadingAvatar?: React.ReactNode
}

interface IconOnlyButtonProps {
  asChild?: false
  'aria-label': string
  children?: never
  icon: IconName
  avatar?: never
  iconOnly: true
  leadingIcon?: never
  trailingIcon?: never
  leadingAvatar?: never
}

/** A button that is only a portrait (SARA in the top bars): `<Avatar size="xs" decorative />` instead of a glyph. */
type AvatarOnlyButtonProps = Omit<IconOnlyButtonProps, 'icon' | 'avatar'> & {
  avatar: React.ReactNode
  icon?: never
}

interface SlottableElementProps {
  children?: React.ReactNode
  onClick?: React.MouseEventHandler<HTMLElement>
}

interface AsChildButtonProps {
  asChild: true
  children: React.ReactElement<SlottableElementProps>
  iconOnly?: false
  icon?: never
  avatar?: never
  leadingIcon?: IconName
  trailingIcon?: IconName
  leadingAvatar?: never
}

/** An icon-only link: the single child is the empty link element; the Button draws the glyph into it. */
interface AsChildIconOnlyButtonProps {
  asChild: true
  'aria-label': string
  children: React.ReactElement<SlottableElementProps>
  icon: IconName
  avatar?: never
  iconOnly: true
  leadingIcon?: never
  trailingIcon?: never
  leadingAvatar?: never
}

export type ButtonProps = ButtonCommonProps &
  (TextButtonProps | IconOnlyButtonProps | AvatarOnlyButtonProps | AsChildButtonProps | AsChildIconOnlyButtonProps)

const toneClass: Record<ButtonTone, string> = {
  success: styles.toneSuccess,
  amber: styles.toneAmber,
  alert: styles.toneAlert,
  ink: styles.toneInk,
  accent: styles.toneAccent,
  muted: styles.toneMuted,
}

/** The icon scale has no 2xs / 3xs step (the smallest buttons use the xs glyph) and no compact step (the 30 px button uses the sm glyph). */
const iconSizeOf = (size: ButtonSize | undefined) =>
  size === 'floating' ? 'toolbar' : size === '2xs' || size === '3xs' ? 'xs' : size === 'compact' ? 'sm' : (size ?? 'md')

export const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  {
    align,
    appearance,
    'aria-describedby': ariaDescribedBy,
    'aria-disabled': ariaDisabled,
    'aria-label': ariaLabel,
    asChild = false,
    besideField = false,
    children,
    className,
    compactPadding,
    iconFilled = false,
    disabled = false,
    disabledLook,
    disabledReason,
    flush = false,
    foldLabel = false,
    hitArea,
    avatar,
    icon,
    iconOnly = false,
    layout,
    leadingAvatar,
    leadingIcon,
    loading = false,
    onClick,
    shape,
    size,
    tone,
    trailingIcon,
    type,
    variant: requestedVariant,
    ...props
  },
  ref
) {
  const reasonId = React.useId()
  const hasReason = Boolean(disabledReason) && !disabled && !loading
  const softDisabled = !disabled && !loading && (hasReason || ariaDisabled === true || ariaDisabled === 'true')
  const blocked = disabled || loading || hasReason
  const visualState = loading ? 'loading' : disabled || softDisabled ? 'disabled' : 'idle'
  const accessibleName = useAccessibleName({
    ariaLabel,
    label: iconOnly ? undefined : 'visible-content',
    context: 'Button icon-only mode',
  })
  const Component = asChild ? Slot : 'button'

  const handleClick = (event: React.MouseEvent<HTMLButtonElement>) => {
    if (blocked) {
      event.preventDefault()
      event.stopPropagation()
      return
    }
    onClick?.(event)
  }

  const pressed = props['aria-pressed']
  const quietIconToggle = appearance === 'quiet' && iconOnly && pressed !== undefined
  const variant = quietIconToggle ? 'ghost' : requestedVariant
  const toolbar = appearance === 'toolbar' && (variant === 'ghost' || variant === 'neutral')
  const glyphSize =
    layout === 'stacked' || layout === 'tile' ? 'lg' : quietIconToggle ? 'xs' : toolbar ? 'sm' : iconSizeOf(size)

  const renderContent = (labelContent: React.ReactNode) => (
    <span className={styles.content} data-loading={loading || undefined}>
      {iconOnly && avatar ? (
        avatar
      ) : iconOnly && icon ? (
        <SaraIcon
          name={icon}
          size={glyphSize}
          decorative
          filled={iconFilled || (quietIconToggle && (pressed === true || pressed === 'true'))}
        />
      ) : (
        <>
          {leadingAvatar ?? null}
          {leadingIcon ? <SaraIcon name={leadingIcon} size={glyphSize} decorative /> : null}
          <span
            className={styles.label}
            data-text={
              appearance === 'quiet' && typeof labelContent === 'string' ? labelContent : undefined
            }
          >
            {labelContent}
          </span>
          {trailingIcon ? <SaraIcon name={trailingIcon} size={glyphSize} decorative /> : null}
        </>
      )}
    </span>
  )
  const reason = hasReason ? (
    // `hidden` keeps the reason out of the name; aria-describedby still reads it.
    <span id={reasonId} hidden>
      {disabledReason}
    </span>
  ) : null
  const loadingIndicator = loading ? (
    <span
      className={styles.spinner}
      data-state-indicator="loading"
      data-state-shape="loading:spinner"
    >
      <SaraIcon name="status.running" size={glyphSize} decorative />
    </span>
  ) : null
  const composedChildren =
    asChild && React.isValidElement<SlottableElementProps>(children) ? (
      React.cloneElement(
        children,
        {
          onClick: (event) => {
            if (blocked) {
              event.preventDefault()
              event.stopPropagation()
              return
            }
            children.props.onClick?.(event)
          },
        },
        <>
          {renderContent(children.props.children)}
          {loadingIndicator}
          {reason}
        </>
      )
    ) : (
      <>
        {renderContent(children)}
        {loadingIndicator}
        {reason}
      </>
    )

  return (
    <Component
      {...props}
      aria-busy={loading || undefined}
      aria-describedby={[ariaDescribedBy, hasReason ? reasonId : undefined].filter(Boolean).join(' ') || undefined}
      aria-disabled={(asChild && blocked) || softDisabled ? true : undefined}
      aria-label={iconOnly ? accessibleName : ariaLabel}
      className={cn(
        buttonVariants({ variant, size }),
        iconOnly && styles.iconOnly,
        tone && toneClass[tone],
        className
      )}
      data-disabled-look={disabledLook === 'dimmed' ? 'dimmed' : undefined}
      data-shape={shape === 'pill' ? 'pill' : undefined}
      data-fold-label={foldLabel && leadingIcon ? true : undefined}
      data-beside-field={besideField || undefined}
      data-drag-handle={iconOnly && icon === 'action.drag' ? true : undefined}
      data-hit-area={hitArea === 'always' ? 'always' : undefined}
      data-layout={(layout === 'stacked' || layout === 'tile') && !iconOnly ? layout : undefined}
      data-align={align === 'start' ? 'start' : undefined}
      data-appearance={
        toolbar
          ? 'toolbar'
          : (appearance === 'link' || appearance === 'quiet' || appearance === 'title') && variant === 'ghost'
            ? appearance
            : undefined
      }
      data-flush={flush && variant === 'ghost' && appearance === 'link' ? true : undefined}
      data-loading={loading || undefined}
      data-compact-padding={iconOnly || !compactPadding ? undefined : compactPadding === 'block' ? 'block' : true}
      data-tone={tone || undefined}
      data-state={visualState}
      disabled={asChild ? undefined : disabled || loading}
      title={props.title ?? (hasReason ? disabledReason : undefined)}
      onClick={handleClick}
      ref={ref}
      type={asChild ? undefined : (type ?? 'button')}
    >
      {composedChildren}
    </Component>
  )
})

export { buttonVariants }
