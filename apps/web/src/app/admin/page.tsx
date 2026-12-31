import Link from 'next/link'

import { AdminPage } from '@/components/admin/AdminPage'
import styles from '@/components/admin/admin.module.css'
import { PanelCard, SaraIcon, type IconName } from '@/design-system'

const ADMIN_SURFACES: ReadonlyArray<{
  href: string
  label: string
  description: string
  icon: IconName
}> = [
  {
    href: '/admin/tenants',
    label: 'Tenants',
    description: 'Create and inspect workspaces through the guarded platform bootstrap flow.',
    icon: 'entity.company',
  },
  {
    href: '/admin/runtime',
    label: 'Platform runtime',
    description: 'Manage audited worker overrides and inspect platform runtime health.',
    icon: 'entity.server',
  },
  {
    href: '/admin/limits',
    label: 'Limits & usage',
    description: 'Inspect platform defaults, ceilings, and content-free usage policy.',
    icon: 'navigation.activity',
  },
  {
    href: '/admin/review',
    label: 'Human Review Center',
    description:
      'Review queue, quality evidence, and Atomic Unit state for an authorized workspace.',
    icon: 'entity.checklist',
  },
  {
    href: '/admin/reviewers',
    label: 'Reviewer keys',
    description: 'Manage the signing identities used for explicit, immutable human decisions.',
    icon: 'entity.key',
  },
  {
    href: '/admin/capabilities',
    label: 'Capability governance',
    description: 'Preview and confirm exact-version rollout, emergency, and fallback changes.',
    icon: 'navigation.settings',
  },
]

export default function AdminOverviewPage() {
  return (
    <AdminPage
      eyebrow="Platform operations"
      title="Administration overview"
      description="Cross-workspace review and governance surfaces for platform administrators."
    >
      <PanelCard
        size="lg"
        title="Available operations"
        titleId="admin-surfaces-heading"
        aria-labelledby="admin-surfaces-heading"
        className={styles.surfacePanel}
      >
        <div className={styles.surfaceList}>
          {ADMIN_SURFACES.map((surface) => (
            <Link key={surface.href} href={surface.href} className={styles.surface}>
              <span className={styles.surfaceIcon}>
                <SaraIcon name={surface.icon} size="toolbar" decorative />
              </span>
              <span className={styles.surfaceText}>
                <span className={styles.strong}>{surface.label}</span>
                <span className={styles.muted}>{surface.description}</span>
              </span>
              <span className={styles.surfaceIcon}>
                <SaraIcon name="navigation.forward" size="md" decorative />
              </span>
            </Link>
          ))}
        </div>
      </PanelCard>
    </AdminPage>
  )
}
