'use client'

import { useEffect, useId, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { Button, Card, Input, StatTile } from '@/design-system'
import type { ContactsV2CommunicationSection } from '@/lib/api/contacts'
import type { CommunicationLatency } from '@/lib/api/contacts-communication'
import type { ContactsAuthIdentity } from '@/lib/queries/contacts'
import { useContactsV2Overview } from '@/lib/queries/contacts'
import { useContactCommunicationMetrics } from '@/lib/queries/contacts-communication'
import {
  useContactCommunicationCounts,
  type CommunicationCountFilters,
  type CommunicationCountKey,
} from '@/lib/queries/contacts-relations'
import { useOutboundCapabilities } from '@/lib/queries/outbound'
import {
  CountValue,
  type DetailCount,
  Disclosure,
  InfoHint,
  Kpi,
  LoadingTiles,
  TextAction,
} from '../DetailBlocks'
import { useMailWindow } from '../../shared/MailWindow'
import { useNarrowScreen } from '../useNarrowScreen'
import styles from '../detail.module.css'
import {
  CommunicationSectionList,
  type CommunicationUnknownState,
} from './CommunicationSectionList'
import { CommunicationSends } from './CommunicationSends'
import css from './communication.module.css'
import { STAMP, formatDisplayStamp } from '@/i18n/formats'

type Choice = { id: string; label: string }

/** Disclosure order of the v3 design; connections (contacts on the same emails) close the list. */
const SECTIONS: readonly {
  section: ContactsV2CommunicationSection
  count: CommunicationCountKey
}[] = [
  { section: 'threads', count: 'threads' },
  { section: 'messages', count: 'messages' },
  { section: 'workstreams', count: 'workstreams' },
  { section: 'cohorts', count: 'cohorts' },
  { section: 'connections', count: 'connections' },
]

export interface ContactCommunicationProps {
  contactId: string
  identity: ContactsAuthIdentity | null
  /** The contact's name as shown in the head, for SARA's sentences. */
  contactName?: string
  /** Whether the identity read lists an email address: `unknown` while its channels are partial. */
  emailOnRecord?: 'yes' | 'no' | 'unknown'
  /** Labels for mailbox IDs; only IDs Core reports in the unfiltered scope become choices. */
  accounts?: readonly Choice[]
  /** `contact_point` IDs Core accepts as `address_ids` for this contact. */
  addresses?: readonly Choice[]
  /** Replaces the generic "not supplied" line when the caller knows why there are no choices. */
  addressesNote?: string
  /** Shown under the address choices when some of the contact's addresses cannot be picked. */
  addressesAside?: string
}

/** A median duration in the largest unit that keeps it readable; Core measured it in seconds. */
export function latencyParts(seconds: number): {
  unit: 'minutes' | 'hours' | 'days'
  value: number
} {
  if (seconds < 90 * 60) return { unit: 'minutes', value: Math.max(1, Math.round(seconds / 60)) }
  if (seconds < 48 * 3600) return { unit: 'hours', value: Math.round(seconds / 3600) }
  return { unit: 'days', value: Math.round(seconds / 86_400) }
}

/**
 * One reply-latency tile. A median is shown only when Core measured one; with too few
 * attributable pairs the tile says how many it found instead of guessing.
 */
function LatencyTile({
  label,
  info,
  latency,
  minSample,
}: {
  label: string
  info: string
  latency: CommunicationLatency
  minSample: number
}) {
  const tc = useTranslations('crm.contactsV2.detail3.communication')
  const measured = latency.state === 'measured' && latency.median_seconds !== null
  const parts = measured ? latencyParts(latency.median_seconds!) : null
  return (
    <StatTile
      size="sm"
      icon="status.pending"
      label={label}
      info={<InfoHint label={label} info={info} />}
      value={
        parts ? (
          tc(`latency.${parts.unit}`, { count: parts.value })
        ) : (
          <span
            title={
              latency.state === 'insufficient_sample'
                ? tc('latency.tooFew', { count: latency.sample_size ?? 0, min: minSample })
                : tc('latency.unknown')
            }
          >
            ?
          </span>
        )
      }
      hint={
        parts
          ? tc('latency.basis', { count: latency.sample_size ?? 0 })
          : latency.state === 'insufficient_sample'
            ? tc('latency.tooFewShort', { count: latency.sample_size ?? 0 })
            : tc('latency.unknownShort')
      }
    />
  )
}

/** Pills narrow on the first pick, then add or remove; removing the last one returns to "all". */
function togglePick(current: string[] | null, id: string): string[] | null {
  if (current === null) return [id]
  if (!current.includes(id)) return [...current, id]
  const next = current.filter((value) => value !== id)
  return next.length ? next : null
}

/**
 * The communication tab: one traffic card (scope, filters, Core's counts, the exchange bar) and one
 * disclosure per collection. Every count and row is read from Core under the same filters.
 */
export function ContactCommunication({
  contactId,
  identity,
  contactName,
  emailOnRecord = 'unknown',
  accounts = [],
  addresses = [],
  addressesNote,
  addressesAside,
}: ContactCommunicationProps) {
  const t = useTranslations('crm.contactsV2.communication')
  const tc = useTranslations('crm.contactsV2.detail3.communication')
  const tcompose = useTranslations('crm.contactsV2.compose')
  /** Section heading and hint, read outside the markup so the copy check sees a translation call. */
  const sectionCopy = (section: string) => ({
    title: tc(`sections.${section}.title`),
    hint: tc(`sections.${section}.hint`),
  })
  const locale = useLocale()
  const headingId = useId()
  // Date fields are full touch targets on a phone and sit in the compact filter row elsewhere.
  const narrow = useNarrowScreen()
  const [accountIds, setAccountIds] = useState<string[] | null>(null)
  const [addressIds, setAddressIds] = useState<string[] | null>(null)
  const [fromDate, setFromDate] = useState('')
  const [toDate, setToDate] = useState('')
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
  const invalidDates = Boolean(fromDate && toDate && fromDate > toDate)
  const filters: CommunicationCountFilters = {
    ...(accountIds === null ? {} : { account_ids: accountIds }),
    ...(addressIds === null ? {} : { address_ids: addressIds }),
    ...(fromDate ? { from_date: fromDate } : {}),
    ...(toDate ? { to_date: toDate } : {}),
    time_zone: timeZone,
  }
  const counts = useContactCommunicationCounts(identity, contactId, filters, !invalidDates)
  const metrics = useContactCommunicationMetrics(identity, contactId, filters, !invalidDates)
  const overview = useContactsV2Overview(identity, contactId)
  // Core's compose capability: why nothing can be written to this contact, if so.
  const compose = useOutboundCapabilities(contactId, null, Boolean(contactId))
  const composeBlocked =
    compose.data && !compose.data.can_compose
      ? compose.data.compose_reason_code
        ? tcompose(`composeReason.${compose.data.compose_reason_code}`)
        : tcompose('unavailable')
      : null

  const messages = counts.messages.data
  const mailWindow = useMailWindow(messages?.coverage.mail)
  // Core decides which mailboxes are in scope; a partial label set would silently narrow it.
  const [scopeAccountIds, setScopeAccountIds] = useState<readonly string[] | null>(null)
  const unfilteredAccountKey =
    accountIds === null && messages ? [...messages.scope.account_ids].sort().join('|') : null
  useEffect(() => {
    if (unfilteredAccountKey === null) return
    setScopeAccountIds((current) =>
      current?.join('|') === unfilteredAccountKey
        ? current
        : unfilteredAccountKey
          ? unfilteredAccountKey.split('|')
          : []
    )
  }, [unfilteredAccountKey])
  const accountChoices =
    scopeAccountIds?.length &&
    scopeAccountIds.every((accountId) => accounts.some((account) => account.id === accountId))
      ? scopeAccountIds.map((accountId) => accounts.find((account) => account.id === accountId)!)
      : []

  const unknownState: CommunicationUnknownState | null =
    messages && messages.data === null
      ? emailOnRecord === 'no'
        ? 'noAddress'
        : messages.scope.account_ids.length === 0
          ? 'noMailbox'
          : 'unknown'
      : null
  const known = Boolean(messages?.data)
  const settled = !invalidDates && Object.values(counts).every((query) => !query.isPending)
  // Conversations open by themselves the first time there is something to read, then stay put.
  const [openedOnce, setOpenedOnce] = useState(false)
  useEffect(() => {
    if (known) setOpenedOnce(true)
  }, [known])

  const countOf = (key: CommunicationCountKey): DetailCount | null => {
    const query = counts[key]
    if (!query.data) return null
    return query.data.data?.count ?? { value: null, relation: 'unknown' }
  }
  const reasonOf = (key: CommunicationCountKey): string | undefined =>
    counts[key].isError ? tc('reason.failed') : undefined
  const failedCounts = Object.values(counts).filter((query) => query.isError)

  // Dossier sources: a knowledge figure from the overview read, never narrowed by these filters.
  const overviewRead = overview.read.data ?? overview.probe.data
  const sourceFact = overviewRead?.data?.quick_facts.find(
    (fact) => fact.code === 'wiki_source_count'
  )
  // Its relation follows the dossier source's own coverage, as Core does for its other counts.
  const wikiQuality = overviewRead?.coverage.sources.find(
    (source) => source.source === 'object_wiki'
  )?.quality
  // "At least 0" says nothing: an incomplete dossier with no counted source is unknown, with why.
  const sourceValue =
    sourceFact?.value != null && /^\d+$/.test(sourceFact.value) ? Number(sourceFact.value) : null
  const sources: DetailCount | null = !overviewRead
    ? null
    : sourceValue !== null && wikiQuality === 'complete'
      ? { value: sourceValue, relation: 'exact' }
      : sourceValue !== null && sourceValue > 0 && wikiQuality === 'partial'
        ? { value: sourceValue, relation: 'lower_bound' }
        : { value: null, relation: 'unknown' }
  const sourcesReason =
    sources?.relation !== 'unknown'
      ? undefined
      : sourceValue !== null && wikiQuality === 'partial'
        ? tc('reason.sourcesIncomplete')
        : tc('reason.sourcesUnknown')
  const sourcesTile = sources ? (
    <Kpi
      icon="entity.file"
      label={tc('kpi.sources')}
      info={tc('info.sources')}
      count={sources}
      reason={sourcesReason}
    />
  ) : null

  const inbound = countOf('inbound')
  const outbound = countOf('outbound')
  const messagesCount = countOf('messages')
  // The exchange split is Core's: two counts and their shares in basis points, from one snapshot.
  const exchange = metrics.data?.data?.exchange ?? null
  const latency = metrics.data?.data?.reply_latency ?? null

  const dateLabel = (value: string) =>
    new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'short', year: 'numeric' }).format(
      new Date(`${value}T00:00:00`)
    )
  const scopeParts = [
    unknownState === 'noMailbox'
      ? tc('scope.noMailbox')
      : accountIds === null
        ? tc('scope.mailboxesAll')
        : accountIds.length === 1
          ? tc('scope.only', {
              value: accountChoices.find((choice) => choice.id === accountIds[0])?.label ?? '',
            })
          : tc('scope.mailboxesSome', { count: accountIds.length, total: accountChoices.length }),
    addressIds === null
      ? addresses.length
        ? tc('scope.addressesAll', { count: addresses.length })
        : tc('scope.addressesLinked')
      : addressIds.length === 1
        ? tc('scope.only', {
            value: addresses.find((address) => address.id === addressIds[0])?.label ?? '',
          })
        : tc('scope.addressesSome', { count: addressIds.length, total: addresses.length }),
    fromDate && toDate
      ? tc('scope.between', { from: dateLabel(fromDate), to: dateLabel(toDate) })
      : fromDate
        ? tc('scope.since', { date: dateLabel(fromDate) })
        : toDate
          ? tc('scope.through', { date: dateLabel(toDate) })
          : tc('scope.allTime'),
    // Every KPI and count on this tab comes out of the mailboxes: the period they are complete
    // for stands in the same line as the filters, not in a tooltip (decision D2).
    ...(mailWindow ? [mailWindow.claim] : []),
  ]

  const coverage = messages?.data ? messages.coverage : null
  const freshness = messages?.data ? messages.freshness : null
  const syncTime = (value: string) =>
    formatDisplayStamp(locale, value, undefined, { style: STAMP.medium, plain: true })
  const otherReasons = (coverage?.reason_codes ?? []).filter(
    (code) => !['source_sync_incomplete', 'continuation_available'].includes(code)
  )

  return (
    <div className={css.root} data-testid="contact-communication">
      <CommunicationSends contactId={contactId} contactName={contactName || tc('thisContact')} />
      <Card role="region" className={css.traffic} aria-labelledby={headingId}>
        <div className={css.trafficHead}>
          <h2 id={headingId} className={styles.cardTitle}>
            {tc('title')}
          </h2>
          <p className={css.scopeLine}>{scopeParts.join(' · ')}</p>
        </div>

        {unknownState ? (
          <p className={css.calm}>
            {tc(`state.${unknownState}`, { name: contactName || tc('thisContact') })}
          </p>
        ) : null}

        {addresses.length ? (
          <div className={css.pills} role="group" aria-label={t('addresses')}>
            <Button
              variant="neutral"
              size="2xs"
              shape="pill"
              aria-pressed={addressIds === null}
              onClick={() => setAddressIds(null)}
            >
              {tc('allAddresses')}
            </Button>
            {addresses.map((address) => (
              <Button
                key={address.id}
                variant="neutral"
                size="2xs"
                shape="pill"
                aria-pressed={addressIds?.includes(address.id) ?? false}
                onClick={() => setAddressIds((current) => togglePick(current, address.id))}
              >
                {address.label}
              </Button>
            ))}
          </div>
        ) : (
          <p className={css.note}>{addressesNote ?? t('addressOptionsUnavailable')}</p>
        )}
        {addresses.length && addressesAside ? <p className={css.note}>{addressesAside}</p> : null}

        <div className={css.filterRow}>
          {accountChoices.length ? (
            <div className={css.pills} role="group" aria-label={t('accounts')}>
              <span className={css.filterLabel} aria-hidden>
                {t('accounts')}
              </span>
              <Button
                variant="neutral"
                size="2xs"
                shape="pill"
                aria-pressed={accountIds === null}
                onClick={() => setAccountIds(null)}
              >
                {tc('allMailboxes')}
              </Button>
              {accountChoices.map((account) => (
                <Button
                  key={account.id}
                  variant="neutral"
                  size="2xs"
                  shape="pill"
                  aria-pressed={accountIds?.includes(account.id) ?? false}
                  onClick={() => setAccountIds((current) => togglePick(current, account.id))}
                >
                  {account.label}
                </Button>
              ))}
            </div>
          ) : null}
          <div className={css.dates}>
            <label className={css.dateField}>
              <span className={css.filterLabel}>{t('fromDate')}</span>
              <Input
                type="date"
                size={narrow ? 'md' : 'xs'}
                value={fromDate}
                max={toDate || undefined}
                onChange={(event) => setFromDate(event.target.value)}
              />
            </label>
            <label className={css.dateField}>
              <span className={css.filterLabel}>{t('toDate')}</span>
              <Input
                type="date"
                size={narrow ? 'md' : 'xs'}
                value={toDate}
                min={fromDate || undefined}
                onChange={(event) => setToDate(event.target.value)}
              />
            </label>
            {fromDate || toDate ? (
              <TextAction
                onClick={() => {
                  setFromDate('')
                  setToDate('')
                }}
              >
                {tc('clearDates')}
              </TextAction>
            ) : null}
            <span className={css.tz}>{t('timeZone', { value: timeZone })}</span>
          </div>
        </div>
        {!accountChoices.length && unknownState !== 'noMailbox' ? (
          <p className={css.note}>{t('accountOptionsUnavailable')}</p>
        ) : null}

        {invalidDates ? (
          <p role="alert" className={css.alert}>
            {t('invalidDates')}
          </p>
        ) : !settled ? (
          <LoadingTiles label={tc('loading')} className={css.kpis} />
        ) : (
          <>
            {known || sourcesTile ? (
              <div className={`${styles.kpis} ${css.kpis}`}>
                {known ? (
                  <>
                    <Kpi
                      icon="status.lastInbound"
                      label={tc('kpi.fromThem')}
                      info={tc('info.fromThem')}
                      count={inbound}
                      reason={reasonOf('inbound')}
                    />
                    <Kpi
                      icon="status.lastOutbound"
                      label={tc('kpi.toThem')}
                      info={tc('info.toThem')}
                      count={outbound}
                      reason={reasonOf('outbound')}
                    />
                    <Kpi
                      icon="entity.thread"
                      label={tc('kpi.conversations')}
                      info={tc('info.conversations')}
                      count={countOf('threads')}
                      reason={reasonOf('threads')}
                    />
                    <Kpi
                      icon="entity.project"
                      label={tc('kpi.workContexts')}
                      info={tc('info.workContexts')}
                      count={countOf('workstreams')}
                      reason={reasonOf('workstreams')}
                    />
                    <Kpi
                      icon="navigation.contacts"
                      label={tc('kpi.groups')}
                      info={tc('info.groups')}
                      count={countOf('cohorts')}
                      reason={reasonOf('cohorts')}
                    />
                    {latency ? (
                      <>
                        <LatencyTile
                          label={tc('kpi.yourReply')}
                          info={tc('info.yourReply', { min: latency.min_sample })}
                          latency={latency.yours}
                          minSample={latency.min_sample}
                        />
                        <LatencyTile
                          label={tc('kpi.theirReply')}
                          info={tc('info.theirReply', { min: latency.min_sample })}
                          latency={latency.theirs}
                          minSample={latency.min_sample}
                        />
                      </>
                    ) : null}
                  </>
                ) : null}
                {sourcesTile}
              </div>
            ) : null}
            {known && exchange?.state === 'measured' && exchange.ratio_bps ? (
              <div>
                <div
                  className={styles.bar}
                  role="img"
                  aria-label={tc('barLabel', {
                    to: exchange.outbound.value ?? 0,
                    from: exchange.inbound.value ?? 0,
                  })}
                >
                  <span
                    className={styles.barOut}
                    style={{ width: `${exchange.ratio_bps.outbound / 100}%` }}
                  />
                  <span
                    className={styles.barIn}
                    style={{ width: `${exchange.ratio_bps.inbound / 100}%` }}
                  />
                </div>
                <div className={styles.legend} aria-hidden>
                  <span>
                    <span
                      className={styles.swatch}
                      style={{ background: 'hsl(var(--detail-out))' }}
                    />
                    {tc('legend.toThem', { count: exchange.outbound.value ?? 0 })}
                  </span>
                  <span>
                    <span
                      className={styles.swatch}
                      style={{ background: 'hsl(var(--detail-in))' }}
                    />
                    {tc('legend.fromThem', { count: exchange.inbound.value ?? 0 })}
                  </span>
                </div>
                {exchange.outbound.relation === 'lower_bound' ||
                exchange.inbound.relation === 'lower_bound' ? (
                  <p className={css.note}>{tc('sharesPartial')}</p>
                ) : null}
              </div>
            ) : known && exchange?.state === 'no_exchange' ? (
              <p className={css.note}>
                {tc('noExchange')}{' '}
                {messagesCount?.relation === 'exact' && messagesCount.value > 0
                  ? tc('copiedOnly', { count: messagesCount.value })
                  : null}
              </p>
            ) : null}
            {known && metrics.isError ? (
              <p role="alert" className={css.alert}>
                {tc('metricsFailed')}{' '}
                <TextAction onClick={() => void metrics.refetch()}>{t('retry')}</TextAction>
              </p>
            ) : null}
            {sourcesTile && (accountIds || addressIds || fromDate || toDate) ? (
              <p className={css.note}>{tc('sourcesUnfiltered')}</p>
            ) : null}
            {coverage?.reason_codes.includes('source_sync_incomplete') ||
            messagesCount?.relation === 'lower_bound' ? (
              <p className={css.note}>{tc('partial')}</p>
            ) : null}
            {freshness?.state === 'stale' ? (
              <p className={css.note}>
                {freshness.source_watermark
                  ? tc('stale', { date: syncTime(freshness.source_watermark) })
                  : tc('staleUnknown')}
              </p>
            ) : freshness?.source_watermark ? (
              <p className={css.note}>
                {tc('synced', { date: syncTime(freshness.source_watermark) })}
              </p>
            ) : null}
            {otherReasons.length ? (
              <p className={css.note}>{tc('sourceNotes', { codes: otherReasons.join(', ') })}</p>
            ) : null}
            {failedCounts.length ? (
              <p role="alert" className={css.alert}>
                {tc('countsFailed')}{' '}
                <TextAction onClick={() => failedCounts.forEach((query) => void query.refetch())}>
                  {t('retry')}
                </TextAction>
              </p>
            ) : null}
          </>
        )}
      </Card>

      {SECTIONS.map(({ section, count }) => (
        <Disclosure
          // Conversations open by default once there is something to read, as in the design.
          key={`${section}:${section === 'threads' && openedOnce ? 'open' : 'closed'}`}
          title={sectionCopy(section).title}
          hint={sectionCopy(section).hint}
          defaultOpen={section === 'threads' && openedOnce}
          count={
            unknownState || !settled || invalidDates ? undefined : (
              <CountValue count={countOf(count)} reason={reasonOf(count)} />
            )
          }
        >
          {invalidDates ? (
            <p role="alert" className={css.listNote}>
              {t('invalidDates')}
            </p>
          ) : (
            <CommunicationSectionList
              identity={identity}
              contactId={contactId}
              section={section}
              filters={filters}
              enabled={!invalidDates}
              unknownState={unknownState}
              composeBlocked={composeBlocked}
            />
          )}
        </Disclosure>
      ))}
    </div>
  )
}
