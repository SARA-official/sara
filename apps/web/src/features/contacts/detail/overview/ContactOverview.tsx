'use client'

import Link from 'next/link'
import { useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import type { ContactsV2Detail, ContactsV2OverviewRead } from '@/lib/api/contacts'
import { ContactsV2HttpError } from '@/lib/api/contacts'
import {
  ContactsScopeChangedError,
  useContactsV2Overview,
  type ContactsAuthIdentity,
} from '@/lib/queries/contacts'
import {
  CountValue,
  DetailCard,
  type DetailCount,
  Facts,
  Kpi,
  LoadingRows,
  TextAction,
} from '../DetailBlocks'
import { useMailWindow } from '../../shared/MailWindow'
import { ContactLastEmails } from './ContactLastEmails'
import { ContactProposalDetail } from './ContactProposalDetail'
import { Alert, Button, Card, StateNotice } from '@/design-system'
import styles from '../detail.module.css'
import local from './overview.module.css'

interface Props {
  contact: ContactsV2Detail
  identity: ContactsAuthIdentity | null
}

type Overview = NonNullable<ContactsV2OverviewRead['data']>
type SourceState = 'complete' | 'partial' | 'unknown' | 'missing'

/** How complete one Core source behind a card is; `missing` = the source is not connected. */
function sourceState(read: ContactsV2OverviewRead, source: string): SourceState {
  return read.coverage.sources.find((item) => item.source === source)?.quality ?? 'missing'
}

/** Nothing when complete; otherwise the card says how far its content can be trusted. */
function SourceNote({ state }: { state: SourceState }) {
  const t = useTranslations('crm.contactsV2')
  if (state === 'complete') return null
  return (
    <span className={local.sourceNote}>
      {state === 'missing' ? t('detail3.overview.sourceMissing') : t(`quality.${state}`)}
    </span>
  )
}

type AttentionItem = Overview['attention_items'][number]

/**
 * SARA's reasoning for one attention item, in one line: which rule fired, which message it read
 * and when, and who stated it. The rule assessor (decision D3) derives waiting states without a
 * model, so the reader must be able to check the derivation rather than trust it.
 */
function AttentionWhy({ item, locale }: { item: AttentionItem; locale: string }) {
  const t = useTranslations('crm.contactsV2.detail3.overview')
  const day = (value: string | null | undefined) =>
    value ? new Intl.DateTimeFormat(locale, { dateStyle: 'medium' }).format(new Date(value)) : null
  const reasonKey = item.reason_code ? `waiting.reason.${item.reason_code}` : null
  const reason = reasonKey && t.has(reasonKey) ? t(reasonKey) : null
  const derivedKey = item.derived_by ? `waiting.derivedBy.${item.derived_by}` : null
  const derived = derivedKey && t.has(derivedKey) ? t(derivedKey) : null
  const since = day(item.waiting_since)
  const due = day(item.due_at)
  const parts = [
    reason,
    since ? t('waiting.since', { date: since }) : null,
    !since && due ? t('waiting.due', { date: due }) : null,
    derived,
  ].filter((part): part is string => Boolean(part))
  if (!parts.length) return null
  return <span className={local.why}>{parts.join(' · ')}</span>
}

type Traffic = Overview['traffic']

/**
 * Share of the exchange as Core states it (`ratio_bps`, from two exact counts only); the Web
 * turns basis points into widths and computes nothing. Two exact zeros say nothing was exchanged.
 */
function ExchangeBar({ traffic }: { traffic: Traffic }) {
  const t = useTranslations('crm.contactsV2.detail3.overview')
  const { inbound, outbound } = traffic
  if (inbound.relation !== 'exact' || outbound.relation !== 'exact') return null
  const share = traffic.ratio_bps
  if (!share)
    return inbound.value === 0 && outbound.value === 0 ? (
      <p className={styles.muted}>{t('noExchange')}</p>
    ) : null
  return (
    <>
      <div className={styles.bar} aria-hidden>
        <span className={styles.barOut} style={{ width: `${share.outbound / 100}%` }} />
        <span className={styles.barIn} style={{ width: `${share.inbound / 100}%` }} />
      </div>
      <p className={styles.legend}>
        <span>
          <span className={styles.swatch} style={{ background: 'hsl(var(--detail-out))' }} />
          {t('fromYou', { count: outbound.value })}
        </span>
        <span>
          <span className={styles.swatch} style={{ background: 'hsl(var(--detail-in))' }} />
          {t('fromThem', { count: inbound.value })}
        </span>
      </p>
    </>
  )
}

/**
 * Core points a ready proposal at its row in the contact's paged proposals list (Data tab); only
 * that exact in-app shape becomes a link.
 */
function proposalListHref(href: string | null | undefined, contactId: string): string | null {
  if (!href) return null
  const prefix = `/contacts/${encodeURIComponent(contactId)}?tab=data#proposal-`
  return href.startsWith(prefix) && /^[0-9a-z-]+$/i.test(href.slice(prefix.length)) ? href : null
}

const DRAFT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * Core points an open draft at the contact page's composer (`?compose=<draftId>`, which opens that
 * draft); only that exact in-app shape becomes a link.
 */
