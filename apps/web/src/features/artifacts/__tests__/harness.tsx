/**
 * Shared harness for the artifacts feature tests.
 *
 * Mirrors `features/chat/panes/conversation/__tests__/test-harness.tsx`: the catalogue the panes
 * read is faked from the same key set the wiring patch asks Main to add to
 * `messages/{en,de}/chat.json`, so a test that passes here is a test of the copy contract and not
 * of a paraphrase. Everything else is the real implementation.
 */

import type { ReactElement } from 'react'
import { render, type RenderResult } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'

import type { ApiErrorParam } from '@sara/contracts'

import deCatalogue from '../../../../messages/de/chat.json'
import enCatalogue from '../../../../messages/en/chat.json'

import type { ArtifactRevisionParams } from '../types'

/** The `chat.artifact` subtree, both locales, exactly as `SEMANTIC-WIRING.patch.md` lists it. */
export const artifactTestMessages = {
  en: {
    chat: {
      artifact: {
        card: {
          label: 'Artifact',
          open: 'Open {title}',
          close: 'Close {title}',
          showPreview: 'Show preview',
          hidePreview: 'Hide preview',
        },
        state: {
          ready: 'Ready',
          queued: 'Queued',
          rendering: 'Rendering',
          partial: 'Partially ready',
          failed: 'Failed',
          cancelled: 'Cancelled',
          validating: 'Validating',
        },
        chart: {
          label: 'Artifact chart',
          loading: 'Loading chart',
          fetchFailed: 'Chart could not be loaded',
          policyBlocked: 'Chart source was rejected by the policy',
          renderFailed: 'Chart could not render',
          resizeFailed: 'Chart could not resize',
          sourceData: 'Source data',
          sourceDataCaption:
            'Source data for {title} · {count, plural, one {# row} other {# rows}}',
          nullCell: 'No value (null)',
          missingCell: 'Not present',
          emptyStringCell: 'Empty string',
          emptyData: 'No source rows',
          emptyRow: 'No fields',
        },
        diagram: {
          label: 'Artifact diagram',
          loading: 'Loading diagram',
          fetchFailed: 'Diagram could not be loaded',
          renderFailed: 'Diagram could not render',
          policyBlocked: 'Diagram source was rejected by the policy',
        },
        document: {
          previewAlt: 'First page of {title}',
          openPdf: '{title} · Open full PDF',
          previewLoading: 'Loading the document preview.',
          previewUnavailable: 'The first-page preview is unavailable.',
          pdfUnavailable: 'The PDF could not be opened.',
          label: 'Artifact document',
          loading: 'Loading document',
          fetchFailed: 'Document could not be loaded',
          policyBlocked: 'Document source was rejected by the policy',
        },
        deck: {
          viewSlides: 'Slides',
          viewOutline: 'Outline',
          tabsLabel: 'View',
          outlineList: 'Deck outline',
          present: 'Present',
          presentTitle: 'Presentation',
          notes: 'Notes',
          exitPresent: 'Exit',
          label: 'Artifact deck',
          loading: 'Loading deck',
          fetchFailed: 'Deck could not be loaded',
          policyBlocked: 'Deck source was rejected by the policy',
          pageImageLoading: 'Loading slide preview',
          pageImageUnavailable:
            'The slide image could not be loaded. The text preview shows this slide.',
          textPreview: 'Text preview',
          previous: 'Previous',
          next: 'Next',
          previousSlide: 'Previous slide',
          nextSlide: 'Next slide',
          slideStatus: 'Slide {current} of {total}',
          slideOverview: 'Slide overview',
          slideOverviewItem: 'Slide {current}: {title}',
          emptyPreview: 'No slides to preview.',
          moreBullets: '+{count, number} more',
          slideImageCount: '{count, plural, one {# slide image} other {# slide images}}',
        },
        page: {
          label: 'Artifact page',
          open: 'Open page',
          view: enCatalogue.artifact.page.view,
        },
        download: {
          menu: 'Download',
          action: 'Download {format}',
          failed: 'Output download failed',
        },
        details: {
          toggle: 'Details',
          templatePin: 'Template pin',
          createdAt: 'Created',
        },
      },
    },
  },
  de: {
    chat: {
      artifact: {
        card: {
          label: 'Artefakt',
          open: '{title} öffnen',
          close: '{title} schließen',
          showPreview: 'Vorschau anzeigen',
          hidePreview: 'Vorschau ausblenden',
        },
        state: {
          ready: 'Bereit',
          queued: 'Eingereiht',
          rendering: 'Wird gerendert',
          partial: 'Teilweise bereit',
          failed: 'Fehlgeschlagen',
          cancelled: 'Abgebrochen',
          validating: 'Wird geprüft',
        },
        chart: {
          label: 'Artefakt-Diagramm',
          loading: 'Diagramm wird geladen',
          fetchFailed: 'Diagramm konnte nicht geladen werden',
          policyBlocked: 'Diagrammquelle von der Richtlinie abgelehnt',
          renderFailed: 'Diagramm konnte nicht gerendert werden',
          resizeFailed: 'Diagramm konnte nicht neu skaliert werden',
          sourceData: 'Quelldaten',
          sourceDataCaption:
            'Quelldaten für {title} · {count, plural, one {# Zeile} other {# Zeilen}}',
          nullCell: 'Kein Wert (null)',
          missingCell: 'Nicht vorhanden',
          emptyStringCell: 'Leere Zeichenfolge',
          emptyData: 'Keine Quelldatenzeilen',
          emptyRow: 'Keine Felder',
        },
        diagram: {
          label: 'Artefakt-Diagramm',
          loading: 'Diagramm wird geladen',
          fetchFailed: 'Diagramm konnte nicht geladen werden',
          renderFailed: 'Diagramm konnte nicht gerendert werden',
          policyBlocked: 'Diagrammquelle wurde von der Richtlinie abgelehnt',
        },
        document: {
          previewAlt: 'Erste Seite von {title}',
          openPdf: '{title} · Ganzes PDF öffnen',
          previewLoading: 'Die Dokumentvorschau wird geladen.',
          previewUnavailable: 'Die Vorschau der ersten Seite ist nicht verfügbar.',
          pdfUnavailable: 'Das PDF konnte nicht geöffnet werden.',
          label: 'Artefakt-Dokument',
          loading: 'Dokument wird geladen',
          fetchFailed: 'Dokument konnte nicht geladen werden',
          policyBlocked: 'Dokumentquelle von der Richtlinie abgelehnt',
        },
        deck: {
          viewSlides: 'Folien',
          viewOutline: 'Gliederung',
          tabsLabel: 'Ansicht',
          outlineList: 'Gliederung der Präsentation',
          present: 'Präsentieren',
          presentTitle: 'Präsentation',
          notes: 'Notizen',
          exitPresent: 'Beenden',
          label: 'Artefakt-Präsentation',
          loading: 'Präsentation wird geladen',
          fetchFailed: 'Präsentation konnte nicht geladen werden',
          policyBlocked: 'Präsentationsquelle von der Richtlinie abgelehnt',
          pageImageLoading: 'Folienvorschau wird geladen',
          pageImageUnavailable:
            'Das Folienbild konnte nicht geladen werden. Die Textvorschau zeigt diese Folie.',
          textPreview: 'Textvorschau',
          previous: 'Zurück',
          next: 'Weiter',
          previousSlide: 'Vorherige Folie',
          nextSlide: 'Nächste Folie',
          slideStatus: 'Folie {current} von {total}',
          slideOverview: 'Folienübersicht',
          slideOverviewItem: 'Folie {current}: {title}',
          emptyPreview: 'Keine Folien für die Vorschau.',
          moreBullets: '+{count, number} weitere',
          slideImageCount: '{count, plural, one {# Folienbild} other {# Folienbilder}}',
        },
        page: {
          label: 'Artefaktseite',
          open: 'Seite öffnen',
          view: deCatalogue.artifact.page.view,
        },
        download: {
          menu: 'Herunterladen',
          action: 'Herunterladen ({format})',
          failed: 'Download des Outputs fehlgeschlagen',
        },
        details: {
          toggle: 'Details',
          templatePin: 'Vorlagen-Pin',
          createdAt: 'Erstellt',
        },
      },
    },
  },
} as const

