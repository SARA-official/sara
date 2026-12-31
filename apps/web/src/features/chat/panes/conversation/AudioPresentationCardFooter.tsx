'use client'

/**
 * The quiet line under a deck that "Audio → Präsentation" made: where its transcript is, and which
 * template and version it was built with. A card that no such job produced gets nothing.
 *
 * The card finds its job by the deck's revision ref — the job read carries it, the message carries
 * it, nothing is matched by title or by time.
 */

import Link from 'next/link'
import { useTranslations } from 'next-intl'
import { useState } from 'react'

import { Button, Popover, PopoverContent, PopoverTrigger, SaraIcon } from '@/design-system'
import { formatClockRange } from '@/lib/file-size'
import { readProviderFailure } from '@/lib/provider-failure'
import {
  artifactCardActionLinkClassName,
  artifactCardTemplateMenuClassName,
  useEnclosingArtifactRevision,
} from '@/features/artifacts/ArtifactCard'
import { parseTemplatePin } from '@/features/artifacts/DeckPreview'

import { useAudioPresentationChat } from '../../data/audio-presentation-jobs'

export interface AudioPresentationCardFooterProps {
  revisionRef: string
  artifactRef?: string
  onSubmitResponseChoice?: ((value: string) => void) | null
  /** Class of the card's own quiet link, so the line uses the card's type and colour. */
  linkClassName?: string
}

/** Null when the card is not the result of an audio presentation job. */
export function useAudioPresentationCardFooter(revisionRef: string) {
  const { jobByRevisionRef } = useAudioPresentationChat()
  return jobByRevisionRef.get(revisionRef) ?? null
}

export function AudioPresentationCardDetails({ revisionRef }: AudioPresentationCardFooterProps) {
  const t = useTranslations('chat.audioPresentation.card')
  const { templateName } = useAudioPresentationChat()
  const job = useAudioPresentationCardFooter(revisionRef)
  if (!job) return null

  /* The revision's OWN stored pin (`<key>@<version>`) says what this deck was built with; a live
     job's current template can have moved on. A revision without a pin (or read outside a card)
     falls back to the job, so the line never claims a template it cannot prove. */
  const pin = parseTemplatePin(useEnclosingArtifactRevision()?.revision?.template_pin ?? null)
  const pinnedKey = pin?.key ?? job.template.key
  const name = templateName(pinnedKey) ?? pinnedKey
  const version = pin?.version ?? job.template.version
  return (
    <>
      <span>{t('template', { name, version })}</span>
      {job.source_kind !== 'text' &&
      job.source_kind !== 'document' &&
      job.missing_ranges.length > 0 ? (
        <span>
          {t('gap', {
            ranges: job.missing_ranges
              .map((range) => formatClockRange(range.from_seconds, range.to_seconds))
              .join(', '),
          })}
        </span>
      ) : null}
    </>
  )
}

/** The failed revision's plain German reason and the same start action used by the job card. */
const RENDER_FAILURE_TRANSLATION: Readonly<Record<string, string>> = {
  PresentationRenderError: 'outputInvalid',
  VALIDATION_FAILED: 'outputInvalid',
  RENDER_FAILED: 'renderFailed',
  MASTER_PAGE_UNAVAILABLE: 'masterPageUnavailable',
  CONTENT_OVERFLOW: 'contentOverflow',
  RENDER_STATE_CONFLICT: 'stateConflict',
  RENDER_CONTRACT_INVALID: 'contractInvalid',
  RENDERER_MISSING: 'rendererMissing',
  SOURCE_INVALID: 'sourceInvalid',
  PAYLOAD_LIMIT: 'payloadLimit',
  OUTPUT_INVALID: 'outputInvalid',
  RENDER_ATTEMPTS_EXHAUSTED: 'attemptsExhausted',
}

export interface AudioPresentationCardFailureProps {
  revisionRef: string
}

