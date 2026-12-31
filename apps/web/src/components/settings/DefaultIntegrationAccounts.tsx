'use client'

import { useEffect, useMemo, useState } from 'react'
import { useTranslations } from 'next-intl'

import {
  Card,
  Combobox,
  SaraIcon,
  Skeleton,
  StateNotice,
  useToast,
  type ComboboxOption,
  type IconName,
} from '@/design-system'
import {
  defaultIntegrationAccountsApi,
  type DefaultIntegrationAccountPatch,
  type DefaultIntegrationAccountSettings,
} from '@/lib/api/default-integration-accounts'
import { getOwnIdentity } from '@/lib/api/own-identity'
import { testAccountOrigin } from './integration-account-view'
import styles from './IntegrationsHub.module.css'

type SelectedDefaults = { calendar: string; mail: string; board: string }
/** The list needs a value for "no saved default"; the API and the state use an empty string. */
const NO_DEFAULT = 'none'

type DefaultsStatus = { state: 'ready' | 'unavailable'; unset: number; unavailable: number }

function selectionFrom(settings: DefaultIntegrationAccountSettings): SelectedDefaults {
  return {
    calendar: settings.defaults.calendar.account_id ?? '',
    mail: settings.defaults.mail.account_id ?? '',
    board: settings.defaults.board.board_id ?? '',
  }
}

function boardOptions(
  boards: DefaultIntegrationAccountSettings['boards'],
  noDefaultLabel: string
): ComboboxOption[] {
  return [
    { value: NO_DEFAULT, label: noDefaultLabel },
    ...boards.map((board) => {
      const ownerLabel =
        board.owner_type === 'initiative'
          ? board.initiative_name
          : board.owner_type === 'goal'
            ? board.goal_title
            : null
      return {
        value: board.id,
        label: board.name,
        description: ownerLabel ?? undefined,
        searchText: `${board.name} ${ownerLabel ?? ''} ${board.owner_type}`,
      }
    }),
  ]
}

function accountOptions(
  accounts: DefaultIntegrationAccountSettings['accounts']['mail'],
  noDefaultLabel: string,
  providerLabel: (
    provider: DefaultIntegrationAccountSettings['accounts']['mail'][number]['provider']
  ) => string
): ComboboxOption[] {
  return [
    { value: NO_DEFAULT, label: noDefaultLabel },
    ...accounts.map((account) => {
      const email = account.email?.trim() || ''
      const displayName = account.label.trim()
      const sameAsEmail =
        Boolean(email) && displayName.toLocaleLowerCase() === email.toLocaleLowerCase()
      const identityLabel = displayName || providerLabel(account.provider)
      return {
        value: account.id,
        label: sameAsEmail ? `${providerLabel(account.provider)} · ${email}` : identityLabel,
        description: sameAsEmail ? undefined : email || undefined,
        searchText: `${displayName} ${email} ${providerLabel(account.provider)}`,
      }
    }),
  ]
}

function preserveUnavailableSelection(
  options: ComboboxOption[],
  value: string | null,
  unavailable: boolean,
  label: string
): ComboboxOption[] {
  if (!unavailable || !value || options.some((option) => option.value === value)) return options
  return [...options, { value, label }]
}

