'use client'

import { useEffect, useState, type ReactNode } from 'react'
import Link from 'next/link'
import { useTranslations } from 'next-intl'
import type { WikiEvidencePeekResponse, WikiSourceCitation } from '@sara/contracts'
import { ObjectWikiApiError } from '@/lib/api/object-wiki'
import { getWikiEvidencePeek } from '@/lib/api/contacts-dossier'
import { Button, Skeleton, StateNotice } from '@/design-system'
import { TextAction } from '../detail/DetailBlocks'
import styles from './evidence.module.css'
import { STAMP, formatDisplayStamp } from '@/i18n/formats'

/** Only an email message can be quoted today; see `evidenceQuerySchema` in `object-wiki.ts`. */
const QUOTABLE_SOURCE_REF = /^email_message:[0-9a-f-]{36}$/i

type Evidence = Extract<WikiEvidencePeekResponse, { status: 'ok' }>['evidence']
type UnavailableReason = Extract<WikiEvidencePeekResponse, { status: 'unavailable' }>['reason']
type PeekState =
  | { phase: 'loading' }
  | { phase: 'ok'; evidence: Evidence }
  | { phase: 'unavailable'; reason: UnavailableReason }
  /**
   * Client-only, no-network state: the dossier this citation belongs to has no projection at all
   * right now (`page.projection` is null). That is not the same claim as the server's
   * `projection_changed` reason, which means a projection exists but is a different one than the
   * citation was made against — asserting "regenerated" here would imply a history this component
   * cannot see.
   */
  | { phase: 'no-projection' }
  | { phase: 'error'; message: string | null }

/** Decode the display once; the recorded quote and its source locator stay unchanged. */
function displayPassage(value: string): string {
  if (typeof document === 'undefined' || !value.includes('&')) return value
  const decoder = document.createElement('textarea')
  return value.replace(/&(?:#x[0-9a-f]+|#\d+|[a-z][a-z0-9]+);/gi, (entity) => {
    // Parse only one character reference, never the untrusted mail passage as HTML.
    decoder.innerHTML = entity
    return decoder.value
  })
}

function Part({ label, children }: { label: string; children: ReactNode }) {
  return (
    <section className={styles.part}>
      <h3>{label}</h3>
      <div>{children}</div>
    </section>
  )
}

/** A recorded timestamp in the reader's locale, with the original kept on the element. */
function When({ value }: { value: string }) {
  const parsed = new Date(value)
  return (
    <time dateTime={value} title={value}>
      {Number.isNaN(parsed.getTime())
        ? value
        : formatDisplayStamp(null, parsed, undefined, { style: STAMP.medium, plain: true })}
    </time>
  )
}

/**
 * The source behind one numbered chip (spec 09 order): the source and where to open it, the
 * statement that cites it, why it is cited, the verbatim passage, the other statements on the page
 * that cite the same source, and the technical reference.
 *
 * The passage is fetched lazily, only once the peek is actually open, and only when there is a
 * concrete (itemKey, projectionId) pair to ask the evidence route about. A source cited only by a
 * view section (`sources`, `recent_changes`) or on a stale projection has no such pair — that is
 * reported the same way the server itself would (`not_cited` / `projection_changed`), without a
 * network round trip.
 */
