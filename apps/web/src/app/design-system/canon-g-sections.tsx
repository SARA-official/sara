'use client'

import { SideDrawerPreview, type SideDrawerPreviewCopy } from '@/design-system/patterns/SideDrawer/SideDrawer.preview'
import { InputDockPreview, type InputDockPreviewCopy } from '@/design-system/patterns/InputDock/InputDock.preview'
import { PhoneFooterPreview, type PhoneFooterPreviewCopy } from '@/design-system/patterns/PhoneFooter/PhoneFooter.preview'

import styles from './design-system-preview.module.css'
import type { PreviewLocale } from './preview-copy'

const COPY: Record<PreviewLocale, { title: string; description: string; side: string; drawer: SideDrawerPreviewCopy }> = {
  en: {
    title: 'Side drawer',
    description: 'Right-anchored drawer with three width stops, docked or overlay, and a minimised bar.',
    side: 'SideDrawer',
    drawer: {
      pageTitle: 'Contact page',
      pageLine: 'The page behind the drawer.',
      drawerLabel: 'New email',
      drawerTitle: 'New email',
      bodyLine: 'Drag the edge, tap it to step, or use the arrow keys.',
      handleLabel: 'Drawer width',
      minimize: 'Minimise',
      restore: 'Open',
      close: 'Close',
      send: 'Send',
      minimizedSubtitle: 'Draft',
      stopLabels: { standard: 'Standard', wide: 'Wide', full: 'Full width' },
      states: { docked: 'Docked, page pushed aside', overlay: 'Overlay with scrim', wide: 'Wide', full: 'Full width', minimized: 'Minimised', window: 'Window layer, page keeps its width' },
    },
  },
  de: {
    title: 'Seitenschublade',
    description: 'Rechts verankerte Schublade mit drei Breiten, angedockt oder darüber, und Leiste für Minimiert.',
    side: 'SideDrawer',
    drawer: {
      pageTitle: 'Kontaktseite',
      pageLine: 'Die Seite hinter der Schublade.',
      drawerLabel: 'Neue E-Mail',
      drawerTitle: 'Neue E-Mail',
      bodyLine: 'Ziehe am Rand, tippe zum Weiterschalten oder nimm die Pfeiltasten.',
      handleLabel: 'Breite der Schublade',
      minimize: 'Minimieren',
      restore: 'Öffnen',
      close: 'Schließen',
      send: 'Senden',
      minimizedSubtitle: 'Entwurf',
      stopLabels: { standard: 'Standard', wide: 'Breit', full: 'Volle Breite' },
      states: { docked: 'Angedockt, Seite rückt zur Seite', overlay: 'Darüber mit Abdunklung', wide: 'Breit', full: 'Volle Breite', minimized: 'Minimiert', window: 'Fensterebene, Seite behält ihre Breite' },
    },
  },
}

const FOOTER_LABELS = {
  en: { region: 'Footer', menu: 'Menu', close: 'Close menu', drawer: 'Menu', search: 'Search', noMatch: 'No match', searchAll: 'Search everywhere', next: 'Next', back: 'Back', pages: 'Pages', pageOf: (page: number, total: number) => `Page ${page} of ${total}`, resize: 'Drawer height' },
  de: { region: 'Fußleiste', menu: 'Menü', close: 'Menü schließen', drawer: 'Menü', search: 'Suchen', noMatch: 'Kein Treffer', searchAll: 'Überall suchen', next: 'Weiter', back: 'Zurück', pages: 'Seiten', pageOf: (page: number, total: number) => `Seite ${page} von ${total}`, resize: 'Höhe des Menüs' },
}

const FOOTER_COPY: Record<PreviewLocale, PhoneFooterPreviewCopy & { name: string }> = {
  en: { name: 'PhoneFooter (pill)', caption: 'Phone width: SARA and menu in the outer columns, three page cells in one pill over columns 2 to 4.', sara: 'SARA', search: 'Search', create: 'New', list: 'List', labels: FOOTER_LABELS.en },
  de: { name: 'PhoneFooter (Pille)', caption: 'Handybreite: SARA und Menü in den äußeren Spalten, drei Seitenzellen in einer Pille über den Spalten 2 bis 4.', sara: 'SARA', search: 'Suchen', create: 'Neu', list: 'Liste', labels: FOOTER_LABELS.de },
}

const DOCK_COPY: Record<PreviewLocale, InputDockPreviewCopy> = {
  en: { name: 'InputDock', caption: 'Below 768 px: scroll up and the field goes into its handle, at the end it is back. Wipe it to the right, pull the handle to the left.', show: 'Show the input', hide: 'Hide the input', field: 'Message', line: 'A line of the page.' },
  de: { name: 'InputDock', caption: 'Unter 768 px: Nach oben scrollen, und das Feld geht in seinen Griff, am Ende ist es wieder da. Nach rechts wischen, den Griff nach links ziehen.', show: 'Eingabe einblenden', hide: 'Eingabe ausblenden', field: 'Nachricht', line: 'Eine Zeile der Seite.' },
}

export function CanonGSections({ locale }: { locale: PreviewLocale }) {
  const copy = COPY[locale]
  return (
    <>
      <div className={styles.catalogueHeading}>
        <h2 id="canon-g-catalogue-title">{copy.title}</h2>
        <p>{copy.description}</p>
      </div>
      <div className={styles.layoutList}>
        <div className={styles.layoutSection} data-canon-g-section={copy.side}>
          <div className={styles.sectionHeading}>
            <h3>{copy.side}</h3>
          </div>
          <SideDrawerPreview copy={copy.drawer} />
        </div>
        <div className={styles.layoutSection} data-canon-g-section={FOOTER_COPY[locale].name}>
          <div className={styles.sectionHeading}>
            <h3>{FOOTER_COPY[locale].name}</h3>
          </div>
          <PhoneFooterPreview copy={FOOTER_COPY[locale]} />
        </div>
        <div className={styles.layoutSection} data-canon-g-section={DOCK_COPY[locale].name}>
          <div className={styles.sectionHeading}>
            <h3>{DOCK_COPY[locale].name}</h3>
          </div>
          <InputDockPreview copy={DOCK_COPY[locale]} />
        </div>
      </div>
    </>
  )
}
