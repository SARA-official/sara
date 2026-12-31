'use client'

import { integrationError, integrationFailure, parseIntegrationFailure } from './integration-request-error'
import { useState } from 'react'
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
  Alert,
  AlertDialog,
  AlertDialogContent,
  Badge,
  Button,
  Switch,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  cn,
  toast,
} from '@/design-system'
import { useNarrowViewport } from '@/design-system/utilities'
import { getApiBaseUrl } from '@/lib/api-config'
import type { TokenPlanCatalogModel } from '@/lib/api/ai-runtime'
import { authFetch } from '@/lib/auth-utils'
import { useLocale, useTimeZone, useTranslations } from 'next-intl'
import { IntegrationProviderMark } from './IntegrationProviderMark'
import {
  compactMaskedKey,
  keyUsageAge,
  shortKeyDate,
  unusedKeyMonths,
} from './integration-key-presentation'
import styles from './AiSettings.module.css'
import { formatSyncTimestamp } from './integration-sync-status'

type Capability = 'sees_images' | 'tools' | 'context_window' | 'thinking'
type CapabilityFact = { value: boolean | number | 'unknown'; source: 'api' | 'docs' | 'probe' | null; observedAt: string | null }
type ModelFacts = {
  model: string
  name?: string
  selection_available?: boolean
  modality?: TokenPlanCatalogModel['modality']
  chat_unavailable_reason?: string | null
  capabilities: Record<Capability, CapabilityFact>
}
type ChatModelActivation = { credential_id: string; native_model: string }
const capabilities: Capability[] = ['sees_images', 'tools', 'context_window', 'thinking']

interface ApiKeyCardProps {
  apiKey: {
    id: string
    provider_type: string
    provider_name: string
    key_last_four: string
    is_active: boolean
    last_used_at: string | null
    created_at: string
    masked_key: string
    base_url: string | null
    credential_status?: 'rejected' | null
    credential_rejected_since?: string | null
    credential_rejected_last_at?: string | null
    credential_rejected_http_status?: number | null
    billing_status?: 'blocked' | null
    model_capabilities?: { state: string; models: ModelFacts[] }
  }
  providerName: string
  interfaceLabel?: string
  /** Models an admin switched off for chat; everything else the key serves is shown. */
  hiddenChatModels: ChatModelActivation[]
  onHiddenChatModelsChange: (models: ChatModelActivation[]) => void
  onDelete: () => void
}