export function EvidencePeek({
  source,
  itemKey,
  projectionId,
  objectId,
  language,
  onClose,
  claim,
  otherClaims,
  embedded = false,
}: {
  source: WikiSourceCitation
  itemKey?: string | null
  projectionId?: string | null
  objectId?: string
  language?: 'de' | 'en'
  onClose: () => void
  /** The statement this chip belongs to, verbatim. */
  claim?: string | null
  /** Other statements on the same page that cite this source. */
  otherClaims?: string[]
  /** Inside a sheet that already carries the title and the close control. */
  embedded?: boolean
}) {
  const t = useTranslations('crm.contactsV2.dossier')
  const t2 = useTranslations('crm.contactsV2.dossier2')
  const t3 = useTranslations('crm.contactsV2.detail3.dossier')
  const [state, setState] = useState<PeekState>({ phase: 'loading' })
  const [retry, setRetry] = useState(0)

  useEffect(() => {
    let active = true
    if (!projectionId) {
      setState({ phase: 'no-projection' })
      return
    }
    if (!itemKey) {
      setState({ phase: 'unavailable', reason: 'not_cited' })
      return
    }
    if (!QUOTABLE_SOURCE_REF.test(source.source_ref) || !objectId) {
      setState({ phase: 'unavailable', reason: 'source_unavailable' })
      return
    }
    setState({ phase: 'loading' })
    void getWikiEvidencePeek({
      objectType: 'contact',
      objectId,
      itemKey,
      projectionId,
      sourceRef: source.source_ref,
      language,
    })
      .then((response) => {
        if (!active) return
        setState(
          response.status === 'ok'
            ? { phase: 'ok', evidence: response.evidence }
            : { phase: 'unavailable', reason: response.reason }
        )
      })
      .catch((cause: unknown) => {
        if (!active) return
        setState({
          phase: 'error',
          message: cause instanceof ObjectWikiApiError ? cause.message : null,
        })
      })
    return () => {
      active = false
    }
  }, [itemKey, language, objectId, projectionId, retry, source.source_ref])

  const originalHref =
    state.phase === 'ok' &&
    state.evidence.source_ref === source.source_ref &&
    state.evidence.projection_id === projectionId &&
    state.evidence.item_key === itemKey
      ? (state.evidence.href ?? source.href)
      : source.href

  return (
    <aside
      aria-label={t('evidenceTitle')}
      className={styles.peek}
      data-embedded={embedded || undefined}
      data-testid="contact-evidence-peek"
    >
      {!embedded ? (
        <div className={styles.head}>
          <h2>{t('evidenceTitle')}</h2>
          <Button variant="ghost" size="sm" onClick={onClose}>
            {t('close')}
          </Button>
        </div>
      ) : null}

      <div className={styles.source}>
        <p className={styles.sourceName}>{source.label}</p>
        <p className={styles.meta}>
          {source.observed_at ? (
            <>
              {t('observedAt')}: <When value={source.observed_at} />
            </>
          ) : (
            t3('peekNoTime')
          )}
        </p>
        {originalHref ? (
          <TextAction asChild>
            <Link href={originalHref}>{t('openOriginal')}</Link>
          </TextAction>
        ) : (
          <p className={styles.meta}>{t('originalUnavailable')}</p>
        )}
      </div>

      {claim ? (
        <Part label={t3('peekClaim')}>
          <p className={styles.claim}>{claim}</p>
        </Part>
      ) : null}

      <div data-testid="contact-evidence-body">
        {state.phase === 'loading' ? (
          <div role="status" aria-label={t2('evidence.loadingLabel')} className={styles.part}>
            <Skeleton size="sm" />
            <Skeleton size="lg" />
          </div>
        ) : null}
        {state.phase === 'error' ? (
          <StateNotice
            className={styles.part}
            data-testid="contact-evidence-error"
            kind="error"
            message={state.message ?? t2('evidence.errorLabel')}
            action={{
              label: t2('evidence.retry'),
              onAction: () => setRetry((value) => value + 1),
            }}
          />
        ) : null}
        {state.phase === 'unavailable' ? (
          <Part label={t3('peekPassage')}>
            <p className={styles.quiet} data-testid="contact-passage-unavailable">
              {t2(`evidence.unavailable.${state.reason}`)}
            </p>
          </Part>
        ) : null}
        {state.phase === 'no-projection' ? (
          <Part label={t3('peekPassage')}>
            <p className={styles.quiet} data-testid="contact-passage-unavailable">
              {t2('evidence.noProjectionYet')}
            </p>
          </Part>
        ) : null}
        {state.phase === 'ok' ? (
          <div data-testid="contact-evidence-passage">
            <Part label={t2('evidence.whyCitedLabel')}>
              <p>{t2(`evidence.whyCited.${state.evidence.why_cited}`)}</p>
            </Part>
            <Part label={t3('peekPassage')}>
              <blockquote className={styles.passage}>
                {displayPassage(state.evidence.original_passage)}
              </blockquote>
              <p className={styles.meta}>
                {t2('evidence.sourceVersionLabel')}: {state.evidence.source_version}
              </p>
              {state.evidence.observed_at ? (
                <p className={styles.meta}>
                  {t('observedAt')}: <When value={state.evidence.observed_at} />
                </p>
              ) : null}
            </Part>
          </div>
        ) : null}
      </div>

      {otherClaims?.length ? (
        <Part label={t3('peekOthers', { count: otherClaims.length })}>
          <ul className={styles.others}>
            {otherClaims.map((other, index) => (
              <li key={`${index}-${other.slice(0, 24)}`}>{other}</li>
            ))}
          </ul>
        </Part>
      ) : null}

      <dl className={styles.reference}>
        <div>
          <dt>{t('sourceType')}: </dt>
          <dd>{source.object_type}</dd>
        </div>
        <div>
          <dt>{t('sourceReference')}: </dt>
          <dd>{source.source_ref}</dd>
        </div>
      </dl>
    </aside>
  )
}
