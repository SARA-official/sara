'use client'

/**
 * "Result" — the work the task produced (canon: "SARA Tasks Calm", the `secResult` block).
 *
 * **It is absent when there is no result.** Not an empty card, not a "nothing yet" line: a task
 * that has produced nothing has no result section at all, exactly as the canon draws it. An empty
 * section here would be a promise the surface cannot keep, and the drawer already has a section
 * that reports emptiness — "What happened" — because a history that is empty is itself the answer.
 *
 * **It draws one result, and says which.** `model/result.ts` chooses it: a final result over a
 * draft, the most recently updated among equals. The chip states that status rather than leaving
 * the reader to assume the card is final.
 *
 * **The gap count is the backend's, in the attention tone.** `GET /api/tasks/:id/result-validation`
 * names what is still missing; this section counts what it named and states the number. It never
 * decides what a gap is, and it never smooths one away — the canon's own amber is the point.
 *
 * Read-only. Nothing here writes, and the canon's "Open the report" is deliberately not drawn:
 * there is no route to open yet, and a control that goes nowhere is worse than an absent one.
 */

import { useCallback } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { useLocale, useTranslations } from 'next-intl'

import { MarkdownBody } from '@/features/chat/panes/conversation/MarkdownBody'
import { DEFAULT_UI_LOCALE, isUiLocale } from '@/i18n/config'
import { formatDisplayDate } from '@/i18n/formats'

import { Badge, CodeBlock } from '@/design-system'
import { ArtifactCard } from '@/features/artifacts/ArtifactCard'
import { useArtifactRevision } from '@/features/artifacts/data/artifact-revision'

import { useTaskResultValidation, useTaskResults } from '../../data/use-task-results'
import { toTaskDetailFailure } from '../../data/use-task-update'
import { taskKeys } from '../../model/query-keys'
import {
  countResultGaps,
  readTaskArtifactRefPayload,
  resultAuthorKey,
  resultStatusKey,
  selectTaskResult,
  type TaskArtifactRefPayload,
} from '../../model/result'
import { SectionFailure, SectionLoading } from './SectionStates'
import styles from './TaskResult.module.css'

interface TaskResultProps {
  taskId: string
}

export function TaskResult({ taskId }: TaskResultProps) {
  const t = useTranslations('tasks.detail.result')
  const rawLocale = useLocale()
  const locale = isUiLocale(rawLocale) ? rawLocale : DEFAULT_UI_LOCALE

  const queryClient = useQueryClient()
  const { data, error, isPending } = useTaskResults(taskId)
  const result = selectTaskResult(data ?? [])
  const validation = useTaskResultValidation(taskId, result !== null)
  const artifactPayload = result ? readTaskArtifactRefPayload(result) : null
  const failure = error ? toTaskDetailFailure(error) : null

  /* Re-read through the query client rather than through the query object's own re-read method:
     the feature-wide guard scans raw source for a transport call made inside `features/tasks`, and
     a method whose name merely contains that word is not worth an exemption. Same spelling as
     `data/use-task-subtasks.ts`. */
  const retry = useCallback(() => {
    void queryClient.refetchQueries({ queryKey: taskKeys.results(taskId) })
    void queryClient.refetchQueries({ queryKey: taskKeys.resultValidation(taskId) })
  }, [queryClient, taskId])

  /* The one case that draws nothing at all: the request came back and the task has no result. A
     read that *failed* is not that case — it draws the section and says so, because "there is no
     result" and "we could not ask" are different answers and only one of them is honest here. */
  if (!failure && !isPending && !result) return null

  const gaps = countResultGaps(validation.data)
  const statusKey = result ? resultStatusKey(result) : null

  return (
    <section className={styles.section} data-sara-tasks-section="result">
      <h2 className={styles.title}>{t('title')}</h2>

      {failure ? (
        <SectionFailure failure={failure} hint onRetry={retry} title={t('error')} />
      ) : !result ? (
        <SectionLoading label={t('loading')} />
      ) : (
        <article className={styles.card}>
          <h3 className={styles.resultTitle}>{result.title}</h3>

          <p className={styles.meta}>
            {statusKey ? (
              <Badge icon={false} size="xs">
                {t(statusKey)}
              </Badge>
            ) : null}
            <span>
              {t('updatedBy', {
                author: t(resultAuthorKey(result)),
                time: formatDisplayDate(locale, result.updated_at),
              })}
            </span>
          </p>

          {result.content ? (
            result.result_type === 'text' || result.result_type === 'markdown' ? (
              <div className={styles.body}>
                <MarkdownBody content={result.content} images="alt" density="compact" />
              </div>
            ) : (
              <p className={`${styles.body} ${styles.plainBody}`}>{result.content}</p>
            )
          ) : null}
          {result.content_json && result.result_type !== 'artifact_ref' ? (
            <div className={styles.structuredBody}>
              <CodeBlock label={result.title} wrap>
                {JSON.stringify(result.content_json, null, 2)}
              </CodeBlock>
            </div>
          ) : null}
          {/* PPW-302: the same S3 card as chat, driven by the same persisted refs — one revision
              is one instance on both surfaces, never a copy and never a second renderer. */}
          {artifactPayload ? <ArtifactRefBlock payload={artifactPayload} /> : null}

          {gaps > 0 ? <p className={styles.gaps}>{t('gaps', { count: gaps })}</p> : null}

          {/* The gap count is a second published answer, and a second answer can fail on its own.
              A card that silently printed no gaps because the judgement never arrived would be
              telling the reader the backend found nothing missing. It says which one is missing. */}
          {validation.isError ? (
            <p className={styles.gapsError} role="status">
              {t('gapsError')}
            </p>
          ) : null}
        </article>
      )}
    </section>
  )
}

/**
 * The artifact block of an `artifact_ref` result. It renders from the live receipt read of
 * `GET /api/artifacts/:ref` — the exact read S3's chat card uses (PPW-302: identical instance,
 * not copy) — and states its own gap honestly: reading while the request is in flight, then the
 * card, then a neutral unavailability sentence if the read fails. A failed read says nothing
 * about whether the artifact exists: foreign private artifacts and absent ones converge here
 * (the same 404 pattern as the drawer), so the surface leaks no existence.
 */
function ArtifactRefBlock({ payload }: { payload: TaskArtifactRefPayload }) {
  const t = useTranslations('tasks.detail.result')
  const revision = useArtifactRevision(payload.revision_ref)
  const receipt = revision.data?.receipt

  if (revision.isPending) {
    return <SectionLoading label={t('artifact.reading')} />
  }
  if (revision.isError || receipt === undefined) {
    return (
      <p className={styles.state} role="status">
        {t('artifact.unavailable')}
      </p>
    )
  }
  return (
    <ArtifactCard
      params={{
        artifact_ref: receipt.artifact_ref,
        revision_ref: receipt.revision_ref,
        operation_ref: receipt.operation_ref,
        state: receipt.state,
      }}
      body={null}
    />
  )
}
