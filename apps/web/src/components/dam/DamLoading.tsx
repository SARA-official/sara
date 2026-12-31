import type { ReactNode } from 'react'

/** A loading area: its children are the shape of the content, the label is spoken only. */
export function DamLoading({
  label,
  className,
  children,
}: {
  label: string
  className?: string
  children: ReactNode
}) {
  return (
    <div role="status" aria-label={label} className={className}>
      <span className="sr-only">{label}</span>
      {children}
    </div>
  )
}
