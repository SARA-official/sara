'use client'

import { useCallback, useEffect, useState } from 'react'
import { useTranslations } from 'next-intl'

import { Badge, Card } from '@/design-system'
import {
  getUnitRepresentations,
  KnowledgeRepresentationApiError,
  type KnowledgeRepresentationProjection,
  type KnowledgeUnitRepresentationResult,
} from '@/lib/api/knowledge-representations'
import {
  embeddingRevisionSummary,
  representationArtifactStatusKey,
  representationEmptyReasonKey,
  representationExposureStateKey,
  representationOmissionKey,
  representationOwnerKindKey,
} from '@/lib/knowledge/citation-labels'
import { PanelState, type PanelStateKind } from './PanelState'
import styles from '../knowledge.module.css'

/**
 * How one Unit is indexed for retrieval (`AU5 C13-b2`).
 *
 * The reader question this answers is "can search still find this, and out of what?". So every row
 * says the same four things in words -- what kind of summary, which revision, which embedding, and
 * whether it is current -- and every way the answer can fall short has its own sentence rather than
 * an absent row: no representations *because*, out of date *since*, indexed text redacted *for your
 * role*, and a list of what could not be read at all.
 *
 * Nothing here is a raw enum and nothing here is `null` rendered as blank. A code the vocabulary
 * does not know yet is shown verbatim -- an unlabelled code is still information.
 */

export interface UnitRepresentationSectionProps {
  unitId: string
  /** Injected in tests; the panel otherwise reads through the real client. */
  load?: typeof getUnitRepresentations
}

function failureKindOf(error: unknown): PanelStateKind {
  if (error instanceof KnowledgeRepresentationApiError) {
    if (error.kind === 'blocked') return 'blocked'
    if (error.kind === 'not_wired') return 'not_wired'
  }
  return 'failed'
}

function formatInstant(value: string | null): string | null {
  if (!value) return null
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return `${date.toISOString().slice(0, 16).replace('T', ' ')}Z`
}

function RepresentationRow({
  representation,
}: {
  representation: KnowledgeRepresentationProjection
}) {
  const t = useTranslations('knowledge')
  const ownerKindKey = representationOwnerKindKey(representation.owner_kind)
  const stateKey = representationExposureStateKey(representation.exposure_state)
  const artifactStatusKey = representationArtifactStatusKey(representation.artifact.status)
  const embedding = embeddingRevisionSummary(representation.embedding_revision)
  const written = formatInstant(representation.updated_at)

  const headline = embedding
    ? t('representations.line', {
        kind: ownerKindKey ? t(ownerKindKey) : representation.owner_kind,
        revision: representation.binding_version,
        embedding,
        state: stateKey ? t(stateKey) : representation.exposure_state,
      })
    : t('representations.lineWithoutEmbedding', {
        kind: ownerKindKey ? t(ownerKindKey) : representation.owner_kind,
        revision: representation.binding_version,
        state: stateKey ? t(stateKey) : representation.exposure_state,
      })

  return (
    <li data-testid="knowledge-representation-row">
      <Card size="sm">
        <p className={styles.text} data-testid="knowledge-representation-headline">
          {headline}
        </p>
        <p className={`${styles.meta} mt-1 text-sara-color-text-muted`}>
          {t('representations.language', { language: representation.language })}
          {written ? ` · ${t('representations.updatedAt', { timestamp: written })}` : ''}
        </p>

        {representation.staleness.stale ? (
          <p
            className={`${styles.meta} mt-1 text-sara-color-text-muted`}
            data-testid="knowledge-representation-stale"
          >
            {representation.staleness.since_binding_version === null
              ? t('representations.staleWithoutRevision', {
                  reason: representation.staleness.reason ?? '—',
                })
              : t('representations.stale', {
                  revision: representation.staleness.since_binding_version,
                  reason: representation.staleness.reason ?? '—',
                })}
          </p>
        ) : null}

        <p className={`${styles.meta} mt-2`} data-testid="knowledge-representation-artifact">
          {representation.artifact.status === 'unreadable'
            ? t('representations.artifactStatus.unreadable', {
                code: representation.artifact.error_code ?? '—',
              })
            : artifactStatusKey
              ? t(artifactStatusKey)
              : representation.artifact.status}
        </p>

        {representation.artifact.preview.status === 'redacted_for_role' ? (
          <p
            className={`${styles.meta} mt-1 text-sara-color-text-muted`}
            data-testid="knowledge-representation-redacted"
          >
            {t('representations.redacted')}
          </p>
        ) : representation.artifact.preview.text ? (
          <>
            <p
              className={`${styles.meta} mt-1 break-words text-sara-color-text-secondary`}
              data-testid="knowledge-representation-preview"
            >
              {representation.artifact.preview.text}
            </p>
            {representation.artifact.preview.truncated ? (
              <p
                className={`${styles.meta} mt-1 text-sara-color-text-muted`}
                data-testid="knowledge-representation-truncated"
              >
                {t('representations.truncated', { max: representation.artifact.preview.max_chars })}
              </p>
            ) : null}
          </>
        ) : null}

        {representation.artifact.artifact_ref ? (
          <p className={`${styles.mono} mt-1 text-sara-color-text-muted`}>
            {t('representations.artifactRef', { ref: representation.artifact.artifact_ref })}
          </p>
        ) : null}
      </Card>
    </li>
  )
}

