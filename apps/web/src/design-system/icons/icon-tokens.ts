import type { IconSize } from './icon-types'

export const iconSizeTokens = {
  xs: 'var(--sara-icon-size-xs)',
  sm: 'var(--sara-icon-size-sm)',
  md: 'var(--sara-icon-size-md)',
  lg: 'var(--sara-icon-size-lg)',
  toolbar: 'var(--sara-icon-size-toolbar)',
  xl: 'var(--sara-icon-size-xl)',
} as const satisfies Record<IconSize, string>

export function resolveIconSize(size: unknown): IconSize {
  return typeof size === 'string' && Object.prototype.hasOwnProperty.call(iconSizeTokens, size)
    ? (size as IconSize)
    : 'md'
}
