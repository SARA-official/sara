'use client'

import Link from 'next/link'
import { useTranslations } from 'next-intl'
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import {
  BlockRow,
  FieldWithAction,
  InlineRow,
  QuietRow,
  SettingsGroup,
} from '@/components/settings/shared/SettingsControls'
import {
  SettingsGroupSkeleton,
  SettingsPageFrame,
} from '@/components/settings/shared/SettingsPageFrame'
import { Alert, Button, Input, SegmentedControl } from '@/design-system'
import {
  deleteEmailSenderDomainPolicy,
  deleteEmailSenderPolicy,
  getEmailSenderDomainPolicies,
  getEmailSenderPolicies,
  getEmailSenderPolicySuggestionBacklog,
  reviewEmailSenderPolicySuggestions,
  upsertEmailSenderDomainPolicy,
  upsertEmailSenderPolicy,
} from '@/lib/api/settings-email-triage'

import styles from './page.module.css'

type SenderPage = Awaited<ReturnType<typeof getEmailSenderPolicies>>
type DomainPage = Awaited<ReturnType<typeof getEmailSenderDomainPolicies>>
type SuggestionPage = Awaited<ReturnType<typeof getEmailSenderPolicySuggestionBacklog>>
type SuggestionStatus = 'pending' | 'approved' | 'rejected'

