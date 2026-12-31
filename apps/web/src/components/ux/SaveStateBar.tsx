import { Badge, StateNotice } from '@/design-system'
import { cn } from '@/lib/utils'
import styles from './ux.module.css'

interface SaveStateBarProps {
  dirty: boolean
  saving: boolean
  error?: string | null
  successMessage?: string | null
  className?: string
}

export function SaveStateBar({
  dirty,
  saving,
  error,
  successMessage,
  className,
}: SaveStateBarProps) {
  let label = 'No changes'
  let tone: 'neutral' | 'warning' | 'danger' | 'success' = 'neutral'

  if (saving) {
    label = 'Saving'
  } else if (error) {
    label = 'Save failed'
    tone = 'danger'
  } else if (dirty) {
    label = 'Unsaved changes'
    tone = 'warning'
  } else if (successMessage) {
    label = 'Saved'
    tone = 'success'
  }

  return (
    <div className={cn(styles.actions, className)}>
      <Badge size="xs" tone={tone} icon={tone === 'neutral' ? false : undefined}>
        {label}
      </Badge>
      {error ? <StateNotice kind="error" message={error} /> : null}
      {!error && successMessage && !dirty ? (
        <span className={styles.message}>{successMessage}</span>
      ) : null}
    </div>
  )
}