export function renderWithIntl(ui: ReactElement, locale: 'en' | 'de' = 'en'): RenderResult {
  return render(ui, {
    wrapper: ({ children }) => (
      <NextIntlClientProvider locale={locale} messages={artifactTestMessages[locale]}>
        {children}
      </NextIntlClientProvider>
    ),
  })
}

/* The persisted shapes the backend can actually produce: the revision ref is the uuid primary key
   (DDL finding, contract 102), the instance ref is an `art_` public id. */
export const VALID_REVISION_REF = '3f2b7a10-9c4d-4e5f-8a6b-1d2c3e4f5a6b'
export const VALID_ARTIFACT_REF = 'art_abcdefghjkmnpqrstuvwxy'

export function artifactParams(
  overrides: Partial<ArtifactRevisionParams> = {}
): ArtifactRevisionParams {
  return {
    artifact_ref: VALID_ARTIFACT_REF,
    revision_ref: VALID_REVISION_REF,
    operation_ref: null,
    state: 'ready',
    ...overrides,
  }
}

/** Overrides may blank a param with `undefined` — the backend simply omits the key then. */
export function artifactMessageParams(
  params: Record<string, ApiErrorParam | undefined> = {}
): Record<string, ApiErrorParam> {
  const merged: Record<string, ApiErrorParam | undefined> = {
    artifact_revision_ref: VALID_REVISION_REF,
    artifact_ref: VALID_ARTIFACT_REF,
    artifact_state: 'ready',
    ...params,
  }
  return Object.fromEntries(
    Object.entries(merged).filter(([, value]) => value !== undefined)
  ) as Record<string, ApiErrorParam>
}
