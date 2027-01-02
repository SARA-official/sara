'use client'

import { oauthClientIdError } from '@sara/contracts/src/provider-connection'
import { useTranslations } from 'next-intl'
import { useCallback, useEffect, useId, useState, type FormEvent } from 'react'

import { Alert, Badge, Button, Field, Input, PanelCard, Skeleton, StateNotice, Textarea } from '@/design-system'
import {
  getOAuthClientConfig,
  OAuthConfigRequestError,
  saveOAuthClientConfig,
  type OAuthClientConfigSnapshot,
  type OAuthApplicationProvider,
} from '@/lib/api/integrations'
import styles from './IntegrationsHub.module.css'
import { STAMP, formatDisplayStamp } from '@/i18n/formats'

/**
 * Workspace OAuth applications (Google, Microsoft 365, Pipedrive, HubSpot): the client ID, write-only client secret,
 * redirect URI and — for Microsoft — the Azure tenant ID that every member's personal connection
 * runs through.
 *
 * This is the sole reachable editor for these credentials in Integrations. Personal account
 * connections consume this configuration; they do not provide a second credential editor.
 *
 * Only managers see editable fields. The secret never comes back.
 */

const PROVIDERS: readonly OAuthApplicationProvider[] = ['microsoft', 'google']

type LoadState =
  | { kind: 'loading' }
  | { kind: 'forbidden' }
  | { kind: 'error' }
  | { kind: 'ready'; config: OAuthClientConfigSnapshot }

interface FormState {
  client_id: string
  client_secret: string
  redirect_uri: string
  oauth_tenant_id: string
}

const EMPTY_FORM: FormState = {
  client_id: '',
  client_secret: '',
  redirect_uri: '',
  oauth_tenant_id: '',
}

function formFrom(config: OAuthClientConfigSnapshot): FormState {
  return {
    client_id: config.client_id ?? '',
    client_secret: '',
    redirect_uri: config.redirect_uri ?? '',
    oauth_tenant_id: config.oauth_tenant_id ?? '',
  }
}

export interface OAuthReconnectAccount {
  id: string
  provider: 'microsoft' | 'google'
  label: string
  busy: boolean
  reconnect: () => void
}

type Feedback = { tone: 'success' | 'error'; message: string } | null

function isForbidden(error: unknown): boolean {
  return error instanceof OAuthConfigRequestError && (error.status === 401 || error.status === 403)
}

type RotationHandler = (provider: OAuthReconnectAccount['provider']) => void

type RepairTarget = { provider: OAuthReconnectAccount['provider'] } | null

