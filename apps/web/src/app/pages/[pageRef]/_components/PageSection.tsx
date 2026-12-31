'use client'

/**
 * One PageSpec section, rendered from persisted reads and sealed outputs (PPW-601/602).
 *
 * Every referenced section re-reads its exact pinned artifact/revision pair through Core; denied,
 * vanished or mismatched dependencies share one neutral response (L06 J7). Assets show only a
 * ready image slot, while linked documents embed a ready PDF and expose DOCX/PDF downloads.
 */

import { useTranslations } from 'next-intl'
import { Skeleton, StateNotice } from '@/design-system'
import { ChartViewer } from '@/features/artifacts/ChartViewer'
import { MarkdownBody } from '@/features/chat/panes/conversation/MarkdownBody'
import { useArtifactRevision } from '@/features/artifacts/data/artifact-revision'
import type {
  ArtifactOutputFormat,
  ArtifactReceipt,
  ArtifactRevisionParams,
} from '@/features/artifacts/types'
import type { PageSectionClient } from './page-spec'
import { useOutputBlob } from './use-output-blob'
import { OutputDownloadButton } from './OutputDownloadButton'
import styles from './pages.module.css'

type PageTranslate = ReturnType<typeof useTranslations<'chat.artifact.page.view'>>

function slotStatusLabel(t: PageTranslate, slot: ArtifactReceipt['outputs'][number]): string {
  return t(
    `outputState.${slot.state === 'ready' && slot.output_ref === null ? 'unavailable' : slot.state}`
  )
}

/** A ready slot is usable only when it carries the sealed output identity. */
function readySlot(
  receipt: ArtifactReceipt,
  formats: readonly ArtifactOutputFormat[]
): ArtifactReceipt['outputs'][number] | null {
  for (const format of formats) {
    const slot = receipt.outputs.find(
      (output) => output.format === format && output.state === 'ready' && output.output_ref !== null
    )
    if (slot !== undefined) return slot
  }
  return null
}

function NeutralSection({ note }: { note: string }) {
  return (
    <div className={styles.neutral}>
      <StateNotice kind="empty" message={note} />
    </div>
  )
}

function SectionLoading({ text }: { text: string }) {
  return (
    <div className={styles.loading} role="status">
      <span className="sr-only">{text}</span>
      <Skeleton className={styles.loadingBlock} />
    </div>
  )
}

function OutputImage({ outputRef, alt }: { outputRef: string; alt: string }) {
  const t = useTranslations('chat.artifact.page.view')
  const blob = useOutputBlob(outputRef)
  if (blob.kind === 'loading') {
    return <SectionLoading text={t('sectionLoading')} />
  }
  if (blob.kind === 'unavailable') {
    return <NeutralSection note={t('unavailable')} />
  }
  return <img src={blob.url} alt={alt} className={styles.image} />
}

function PdfPreview({ outputRef, title }: { outputRef: string; title: string }) {
  const t = useTranslations('chat.artifact.page.view')
  const blob = useOutputBlob(outputRef)
  if (blob.kind === 'loading') {
    return <SectionLoading text={t('pdfLoading')} />
  }
  if (blob.kind === 'unavailable') {
    return <NeutralSection note={t('pdfUnavailable')} />
  }
  return <iframe title={t('pdfTitle', { title })} src={blob.url} className={styles.pdf} />
}

