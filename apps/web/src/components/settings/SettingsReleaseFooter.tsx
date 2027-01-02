'use client'

import { useLocale, useTranslations } from 'next-intl'
import { useEffect, useState } from 'react'
import { SaraIcon, cn } from '@/design-system'
import type { SettingsReleaseMetadata } from '@/lib/release-metadata.server'
import { compareStands, isOwnBuild, type ReleaseStand } from '@/lib/release-stands'
import styles from './SettingsReleaseFooter.module.css'
import { STAMP, formatDisplayStamp } from '@/i18n/formats'

const ENVIRONMENTS = ['hot', 'stable', 'both'] as const

/** The active Demo version, every running part of both Demos, and in words what does not fit. */
export function SettingsReleaseFooter({ metadata, className }: { metadata: SettingsReleaseMetadata; className: string }) {
  const t = useTranslations('settings.navigation.release')
  const locale = useLocale()
  const { release, stands, observedAt, expiresAt, problems } = metadata
  const [expired, setExpired] = useState<number | null>(null)
  useEffect(() => {
    if (!expiresAt) return
    const timer = window.setTimeout(() => setExpired(expiresAt), Math.max(0, expiresAt - Date.now()))
    return () => window.clearTimeout(timer)
  }, [expiresAt])
  const stale = metadata.stale || (expiresAt !== null && expired === expiresAt)
  const names = (rows: readonly ReleaseStand[]) => new Intl.ListFormat(locale).format(
    rows.map(({ environment, part }) => (environment === 'both' ? t(part) : t(environment) + ' ' + t(part))))
  const { deviating, missing } = release ? compareStands(stands, release) : { deviating: [], missing: [] }

  function verdict(): string[] {
    if (!observedAt) return [t('noReceipt')]
    if (stale) return [t('stale', { time: formatDisplayStamp(locale, observedAt, undefined, { style: STAMP.short, plain: true }) })]
    const found = [
      ...deviating.map(({ commit, older, stands: rows }) =>
        t('deviates', { names: names(rows), count: rows.length, age: older ? 'older' : 'other', commit: commit.slice(0, 10) })),
      ...(missing.length ? [t('missing', { names: names(missing) })] : []),
      // Another version of its Core or worker already says that Stable has a backend of its own.
      ...problems.filter((problem) => problem !== 'separate' || !deviating.some(({ stands: rows }) => rows.some(({ environment }) => environment === 'stable')))
        .map((problem) => t('problem.' + problem)),
    ]
    if (metadata.status === 'aligned') return [...found, t('aligned'), t(metadata.performance)]
    return found.length ? found : [t('unknown')]
  }

  function renderStand(stand: ReleaseStand) {
    const { part, commit, version, at } = stand
    const identity = part === 'database' ? version : commit
    const marked = !stale && (missing.includes(stand) || deviating.some((entry) => entry.stands.includes(stand)) ||
      (part === 'database' && problems.includes('schema')) || (isOwnBuild(stand) && problems.includes('web')))
    return (
      <p key={part} data-release-part={part} data-deviates={marked || undefined} className={cn(marked && styles.deviates)}>
        {marked ? <SaraIcon name="status.warning" size="sm" label={t('mark')} /> : null}
        {t(part)}{' '}
        {identity ? (
          <span
            title={identity}
            className={styles.sha}
            onCopy={(event) => {
              event.clipboardData.setData('text/plain', identity)
              event.preventDefault()
            }}
          >
            <span aria-hidden="true">{part === 'database' ? identity : identity.slice(0, 10)}</span>
            <span className="sr-only">{identity}</span>
          </span>
        ) : (
          t('unknownCommit')
        )}
        {isOwnBuild(stand) && commit && commit !== release?.commit ? ' · ' + t('ownBuild') : null}
        {at ? <time dateTime={at}>{formatDisplayStamp(locale, at, undefined, { style: STAMP.short, plain: true })}</time> : <span className={styles.time}>{t('unknownTime')}</span>}
      </p>
    )
  }

  return (
    <footer data-settings-release className={cn(styles.release, className)}>
      <p>{release ? t('version', { number: release.number }) : t('noVersion')}</p>
      <div role="status">{verdict().map((sentence) => <p key={sentence}>{sentence}</p>)}</div>
      {ENVIRONMENTS.map((environment) => {
        const rows = stands.filter((stand) => stand.environment === environment)
        if (!rows.length) return null
        return (
          <section key={environment} data-release-environment={environment} className={styles.group}>
            <p className={styles.groupTitle}>{t(environment)}{environment === metadata.environment ? ' · ' + t('answers') : ''}</p>
            {rows.map(renderStand)}
          </section>
        )
      })}
    </footer>
  )
}
