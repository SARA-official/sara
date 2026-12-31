import styles from '@/components/hats/hats.module.css'
import { AuthGuard } from '@/components/auth/AuthGuard'
import { PageHeader } from '@/design-system'
import { HatInitiativesPage } from '@/components/initiatives/HatInitiativesPage'

export const dynamic = 'force-dynamic'

export default async function HatInitiativesRoute({ params }: { params: Promise<{ id: string }> }) {
  const { id: hatId } = await params

  return (
    <AuthGuard>
      <div className={styles.page}>
        <PageHeader title="Initiatives" description="Strategic workstreams for this hat." />
        <HatInitiativesPage hatId={hatId} />
      </div>
    </AuthGuard>
  )
}
