import type { CSSProperties } from 'react'
import styles from './SaraLogo.module.css'

export type SaraLogoProps = {
  size?: 'xs' | 'sm' | 'md' | 'lg' | 'xl'
  /** The surface behind the mark, independently of the surrounding page theme. */
  surface?: 'auto' | 'light' | 'dark'
} & ({ decorative: true; label?: never } | { decorative?: false; label: string })

// Keep the URLs private. CSS picks the visible ink before hydration and only requests that file.
const inks = {
  '--sara-mark-dark': 'url("/brand/sara-mark-dark.svg")',
  '--sara-mark-light': 'url("/brand/sara-mark-light.svg")',
} as CSSProperties

export function SaraLogo({ size = 'md', surface = 'auto', decorative, label }: SaraLogoProps) {
  return (
    <span
      className={styles.mark}
      style={inks}
      data-size={size}
      data-surface={surface}
      aria-hidden={decorative || undefined}
      role={decorative ? undefined : 'img'}
      aria-label={decorative ? undefined : label}
    />
  )
}
