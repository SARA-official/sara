/**
 * SearchSettings Component
 */
'use client'

import { integrationError, parseIntegrationFailure } from './integration-request-error'
import { useEffect, useMemo, useState } from 'react'
import { useLocale, useTimeZone, useTranslations } from 'next-intl'
import {
  Alert,
  Badge,
  Button,
  Card,
  Combobox,
  Input,
  Label,
  RadioGroup,
  RadioGroupItem,
  SaraIcon,
  Skeleton,
  StatusDot,
  cn,
} from '@/design-system'
import { getAuthHeaders } from '@/lib/auth-utils'
import { getApiBaseUrl } from '@/lib/api-config'
import { IntegrationProviderMark } from './IntegrationProviderMark'
import { compactMaskedKey, shortKeyDate } from './integration-key-presentation'
import styles from './AiSettings.module.css'

type SearchProvider = 'brave' | 'serper' | 'auto'

export type SearchSettingsSummary =
  | { state: 'loading' | 'unavailable' }
  | { state: 'ready'; provider: SearchProvider; connected: boolean | null }

interface SearchSettingsState {
  provider: SearchProvider
  country?: string
  language?: string
  effective_source: 'tenant_override' | 'product_default'
  can_edit: boolean
  has_api_key: boolean
  has_api_keys?: {
    brave: boolean
    serper: boolean
  }
  key_preview?: {
    brave: string | null
    serper: string | null
  }
  provider_status?: {
    brave: {
      connected: boolean | null
      source: 'tenant' | 'none'
      created_at?: string | null
    }
    serper: {
      connected: boolean | null
      source: 'tenant' | 'none'
      created_at?: string | null
    }
  }
  available_providers: SearchProvider[]
}

function displayOptions(locale: string, type: 'region' | 'language') {
  const names = new Intl.DisplayNames([locale], { type })
  const upperCase = type === 'region'
  // The code is searchable too: "AT" finds Austria.
  const options: Array<{ value: string; label: string; searchText: string }> = []

  for (let first = 65; first <= 90; first += 1) {
    for (let second = 65; second <= 90; second += 1) {
      const pair = String.fromCharCode(first, second)
      const value = upperCase ? pair : pair.toLowerCase()
      const label = names.of(value)
      if (label && label.toLocaleLowerCase(locale) !== value.toLocaleLowerCase(locale)) {
        options.push({ value, label, searchText: `${label} ${value}` })
      }
    }
  }

  return options.sort((left, right) => left.label.localeCompare(right.label, locale))
}

function displayName(locale: string, type: 'region' | 'language', value: string) {
  try {
    return new Intl.DisplayNames([locale], { type }).of(value) ?? value
  } catch {
    return value
  }
}