function draftComposeHref(href: string | null | undefined, contactId: string): string | null {
  if (!href) return null
  const prefix = `/contacts/${encodeURIComponent(contactId)}?compose=`
  return href.startsWith(prefix) && DRAFT_ID.test(href.slice(prefix.length)) ? href : null
}

type ReadyItem = Overview['ready_items'][number]

/**
 * What a ready item is and where it opens, from Core's own identifiers: the `draft:`, `task:` and
 * `proposal:` id prefixes, the item code, and the in-app href shape. Identifiers and routes, never
 * copy — and kept out of the markup so the copy scanner reads the list as markup only.
 */
function readyItemLink(
  item: ReadyItem,
  contactId: string
): { kind: 'draft' | 'task' | 'proposal' | 'other'; href: string | null } {
  // A draft stays a draft even if its href is not the composer shape: it is then not a link.
  if (item.code === 'outbound_draft' && item.id.startsWith('draft:'))
    return { kind: 'draft', href: draftComposeHref(item.href, contactId) }
  if (item.id.startsWith('task:') && item.href?.startsWith('/tasks?task='))
    return { kind: 'task', href: item.href }
  if (item.proposal_id && item.id === `proposal:${item.proposal_id}`)
    return { kind: 'proposal', href: proposalListHref(item.href, contactId) }
  return { kind: 'other', href: null }
}

/** "de" → "German" in the UI language; unknown or invalid codes stay as recorded. */
function languageName(code: string | null, locale: string): string | null {
  if (!code || code === 'unknown') return null
  try {
    return new Intl.DisplayNames([locale], { type: 'language' }).of(code) ?? code
  } catch {
    return code
  }
}

function tagsText(tags: ContactsV2Detail['tags'] | undefined): string | null {
  const values = Object.values(tags ?? {})
    .flat()
    .filter(Boolean)
  return values.length ? values.join(', ') : null
}

