export interface BasePrimitiveProps {
  className?: string
  'data-testid'?: string
}

export type PrimitiveVariant = 'primary' | 'secondary' | 'ghost' | 'danger'
export type PrimitiveSize = 'xs' | 'sm' | 'md' | 'lg'
export type PrimitiveTone = 'neutral' | 'info' | 'success' | 'warning' | 'danger'

export interface InteractiveStateProps {
  disabled?: boolean
  loading?: boolean
  invalid?: boolean
}
