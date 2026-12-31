'use client'

/**
 * The presentation of a recording in the DAM inspector, compact: one state line, the actions as
 * buttons, and everything technical (the job's full reason, template, transcript decision, model,
 * failure diagnostics) behind one "Details" disclosure. Same job and actions as the Work surface
 * (`WorkAudioPresentationStatus`), only drawn for a narrow side panel.
 */

import { useEffect, useState } from 'react'
import Link from 'next/link'
import { useFormatter, useTranslations } from 'next-intl'
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
  Button,
  SaraIcon,
  Spinner,
  StateNotice,
} from '@/design-system'
import { getArtifactRevision } from '@/features/artifacts/data/artifact-revision'
import { downloadArtifactOutput } from '@/features/artifacts/data/artifact-outputs'
import type { ArtifactOutputSlot } from '@/features/artifacts/types'
import {
  presentationFailureReason,
  presentationPartialReason,
  presentationStartError,
} from '@/features/work/WorkAudioPresentation'
import {
  audioPresentationIsRunning,
  useAudioPresentationTemplateChoices,
  type AudioPresentationJob,
  type AudioPresentationState,
} from '@/lib/audio-presentation'
import styles from './DamPresentationStatus.module.css'

/** What a partial run left out, in one short phrase per kind (the full text is in Details). */
const INCOMPLETE_SHORT: Record<string, string> = {
  PRESENTATION_FIELD_SHORTENED: 'shortened',
  CONTENT_CONDENSED_FOR_SLIDE_COUNT: 'shortened',
  CONTENT_SLIDE_COUNT_DEVIATION: 'slideCount',
  FACTS_NOT_IN_PRESENTATION: 'unverified',
}

/**
 * Core's German reason repeats itself (the same "shortened on these slides" sentence once per
 * incomplete item). Keep every sentence once; a sentence whose content after its lead-in is already
 * contained in an earlier one is dropped.
 */
