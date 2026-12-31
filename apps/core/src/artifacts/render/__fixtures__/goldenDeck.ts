/**
 * The golden deck of the presentation fit-to-zone byte-identity guard.
 *
 * One representative deck that exercises every layout of `presentation.v1` — title (with a cover
 * body), bullets (with a body paragraph), figure (with a caption), split, table and metrics — and
 * speaker notes on several slides. It renders with the built-in `business@1` theme, which is
 * exactly `PRESENTATION_THEME` (`presentationTemplate.test.ts` pins that equality).
 *
 * The captured outputs of THIS deck are the baseline every existing deck and every built-in
 * template must keep matching: `golden-deck.html`, `golden-pptx.sha256.txt`, `golden-slide2.xml`.
 * Nothing here may change without a deliberate, owner-visible re-capture.
 */
import type { PresentationSpec } from '../presentationSpec'

/** Valid 1×1 PNG, inline so the golden deck needs no owner artifacts and no filesystem reads. */
export const GOLDEN_FIGURE_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=',
  'base64'
)

export const GOLDEN_ARTIFACT_REF = `art_${'abcdefghjkmnpqrstuvwxyz2'.slice(0, 22)}`
export const GOLDEN_REVISION_REF = '11111111-2222-4333-8444-555555555555'

export function goldenDeckSpec(): PresentationSpec {
  return {
    schema: 'presentation.v1',
    title: 'Golden Deck',
    slides: [
      {
        layout: 'title',
        title: 'Vertrieb Q3: drei Abschlüsse tragen das Quartal',
        body: 'Aufnahme vom 9. Oktober 2026, 14 Minuten',
        notes: 'Begrüßung und Einordnung der Aufnahme.',
      },
      {
        layout: 'bullets',
        title: 'Die Kernaussage und was sie trägt',
        body: 'Zusammenfassung der Aufnahme in einem Satz.',
        bullets: [
          'Drei Abschlüsse im September',
          'Pipeline deckt das vierte Quartal',
          'Zwei Angebote warten auf Freigabe',
        ],
        notes: 'Hier steht die Begründung der Reihenfolge.',
      },
      {
        layout: 'figure',
        title: 'Umsatz nach Monat',
        body: 'Abbildung aus dem Bericht, Werte in Tausend Euro.',
        figure: {
          artifact_ref: GOLDEN_ARTIFACT_REF,
          revision_ref: GOLDEN_REVISION_REF,
          format: 'png',
        },
      },
      {
        layout: 'split',
        title: 'Vorher und nachher',
        body: 'Manuelle Pflege\nVier Stunden je Woche',
        bullets: ['Automatischer Import', 'Eine Stunde je Woche'],
      },
      {
        layout: 'table',
        title: 'Entscheidungen und Zuständigkeiten',
        headers: ['Aufgabe', 'Zuständig', 'Fällig bis'],
        rows: [
          ['Angebot nachfassen', 'Vertrieb', '17.10.2026'],
          ['Preisliste prüfen', 'Controlling', '24.10.2026'],
        ],
        notes: 'Die Termine wurden in der Aufnahme genannt.',
      },
      {
        layout: 'metrics',
        title: 'Kennzahlen des Quartals',
        metrics: [
          { label: 'Beispiel: Umsatz im September', value: '148 T€' },
          { label: 'Beispiel: Offene Angebote', value: '2' },
        ],
      },
    ],
  }
}
