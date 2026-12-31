import type { BOARD_OPTION_COLOR_CHOICES } from '@/features/tasks/panes/detail/BoardFieldPropertyValue'

/** The dot of each option colour in the palette: the mixes behind the option chips (PropertyRow.module.css). */
export const BOARD_OPTION_SWATCHES: Record<
  (typeof BOARD_OPTION_COLOR_CHOICES)[number]['id'],
  string
> = {
  default: 'hsl(var(--sara-color-action-primary))',
  grey: 'hsl(var(--sara-color-text-secondary))',
  brown:
    'color-mix(in srgb, hsl(var(--sara-color-status-warning-text)) 72%, hsl(var(--sara-color-text-secondary)))',
  orange: 'hsl(var(--sara-color-status-warning-text))',
  yellow:
    'color-mix(in hsl, hsl(var(--sara-color-status-warning-solid)) 65%, hsl(var(--sara-color-status-warning-text)))',
  green:
    'color-mix(in hsl, hsl(var(--sara-color-status-success-text)) 75%, hsl(var(--sara-color-status-warning-text)))',
  blue:
    'color-mix(in hsl longer hue, hsl(var(--sara-color-status-info-text)) 70%, hsl(var(--sara-color-status-danger-text)))',
  purple:
    'color-mix(in hsl longer hue, hsl(var(--sara-color-status-info-text)) 50%, hsl(var(--sara-color-status-danger-text)))',
  pink:
    'color-mix(in hsl longer hue, hsl(var(--sara-color-status-info-text)) 30%, hsl(var(--sara-color-status-danger-text)))',
  red: 'hsl(var(--sara-color-status-danger-text))',
}
