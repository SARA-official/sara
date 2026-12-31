import { cn } from '@/lib/utils'
import { hatColorKey } from './hat-colors'
import colors from './hat-colors.module.css'
import styles from './hats.module.css'

/** The colour mark of a hat, always beside its name. */
export function HatSwatch({
  color,
  size = 'sm',
}: {
  color: string | null | undefined
  size?: 'sm' | 'md'
}) {
  return (
    <span
      aria-hidden="true"
      className={cn(styles.swatch, colors.color, colors.fill)}
      data-hat-color={hatColorKey(color)}
      data-size={size}
    />
  )
}