export function DefaultIntegrationAccounts({
  onStatus,
}: {
  onStatus?: (status: DefaultsStatus) => void
}) {
  const t = useTranslations('settings.defaultIntegrationAccounts')
  const tSave = useTranslations('settings.accountPages.save')
  const [settings, setSettings] = useState<DefaultIntegrationAccountSettings | null>(null)
  const [selected, setSelected] = useState<SelectedDefaults>({ calendar: '', mail: '', board: '' })
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState<keyof SelectedDefaults | null>(null)
  const [loadFailed, setLoadFailed] = useState(false)
  // A failed save stays on the card until the next attempt; a toast would be gone after seconds.
  const [saveError, setSaveError] = useState<{
    field: keyof SelectedDefaults
    value: string
    detail: string
  } | null>(null)
  const { toast } = useToast()
  // Test accounts are never useful defaults (decided 2026-11-09, Q8). The label check works
  // at once; addresses marked as test senders join in when the identity read arrives.
  const [testSenders, setTestSenders] = useState<string[] | null>(null)
  useEffect(() => {
    let active = true
    void getOwnIdentity()
      .then((identity) => {
        if (active) setTestSenders(identity.test_sender_addresses ?? [])
      })
      .catch(() => undefined)
    return () => {
      active = false
    }
  }, [])
  const withoutTestAccounts = (
    accounts: DefaultIntegrationAccountSettings['accounts']['mail'],
    selectedId: string | null
  ) =>
    accounts.filter(
      (account) => account.id === selectedId || !testAccountOrigin(account, testSenders)
    )

  useEffect(() => {
    let active = true
    void defaultIntegrationAccountsApi
      .get()
      .then((result) => {
        if (!active) return
        const defaultStates = ['calendar', 'mail', 'board'].map(
          (key) => (result.defaults as Record<string, { state?: string }> | undefined)?.[key]?.state
        )
        if (
          defaultStates.some(
            (state) => !['unset', 'available', 'unavailable'].includes(state ?? '')
          )
        ) {
          throw new Error(t('invalidResponse'))
        }
        setSettings(result)
        setSelected(selectionFrom(result))
        onStatus?.({
          state: 'ready',
          unset: Object.values(result.defaults).filter((item) => item.state === 'unset').length,
          unavailable: Object.values(result.defaults).filter((item) => item.state === 'unavailable')
            .length,
        })
      })
      .catch(() => {
        if (active) {
          setLoadFailed(true)
          onStatus?.({ state: 'unavailable', unset: 0, unavailable: 0 })
        }
      })
      .finally(() => {
        if (active) setLoading(false)
      })
    return () => {
      active = false
    }
  }, [])

  const calendarOptions = useMemo(() => {
    const accounts = withoutTestAccounts(
      settings?.accounts.calendar ?? [],
      settings?.defaults.calendar.account_id ?? null
    )
    const noDefaultLabel =
      accounts.length === 0
        ? t('noEligibleAccounts')
        : accounts.length === 1
          ? t('automaticDefault', {
              account:
                accounts[0]?.email || accounts[0]?.label || t(`providers.${accounts[0]?.provider}`),
            })
          : t('askEachTime')
    return preserveUnavailableSelection(
      accountOptions(accounts, noDefaultLabel, (provider) => t(`providers.${provider}`)),
      settings?.defaults.calendar.account_id ?? null,
      settings?.defaults.calendar.state === 'unavailable',
      t('unavailableOption')
    )
  }, [settings?.accounts.calendar, settings?.defaults.calendar, testSenders, t])
  const mailOptions = useMemo(() => {
    const accounts = withoutTestAccounts(
      settings?.accounts.mail ?? [],
      settings?.defaults.mail.account_id ?? null
    )
    const noDefaultLabel =
      accounts.length === 0
        ? t('noEligibleAccounts')
        : accounts.length === 1
          ? t('automaticDefault', {
              account:
                accounts[0]?.email || accounts[0]?.label || t(`providers.${accounts[0]?.provider}`),
            })
          : t('askEachTime')
    return preserveUnavailableSelection(
      accountOptions(accounts, noDefaultLabel, (provider) => t(`providers.${provider}`)),
      settings?.defaults.mail.account_id ?? null,
      settings?.defaults.mail.state === 'unavailable',
      t('unavailableOption')
    )
  }, [settings?.accounts.mail, settings?.defaults.mail, testSenders, t])
  const taskBoardOptions = useMemo(
    () =>
      preserveUnavailableSelection(
        boardOptions(settings?.boards ?? [], t('askEachTime')),
        settings?.defaults.board.board_id ?? null,
        settings?.defaults.board.state === 'unavailable',
        t('unavailableOption')
      ),
    [settings?.boards, settings?.defaults.board, t]
  )

  async function saveSelection(field: keyof SelectedDefaults, value: string) {
    if (!settings || saving) return
    const currentValue =
      field === 'calendar'
        ? (settings.defaults.calendar.account_id ?? '')
        : field === 'mail'
          ? (settings.defaults.mail.account_id ?? '')
          : (settings.defaults.board.board_id ?? '')
    if (currentValue === value) return

    setSelected((current) => ({ ...current, [field]: value }))
    setSaving(field)
    setSaveError(null)
    try {
      const patch: DefaultIntegrationAccountPatch =
        field === 'calendar'
          ? { calendar_account_id: value || null }
          : field === 'mail'
            ? { mail_account_id: value || null }
            : { default_board_id: value || null }
      const next = await defaultIntegrationAccountsApi.update(patch)
      setSettings(next)
      setSelected(selectionFrom(next))
      onStatus?.({
        state: 'ready',
        unset: Object.values(next.defaults).filter((item) => item.state === 'unset').length,
        unavailable: Object.values(next.defaults).filter((item) => item.state === 'unavailable')
          .length,
      })
      toast({ title: t('saved'), variant: 'success' })
    } catch (error) {
      setSelected((current) => ({ ...current, [field]: currentValue }))
      const code = (error as { code?: string })?.code
      const unavailable = code === 'DEFAULT_ACCOUNT_NOT_AVAILABLE' || code === 'DEFAULT_BOARD_NOT_AVAILABLE'
      setSaveError({ field, value, detail: t(unavailable ? 'unavailableChoice' : 'saveFailedDetail') })
    } finally {
      setSaving(null)
    }
  }

  const rows: Array<{
    field: keyof SelectedDefaults
    icon: IconName
    label: string
    subtitle: string
    unavailable: boolean
    options: ComboboxOption[]
  }> = settings
    ? [
        {
          field: 'calendar',
          icon: 'entity.event',
          label: t('calendarLabel'),
          subtitle: t('calendarSubtitle'),
          unavailable: settings.defaults.calendar.state === 'unavailable',
          options: calendarOptions,
        },
        {
          field: 'mail',
          icon: 'entity.email',
          label: t('mailLabel'),
          subtitle: t('mailSubtitle'),
          unavailable: settings.defaults.mail.state === 'unavailable',
          options: mailOptions,
        },
        {
          field: 'board',
          icon: 'navigation.tasks',
          label: t('boardLabel'),
          subtitle: t('boardSubtitle'),
          unavailable: settings.defaults.board.state === 'unavailable',
          options: taskBoardOptions,
        },
      ]
    : []

  return (
    <Card
      flush
      className={styles.anchor}
      role="group"
      aria-label={t('title')}
      aria-busy={loading || undefined}
    >
      {loadFailed ? (
        <div className={styles.inset}>
          <StateNotice
            kind="error"
            message={t('loadFailed')}
          />
        </div>
      ) : null}
      {saveError ? (
        <div className={styles.inset}>
          <StateNotice
            kind="error"
            message={`${t('saveFailed')} ${saveError.detail}`}
            action={{
              label: tSave('retry'),
              onAction: () => void saveSelection(saveError.field, saveError.value),
            }}
          />
        </div>
      ) : null}
      {loading
        ? [0, 1, 2].map((index) => (
            <div key={index} className={styles.settingRow}>
              <div className={styles.skeletonLines}>
                <Skeleton size="sm" className={styles.skeletonTitle} />
                <Skeleton size="xs" className={styles.skeletonDetail} />
              </div>
              <Skeleton size="md" className={styles.settingControl} />
            </div>
          ))
        : null}
      {rows.map((row) => (
        <div key={row.field} className={styles.settingRow}>
          <div className={styles.settingText}>
            <SaraIcon name={row.icon} size="md" decorative />
            <div>
              <span id={`default-${row.field}-label`} className={styles.rowTitle}>
                {row.label}
              </span>
              <span className={styles.rowDetail}>{row.subtitle}</span>
              {row.unavailable ? (
                <span className={`${styles.rowDetail} ${styles.warn}`}>{t('unavailable')}</span>
              ) : null}
            </div>
          </div>
          <div className={styles.settingControl}>
            <Combobox
              aria-labelledby={`default-${row.field}-label`}
              label={row.label}
              size="sm"
              value={selected[row.field] || NO_DEFAULT}
              onValueChange={(value) =>
                void saveSelection(row.field, !value || value === NO_DEFAULT ? '' : value)
              }
              options={row.options}
              showSelectedDescription
              placeholder={t('placeholder')}
              searchLabel={t('search')}
              searchPlaceholder={t('search')}
              emptyMessage={t('empty')}
              loading={saving === row.field}
              disabled={saving !== null}
            />
          </div>
        </div>
      ))}
    </Card>
  )
}