const isCountry = (value: string | undefined) => /^[A-Z]{2}$/.test(value ?? '')
const isLanguage = (value: string | undefined) =>
  /^(?=.{2,35}$)[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/.test(value ?? '')

interface SearchProviderCardProps {
  provider: 'brave' | 'serper'
  title: string
  subtitle: string
  description: string
  currentValue: string | null | undefined
  connected: boolean | null
  connectedLabel: string
  expanded: boolean
  saving: boolean
  testing: boolean
  inputValue: string
  showKey: boolean
  testPassed: boolean | null
  canEdit: boolean
  onExpandedChange: (next: boolean) => void
  onInputChange: (value: string) => void
  onShowKeyChange: (next: boolean) => void
  onTest: () => void
  onRemove: () => void
  onSave: () => void
}

function SearchProviderCard({
  provider,
  title,
  subtitle,
  description,
  currentValue,
  connected,
  connectedLabel,
  expanded,
  saving,
  testing,
  inputValue,
  showKey,
  testPassed,
  canEdit,
  onExpandedChange,
  onInputChange,
  onShowKeyChange,
  onTest,
  onRemove,
  onSave,
}: SearchProviderCardProps) {
  const t = useTranslations('settings.searchPage')
  return (
    <div className={styles.stack}>
      <div className={styles.record}>
        <IntegrationProviderMark provider={provider} label={title} small />
        <div className={styles.lines}>
          <h4 className={cn(styles.name, styles.inline)}>
            {title}{' '}
            <span className={cn(styles.help, styles.code)}>
              {currentValue
                ? compactMaskedKey(currentValue)
                : connected === false
                  ? t('providerCard.noKeyStored')
                  : connected === null
                    ? t('status.unknown')
                    : null}
            </span>
          </h4>
          <p className={styles.help}>{subtitle}</p>
        </div>
        <div className={styles.recordActions}>
          <StatusDot size="sm" tone={connected ? 'success' : 'neutral'}>
            {connectedLabel}
          </StatusDot>
          <Button
            variant="neutral"
            size="sm"
            aria-expanded={expanded}
            onClick={() => onExpandedChange(!expanded)}
            disabled={!canEdit}
          >
            {expanded
              ? t('providerCard.hideDetails')
              : currentValue
                ? t('providerCard.replaceKey')
                : t('providerCard.addKey')}
          </Button>
        </div>
      </div>

      {expanded ? (
        <div className={styles.stack}>
          <p className={styles.help}>{description}</p>
          <div className={styles.stackTight}>
            <Label htmlFor={`search-key-${title}`}>
              {t('providerCard.keyLabel', {
                provider: provider === 'brave' ? 'Brave' : 'Serper',
              })}
            </Label>
            <Input
              size="sm"
              id={`search-key-${title}`}
              name={`integration-search-${provider}-secret`}
              autoComplete="new-password"
              autoCapitalize="none"
              spellCheck={false}
              type={showKey ? 'text' : 'password'}
              placeholder={t('providerCard.keyPlaceholder', {
                provider: provider === 'brave' ? 'Brave' : 'Serper',
              })}
              value={inputValue}
              onChange={(e) => onInputChange(e.target.value)}
              disabled={saving || !canEdit}
              trailingAction={
                <Button
                  variant="ghost"
                  size="sm"
                  iconOnly
                  icon={showKey ? 'action.hide' : 'action.show'}
                  aria-label={t(showKey ? 'providerCard.hideKey' : 'providerCard.showKey')}
                  onClick={() => onShowKeyChange(!showKey)}
                  disabled={saving || !canEdit}
                />
              }
            />
            <p className={styles.help}>{t('providerCard.keyHelp')}</p>
          </div>
          <div className={styles.actionsStart}>
            <Button
              variant="neutral"
              size="sm"
              onClick={onTest}
              disabled={!canEdit || testing || connected !== true}
              loading={testing}
            >
              {t('providerCard.testConnection')}
            </Button>
            <Button
              variant="ghost"
              size="sm"
              onClick={onRemove}
              disabled={!canEdit || saving || !currentValue}
            >
              {t('providerCard.removeKey')}
            </Button>
            <Button
              size="sm"
              onClick={onSave}
              disabled={!canEdit || saving || !inputValue.trim()}
              loading={saving}
            >
              {t('providerCard.saveKey')}
            </Button>
            {testPassed === true ? (
              <span className={styles.success}>
                <SaraIcon name="status.success" label={t('providerCard.connectionSucceeded')} />
              </span>
            ) : null}
            {testPassed === false ? (
              <span className={styles.danger}>
                <SaraIcon name="status.failed" label={t('providerCard.connectionFailed')} />
              </span>
            ) : null}
          </div>
        </div>
      ) : null}
    </div>
  )
}

export function SearchSettings({
  onSummary,
}: {
  onSummary?: (summary: SearchSettingsSummary) => void
} = {}) {
  const t = useTranslations('settings.searchPage')
  const errors = useTranslations('settings.integrationErrors')
  const locale = useLocale()
  const timeZone = useTimeZone()
  const [routingSaving, setRoutingSaving] = useState(false)
  const [routingMessage, setRoutingMessage] = useState<string | null>(null)
  const [settings, setSettings] = useState<SearchSettingsState | null>(null)
  const [loading, setLoading] = useState(true)
  const [statusAvailable, setStatusAvailable] = useState(false)
  const [saving, setSaving] = useState(false)
  const [testing, setTesting] = useState(false)
  const [showBraveApiKey, setShowBraveApiKey] = useState(false)
  const [showSerperApiKey, setShowSerperApiKey] = useState(false)
  const [braveApiKey, setBraveApiKey] = useState('')
  const [serperApiKey, setSerperApiKey] = useState('')
  const [selectedProvider, setSelectedProvider] = useState<SearchProvider>('auto')
  const [country, setCountry] = useState('')
  const [language, setLanguage] = useState('')
  const [locationSaving, setLocationSaving] = useState(false)
  const [message, setMessage] = useState<{ type: 'success' | 'error'; text: string } | null>(null)
  const [testResult, setTestResult] = useState<{ provider: string; success: boolean } | null>(null)
  const [expandedCard, setExpandedCard] = useState<'brave' | 'serper' | null>(null)

  useEffect(() => {
    void loadSettings()
  }, [])

  useEffect(() => {
    if (loading) {
      onSummary?.({ state: 'loading' })
      return
    }
    if (!statusAvailable || !settings) {
      onSummary?.({ state: 'unavailable' })
      return
    }
    const brave = settings.provider_status?.brave?.connected ?? settings.has_api_keys?.brave ?? null
    const serper =
      settings.provider_status?.serper?.connected ?? settings.has_api_keys?.serper ?? null
    const connected =
      settings.provider === 'brave'
        ? brave
        : settings.provider === 'serper'
          ? serper
          : brave === true || serper === true
            ? true
            : brave === false && serper === false
              ? false
              : null
    onSummary?.({ state: 'ready', provider: settings.provider, connected })
  }, [loading, statusAvailable, settings, onSummary])

  const loadSettings = async ({ preserveLocation = false } = {}) => {
    try {
      setLoading(true)
      const headers = await getAuthHeaders()
      const response = await fetch(`${getApiBaseUrl()}/api/users/settings/search`, { headers })
      if (!response.ok) throw parseIntegrationFailure(await response.text(), response.status)
      const data = await response.json()
      setSettings(data)
      setStatusAvailable(true)
      setSelectedProvider(data.provider)
      if (!preserveLocation) {
        setCountry(typeof data.country === 'string' ? data.country.toUpperCase() : '')
        setLanguage(typeof data.language === 'string' ? data.language : '')
      }
      setExpandedCard((prev) => {
        if (prev) return prev
        if (data?.has_api_keys?.brave) return null
        if (data?.has_api_keys?.serper) return null
        return 'brave'
      })
      return data as SearchSettingsState
    } catch (error) {
      if (!preserveLocation) setStatusAvailable(false)
      setMessage({
        type: 'error',
        text: integrationError(errors, error, t('errors.load')),
      })
      return null
    } finally {
      setLoading(false)
    }
  }

  const locationReady = Boolean(
    settings && isCountry(settings.country) && isLanguage(settings.language)
  )

  const countryOptions = useMemo(() => {
    const options = displayOptions(locale, 'region')
    return country && !options.some((option) => option.value === country)
      ? [...options, { value: country, label: country, searchText: country }]
      : options
  }, [country, locale])

  const languageOptions = useMemo(() => {
    const options = displayOptions(locale, 'language')
    return language && !options.some((option) => option.value === language)
      ? [...options, { value: language, label: displayName(locale, 'language', language), searchText: `${displayName(locale, 'language', language)} ${language}` }]
      : options
  }, [language, locale])

  const saveLocation = async () => {
    if (
      !settings?.can_edit ||
      !statusAvailable ||
      !locationReady ||
      locationSaving ||
      routingSaving ||
      saving
    ) {
      return
    }

    setLocationSaving(true)
    setMessage(null)
    const requestedCountry = country
    const requestedLanguage = language
    try {
      const headers = await getAuthHeaders()
      const response = await fetch(`${getApiBaseUrl()}/api/users/settings/search`, {
        method: 'PATCH',
        headers,
        body: JSON.stringify({ provider: settings.provider, country, language }),
      })
      if (!response.ok) throw parseIntegrationFailure(await response.text(), response.status)
      const confirmed = await loadSettings({ preserveLocation: true })
      const confirmedCountry = confirmed?.country
      const confirmedLanguage = confirmed?.language
      if (
        !confirmedCountry ||
        !confirmedLanguage ||
        confirmedCountry.toUpperCase() !== requestedCountry.toUpperCase() ||
        confirmedLanguage.toLowerCase() !== requestedLanguage.toLowerCase()
      ) {
        throw { code: 'LOCATION_NOT_CONFIRMED' }
      }
      setCountry(confirmedCountry.toUpperCase())
      setLanguage(confirmedLanguage)
      setMessage({ type: 'success', text: t('messages.locationSaved') })
    } catch (error) {
      setCountry(requestedCountry)
      setLanguage(requestedLanguage)
      setMessage({ type: 'error', text: integrationError(errors, error, t('errors.save')) })
    } finally {
      setLocationSaving(false)
    }
  }

  const saveRouting = async (provider: SearchProvider) => {
    if (!settings?.can_edit || !statusAvailable || routingSaving || saving) return
    const previous = settings.provider
    setSelectedProvider(provider)
    setRoutingSaving(true)
    setRoutingMessage(t('routing.saving'))
    setMessage(null)
    try {
      const headers = await getAuthHeaders()
      const response = await fetch(`${getApiBaseUrl()}/api/users/settings/search`, {
        method: 'PATCH',
        headers,
        body: JSON.stringify({ provider }),
      })
      if (!response.ok) throw parseIntegrationFailure(await response.text(), response.status)
      setSettings((current) =>
        current ? { ...current, provider, effective_source: 'tenant_override' } : current
      )
      setRoutingMessage(t('routing.saved'))
    } catch (error) {
      setSelectedProvider(previous)
      setRoutingMessage(t('routing.reverted'))
      setMessage({ type: 'error', text: integrationError(errors, error, t('errors.save')) })
    } finally {
      setRoutingSaving(false)
    }
  }

  const saveApiKey = async (provider: 'brave' | 'serper') => {
    try {
      setSaving(true)
      setMessage(null)
      setTestResult(null)
      const key = (provider === 'brave' ? braveApiKey : serperApiKey).trim()
      if (!key || !settings) return
      const headers = await getAuthHeaders()
      const response = await fetch(`${getApiBaseUrl()}/api/users/settings/search`, {
        method: 'PATCH',
        headers,
        body: JSON.stringify({ provider: settings.provider, [`${provider}_api_key`]: key }),
      })
      if (!response.ok) throw parseIntegrationFailure(await response.text(), response.status)
      await loadSettings()
      if (provider === 'brave') setBraveApiKey('')
      else setSerperApiKey('')
      setExpandedCard(null)
      setMessage({ type: 'success', text: t('messages.saved') })
    } catch (error) {
      setMessage({ type: 'error', text: integrationError(errors, error, t('errors.save')) })
    } finally {
      setSaving(false)
    }
  }

  const testProvider = async (provider: 'brave' | 'serper') => {
    try {
      setTesting(true)
      setTestResult(null)
      const headers = await getAuthHeaders()
      const response = await fetch(`${getApiBaseUrl()}/api/search/test`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ provider }),
      })
      if (!response.ok) throw parseIntegrationFailure(await response.text(), response.status)
      const data = await response.json()
      setTestResult({ provider, success: data.success })
    } catch (error) {
      setTestResult({ provider, success: false })
      setMessage({
        type: 'error',
        text: integrationError(errors, error, t('errors.test')),
      })
    } finally {
      setTesting(false)
    }
  }

  const removeApiKey = async (provider: 'brave' | 'serper') => {
    try {
      setSaving(true)
      setMessage(null)
      const headers = await getAuthHeaders()
      const response = await fetch(
        `${getApiBaseUrl()}/api/users/settings/search/api-key?provider=${provider}`,
        {
          method: 'DELETE',
          headers,
        }
      )
      if (!response.ok) throw parseIntegrationFailure(await response.text(), response.status)
      await loadSettings()
      setMessage({
        type: 'success',
        text: t('messages.keyRemoved', { provider: provider === 'brave' ? 'Brave' : 'Serper' }),
      })
    } catch (error) {
      setMessage({
        type: 'error',
        text: integrationError(errors, error, t('errors.remove')),
      })
    } finally {
      setSaving(false)
    }
  }

  const providerConnection = (provider: 'brave' | 'serper'): boolean | null =>
    statusAvailable
      ? (settings?.provider_status?.[provider]?.connected ??
        settings?.has_api_keys?.[provider] ??
        null)
      : null

  const providerBadgeLabel = (provider: 'brave' | 'serper') => {
    const connected = providerConnection(provider)
    return t(
      connected === true
        ? 'status.connected'
        : connected === false
          ? 'status.notConnected'
          : 'status.unknown'
    )
  }

  const providerCards = useMemo(
    () => [
      {
        provider: 'brave' as const,
        title: t('providers.brave.title'),
        subtitle:
          t('providers.brave.subtitle') +
          (settings?.provider_status?.brave.created_at
            ? ` · ${t('providerCard.added', { date: shortKeyDate(settings.provider_status.brave.created_at, locale, timeZone) })}`
            : ''),
        description: t('providers.brave.description'),
        currentValue: settings?.key_preview?.brave,
      },
      {
        provider: 'serper' as const,
        title: t('providers.serper.title'),
        subtitle:
          t('providers.serper.subtitle') +
          (settings?.provider_status?.serper.created_at
            ? ` · ${t('providerCard.added', { date: shortKeyDate(settings.provider_status.serper.created_at, locale, timeZone) })}`
            : ''),
        description: t('providers.serper.description'),
        currentValue: settings?.key_preview?.serper,
      },
    ],
    [settings, t, locale, timeZone]
  )

  const locationDisabled =
    !settings?.can_edit || !statusAvailable || !locationReady || locationSaving

  return (
    <section
      id="search-providers"
      className={cn(styles.stack, styles.anchor)}
      aria-busy={loading}
    >
      <div className={styles.sectionHead}>
        <h2 className={styles.sectionTitle}>{t('title')}</h2>
        {settings?.can_edit ? (
          <Badge size="xs" icon="entity.company">
            {t('workspaceAdmin')}
          </Badge>
        ) : null}
        <p className={styles.help}>{t('description')}</p>
      </div>
      {message?.type === 'error' ? (
        <Alert tone="danger" icon="status.error" description={message.text} />
      ) : null}
      {settings && !settings.can_edit ? (
        <Alert tone="neutral" icon="action.lock" description={t('readOnly')} />
      ) : null}
      <div>
        <Card>
          {loading ? (
            <div className={styles.stackWide}>
              <Skeleton size="lg" />
              <Skeleton size="lg" />
              <Skeleton size="lg" />
            </div>
          ) : (
            <div className={cn(styles.rows, styles.rowsToEdge)}>
              <div id="web-search" className={styles.anchor}>
                <RadioGroup
                  aria-label={t('routing.title')}
                  value={statusAvailable ? selectedProvider : ''}
                  onValueChange={(value) => void saveRouting(value as SearchProvider)}
                  disabled={!settings?.can_edit || !statusAvailable || saving || routingSaving}
                  className={styles.choices}
                >
                  {['auto', 'brave', 'serper'].map((value) => (
                    <label key={value} className={styles.choice}>
                      <RadioGroupItem value={value} id={`search-provider-${value}`} />
                      <span className={styles.lines}>
                        <span className={styles.strong}>{t(`routing.options.${value}.title`)}</span>
                        <span className={styles.help}>
                          {t(`routing.options.${value}.description`)}
                        </span>
                      </span>
                    </label>
                  ))}
                </RadioGroup>
              </div>
              <div className={styles.stack}>
                <div className={styles.columns}>
                  <div className={styles.stackTight}>
                    <Label htmlFor="search-country">{t('location.country')}</Label>
                    <Combobox
                      id="search-country"
                      size="sm"
                      label={t('location.country')}
                      searchLabel={t('location.country')}
                      searchPlaceholder={t('location.country')}
                      placeholder={t('location.unavailableValue')}
                      emptyMessage={t('location.unavailableValue')}
                      value={country || null}
                      options={countryOptions}
                      onValueChange={(next) => { if (next) setCountry(next) }}
                      disabled={locationDisabled}
                    />
                  </div>
                  <div className={styles.stackTight}>
                    <Label htmlFor="search-language">{t('location.language')}</Label>
                    <Combobox
                      id="search-language"
                      size="sm"
                      label={t('location.language')}
                      searchLabel={t('location.language')}
                      searchPlaceholder={t('location.language')}
                      placeholder={t('location.unavailableValue')}
                      emptyMessage={t('location.unavailableValue')}
                      value={language || null}
                      options={languageOptions}
                      onValueChange={(next) => { if (next) setLanguage(next) }}
                      disabled={locationDisabled}
                    />
                  </div>
                </div>
                <div className={styles.between}>
                  <p className={styles.help}>
                    {locationReady ? t('location.hint') : t('location.unavailable')}
                  </p>
                  <Button
                    size="sm"
                    onClick={() => void saveLocation()}
                    disabled={
                      !settings?.can_edit ||
                      !locationReady ||
                      locationSaving ||
                      routingSaving ||
                      saving
                    }
                    loading={locationSaving}
                  >
                    {t('location.save')}
                  </Button>
                </div>
              </div>
              {providerCards.map((card) => (
                <SearchProviderCard
                  key={card.provider}
                  {...card}
                  connected={providerConnection(card.provider)}
                  connectedLabel={providerBadgeLabel(card.provider)}
                  expanded={expandedCard === card.provider}
                  saving={saving || routingSaving}
                  testing={testing}
                  inputValue={card.provider === 'brave' ? braveApiKey : serperApiKey}
                  showKey={card.provider === 'brave' ? showBraveApiKey : showSerperApiKey}
                  testPassed={testResult?.provider === card.provider ? testResult.success : null}
                  canEdit={Boolean(settings?.can_edit) && statusAvailable && !routingSaving}
                  onExpandedChange={(next) => setExpandedCard(next ? card.provider : null)}
                  onInputChange={(value) =>
                    card.provider === 'brave' ? setBraveApiKey(value) : setSerperApiKey(value)
                  }
                  onShowKeyChange={(next) =>
                    card.provider === 'brave' ? setShowBraveApiKey(next) : setShowSerperApiKey(next)
                  }
                  onTest={() => void testProvider(card.provider)}
                  onRemove={() => void removeApiKey(card.provider)}
                  onSave={() => void saveApiKey(card.provider)}
                />
              ))}
            </div>
          )}
        </Card>
        <div aria-live="polite" className={styles.answer}>
          {routingMessage ? (
            <p role="status" className={styles.help}>
              {routingMessage}
            </p>
          ) : null}
          {message?.type === 'success' ? (
            <p role="status" className={cn(styles.help, styles.success)}>
              {message.text}
            </p>
          ) : null}
        </div>
      </div>
    </section>
  )
}
