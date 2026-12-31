'use client'

import { integrationError, integrationFailure, parseIntegrationFailure } from './integration-request-error'
import { useState, useEffect, useMemo } from 'react'
import { useTranslations } from 'next-intl'
import {
  Alert,
  Button,
  Card,
  Combobox,
  Label,
  PanelCard,
  SaraIcon,
  Skeleton,
  cn,
} from '@/design-system'
import { ApiKeyCard } from '@/components/settings/ApiKeyCard'
import { ApiKeyDialog } from '@/components/settings/ApiKeyDialog'
import { PROVIDER_KEYS_CHANGED_EVENT } from '@/lib/provider-names'
import { getApiBaseUrl } from '@/lib/api-config'
import { authFetch } from '@/lib/auth-utils'
import { formatAIRuntimeSaveWarnings, type AIRuntimeSaveResponse } from './aiRuntimeSaveWarnings'
import {
  buildApprovedRuntimeModelOptions,
  type ProviderCapabilityGroup,
} from '@/lib/api/ai-runtime'
import styles from './AiSettings.module.css'

interface ApiKey {
  id: string
  provider_type: string
  provider_name: string
  key_last_four: string
  is_active: boolean
  last_used_at: string | null
  created_at: string
  masked_key: string
  base_url: string | null
}

interface Provider {
  value: string
  label: string
  prefix: string
}

interface UserPreferences {
  default_model?: string
  chat_models_hidden?: ChatModelActivation[]
}

interface ChatModelActivation {
  credential_id: string
  native_model: string
}

interface ApiKeysSettingsContentProps {
  showDefaultModelCard?: boolean
  onProviderSummary?: (keys: { id: string; name: string; maskedKey: string }[] | null) => void
}

