'use client'

/**
 * "What happened" — the drawer's history section (canon: "SARA Tasks Calm", the `secAct` block).
 *
 * Collapsed at rest, because a task's past is the answer to a question the reader has not asked
 * yet: the header states how many entries there are, and opening it is the asking. The meta count
 * is therefore the section's whole content while it is closed, and it says "nothing yet" rather
 * than "0" when there is none.
 *
 * It reads its own section. The read model publishes a task's present, and a drawer that waited for
 * the list query to carry a history would publish more about every task in the list than any of
 * them needs. `data/use-task-history.ts` fetches it per open drawer; `model/history.ts` turns a
 * database revision into translation keys before it ever reaches this file. The readable sentence
 * uses Core's authorized actor label; raw revision data lives in the bottom disclosure.
 */

import { useCallback } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { useLocale, useTranslations } from 'next-intl'

import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from '@/design-system'
import { DEFAULT_UI_LOCALE, isUiLocale } from '@/i18n/config'
import { formatDisplayDate, formatDisplayTime } from '@/i18n/formats'
import { resolveClientTimezone } from '@/lib/locale-cookie'
import { STATUS_TRANSLATION_KEY } from '@sara/contracts'

import { useTaskHistory } from '../../data/use-task-history'
import { toTaskDetailFailure } from '../../data/use-task-update'
import { toTaskHistoryRows, type TaskHistoryRow } from '../../model/history'
import { taskKeys } from '../../model/query-keys'
import { SectionFailure, SectionLoading } from './SectionStates'
import { TechnicalDetails } from './TechnicalDetails'
import styles from './TaskHistory.module.css'

interface TaskHistoryProps {
  taskId: string
}

/** One history entry as a quiet line: a toned dot, the sentence, the time. Shared with the Activity block. */
export function TaskHistoryLine({ row }: { row: TaskHistoryRow }) {
  const t = useTranslations('tasks.detail.activity')
  const root = useTranslations()
  const rawLocale = useLocale()
  const locale = isUiLocale(rawLocale) ? rawLocale : DEFAULT_UI_LOCALE
  return (
    <li className={styles.row}>
      <span className={styles.dot} data-history-tone={row.tone} />
      <div className={styles.rowBody}>
        <div className={styles.rowHead}>
          <span className={styles.line}>
            {row.principalMailProvenance
              ? row.principalMailProvenance.name
                ? t('principalMail.named', { name: row.principalMailProvenance.name })
                : t('principalMail.generic')
              : row.statusChange
                ? t('sentence.statusChanged', {
                    actor: row.actorLabel ?? t(row.actorKindKey),
                    from: root(STATUS_TRANSLATION_KEY[row.statusChange.from]),
                    to: root(STATUS_TRANSLATION_KEY[row.statusChange.to]),
                  })
                : t(`sentence.${row.sentenceAction}`, {
                    actor: row.actorLabel ?? t(row.actorKindKey),
                    entity: t(
                      `sentenceEntity.${row.entityKey === 'entity.subtask' ? 'step' : 'task'}`
                    ),
                  })}
          </span>
          <time className={styles.time} dateTime={row.at}>
            {formatDisplayDate(locale, row.at)} ·{' '}
            {formatDisplayTime(locale, row.at, resolveClientTimezone())}
          </time>
        </div>
      </div>
    </li>
  )
}

export function TaskHistory({ taskId }: TaskHistoryProps) {
  const t = useTranslations('tasks.detail.activity')

  const queryClient = useQueryClient()
  const { data, error, isPending } = useTaskHistory(taskId)

  /* Re-read through the query client rather than through the query object's own re-read method:
     the feature-wide guard scans raw source for a transport call made inside `features/tasks`, and
     a method whose name merely contains that word is not worth an exemption. Same spelling as
     `data/use-task-subtasks.ts`. */
  const retry = useCallback(() => {
    void queryClient.refetchQueries({ queryKey: taskKeys.history(taskId) })
  }, [queryClient, taskId])
  const rows = toTaskHistoryRows(data ?? [])
  /* The same shape a failed edit reports, from the same converter: one drawer, one idea of what a
     failure is, and the backend rather than this file decides whether trying again is worth it. */
  const failure = error ? toTaskDetailFailure(error) : null

  /* The header carries the count while the section is closed, so a reader who never opens it still
     learns whether anything happened. An unanswered request states neither. */
  const meta = failure
    ? t('errorMeta')
    : isPending
      ? t('loading')
      : rows.length === 0
        ? t('none')
        : t('count', { count: rows.length })

  const count = meta ? <span className={styles.meta}>{meta}</span> : null

  return (
    <section className={styles.section} data-sara-tasks-section="activity">
      <Accordion collapsible type="single" variant="plain">
        <AccordionItem value="history">
          <AccordionTrigger aside={count}>
            <span className={styles.title}>{t('title')}</span>
          </AccordionTrigger>
          <AccordionContent>
            {failure ? (
              <SectionFailure failure={failure} hint onRetry={retry} title={t('error')} />
            ) : isPending ? (
              <SectionLoading label={t('loading')} />
            ) : rows.length === 0 ? (
              <p className={styles.state}>{t('empty')}</p>
            ) : (
              <ul className={styles.rows}>
                {rows.map((row) => (
                  <TaskHistoryLine key={row.id} row={row} />
                ))}
              </ul>
            )}
            {data && data.length > 0 ? (
              <TechnicalDetails data={data} label={t('technicalDetails')} />
            ) : null}
          </AccordionContent>
        </AccordionItem>
      </Accordion>
    </section>
  )
}
