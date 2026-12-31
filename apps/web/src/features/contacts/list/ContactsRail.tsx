'use client'

import { forwardRef, type ComponentProps } from 'react'
import Link from 'next/link'
import { useTranslations } from 'next-intl'
import {
  Button,
  ColorSwatch,
  ListRail,
  ListRailGroup,
  ListRailItem,
  type IconName,
} from '@/design-system'
import type { ContactsV2FacetsRead, ContactsV2ListOverviewRead } from '@/lib/api/contacts'
import { CONTACTS_VIEW_FACETS, contactsListHref } from '../model/url-state'
import type { ContactsListUrlState } from '../model/url-state'
import type { ContactsViewKey } from '../model/ui-types'
import type { ContactLabel } from '../labels'
import type { OpenDuplicateCount } from '../review/review-queries'

type RailFacet = NonNullable<ContactsV2ListOverviewRead['facets']>['rail'][number]
type Count = RailFacet['count']

const MAIN_VIEWS: ReadonlyArray<{ view: ContactsViewKey; icon: IconName }> = [
  { view: 'all', icon: 'entity.contact' },
  { view: 'favourites', icon: 'action.favourite' },
  { view: 'frequent', icon: 'status.frequent' },
  { view: 'quiet', icon: 'status.quiet' },
  { view: 'historical-no-reply', icon: 'status.neverAnswered' },
  { view: 'open-work', icon: 'status.openWork' },
  { view: 'last-inbound', icon: 'status.lastInbound' },
  { view: 'last-outbound', icon: 'status.lastOutbound' },
  // Not in the v4 mock-up, but an existing Core view: dropping it would hide a working feature.
  { view: 'waiting-us', icon: 'status.blocked' },
  { view: 'waiting-them', icon: 'status.pending' },
]

/** Rail targets are many and rarely visited; none of them is read ahead. */
const RailLink = forwardRef<HTMLAnchorElement, ComponentProps<typeof Link>>(
  function RailLink(props, ref) {
    return <Link {...props} ref={ref} prefetch={false} />
  }
)

export interface RailCounts {
  facets?: ContactsV2ListOverviewRead['facets']
  /** Counts from the list read belong to its unfiltered-by-view set; `null` while loading. */
  labelCounts?: ContactsV2FacetsRead | null
  unmatched?: number | null
  /** Open sent-mail suggestions across the tenant's hats; null while Core has not answered. */
  hatCandidates?: number | null
  duplicates?: OpenDuplicateCount | null
}

interface Props extends RailCounts {
  state: ContactsListUrlState
  labels: readonly ContactLabel[]
  quietAfterDays: number
  onManageLabels?: () => void
  onNavigate?: () => void
}

/** Not loaded yet is blank; loaded but not known is a visible "?", never an empty or a zero. */
function countText(count: Count | undefined | null): string {
  if (!count) return ''
  if (count.relation === 'unknown' || count.value === null) return '?'
  return count.relation === 'lower_bound' ? `${count.value}+` : String(count.value)
}

const MAIL_VIEWS = new Set<ContactsViewKey>([
  'frequent',
  'quiet',
  'historical-no-reply',
  'last-inbound',
  'last-outbound',
])
const WAITING_VIEWS = new Set<ContactsViewKey>(['waiting-us', 'waiting-them'])

/** Views whose count is a mail number, so it may never be shown without its window. */
export function isMailView(view: ContactsViewKey): boolean {
  return MAIL_VIEWS.has(view)
}

export function unknownReasonKey(view: ContactsViewKey) {
  return MAIL_VIEWS.has(view)
    ? 'unknownMail'
    : WAITING_VIEWS.has(view)
      ? 'unknownWaiting'
      : 'unknownGeneric'
}