export function ApiKeyCard({
  apiKey,
  providerName,
  interfaceLabel,
  hiddenChatModels,
  onHiddenChatModelsChange,
  onDelete,
}: ApiKeyCardProps) {
  const t = useTranslations('settings.integrationsPage.apiKeyCard')
  const errors = useTranslations('settings.integrationErrors')
  const locale = useLocale()
  const timeZone = useTimeZone()
  const [isDeleting, setIsDeleting] = useState(false)
  const [isTesting, setIsTesting] = useState(false)
  const [testResult, setTestResult] = useState<{ valid: boolean; error?: string; message?: string; billing_status?: 'ok' | 'blocked' | 'unverified' } | null>(null)
  const [deleteError, setDeleteError] = useState<string | null>(null)
  const [showDeleteDialog, setShowDeleteDialog] = useState(false)
  const [refreshedModels, setRefreshedModels] = useState<ModelFacts[] | null>(null)
  const [refreshingModels, setRefreshingModels] = useState(false)
  const [modelError, setModelError] = useState(false)
  const [modelProbeIncomplete, setModelProbeIncomplete] = useState(false)
  const [savingChatModel, setSavingChatModel] = useState<string | null>(null)
  const [chatModelError, setChatModelError] = useState<string | null>(null)
  const [billingStatus, setBillingStatus] = useState<'ok' | 'blocked' | undefined>()
  const credentialRejected = apiKey.credential_status === 'rejected'
  const billingBlocked = (billingStatus ?? apiKey.billing_status) === 'blocked'
  const models = refreshedModels ?? apiKey.model_capabilities?.models ?? []

  const refreshModels = async (refreshProbes = true) => {
    setRefreshingModels(true)
    setModelError(false)
    try {
      const query = new URLSearchParams({
        refresh: refreshProbes ? 'true' : 'false',
        credential_id: apiKey.id,
      })
      const response = await authFetch(`${getApiBaseUrl()}/api/user/available-models?${query}`)
      const body = await response.json().catch(() => null)
      if (!response.ok || !Array.isArray(body?.data) || body.data.some((row: any) =>
        row.credential_id !== apiKey.id || typeof row.id !== 'string' || !row.model_capabilities)) {
        throw new Error('Model discovery unavailable')
      }
      setRefreshedModels(body.data.map((row: any) => ({
        model: row.id,
        name: typeof row.name === 'string' ? row.name : row.id,
        selection_available: row.selection_available === true,
        modality: row.modality,
        chat_unavailable_reason: typeof row.chat_unavailable_reason === 'string'
          ? row.chat_unavailable_reason
          : null,
        capabilities: row.model_capabilities,
      })))
      setModelProbeIncomplete(body.data.some((row: any) => row.discovery_errors?.length > 0))
    } catch {
      setModelError(true)
    } finally {
      setRefreshingModels(false)
    }
  }

  const setChatModelEnabled = async (model: ModelFacts, enabled: boolean) => {
    setSavingChatModel(model.model)
    setChatModelError(null)
    try {
      const response = await authFetch(`${getApiBaseUrl()}/api/user/ai-runtime`, {
        method: 'PATCH',
        body: JSON.stringify({
          chat_model_activation: {
            credential_id: apiKey.id,
            model: model.model,
            enabled,
          },
        }),
      })
      const payload = await response.json().catch(() => null)
      if (!response.ok || !Array.isArray(payload?.data?.chat_models_hidden)) {
        throw integrationFailure(response.status, payload)
      }
      onHiddenChatModelsChange(payload.data.chat_models_hidden)
    } catch (error) {
      setChatModelError(integrationError(errors, error, t('models.offerFailed')))
    } finally {
      setSavingChatModel(null)
    }
  }

  const phone = useNarrowViewport()
  const capabilityValue = (capability: Capability, fact?: CapabilityFact) => {
    if (capability === 'context_window') return typeof fact?.value === 'number' &&
      Number.isSafeInteger(fact.value) && fact.value > 0 ? fact.value.toLocaleString(locale) : t('models.unknown')
    return typeof fact?.value === 'boolean' ? t(fact.value ? 'models.yes' : 'models.no') : t('models.unknown')
  }

  const handleTest = async () => {
    setIsTesting(true)
    setTestResult(null)

    try {
      const response = await authFetch(`${getApiBaseUrl()}/api/user/api-keys/${apiKey.id}/test`, {
        method: 'POST',
      })

      const data = await response.json().catch(() => null)

      if (!response.ok) {
        throw integrationFailure(response.status, data)
      }

      const result = data?.data || { valid: false, error: t('testNoResult') }
      setTestResult(result)
      if (result.billing_status === 'ok' || result.billing_status === 'blocked') setBillingStatus(result.billing_status)
      if (result.valid) toast.success({ title: t('testPassed') })
      else toast.error({ title: t('testFailed'), description: integrationError(errors, { code: result.code ?? 'KEY_TEST_FAILED' }) })
    } catch (err) {
      const error = integrationError(errors, err, t('testFailed'))
      setTestResult({ valid: false, error })
      toast.error({ title: t('testFailed'), description: error })
    } finally {
      setIsTesting(false)
    }
  }

  const handleDelete = async () => {
    setIsDeleting(true)
    setDeleteError(null)
    setShowDeleteDialog(false)

    try {
      const response = await authFetch(`${getApiBaseUrl()}/api/user/api-keys/${apiKey.id}`, {
        method: 'DELETE',
      })

      if (!response.ok) {
        throw parseIntegrationFailure(await response.text(), response.status)
      }

      onDelete()
    } catch (err) {
      setDeleteError(integrationError(errors, err, t('deleteFailed')))
    } finally {
      setIsDeleting(false)
    }
  }

  const formatDate = (dateString: string) => formatSyncTimestamp(dateString, locale, timeZone)

  const unusedMonths = unusedKeyMonths(apiKey.last_used_at)
  const unused = !apiKey.is_active || unusedMonths === null || unusedMonths > 0

  const capabilityFact = (model: ModelFacts, capability: Capability) => {
    const fact = model.capabilities?.[capability]
    const source = fact?.source && ['api', 'docs', 'probe'].includes(fact.source) ? fact.source : 'unknown'
    const date =
      fact?.observedAt && Number.isFinite(Date.parse(fact.observedAt)) ? formatDate(fact.observedAt) : t('models.unknown')
    return { value: capabilityValue(capability, fact), origin: `${t(`models.source.${source}`)} · ${date}` }
  }

  // Discovery reports its chat limitation by modality. Localize the structured field,
  // leaving any explanation without a known modality intact.
  const unavailableReason = (model: ModelFacts) => {
    if (!model.chat_unavailable_reason) return t('models.offerUnavailable')
    switch (model.modality) {
      case 'unknown': return t('models.unknownModelType')
      case 'text': return t('models.noChatConnection')
      case 'image':
      case 'video':
      case 'audio':
      case 'embedding': return t('models.mediaModel')
      default: return model.chat_unavailable_reason
    }
  }

  const chatToggle = (model: ModelFacts) => (
    <>
      <Switch
        checked={!hiddenChatModels.some((entry) =>
          entry.credential_id === apiKey.id && entry.native_model === model.model
        )}
        onCheckedChange={(enabled) => void setChatModelEnabled(model, enabled)}
        disabled={
          savingChatModel !== null ||
          !apiKey.is_active ||
          model.selection_available === false
        }
        aria-label={t('models.offerToggle', { model: model.name || model.model })}
        data-testid="chat-model-toggle"
        data-credential-id={apiKey.id}
        data-model-id={model.model}
      />
      {savingChatModel === model.model ? (
        <span className={styles.fact}>{t('models.offerSaving')}</span>
      ) : model.selection_available === false ? (
        <span className={styles.fact}>{unavailableReason(model)}</span>
      ) : null}
    </>
  )

  return (
    <>
      <div
        className={styles.stackTight}
        data-credential-status={credentialRejected ? 'rejected' : 'ok'}
      >
        <div className={styles.record}>
          <IntegrationProviderMark
            provider={apiKey.provider_name}
            label={providerName}
            baseUrl={apiKey.base_url}
          />
          <div className={styles.lines}>
            <div className={styles.inline}>
              <h3 className={styles.name}>{providerName}</h3>
              <Badge size="xs" icon={false}>
                {apiKey.provider_type === 'openai'
                  ? t('openaiCompatible')
                  : interfaceLabel || apiKey.provider_type}
              </Badge>
            </div>
            <p className={cn(styles.help, styles.code, styles.identity)}>
              {apiKey.base_url ? (
                <>
                  <span className={styles.shrink} title={apiKey.base_url}>
                    {apiKey.base_url.replace(/^https?:\/\//, '').replace(/\/$/, '')}
                  </span>
                  <span>·</span>
                </>
              ) : null}
              <span>{compactMaskedKey(apiKey.masked_key)}</span>
              <span>·</span>
              <span
                className={styles.keep}
                title={`${t('keyIdentity')}: ${apiKey.provider_name}`}
              >
                {apiKey.provider_name}
              </span>
            </p>
            <p
              className={styles.help}
              title={`${t('lastUsed')}: ${apiKey.last_used_at ? formatDate(apiKey.last_used_at) : t('never')} · ${t('added', { date: formatDate(apiKey.created_at) })}`}
            >
              {t('lastUsed')}{' '}
              {apiKey.last_used_at
                ? keyUsageAge(apiKey.last_used_at, locale, timeZone)
                : t('never')}{' '}
              · {t('added', { date: shortKeyDate(apiKey.created_at, locale, timeZone) })}
            </p>
          </div>
          <div className={styles.recordActions}>
            <span className={cn(styles.help, unused && styles.warning)}>
              {credentialRejected
                ? t('credentialRejected')
                : billingBlocked
                  ? t('billingBlocked')
                  : isTesting
                    ? t('testing')
                    : testResult?.valid
                      ? t('justTested')
                      : !apiKey.is_active
                        ? t('inactive')
                        : unusedMonths === null
                          ? t('neverUsed')
                          : unusedMonths > 0
                            ? t('notUsedMonths', { count: unusedMonths })
                            : t('inUse')}
            </span>
            <Button
              variant="neutral"
              size="sm"
              onClick={handleTest}
              disabled={isTesting || !apiKey.is_active}
              loading={isTesting}
            >
              {t(isTesting ? 'testing' : 'test')}
            </Button>
            <Button
              variant="ghost"
              size="sm"
              iconOnly
              icon="action.delete"
              aria-label={t('revokeTitle')}
              title={t('revokeTitle')}
              onClick={() => setShowDeleteDialog(true)}
              disabled={isDeleting}
              loading={isDeleting}
            />
          </div>
        </div>
        {credentialRejected ? (
          <Alert
            tone="danger"
            icon="status.error"
            description={t('credentialRejectedDetail', {
              since: apiKey.credential_rejected_since ? formatDate(apiKey.credential_rejected_since) : t('models.unknown'),
              last: apiKey.credential_rejected_last_at ? formatDate(apiKey.credential_rejected_last_at) : t('models.unknown'),
              status: apiKey.credential_rejected_http_status ?? t('models.unknown'),
            })}
          />
        ) : null}
        <Accordion
          type="single"
          collapsible
          variant="plain"
          onValueChange={(value) => {
            if (value && refreshedModels === null && !refreshingModels) void refreshModels(false)
          }}
        >
          <AccordionItem value="models">
            <AccordionTrigger>{t('models.title', { count: models.length })}</AccordionTrigger>
            <AccordionContent>
              <div className={styles.stack}>
                <div className={styles.between}>
                  <p className={styles.help}>{t('models.stored')}</p>
                  <Button
                    variant="neutral"
                    size="sm"
                    onClick={() => void refreshModels(true)}
                    disabled={refreshingModels || !apiKey.is_active}
                    loading={refreshingModels}
                  >
                    {t(refreshingModels ? 'models.refreshing' : 'models.refresh')}
                  </Button>
                </div>
                {modelError ? <p role="alert" className={cn(styles.help, styles.danger)}>{t('models.failed')}</p> : null}
                {modelProbeIncomplete ? <p role="status" className={styles.help}>{t('models.incomplete')}</p> : null}
                {chatModelError ? <p role="alert" className={cn(styles.help, styles.danger)}>{chatModelError}</p> : null}
                {models.length && !phone ? (
                  <Table
                    appearance="quiet"
                    density="compact"
                    className={cn(styles.wideTable, styles.phoneOneLine)}
                    aria-label={t('models.title', { count: models.length })}
                  >
                    <TableHeader>
                      <TableRow>
                        <TableHead>{t('models.model')}</TableHead>
                        {capabilities.map((capability) => (
                          <TableHead key={capability}>{t(`models.${capability}`)}</TableHead>
                        ))}
                        <TableHead>{t('models.offerInChat')}</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody
                      emptyColumnCount={capabilities.length + 2}
                      emptyState={{ state: 'empty', title: t('models.empty'), description: '' }}
                    >
                      {models.map((model) => (
                        <TableRow
                          key={model.model}
                          data-testid="chat-model-row"
                          data-credential-id={apiKey.id}
                          data-model-id={model.model}
                        >
                          <TableHead scope="row" title={model.model} className={styles.nowrap}>
                            {model.name || model.model}
                            {model.name && model.name !== model.model ? (
                              <span className={styles.fact}>{model.model}</span>
                            ) : null}
                          </TableHead>
                          {capabilities.map((capability) => {
                            const fact = capabilityFact(model, capability)
                            return (
                              <TableCell key={capability}>
                                <div className={styles.cellRoom}>
                                  <span>{fact.value}</span>
                                  <span className={styles.fact} title={fact.origin}>
                                    {fact.origin}
                                  </span>
                                </div>
                              </TableCell>
                            )
                          })}
                          <TableCell>{chatToggle(model)}</TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                ) : models.length ? (
                  // On a phone a row per model: name and switch first, every capability below, nothing to swipe.
                  <ul className={styles.modelList} aria-label={t('models.title', { count: models.length })}>
                    {models.map((model) => (
                      <li
                        key={model.model}
                        className={styles.modelItem}
                        data-testid="chat-model-row"
                        data-credential-id={apiKey.id}
                        data-model-id={model.model}
                      >
                        <div className={styles.between}>
                          <p className={styles.name}>
                            {model.name || model.model}
                            {model.name && model.name !== model.model ? (
                              <span className={styles.fact}>{model.model}</span>
                            ) : null}
                          </p>
                          <div className={styles.inline}>
                            <span className={styles.fact}>{t('models.offerInChat')}</span>
                            {chatToggle(model)}
                          </div>
                        </div>
                        <dl className={styles.modelFacts}>
                          {capabilities.map((capability) => {
                            const fact = capabilityFact(model, capability)
                            return (
                              <div key={capability}>
                                <dt className={styles.fact}>{t(`models.${capability}`)}</dt>
                                <dd>
                                  {fact.value}
                                  <span className={styles.fact}>{fact.origin}</span>
                                </dd>
                              </div>
                            )
                          })}
                        </dl>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className={styles.help}>{t('models.empty')}</p>
                )}
              </div>
            </AccordionContent>
          </AccordionItem>
        </Accordion>
        {deleteError ? <Alert tone="danger" icon="status.error" description={deleteError} /> : null}
      </div>

      <AlertDialog open={showDeleteDialog} onOpenChange={setShowDeleteDialog}>
        <AlertDialogContent
          title={t('revokeTitle')}
          description={t('revokeDescription', { provider: providerName })}
          cancelLabel={t('cancel')}
          confirmLabel={t('revoke')}
          confirmDisabled={isDeleting}
          onConfirm={handleDelete}
        />
      </AlertDialog>
    </>
  )
}
