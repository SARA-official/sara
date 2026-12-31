'use client'

import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { Alert, Button, Input, Skeleton, StateNotice } from '@/design-system'
import { SettingsGroup } from '@/components/settings/shared/SettingsControls'
import {
  OwnIdentityApiError,
  getOwnIdentity,
  renameWorkspace,
  setOwnIdentityEntry,
  type OwnIdentity,
  type OwnIdentityAddress,
  type OwnIdentityDomain,
  type OwnIdentityEntryKind,
  type OwnIdentityEntryState,
  type OwnIdentityEvidence,
} from '@/lib/api/own-identity'
import styles from './OwnIdentitySection.module.css'

/**
 * Settings > Workspace: "Wer wir sind — eigene Marken und Domains".
 *
 * The one visible, editable list of what SARA treats as ours. Derived strong signals are already
 * applied; weaker ones are offered with "Übernehmen". Every entry can be removed, every action can
 * be undone, and a manual entry always wins over derivation.
 */

interface EntryRef {
  kind: OwnIdentityEntryKind
  value: string
}

interface Notice {
  tone: 'status' | 'error'
  text: string
  /** Undo of a rename: the name to put back. */
  previousName?: string
  /** The call that takes the last action back. */
  undo?: {
    kind: OwnIdentityEntryKind
    value: string
    state: OwnIdentityEntryState
    label?: string | null
  }
}

interface OwnIdentitySectionProps {
  loadIdentity?: (refresh?: boolean) => Promise<OwnIdentity>
  saveEntry?: typeof setOwnIdentityEntry
  saveName?: typeof renameWorkspace
}

