import type * as React from 'react'

import { Alert, type AlertTone } from './Alert'

export interface AlertPreviewProps {
  title: React.ReactNode
  description: React.ReactNode
}

const TONES: readonly { tone: AlertTone; icon: 'status.info' | 'status.success' | 'status.warning' | 'status.danger' }[] = [
  { tone: 'info', icon: 'status.info' },
  { tone: 'success', icon: 'status.success' },
  { tone: 'warning', icon: 'status.warning' },
  { tone: 'danger', icon: 'status.danger' },
]

export function AlertPreview({ title, description }: AlertPreviewProps) {
  return (
    <div style={{ display: 'grid', gap: 'var(--sara-space-3)' }}>
      {TONES.map(({ tone, icon }) => (
        <Alert key={tone} tone={tone} icon={icon} title={title} description={description} />
      ))}
      <Alert tone="amber" density="compact" icon="editor.image" description={description} />
      <Alert tone="info" density="compact" icon="status.info" description={description} />
    </div>
  )
}
