'use client'

import { useEffect, useState } from 'react'
import { useTranslations } from 'next-intl'
import type { WikiRevision } from '@sara/contracts'
import {
  listWikiRevisions,
  ObjectWikiApiError,
  type ObjectWikiSemanticReview,
} from '@/lib/api/object-wiki'
import local from './dossier.module.css'
import { DossierFold } from './DossierFold'
import { parsedTime } from './dossier-model'
import { LoadingRows } from '../DetailBlocks'
import { StateNotice } from '@/design-system'
import { STAMP, formatDisplayStamp } from '@/i18n/formats'

/**
 * Lazy, read-only view of `GET /api/knowledge/wiki/:objectType/:objectId/revisions` (see
 * `apps/core/src/routes/object-wiki.ts`, `ObjectWikiItemActionService.listRevisions`). Revert is
 * intentionally not offered here: its migration
 * (`V20260918000000__wiki_au7_compensation_actions.sql`) is not applied in this environment, so the
 * live constraint would reject the write — the notice below says exactly that, not "coming soon".
 */
/**
 * Mirrors `WIKI_REVISION_HISTORY_LIMIT` in
 * `apps/core/src/services/semantic-memory/wiki/ObjectWikiItemActionContracts.ts`. Core hard-caps
 * the list at this many revisions and the route (`apps/core/src/routes/object-wiki.ts`) returns no
 * cursor to page past it, so a full page is shown with a truthful note instead of silently passing
 * for the complete history.
 */
const REVISION_HISTORY_DISPLAY_LIMIT = 100

