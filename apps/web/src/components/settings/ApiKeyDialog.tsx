'use client'

import { integrationError, integrationFailure } from './integration-request-error'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useTranslations } from 'next-intl'
import {
  Alert,
  Button,
  Dialog,
  DialogContent,
  Input,
  Label,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  ToastAction,
  cn,
  toast,
} from '@/design-system'
import { getApiBaseUrl } from '@/lib/api-config'
import { authFetch } from '@/lib/auth-utils'
import {
  PROVIDER_NAME_PATTERN,
  isReservedProviderName,
  suggestProviderName,
  slugifyProviderName,
} from '@/lib/provider-names'
import styles from './AiSettings.module.css'

export interface ExistingTenantKey {
  provider_name: string
  provider_type: string
  key_last_four: string
}

interface ApiKeyDialogProps {
  open: boolean
  presentation?: 'dialog' | 'inline'
  onOpenChange: (open: boolean) => void
  onKeyAdded: () => void
  providers: Array<{
    value: string
    label: string
    prefix: string
  }>
  /** Names already taken in this workspace, so a collision is visible before submit. */
  existingKeys?: ExistingTenantKey[]
}

/**
 * Google Gemini is offered as its own entry, but it is not a fourth wire protocol: Google serves an
 * OpenAI-compatible endpoint, so the key is stored exactly like the other OpenAI-compatible
 * providers (DeepSeek, Qwen, Z.AI) — interface `openai`, Google's base URL, key name `google`.
 * The name is what voice input looks the key up by.
 */
const GOOGLE_GEMINI_PROVIDER = 'google'
const GOOGLE_GEMINI_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta/openai'
const GOOGLE_GEMINI_OPTION = {
  value: GOOGLE_GEMINI_PROVIDER,
  label: 'Google Gemini',
  prefix: 'AIza',
}

/** The interface value the server stores and validates for a selected entry. */
function wireProvider(provider: string): string {
  return provider === GOOGLE_GEMINI_PROVIDER ? 'openai' : provider
}

interface ConflictState {
  providerName: string
  keyLastFour: string
  providerType: string
}

