'use client'

import { useQuery } from '@tanstack/react-query'
import Link from 'next/link'
import { useTranslations } from 'next-intl'
import type { ReactNode } from 'react'

import { Button, EmptyState } from '@/design-system'
import { readBoardPrimaryEntity, readBoardSettings } from '@/lib/api/boards'

import styles from './BoardRoute.module.css'

function isMissing(query: { data: unknown; error: Error | null }) {
  return query.data === undefined && query.error !== null && 'status' in query.error && query.error.status === 404
}

/**
 * The board screen, or one card when Core answers 404: another try can never help there. It only
 * listens to the two board reads the screen starts itself (`enabled: false`), so it asks nothing twice.
 */
export function BoardRoute({ boardId, children }: { boardId: string; children: ReactNode }) {
  const t = useTranslations('boards.notFound')
  const binding = useQuery({ queryKey: ['record-board-binding', boardId], queryFn: () => readBoardPrimaryEntity(boardId), enabled: false })
  const settings = useQuery({ queryKey: ['record-board-settings', boardId], queryFn: () => readBoardSettings(boardId), enabled: false })
  if (!isMissing(binding) && !isMissing(settings)) return children
  return (
    <div className={styles.notFound}>
      <EmptyState
        state="empty"
        icon="navigation.views"
        title={t('title')}
        description={t('body')}
        action={
          <Button asChild variant="secondary" leadingIcon="navigation.back">
            <Link href="/boards">{t('back')}</Link>
          </Button>
        }
      />
    </div>
  )
}