function ProviderCredentialCard({ provider, reconnectAccounts, onRotation, onConnect, repairTarget, rejected }: {
  repairTarget?: RepairTarget
  rejected: boolean
  onRotation?: RotationHandler
  onConnect?: RotationHandler
  provider: OAuthApplicationProvider
  reconnectAccounts: readonly OAuthReconnectAccount[]
}) {
  const t = useTranslations('settings.providerCredentials.oauthApplications')
  const fieldId = useId()
  const [state, setState] = useState<LoadState>({ kind: 'loading' })
  const [form, setForm] = useState<FormState>(EMPTY_FORM)
  const [saving, setSaving] = useState(false)
  const [rotated, setRotated] = useState(false)
  const [created, setCreated] = useState(false)
  const [feedback, setFeedback] = useState<Feedback>(null)

  const load = useCallback(async () => {
    setState({ kind: 'loading' })
    try {
      const config = await getOAuthClientConfig(provider)
      setForm(formFrom(config))
      setState({ kind: 'ready', config })
    } catch (error) {
      setState({ kind: isForbidden(error) ? 'forbidden' : 'error' })
    }
  }, [provider])

  useEffect(() => {
    void load()
  }, [load])

  const anchor = `oauth-${provider}`
  useEffect(() => {
    if (state.kind === 'loading' || repairTarget?.provider !== provider) return
    const frame = window.requestAnimationFrame(() => {
      const card = document.getElementById(anchor)
      const input = card?.querySelector<HTMLInputElement>('input[type="password"]')
      input?.focus({ preventScroll: true })
      const height = Math.min(window.visualViewport?.height ?? window.innerHeight,
        card?.closest('main')?.clientHeight ?? window.innerHeight)
      const target = input && card && card.offsetHeight > height ? input : card
      target?.scrollIntoView({ block: 'center' })
    })
    return () => window.cancelAnimationFrame(frame)
  }, [anchor, state.kind, repairTarget, provider])

  const showReconnect = rotated && reconnectAccounts.length > 0
  useEffect(() => {
    if (showReconnect && feedback?.tone === 'success') {
      document.getElementById(anchor)?.scrollIntoView?.({ block: 'end' })
    }
  }, [anchor, showReconnect, feedback])

  const providerName = t(`providers.${provider}.name`)

  if (state.kind === 'loading') {
    return (
      <PanelCard id={anchor} as="h3" tone="inset" role="region" aria-label={providerName} title={providerName}>
        <div className={styles.fields} aria-busy="true">
          <Skeleton size="lg" />
          <Skeleton size="lg" />
        </div>
      </PanelCard>
    )
  }

  if (state.kind !== 'ready') {
    return (
      <PanelCard id={anchor} as="h3" tone="inset" role="region" aria-label={providerName} title={providerName}>
        <StateNotice
          kind={state.kind}
          message={state.kind === 'forbidden' ? t('forbidden') : t('loadError')}
          action={state.kind === 'error' ? { label: t('retry'), onAction: () => void load() } : null}
        />
      </PanelCard>
    )
  }

  const { config } = state
  const canEdit = config.can_edit_tenant_override
  const configured = config.configured
  const formatTimestamp = (value: string | null) =>
    value ? formatDisplayStamp(null, value, undefined, { style: STAMP.medium, plain: true }) : t('unavailable')

  const clientId = form.client_id.trim()
  const redirect = form.redirect_uri.trim()
  const tenant = form.oauth_tenant_id.trim()
  const secret = form.client_secret.trim()
  const invalidId = (clientId || config.client_id_invalid || configured) && oauthClientIdError(provider, clientId)
  const connectProvider = created && onConnect && !showReconnect && (provider === 'microsoft' || provider === 'google')
    ? provider : null
  const missingRequired = !clientId || Boolean(invalidId) || (!configured && (!secret || !redirect))

  const handleChange = (field: keyof FormState) => (value: string) => {
    setForm((prev) => ({ ...prev, [field]: value.replace(/[\r\n]/g, '') }))
    setFeedback(null)
  }

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!canEdit || missingRequired || saving) return
    setSaving(true)
    setFeedback(null)
    try {
      const saved = await saveOAuthClientConfig(provider, {
        client_id: clientId !== config.client_id ? clientId : undefined,
        client_secret: secret || undefined,
        redirect_uri: redirect && redirect !== config.redirect_uri ? redirect : undefined,
        ...(provider === 'microsoft' && tenant !== (config.oauth_tenant_id ?? '')
          ? { oauth_tenant_id: tenant || null }
          : {}),
      })
      setState({ kind: 'ready', config: saved })
      setForm(formFrom(saved))
      if (secret && (provider === 'microsoft' || provider === 'google')) {
        if (!configured) setCreated(true)
        setRotated(true)
        onRotation?.(provider)
      }
      setFeedback({ tone: 'success', message: t('saved', { provider: providerName }) })
    } catch (error) {
      setFeedback({
        tone: 'error',
        message: isForbidden(error) ? t('forbidden') : t('saveError', { provider: providerName }),
      })
    } finally {
      setSaving(false)
    }
  }

  const id = (name: string) => `${fieldId}-${provider}-${name}`

  return (
    <PanelCard
      id={anchor}
      as="h3"
      tone="inset"
      role="region"
      aria-label={providerName}
      title={providerName}
      description={t(`providers.${provider}.description`)}
      actions={
        rejected && !rotated ? (
          <Badge size="xs" tone="danger">{t('status.rejected')}</Badge>
        ) : config.client_id_invalid ? (
          <Badge size="xs" tone="danger">{t('status.invalidId')}</Badge>
        ) : (
          <Badge size="xs" tone={configured ? 'success' : 'neutral'} icon={configured ? undefined : false}>
            {configured ? t('status.configured') : t('status.notConfigured')}
          </Badge>
        )
      }
    >
      {configured ? (
        <dl className={styles.meta}>
          <div>
            <dt>{t('meta.version')}</dt>
            <dd>{config.version ?? t('unavailable')}</dd>
          </div>
          <div>
            <dt>{t('meta.fingerprint')}</dt>
            <dd>
              <code>{config.fingerprint ? config.fingerprint.slice(0, 12) : t('unavailable')}</code>
            </dd>
          </div>
          <div>
            <dt>{t('meta.rotatedAt')}</dt>
            <dd>{formatTimestamp(config.rotated_at)}</dd>
          </div>
          <div>
            <dt>{t('meta.updatedAt')}</dt>
            <dd>{formatTimestamp(config.updated_at)}</dd>
          </div>
        </dl>
      ) : (
        <p className={styles.sectionText}>{t('notConfiguredHint')}</p>
      )}

      {!canEdit ? (
        <Alert icon="status.info" description={t('readOnly')} />
      ) : (
        <form method="post" autoComplete="off" className={styles.form} onSubmit={handleSubmit} noValidate>
          <p className={styles.rowDetail}>
            {configured ? t('writeOnlyHintUpdate') : t('writeOnlyHintCreate')}
          </p>
          <div className={styles.fields}>
            <Field
              label={t('fields.clientId.label')}
              error={invalidId ? t(`fields.clientId.${provider}`) : undefined}
            >
              <Textarea
                typography="code"
                autoGrow
                rows={1}
                id={id('client-id')}
                name={`integration-oauth-${provider}-client-id`}
                disabled={saving}
                autoCapitalize="none"
                spellCheck={false}
                autoComplete="off"
                value={form.client_id}
                onChange={(event) => handleChange('client_id')(event.target.value)}
                placeholder={t('fields.clientId.placeholder')}
              />
            </Field>
            {provider === 'microsoft' ? (
              <Field
                label={t('fields.oauthTenantId.label')}
                description={t('fields.oauthTenantId.hint')}
              >
                <Textarea
                  typography="code"
                  autoGrow
                  rows={1}
                  id={id('tenant-id')}
                  name={`integration-oauth-${provider}-tenant-id`}
                  disabled={saving}
                  autoCapitalize="none"
                  spellCheck={false}
                  autoComplete="off"
                  value={form.oauth_tenant_id}
                  onChange={(event) => handleChange('oauth_tenant_id')(event.target.value)}
                  placeholder={t('fields.oauthTenantId.placeholder')}
                />
              </Field>
            ) : null}
            <Field
              label={t('fields.redirectUri.label')}
              description={configured ? undefined : t(`providers.${provider}.redirectUri`)}
            >
              <Textarea
                typography="code"
                autoGrow
                rows={1}
                id={id('redirect-uri')}
                name={`integration-oauth-${provider}-redirect-uri`}
                disabled={saving}
                autoCapitalize="none"
                spellCheck={false}
                inputMode="url"
                autoComplete="off"
                value={form.redirect_uri}
                onChange={(event) => handleChange('redirect_uri')(event.target.value)}
                placeholder={
                  configured
                    ? t('fields.redirectUri.placeholderKeep')
                    : t('fields.redirectUri.placeholder')
                }
              />
            </Field>
            <Field label={t('fields.clientSecret.label')}>
              <Input
                id={id('client-secret')}
                name={`integration-oauth-${provider}-client-secret`}
                disabled={saving}
                autoCapitalize="none"
                spellCheck={false}
                type="password"
                autoComplete="new-password"
                value={form.client_secret}
                onChange={(event) => handleChange('client_secret')(event.target.value)}
                placeholder={
                  configured
                    ? t('fields.clientSecret.placeholderKeep')
                    : t('fields.clientSecret.placeholder')
                }
              />
            </Field>
          </div>
          {feedback ? (
            <Alert
              tone={feedback.tone === 'error' ? 'danger' : 'success'}
              icon={feedback.tone === 'error' ? 'status.error' : 'status.success'}
              description={feedback.message}
            />
          ) : null}
          {connectProvider && feedback?.tone === 'success' ? (
            <div className={styles.actions}>
              <Button type="button" onClick={() => onConnect?.(connectProvider)}>
                {t('connect', { provider: providerName })}
              </Button>
            </div>
          ) : !showReconnect || feedback?.tone !== 'success' ? (
            <div className={styles.actions}>
              <Button type="submit" variant="primary" size="md" loading={saving} disabled={saving || missingRequired}>
                {t('save')}
              </Button>
            </div>
          ) : null}
          {showReconnect ? reconnectAccounts.map((account) => (
            <div key={account.id} className={styles.actions}>
              <span className={styles.rowDetail}>{account.label}</span>
              <Button
                type="button"
                variant={feedback?.tone === 'success' && reconnectAccounts.length === 1 ? 'primary' : 'secondary'}
                aria-label={t('reconnectAccount', { account: account.label })}
                disabled={account.busy || saving}
                onClick={account.reconnect}
              >
                {t('reconnect')}
              </Button>
            </div>
          )) : null}
        </form>
      )}
    </PanelCard>
  )
}

export function WorkspaceOAuthApplications({ providers = PROVIDERS, reconnectAccounts = [], onRotation, onConnect, repairTarget, rejectedProviders }: {
  rejectedProviders?: readonly OAuthApplicationProvider[]
  repairTarget?: RepairTarget
  onRotation?: RotationHandler
  onConnect?: RotationHandler
  providers?: readonly OAuthApplicationProvider[]
  reconnectAccounts?: readonly OAuthReconnectAccount[]
}) {
  return (
    <div className={styles.stackTight}>
      {providers.map((provider) => (
        <ProviderCredentialCard
          key={provider}
          repairTarget={repairTarget}
          rejected={Boolean(rejectedProviders?.includes(provider))}
          provider={provider}
          onRotation={onRotation}
          onConnect={onConnect}
          reconnectAccounts={reconnectAccounts.filter((account) => account.provider === provider)}
        />
      ))}
    </div>
  )
}
