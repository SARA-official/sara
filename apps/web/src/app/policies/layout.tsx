import { AuthGuard } from '@/components/auth/AuthGuard'

import styles from './layout.module.css'

export default function PoliciesLayout({ children }: { children: React.ReactNode }) {
  return (
    <AuthGuard>
      <div className={styles.page}>{children}</div>
    </AuthGuard>
  )
}
