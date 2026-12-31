'use client'

import { SectionHeader } from '@/components/settings/SectionHeader'
import { useTranslations } from 'next-intl'

import Link from 'next/link'
import { useSearchParams } from 'next/navigation'
import { Suspense } from 'react'

import { cn } from '@/design-system'
import type { MemoryObjectType } from '@/lib/api/memory-inspection'
import styles from '../AiSettings.module.css'
import { MemoryObjectDetailPanel } from './MemoryObjectDetailPanel'
import { MemoryObjectIndexPanel } from './MemoryObjectIndexPanel'

export interface MemoryTypeRouteProps {
  objectType: MemoryObjectType
}

/**
 * One object type's Memory subroute. The object detail lives on the same route under the
 * `?object=<id>` query, not a dynamic path segment: the canonical route registry keeps dynamic
 * segments out of /settings (see `application-route-registry.ts`, inbound-email/message), so the
 * type subroutes are static canonical routes and the object id travels as a query key --
 * the same pattern as `/settings/inbound-email/message?id=...`.
 */
function MemoryTypeRouteInner({ objectType }: MemoryTypeRouteProps) {
  const t = useTranslations('settings.memoryInspection')

  const objectId = useSearchParams().get('object')
  const typeLabel = t(`objectTypes.${objectType}`)

  return (
    <div className={cn(styles.stackWide, styles.settingsColumn)}>
      <header className={styles.stackTight}>
        <nav className={cn(styles.help, styles.inline)}>
          <Link href="/settings/memory" className={styles.quietLink}>
            {t('memory')}
          </Link>
          {objectId ? (
            <>
              <span aria-hidden="true">/</span>
              <Link href={`/settings/memory/${objectType}`} className={styles.quietLink}>
                {typeLabel}
              </Link>
            </>
          ) : null}
        </nav>
        <SectionHeader
          desktopPageTitle className={styles.flushEnd}
          title={objectId ? t('objectMemory') : typeLabel}
          description={
            objectId
              ? t(
                  'everyCurrentAtomicUnitOfThisObjectWikiHiddenUnitsIncludedAndTheWikiPageWhereOneExists'
                )
              : objectType === 'tenant'
                ? t('saraTypeDescription')
                : t('typeDescription', { type: objectType })
          }
        />
      </header>
      {objectId ? (
        <MemoryObjectDetailPanel objectType={objectType} objectId={objectId} />
      ) : (
        <MemoryObjectIndexPanel objectType={objectType} />
      )}
    </div>
  )
}

export function MemoryTypeRoute({ objectType }: MemoryTypeRouteProps) {
  return (
    <Suspense fallback={null}>
      <MemoryTypeRouteInner objectType={objectType} />
    </Suspense>
  )
}
