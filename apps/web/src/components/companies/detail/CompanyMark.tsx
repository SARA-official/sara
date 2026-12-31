import { Avatar } from '@/design-system'
import { DamAssetImage } from '@/components/dam/DamAssetImage'
import type { CompanyProfile } from '@/lib/api/company-profile'
import styles from './detail-panels.module.css'

/** The company in its page header: the logo, or the initials while there is none. */
export function CompanyMark({ name, logo }: { name: string; logo: CompanyProfile['logo_asset'] }) {
  const initials = <Avatar shape="square" size="lg" name={name} decorative />
  if (!logo) return initials
  return (
    <span className={styles.logo}>
      <DamAssetImage asset={logo}>{initials}</DamAssetImage>
    </span>
  )
}