export function dedupeReason(text: string): string[] {
  const sentences = text
    .split(/(?<=[.;!?])\s+(?=[A-ZÄÖÜ„"])/u)
    .map((sentence) => sentence.trim())
    .filter(Boolean)
  const kept: string[] = []
  const core = (sentence: string) =>
    sentence
      .replace(/^[^:–]{0,60}[:–]\s*/u, '')
      .replace(/\s+/g, ' ')
      .toLocaleLowerCase()
  for (const sentence of sentences) {
    const body = core(sentence)
    if (
      body.length > 0 &&
      kept.some(
        (previous) => core(previous).includes(body) || previous.toLocaleLowerCase().includes(body)
      )
    )
      continue
    kept.push(sentence)
  }
  return kept
}

function Downloads({
  job,
  onFailed,
}: {
  job: AudioPresentationJob
  onFailed: (failed: boolean) => void
}) {
  const t = useTranslations('work.presentation')
  const [slots, setSlots] = useState<ArtifactOutputSlot[] | null>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const revisionRef = job.artifact?.revision_ref ?? null
  useEffect(() => {
    if (!revisionRef) return
    let active = true
    getArtifactRevision(revisionRef)
      .then((read) => {
        if (active) setSlots(read.receipt.outputs)
      })
      .catch(() => {
        if (active) setSlots([])
      })
    return () => {
      active = false
    }
  }, [revisionRef])
  const ready = (slots ?? []).filter(
    (slot) =>
      (slot.format === 'pdf' || slot.format === 'pptx') &&
      job.outputs.includes(slot.format) &&
      slot.state === 'ready' &&
      slot.output_ref !== null
  )
  return (
    <>
      {ready.map((slot) => (
        <Button
          key={slot.format}
          variant="secondary"
          size="xs"
          loading={busy === slot.format}
          disabled={busy !== null}
          onClick={() => {
            setBusy(slot.format)
            onFailed(false)
            downloadArtifactOutput(slot.output_ref!, slot.format)
              .catch(() => onFailed(true))
              .finally(() => setBusy(null))
          }}
        >
          {t('download', { format: slot.format.toUpperCase() })}
        </Button>
      ))}
    </>
  )
}

export function DamPresentationStatus({ presentation }: { presentation: AudioPresentationState }) {
  const t = useTranslations('work.presentation')
  const d = useTranslations('dam.presentation')
  const formatter = useFormatter()
  const [downloadFailed, setDownloadFailed] = useState(false)
  const { job, readFailed, pending, actionError, transcriptChoice } = presentation
  const finished = job?.status === 'done' || job?.status === 'partial'
  const choices = useAudioPresentationTemplateChoices(Boolean(finished && job?.template))
  if (!presentation.loaded) return null

  const running = audioPresentationIsRunning(job)
  const templateName = job?.template
    ? (choices?.templates.find((template) => template.key === job.template?.key)?.name ??
      job.template.key)
    : null
  const retryOutputs = job
    ? (job.outputs_requested ??
      job.outputs.filter(
        (format): format is 'pptx' | 'pdf' => format === 'pptx' || format === 'pdf'
      ))
    : undefined
  const retry = () =>
    void presentation.start(
      job?.template?.key ?? null,
      retryOutputs?.length ? retryOutputs : undefined
    )

  const headline = !job
    ? null
    : running
      ? job.status === 'transcribing' && job.progress.segments_total > 0
        ? t('state.transcribingProgress', {
            done: job.progress.segments_done,
            total: job.progress.segments_total,
          })
        : job.status === 'queued'
          ? t('state.queued')
          : job.status === 'transcribing'
            ? t('state.transcribing')
            : job.status === 'outlining'
              ? t('state.outlining')
              : t('state.rendering')
      : job.status === 'done'
        ? job.title
          ? t('state.doneTitled', { title: job.title })
          : t('state.done')
        : job.status === 'partial'
          ? d('partial')
          : job.status === 'failed'
            ? t('state.failed', { reason: presentationFailureReason(t, job) })
            : t('state.cancelled')

  const shortNotes =
    job?.status === 'partial'
      ? [...new Set((job.incomplete ?? []).map((item) => INCOMPLETE_SHORT[item.code] ?? 'other'))]
      : []
  if (job?.status === 'partial' && shortNotes.length === 0 && job.missing_ranges.length > 0)
    shortNotes.push('notTranscribed')
  const partialReason = job?.status === 'partial' ? presentationPartialReason(job) : null
  const reasonSentences = partialReason ? dedupeReason(partialReason) : []
  const failureLines = job
    ? [job.retry?.error, job.status === 'failed' ? job.error : null]
        .filter(Boolean)
        .map((error) =>
          [error?.code, error?.message].filter((v) => typeof v === 'string' && v).join(': ')
        )
    : []
  const hasDetails = Boolean(
    job &&
    (reasonSentences.length ||
      templateName ||
      job.transcript_asset_id ||
      job.effective ||
      job.transcript_reused_from ||
      failureLines.length)
  )

  return (
    <section aria-label={d('title')} className={styles.root}>
      {headline ? (
        <p role="status" data-status={job?.status} className={styles.headline}>
          {running ? (
            <Spinner size="sm" decorative />
          ) : job?.status === 'done' ? (
            <span className={styles.success}>
              <SaraIcon name="status.success" size="sm" decorative />
            </span>
          ) : job?.status === 'partial' || job?.status === 'failed' ? (
            <span className={styles.warning}>
              <SaraIcon name="status.warning" size="sm" decorative />
            </span>
          ) : null}
          <span className={styles.headlineText}>
            <span className={styles.strong}>{headline}</span>
            {shortNotes.length ? (
              <span className={styles.quiet}>
                {' '}
                · {shortNotes.map((note) => d(`notes.${note}`)).join(' · ')}
              </span>
            ) : null}
            {running && job?.retry ? (
              <span className={styles.retrying}>{d('retrying')}</span>
            ) : null}
          </span>
        </p>
      ) : null}

      {job && (finished || running || job.status === 'failed' || job.status === 'cancelled') ? (
        <div className={styles.actions}>
          {finished && job.artifact ? <Downloads job={job} onFailed={setDownloadFailed} /> : null}
          {running ? (
            <Button
              variant="ghost"
              size="xs"
              disabled={pending !== null}
              onClick={() => void presentation.cancel()}
            >
              {t('cancel')}
            </Button>
          ) : null}
          {job.status === 'failed' || job.status === 'partial' ? (
            <Button variant="ghost" size="xs" disabled={pending !== null} onClick={retry}>
              {t('retry')}
            </Button>
          ) : null}
          {job.status === 'cancelled' ? (
            <Button variant="ghost" size="xs" disabled={pending !== null} onClick={retry}>
              {t('again')}
            </Button>
          ) : null}
        </div>
      ) : null}
      {downloadFailed ? <StateNotice kind="error" message={t('downloadFailed')} /> : null}

      {allowTranscriptChoice(transcriptChoice) ? (
        <div role="group" className={styles.question}>
          <p>
            {t('existingTranscriptQuestion', {
              name: transcriptChoice!.name,
              availableSince: transcriptChoice!.available_since
                ? formatter.dateTime(new Date(transcriptChoice!.available_since), {
                    dateStyle: 'medium',
                  })
                : t('unknownDate'),
              model: transcriptChoice!.model || t('unknownModel'),
            })}
          </p>
          <div className={styles.actions}>
            <Button
              variant="secondary"
              size="xs"
              disabled={pending !== null}
              onClick={() => void presentation.chooseTranscript('reuse')}
            >
              {t('reuseTranscript')}
            </Button>
            <Button
              variant="ghost"
              size="xs"
              disabled={pending !== null}
              onClick={() => void presentation.chooseTranscript('fresh')}
            >
              {t('transcribeAgain')}
            </Button>
          </div>
        </div>
      ) : null}

      {readFailed ? (
        <StateNotice
          kind="error"
          message={t('readFailed')}
          action={
            running
              ? null
              : { label: t('readAgain'), onAction: () => void presentation.retryRead() }
          }
        />
      ) : null}
      {actionError ? (
        <StateNotice kind="error" message={presentationStartError(t, actionError)} />
      ) : null}

      {hasDetails && job ? (
        <Accordion type="single" collapsible variant="plain">
          <AccordionItem value="details">
            <AccordionTrigger>{d('details')}</AccordionTrigger>
            <AccordionContent contentClassName={styles.details}>
              {reasonSentences.length ? (
                <ul className={styles.reasons}>
                  {reasonSentences.map((sentence, index) => (
                    <li key={index}>{sentence}</li>
                  ))}
                </ul>
              ) : null}
              {templateName ? (
                <p>{d('template', { name: templateName, version: job.template!.version })}</p>
              ) : null}
              {job.transcript_reused_from ? (
                <p>
                  {t('transcriptSource', {
                    name: job.transcript_reused_from.name,
                    model: job.transcript_reused_from.model || t('unknownModel'),
                    date: job.transcript_reused_from.uploaded_at
                      ? formatter.dateTime(new Date(job.transcript_reused_from.uploaded_at), {
                          dateStyle: 'medium',
                        })
                      : t('unknownDate'),
                  })}
                </p>
              ) : null}
              {job.effective ? (
                <p>
                  {t('effectiveTranscriptDecision', {
                    mode: t(`transcriptMode.${job.effective.existing_transcript_mode}`),
                    choice: job.effective.transcript_choice
                      ? t(`transcriptChoice.${job.effective.transcript_choice}`)
                      : t('transcriptChoice.none'),
                    check: t(`transcriptCheck.${job.effective.transcript_check_status}`),
                  })}
                </p>
              ) : null}
              {job.retry && !running ? <p>{d('earlierAttemptFailed')}</p> : null}
              {failureLines.map((line, index) => (
                <p key={`f-${index}`} className={styles.failure}>
                  {line}
                </p>
              ))}
              {job.transcript_asset_id ? (
                <Link
                  className={styles.link}
                  href={`/dam?asset=${encodeURIComponent(job.transcript_asset_id)}`}
                >
                  {t('openTranscript')}
                </Link>
              ) : null}
            </AccordionContent>
          </AccordionItem>
        </Accordion>
      ) : null}
    </section>
  )
}

function allowTranscriptChoice(choice: AudioPresentationState['transcriptChoice']): boolean {
  return Boolean(choice)
}