/** A read-only consumer of Core's bounded overview; action bindings need Core targets and owners. */
export function ContactOverview({ contact, identity }: Props) {
  const t = useTranslations('crm.contactsV2')
  const to = useTranslations('crm.contactsV2.detail3.overview')
  const tc = useTranslations('crm.contactsV2.compose')
  const locale = useLocale()
  const [selectedProposalId, setSelectedProposalId] = useState<string | null>(null)
  const { probe, read } = useContactsV2Overview(identity, contact.id)
  const scopeChanged =
    probe.error instanceof ContactsScopeChangedError ||
    read.error instanceof ContactsScopeChangedError
  const forbidden =
    (probe.error instanceof ContactsV2HttpError && probe.error.status === 403) ||
    (read.error instanceof ContactsV2HttpError && read.error.status === 403)
  const response = scopeChanged || forbidden ? null : (read.data ?? probe.data)
  const data: Overview | null = response?.data?.contact_id === contact.id ? response.data : null
  // The period the traffic counts hold for (decision D2); read before any early return.
  const mailWindow = useMailWindow(response?.coverage.mail)
  const failed = Boolean(probe.error || read.error)
  const base = `/contacts/${encodeURIComponent(contact.id)}`
  const retry = () => {
    void probe.refetch()
    if (probe.data) void read.refetch()
  }

  if (scopeChanged) return <Alert tone="warning">{t('scopeChanged')}</Alert>
  if (forbidden) return <StateNotice kind="forbidden" message={t('forbidden')} />
  if (!response && !failed)
    return (
      <div className={`${styles.grid} ${local.grid}`}>
        <div className={styles.column}>
          <Card>
            <LoadingRows label={t('loading')} />
          </Card>
          <Card>
            <LoadingRows />
          </Card>
        </div>
        <div className={styles.column}>
          <Card>
            <LoadingRows />
          </Card>
        </div>
      </div>
    )

  const failure = failed ? (
    <StateNotice
      kind="error"
      message={data ? t('refreshError') : t('readError')}
      action={{ label: t('retry'), onAction: retry }}
    />
  ) : null

  if (!data || !response) {
    return (
      <div className={styles.column}>
        {failure}
        <StateNotice kind="empty" message={t('unknown')} />
        <ContactLastEmails contactId={contact.id} identity={identity} />
      </div>
    )
  }

  const standState = sourceState(response, 'object_wiki')
  const needsState = sourceState(response, 'contact_waiting_assessment')
  const trafficState = sourceState(response, 'communication_metrics')
  const workState = sourceState(response, 'contacts_work')
  const actionItems = data.attention_items.filter(
    (item) => item.action && item.owner_ref === identity?.userId
  )
  const otherWaiting = data.attention_items.some((item) => !item.action)
  // Core counts what is this viewer's own to act on; the items on screen are only the ones this
  // read returned (C070). The fallback covers a Core older than 2026-09-20, and is exact only
  // when the waiting assessment was complete.
  const needsCount: DetailCount | null =
    data.needs_you_count ??
    (needsState === 'complete'
      ? { value: actionItems.length, relation: 'exact' }
      : actionItems.length
        ? { value: actionItems.length, relation: 'lower_bound' }
        : null)
  // Core counts everything ready (the list shows the newest few per source); an older Core
  // without that total leaves the count to what is listed.
  const readyCount: DetailCount | null = data.ready_count
    ? data.ready_count
    : workState === 'complete'
      ? { value: data.ready_items.length, relation: 'exact' }
      : data.ready_items.length
        ? { value: data.ready_items.length, relation: 'lower_bound' }
        : null
  const selectedProposal = data.ready_items.find((item) => item.id === selectedProposalId)
  const role = contact.primary_company?.role_title ?? contact.role ?? null
  const formality =
    contact.formality === 'du'
      ? t('header.formalityDu')
      : contact.formality === 'Sie'
        ? t('header.formalitySie')
        : null

  const stand = (
    <DetailCard
      title={to('standTitle')}
      meta={<SourceNote state={standState} />}
      className={local.stand}
    >
      {data.summary ? (
        <p className={styles.prose}>{data.summary}</p>
      ) : (
        <p className={styles.muted}>{standState === 'complete' ? to('noSummary') : t('unknown')}</p>
      )}
      <Button
        asChild
        variant="neutral"
        size="sm"
        trailingIcon="navigation.forward"
        className={local.gap}
      >
        <Link href={`${base}?tab=dossier`}>{t('overview.readDossier')}</Link>
      </Button>
    </DetailCard>
  )

  // Why the card cannot say "nothing needs you": the precise reason Core gave, never a vague
  // "not connected" and never an empty card that reads as a verified zero.
  const needsReasonCode = (response.coverage.reason_codes ?? []).find((code) =>
    to.has(`waiting.unknown.${code}`)
  )
  const needsUnknownReason = needsReasonCode
    ? to(`waiting.unknown.${needsReasonCode}`)
    : t('overview.noAssignedAction')

  const needs = (
    <DetailCard
      title={t('slots.attention')}
      meta={<SourceNote state={needsState} />}
      count={needsCount ? <CountValue count={needsCount} /> : null}
      className={local.needs}
    >
      {actionItems.length ? (
        <ul className={styles.rows}>
          {actionItems.map((item) => (
            <li key={item.id} className={styles.statement}>
              <span className={styles.dot} data-tone="attention" aria-hidden />
              <span className={styles.rowTitle}>
                {item.code === 'waiting_for_us'
                  ? t('overview.waitingForUs')
                  : to.has(`waiting.title.${item.code}`)
                    ? to(`waiting.title.${item.code}`)
                    : item.code}
              </span>
              <AttentionWhy item={item} locale={locale} />
              <span className={styles.statementMeta}>
                {item.action?.href.startsWith('/') && !item.action.href.startsWith('//') ? (
                  <TextAction asChild>
                    <Link href={item.action.href}>
                      {item.action.code === 'open_task'
                        ? to('waiting.openTask')
                        : t('overview.reviewWaiting')}
                    </Link>
                  </TextAction>
                ) : null}
                {item.evidence_href?.startsWith('/') && !item.evidence_href.startsWith('//') ? (
                  <TextAction asChild>
                    <Link href={item.evidence_href}>{t('overview.reviewEvidence')}</Link>
                  </TextAction>
                ) : null}
              </span>
            </li>
          ))}
        </ul>
      ) : (
        <p className={styles.muted}>
          {needsState === 'complete' ? to('nothingNeedsYou') : needsUnknownReason}
        </p>
      )}
      {otherWaiting ? (
        <p className={`${styles.muted} ${local.gap}`}>
          {t('overview.otherWaiting')}{' '}
          <TextAction asChild>
            <Link href={`${base}?tab=dossier`}>{t('overview.reviewEvidence')}</Link>
          </TextAction>
        </p>
      ) : null}
    </DetailCard>
  )

  const traffic = (
    <DetailCard
      title={to('trafficTitle')}
      meta={
        <>
          {/* The two counts below are mail: "last 90 days" is only half the truth without the
              period SARA's mailboxes are actually complete for (decision D2). */}
          {mailWindow
            ? to('trafficWindowSince', { window: mailWindow.claim })
            : to('trafficWindow')}
          {trafficState === 'complete' ? null : ' · '}
          <SourceNote state={trafficState} />
        </>
      }
      className={local.traffic}
      action={
        <TextAction asChild>
          <Link href={`${base}?tab=communication`}>{t('overview.allTraffic')}</Link>
        </TextAction>
      }
    >
      <div className={styles.kpis}>
        <Kpi
          icon="status.lastInbound"
          label={to('emailsFromThem')}
          info={to('emailsFromThemInfo')}
          count={data.traffic.inbound}
          reason={trafficState === 'complete' ? undefined : to('trafficUnknown')}
        />
        <Kpi
          icon="status.lastOutbound"
          label={to('emailsToThem')}
          info={to('emailsToThemInfo')}
          count={data.traffic.outbound}
          reason={trafficState === 'complete' ? undefined : to('trafficUnknown')}
        />
      </div>
      <ExchangeBar traffic={data.traffic} />
      <p className={`${styles.muted} ${local.small}`}>{t('overview.personalScope')}</p>
    </DetailCard>
  )

  const ready = (
    <DetailCard
      title={to('readyTitle')}
      meta={<SourceNote state={workState} />}
      count={readyCount ? <CountValue count={readyCount} /> : null}
      className={local.ready}
    >
      {data.ready_items.length > 0 ? (
        <ul className={local.readyList}>
          {data.ready_items.map((item) => {
            const link = readyItemLink(item, contact.id)
            return (
              <li key={item.id} className={local.readyItem}>
                <p className={local.readyTitle}>
                  {link.kind === 'draft'
                    ? (item.title ?? tc('drafts.noSubject'))
                    : (item.title ?? item.code)}
                </p>
                {item.detail ? (
                  <p className={local.readyDetail}>
                    {link.kind === 'draft'
                      ? to('draftTo', { recipients: item.detail })
                      : item.detail}
                  </p>
                ) : null}
                {item.source_refs?.length ? (
                  <p className={styles.rowMeta}>
                    {t('overview.sources', { count: item.source_refs.length })}
                  </p>
                ) : null}
                <div className={local.readyActions}>
                  {link.kind === 'draft' && link.href ? (
                    // The composer opens over the page, which keeps its scroll position.
                    <Button asChild size="sm">
                      <Link href={link.href} scroll={false}>
                        {to('continueDraft')}
                      </Link>
                    </Button>
                  ) : link.kind === 'task' && link.href ? (
                    <Button asChild size="sm">
                      <Link href={link.href}>{t('overview.openTask')}</Link>
                    </Button>
                  ) : link.kind === 'proposal' ? (
                    <>
                      <Button
                        size="sm"
                        aria-expanded={selectedProposalId === item.id}
                        onClick={() =>
                          setSelectedProposalId((current) => (current === item.id ? null : item.id))
                        }
                      >
                        {to('openDraft')}
                      </Button>
                      {link.href ? (
                        <TextAction asChild>
                          <Link href={link.href}>{to('proposalInList')}</Link>
                        </TextAction>
                      ) : null}
                    </>
                  ) : null}
                </div>
                {selectedProposal?.id === item.id ? (
                  identity ? (
                    <ContactProposalDetail
                      key={selectedProposal.id}
                      item={selectedProposal}
                      contactId={contact.id}
                      tenantId={response.scope.tenant_id}
                      onClose={() => setSelectedProposalId(null)}
                      onChanged={retry}
                    />
                  ) : (
                    <p className={styles.rowMeta}>{t('overview.proposalIdentityUnavailable')}</p>
                  )
                ) : null}
              </li>
            )
          })}
        </ul>
      ) : (
        <p className={styles.muted}>
          {workState === 'complete' ? t('overview.noPrepared') : t('unknown')}
        </p>
      )}
      {data.previews.length ? (
        <dl className={`${styles.facts} ${local.gap}`}>
          {data.previews.map((preview) => (
            <div key={preview.section} style={{ display: 'contents' }}>
              <dt>
                {preview.section === 'proposals'
                  ? t('overview.proposals')
                  : preview.section === 'tasks'
                    ? t('overview.tasks')
                    : preview.section === 'drafts'
                      ? t('overview.drafts')
                      : preview.section}
              </dt>
              <dd>
                <CountValue count={preview.count} />
                {preview.items.length ? (
                  <span className={styles.rowMeta}>
                    {' · '}
                    {preview.items.map((entry) => entry.title).join(', ')}
                  </span>
                ) : null}
                {/* A measured none needs no "See all"; anything else links to the paged list. */}
                {preview.full_view_href &&
                !(preview.count.relation === 'exact' && preview.count.value === 0) ? (
                  <>
                    {' · '}
                    <TextAction asChild>
                      <Link
                        href={preview.full_view_href}
                        // The drafts list opens in the composer, over the page.
                        scroll={preview.section !== 'drafts'}
                      >
                        {to('seeAll')}
                      </Link>
                    </TextAction>
                  </>
                ) : null}
              </dd>
            </div>
          ))}
        </dl>
      ) : null}
    </DetailCard>
  )

  const facts = (
    <DetailCard
      title={t('slots.quickFacts')}
      className={local.facts}
      action={
        <TextAction asChild>
          <Link href={`${base}?tab=data`}>{t('overview.allData')}</Link>
        </TextAction>
      }
    >
      <Facts
        rows={[
          { label: to('company'), value: contact.primary_company?.name ?? null },
          { label: to('role'), value: role },
          { label: to('addressForm'), value: formality, fallback: t('header.formalityUnknown') },
          {
            label: to('language'),
            value: languageName(contact.preferred_language, locale),
            fallback: t('header.formalityUnknown'),
          },
          { label: to('tags'), value: tagsText(contact.tags), fallback: to('none') },
        ]}
      />
    </DetailCard>
  )

  return (
    <>
      {failure}
      <div className={`${styles.grid} ${local.grid}`} data-testid="contact-overview">
        <div className={`${styles.column} ${local.column}`}>
          {stand}
          {needs}
          <div className={local.last}>
            <ContactLastEmails contactId={contact.id} identity={identity} />
          </div>
        </div>
        <div className={`${styles.column} ${local.column}`}>
          {traffic}
          {ready}
          {facts}
        </div>
      </div>
    </>
  )
}
