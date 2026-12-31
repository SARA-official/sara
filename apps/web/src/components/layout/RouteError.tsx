'use client'

import { startTransition } from 'react'
import { useRouter } from 'next/navigation'
import { useTranslations } from 'next-intl'

import { StateNotice } from '@/design-system'

import styles from './route-state.module.css'

export interface RouteErrorProps {
  error: Error & { digest?: string }
  reset: () => void
}

/** What every `error.tsx` draws: the shell stays, the page's place carries one sentence and a retry. */
export function RouteError({ error, reset }: RouteErrorProps) {
  const t = useTranslations('common.routeState')
  const router = useRouter()

  const retry = () => {
    // A chunk of an older release is gone for good; only a new document knows the current ones.
    if (error.name === 'ChunkLoadError') {
      window.location.reload()
      return
    }
    // `reset` alone renders the same failed server result again, so the server is asked first.
    startTransition(() => {
      router.refresh()
      reset()
    })
  }

  return (
    <div className={styles.page}>
      <StateNotice
        kind="error"
        message={t('error')}
        action={{ label: t('retry'), onAction: retry }}
        traceId={error.digest}
        supportLabel={t('reference')}
      />
    </div>
  )
}
