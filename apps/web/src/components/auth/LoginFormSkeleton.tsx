import { Skeleton } from '@/design-system'
import styles from './Login.module.css'

/** The sign-in card at its final height, so nothing jumps when the session check is done. */
export function LoginFormSkeleton({ label }: { label: string }) {
  return (
    <div role="status" className={styles.skeleton}>
      <span className="sr-only">{label}</span>
      <Skeleton size="sm" />
      <Skeleton size="lg" />
      <Skeleton size="lg" />
      <Skeleton size="lg" />
    </div>
  )
}
