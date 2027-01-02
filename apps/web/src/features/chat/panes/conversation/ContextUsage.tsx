'use client'

import { useLocale, useTranslations } from 'next-intl'
import type { ChatRunDetails } from '@/lib/api/chat-run-details'
import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from '@/design-system'
import styles from './ContextUsage.module.css'
import { STAMP, formatDisplayStamp } from '@/i18n/formats'

/** Both surfaces read the exact same saved occupancy; a run sum is never a substitute. */
export function contextUsageValues(tokens: ChatRunDetails['tokens'], locale: string) {
  const format = (value: number | null | undefined) =>
    typeof value === 'number' && Number.isFinite(value) ? value.toLocaleString(locale) : '–'
  const used = tokens.context_used_tokens
  const cached = tokens.cached_input_tokens
  return {
    used: format(used), window: format(tokens.context_window_tokens), cached: format(cached),
    percent: typeof tokens.context_used_percent === 'number' && Number.isFinite(tokens.context_used_percent)
      ? Math.round(tokens.context_used_percent).toLocaleString(locale) : null,
    fresh: format(typeof used === 'number' && typeof cached === 'number' && cached <= used ? used - cached : null),
  }
}

export function ContextUsageDetails({ tokens }: { tokens: ChatRunDetails['tokens'] }) {
  const t = useTranslations('chat.runDetails')
  const locale = useLocale()
  const values = contextUsageValues(tokens, locale)
  return <section className={styles.details} aria-label={t('context')} data-sara-context-details="">
    <p>{t('contextUsage', { ...values, percent: values.percent ?? '–' })}</p>
    <p className={styles.cached}>{t('contextCached', { count: values.cached })}</p>
    <p className={styles.fresh}>{t('contextFresh', { count: values.fresh })}</p>
  </section>
}

/** Only 5.58-backed occurrences arrive here; a bare checkpoint never manufactures a notice. */
export function CompactionDetails({
  entries,
}: {
  entries: NonNullable<ChatRunDetails['compactions']>
}) {
  const t = useTranslations('chat.runDetails')
  const locale = useLocale()
  if (!entries.length) return null
  const number = (value: number | null | undefined) => (typeof value === 'number' && Number.isFinite(value) ? value.toLocaleString(locale) : '–')
  const reasons = {
    transcript_budget: 'compactionReasonBudget',
    provider_context_capacity: 'compactionReasonCapacity',
    read_notes_projection: 'compactionReasonNotes',
    read_reference_projection: 'compactionReasonReferences',
  } as const
  return (
    <section className={styles.details} aria-label={t('compactions')} data-sara-compactions="">
      <Accordion type="single" collapsible>
        <AccordionItem value="debugging">
          <AccordionTrigger>{t('debugging')}</AccordionTrigger>
          <AccordionContent>
            <h4>{t('compactions')}</h4>
            <Accordion type="multiple">
              {entries.map((entry) => (
                <AccordionItem key={entry.event_id} value={entry.event_id}>
                  <AccordionTrigger>
                    {t('compactionSummary', {
                      generation: number(entry.generation),
                      before: number(entry.tokens_before),
                      after: number(entry.tokens_after),
                    })}
                  </AccordionTrigger>
                  <AccordionContent>
                    <p>
                      {t('compactionAt', {
                        time: entry.occurred_at
                          ? formatDisplayStamp(locale, entry.occurred_at, undefined, { style: STAMP.full, plain: true })
                          : '–',
                      })}
                    </p>
                    <p>
                      {t('compactionReason', {
                        reason:
                          entry.reason && reasons[entry.reason]
                            ? t(reasons[entry.reason])
                            : t('reasonNotRecorded'),
                      })}
                    </p>
                    <p>
                      {t('compactionSize', {
                        before: number(entry.tokens_before),
                        after: number(entry.tokens_after),
                      })}
                    </p>
                    {entry.note_status && entry.note_status !== 'written' && (
                      <p>{t(entry.note_status === 'sources_changed' ? 'compactionSourcesChanged'
                        : entry.note_status === 'unfinished' ? 'compactionNoteUnfinished'
                        : entry.note_status === 'empty' ? 'compactionNoteEmpty'
                        : entry.note_status === 'not_asked' ? 'compactionNoteNotAsked' : 'compactionNoteFailed')}</p>
                    )}
                    <p>{t('compactionThreshold', {
                      effective: number(entry.effective_threshold_tokens),
                      configured: number(entry.configured_threshold_tokens),
                    })}</p>
                    <p>{t('compactionSizeSource', {
                      source: entry.size_counting_source === 'estimate' ? t('compactionSourceEstimate') : t('compactionNotReported'),
                    })}</p>
                    <p>{t('compactionTrigger', {
                      count: number(entry.trigger_input_tokens),
                      source: entry.trigger_count_source === 'provider' ? t('compactionSourceProvider')
                        : entry.trigger_count_source === 'estimate' ? t('compactionSourceEstimate') : t('compactionNotReported'),
                    })}</p>
                    <p>{t('compactionTriggerCache', {
                      cached: number(entry.trigger_cached_input_tokens), fresh: number(entry.trigger_new_input_tokens),
                    })}</p>
                    <p>{t('compactionReplacement', {
                      kind: entry.replacement_kind === 'pointers' ? t('compactionReplacementPointers')
                        : entry.replacement_kind === 'full_compaction' ? t('compactionReplacementFull')
                        : entry.replacement_kind === 'none' ? t('compactionReplacementNone') : t('compactionNotReported'),
                    })}</p>
                    {entry.model_window_too_small === true && <p>{t('compactionModelWindowTooSmall')}</p>}
                    <p>
                      {t('compactionGeneration', {
                        generation: number(entry.generation),
                        count: number(entry.message_count),
                      })}
                    </p>
                  </AccordionContent>
                </AccordionItem>
              ))}
            </Accordion>
          </AccordionContent>
        </AccordionItem>
      </Accordion>
    </section>
  )
}
