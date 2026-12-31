import { cn } from '../utilities/cn'
import { actionIconRegistry } from './icon-registry.actions'
import { editorIconRegistry } from './icon-registry.editor'
import { entityIconRegistry } from './icon-registry.entities'
import { fieldIconRegistry } from './icon-registry.fields'
import { navigationIconRegistry } from './icon-registry.navigation'
import { statusIconRegistry } from './icon-registry.status'
import { iconSizeTokens, resolveIconSize } from './icon-tokens'
import type { IconName, SaraIconProps } from './icon-types'

const iconRegistry = {
  ...entityIconRegistry,
  ...actionIconRegistry,
  ...fieldIconRegistry,
  ...statusIconRegistry,
  ...navigationIconRegistry,
  ...editorIconRegistry,
} as const satisfies Readonly<Record<IconName, (typeof entityIconRegistry)['entity.contact']>>

function warnDevelopment(message: string): void {
  if (process.env.NODE_ENV !== 'production') console.warn(message)
}

export function SaraIcon({ name, size = 'md', className, label, decorative, filled }: SaraIconProps) {
  const Icon = iconRegistry[name]

  if (!Icon) {
    warnDevelopment(`[SaraIcon] Unknown semantic icon name: ${String(name)}`)
    return null
  }

  const accessibleLabel = label?.trim() || undefined
  if (!decorative && !accessibleLabel) {
    warnDevelopment(
      `[SaraIcon] ${name} has unresolved accessibility intent; provide label or decorative.`
    )
  }

  const resolvedSize = resolveIconSize(size)
  const accessibilityProps = decorative
    ? ({ 'aria-hidden': true } as const)
    : accessibleLabel
      ? ({ role: 'img', 'aria-label': accessibleLabel } as const)
      : {}

  // CSS custom properties are not valid values for the SVG `width`/`height`
  // presentation attributes (lucide-react sets them from `size`), so the
  // token is applied via `style` instead — inline style wins over the
  // numeric default attribute and keeps the rendered size identical.
  return (
    <Icon
      {...accessibilityProps}
      aria-label={accessibleLabel}
      color="currentColor"
      fill={filled ? 'currentColor' : 'none'}
      data-filled={filled || undefined}
      strokeWidth={2}
      className={cn('sara-icon', className)}
      style={{ width: iconSizeTokens[resolvedSize], height: iconSizeTokens[resolvedSize] }}
    />
  )
}