export function AudioPresentationCardFailure({
  revisionRef,
}: AudioPresentationCardFailureProps) {
  const t = useTranslations('chat.audioPresentation')
  const providerT = useTranslations('chat.notice')
  const { jobByRevisionRef, templateName, start } = useAudioPresentationChat()
  const job = jobByRevisionRef.get(revisionRef)
  if (!job || job.status !== 'failed') return null

  const error = job.error as
    | {
        code: string
        message: string
        message_de?: string | null
        details?: { render_error?: { code?: string; message?: string } } | null
      }
    | null
  const nested = error?.details?.render_error
  const match = error?.message_de?.match(/\(([^)]+)\):\s*(.+)$/u)
  const renderCode = nested?.code ?? match?.[1]
  const renderMessage = nested?.message ?? match?.[2] ?? ''
  const missingTitleZone =
    error?.code === 'RENDER_FAILED' &&
    ['PresentationRenderError', 'OUTPUT_INVALID', 'VALIDATION_FAILED'].includes(renderCode ?? '') &&
    /no ['"]body['"] zone for a ['"]title['"] slide/iu.test(renderMessage)
  const safeGerman = error?.message_de
    ?.replace(/\s*\([^)]+\):.*$/u, '')
    .replace(/\s*\([A-Z0-9_]{3,}\)\s*$/u, '')
    .trim()
  const renderFailureKey = renderCode ? RENDER_FAILURE_TRANSLATION[renderCode] : undefined
  const retryAssetId =
    job.asset_id && job.source_kind !== 'text' && job.source_kind !== 'document'
      ? job.asset_id
      : null
  const providerFailure = readProviderFailure(job.error)
  const reason = providerFailure
    ? providerT('providerFailed', providerFailure)
    : missingTitleZone
    ? t('renderFailure.titleTextZone', {
        template: templateName(job.template.key) ?? job.template.key,
      })
    : renderFailureKey
      ? t(`renderFailure.${renderFailureKey}`)
      : safeGerman || t('renderFailure.unknown')

  return (
    <div data-artifact-failure-content="">
      <p>{reason}</p>
      {retryAssetId ? (
        <Button variant="secondary" size="sm" align="start" onClick={() => start(retryAssetId, job.template.key)}>
          {t('retry')}
        </Button>
      ) : null}
    </div>
  )
}

/** User actions stay on the card face beside Present/Download, outside its Details disclosure. */
export function AudioPresentationCardActions({
  revisionRef,
  artifactRef,
  onSubmitResponseChoice,
  linkClassName,
}: AudioPresentationCardFooterProps) {
  const t = useTranslations('chat.audioPresentation.card')
  const { templateChoices, templateName } = useAudioPresentationChat()
  const job = useAudioPresentationCardFooter(revisionRef)
  const revision = useEnclosingArtifactRevision()
  const pin = parseTemplatePin(revision?.revision?.template_pin ?? null)
  const currentTemplateKey = pin?.key ?? job?.template.key ?? null
  const currentTemplateName =
    (currentTemplateKey ? templateName(currentTemplateKey) : null) ??
    templateChoices?.templates.find((template) => template.key === currentTemplateKey)?.name ??
    currentTemplateKey
  const choices = templateChoices?.templates ?? []
  const canChangeTemplate = Boolean(artifactRef && onSubmitResponseChoice && choices.length > 0)
  const [templateOpen, setTemplateOpen] = useState(false)
  const actionClassName = linkClassName ?? artifactCardActionLinkClassName

  const templateAction = artifactRef ? (
    <Popover open={templateOpen} onOpenChange={setTemplateOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          className={actionClassName}
          aria-label={
            currentTemplateName
              ? t('templateCurrent', { name: currentTemplateName })
              : t('templateUnknown')
          }
          aria-expanded={templateOpen}
          disabled={!canChangeTemplate}
          title={
            !canChangeTemplate
              ? `${currentTemplateName
                  ? t('templateCurrent', { name: currentTemplateName })
                  : t('templateUnknown')} — ${t('templateChangeUnavailable')}`
              : currentTemplateName
                ? t('templateCurrent', { name: currentTemplateName })
                : t('templateUnknown')
          }
          data-template-action
        >
          <SaraIcon name="action.changeTemplate" size="sm" decorative />
          <span>
            {currentTemplateName
              ? t('templateCurrent', { name: currentTemplateName })
              : t('templateUnknown')}
          </span>
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" sideOffset={4} className={artifactCardTemplateMenuClassName}>
        {choices.map((template) => (
          <Button
            key={template.key}
            variant="ghost"
            size="sm"
            align="start"
            onClick={() => {
              setTemplateOpen(false)
              onSubmitResponseChoice?.(
                `Bitte ändere die Vorlage der Präsentation ${artifactRef} auf ${template.key}.`
              )
            }}
          >
            {template.name}
          </Button>
        ))}
      </PopoverContent>
    </Popover>
  ) : null

  return (
    <>
      {templateAction}
      {job?.transcript_asset_id ? (
        <Link className={actionClassName} href={`/dam?asset=${job.transcript_asset_id}`}>
          {t('openTranscript')}
        </Link>
      ) : null}
    </>
  )
}
