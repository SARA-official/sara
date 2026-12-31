import { Alert, AlertDescription, Button, Card, Skeleton } from '@/design-system'
import styles from './plugins.module.css'

/** Card shaped placeholder; the sentence stays available to assistive technology. */
export function PluginLoading({ label, cards = 1 }: { label: string; cards?: number }) {
  return (
    <div role="status" aria-busy="true" className={cards > 1 ? styles.grid : styles.stack}>
      <span className="sr-only">{label}</span>
      {Array.from({ length: cards }, (_, index) => (
        <Card key={index}>
          <div className={styles.group}>
            <Skeleton size="sm" />
            <Skeleton size="xs" />
            <Skeleton size="lg" />
          </div>
        </Card>
      ))}
    </div>
  )
}

export function PluginLoadError({
  message,
  retryLabel,
  onRetry,
}: {
  message: string
  retryLabel: string
  onRetry: () => void
}) {
  return (
    <Alert tone="danger">
      <AlertDescription>
        <div className={styles.between}>
          <span>{message}</span>
          <Button variant="neutral" size="sm" onClick={onRetry}>
            {retryLabel}
          </Button>
        </div>
      </AlertDescription>
    </Alert>
  )
}
