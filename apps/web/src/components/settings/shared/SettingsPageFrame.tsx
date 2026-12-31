'use client'

import type { ReactNode } from 'react'
import { useTranslations } from 'next-intl'

import { Alert, Button, PageHeader, Skeleton } from '@/design-system'

import controlStyles from './SettingsControls.module.css'
import type { SettingsVisibility } from './SettingsControls'
import styles from './SettingsPageFrame.module.css'
import { UnsavedRowsContext, type UnsavedRows } from './settings-save'

/**
 * The content frame of every settings page: one column width, centred in the area right of the
 * rail, with the page title (the only h1), its one-line description and the same distance between
 * the blocks below. The Settings layout supplies the page gutters.
 *
 * It carries no save indicator. Pages that save by themselves report each save as a toast
 * (`settings-save.tsx`), which says what was saved when it was saved.
 */
export function SettingsPageFrame({
  title,
  description,
  actions,
  back,
  unsavedRows = null,
  children,
}: {
  title: ReactNode
  description?: ReactNode
  /** Page level buttons: right of the title on desktop, below it on the phone. */
  actions?: ReactNode
  /** Back control of a detail page, before the title. */
  back?: ReactNode
  /** Rows whose value did not reach the server; they mark themselves (see `useUnsavedRows`). */
  unsavedRows?: UnsavedRows | null
  children?: ReactNode
}) {
  return (
    <div className={styles.page} data-settings-page-frame="">
      <PageHeader title={title} description={description} actions={actions} back={back} />
      <div className={styles.content}>
        <UnsavedRowsContext.Provider value={unsavedRows}>{children}</UnsavedRowsContext.Provider>
      </div>
    </div>
  )
}

/** Loading leaves the existing frame empty; failure handling stays with the caller. */
export function SettingsNotice({
  kind,
  message,
  retryLabel,
  onRetry,
  className,
}: {
  kind: 'loading' | 'error'
  message: string
  retryLabel?: string
  onRetry?: () => void
  className?: string
}) {
  // Loading keeps the surrounding settings frame silent.
  if (kind === 'loading') return null
  return (
    <Alert tone="danger" density="compact" icon="status.danger" className={className}>
      <div className={styles.notice}>
        <span className={styles.noticeText}>{message}</span>
        {onRetry && retryLabel ? (
          <Button variant="neutral" size="sm" onClick={onRetry}>
            {retryLabel}
          </Button>
        ) : null}
      </div>
    </Alert>
  )
}

/** Rows of a group while its data loads: label and hint on the left, a control on the right. */
export function SettingsGroupSkeleton({ rows = 3 }: { rows?: number }) {
  return Array.from({ length: rows }, (_, index) => (
    <div key={index} className={controlStyles.inlineRow} aria-hidden="true">
      <span className={controlStyles.inlineText}>
        <Skeleton size="sm" className={styles.skeletonLabel} />
        <Skeleton size="xs" className={styles.skeletonHint} />
      </span>
      <Skeleton size="xs" className={styles.skeletonControl} />
    </div>
  ))
}

/** The visibility chip of a group ("Only you", "Your workspace" …), spread into `SettingsGroup`. */
export function useSettingsVisibility() {
  const t = useTranslations('settings.accountPages.visibility')
  return (visibility: SettingsVisibility) => ({
    visibility,
    visibilityLabel: t(`${visibility}.label`),
    visibilityHint: t(`${visibility}.hint`),
  })
}