export function ApiKeyDialog({
  open,
  presentation = 'dialog',
  onOpenChange,
  onKeyAdded,
  providers: serverProviders,
  existingKeys = [],
}: ApiKeyDialogProps) {
  const providers = useMemo(
    () =>
      serverProviders.some((entry) => entry.value === GOOGLE_GEMINI_PROVIDER)
        ? serverProviders
        : [...serverProviders, GOOGLE_GEMINI_OPTION],
    [serverProviders]
  )
  const t = useTranslations('settings.providerCredentials.addKey')
  const errors = useTranslations('settings.integrationErrors')
  const [provider, setProvider] = useState<string>('')
  const [apiKey, setApiKey] = useState('')
  const [baseUrl, setBaseUrl] = useState('')
  const [providerName, setProviderName] = useState<string>('')
  const [nameTouched, setNameTouched] = useState(false)
  const [showKey, setShowKey] = useState(false)
  const [isSaving, setIsSaving] = useState(false)
  const [isTesting, setIsTesting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [conflict, setConflict] = useState<ConflictState | null>(null)

  const takenNames = useMemo(
    () => new Set(existingKeys.map((key) => key.provider_name.toLowerCase())),
    [existingKeys]
  )

  const trimmedName = providerName.trim().toLowerCase()
  const nameIsWellFormed = PROVIDER_NAME_PATTERN.test(trimmedName)
  const nameIsTaken = trimmedName.length > 0 && takenNames.has(trimmedName)
  // A malformed name is a hard block — nothing can be done with it. A name that
  // is merely taken is not: rotating a key means deliberately reusing its name,
  // so submitting stays possible and the collision is resolved by an explicit
  // confirmation instead. Blocking it would force a delete-then-re-add, which is
  // exactly the destructive path this dialog exists to avoid.
  const nameInvalid = trimmedName.length > 0 && !nameIsWellFormed
  const nameReserved = trimmedName.length > 0 && isReservedProviderName(trimmedName)
  const nameError = nameInvalid
    ? t('name.invalid')
    : nameReserved
      ? t('name.reserved', { name: trimmedName })
      : null
  const nameWarning =
    !nameInvalid && !nameReserved && nameIsTaken ? t('name.duplicate', { name: trimmedName }) : null

  const resetForm = () => {
    setProvider('')
    setApiKey('')
    setBaseUrl('')
    setProviderName('')
    setNameTouched(false)
    setShowKey(false)
    setError(null)
    setConflict(null)
  }

  // The suggestion follows provider and base URL until the user edits the name;
  // after that the name is theirs and nothing overwrites it.
  const applySuggestion = (nextProvider: string, nextBaseUrl: string) => {
    if (nameTouched) return
    setProviderName(suggestProviderName(nextBaseUrl, nextProvider))
  }

  const handleProviderChange = (value: string) => {
    setProvider(value)
    setError(null)
    setConflict(null)

    const nextBaseUrl =
      value === 'openrouter'
        ? 'https://openrouter.ai/api/v1'
        : value === GOOGLE_GEMINI_PROVIDER
          ? GOOGLE_GEMINI_BASE_URL
          : ''
    setBaseUrl(nextBaseUrl)
    applySuggestion(value, nextBaseUrl)
  }

  const handleBaseUrlChange = (value: string) => {
    setBaseUrl(value)
    setError(null)
    setConflict(null)
    applySuggestion(provider, value)
  }

  const handleNameChange = (value: string) => {
    setNameTouched(true)
    setProviderName(slugifyProviderName(value))
    setError(null)
    setConflict(null)
  }

  // A failed test stays on screen until it is dealt with; a newer result replaces it.
  const failedTestToast = useRef<{ dismiss: () => void } | null>(null)
  const clearFailedTestToast = () => {
    failedTestToast.current?.dismiss()
    failedTestToast.current = null
  }
  useEffect(() => () => failedTestToast.current?.dismiss(), [])

  /** Whatever the provider answered, the key itself never reaches a toast. */
  const withoutSecret = (message: string) =>
    (apiKey ? message.split(apiKey).join('•••') : message).slice(0, 300)

  const handleTestRef = useRef<() => void>(() => undefined)
  const handleTest = async () => {
    if (!provider || !apiKey) return

    setIsTesting(true)
    setError(null)
    clearFailedTestToast()

    let failure: string | null = null
    try {
      const response = await authFetch(`${getApiBaseUrl()}/api/user/api-keys/test`, {
        method: 'POST',
        body: JSON.stringify({
          provider: wireProvider(provider),
          api_key: apiKey,
          base_url: baseUrl || undefined,
        }),
      })

      const data = await response.json().catch(() => null)
      if (!response.ok) {
        failure = integrationError(errors, integrationFailure(response.status, data))
      } else if (!data?.data?.valid) {
        failure = integrationError(errors, { code: data?.data?.code ?? 'KEY_TEST_FAILED' })
      }
    } catch (cause) {
      failure = integrationError(errors, cause)
    } finally {
      setIsTesting(false)
    }

    if (failure === null) {
      toast.success({ title: t('test.valid'), duration: 3000 })
      return
    }
    failedTestToast.current = toast.error({
      title: t('test.failedTitle'),
      // The retry sits under the text, like the save toasts of the account pages.
      description: (
        <span className={styles.stack}>
          <span>{withoutSecret(failure)}</span>
          <ToastAction
            altText={t('test.retry')}
            onClick={() => handleTestRef.current()}
            className={styles.startSelf}
          >
            {t('test.retry')}
          </ToastAction>
        </span>
      ),
      duration: Number.POSITIVE_INFINITY,
    })
  }
  handleTestRef.current = () => void handleTest()

  const submit = async (replaceExisting: boolean) => {
    if (!provider || !apiKey) {
      setError(t('errors.incomplete'))
      return
    }
    if (!replaceExisting && nameError) {
      setError(nameError)
      return
    }
    // The collision is already known here, so ask before sending rather than
    // spending a round trip to be told what the form can already see. Either
    // way the replacement only happens after an explicit confirmation.
    if (!replaceExisting && nameIsTaken) {
      const existing = existingKeys.find((key) => key.provider_name.toLowerCase() === trimmedName)
      setConflict({
        providerName: existing?.provider_name ?? trimmedName,
        keyLastFour: existing?.key_last_four ?? '****',
        providerType: existing?.provider_type ?? provider,
      })
      return
    }

    setIsSaving(true)
    setError(null)

    try {
      const response = await authFetch(`${getApiBaseUrl()}/api/user/api-keys`, {
        method: 'POST',
        body: JSON.stringify({
          provider: wireProvider(provider),
          api_key: apiKey,
          base_url: baseUrl || undefined,
          provider_name: trimmedName || undefined,
          ...(replaceExisting ? { replace_existing: true } : {}),
        }),
      })

      if (!response.ok) {
        const data = await response.json().catch(() => ({}))
        // A name collision is never resolved silently: the server refuses, and
        // the user has to confirm the replacement explicitly.
        if (response.status === 409 && data?.code === 'tenant_api_key_name_conflict') {
          setConflict({
            providerName: data.existing?.provider_name ?? trimmedName,
            keyLastFour: data.existing?.key_last_four ?? '****',
            providerType: data.existing?.provider_type ?? provider,
          })
          return
        }
        throw integrationFailure(response.status, data)
      }

      const savedName = trimmedName
      clearFailedTestToast()
      resetForm()
      onOpenChange(false)
      onKeyAdded()
      toast.success({ title: t('saved', { name: savedName }), duration: 3000 })
    } catch (err) {
      toast.error({
        title: t('errors.saveFailed'),
        description: withoutSecret(integrationError(errors, err)),
        duration: Number.POSITIVE_INFINITY,
      })
    } finally {
      setIsSaving(false)
    }
  }

  const handleClose = () => {
    resetForm()
    onOpenChange(false)
  }

  const getProviderPlaceholder = () => {
    const selectedProvider = providers.find((p) => p.value === provider)
    if (!selectedProvider) return 'sk-...'

    switch (provider) {
      case 'openai':
        return 'sk-proj-...'
      case 'openrouter':
        return 'sk-or-v1-...'
      case 'anthropic':
        return 'sk-ant-...'
      case 'cohere':
        return '...'
      case GOOGLE_GEMINI_PROVIDER:
        return 'AIza...'
      default:
        return `${selectedProvider.prefix}...`
    }
  }

  const showBaseUrl = provider === 'openai' || provider === 'openrouter'
  const canSubmit = Boolean(provider && apiKey && trimmedName && !nameError)

  const fields = (
    <div className={presentation === 'inline' ? styles.columns : styles.stackWide}>
      {/* Provider Selection */}
      <div className={styles.stackTight}>
        <Label htmlFor="provider">{t('provider.label')}</Label>
        <Select value={provider} onValueChange={handleProviderChange}>
          <SelectTrigger id="provider" fill size="sm">
            <SelectValue placeholder={t('provider.placeholder')} />
          </SelectTrigger>
          <SelectContent>
            {providers.map((p) => (
              <SelectItem key={p.value} value={p.value}>
                {p.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      {/* Base URL Input (OpenAI-compatible providers) */}
      {showBaseUrl && (
        <div className={styles.stackTight}>
          <Label htmlFor="baseUrl">
            {provider === 'openrouter' ? t('baseUrl.labelOpenRouter') : t('baseUrl.label')}
          </Label>
          <Input
            size="sm"
            typography="code"
            id="baseUrl"
            name="integration-provider-endpoint"
            autoComplete="off"
            type="url"
            placeholder={
              provider === 'openrouter'
                ? 'https://openrouter.ai/api/v1'
                : 'https://api.openai.com/v1'
            }
            value={baseUrl}
            onChange={(e) => handleBaseUrlChange(e.target.value)}
          />
          <p className={styles.help}>
            {provider === 'openrouter' ? t('baseUrl.hintOpenRouter') : t('baseUrl.hint')}
          </p>
        </div>
      )}

      {/* Key name — the credential's identity */}
      <div className={styles.stackTight}>
        <Label htmlFor="providerName">{t('name.label')}</Label>
        <Input
            size="sm"
            typography="code"
          id="providerName"
          name="integration-provider-label"
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          data-1p-ignore
          data-lpignore="true"
          value={providerName}
          onChange={(e) => handleNameChange(e.target.value)}
          placeholder={t('name.placeholder')}
          aria-invalid={Boolean(nameError)}
          aria-describedby="providerName-hint"
        />
        <p id="providerName-hint" className={styles.help}>
          {t('name.hint')}
        </p>
        {nameError && (
          <p role="alert" className={cn(styles.help, styles.danger)}>
            {nameError}
          </p>
        )}
        {nameWarning && (
          <p role="status" className={cn(styles.help, styles.warning)}>
            {nameWarning}
          </p>
        )}
      </div>

      {/* API Key Input */}
      <div className={styles.stackTight}>
        <Label htmlFor="apiKey">{t('apiKey.label')}</Label>
        <Input
            size="sm"
            typography="code"
          id="apiKey"
          name="integration-provider-secret"
          autoComplete="new-password"
          autoCapitalize="none"
          spellCheck={false}
          data-1p-ignore
          data-lpignore="true"
          type={showKey ? 'text' : 'password'}
          placeholder={getProviderPlaceholder()}
          value={apiKey}
          onChange={(e) => setApiKey(e.target.value)}
          trailingAction={
            <Button
              variant="ghost"
              size="sm"
              iconOnly
              icon={showKey ? 'action.hide' : 'action.show'}
              aria-label={showKey ? t('apiKey.hide') : t('apiKey.show')}
              onClick={() => setShowKey(!showKey)}
            />
          }
        />
        <p className={styles.help}>{t('apiKey.hint')}</p>
      </div>

      {/* Name collision — explicit confirmation required */}
      {conflict && (
        <Alert className={styles.wide} tone="danger" icon="status.warning">
          <div className={styles.stack}>
            <p>
              {t('conflict.body', {
                name: conflict.providerName,
                lastFour: conflict.keyLastFour,
              })}
            </p>
            <div className={styles.actionsStart}>
              <Button size="sm" variant="neutral" onClick={() => setConflict(null)}>
                {t('conflict.rename')}
              </Button>
              <Button
                size="sm"
                variant="danger"
                disabled={isSaving}
                onClick={() => submit(true)}
              >
                {t('conflict.replace')}
              </Button>
            </div>
          </div>
        </Alert>
      )}

      {/* Error Message */}
      {error && (
        <Alert className={styles.wide} tone="danger" icon="status.error" description={error} />
      )}
    </div>
  )
  const actions = (
    <div className={styles.actions}>
      <div className={styles.pushStart}>
        <Button
          size="sm"
          variant="neutral"
          onClick={handleTest}
          disabled={isTesting || !provider || !apiKey}
          loading={isTesting}
        >
          {t(isTesting ? 'actions.testing' : 'actions.test')}
        </Button>
      </div>
      <Button size="sm" variant="neutral" onClick={handleClose} disabled={isSaving}>
        {t('actions.cancel')}
      </Button>
      <Button
        size="sm"
        onClick={() => submit(false)}
        disabled={isSaving || !canSubmit}
        loading={isSaving}
      >
        {t(isSaving ? 'actions.saving' : 'actions.save')}
      </Button>
    </div>
  )
  const form = (
    <form
      method="post"
      autoComplete="off"
      className={styles.stackWide}
      onSubmit={(event) => event.preventDefault()}
    >
      {fields}
      {actions}
    </form>
  )

  if (presentation === 'inline') {
    if (!open) return null
    return (
      <section
        aria-labelledby="add-provider-key-title"
        className={styles.stackWide}
      >
        <div className={styles.stackTight}>
          <h3 id="add-provider-key-title" className={styles.strong}>
            {t('title')}
          </h3>
          <p className={styles.help}>{t('description')}</p>
        </div>
        {form}
      </section>
    )
  }
  return (
    <Dialog open={open} onOpenChange={handleClose}>
      <DialogContent title={t('title')} description={t('description')} closeLabel={t('actions.cancel')}>
        {form}
      </DialogContent>
    </Dialog>
  )
}