function RevisionList({
  contactId,
  loadRevisions,
  statementFor,
  semanticReview,
  refreshKey,
}: {
  contactId: string
  loadRevisions: typeof listWikiRevisions
  statementFor?: (itemKey: string) => string | null
  semanticReview?: ObjectWikiSemanticReview | null
  refreshKey?: number
}) {
  const t2 = useTranslations('crm.contactsV2.dossier2')
  const [phase, setPhase] = useState<'loading' | 'ready' | 'error'>('loading')
  const [revisions, setRevisions] = useState<WikiRevision[]>([])
  const [error, setError] = useState<string | null>(null)
  const [retry, setRetry] = useState(0)

  useEffect(() => {
    let active = true
    setPhase('loading')
    setError(null)
    void loadRevisions({ objectType: 'contact', objectId: contactId })
      .then((result) => {
        if (!active) return
        setRevisions(result)
        setPhase('ready')
      })
      .catch((cause: unknown) => {
        if (!active) return
        setError(cause instanceof ObjectWikiApiError ? cause.message : null)
        setPhase('error')
      })
    return () => {
      active = false
    }
  }, [contactId, loadRevisions, refreshKey, retry])

  const when = (value: string) => {
    const parsed = parsedTime(value)
    return parsed ? formatDisplayStamp(null, parsed, undefined, { style: STAMP.medium, plain: true }) : value
  }

  const waiting = phase === 'loading'
  return (
    <>
      {semanticReview?.events.length ? (
        <section aria-labelledby="dossier-semantic-review-title">
          <p id="dossier-semantic-review-title" className={local.note}>
            {t2('history.semanticReview.title')}
          </p>
          <ul className={local.rows} data-testid="dossier-semantic-review-history">
            {semanticReview.events.map((event, index) => (
              <li
                key={`${event.candidate_id}:${index}`}
                data-testid="dossier-semantic-review-event"
              >
                <span className={local.rowId}>
                  {event.outcome === 'reworded'
                    ? t2('history.semanticReview.reworded')
                    : t2('history.semanticReview.rejected')}
                </span>
                <span className={local.rowLine}>
                  {event.outcome === 'reworded' && event.replacement_statement ? (
                    <span data-testid="dossier-semantic-review-statements">
                      <span>
                        {t2('history.beforeStatement')}: {event.original_statement}
                      </span>
                      {' → '}
                      <span>
                        {t2('history.afterStatement')}: {event.replacement_statement}
                      </span>
                    </span>
                  ) : (
                    <span>{event.original_statement}</span>
                  )}
                </span>
                <span className={local.rowWhen}>
                  <time dateTime={semanticReview.reviewed_at} title={semanticReview.reviewed_at}>
                    {t2('history.createdAt', { date: when(semanticReview.reviewed_at) })}
                  </time>
                </span>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      {waiting ? <LoadingRows label={t2('history.loadingLabel')} /> : null}
      {phase === 'error' ? (
        <StateNotice
          kind="error"
          message={error ?? t2('history.errorLabel')}
          action={{ label: t2('history.retry'), onAction: () => setRetry((value) => value + 1) }}
        />
      ) : null}
      {phase === 'ready' ? (
        revisions.length ? (
          <ul className={local.rows}>
            {revisions.map((revision) => {
              const statement = statementFor?.(revision.item_key) ?? null
              return (
                <li key={revision.revision_id} data-testid="dossier-revision">
                  <span className={local.rowId}>{t2(`history.action.${revision.action}`)}</span>
                  <span className={local.rowLine}>
                    <span>
                      {t2(`history.status.${revision.status}`)}
                      {!revision.statement_change && statement ? ` — ${statement}` : null}
                    </span>
                    {revision.statement_change ? (
                      <span className={local.rowSub} data-testid="dossier-revision-statements">
                        <span>
                          {t2('history.beforeStatement')}: {revision.statement_change.before}
                        </span>
                        {' → '}
                        <span>
                          {t2('history.afterStatement')}: {revision.statement_change.after}
                        </span>
                      </span>
                    ) : null}
                    <span className={local.rowSub}>
                      {t2('history.itemLabel', { id: revision.item_key })}
                      {revision.unit_id
                        ? ` · ${t2('history.unitLabel', { id: revision.unit_id })}`
                        : ''}
                    </span>
                    <span className={local.rowSub}>
                      {revision.applied_at
                        ? t2('history.appliedAt', { date: when(revision.applied_at) })
                        : t2('history.notApplied')}
                      {revision.reverts_revision_id
                        ? ` · ${t2('history.revertsNote', { id: revision.reverts_revision_id })}`
                        : ''}
                      {` · ${
                        revision.agent_origin
                          ? t2('history.agentAttribution', {
                              agentLabel: revision.agent_origin.agent_label,
                              approvalRef: revision.agent_origin.approval_ref,
                            })
                          : `${t2('history.editorLabel')}: ${revision.editor_user_id}`
                      }`}
                    </span>
                  </span>
                  <span className={local.rowWhen}>
                    <time dateTime={revision.created_at} title={revision.created_at}>
                      {t2('history.createdAt', { date: when(revision.created_at) })}
                    </time>
                  </span>
                </li>
              )
            })}
          </ul>
        ) : (
          <p>{t2('history.emptyLabel')}</p>
        )
      ) : null}
      {phase === 'ready' && revisions.length >= REVISION_HISTORY_DISPLAY_LIMIT ? (
        <p>{t2('history.cappedNote')}</p>
      ) : null}
      <p>{t2('history.revertUnavailable')}</p>
    </>
  )
}

export function RevisionHistory({
  contactId,
  loadRevisions = listWikiRevisions,
  statementFor,
  nested,
  semanticReview,
  refreshKey,
}: {
  contactId: string
  loadRevisions?: typeof listWikiRevisions
  /** The statement a revision's item key belongs to on the current page, when it is still there. */
  statementFor?: (itemKey: string) => string | null
  nested?: boolean
  semanticReview?: ObjectWikiSemanticReview | null
  refreshKey?: number
}) {
  const t2 = useTranslations('crm.contactsV2.dossier2')
  return (
    <DossierFold label={t2('history.title')} nested={nested} testId="dossier-revision-history">
      <RevisionList
        contactId={contactId}
        loadRevisions={loadRevisions}
        statementFor={statementFor}
        semanticReview={semanticReview}
        refreshKey={refreshKey}
      />
    </DossierFold>
  )
}
