'use client'

import { useState } from 'react'
import { Alert, Button, CodeBlock } from '@/design-system'
import styles from './ux.module.css'

interface StructuredErrorCardProps {
  title?: string
  message: string
  details?: string | null
  onRetry?: () => void
  retryLabel?: string
  detailLabels?: { show: string; hide: string }
  className?: string
}

export function StructuredErrorCard({
  title = 'Action failed',
  message,
  details,
  onRetry,
  retryLabel = 'Retry',
  detailLabels,
  className,
}: StructuredErrorCardProps) {
  const [showDetails, setShowDetails] = useState(false)

  return (
    <Alert
      tone="danger"
      icon="status.error"
      className={className}
      title={title}
      description={message}
    >
      {onRetry || details ? (
        <div className={`${styles.actions} ${styles.errorActions}`}>
          {onRetry ? (
            <Button size="sm" variant="neutral" onClick={onRetry}>
              {retryLabel}
            </Button>
          ) : null}
          {details ? (
            <Button
              size="sm"
              variant="ghost"
              aria-expanded={showDetails}
              onClick={() => setShowDetails((prev) => !prev)}
            >
              {showDetails
                ? detailLabels?.hide || 'Hide details'
                : detailLabels?.show || 'Show details'}
            </Button>
          ) : null}
        </div>
      ) : null}
      {showDetails && details ? (
        <CodeBlock className={styles.errorActions} label={title} maxHeight="sm" wrap>
          {details}
        </CodeBlock>
      ) : null}
    </Alert>
  )
}
