import type { ReactNode } from 'react'

import { cn } from '@/design-system'

import styles from './AiSettings.module.css'

/**
 * One setting of the AI panels: name and explanation on the left, the control on the right. Below 640 px the
 * control moves under the text; `compact` (a switch, one short value) stays on the line of the name.
 */
export function SettingRow({
  label,
  htmlFor,
  info,
  help,
  actions,
  compact = false,
  children,
  'data-testid': testId,
}: {
  label: ReactNode
  htmlFor?: string
  /** Information trigger beside the name. */
  info?: ReactNode
  help?: ReactNode
  /** Buttons under the control, at its right edge. */
  actions?: ReactNode
  compact?: boolean
  children?: ReactNode
  'data-testid'?: string
}) {
  return (
    <div className={cn(styles.setting, compact && styles.settingCompact)} data-testid={testId}>
      <div className={styles.lines}>
        <div className={styles.inline}>
          {htmlFor ? (
            <label htmlFor={htmlFor} className={styles.name}>
              {label}
            </label>
          ) : (
            <span className={styles.name}>{label}</span>
          )}
          {info}
        </div>
        {help ? <div className={styles.help}>{help}</div> : null}
      </div>
      {children || actions ? (
        <div className={styles.settingControl}>
          {children}
          {actions ? <div className={styles.actions}>{actions}</div> : null}
        </div>
      ) : null}
    </div>
  )
}