export function ContactsRail({
  state,
  facets,
  labelCounts,
  unmatched,
  hatCandidates,
  duplicates,
  labels,
  quietAfterDays,
  onManageLabels,
  onNavigate,
}: Props) {
  const t = useTranslations('crm.contactsV2.index')
  // Open pairs only, as on the review tab: exact, a lower bound with "+", or "?" when unknown.
  const duplicatesText = !duplicates
    ? null
    : duplicates.relation === 'exact'
      ? duplicates.open
        ? String(duplicates.open)
        : null
      : duplicates.open
        ? `${duplicates.open}+`
        : '?'
  const hrefFor = (patch: Partial<ContactsListUrlState>) =>
    contactsListHref({
      ...state,
      labelIds: [],
      ...patch,
      page: 1,
      cursor: null,
      peekContactId: null,
    })
  const facetCount = (view: ContactsViewKey) => {
    const key = CONTACTS_VIEW_FACETS[view]
    const facet = key ? facets?.rail.find((item) => item.key === key) : undefined
    return countText(facet?.count)
  }
  const activeLabel =
    state.view === 'label' && state.labelIds.length === 1 ? state.labelIds[0] : null
  const current = (view: ContactsViewKey) => state.view === view && view !== 'label'

  return (
    <ListRail
      label={t('railMain')}
      onClick={(event) => {
        if ((event.target as HTMLElement).closest('a')) onNavigate?.()
      }}
    >
      <ListRailGroup>
        {MAIN_VIEWS.map(({ view, icon }) => {
          const count = facetCount(view)
          return (
            <ListRailItem
              key={view}
              as={RailLink}
              href={hrefFor({ view })}
              icon={icon}
              label={t(`rail.${view}`)}
              current={current(view)}
              title={t(`railTitle.${view}`, { days: quietAfterDays })}
              count={count || undefined}
              countUnknown={count === '?'}
              countTitle={count === '?' ? t(unknownReasonKey(view)) : undefined}
            />
          )
        })}
        <ListRailItem
          as={RailLink}
          href="/contacts/review?tab=hats"
          icon="entity.email"
          label={t('rail.hatCandidates')}
          title={t('railTitle.hatCandidates')}
          count={hatCandidates ?? undefined}
          countTone={hatCandidates ? 'attention' : 'default'}
        />
        <ListRailItem
          as={RailLink}
          href="/contacts/review?tab=unmatched"
          icon="status.unmatchedAddress"
          label={t('rail.unmatched')}
          title={t('railTitle.unmatched')}
          count={unmatched ?? undefined}
          countTone={unmatched ? 'attention' : 'default'}
        />
      </ListRailGroup>

      <ListRailGroup heading={t('fixManage')}>
        <ListRailItem
          as={RailLink}
          href="/contacts/review?tab=merge"
          icon="action.merge"
          label={t('merge')}
          title={duplicatesText ? t('mergeTitle', { count: duplicatesText }) : undefined}
          count={duplicatesText ?? undefined}
          countTone="attention"
        />
        <ListRailItem
          as={RailLink}
          href="/contacts/import"
          icon="action.upload"
          label={t('import')}
          title={t('importTitle')}
        />
        <ListRailItem
          as={RailLink}
          href={hrefFor({ view: 'trash' })}
          icon="action.delete"
          label={t('trash')}
          current={current('trash')}
          title={t('trashTitle')}
        />
      </ListRailGroup>

      <ListRailGroup
        heading={t('labels')}
        action={
          onManageLabels ? (
            <Button
              variant="ghost"
              size="2xs"
              iconOnly
              icon="action.create"
              onClick={onManageLabels}
              aria-label={t('newLabel')}
              title={t('manageLabels')}
            />
          ) : undefined
        }
      >
        {labels
          .filter((label) => !label.archived)
          .map((label) => {
            const facet = labelCounts?.data?.items.find((item) => item.key === label.id)
            const count = countText(facet?.count)
            return (
              <ListRailItem
                key={label.id}
                as={RailLink}
                href={hrefFor({ view: 'label', labelIds: [label.id] })}
                leading={<ColorSwatch color={label.color} />}
                label={label.name}
                current={activeLabel === label.id}
                title={t('labelTitle', { label: label.name })}
                count={count || undefined}
              />
            )
          })}
      </ListRailGroup>
    </ListRail>
  )
}