export default function HiddenEmailPage() {
  const t = useTranslations('settings.inboundEmail.parts.sender_visibility')
  const [selector, setSelector] = useState('')
  const [searchInput, setSearchInput] = useState('')
  const [search, setSearch] = useState('')
  const [policyPage, setPolicyPage] = useState(1)
  const [suggestionPage, setSuggestionPage] = useState(1)
  const [suggestionStatus, setSuggestionStatus] = useState<SuggestionStatus>('pending')
  const [senders, setSenders] = useState<SenderPage | null>(null)
  const [domains, setDomains] = useState<DomainPage | null>(null)
  const [suggestions, setSuggestions] = useState<SuggestionPage | null>(null)
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const requestId = useRef(0)

  const load = useCallback(async () => {
    const current = ++requestId.current
    setLoading(true)
    setError(null)
    setSenders(null)
    setDomains(null)
    setSuggestions(null)
    try {
      const [senderResult, domainResult, suggestionResult] = await Promise.all([
        getEmailSenderPolicies({ search, page: policyPage, page_size: 50 }),
        getEmailSenderDomainPolicies({ search, limit: 1000 }),
        getEmailSenderPolicySuggestionBacklog({
          status: suggestionStatus,
          page: suggestionPage,
          page_size: 50,
        }),
      ])
      if (current !== requestId.current) return
      setSenders(senderResult)
      setDomains(domainResult)
      setSuggestions(suggestionResult)
    } catch {
      if (current === requestId.current) {
        setError(t('loadFailed'))
      }
    } finally {
      if (current === requestId.current) setLoading(false)
    }
  }, [search, policyPage, suggestionPage, suggestionStatus, t])

  useEffect(() => {
    void load()
    return () => {
      requestId.current += 1
    }
  }, [load])

  async function change(action: () => Promise<unknown>, message: string) {
    if (saving) return
    setSaving(true)
    setError(null)
    setNotice(null)
    try {
      await action()
      setNotice(message)
      await load()
    } catch {
      setError(t('saveFailed'))
    } finally {
      setSaving(false)
    }
  }

  function hide(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const value = selector.trim().toLowerCase()
    const isDomain = value.startsWith('@') || value.startsWith('*@')
    const domain = value.replace(/^\*?@/, '')
    if (
      isDomain
        ? !/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?\.[a-z]{2,}$/i.test(domain)
        : !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)
    ) {
      setError(t('invalid'))
      return
    }
    void change(
      async () => {
        if (isDomain) {
          await upsertEmailSenderDomainPolicy({ domain, action: 'deny', is_active: true })
        } else {
          await upsertEmailSenderPolicy({ sender_email: value, action: 'deny', is_active: true })
        }
        setSelector('')
      },
      t('saved', { selector: isDomain ? `@${domain}` : value })
    )
  }

  const busy = loading || saving
  return (
    <SettingsPageFrame
      actions={
        <Button asChild variant="neutral" size="sm" leadingIcon="navigation.back">
          <Link href="/settings/inbound-email">{t('back')}</Link>
        </Button>
      }
      title={t('label')}
      description={t('description')}
    >
      {error ? <Alert tone="danger" density="compact" icon="status.danger" title={error} /> : null}
      {notice ? (
        <Alert tone="success" density="compact" icon="status.success" title={notice} />
      ) : null}

      <SettingsGroup title={t('group')}>
        <form onSubmit={hide}>
          <BlockRow htmlFor="hidden-email-selector" label={t('selector')} hint={t('domainHint')}>
            <FieldWithAction
              action={
                <Button type="submit" size="sm" disabled={busy || !selector.trim()}>
                  {t('hide')}
                </Button>
              }
            >
              <Input
                id="hidden-email-selector"
                size="sm"
                value={selector}
                onChange={(event) => setSelector(event.target.value)}
                placeholder={t('placeholder')}
                required
                disabled={saving}
              />
            </FieldWithAction>
          </BlockRow>
        </form>
      </SettingsGroup>

      <SettingsGroup title={t('rules')}>
        <form
          className={styles.search}
          onSubmit={(event) => {
            event.preventDefault()
            setPolicyPage(1)
            setSearch(searchInput.trim())
          }}
        >
          <FieldWithAction
            action={
              <Button type="submit" variant="neutral" size="sm" disabled={busy}>
                {t('search')}
              </Button>
            }
          >
            <Input
              id="hidden-email-search"
              size="sm"
              aria-label={t('searchLabel')}
              value={searchInput}
              onChange={(event) => setSearchInput(event.target.value)}
              placeholder={t('searchPlaceholder')}
              disabled={saving}
            />
          </FieldWithAction>
        </form>
        <h3 className={styles.subhead}>{t('senders')}</h3>
        {loading ? <SettingsGroupSkeleton /> : null}
        {!loading && senders?.policies.length === 0 ? (
          <QuietRow>{t('emptySenders')}</QuietRow>
        ) : null}
        {senders?.policies.map((policy) => (
          <InlineRow
            key={policy.id}
            label={policy.sender_email_norm}
            hint={`${policy.is_active ? t(`action.${policy.action}`) : t('inactive')} · ${t(`source.${policy.source}`)}`}
            wide={false}
          >
            {policy.is_active ? (
              <Button
                variant="neutral"
                size="sm"
                disabled={busy}
                onClick={() =>
                  void change(() => deleteEmailSenderPolicy(policy.id), t('senderRemoved'))
                }
              >
                {t('remove')}
              </Button>
            ) : null}
          </InlineRow>
        ))}
        {senders ? (
          <Pager
            page={senders.pagination.page}
            pages={senders.pagination.total_pages}
            total={t('ruleCount', { count: senders.pagination.total })}
            busy={busy}
            onPage={setPolicyPage}
          />
        ) : null}
        <div className={styles.subhead}>
          <h3>{t('domains')}</h3>
          <p>{t('domainLimit')}</p>
        </div>
        {loading ? <SettingsGroupSkeleton /> : null}
        {!loading && domains?.policies.length === 0 ? (
          <QuietRow>{t('emptyDomains')}</QuietRow>
        ) : null}
        {domains?.policies.map((policy) => (
          <InlineRow
            key={policy.id}
            label={`@${policy.domain_norm}`}
            hint={policy.is_active ? t(`action.${policy.action}`) : t('inactive')}
            wide={false}
          >
            {policy.is_active ? (
              <Button
                variant="neutral"
                size="sm"
                disabled={busy}
                onClick={() =>
                  void change(() => deleteEmailSenderDomainPolicy(policy.id), t('domainRemoved'))
                }
              >
                {t('remove')}
              </Button>
            ) : null}
          </InlineRow>
        ))}
      </SettingsGroup>

      <SettingsGroup title={t('suggestions')} wrapDescription description={t('suggestionsHint')}>
        <div className={styles.search}>
          <SegmentedControl
            semantics="group"
            size="sm"
            label={t('filter')}
            disabled={busy}
            value={suggestionStatus}
            onValueChange={(status) => {
              setSuggestionStatus(status as SuggestionStatus)
              setSuggestionPage(1)
            }}
            options={(['pending', 'approved', 'rejected'] as const).map((status) => ({
              value: status,
              label: `${t(`status.${status}`)}${
                suggestions ? ` (${suggestions.status_counts[status]})` : ''
              }`,
            }))}
          />
        </div>
        {loading ? <SettingsGroupSkeleton /> : null}
        {!loading && suggestions?.suggestions.length === 0 ? (
          <QuietRow>{t('emptySuggestions')}</QuietRow>
        ) : null}
        {suggestions?.suggestions.map((suggestion) => (
          <InlineRow
            key={suggestion.id}
            label={suggestion.sender_email_norm}
            hint={
              <>
                {t('subject', { subject: suggestion.sample_subject || t('unknown') })}
                <br />
                {t('from', { origin: t(`origin.${suggestion.origin}`) })}
                <br />
                {t('messageCount', {
                  sender: suggestion.message_count,
                  domain: suggestion.domain_message_count,
                })}
              </>
            }
            wide={false}
          >
            {suggestion.status === 'pending' ? (
              <div className={styles.actions}>
                <Button
                  size="sm"
                  variant="neutral"
                  disabled={busy}
                  aria-label={t('hideSender', { sender: suggestion.sender_email_norm })}
                  onClick={() =>
                    void change(
                      () =>
                        reviewEmailSenderPolicySuggestions({
                          suggestion_ids: [suggestion.id],
                          decision: 'approve',
                        }),
                      t('approved')
                    )
                  }
                >
                  {t('confirm')}
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={busy}
                  aria-label={t('rejectSender', { sender: suggestion.sender_email_norm })}
                  onClick={() =>
                    void change(
                      () =>
                        reviewEmailSenderPolicySuggestions({
                          suggestion_ids: [suggestion.id],
                          decision: 'reject',
                        }),
                      t('rejected')
                    )
                  }
                >
                  {t('reject')}
                </Button>
              </div>
            ) : null}
          </InlineRow>
        ))}
        {suggestions ? (
          <Pager
            page={suggestions.pagination.page}
            pages={suggestions.pagination.total_pages}
            total={t('suggestionCount', { count: suggestions.pagination.total })}
            busy={busy}
            onPage={setSuggestionPage}
          />
        ) : null}
      </SettingsGroup>
    </SettingsPageFrame>
  )
}

function Pager({
  page,
  pages,
  total,
  busy,
  onPage,
}: {
  page: number
  pages: number
  total: string
  busy: boolean
  onPage: (page: number) => void
}) {
  const t = useTranslations('settings.inboundEmail.parts.sender_visibility')
  return (
    <div className={styles.pager}>
      <Button
        variant="ghost"
        size="sm"
        leadingIcon="navigation.back"
        disabled={busy || page <= 1}
        onClick={() => onPage(page - 1)}
      >
        {t('previous')}
      </Button>
      <span>{t('page', { page, pages, total })}</span>
      <Button
        variant="ghost"
        size="sm"
        trailingIcon="navigation.forward"
        disabled={busy || page >= pages}
        onClick={() => onPage(page + 1)}
      >
        {t('next')}
      </Button>
    </div>
  )
}
