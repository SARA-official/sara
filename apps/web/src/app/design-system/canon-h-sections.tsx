'use client'

import { FilePickerPreview } from '@/design-system/patterns/FilePicker/FilePicker.preview'
import { ProseTablePreview } from '@/design-system/patterns/ProseTable/ProseTable.preview'
import { PreviewRowPreview } from '@/design-system/patterns/PreviewRow/PreviewRow.preview'

import styles from './design-system-preview.module.css'
import type { PreviewLocale } from './preview-copy'

const COPY = {
  en: { title: 'File picker', description: 'DAM files and upload: sections, selection, infinite scroll, tray.' },
  de: { title: 'Dateiauswahl', description: 'DAM-Dateien und Upload: Abschnitte, Auswahl, endloses Laden, Ablage.' },
} as const

export function CanonHSections({ locale }: { locale: PreviewLocale }) {
  const copy = COPY[locale]
  return (
    <>
      <div className={styles.catalogueHeading}>
        <h2 id="canon-h-catalogue-title">{copy.title}</h2>
        <p>{copy.description}</p>
      </div>
      <div className={styles.layoutList}>
        <div className={styles.layoutSection} data-canon-h-section="FilePicker">
          <div className={styles.sectionHeading}>
            <h3>FilePicker</h3>
          </div>
          <FilePickerPreview locale={locale} />
        </div>
        <div className={styles.layoutSection} data-canon-h-section="PreviewRow">
          <div className={styles.sectionHeading}>
            <h3>PreviewRow</h3>
          </div>
          <PreviewRowPreview locale={locale} />
        </div>
        <div className={styles.layoutSection} data-canon-h-section="ProseTable">
          <div className={styles.sectionHeading}>
            <h3>ProseTable</h3>
          </div>
          <ProseTablePreview locale={locale} />
        </div>
      </div>
    </>
  )
}
