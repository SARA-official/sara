import Link from 'next/link'
import { Button } from '@/design-system'
import styles from '@/components/hats/hats.module.css'
import { AuthGuard } from '@/components/auth/AuthGuard'
import { HatInitiativeDetailPage } from '@/components/initiatives/HatInitiativeDetailPage'
import { AtomicContextBoundary } from '@/components/knowledge/AtomicContextBoundary'
import { EntityKnowledgePanel } from '@/components/knowledge/EntityKnowledgePanel'
import { ObjectWikiBoundary } from '@/components/knowledge/ObjectWikiBoundary'
import { getAtomicContextPageCapabilities } from '@/lib/atomic-context-capabilities.server'

export const dynamic = 'force-dynamic'

export default async function HatInitiativeDetailRoute({
  params,
}: {
  params: Promise<{ id: string; initiativeId: string }>
}) {
  const { id: hatId, initiativeId } = await params
  const capabilities = getAtomicContextPageCapabilities()

  /**
   * The AU4 atomic-context block keeps its own boundary and its own legacy fallback. The wiki page
   * offers it under "Raw units" once the wiki has rendered, and falls back to it whole when the
   * wiki cannot be shown, so switching the wiki off restores exactly the previous surface.
   */
  const atomicContextBlock = (
    <AtomicContextBoundary
      enabled={capabilities.initiativeDetail}
      objectType="initiative"
      objectId={initiativeId}
      legacyFallback={<EntityKnowledgePanel entityType="initiative" entityId={initiativeId} />}
    />
  )

  return (
    <AuthGuard>
      <div className={styles.page}>
        <div>
          <Button
            asChild
            variant="ghost"
            appearance="link"
            size="xs"
            flush
            leadingIcon="navigation.back"
          >
            <Link href={`/hats/${hatId}/initiatives`}>Back to initiatives</Link>
          </Button>
        </div>
        <div>
          <ObjectWikiBoundary
            enabled={capabilities.wikiPanel}
            objectType="initiative"
            objectId={initiativeId}
            legacyFallback={atomicContextBlock}
            rawUnits={atomicContextBlock}
          />
        </div>
        <HatInitiativeDetailPage hatId={hatId} initiativeId={initiativeId} />
      </div>
    </AuthGuard>
  )
}