export function OwnIdentitySection({
  loadIdentity = getOwnIdentity,
  saveEntry = setOwnIdentityEntry,
  saveName = renameWorkspace,
}: OwnIdentitySectionProps) {
  const t = useTranslations('settings.workspacePage.ownIdentity')
  const locale = useLocale()
  const [identity, setIdentity] = useState<OwnIdentity | null>(null)
  const [loading, setLoading] = useState(true)
  const [failed, setFailed] = useState(false)
  const [pending, setPending] = useState<string | null>(null)
  const [notice, setNotice] = useState<Notice | null>(null)
  const [draft, setDraft] = useState('')
  const [draftLabel, setDraftLabel] = useState('')
  const [nameDraft, setNameDraft] = useState<string | null>(null)
  const readId = useRef(0)

  const load = useCallback(
    async (refresh: boolean) => {
      const id = ++readId.current
      setLoading(true)
      setFailed(false)
      try {
        const next = await loadIdentity(refresh)
        if (id === readId.current) setIdentity(next)
      } catch {
        if (id === readId.current) setFailed(true)
      } finally {
        if (id === readId.current) setLoading(false)
      }
    },
    [loadIdentity]
  )

  useEffect(() => {
    void load(false)
  }, [load])

  const number = (value: number) => value.toLocaleString(locale)
  const date = (value: string | null) =>
    value ? new Intl.DateTimeFormat(locale, { dateStyle: 'medium' }).format(new Date(value)) : '?'

  const errorText = (error: unknown, value: string) => {
    if (error instanceof OwnIdentityApiError) {
      if (error.code === 'WORKSPACE_NAME_NOT_PERMITTED') return t('name.errors.notPermitted')
      if (error.status === 403) return t('errors.adminRequired')
      if (error.code === 'OWN_IDENTITY_DOMAIN_IS_CONSUMER_MAIL') {
        return t('errors.consumerDomain', { value })
      }
      if (error.code === 'OWN_IDENTITY_ENTRY_LIMIT') {
        return t('errors.limit', { limit: identity?.manual_entry_limit ?? 0 })
      }
      if (error.code === 'VALIDATION_ERROR') return t('errors.invalid', { value })
      if (error.code === 'WORKSPACE_NAME_EMPTY') return t('name.errors.empty')
      if (error.code === 'WORKSPACE_NAME_TOO_LONG') return t('name.errors.tooLong')
      if (error.code === 'WORKSPACE_NAME_UNAVAILABLE') return t('name.errors.unavailable')
      if (error.code === 'WORKSPACE_NAME_NOT_PERMITTED') return t('name.errors.notPermitted')
    }
    return t('errors.actionFailed', { value })
  }

  const apply = async (
    entry: EntryRef,
    state: OwnIdentityEntryState,
    done: string,
    undo?: Notice['undo'],
    label?: string | null
  ): Promise<boolean> => {
    if (pending) return false
    setPending(entry.value)
    try {
      setIdentity(await saveEntry({ ...entry, state, label }))
      setNotice({ tone: 'status', text: done, undo })
      return true
    } catch (error) {
      setNotice({ tone: 'error', text: errorText(error, entry.value) })
      return false
    } finally {
      setPending(null)
    }
  }

  const derivedUndo = (entry: EntryRef): Notice['undo'] => ({ ...entry, state: 'derived' })

  const removeDomain = (item: OwnIdentityDomain) => {
    const entry: EntryRef = { kind: 'domain', value: item.domain }
    const derivedStrong =
      item.strength === 'strong' && item.evidence.some((e) => e.source !== 'manual') && !item.manual
    // A derived entry needs an explicit "not ours"; a hand-added one is simply forgotten.
    return apply(
      entry,
      derivedStrong ? 'not_own' : 'derived',
      t('notices.removed', { value: item.domain }),
      derivedStrong ? derivedUndo(entry) : { ...entry, state: 'own', label: item.label }
    )
  }
  const adopt = (entry: EntryRef) =>
    apply(entry, 'own', t('notices.adopted', { value: entry.value }), derivedUndo(entry))
  const reject = (entry: EntryRef) =>
    apply(entry, 'not_own', t('notices.rejected', { value: entry.value }), derivedUndo(entry))
  const restore = (entry: EntryRef) =>
    apply(entry, 'derived', t('notices.restored', { value: entry.value }), {
      ...entry,
      state: 'not_own',
    })
  const removeAddress = (item: OwnIdentityAddress) => {
    const entry: EntryRef = { kind: 'address', value: item.address }
    return apply(
      entry,
      item.manual ? 'derived' : 'not_own',
      t('notices.removed', { value: item.address }),
      item.manual ? { ...entry, state: 'own' } : derivedUndo(entry)
    )
  }

  const rename = async (next: string, undoOf?: string) => {
    if (pending || !identity) return
    const previous = identity.workspace_name ?? ''
    setPending('workspace-name')
    try {
      const updated = await saveName(next)
      setIdentity(updated)
      setNameDraft(null)
      setNotice(
        undoOf === undefined
          ? {
              tone: 'status',
              text: t('name.saved', { name: updated.workspace_name ?? '' }),
              previousName: previous || undefined,
            }
          : { tone: 'status', text: t('name.restored', { name: updated.workspace_name ?? '' }) }
      )
    } catch (error) {
      setNotice({ tone: 'error', text: errorText(error, next) })
    } finally {
      setPending(null)
    }
  }
  const submitName = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (nameDraft === null) return
    void rename(nameDraft)
  }

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const value = draft.trim()
    if (!value) return
    const kind: OwnIdentityEntryKind = value.includes('@') ? 'address' : 'domain'
    const added = await apply(
      { kind, value },
      'own',
      t('notices.added', { value }),
      undefined,
      kind === 'domain' ? draftLabel.trim() || null : null
    )
    if (added) {
      setDraft('')
      setDraftLabel('')
    }
  }

  const evidenceText = (evidence: OwnIdentityEvidence): string => {
    switch (evidence.source) {
      case 'mailbox_account':
        return t('evidence.mailboxAccount', { count: evidence.addresses ?? 1 })
      case 'mailbox_identity':
        return t('evidence.mailboxIdentity', { count: evidence.addresses ?? 1 })
      case 'user_email':
        return t('evidence.userEmail', { count: evidence.addresses ?? 1 })
      case 'outbound_from':
        return t('evidence.outboundFrom', { messages: evidence.messages ?? 0 })
      case 'personal_website':
        return t('evidence.personalWebsite')
      case 'hat_identity':
        return t('evidence.hatIdentity')
      case 'inbound_recipient':
        // Sender diversity is only measured on mail to addresses that are not yet known as own;
        // for a domain known from a mailbox it is 0 and says nothing, so it is left out.
        return (evidence.sender_domains ?? 0) > 0
          ? t('evidence.inboundRecipient', {
              messages: evidence.messages ?? 0,
              senders: evidence.sender_domains ?? 0,
            })
          : t('evidence.inboundRecipientPlain', { messages: evidence.messages ?? 0 })
      case 'manual':
        return t('evidence.manual')
    }
  }

  const addressSource = (item: OwnIdentityAddress): string => {
    switch (item.source) {
      case 'mailbox_account':
        return t('addressSource.mailboxAccount')
      case 'mailbox_identity':
        return t('addressSource.mailboxIdentity')
      case 'user_email':
        return t('addressSource.userEmail')
      case 'outbound_from':
        return t('addressSource.outboundFrom', { messages: item.messages ?? 0 })
      case 'inbound_recipient':
        return t('addressSource.inboundRecipient', { messages: item.messages ?? 0 })
      default:
        return t('evidence.manual')
    }
  }

  const domainRow = (item: OwnIdentityDomain, actions: ReactNode) => (
    <div key={item.domain} className={styles.row} aria-busy={pending === item.domain}>
      <div className={styles.text}>
        <p className={styles.name}>
          {item.domain}
          {item.label ? <span> · {item.label}</span> : null}
        </p>
        <p className={styles.hint}>
          {t('detectedFrom')} {item.evidence.map(evidenceText).join(' · ')}
          {item.last_seen ? ` · ${t('lastSeen', { date: date(item.last_seen) })}` : ''}
        </p>
      </div>
      <div className={styles.actions}>{actions}</div>
    </div>
  )

  const canManage = identity?.can_manage_domains === true
  const currentName = identity?.workspace_name?.trim() ?? ''
  const busy = pending !== null

  return (
    <SettingsGroup
      padded
      wrapDescription
      // The link "/settings/workspace#own-identity" on the companies page lands on this heading.
      titleId="own-identity"
      title={t('title')}
      description={t('description')}
      headerAction={
        <Button
          variant="ghost"
          size="sm"
          iconOnly
          className={styles.edgeIcon}
          icon="action.refresh"
          loading={loading}
          onClick={() => void load(true)}
          aria-label={t('refresh')}
          title={t('refresh')}
        />
      }
    >
      {failed ? (
        <StateNotice
          kind="error"
          message={t('loadError')}
          action={{ label: t('retry'), onAction: () => void load(false) }}
        />
      ) : !identity ? (
        <div className={styles.list} aria-busy="true">
          {[0, 1, 2].map((index) => (
            <div key={index} className={styles.row}>
              <div className={styles.text}>
                <Skeleton size="sm" className={styles.skeletonName} />
                <Skeleton size="xs" />
              </div>
            </div>
          ))}
        </div>
      ) : (
        <div>
          {notice ? (
            <Alert
              tone={notice.tone === 'error' ? 'danger' : 'success'}
              icon={notice.tone === 'error' ? 'status.error' : 'status.success'}
              density="compact"
              role={notice.tone === 'error' ? 'alert' : 'status'}
              className={styles.notice}
            >
              <div className={styles.noticeRow}>
                <span>{notice.text}</span>
                {notice.previousName ? (
                  <Button
                    variant="neutral"
                    size="xs"
                    disabled={busy}
                    onClick={() => void rename(notice.previousName!, notice.previousName)}
                  >
                    {t('undo')}
                  </Button>
                ) : null}
                {notice.undo ? (
                  <Button
                    variant="neutral"
                    size="xs"
                    disabled={busy}
                    onClick={() => {
                      const undo = notice.undo!
                      void apply(
                        { kind: undo.kind, value: undo.value },
                        undo.state,
                        t('notices.undone', { value: undo.value }),
                        undefined,
                        undo.label
                      )
                    }}
                  >
                    {t('undo')}
                  </Button>
                ) : null}
              </div>
            </Alert>
          ) : null}

          <h3 className={styles.groupTitle}>{t('name.title')}</h3>
          {identity.can_rename_workspace ? (
            <form method="post" className={styles.nameForm} onSubmit={submitName}>
              <Input
                size="sm"
                value={nameDraft ?? currentName}
                onChange={(event) => setNameDraft(event.target.value)}
                aria-label={t('name.title')}
                autoComplete="off"
                maxLength={120}
              />
              <Button
                type="submit"
                size="sm"
                disabled={
                  busy ||
                  nameDraft === null ||
                  nameDraft.trim().length === 0 ||
                  nameDraft.trim() === currentName
                }
              >
                {t('name.save')}
              </Button>
            </form>
          ) : (
            <p className={styles.name}>{currentName || '?'}</p>
          )}
          <p className={styles.hint}>
            {identity.can_rename_workspace ? t('name.hint') : t('name.readOnlyHint')}
          </p>

          {!identity.inbound_evidence_complete ? (
            <p className={styles.hint} role="status">
              {t('incomplete')}
            </p>
          ) : null}

          <h3 className={styles.groupTitle}>
            {t('groups.domains', { count: identity.domains.length })}
          </h3>
          {identity.domains.length === 0 ? (
            <p className={styles.hint}>
              {identity.identity_seed_present ? t('empty.domains') : t('empty.noSeed')}
            </p>
          ) : (
            <div className={styles.list}>
              {identity.domains.map((item) =>
                domainRow(
                  item,
                  canManage ? (
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={busy}
                      aria-label={t('actions.removeNamed', { value: item.domain })}
                      onClick={() => void removeDomain(item)}
                    >
                      {t('actions.remove')}
                    </Button>
                  ) : null
                )
              )}
            </div>
          )}

          {identity.suggested.length > 0 ? (
            <>
              <h3 className={styles.groupTitle}>
                {t('groups.suggested', { count: identity.suggested.length })}
              </h3>
              <p className={styles.hint}>{t('suggestedHint')}</p>
              <div className={styles.list}>
                {identity.suggested.map((item) =>
                  domainRow(
                    item,
                    canManage ? (
                      <>
                        <Button
                          variant="neutral"
                          size="sm"
                          disabled={busy}
                          aria-label={t('actions.adoptNamed', { value: item.domain })}
                          onClick={() => void adopt({ kind: 'domain', value: item.domain })}
                        >
                          {t('actions.adopt')}
                        </Button>
                        <Button
                          variant="ghost"
                          size="sm"
                          disabled={busy}
                          aria-label={t('actions.rejectNamed', { value: item.domain })}
                          onClick={() => void reject({ kind: 'domain', value: item.domain })}
                        >
                          {t('actions.reject')}
                        </Button>
                      </>
                    ) : null
                  )
                )}
              </div>
            </>
          ) : null}

          <h3 className={styles.groupTitle}>
            {t('groups.addresses', { count: identity.addresses.length })}
          </h3>
          <p className={styles.hint}>{t('addressesHint')}</p>
          {identity.addresses.length + identity.suggested_addresses.length === 0 ? (
            <p className={styles.hint}>{t('empty.addresses')}</p>
          ) : (
            <div className={styles.list}>
              {identity.addresses.map((item) => (
                <div key={item.address} className={styles.row} aria-busy={pending === item.address}>
                  <div className={styles.text}>
                    <p className={styles.name}>{item.address}</p>
                    <p className={styles.hint}>
                      {t('detectedFrom')} {item.manual ? t('evidence.manual') : addressSource(item)}
                    </p>
                  </div>
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={busy}
                    aria-label={t('actions.removeNamed', { value: item.address })}
                    onClick={() => void removeAddress(item)}
                  >
                    {t('actions.remove')}
                  </Button>
                </div>
              ))}
              {identity.suggested_addresses.map((item) => (
                <div key={item.address} className={styles.row} aria-busy={pending === item.address}>
                  <div className={styles.text}>
                    <p className={styles.name}>
                      {item.address}
                      <span> · {t('suggestionBadge')}</span>
                    </p>
                    <p className={styles.hint}>
                      {t('detectedFrom')} {addressSource(item)}
                    </p>
                  </div>
                  <div className={styles.actions}>
                    <Button
                      variant="neutral"
                      size="sm"
                      disabled={busy}
                      aria-label={t('actions.adoptNamed', { value: item.address })}
                      onClick={() => void adopt({ kind: 'address', value: item.address })}
                    >
                      {t('actions.adopt')}
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={busy}
                      aria-label={t('actions.rejectNamed', { value: item.address })}
                      onClick={() => void reject({ kind: 'address', value: item.address })}
                    >
                      {t('actions.reject')}
                    </Button>
                  </div>
                </div>
              ))}
            </div>
          )}

          {identity.removed.length > 0 ? (
            <>
              <h3 className={styles.groupTitle}>
                {t('groups.removed', { count: identity.removed.length })}
              </h3>
              <div className={styles.list}>
                {identity.removed.map((item) => (
                  <div key={`${item.kind}:${item.value}`} className={styles.row}>
                    <div className={styles.text}>
                      <p className={styles.name}>{item.value}</p>
                      <p className={styles.hint}>
                        {t('removedDetail', { date: date(item.removed_at) })}
                        {item.derived_strength ? ` · ${t('removedWouldBe')}` : ''}
                      </p>
                    </div>
                    {item.kind === 'address' || canManage ? (
                      <Button
                        variant="ghost"
                        size="sm"
                        disabled={busy}
                        aria-label={t('actions.restoreNamed', { value: item.value })}
                        onClick={() => void restore({ kind: item.kind, value: item.value })}
                      >
                        {t('actions.restore')}
                      </Button>
                    ) : null}
                  </div>
                ))}
              </div>
            </>
          ) : null}

          <h3 className={styles.groupTitle}>{t('add.title')}</h3>
          <form method="post" className={styles.addForm} onSubmit={(event) => void submit(event)}>
            <Input
              size="sm"
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              placeholder={t('add.placeholder')}
              aria-label={t('add.valueLabel')}
              autoComplete="off"
              maxLength={320}
            />
            <Input
              size="sm"
              value={draftLabel}
              onChange={(event) => setDraftLabel(event.target.value)}
              placeholder={t('add.labelPlaceholder')}
              aria-label={t('add.labelLabel')}
              autoComplete="off"
              maxLength={80}
              disabled={draft.includes('@')}
            />
            <Button type="submit" size="sm" disabled={busy || draft.trim().length < 3}>
              {t('add.submit')}
            </Button>
          </form>
          {!canManage ? <p className={styles.hint}>{t('adminHint')}</p> : null}

          <p className={styles.hint}>
            {t('footer.belowThreshold', {
              count: identity.below_suggestion_threshold,
              min: identity.thresholds.inbound_suggest_min_messages,
            })}
            {' · '}
            {t('footer.manual', {
              count: number(identity.manual_entries),
              limit: number(identity.manual_entry_limit),
            })}
            {' · '}
            {t('footer.computedAt', {
              time: new Intl.DateTimeFormat(locale, {
                dateStyle: 'medium',
                timeStyle: 'short',
              }).format(new Date(identity.computed_at)),
            })}
          </p>
          <p className={styles.hint}>
            {t('footer.rule', {
              messages: identity.thresholds.inbound_strong_min_messages,
              senders: identity.thresholds.inbound_strong_min_sender_domains_per_address,
              months: identity.thresholds.inbound_strong_max_age_months,
            })}
          </p>
        </div>
      )}
    </SettingsGroup>
  )
}
