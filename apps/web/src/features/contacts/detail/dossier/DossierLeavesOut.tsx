'use client'

import { useId, useState, type ReactNode } from 'react'
import { useTranslations } from 'next-intl'
import type { ObjectWikiPage, WikiOmission } from '@sara/contracts'
import { Alert } from '@/design-system'
import {
  wikiLimitationLabel,
  wikiOmissionReasonLabel,
  wikiVirtualSourceLabel,
} from '@/lib/knowledge/wiki-code-labels'
import local from './dossier.module.css'
import { usePagedList } from './DossierFold'
import { TextAction } from '../DetailBlocks'

/**
 * The ids behind one omission, paged, with the shortfall said out loud BEFORE the reader opens it.
 *
 * `count` is how many units or conversations the page left out; `unit_ids`/`thread_ids` is only
 * what the stored projection still carries. Those two numbers differ routinely, because the
 * producer caps each disclosed id list at `OBJECT_WIKI_MAX_DISCLOSED_IDS` (500, in
 * `ObjectWikiProjectionContracts.ts`) and the whole stored page at 262,144 bytes
 * (`object_projection_bounds_check`). A control that offered "show the 500 ids" over a 3,000-unit
 * omission, and admitted the cap only after the reader had paged to the end, reads as a complete
 * list until it is too late. So the difference is named next to the control, and the page's own
 * truncation flag is named there too — paging further cannot produce ids the projection never
 * stored, and the view must not suggest it can.
 */
function OmissionIds({ omission }: { omission: WikiOmission }) {
  const t3 = useTranslations('crm.contactsV2.detail3.dossier')
  const wiki = useTranslations('knowledge')
  const [open, setOpen] = useState(false)
  const ids = [...(omission.thread_ids ?? []), ...(omission.unit_ids ?? [])]
  const truncated = Boolean(omission.thread_ids_truncated || omission.unit_ids_truncated)
  const unlisted = Math.max(0, omission.count - ids.length)
  const paged = usePagedList(ids)
  if (!ids.length)
    return (
      <p className={local.note} data-testid="omission-no-ids">
        {truncated ? wiki('wiki.disclosure.payloadTruncated') : wiki('wiki.omissions.noIds')}
      </p>
    )
  return (
    <>
      <TextAction aria-expanded={open} onClick={() => setOpen((value) => !value)}>
        {open ? t3('hideIds') : t3('showIds', { count: ids.length })}
      </TextAction>
      {unlisted > 0 || truncated ? (
        <span className={local.inlineNote} data-testid="omission-unlisted">
          {unlisted > 0 ? wiki('wiki.disclosure.listCapped', { count: unlisted }) : null}
          {unlisted > 0 && truncated ? ' ' : null}
          {truncated ? wiki('wiki.disclosure.payloadTruncated') : null}
        </span>
      ) : null}
      {open ? (
        <div className={local.idList}>
          <ul>
            {paged.visible.map((id) => (
              <li key={id}>{id}</li>
            ))}
          </ul>
          {paged.left > 0 ? (
            <TextAction onClick={paged.more}>
              {t3('showMore', { count: paged.next, left: paged.left })}
            </TextAction>
          ) : null}
        </div>
      ) : null}
    </>
  )
}

/**
 * "What this page leaves out" — only what the page itself reports: conversations it never read,
 * units it dropped and why, and the limits of the read beneath it. It says "nothing is left out"
 * only when the page can prove it (complete, with a known and fully covered denominator).
 */
export function DossierLeavesOut({ page, name }: { page: ObjectWikiPage; name: string }) {
  const t3 = useTranslations('crm.contactsV2.detail3.dossier')
  const wiki = useTranslations('knowledge')
  const coverage = page.coverage
  const participation = coverage.participation ?? null
  const limitations = page.limitations
  const titleId = useId()
  const lines: ReactNode[] = []

  if (participation && participation.omitted > 0) {
    lines.push(
      <li key="participation" data-testid="dossier-participation">
        {wiki('wiki.coverage.participationIncomplete', {
          covered: participation.covered,
          considered: participation.considered,
          omitted: participation.omitted,
        })}
      </li>
    )
  }
  coverage.omitted.forEach((omission, index) => {
    const threads = Boolean(omission.thread_ids?.length) && !omission.unit_ids?.length
    lines.push(
      <li key={`omission-${omission.reason}-${index}`} data-reason={omission.reason}>
        {wiki(threads ? 'wiki.omissions.reasonThreads' : 'wiki.omissions.reason', {
          count: omission.count,
          reason: wikiOmissionReasonLabel(wiki, omission.reason),
        })}{' '}
        <OmissionIds omission={omission} />
      </li>
    )
  })
  for (const source of coverage.virtual_sources ?? []) {
    lines.push(
      <li key={`virtual-${source.provider_key}`}>{wikiVirtualSourceLabel(wiki, source)}</li>
    )
  }
  if (limitations.length || page.limitations_truncated) {
    lines.push(
      <li key="limitations" data-limitations={limitations.join(' ')}>
        {t3('limitsHeading')}{' '}
        {limitations.map((code) => wikiLimitationLabel(wiki, code)).join('; ')}
        {page.limitations_truncated ? ` · ${wiki('wiki.completeness.pageLimitations')}` : null}
      </li>
    )
  }
  if (!participation) {
    lines.push(
      <li key="participation-unknown" data-testid="dossier-participation-unknown">
        {t3('participationUnknown', { name })}
      </li>
    )
  }
  if (
    !coverage.complete &&
    !coverage.omitted.length &&
    !(participation && participation.omitted > 0)
  ) {
    lines.push(<li key="incomplete">{wiki('wiki.coverage.incomplete')}</li>)
  }

  const nothingLeftOut = lines.length === 0 && coverage.complete && participation !== null
  return (
    <Alert
      role="complementary"
      tone={nothingLeftOut ? 'neutral' : 'warning'}
      icon={nothingLeftOut ? 'status.success' : 'status.warning'}
      className={local.callout}
      aria-labelledby={titleId}
      data-testid="dossier-omissions"
      data-omitted-reasons={coverage.omitted.map((omission) => omission.reason).join(' ')}
    >
      <h3 id={titleId} className={local.calloutTitle}>
        {wiki('wiki.omissions.heading')}
      </h3>
      <ul className={local.calloutList}>
        {nothingLeftOut ? (
          <li>{t3('nothingLeftOut', { considered: participation?.considered ?? 0, name })}</li>
        ) : (
          lines
        )}
      </ul>
    </Alert>
  )
}
