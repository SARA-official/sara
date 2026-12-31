'use client'

import { useTranslations } from 'next-intl'
import { Button, PanelCard } from '@/design-system'
import type { ObjectWikiPage } from '@sara/contracts'
import styles from './knowledge.module.css'

export function ObjectWikiEditorRail({ page }: { page: ObjectWikiPage }) {
  const t = useTranslations('settings.wikiEditor')
  const knowledge = useTranslations('knowledge')
  const { participation, attribution } = page.coverage
  return (
    <aside className="min-w-0 space-y-4 lg:sticky lg:top-0" data-testid="wiki-editor-rail">
      <PanelCard title={t('editor.recordHeading')}>
        <div className={styles.stackTight}>
          <p className={styles.strong}>{page.subject.display_name}</p>
          <p className={styles.text}>{t(`overviewTypes.${page.subject.object_type}`)}</p>
          <p className={`${styles.meta} text-sara-color-text-muted`}>{t('editor.recordHint')}</p>
        </div>
      </PanelCard>
      <nav aria-label={t('editor.onThisPage')} className="space-y-1">
        <h2 className={styles.strong}>{t('editor.onThisPage')}</h2>
        {page.sections.map((section) => (
          <div key={section.key} className="flex items-center justify-between gap-2">
            <Button
              variant="ghost"
              size="sm"
              onClick={() =>
                document
                  .querySelector(`[data-testid="object-wiki-section-${section.key}"]`)
                  ?.scrollIntoView({ behavior: 'smooth', block: 'start' })
              }
            >
              {knowledge(`wiki.section.${section.key}`)}
            </Button>
            <span className={`${styles.meta} tabular-nums text-sara-color-text-muted`}>
              {section.items.length + (section.more?.count ?? 0)}
            </span>
          </div>
        ))}
        {page.coverage.omitted.length > 0 || page.coverage.narrative_excluded?.count ? (
          <Button
            variant="ghost"
            size="sm"
            onClick={() =>
              document
                .querySelector('[data-testid="object-wiki-omissions"]')
                ?.scrollIntoView({ behavior: 'smooth', block: 'start' })
            }
          >
            {t('editor.missing')}
          </Button>
        ) : null}
      </nav>
      <PanelCard title={t('editor.aboutPage')}>
        <div className={`${styles.stackTight} ${styles.meta} text-sara-color-text-secondary`}>
          <p>
            {t('editor.coverage', {
              units: page.coverage.unit_count,
              sources: page.coverage.source_count,
            })}
          </p>
          {participation ? (
            <p>
              {t('editor.participation', {
                covered: participation.covered,
                considered: participation.considered,
                omitted: participation.omitted,
              })}
            </p>
          ) : null}
          {attribution ? (
            <p>
              {t('editor.attribution', {
                subject: attribution.subject,
                total: attribution.total,
                other: attribution.other,
                unresolved: attribution.unresolved,
                unattributed: attribution.unattributed,
              })}
            </p>
          ) : null}
        </div>
      </PanelCard>
    </aside>
  )
}
