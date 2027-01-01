'use client'

import type { ReactNode } from 'react'

import { SearchFieldPreview } from '@/design-system/primitives/SearchField/SearchField.preview'
import { SegmentedControlPreview } from '@/design-system/primitives/SegmentedControl/SegmentedControl.preview'
import { StateNotice, STATE_NOTICE_KINDS } from '@/design-system'

import styles from './design-system-preview.module.css'
import type { PreviewLocale } from './preview-copy'

const COPY = {
  en: {
    title: 'Shared controls',
    description: 'Segmented control, search field and state notice.',
    segmented: 'SegmentedControl',
    search: 'SearchField',
    state: 'StateNotice',
    group: 'View',
    options: ['Day', 'Week', 'Month'] as const,
    disabled: 'Year',
    placeholder: 'Search',
    clear: 'Clear search',
    initial: 'Quarterly review',
    retry: 'Try again',
    support: 'Support detail',
    messages: {
      loading: 'Loading tasks',
      empty: 'There are no tasks yet',
      filteredEmpty: 'No tasks match this filter',
      partial: 'Some tasks could not be loaded',
      error: 'Tasks could not be loaded',
      forbidden: 'You do not have access to this board',
      stopped: 'Run stopped · 13:03',
      failed: 'Run ended · 13:03 · The AI provider did not answer',
    },
  },
  de: {
    title: 'Gemeinsame Steuerelemente',
    description: 'Segmentierte Auswahl, Suchfeld und Statushinweis.',
    segmented: 'SegmentedControl',
    search: 'SearchField',
    state: 'StateNotice',
    group: 'Ansicht',
    options: ['Tag', 'Woche', 'Monat'] as const,
    disabled: 'Jahr',
    placeholder: 'Suchen',
    clear: 'Suche leeren',
    initial: 'Quartalsreview',
    retry: 'Nochmal versuchen',
    support: 'Support-Details',
    messages: {
      loading: 'Aufgaben werden geladen',
      empty: 'Es gibt noch keine Aufgaben',
      filteredEmpty: 'Keine Aufgaben passen zu diesem Filter',
      partial: 'Einige Aufgaben konnten nicht geladen werden',
      error: 'Aufgaben konnten nicht geladen werden',
      forbidden: 'Du hast keinen Zugriff auf dieses Board',
      stopped: 'Lauf gestoppt · 13:03',
      failed: 'Lauf abgebrochen · 13:03 · Der KI-Anbieter hat nicht geantwortet',
    },
  },
} as const

export function CanonBSections({ locale }: { locale: PreviewLocale }) {
  const copy = COPY[locale]
  const sections: Array<[string, ReactNode]> = [
    [
      copy.segmented,
      <SegmentedControlPreview
        key="segmented"
        disabledLabel={copy.disabled}
        groupLabel={copy.group}
        options={copy.options}
      />,
    ],
    [
      copy.search,
      <SearchFieldPreview
        key="search"
        clearLabel={copy.clear}
        initialValue={copy.initial}
        placeholder={copy.placeholder}
      />,
    ],
    [
      copy.state,
      <div key="state" className={styles.layoutList}>
        {STATE_NOTICE_KINDS.map((kind) => (
          <StateNotice
            key={kind}
            action={
              kind === 'forbidden' || kind === 'loading' || kind === 'stopped' || kind === 'failed'
                ? null
                : { label: copy.retry, onAction: () => undefined }
            }
            kind={kind}
            message={copy.messages[kind]}
            supportLabel={copy.support}
            traceId={kind === 'error' ? 'trace-0001' : null}
          />
        ))}
      </div>,
    ],
  ]

  return (
    <>
      <div className={styles.catalogueHeading}>
        <h2 id="canon-b-catalogue-title">{copy.title}</h2>
        <p>{copy.description}</p>
      </div>
      <div className={styles.layoutList}>
        {sections.map(([name, node]) => (
          <div key={name} className={styles.layoutSection} data-canon-b-section={name}>
            <div className={styles.sectionHeading}>
              <h3>{name}</h3>
            </div>
            {node}
          </div>
        ))}
      </div>
    </>
  )
}
