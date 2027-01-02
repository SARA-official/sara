'use client'

import { memo, useContext, useState, type MouseEvent } from 'react'
import { QueryClientContext } from '@tanstack/react-query'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { isPlainClick, OpeningMark, useRecordOpen } from '@/lib/navigation/record-open'
import { useTranslations } from 'next-intl'
import {
  Avatar,
  Badge,
  Button,
  Checkbox,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/design-system'
import type { ContactsV2ListItem } from '@/lib/api/contacts'
import { getActiveWorkspaceId } from '@/lib/active-workspace'
import { prefetchContactsV2Detail } from '@/lib/queries/contacts'
import { AuthContext } from '@/lib/supabase/auth-context'
import { privateAvatarUrl } from '../editors/AvatarEditor'
import styles from './contacts-index.module.css'
import { STAMP, formatDisplayStamp } from '@/i18n/formats'

export type ContactColumns = 'details' | 'relationships'

export interface ContactRowProps {
  item: ContactsV2ListItem
  mode: ContactColumns
  href: string
  serverNow: string
  mailPending?: boolean
  selected: boolean
  selecting: boolean
  favouritePending?: boolean
  onSelect?: (id: string, selected: boolean) => void
  onQuickPeek?: (id: string) => void
  onToggleFavourite?: (item: ContactsV2ListItem) => void
  onActivate?: (item: ContactsV2ListItem) => void
}

const DAY = 86_400_000

/** Core's initials, or two letters taken from the name when Core sent none (it sends "?" then). */
export function contactInitials(item: Pick<ContactsV2ListItem, 'initials' | 'display_name'>) {
  const given = item.initials?.trim()
  if (given && given !== '?') return given
  const words = item.display_name
    .replace(/<[^>]*>|@.*$/g, ' ')
    .split(/[\s._-]+/)
    .filter((word) => /\p{L}/u.test(word))
  const letters = (word: string) => Array.from(word.replace(/[^\p{L}]/gu, ''))[0] ?? ''
  const pair =
    words.length > 1
      ? letters(words[0]!) + letters(words[words.length - 1]!)
      : Array.from(words[0]?.replace(/[^\p{L}]/gu, '') ?? '')
          .slice(0, 2)
          .join('')
  return pair.toUpperCase() || '?'
}

/** `primary_channel` predates the split fields; keep older Core responses readable. */
export function channelsOf(item: ContactsV2ListItem) {
  const legacy = item.primary_channel
  const legacyIsEmail = Boolean(legacy && legacy.includes('@'))
  return {
    email: item.primary_email !== undefined ? item.primary_email : legacyIsEmail ? legacy : null,
    phone:
      item.primary_phone !== undefined
        ? item.primary_phone
        : legacy && !legacyIsEmail
          ? legacy
          : null,
  }
}

function useLastContact(item: ContactsV2ListItem, serverNow: string, mailPending?: boolean) {
  const t = useTranslations('crm.contactsV2.index')
  if (mailPending) return null
  const at = item.last_contact_at ? new Date(item.last_contact_at) : null
  if (!at || Number.isNaN(at.getTime())) {
    if (item.is_self) return { text: t('lastNever'), title: t('selfRelationship'), arrow: null }
    // No date because no mail source answered is unknown, not "no email".
    if (!item.traffic || item.traffic.total.relation === 'unknown')
      return { text: '?', title: t('unknownMail'), arrow: null }
    return { text: t('lastNever'), title: t('lastUnknownTitle'), arrow: null }
  }
  const days = Math.max(0, Math.floor((new Date(serverNow).getTime() - at.getTime()) / DAY))
  const text =
    days === 0
      ? t('lastToday')
      : days === 1
        ? t('lastYesterday')
        : days < 14
          ? t('lastDays', { count: days })
          : days < 60
            ? t('lastWeeks', { count: Math.round(days / 7) })
            : days < 730
              ? t('lastMonths', { count: Math.round(days / 30) })
              : t('lastYears', { count: Math.round(days / 365) })
  const exact = formatDisplayStamp(null, at, undefined, { style: STAMP.medium, plain: true })
  const sender = item.traffic?.last_sender ?? null
  const title =
    sender === 'inbound'
      ? t('lastInboundTitle', { when: exact })
      : sender === 'outbound'
        ? t('lastOutboundTitle', { when: exact })
        : exact
  // Today and yesterday read on their own; older ones carry the direction arrow, as designed.
  const arrow = days > 1 && sender ? (sender === 'inbound' ? '←' : '→') : null
  return { text, title, arrow }
}

function Relationship({ item, mailPending }: { item: ContactsV2ListItem; mailPending?: boolean }) {
  const t = useTranslations('crm.contactsV2.index')
  if (mailPending) return null
  if (item.is_self) {
    return (
      <span className={styles.flowLine} data-tone="quiet">
        {t('selfRelationship')}
      </span>
    )
  }
  const relationship = item.relationship
  const inbound = item.traffic?.inbound
  const outbound = item.traffic?.outbound
  const total = item.traffic?.total
  const copied = item.traffic?.copied
  const bulk = item.traffic?.bulk
  if (!relationship || !total || total.relation === 'unknown' || total.value === null) {
    return (
      <span className={styles.flowLine} data-tone="quiet">
        {t('relationshipUnknown')}
      </span>
    )
  }
  const all = total.value
  const ours = outbound && outbound.relation !== 'unknown' ? (outbound.value ?? 0) : 0
  const theirs = inbound && inbound.relation !== 'unknown' ? (inbound.value ?? 0) : 0
  // The bar length is Core's normalisation against the busiest contact in the same filtered set.
  const reach = all > 0 ? Math.max(2.5, (relationship.volume_bps ?? 0) / 100) : 0
  const share = (value: number) => (all > 0 ? `${((reach * value) / all).toFixed(2)}%` : '0%')
  const phrase = t(`relationship.${relationship.phrase}`)
  return (
    <>
      <span className={styles.flowLine} data-tone={relationship.tone}>
        {relationship.phrase === 'no_exchange'
          ? phrase
          : t('relationshipWithCount', {
              phrase,
              // A partial mail sync only establishes a floor.
              count: total.relation === 'lower_bound' ? `${all}+` : String(all),
            })}
        {copied?.value != null && copied.value > 0
          ? ` · ${t('copiedNote', {
              count: copied.relation === 'lower_bound' ? `${copied.value}+` : String(copied.value),
            })}`
          : null}
        {bulk?.value != null && bulk.value > 0
          ? ` · ${t('bulkNote', {
              count: bulk.relation === 'lower_bound' ? `${bulk.value}+` : String(bulk.value),
            })}`
          : null}
      </span>
      <span
        className={styles.track}
        title={t('barTitle', { total: all, outbound: ours, inbound: theirs })}
        aria-hidden="true"
      >
        <span className={styles.trackOut} style={{ width: share(ours) }} />
        <span className={styles.trackIn} style={{ width: share(theirs) }} />
      </span>
    </>
  )
}

function OpenWork({ item }: { item: ContactsV2ListItem }) {
  const t = useTranslations('crm.contactsV2.index')
  const work = item.open_work
  if (!work || work.quality === 'unknown') {
    return (
      <span className={styles.noWork} title={t('openWorkUnknown')}>
        —
      </span>
    )
  }
  if (!work.items.length) return <span className={styles.noWork}>{t('noOpenWork')}</span>
  // Core sends a preview of the contexts; the rest is counted, never silently dropped.
  const hidden = work.count !== null ? Math.max(0, work.count - work.items.length) : 0
  return (
    <>
      {work.items.map((entry) => {
        const content = (
          <>
            <span className={styles.chipDot} aria-hidden="true" />
            <span>{entry.label}</span>
          </>
        )
        return entry.href ? (
          <Link
            prefetch={false}
            key={`${entry.kind}:${entry.id}`}
            href={entry.href}
            className={styles.chip}
            title={t('turnsUpIn', { label: entry.label })}
            onClick={(event) => event.stopPropagation()}
          >
            {content}
          </Link>
        ) : (
          <span
            key={`${entry.kind}:${entry.id}`}
            className={styles.chip}
            title={t('turnsUpIn', { label: entry.label })}
          >
            {content}
          </span>
        )
      })}
      {hidden ? (
        <span className={styles.chip} title={t('moreOpenWork', { count: hidden })}>
          <span>+{hidden}</span>
        </span>
      ) : null}
    </>
  )
}

function ContactRowView({
  item,
  mode,
  href,
  serverNow,
  mailPending,
  selected,
  selecting,
  favouritePending,
  onSelect,
  onQuickPeek,
  onToggleFavourite,
  onActivate,
}: ContactRowProps) {
  const router = useRouter()
  const queryClient = useContext(QueryClientContext)
  const auth = useContext(AuthContext)
  const t = useTranslations('crm.contactsV2.index')
  const ta = useTranslations('crm.contactsV2.activityActions')
  const { email, phone } = channelsOf(item)
  const org = [item.job_title, item.company_name].filter(Boolean).join(' · ')
  const last = useLastContact(item, serverNow, mailPending)
  const favourite = item.is_favourite === true
  const avatar = privateAvatarUrl(item.avatar_url)
  // Quick actions exist only for the row under the pointer or focus: a hundred rows of hidden
  // buttons and icons is most of the list's render cost.
  const [engaged, setEngaged] = useState(false)

  const { open: openRecord, opening } = useRecordOpen()

  function open(event: MouseEvent<HTMLDivElement>) {
    if (event.defaultPrevented || event.button !== 0) return
    if ((event.target as HTMLElement).closest('a,button,input,[role="checkbox"]')) return
    if (selecting) {
      onSelect?.(item.id, !selected)
      return
    }
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
      window.open(href, '_blank', 'noopener')
      return
    }
    openRecord(href)
  }
  const stop = (event: MouseEvent) => event.stopPropagation()

  function prefetchDetail() {
    router.prefetch(href)
    if (!queryClient || !auth?.session || auth.loading) return
    const userId = auth.session.user.id
    void prefetchContactsV2Detail(
      queryClient,
      { userId, activeTenantId: getActiveWorkspaceId(userId) },
      item.id
    )
  }

  return (
    <div
      role="row"
      className={styles.row}
      data-selected={selected}
      data-contact-id={item.id}
      aria-busy={opening !== null || undefined}
      onClick={open}
      onPointerEnter={() => setEngaged(true)}
      onPointerLeave={() => setEngaged(false)}
      onFocus={() => setEngaged(true)}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setEngaged(false)
      }}
    >
      <div role="rowheader" className={styles.identity}>
        {/* One spot, two looks: the portrait at rest, the box while the row is used or a selection runs. */}
        <span className={styles.avatar}>
          <span className={styles.portrait}>
            <Avatar
              decorative
              size="sm"
              loading="lazy"
              src={avatar ?? undefined}
              initials={contactInitials(item)}
            />
          </span>
          <span className={styles.box}>
            <Checkbox
              checked={selected}
              aria-label={t(selected ? 'unselect' : 'select', { name: item.display_name })}
              title={t(selected ? 'unselect' : 'select', { name: item.display_name })}
              onClick={stop}
              enterToggles
              onCheckedChange={() => onSelect?.(item.id, !selected)}
              disabled={!onSelect}
            />
          </span>
          {opening !== null ? <OpeningMark /> : null}
        </span>
        <span className={styles.nameBlock}>
          <span className={styles.nameLine}>
            <Link
              prefetch={false}
              href={href}
              className={styles.name}
              title={item.display_name}
              onClick={(event) => {
                stop(event)
                if (!isPlainClick(event)) return
                event.preventDefault()
                openRecord(href)
              }}
              onPointerEnter={prefetchDetail}
              onFocus={prefetchDetail}
            >
              {item.display_name}
            </Link>
            {item.is_self ? (
              <Badge icon={false} size="xs" title={t('selfRelationship')}>
                {t('selfBadge')}
              </Badge>
            ) : null}
            {onToggleFavourite || favourite ? (
              <span className={styles.star} data-on={favourite}>
                <Button
                  variant="ghost"
                  appearance="quiet"
                  size="3xs"
                  iconOnly
                  icon="action.favourite"
                  aria-pressed={favourite}
                  aria-label={t(favourite ? 'favouriteRemove' : 'favouriteAdd')}
                  title={t(favourite ? 'favouriteRemove' : 'favouriteAdd')}
                  disabled={!onToggleFavourite || favouritePending}
                  onClick={(event) => {
                    stop(event)
                    onToggleFavourite?.(item)
                  }}
                />
              </span>
            ) : null}
          </span>
          <span className={styles.subline} data-for="details">
            {email ?? org ?? phone ?? ''}
          </span>
          {!mailPending && item.relationship ? (
            <span className={styles.subline} data-for="relationships">
              {t(`relationship.${item.relationship.phrase}`)}
            </span>
          ) : null}
        </span>
        {/* Touch has no hover: the same actions live in a menu (spec 05-contacts-list). */}
        <span className={styles.touchMenu}>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                variant="ghost"
                iconOnly
                icon="action.more"
                data-peek-contact-id={onQuickPeek ? item.id : undefined}
                aria-label={t('rowActions', { name: item.display_name })}
                onClick={stop}
              />
            </DropdownMenuTrigger>
            {/* The menu is a child of the row in React: a choice in it must not open the contact. */}
            <DropdownMenuContent align="end" onClick={stop}>
              {item.is_active === false && onActivate ? (
                <DropdownMenuItem onSelect={() => onActivate(item)}>
                  {ta('activate')}
                </DropdownMenuItem>
              ) : null}
              {onQuickPeek ? (
                <DropdownMenuItem icon="action.peek" onSelect={() => onQuickPeek(item.id)}>
                  {t('peek')}
                </DropdownMenuItem>
              ) : null}
              {email ? (
                <DropdownMenuItem
                  icon="action.send"
                  onSelect={() =>
                    openRecord(`${href}${href.includes('?') ? '&' : '?'}tab=communication`)
                  }
                >
                  {t('write', { name: item.display_name })}
                </DropdownMenuItem>
              ) : null}
              {phone ? (
                <DropdownMenuItem
                  icon="action.call"
                  onSelect={() => {
                    window.location.href = `tel:${phone.replace(/[^\d+]/g, '')}`
                  }}
                >
                  {t('call', { phone })}
                </DropdownMenuItem>
              ) : null}
              {onToggleFavourite ? (
                <DropdownMenuItem
                  icon="action.favourite"
                  disabled={favouritePending}
                  onSelect={() => onToggleFavourite(item)}
                >
                  {t(favourite ? 'favouriteRemove' : 'favouriteAdd')}
                </DropdownMenuItem>
              ) : null}
              {onSelect ? (
                <DropdownMenuItem
                  icon="action.approve"
                  onSelect={() => onSelect(item.id, !selected)}
                >
                  {t(selected ? 'unselect' : 'select', { name: item.display_name })}
                </DropdownMenuItem>
              ) : null}
            </DropdownMenuContent>
          </DropdownMenu>
        </span>
        {engaged && !selecting ? (
          <span className={styles.quick}>
            {item.is_active === false && onActivate ? (
              <Button
                size="xs"
                variant="ghost"
                onClick={(event) => {
                  stop(event)
                  onActivate(item)
                }}
              >
                {ta('activate')}
              </Button>
            ) : null}
            {onQuickPeek ? (
              <Button
                variant="neutral"
                size="2xs"
                iconOnly
                icon="action.peek"
                data-peek-contact-id={item.id}
                aria-label={t('peek')}
                title={t('peek')}
                onClick={(event) => {
                  stop(event)
                  onQuickPeek(item.id)
                }}
              />
            ) : null}
            {email ? (
              <Button
                asChild
                variant="neutral"
                size="2xs"
                iconOnly
                icon="action.send"
                aria-label={t('write', { name: item.display_name })}
                title={t('write', { name: item.display_name })}
                onClick={stop}
              >
                <Link
                  prefetch={false}
                  href={`${href}${href.includes('?') ? '&' : '?'}tab=communication`}
                />
              </Button>
            ) : null}
            {phone ? (
              <Button
                asChild
                variant="neutral"
                size="2xs"
                iconOnly
                icon="action.call"
                aria-label={t('call', { phone })}
                title={t('call', { phone })}
                onClick={stop}
              >
                <a href={`tel:${phone.replace(/[^\d+]/g, '')}`} />
              </Button>
            ) : null}
          </span>
        ) : null}
      </div>
      {mode === 'details' ? (
        <>
          <span
            role="cell"
            data-col="email"
            className={styles.cell}
            data-empty={!email}
            title={email ?? undefined}
          >
            {email ?? '—'}
          </span>
          <span
            role="cell"
            data-col="phone"
            className={`${styles.cell} ${styles.phone}`}
            data-empty={!phone}
          >
            {phone ?? '—'}
          </span>
          <span
            role="cell"
            data-col="org"
            className={styles.cell}
            data-empty={!org}
            title={org || undefined}
          >
            {org || '—'}
          </span>
        </>
      ) : (
        <>
          <span role="cell" data-col="flow" className={styles.flow}>
            <Relationship item={item} mailPending={mailPending} />
          </span>
          <span role="cell" data-col="work" className={styles.work}>
            <OpenWork item={item} />
          </span>
        </>
      )}
      <span role="cell" className={styles.last} title={last?.title}>
        {last?.text}
        {last?.arrow ? ` ${last.arrow}` : ''}
      </span>
    </div>
  )
}

export const ContactRow = memo(ContactRowView)