function ReferencedSection({ section, title }: { section: PageSectionClient; title: string }) {
  const t = useTranslations('chat.artifact.page.view')
  const revisionRef = section.revision_ref
  const query = useArtifactRevision(revisionRef ?? null, { staleTime: 0 })

  if (revisionRef === undefined) {
    return <NeutralSection note={t('unavailable')} />
  }
  // A sealed child can still lose access; hide cached content until its own read is authorized.
  if (query.isPending || query.isFetching) {
    return <SectionLoading text={t('sectionLoading')} />
  }
  if (query.isError || query.data === undefined) {
    // Denied, vanished or broken — one neutral answer for all three (L06 J7).
    return <NeutralSection note={t('unavailable')} />
  }

  const { receipt } = query.data
  if (
    section.artifact_ref === undefined ||
    receipt.artifact_ref !== section.artifact_ref ||
    receipt.revision_ref !== revisionRef
  ) {
    // Preserve the exact page.v1 pair; never display a different accessible artifact by revision alone.
    return <NeutralSection note={t('unavailable')} />
  }
  const params: ArtifactRevisionParams = {
    artifact_ref: receipt.artifact_ref,
    revision_ref: receipt.revision_ref,
    operation_ref: receipt.operation_ref,
    state: receipt.state,
  }
  const caption = section.text

  if (section.kind === 'chart' || section.kind === 'diagram' || section.kind === 'presentation') {
    return (
      <figure className={styles.figure}>
        <div className={styles.fill}>
          <ChartViewer params={params} read={query.data} />
        </div>
        {caption !== undefined ? (
          <figcaption className={styles.caption}>{caption}</figcaption>
        ) : null}
      </figure>
    )
  }

  if (section.kind === 'asset') {
    const visual = readySlot(receipt, ['png', 'svg'])
    if (visual !== null) {
      return (
        <figure className={styles.figure} data-asset-preview-state="ready">
          <OutputImage outputRef={visual.output_ref!} alt={caption ?? title} />
          {caption !== undefined ? (
            <figcaption className={styles.caption}>{caption}</figcaption>
          ) : null}
        </figure>
      )
    }
    const pendingVisual = receipt.outputs.find(
      (output) => output.format === 'png' || output.format === 'svg'
    )
    return (
      <NeutralSection
        note={
          pendingVisual === undefined
            ? t('assetNotRequested')
            : t('assetOutput', { state: slotStatusLabel(t, pendingVisual) })
        }
      />
    )
  }

  const pdf = readySlot(receipt, ['pdf'])
  const docx = readySlot(receipt, ['docx'])
  const pdfSlot = receipt.outputs.find((output) => output.format === 'pdf')
  const docxSlot = receipt.outputs.find((output) => output.format === 'docx')
  if (pdf !== null || docx !== null || pdfSlot !== undefined || docxSlot !== undefined) {
    return (
      <div
        className={styles.document}
        data-document-render-state={
          pdf !== null
            ? 'ready'
            : pdfSlot === undefined
              ? 'not-requested'
              : pdfSlot.state === 'ready' && pdfSlot.output_ref === null
                ? 'unavailable'
                : pdfSlot.state
        }
      >
        {pdf !== null ? (
          <figure className={`${styles.figure} ${styles.fill}`}>
            <PdfPreview outputRef={pdf.output_ref!} title={title} />
            <OutputDownloadButton
              outputRef={pdf.output_ref!}
              label={t('download', { format: 'PDF' })}
              filename={`${title}.pdf`}
            />
          </figure>
        ) : pdfSlot !== undefined ? (
          <NeutralSection
            note={t('output', { format: 'PDF', state: slotStatusLabel(t, pdfSlot) })}
          />
        ) : null}
        {docx !== null ? (
          <OutputDownloadButton
            outputRef={docx.output_ref!}
            label={t('download', { format: 'DOCX' })}
            filename={`${title}.docx`}
          />
        ) : docxSlot !== undefined ? (
          <NeutralSection
            note={t('output', { format: 'DOCX', state: slotStatusLabel(t, docxSlot) })}
          />
        ) : null}
        {caption !== undefined ? <p className={styles.caption}>{caption}</p> : null}
      </div>
    )
  }

  return <NeutralSection note={t('documentNotRequested')} />
}

export function PageSection({ section, title }: { section: PageSectionClient; title: string }) {
  if (section.kind === 'text') {
    return <MarkdownBody content={section.text ?? ''} />
  }
  return <ReferencedSection section={section} title={title} />
}
