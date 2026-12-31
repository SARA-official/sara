'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import Link from 'next/link'
import { useLocale, useTranslations } from 'next-intl'
import { Alert, Avatar, Button, EmptyState, SegmentedControl, StateNotice } from '@/design-system'
import {
  acceptCompanyDomainSuggestion,
  dismissCompanyDomainSuggestion,
  getCompanyDomainSuggestions,
  restoreCompanyDomainSuggestion,
  type CompanyDomainAcceptResult,
  type CompanyDomainSuggestionPage,
  type CompanyDomainSuggestionScope,
} from '@/lib/api/company-domain-suggestions'
import { OwnIdentityApiError, setOwnIdentityEntry } from '@/lib/api/own-identity'
import { CompaniesTableSkeleton } from '../CompaniesTableSkeleton'
import styles from './company-domain-suggestions.module.css'

const PAGE_SIZE = 25

type Notice =
  | { kind: 'accepted'; result: CompanyDomainAcceptResult }
  | { kind: 'dismissed'; domain: string }
  | { kind: 'restored'; domain: string }
  | { kind: 'markedOwn'; domain: string }
  | { kind: 'unmarkedOwn'; domain: string }
  | { kind: 'ownAdminRequired'; domain: string }
  | { kind: 'error'; domain: string }

interface CompanyDomainSuggestionsProps {
  /** `replied` (default) shows only domains the owner answered at least once; kept in the URL. */
  scope: CompanyDomainSuggestionScope
  onScopeChange: (scope: CompanyDomainSuggestionScope) => void
  /** Called after a company was created so the surrounding company lists can refresh. */
  onCompanyCreated?: () => void
}

/**
 * The "Domains, keine Firmen" smart view: sender domains of received mail that have no company
 * yet. One decision per row — create the company, or hide the domain (reversible).
 */
