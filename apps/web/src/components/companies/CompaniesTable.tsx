'use client'

import { Fragment, type MouseEvent } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { useQueryClient } from '@tanstack/react-query'
import { useLocale, useTranslations } from 'next-intl'
import {
  Avatar,
  Button,
  Checkbox,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  SaraIcon,
  TableSortButton,
} from '@/design-system'
import { companyWebsiteHref } from '@/lib/api/companies'
import { isPlainClick, OpeningMark, useRecordOpen } from '@/lib/navigation/record-open'
import {
  companyAcceptanceOptions,
  companyLabelsOptions,
  companyMasterPlanOptions,
  companySetupOptions,
  companySetupSuggestionsOptions,
  type CompaniesListIdentity,
} from '@/lib/queries/companies'
import styles from './companies-list.module.css'

export type SortField =
  | 'name'
  | 'industry'
  | 'size'
  | 'created_at'
  | 'updated_at'
  | 'project_count'
  | 'contact_count'
  | 'open_task_count'
  | 'last_email_at'
export type SortDirection = 'asc' | 'desc' | null
export type CompanyColumnMode = 'details' | 'profile' | 'relationship' | 'activity'

function formatStatus(status: string) {
  const words = status.split('_').join(' ')
  return `${words.charAt(0).toUpperCase()}${words.slice(1)}`
}

export interface Company {
  id: string
  tenant_id: string
  is_active?: boolean
  name: string
  industry: string | null
  primary_address_locality?: string | null
  website: string | null
  size: string | null
  contacts: Record<string, unknown>
  metadata: Record<string, unknown>
  contact_count?: number
  contact_preview?: Array<{
    id: string
    first_name?: string | null
    last_name?: string | null
  }>
  project_count?: number
  project_preview?: Array<{
    id: string
    name: string
    status?: string | null
  }>
  open_task_count?: number
  open_task_preview?: Array<{
    id: string
    title: string
    status: 'backlog' | 'todo' | 'in_progress' | 'review' | 'done' | 'cancelled'
  }>
  mail_quality?: 'complete' | 'partial' | 'unknown'
  mail_coverage_since?: Date | null
  mail_coverage_reason?: string | null
  last_email_at?: Date | null
  last_email_direction?: 'inbound' | 'outbound' | null
  label_ids?: string[]
  is_favourite?: boolean
  favourite_version?: number
  created_at: Date | null
  updated_at: Date | null
  purge_at?: Date | null
}

interface Props {
  data: Company[]
  listIdentity: CompaniesListIdentity | null
  sortField?: SortField
  sortDirection?: SortDirection
  mode?: CompanyColumnMode
  structure?: 'alphabetical' | 'industry' | 'none'
  selectedIds?: Set<string>
  onSelect?: (companyId: string) => void
  onSort?: (field: SortField) => void
  onPeek?: (company: Company) => void
  onEdit?: (company: Company) => void
  onDelete?: (company: Company) => void
  onActivate?: (company: Company) => void
  onToggleFavourite?: (company: Company) => void
  favouritePendingIds?: Set<string>
  favouritesUnavailable?: boolean
  trash?: boolean
  restoringCompanyId?: string | null
  onRestore?: (company: Company) => void
}

