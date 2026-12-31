'use client'

import { RichTextToolbarPreview } from '@/design-system/patterns/RichTextToolbar/RichTextToolbar.preview'
import type { RichTextToolbarCopy } from '@/design-system'

import styles from './design-system-preview.module.css'
import type { PreviewLocale } from './preview-copy'

const COPY_DE: RichTextToolbarCopy = {
  toolbar: 'Textformatierung',
  bold: 'Fett',
  italic: 'Kursiv',
  underline: 'Unterstrichen',
  strike: 'Durchgestrichen',
  block: 'Absatzformat',
  paragraph: 'Normal',
  h1: 'Überschrift 1',
  h2: 'Überschrift 2',
  h3: 'Überschrift 3',
  bulletList: 'Aufzählung',
  orderedList: 'Nummerierte Liste',
  alignLeft: 'Linksbündig',
  alignCenter: 'Zentriert',
  alignRight: 'Rechtsbündig',
  alignJustify: 'Blocksatz',
  indent: 'Einzug vergrößern',
  outdent: 'Einzug verkleinern',
  link: 'Link einfügen',
  linkUrl: 'Link-Adresse',
  linkPlaceholder: 'https://',
  linkApply: 'Übernehmen',
  linkCancel: 'Abbrechen',
  linkRemove: 'Link entfernen',
  more: 'Mehr Formatierungen',
  undo: 'Rückgängig',
  redo: 'Wiederholen',
  fontFamily: 'Schriftart',
  fontSize: 'Schriftgröße',
  textColor: 'Textfarbe',
  highlight: 'Hervorheben',
  table: 'Tabelle einfügen',
  image: 'Bild einfügen',
  horizontalRule: 'Trennlinie',
  clearFormatting: 'Formatierung entfernen',
  unavailable: 'kommt mit dem Editor-Ausbau',
}

const COPY_EN: RichTextToolbarCopy = {
  toolbar: 'Text formatting',
  bold: 'Bold',
  italic: 'Italic',
  underline: 'Underline',
  strike: 'Strikethrough',
  block: 'Paragraph style',
  paragraph: 'Normal',
  h1: 'Heading 1',
  h2: 'Heading 2',
  h3: 'Heading 3',
  bulletList: 'Bulleted list',
  orderedList: 'Numbered list',
  alignLeft: 'Align left',
  alignCenter: 'Align centre',
  alignRight: 'Align right',
  alignJustify: 'Justify',
  indent: 'Increase indent',
  outdent: 'Decrease indent',
  link: 'Insert link',
  linkUrl: 'Link address',
  linkPlaceholder: 'https://',
  linkApply: 'Apply',
  linkCancel: 'Cancel',
  linkRemove: 'Remove link',
  more: 'More formatting',
  undo: 'Undo',
  redo: 'Redo',
  fontFamily: 'Font',
  fontSize: 'Font size',
  textColor: 'Text colour',
  highlight: 'Highlight',
  table: 'Insert table',
  image: 'Insert image',
  horizontalRule: 'Horizontal rule',
  clearFormatting: 'Clear formatting',
  unavailable: 'arrives with the editor build',
}

const COPY = {
  de: {
    title: 'Editor',
    description: 'Formatierungsleiste für den Texteditor, hier mit einem einfachen Platzhalter-Editor.',
    name: 'RichTextToolbar',
    toolbar: COPY_DE,
    captions: {
      compact: 'Compact: schmale Schublade',
      wide: 'Wide: breite Ansicht',
      touch: 'Touch: Telefon, eine scrollbare Zeile',
    },
    sample: 'Markiere einen Teil dieses Textes und probiere die Schaltflächen aus.',
    editor: 'Nachricht',
  },
  en: {
    title: 'Editor',
    description: 'Formatting toolbar for the text editor, shown with a plain stand-in editor.',
    name: 'RichTextToolbar',
    toolbar: COPY_EN,
    captions: {
      compact: 'Compact: narrow drawer',
      wide: 'Wide: full width',
      touch: 'Touch: phone, one scrollable row',
    },
    sample: 'Select part of this text and try the buttons.',
    editor: 'Message',
  },
} as const

export function CanonISections({ locale }: { locale: PreviewLocale }) {
  const copy = COPY[locale]
  return (
    <>
      <div className={styles.catalogueHeading}>
        <h2 id="canon-i-catalogue-title">{copy.title}</h2>
        <p>{copy.description}</p>
      </div>
      <div className={styles.layoutList}>
        <div className={styles.layoutSection} data-canon-i-section={copy.name}>
          <div className={styles.sectionHeading}>
            <h3>{copy.name}</h3>
          </div>
          <RichTextToolbarPreview
            captions={copy.captions}
            copy={copy.toolbar}
            editorLabel={copy.editor}
            sampleText={copy.sample}
          />
        </div>
      </div>
    </>
  )
}