export function ApiKeysSettingsContent({
  showDefaultModelCard = true,
  onProviderSummary,
}: ApiKeysSettingsContentProps) {
  const t = useTranslations('settings.integrationsPage.apiKeys')
  const errors = useTranslations('settings.integrationErrors')
  const [apiKeys, setApiKeys] = useState<ApiKey[]>([])
  const [providers, setProviders] = useState<Provider[]>([])
  const [capabilityGroups, setCapabilityGroups] = useState<ProviderCapabilityGroup[]>([])
  const [preferences, setPreferences] = useState<UserPreferences>({})
  const [isLoading, setIsLoading] = useState(true)
  const [inventoryAvailable, setInventoryAvailable] = useState(false)
  const [securityOpen, setSecurityOpen] = useState(false)
  const [isDialogOpen, setIsDialogOpen] = useState(false)
  const [isSaving, setIsSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [successMessage, setSuccessMessage] = useState<string | null>(null)
  const [saveWarnings, setSaveWarnings] = useState<string | null>(null)

  const fetchApiKeys = async () => {
    setIsLoading(true)
    setInventoryAvailable(false)
    setError(null)

    try {
      const apiUrl = getApiBaseUrl()

      const [keysRes, providersRes, prefsRes] = await Promise.all([
        authFetch(`${apiUrl}/api/user/api-keys`),
        authFetch(`${apiUrl}/api/user/supported-providers`),
        authFetch(`${apiUrl}/api/user/ai-runtime`),
      ])

      if (keysRes.ok) {
        const keysData = await keysRes.json()
        setApiKeys(keysData.data)
      } else {
        throw parseIntegrationFailure(await keysRes.text(), keysRes.status)
      }

      if (providersRes.ok) {
        const providersData = await providersRes.json()
        setProviders(providersData.data)
        setCapabilityGroups(providersData.capability_registry || [])
      } else {
        throw parseIntegrationFailure(await providersRes.text(), providersRes.status)
      }

      if (prefsRes.ok) {
        const prefsData = await prefsRes.json()
        setPreferences({
          default_model: prefsData.data?.default_model || undefined,
          chat_models_hidden: Array.isArray(prefsData.data?.chat_models_hidden) ? prefsData.data.chat_models_hidden : [],
        })
      }
      setInventoryAvailable(true)
    } catch (err) {
      setError(integrationError(errors, err, t('loadFailed')))
    } finally {
      setIsLoading(false)
    }
  }

  useEffect(() => {
    fetchApiKeys()
  }, [])

  const aiKeys = useMemo(() => {
    const aiProviderKinds = new Set(providers.map((provider) => provider.value))
    return apiKeys.filter((key) => aiProviderKinds.has(key.provider_type))
  }, [apiKeys, providers])
  // Providers the chat model registry does not list still deserve their real name in this list.
  const knownKeyNames: Record<string, string> = { google: 'Google Gemini', gemini: 'Google Gemini' }
  const providerDisplayName = (key: ApiKey) => {
    const group = capabilityGroups.find(
      (group) => group.provider === key.provider_name || group.aliases?.includes(key.provider_name)
    )
    return (
      group?.label ||
      providers.find((provider) => provider.value === key.provider_name)?.label ||
      knownKeyNames[key.provider_name.toLowerCase()] ||
      key.provider_name
    )
  }

  useEffect(() => {
    onProviderSummary?.(
      isLoading || error
        ? null
        : aiKeys.map((key) => ({
            id: key.id,
            name: providerDisplayName(key),
            maskedKey: key.masked_key,
          }))
    )
  }, [aiKeys, capabilityGroups, providers, isLoading, error, onProviderSummary])

  const modelOptions = useMemo(
    () => buildApprovedRuntimeModelOptions(capabilityGroups),
    [capabilityGroups]
  )

  const handleAddKey = () => {
    setIsDialogOpen(true)
  }

  const handleDialogClose = () => {
    setIsDialogOpen(false)
  }

  // Other cards on this page (the voice input row) depend on which keys exist; they re-read the
  // list when told, instead of waiting for a page reload.
  const announceKeysChanged = () => {
    window.dispatchEvent(new CustomEvent(PROVIDER_KEYS_CHANGED_EVENT))
  }

  const handleKeyAdded = () => {
    void Promise.resolve(fetchApiKeys()).finally(announceKeysChanged)
  }

  const handleKeyDeleted = () => {
    void Promise.resolve(fetchApiKeys()).finally(announceKeysChanged)
  }

  const handleSaveDefaultModel = async () => {
    setIsSaving(true)
    setError(null)
    setSuccessMessage(null)
    setSaveWarnings(null)

    try {
      const apiUrl = getApiBaseUrl()

      const response = await authFetch(`${apiUrl}/api/user/ai-runtime`, {
        method: 'PATCH',
        body: JSON.stringify({
          default_model: preferences.default_model,
        }),
      })

      if (response.ok) {
        const payload = (await response.json()) as AIRuntimeSaveResponse
        const warnings = payload.runtime_profile_warnings ?? []
        if (warnings.length) setSaveWarnings(formatAIRuntimeSaveWarnings(warnings, errors))
        else setSuccessMessage(t('model.saved'))
        setTimeout(() => setSuccessMessage(null), 3000)
      } else {
        const payload = await response.json().catch(() => null)
        throw integrationFailure(response.status, payload)
      }
    } catch (err) {
      setError(integrationError(errors, err, t('model.saveFailed')))
    } finally {
      setIsSaving(false)
    }
  }

  if (isLoading) {
    return (
      <Card>
        <div className={styles.stackWide} aria-busy="true">
          <Skeleton size="lg" />
          <Skeleton size="lg" />
          <Skeleton size="lg" />
        </div>
      </Card>
    )
  }

  const keyList = (
    <div className={cn(styles.rows, styles.rowsToEdge)}>
      {aiKeys.length === 0 && inventoryAvailable ? (
        <div className={styles.stackTight}>
          <p className={styles.strong}>{t('empty')}</p>
          <p className={styles.help}>{t('emptyDescription')}</p>
        </div>
      ) : (
        aiKeys.map((key) => (
          <ApiKeyCard
            key={key.id}
            apiKey={key}
            providerName={providerDisplayName(key) || t('unknownProvider')}
            interfaceLabel={
              providers.find((provider) => provider.value === key.provider_type)?.label
            }
            hiddenChatModels={preferences.chat_models_hidden ?? []}
            onHiddenChatModelsChange={(hidden) =>
              setPreferences((current) => ({ ...current, chat_models_hidden: hidden }))
            }
            onDelete={handleKeyDeleted}
          />
        ))
      )}
      {isDialogOpen ? (
        <ApiKeyDialog
          open={isDialogOpen}
          presentation="inline"
          onOpenChange={handleDialogClose}
          onKeyAdded={handleKeyAdded}
          providers={providers}
          existingKeys={apiKeys.map((key) => ({
            provider_name: key.provider_name,
            provider_type: key.provider_type,
            key_last_four: key.key_last_four,
          }))}
        />
      ) : (
        <div>
          <div className={styles.addRow}>
            <Button
              variant="ghost"
              appearance="link"
              tone="accent"
              flush
              align="start"
              leadingIcon="action.create"
              onClick={handleAddKey}
              disabled={!inventoryAvailable}
            >
              {t('addKey')}
            </Button>
          </div>
        </div>
      )}
    </div>
  )

  return (
    <div className={styles.stack}>
      {error && <Alert tone="danger" icon="status.error" role="alert" description={error} />}
      {successMessage && (
        <Alert tone="success" icon="status.success" role="alert" description={successMessage} />
      )}
      {saveWarnings && (
        <Alert tone="danger" icon="status.warning" role="alert" description={saveWarnings} />
      )}

      {showDefaultModelCard ? (
        <PanelCard size="lg" title={t('title')} description={t('description')}>
          {keyList}
        </PanelCard>
      ) : (
        <Card>{keyList}</Card>
      )}

      {showDefaultModelCard ? (
        <PanelCard size="lg" title={t('model.title')} description={t('model.description')}>
          <div className={styles.stackTight}>
            <Label>{t('model.selection')}</Label>
            <Combobox
              label={t('model.selection')}
              searchLabel={t('model.filter')}
              value={preferences.default_model || null}
              onValueChange={(model) =>
                setPreferences({ ...preferences, default_model: model ?? undefined })
              }
              options={modelOptions}
              placeholder={t('model.choose')}
              searchPlaceholder={t('model.filter')}
              emptyMessage={t('model.empty')}
            />
            <p className={styles.help}>
              {modelOptions.length > 0 ? t('model.approvedByCatalog') : t('model.noApprovedModels')}
            </p>
          </div>
          <div className={styles.actions}>
            <Button
              size="sm"
              leadingIcon="action.save"
              onClick={handleSaveDefaultModel}
              disabled={!preferences.default_model}
              loading={isSaving}
            >
              {t('model.save')}
            </Button>
          </div>
        </PanelCard>
      ) : (
        <div className={styles.stackTight}>
          {apiKeys.some((key) => key.provider_type === 'uconnector') ? (
            <p className={cn(styles.help, styles.iconLine)}>
              <SaraIcon name="status.info" size="xs" decorative />
              <a href="#custom-apis" className={styles.quietLink}>
                {t('security.connectorOwner')}
              </a>
            </p>
          ) : null}
          <p className={cn(styles.help, styles.iconLine)}>
            <SaraIcon name="entity.aiModel" size="xs" decorative />
            <a href="#ai-models" className={styles.quietLink}>
              {t('security.modelsOwner')}
            </a>
          </p>
        </div>
      )}

      <div className={styles.stackTight}>
        <div>
          <Button
            variant="ghost"
            appearance="link"
            tone="accent"
            flush
            size="sm"
            leadingIcon="action.lock"
            trailingIcon="action.expand"
            aria-expanded={securityOpen}
            aria-controls="provider-key-security"
            onClick={() => setSecurityOpen((open) => !open)}
          >
            {t('security.title')}
          </Button>
        </div>
        <div id="provider-key-security" hidden={!securityOpen}>
          <Card>
            <div className={styles.stackTight}>
              <p className={styles.help}>{t('security.encrypted')}</p>
              <p className={styles.help}>{t('security.logging')}</p>
              <p className={styles.help}>{t('security.masked')}</p>
              <p className={styles.help}>{t('security.revocation')}</p>
            </div>
          </Card>
        </div>
      </div>
    </div>
  )
}