/** Renders exact company facts and explicitly marks relationship data that is not connected. */
export function CompaniesTable({
  data,
  listIdentity,
  sortField,
  sortDirection,
  mode = 'details',
  structure = 'alphabetical',
  selectedIds = new Set(),
  onSelect,
  onSort,
  onPeek,
  onEdit,
  onDelete,
  onActivate,
  onToggleFavourite,
  favouritePendingIds = new Set(),
  favouritesUnavailable = false,
  trash = false,
  restoringCompanyId = null,
  onRestore,
}: Props) {
  const router = useRouter()
  const { open, opening } = useRecordOpen()
  const queryClient = useQueryClient()
  const prefetchCompany = (href: string, companyId: string) => {
    router.prefetch(href)
    if (!listIdentity) return
    void queryClient.prefetchQuery(companyLabelsOptions(listIdentity, companyId))
    void queryClient.prefetchQuery(companyMasterPlanOptions(listIdentity, companyId))
    void queryClient.prefetchQuery(companyAcceptanceOptions(listIdentity, companyId, 1))
    void queryClient.prefetchQuery(companySetupOptions(listIdentity, companyId))
    void queryClient.prefetchQuery(companySetupSuggestionsOptions(listIdentity, companyId))
  }
  const t = useTranslations('crm.companiesIndex')
  const tContacts = useTranslations('crm.contactsV2.index')
  const tActivity = useTranslations('crm.companiesIndex.activityState')
  const locale = useLocale()
  const date = (value: Date | null) =>
    value?.toLocaleDateString(locale, { day: 'numeric', month: 'short', year: 'numeric' }) ?? '—'
  const selecting = selectedIds.size > 0

  // The whole row opens the company, as in the contacts list; while a selection runs it adds or removes the row.
  function openRow(event: MouseEvent<HTMLDivElement>, company: Company, href: string) {
    if (event.defaultPrevented || event.button !== 0) return
    const target = event.target as HTMLElement
    // A click in the row's menu arrives here through React although the menu lies outside the row.
    if (!event.currentTarget.contains(target)) return
    if (target.closest('a,button,input,[role="checkbox"]')) return
    if (selecting) {
      onSelect?.(company.id)
      return
    }
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
      window.open(href, '_blank', 'noopener')
      return
    }
    open(href, company.id)
  }

  const activityMode = mode === 'relationship' || mode === 'activity'
  const detailsMode = mode === 'details'

  const columns: Array<{
    label: string
    col: string
    field?: SortField
    end?: boolean
    unavailable?: string
  }> = trash
    ? [
        { label: 'name', col: 'name' },
        { label: 'restoreDeadline', col: 'last' },
      ]
    : detailsMode
      ? [
          { label: 'name', col: 'name', field: 'name' },
          { label: 'projects', col: 'projects' },
          { label: 'type', col: 'type', unavailable: 'typeUnavailable' },
          { label: 'contacts', col: 'key' },
          { label: 'industryCity', col: 'industry' },
          { label: 'lastEmail', col: 'last', field: 'last_email_at', end: true },
        ]
      : activityMode
        ? [
            { label: 'name', col: 'name', field: 'name' },
            { label: 'projects', col: 'projects' },
            { label: 'relationship', col: 'type', unavailable: 'relationshipActivityUnavailable' },
            { label: 'turnsUpIn', col: 'key', field: 'open_task_count' },
            { label: 'lastEmail', col: 'last', field: 'last_email_at', end: true },
          ]
        : [
            { label: 'name', col: 'name', field: 'name' },
            mode === 'profile'
              ? { label: 'created', col: 'projects', field: 'created_at' }
              : { label: 'website', col: 'projects' },
            { label: 'size', col: 'type', field: 'size' },
            { label: 'industry', col: 'key', field: 'industry' },
            { label: 'updated', col: 'last', field: 'updated_at', end: true },
          ]

  let previousSection: string | null = null

  return (
    <div
      role="table"
      aria-label={trash ? t('trash') : t('title')}
      className={styles.table}
      data-column-mode={trash ? 'trash' : activityMode ? 'activity' : mode}
      data-selecting={selecting || undefined}
    >
      <div role="row" className={styles.tableHead}>
        {columns.map((column) => {
          const sortButton = column.field ? (
            <TableSortButton
              align={column.end ? 'end' : undefined}
              sortDirection={
                column.field === sortField
                  ? sortDirection === 'desc'
                    ? 'descending'
                    : 'ascending'
                  : 'none'
              }
              title={tContacts('sortBy', { column: t(column.label) })}
              onClick={() => onSort?.(column.field!)}
            >
              {t(column.label)}
            </TableSortButton>
          ) : null
          return (
            <div
              role="columnheader"
              key={column.label}
              data-col={column.col}
              data-align={column.end ? 'end' : undefined}
              data-sortable={column.field ? true : undefined}
              className={styles.headSlot}
              aria-sort={
                column.field === sortField
                  ? sortDirection === 'desc'
                    ? 'descending'
                    : 'ascending'
                  : undefined
              }
            >
              {sortButton ? (
                column.end ? (
                  <span className={styles.headEnd}>{sortButton}</span>
                ) : (
                  sortButton
                )
              ) : (
                <span
                  className={styles.headLabel}
                  title={column.unavailable ? t(column.unavailable) : undefined}
                >
                  {t(column.label)}
                </span>
              )}
            </div>
          )
        })}
      </div>

      <div role="rowgroup">
        {data.map((company) => {
          const href = `/companies/${encodeURIComponent(company.id)}`
          const section =
            structure === 'none'
              ? t('all')
              : structure === 'industry'
                ? company.industry || t('withoutIndustry')
                : company.name.trim().charAt(0).toLocaleUpperCase(locale) || '#'
          const startsSection = previousSection !== section
          previousSection = section
          const selected = selectedIds.has(company.id)
          const industryCity = [company.industry, company.primary_address_locality]
            .filter((value): value is string => Boolean(value?.trim()))
            .join(' · ')

          const favourite = company.is_favourite
          const favouriteLabel = tContacts(favourite ? 'favouriteRemove' : 'favouriteAdd')
          const favouriteBlocked = favouritesUnavailable || favouritePendingIds.has(company.id)
          // Phone: the key column moves under the name instead of competing with it for the width.
          const subline = trash
            ? null
            : detailsMode
              ? company.contact_count
                ? [
                    t('contactCount', { count: company.contact_count }),
                    contactName(company.contact_preview?.[0]),
                  ]
                    .filter(Boolean)
                    .join(' · ')
                : industryCity || (company.contact_count === 0 ? t('noContacts') : null)
              : activityMode
                ? company.open_task_count === undefined
                  ? null
                  : `${t('openWork')} ${company.open_task_count}`
                : company.industry

          return (
            <Fragment key={company.id}>
              {startsSection ? (
                <div role="row" className={styles.sectionRow}>
                  <span role="columnheader" aria-colspan={trash ? 2 : detailsMode ? 6 : 5}>
                    {section}
                  </span>
                </div>
              ) : null}
              <div
                role="row"
                className={styles.tableRow}
                data-selected={selected}
                data-opens={!trash || undefined}
                aria-busy={opening === company.id || undefined}
                onClick={trash ? undefined : (event) => openRow(event, company, href)}
              >
                <div role="cell" data-col="name" className={styles.identityCell}>
                  <span className={styles.mark}>
                    <span className={styles.portrait}>
                      <Avatar shape="square" size="sm" name={company.name} decorative />
                    </span>
                    {!trash ? (
                      <span className={styles.box}>
                        <Checkbox
                          enterToggles
                          checked={selected}
                          aria-label={t('selectCompany', { name: company.name })}
                          onCheckedChange={() => onSelect?.(company.id)}
                        />
                      </span>
                    ) : null}
                    {opening === company.id ? <OpeningMark /> : null}
                  </span>
                  <span className={styles.companyIdentity}>
                    <span className={styles.companyNameLine}>
                      {trash ? (
                        <span className={styles.companyName} title={company.name}>
                          {company.name}
                        </span>
                      ) : (
                        <Link
                          className={styles.companyName}
                          href={href}
                          title={company.name}
                          prefetch={false}
                          onPointerEnter={() => prefetchCompany(href, company.id)}
                          onFocus={() => prefetchCompany(href, company.id)}
                          onClick={(event) => {
                            // The name fills most of a phone row: there a tap on it belongs to the selection too.
                            if (selecting && isTouchList()) {
                              event.preventDefault()
                              onSelect?.(company.id)
                              return
                            }
                            if (!isPlainClick(event)) return
                            event.preventDefault()
                            open(href, company.id)
                          }}
                        >
                          {company.name}
                        </Link>
                      )}
                      {!trash && onToggleFavourite ? (
                        typeof favourite === 'boolean' ? (
                          <span className={styles.favourite} data-on={favourite}>
                            <Button
                              variant="ghost"
                              appearance="quiet"
                              size="3xs"
                              iconOnly
                              icon="action.favourite"
                              aria-pressed={favourite}
                              aria-label={favouriteLabel}
                              title={favouriteLabel}
                              disabled={favouriteBlocked}
                              onClick={() => onToggleFavourite(company)}
                            />
                          </span>
                        ) : (
                          <span
                            className={styles.favourite}
                            data-on="unknown"
                            title={t('favouritesUnavailable')}
                          >
                            <SaraIcon
                              name="action.favourite"
                              size="xs"
                              label={t('favouritesUnavailable')}
                            />
                          </span>
                        )
                      ) : null}
                    </span>
                    {mode === 'profile' && company.website ? (
                      <span className={styles.companyDomain} title={company.website}>
                        {company.website.replace(/^https?:\/\//, '').replace(/\/$/, '')}
                      </span>
                    ) : null}
                    {subline ? (
                      <span className={styles.subline} title={subline}>
                        {subline}
                      </span>
                    ) : null}
                  </span>
                  <span className={styles.rowActions}>
                    {!trash && onPeek ? (
                      <span className={styles.quickPeekButton}>
                        <Button
                          variant="ghost"
                          size="2xs"
                          iconOnly
                          icon="action.peek"
                          aria-label={t('quickPeekNamed', { name: company.name })}
                          title={t('quickPeek')}
                          onClick={() => onPeek(company)}
                        />
                      </span>
                    ) : null}
                    <DropdownMenu>
                      <DropdownMenuTrigger asChild>
                        <Button
                          variant="ghost"
                          size="2xs"
                          iconOnly
                          icon="action.more"
                          aria-label={t('rowActions', { name: company.name })}
                        />
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="end">
                        {onPeek ? (
                          <DropdownMenuItem icon="action.peek" onSelect={() => onPeek(company)}>
                            {t('quickPeek')}
                          </DropdownMenuItem>
                        ) : null}
                        {!trash ? (
                          <DropdownMenuItem
                            icon="entity.company"
                            onSelect={() => window.location.assign(`/companies/${company.id}`)}
                          >
                            {t('detailsColumns')}
                          </DropdownMenuItem>
                        ) : null}
                        {!trash && company.is_active === false && onActivate ? (
                          <DropdownMenuItem
                            icon="action.approve"
                            onSelect={() => onActivate(company)}
                          >
                            {tActivity('activate')}
                          </DropdownMenuItem>
                        ) : null}
                        {!trash && onEdit ? (
                          <DropdownMenuItem icon="action.edit" onSelect={() => onEdit(company)}>
                            {t('editNamed', { name: company.name })}
                          </DropdownMenuItem>
                        ) : null}
                        {!trash && onToggleFavourite && typeof favourite === 'boolean' ? (
                          <DropdownMenuItem
                            icon="action.favourite"
                            disabled={favouriteBlocked}
                            onSelect={() => onToggleFavourite(company)}
                          >
                            {favouriteLabel}
                          </DropdownMenuItem>
                        ) : null}
                        {!trash && onSelect ? (
                          <DropdownMenuItem
                            icon="action.approve"
                            onSelect={() => onSelect(company.id)}
                          >
                            {tContacts(selected ? 'unselect' : 'select', { name: company.name })}
                          </DropdownMenuItem>
                        ) : null}
                        {!trash && onDelete ? (
                          <DropdownMenuItem
                            icon="action.delete"
                            variant="danger"
                            onSelect={() => onDelete(company)}
                          >
                            {t('deleteNamed', { name: company.name })}
                          </DropdownMenuItem>
                        ) : null}
                        {trash && onRestore ? (
                          <DropdownMenuItem
                            icon="action.undo"
                            disabled={restoringCompanyId === company.id}
                            onSelect={() => onRestore(company)}
                          >
                            {restoringCompanyId === company.id
                              ? t('restoring')
                              : t('restoreCompany')}
                          </DropdownMenuItem>
                        ) : null}
                      </DropdownMenuContent>
                    </DropdownMenu>
                  </span>
                </div>

                {trash ? (
                  <div role="cell" data-col="last" className={styles.dataCell}>
                    {company.purge_at ? (
                      <span>{date(company.purge_at)}</span>
                    ) : (
                      <UnavailableValue label={t('purgeDateUnavailable')} />
                    )}
                  </div>
                ) : detailsMode ? (
                  <>
                    <div role="cell" data-col="projects" className={styles.dataCell}>
                      {company.project_count === undefined ? (
                        <UnavailableValue label={t('projectUnavailable')} />
                      ) : company.project_count > 0 ? (
                        <span
                          className={styles.projectValue}
                          data-status={company.project_preview?.[0]?.status ?? undefined}
                          title={(company.project_preview ?? [])
                            .map((project) =>
                              project.status
                                ? `${project.name} — ${formatStatus(project.status)}`
                                : project.name
                            )
                            .join('\n')}
                        >
                          <span className={styles.statusDot} aria-hidden="true" />
                          <strong>{t('projectCount', { count: company.project_count })}</strong>
                          {company.project_preview?.length ? (
                            <span className={styles.previewText}>
                              {' · '}
                              {(company.project_preview ?? [])
                                .map((project) =>
                                  project.status ? formatStatus(project.status) : project.name
                                )
                                .join(', ')}
                            </span>
                          ) : null}
                        </span>
                      ) : (
                        <span
                          className={styles.emptyValue}
                          aria-label={t('projectCount', { count: 0 })}
                          title={t('projectCount', { count: 0 })}
                        >
                          0
                        </span>
                      )}
                    </div>
                    <UnavailableCell label={t('typeUnavailable')} />
                    <div role="cell" data-col="key" className={styles.dataCell}>
                      {company.contact_count === undefined ? (
                        <UnavailableValue label={t('contactsUnavailable')} />
                      ) : company.contact_count > 0 ? (
                        <span
                          className={styles.previewValue}
                          title={(company.contact_preview ?? [])
                            .map(contactName)
                            .filter(Boolean)
                            .join('\n')}
                        >
                          <strong>{t('contactCount', { count: company.contact_count })}</strong>
                          {company.contact_preview?.length ? (
                            <span className={styles.previewText}>
                              {' · '}
                              {contactName(company.contact_preview[0])}
                            </span>
                          ) : null}
                        </span>
                      ) : (
                        <span className={styles.emptyValue}>{t('noContacts')}</span>
                      )}
                    </div>
                    <div
                      role="cell"
                      data-col="industry"
                      className={styles.dataCell}
                      data-empty={!industryCity}
                      title={industryCity || undefined}
                      aria-label={industryCity || undefined}
                    >
                      {industryCity || '—'}
                    </div>
                    <LastEmailCell company={company} locale={locale} />
                  </>
                ) : activityMode ? (
                  <>
                    <div role="cell" data-col="projects" className={styles.dataCell}>
                      {company.project_count === undefined ? (
                        <UnavailableValue label={t('projectUnavailable')} />
                      ) : company.project_count > 0 ? (
                        <span
                          className={styles.projectValue}
                          title={(company.project_preview ?? [])
                            .map((project) => project.name)
                            .join('\n')}
                        >
                          <strong>{t('projectCount', { count: company.project_count })}</strong>
                        </span>
                      ) : (
                        <span className={styles.emptyValue}>0</span>
                      )}
                    </div>
                    <UnavailableCell label={t('relationshipActivityUnavailable')} />
                    <div role="cell" data-col="key" className={styles.dataCell}>
                      {company.open_task_count === undefined ? (
                        <UnavailableValue label={t('openWorkUnknown')} />
                      ) : company.open_task_count > 0 ? (
                        <span
                          className={styles.previewValue}
                          title={(company.open_task_preview ?? [])
                            .map((task) => task.title)
                            .join('\n')}
                        >
                          <strong>{company.open_task_count}</strong>
                          {company.open_task_preview?.length ? (
                            <span className={styles.previewText}>
                              {' · '}
                              {company.open_task_preview.map((task) => task.title).join(', ')}
                            </span>
                          ) : null}
                        </span>
                      ) : (
                        <span className={styles.emptyValue}>{t('openWork')} 0</span>
                      )}
                    </div>
                    <LastEmailCell company={company} locale={locale} />
                  </>
                ) : (
                  <>
                    <div role="cell" data-col="projects" className={styles.dataCell}>
                      {mode === 'profile' ? (
                        date(company.created_at)
                      ) : company.website ? (
                        <a
                          className={styles.websiteLink}
                          title={company.website}
                          href={companyWebsiteHref(company.website) || undefined}
                          target="_blank"
                          rel="noopener noreferrer"
                        >
                          <SaraIcon name="entity.company" size="xs" decorative />
                          <span>
                            {company.website.replace(/^https?:\/\//, '').replace(/\/$/, '')}
                          </span>
                        </a>
                      ) : (
                        '—'
                      )}
                    </div>
                    <div
                      role="cell"
                      data-col="type"
                      className={styles.dataCell}
                      data-empty={!company.size}
                    >
                      {company.size || '—'}
                    </div>
                    <div
                      role="cell"
                      data-col="key"
                      className={styles.dataCell}
                      data-empty={!company.industry}
                      title={company.industry || undefined}
                    >
                      {company.industry || '—'}
                    </div>
                    <div
                      role="cell"
                      data-col="last"
                      className={`${styles.dataCell} ${styles.endCell}`}
                    >
                      {date(company.updated_at)}
                    </div>
                  </>
                )}
              </div>
            </Fragment>
          )
        })}
      </div>
    </div>
  )
}

function contactName(contact?: { first_name?: string | null; last_name?: string | null }) {
  return [contact?.first_name, contact?.last_name].filter(Boolean).join(' ')
}

/** The third column names a fact that is not connected yet; the dash carries the reason. */
function UnavailableCell({ label }: { label: string }) {
  return (
    <div role="cell" data-col="type" className={styles.dataCell}>
      <UnavailableValue label={label} />
    </div>
  )
}

function UnavailableValue({ label }: { label: string }) {
  return (
    <span className={styles.unavailableValue} title={label}>
      <span aria-label={label}>—</span>
    </span>
  )
}

function isTouchList() {
  return window.matchMedia('(max-width: 767px), (hover: none)').matches
}

function LastEmailCell({ company, locale }: { company: Company; locale: string }) {
  const t = useTranslations('crm.companiesIndex')
  const date = (value: Date | null) =>
    value?.toLocaleDateString(locale, { day: 'numeric', month: 'short', year: 'numeric' }) ?? '—'
  return (
    <div role="cell" data-col="last" className={`${styles.dataCell} ${styles.endCell}`}>
      {company.mail_quality === undefined || company.mail_quality === 'unknown' ? (
        <UnavailableValue label={t('mailUnknown')} />
      ) : company.last_email_at ? (
        <span
          className={styles.mailDate}
          data-partial={company.mail_quality === 'partial' || undefined}
          aria-label={
            company.mail_quality === 'partial'
              ? t(company.mail_coverage_since ? 'mailPartial' : 'mailPartialUnknownSince', {
                  date: date(company.last_email_at),
                  since: date(company.mail_coverage_since ?? null),
                })
              : undefined
          }
          title={
            company.mail_quality === 'partial'
              ? t(company.mail_coverage_since ? 'mailPartial' : 'mailPartialUnknownSince', {
                  date: date(company.last_email_at),
                  since: date(company.mail_coverage_since ?? null),
                })
              : undefined
          }
        >
          {date(company.last_email_at)}
          {company.mail_quality === 'partial' ? <sup aria-hidden="true">*</sup> : null}
        </span>
      ) : company.mail_quality === 'complete' && company.mail_coverage_since ? (
        <span
          className={styles.emptyValue}
          aria-label={t('noEmailSince', { date: date(company.mail_coverage_since) })}
          title={t('noEmailSince', { date: date(company.mail_coverage_since) })}
        >
          —
        </span>
      ) : (
        <UnavailableValue label={t('mailUnknown')} />
      )}
    </div>
  )
}
