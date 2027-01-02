'use client'

import { useFormatter, useTranslations } from 'next-intl'
import type { ObjectWikiPage } from '@sara/contracts'
import { wikiGenerationReasonLabel } from '@/lib/knowledge/wiki-code-labels'
import local from './dossier.module.css'
import { parsedTime } from './dossier-model'
import { STAMP, formatDisplayStamp } from '@/i18n/formats'

/** The input fingerprint is a sha256 hex; shortened visibly, the full value stays on the element. */
function shortFingerprint(value: string): string {
  return value.length > 12 ? `${value.slice(0, 12)}…` : value
}

/**
 * "About this page": the page's own record of itself — state, age, why, how it was written, what
 * it counted, whose statements they are and which stored projection it is. Machine state only.
 */
export function DossierAbout({ page, orderLocal }: { page: ObjectWikiPage; orderLocal: boolean }) {
  const t = useTranslations('crm.contactsV2.dossier')
  const t3 = useTranslations('crm.contactsV2.detail3.dossier')
  const wiki = useTranslations('knowledge')
  const format = useFormatter()
  const { generation, coverage } = page
  const generatedAt = parsedTime(generation.generated_at)
  const behind = generation.regeneration.units_newer_than_page
  const participation = coverage.participation ?? null
  const attribution = coverage.attribution ?? null
  const dropped = Object.values(generation.llm_items_dropped).reduce((sum, count) => sum + count, 0)
  const counts = [
    wiki('wiki.coverage.units', { count: coverage.unit_count }),
    wiki('wiki.coverage.sources', { count: coverage.source_count }),
    ...(participation
      ? [
          wiki('wiki.coverage.participation', {
            covered: participation.covered,
            considered: participation.considered,
          }),
        ]
      : [t('participationUnknown')]),
    ...(coverage.contested_count > 0
      ? [wiki('wiki.coverage.contested', { count: coverage.contested_count })]
      : []),
  ]

  return (
    <div className={local.about} data-testid="dossier-about" data-state={generation.state}>
      <p>
        <strong>{wiki(`wiki.status.badge.${generation.state}`)}</strong> ·{' '}
        <span data-generated-at={generation.generated_at ?? ''}>
          {generatedAt
            ? wiki('wiki.status.generatedAt', {
                datetime: formatDisplayStamp(null, generatedAt, undefined, { style: STAMP.medium, plain: true }),
              })
            : wiki('wiki.status.generatedAtUnknown')}
        </span>
      </p>
      {generation.reason ? (
        <p data-reason-code={generation.reason}>
          {wiki('wiki.status.reason', {
            reason: wikiGenerationReasonLabel(wiki, generation.reason),
          })}
        </p>
      ) : null}
      {behind !== null && behind > 0 ? (
        <p>
          {generatedAt
            ? wiki('wiki.status.unitsBehind', {
                count: behind,
                relative: format.relativeTime(generatedAt, new Date()),
              })
            : wiki('wiki.status.unitsBehindUnknownTime', { count: behind })}
        </p>
      ) : null}
      {behind === null && generation.state !== 'current' ? (
        <p>{wiki('wiki.status.unitsBehindUnknown')}</p>
      ) : null}
      <p data-omitted-reasons={coverage.omitted.map((omission) => omission.reason).join(' ')}>
        {counts.join(' · ')}
      </p>
      <p>{coverage.complete ? t('complete') : t('incomplete')}</p>
      <p>
        {attribution
          ? t('attributionCounts', {
              subject: attribution.subject,
              other: attribution.other,
              unresolved: attribution.unresolved,
              unattributed: attribution.unattributed,
              total: attribution.total,
            })
          : t('attributionUnknown')}
      </p>
      <p>
        {wiki('wiki.coverage.counters', {
          accepted: generation.llm_items_accepted,
          deterministic: generation.deterministic_items,
          dropped,
        })}
        {generation.model
          ? ` · ${wiki('wiki.status.model', {
              provider: generation.model.provider,
              model: generation.model.name,
            })}`
          : null}
      </p>
      <p>
        {wiki('wiki.status.renderer', { version: generation.renderer_version })} ·{' '}
        <span
          title={generation.fingerprint ?? undefined}
          data-fingerprint={generation.fingerprint ?? ''}
        >
          {generation.fingerprint
            ? wiki('wiki.status.fingerprint', {
                fingerprint: shortFingerprint(generation.fingerprint),
              })
            : wiki('wiki.status.fingerprintUnknown')}
        </span>
      </p>
      <p>
        {page.projection
          ? t3('projectionRef', {
              id: page.projection.projection_id,
              version: page.projection.head_version,
            })
          : t3('projectionNone')}
      </p>
      <p data-reason={page.actions.reason ?? undefined}>
        {page.actions.enabled
          ? t3('actionsOn')
          : t3('actionsOff', { reason: page.actions.reason ?? '—' })}
      </p>
      {orderLocal ? <p>{t3('orderLocal')}</p> : null}
    </div>
  )
}
