'use client'

/**
 * The four approved page templates (PPW-601). ADR10: templates are reviewed application code —
 * the spec only supplies data; nothing here reads model-authored styles. Sections always render
 * in `spec.sections` order (the reading order IS the composition), templates vary only the
 * chrome and grouping of that fixed order.
 */

import { useTranslations } from 'next-intl'
import { PageHeader } from '@/design-system'
import type { ArtifactReceipt } from '@/features/artifacts/types'
import { cn } from '@/lib/utils'
import type { PageSpecClient } from './page-spec'
import { PageSection } from './PageSection'
import styles from './pages.module.css'

interface TemplateProps {
  spec: PageSpecClient
  receipt: ArtifactReceipt
}

function CoverHeader({
  spec,
  kicker,
}: {
  spec: PageSpecClient
  kicker: 'meetingFollowup' | 'weeklyReview' | 'custom'
}) {
  const t = useTranslations('chat.artifact.page.view')
  return (
    <>
      <p className={styles.kicker}>{t(`kicker.${kicker}`)}</p>
      <PageHeader title={spec.title} description={spec.summary} />
    </>
  )
}

export function MeetingFollowupLayout({ spec }: TemplateProps) {
  return (
    <article className={styles.page}>
      <CoverHeader spec={spec} kicker="meetingFollowup" />
      <div className={styles.sections}>
        {spec.sections.map((section, index) => (
          <section key={index} className={styles.section}>
            <PageSection section={section} title={spec.title} />
          </section>
        ))}
      </div>
    </article>
  )
}

export function WeeklyReviewLayout({ spec }: TemplateProps) {
  // Leading text sections become the notes column; referenced artifacts keep the main column.
  // Order inside each column equals the spec order; no section is moved between meanings.
  const notes = spec.sections.filter((section) => section.kind === 'text')
  const exhibits = spec.sections.filter((section) => section.kind !== 'text')
  return (
    <article className={cn(styles.page, styles.wide)}>
      <CoverHeader spec={spec} kicker="weeklyReview" />
      <div className={styles.columns}>
        <div className={styles.sections}>
          {notes.map((section, index) => (
            <PageSection key={index} section={section} title={spec.title} />
          ))}
        </div>
        <div className={styles.sections}>
          {exhibits.map((section, index) => (
            <PageSection key={index} section={section} title={spec.title} />
          ))}
        </div>
      </div>
    </article>
  )
}

export function ReportCoverLayout({ spec }: TemplateProps) {
  const t = useTranslations('chat.artifact.page.view')
  return (
    <article className={styles.page}>
      <header className={styles.cover}>
        <p className={styles.kicker}>{t('kicker.report')}</p>
        <h1 className={styles.coverTitle}>{spec.title}</h1>
        {spec.summary !== undefined ? <p className={styles.coverSummary}>{spec.summary}</p> : null}
      </header>
      <div className={styles.sections}>
        {spec.sections.map((section, index) => (
          <PageSection key={index} section={section} title={spec.title} />
        ))}
      </div>
    </article>
  )
}

export function CustomLayout({ spec }: TemplateProps) {
  return (
    <article className={styles.page}>
      <CoverHeader spec={spec} kicker="custom" />
      <div className={styles.sections}>
        {spec.sections.map((section, index) => (
          <PageSection key={index} section={section} title={spec.title} />
        ))}
      </div>
    </article>
  )
}