export function CompanyDomainSuggestions({
  scope,
  onScopeChange,
  onCompanyCreated,
}: CompanyDomainSuggestionsProps) {
  const t = useTranslations('crm.companiesIndex.domainSuggestions')
  const locale = useLocale()
  const [page, setPage] = useState(1)
  const [data, setData] = useState<CompanyDomainSuggestionPage | null>(null)
  const [loading, setLoading] = useState(true)
  const [failed, setFailed] = useState(false)
  const [reloadKey, setReloadKey] = useState(0)
  const [pendingDomain, setPendingDomain] = useState<string | null>(null)
  const [notice, setNotice] = useState<Notice | null>(null)
  const readId = useRef(0)

  useEffect(() => {
    const id = ++readId.current
    setLoading(true)
    setFailed(false)
    void getCompanyDomainSuggestions(page, PAGE_SIZE, scope)
      .then((next) => {
        if (id !== readId.current) return
        setData(next)
        // A decision can empty the last page; step back instead of showing an empty one.
        const lastPage = Math.max(1, Math.ceil(next.total / PAGE_SIZE))
        if (page > lastPage) setPage(lastPage)
      })
      .catch(() => {
        if (id === readId.current) setFailed(true)
      })
      .finally(() => {
        if (id === readId.current) setLoading(false)
      })
  }, [page, reloadKey, scope])

  const reload = useCallback(() => setReloadKey((key) => key + 1), [])

  const run = async (domain: string, action: () => Promise<Notice>) => {
    if (pendingDomain) return
    setPendingDomain(domain)
    try {
      setNotice(await action())
    } catch {
      setNotice({ kind: 'error', domain })
    } finally {
      setPendingDomain(null)
      reload()
    }
  }

  const accept = (domain: string) =>
    run(domain, async () => {
      const result = await acceptCompanyDomainSuggestion(domain)
      onCompanyCreated?.()
      return { kind: 'accepted', result }
    })
  const dismiss = (domain: string) =>
    run(domain, async () => {
      await dismissCompanyDomainSuggestion(domain)
      return { kind: 'dismissed', domain }
    })
  const restore = (domain: string) =>
    run(domain, async () => {
      await restoreCompanyDomainSuggestion(domain)
      return { kind: 'restored', domain }
    })

  // "This is one of our own domains": written to the workspace's own identity (Settings >
  // Workspace), so it leaves the suggestions and SARA knows it. Undo forgets the manual entry.
  const markOwn = (domain: string) =>
    run(domain, async () => {
      try {
        await setOwnIdentityEntry({ kind: 'domain', value: domain, state: 'own' })
        return { kind: 'markedOwn', domain }
      } catch (error) {
        if (error instanceof OwnIdentityApiError && error.status === 403) {
          return { kind: 'ownAdminRequired', domain }
        }
        throw error
      }
    })
  const unmarkOwn = (domain: string) =>
    run(domain, async () => {
      await setOwnIdentityEntry({ kind: 'domain', value: domain, state: 'derived' })
      return { kind: 'unmarkedOwn', domain }
    })

  const date = (value: string | null) =>
    value
      ? new Intl.DateTimeFormat(locale, { dateStyle: 'medium' }).format(new Date(value))
      : t('unknown')

  const totalPages = data ? Math.max(1, Math.ceil(data.total / PAGE_SIZE)) : 1
  const reasonCount = (reason: string) =>
    data?.excluded.reasons.find((entry) => entry.reason === reason)?.count ?? 0

  return (
    <div className={styles.root}>
      {notice ? (
        <Alert
          className={styles.notice}
          density="compact"
          tone={
            notice.kind === 'error' || notice.kind === 'ownAdminRequired'
              ? 'danger'
              : notice.kind === 'accepted'
                ? 'success'
                : 'info'
          }
        >
          <div className={styles.noticeRow}>
            {notice.kind === 'accepted' ? (
              <>
                <span>
                  {notice.result.created
                    ? t('accepted', { domain: notice.result.domain })
                    : t('acceptedExisting', { domain: notice.result.domain })}{' '}
                  {notice.result.contact_link_failed
                    ? t('contactsLinkFailed')
                    : t('contactsLinked', { count: notice.result.linked_contacts ?? 0 })}
                </span>
                <Link href={`/companies/${encodeURIComponent(notice.result.company_id)}`}>
                  {t('setupCompany')}
                </Link>
              </>
            ) : notice.kind === 'dismissed' ? (
              <>
                <span>{t('dismissed', { domain: notice.domain })}</span>
                <Button
                  variant="ghost"
                  appearance="link"
                  tone="accent"
                  flush
                  size="xs"
                  disabled={pendingDomain !== null}
                  onClick={() => void restore(notice.domain)}
                >
                  {t('undo')}
                </Button>
              </>
            ) : notice.kind === 'restored' ? (
              <span>{t('restored', { domain: notice.domain })}</span>
            ) : notice.kind === 'markedOwn' ? (
              <>
                <span>{t('markedOwn', { domain: notice.domain })}</span>
                <Link href="/settings/workspace#own-identity">{t('ownIdentityLink')}</Link>
                <Button
                  variant="ghost"
                  appearance="link"
                  tone="accent"
                  flush
                  size="xs"
                  disabled={pendingDomain !== null}
                  onClick={() => void unmarkOwn(notice.domain)}
                >
                  {t('undo')}
                </Button>
              </>
            ) : notice.kind === 'unmarkedOwn' ? (
              <span>{t('unmarkedOwn', { domain: notice.domain })}</span>
            ) : notice.kind === 'ownAdminRequired' ? (
              <span>{t('ownAdminRequired', { domain: notice.domain })}</span>
            ) : (
              <span>{t('actionFailed', { domain: notice.domain })}</span>
            )}
          </div>
        </Alert>
      ) : null}

      {loading && !data ? (
        <CompaniesTableSkeleton label={t('loading')} rows={8} />
      ) : failed || !data ? (
        <div className={styles.message}>
          <StateNotice
            kind="error"
            message={t('loadError')}
            action={{ label: t('retry'), onAction: reload }}
          />
        </div>
      ) : (
        <>
          <div className={styles.scope}>
            <SegmentedControl
              semantics="group"
              size="sm"
              label={t('scopeLabel')}
              value={scope}
              disabled={loading}
              options={(['replied', 'all'] as const).map((value) => ({
                value,
                label:
                  value === 'replied'
                    ? t('scopeReplied', { count: data.scope_counts.replied })
                    : t('scopeAll', { count: data.scope_counts.all }),
              }))}
              onValueChange={(value) => {
                if (scope === value) return
                setPage(1)
                onScopeChange(value as CompanyDomainSuggestionScope)
              }}
            />
          </div>
          <div className={styles.head}>
            <span>{t('columnDomain')}</span>
            <span>{t('columnMail')}</span>
            <span>{t('columnContacts')}</span>
            <span>{t('columnDecide')}</span>
          </div>
          <div className={styles.section}>
            <span>{t('section')}</span>
            <small>{data.total}</small>
          </div>

          {data.items.length === 0 ? (
            <div className={styles.emptyArea}>
              <EmptyState
                state="empty"
                presentation="first-use"
                icon="field.website"
                title={t('emptyTitle')}
                description={
                  scope === 'replied' && data.scope_counts.all > 0
                    ? t('emptyReplied', { count: data.scope_counts.all })
                    : t('empty')
                }
              />
            </div>
          ) : (
            data.items.map((item) => (
              <div
                key={item.domain}
                className={styles.row}
                aria-busy={pendingDomain === item.domain}
              >
                <span className={styles.identity}>
                  <Avatar shape="square" size="sm" initials="@" name={item.domain} decorative />
                  <span className={styles.name}>
                    <span title={item.domain}>{item.domain}</span>
                    {item.grouped_host_count > 0 ? (
                      <span
                        title={
                          item.grouped_host_count > item.grouped_hosts.length
                            ? t('groupedHostsMore', {
                                hosts: item.grouped_hosts.join(', '),
                                more: item.grouped_host_count - item.grouped_hosts.length,
                              })
                            : item.grouped_hosts.join(', ')
                        }
                      >
                        {t('groupedHosts', { count: item.grouped_host_count })}
                      </span>
                    ) : null}
                  </span>
                </span>
                <span className={styles.cell}>
                  <span>
                    {t('mailCounts', {
                      threads: item.threads,
                      messages: item.messages,
                      replied: item.replied_threads,
                    })}
                  </span>
                  <span>
                    {t('mailDetail', {
                      senders: item.sender_addresses,
                      first: date(item.first_mail_at),
                      last: date(item.last_mail_at),
                    })}
                  </span>
                </span>
                <span className={styles.cell} data-empty={item.contacts.length === 0}>
                  <span title={item.contacts.map((contact) => contact.name).join(', ')}>
                    {item.contacts.length === 0
                      ? t('noContacts')
                      : item.contacts
                          .map((contact) => contact.name || t('unnamedContact'))
                          .join(', ')}
                  </span>
                  {item.contacts.length > 0 ? (
                    <span>{t('contactsWithoutCompany', { count: item.contacts.length })}</span>
                  ) : null}
                </span>
                <span className={styles.decide}>
                  <Button
                    variant="neutral"
                    size="xs"
                    iconOnly
                    icon="action.approve"
                    title={t('accept')}
                    aria-label={t('acceptDomain', { domain: item.domain })}
                    disabled={pendingDomain !== null}
                    disabledLook="dimmed"
                    onClick={() => void accept(item.domain)}
                  />
                  <Button
                    variant="ghost"
                    size="xs"
                    iconOnly
                    icon="navigation.start"
                    title={t('markOwn')}
                    aria-label={t('markOwnDomain', { domain: item.domain })}
                    disabled={pendingDomain !== null}
                    disabledLook="dimmed"
                    onClick={() => void markOwn(item.domain)}
                  />
                  <Button
                    variant="ghost"
                    size="xs"
                    iconOnly
                    icon="action.close"
                    title={t('dismiss')}
                    aria-label={t('dismissDomain', { domain: item.domain })}
                    disabled={pendingDomain !== null}
                    disabledLook="dimmed"
                    onClick={() => void dismiss(item.domain)}
                  />
                </span>
              </div>
            ))
          )}

          {totalPages > 1 ? (
            <div className={styles.pager}>
              <Button
                variant="ghost"
                size="sm"
                disabled={page <= 1 || loading}
                onClick={() => setPage(page - 1)}
              >
                {t('previous')}
              </Button>
              <span>
                {page} / {totalPages}
              </span>
              <Button
                variant="ghost"
                size="sm"
                disabled={page >= totalPages || loading}
                onClick={() => setPage(page + 1)}
              >
                {t('next')}
              </Button>
            </div>
          ) : null}

          <div className={styles.balance}>
            <p>
              {t('balance', {
                shown: data.items.length,
                candidates: data.scope_counts.all,
                replied: data.scope_counts.replied,
                total: data.sender_domains_total,
              })}
            </p>
            <p>
              {t('excluded', {
                count: data.excluded.total,
                freeMail: reasonCount('free_mail'),
                ownDomain: reasonCount('own_domain'),
                existingCompany: reasonCount('existing_company'),
                bulkSender: reasonCount('bulk_sender'),
                dismissed: reasonCount('dismissed'),
              })}
            </p>
            {data.unparsed_sender_messages > 0 ? (
              <p>{t('unparsed', { count: data.unparsed_sender_messages })}</p>
            ) : null}
            {data.dismissed.length > 0 ? (
              <>
                <p>
                  {t('dismissedList', {
                    count: data.dismissed.length,
                    limit: data.dismissed_limit,
                  })}
                </p>
                <ul className={styles.dismissed}>
                  {data.dismissed.map((entry) => (
                    <li key={entry.domain}>
                      {entry.domain}{' '}
                      <Button
                        variant="ghost"
                        appearance="link"
                        tone="accent"
                        flush
                        size="xs"
                        disabled={pendingDomain !== null}
                        aria-label={t('restoreDomain', { domain: entry.domain })}
                        onClick={() => void restore(entry.domain)}
                      >
                        {t('restore')}
                      </Button>
                    </li>
                  ))}
                </ul>
              </>
            ) : null}
          </div>
        </>
      )}
    </div>
  )
}
