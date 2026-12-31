'use client'

import { ItemCardPreview } from '@/design-system/patterns/ItemCard/ItemCard.preview'
import { InfoPopoverPreview } from '@/design-system/patterns/InfoPopover/InfoPopover.preview'
import { PageHeaderPreview } from '@/design-system/patterns/PageHeader/PageHeader.preview'

import styles from './design-system-preview.module.css'
import type { PreviewLocale } from './preview-copy'

const PATTERN_COPY = {
  en: {
    heading: 'Patterns',
    infoLabel: 'About this setting',
    infoExplanation: 'Saved choices remain unchanged when a run uses a compatible value.',
    pageHeader: 'PageHeader',
    title: 'Project overview',
    description: 'Everything that changed since your last visit.',
    action: 'New project',
    back: 'Back',
    defaultScale: 'Default',
    compactScale: 'Compact',
  },
  de: {
    heading: 'Muster',
    infoLabel: 'Information zu dieser Einstellung',
    infoExplanation: 'Gespeicherte Einstellungen bleiben erhalten, wenn ein Lauf einen passenden Wert verwendet.',
    pageHeader: 'PageHeader',
    title: 'Projektübersicht',
    description: 'Alles, was sich seit deinem letzten Besuch geändert hat.',
    action: 'Neues Projekt',
    back: 'Zurück',
    defaultScale: 'Standard',
    compactScale: 'Kompakt',
  },
} as const

export function PatternSections({ locale }: { locale: PreviewLocale }) {
  const copy = PATTERN_COPY[locale]
  return (
    <>
      <div className={styles.catalogueHeading}>
        <h2 id="pattern-catalogue-title">{copy.heading}</h2>
      </div>
      <section
        className={styles.primitiveSection}
        aria-labelledby="pattern-pageheader"
        data-preview-pattern="PageHeader"
      >
        <div className={styles.sectionHeading}>
          <h3 id="pattern-pageheader">{copy.pageHeader}</h3>
        </div>
        <PageHeaderPreview
          title={copy.title}
          description={copy.description}
          actionLabel={copy.action}
          backLabel={copy.back}
        />
      </section>
      <section className={styles.primitiveSection} aria-labelledby="pattern-itemcard" data-preview-pattern="ItemCard">
        <div className={styles.sectionHeading}><h3 id="pattern-itemcard">ItemCard</h3></div>
        <ItemCardPreview title={copy.title} body={copy.description} actionLabel={copy.action} defaultLabel={copy.defaultScale} compactLabel={copy.compactScale} />
      </section>
      <section
        className={styles.primitiveSection}
        aria-labelledby="pattern-infopopover"
        data-preview-pattern="InfoPopover"
      >
        <div className={styles.sectionHeading}>
          <h3 id="pattern-infopopover">InfoPopover</h3>
        </div>
        <InfoPopoverPreview label={copy.infoLabel} explanation={copy.infoExplanation} />
      </section>
    </>
  )
}