export function UnitRepresentationSection({
  unitId,
  load = getUnitRepresentations,
}: UnitRepresentationSectionProps) {
  const t = useTranslations('knowledge')
  const [result, setResult] = useState<KnowledgeUnitRepresentationResult | null>(null)
  const [error, setError] = useState<unknown>(null)

  const read = useCallback(async () => {
    setError(null)
    setResult(null)
    try {
      setResult(await load({ unitId }))
    } catch (caught) {
      setError(caught)
    }
  }, [load, unitId])

  useEffect(() => {
    void read()
  }, [read])

  if (error) {
    const kind = failureKindOf(error)
    const message =
      kind === 'blocked'
        ? t('representations.blocked')
        : kind === 'not_wired'
          ? t('representations.notWired')
          : error instanceof Error
            ? error.message
            : t('representations.failed')
    return (
      <section
        id={`representations-${unitId}`}
        aria-labelledby={`representations-${unitId}-heading`}
        className="space-y-2"
      >
        <h4 id={`representations-${unitId}-heading`} className={styles.strong}>
          {t('representations.title')}
        </h4>
        <PanelState
          kind={kind}
          testId="knowledge-representations-state"
          message={message}
          code={error instanceof KnowledgeRepresentationApiError ? error.code : null}
          retryLabel={t('representations.retry')}
          onRetry={() => void read()}
        />
      </section>
    )
  }

  if (!result) {
    return (
      <section
        id={`representations-${unitId}`}
        aria-labelledby={`representations-${unitId}-heading`}
        className="space-y-2"
      >
        <h4 id={`representations-${unitId}-heading`} className={styles.strong}>
          {t('representations.title')}
        </h4>
        <PanelState
          kind="loading"
          testId="knowledge-representations-state"
          message={t('representations.loading')}
        />
      </section>
    )
  }

  const emptyReasonKey = representationEmptyReasonKey(result.empty_reason)

  return (
    <section
      id={`representations-${unitId}`}
      aria-labelledby={`representations-${unitId}-heading`}
      className="space-y-2"
      data-testid="knowledge-representations"
    >
      <h4 id={`representations-${unitId}-heading`} className={styles.strong}>
        {t('representations.title')}
      </h4>
      <p className={`${styles.meta} text-sara-color-text-muted`}>
        {t('representations.description')}
      </p>
      <p
        className={`${styles.meta} text-sara-color-text-muted`}
        data-testid="knowledge-representation-summary"
      >
        {t('representations.summary', {
          count: result.returned_count,
          authority: t(`representations.authority.${result.reader_authority}`),
        })}
      </p>

      {result.capability.enabled ? (
        <p
          className={`${styles.meta} text-sara-color-text-muted`}
          data-testid="knowledge-representation-capability"
        >
          {t('representations.capability', {
            cell: result.capability.cell_id,
            stage: result.capability.stage ?? result.capability.state,
          })}
        </p>
      ) : (
        <p
          className={`${styles.meta} text-sara-color-text-muted`}
          data-testid="knowledge-representation-capability"
        >
          {t('representations.capabilityOff', {
            cell: result.capability.cell_id,
            reason: result.capability.reason,
          })}
        </p>
      )}

      {result.representations.length === 0 ? (
        <p
          className={`${styles.text} text-sara-color-text-muted`}
          data-testid="knowledge-representations-empty"
        >
          {t('representations.empty', {
            reason: emptyReasonKey
              ? t(emptyReasonKey)
              : (result.empty_reason ?? result.capability.reason),
          })}
        </p>
      ) : (
        <ul className="space-y-2">
          {result.representations.map((representation, index) => (
            <RepresentationRow
              key={`${representation.language}-${representation.binding_version}-${index}`}
              representation={representation}
            />
          ))}
        </ul>
      )}

      {result.omissions.length > 0 ? (
        <div data-testid="knowledge-representation-omissions">
          <p className={styles.smallStrong}>{t('representations.omissionsTitle')}</p>
          <ul className="mt-1 space-y-1">
            {result.omissions.map((omission, index) => {
              const key = representationOmissionKey(omission.code)
              return (
                <li
                  key={`${omission.code}-${index}`}
                  className={`${styles.meta} text-sara-color-text-muted`}
                  data-testid="knowledge-representation-omission"
                >
                  <Badge size="xs" icon={false} className="mr-2">
                    {omission.code}
                  </Badge>
                  {key ? t(key) : omission.code} — {omission.reason}
                </li>
              )
            })}
          </ul>
        </div>
      ) : null}
    </section>
  )
}
