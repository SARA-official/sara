import type { ComponentPropsWithoutRef } from 'react'

export type BrandIconProps = ComponentPropsWithoutRef<'svg'>

export function GoogleBrandIcon(props: BrandIconProps) {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" {...props}>
      <path fill="none" d="M0 0h24v24H0z" />
      <path
        fill="#4285F4"
        d="M22 12.2c0-.7-.06-1.4-.18-2.07H12v3.92h5.6a4.8 4.8 0 0 1-2.08 3.14v2.57h3.37c1.97-1.82 3.11-4.5 3.11-7.56z"
      />
      <path
        fill="#34A853"
        d="M12 22c2.82 0 5.19-.94 6.91-2.55l-3.37-2.57c-.94.63-2.14 1-3.54 1-2.72 0-5.03-1.84-5.86-4.32H2.66v2.65A10.43 10.43 0 0 0 12 22z"
      />
      <path
        fill="#FBBC05"
        d="M6.14 13.56a6.25 6.25 0 0 1 0-3.98V6.93H2.66a10.43 10.43 0 0 0 0 9.28l3.48-2.65z"
      />
      <path
        fill="#EA4335"
        d="M12 5.26c1.54 0 2.92.53 4.01 1.58l3-3A10.03 10.03 0 0 0 12 2a10.43 10.43 0 0 0-9.34 5.93l3.48 2.65C6.97 8.1 9.28 5.26 12 5.26z"
      />
    </svg>
  )
}

export function MicrosoftBrandIcon(props: BrandIconProps) {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" {...props}>
      <rect x="3" y="3" width="8.5" height="8.5" fill="#F25022" />
      <rect x="12.5" y="3" width="8.5" height="8.5" fill="#7FBA00" />
      <rect x="3" y="12.5" width="8.5" height="8.5" fill="#00A4EF" />
      <rect x="12.5" y="12.5" width="8.5" height="8.5" fill="#FFB900" />
    </svg>
  )
}
