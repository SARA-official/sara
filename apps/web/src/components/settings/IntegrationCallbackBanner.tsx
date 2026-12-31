'use client'

import { useSearchParams } from 'next/navigation'
import { useEffect, useState } from 'react'
import { useTranslations } from 'next-intl'

import { Alert, Button } from '@/design-system'
import styles from './IntegrationsHub.module.css'
import {
  readConnectionCallbackOutcome,
  resolveConnectionCallbackCode,
} from './integration-callback-outcome'

const KNOWN_CODES = new Set([
  'pipedrive_connected',
  'pipedrive_oauth_failed',
  'connection_in_trash',
  'google_connected',
  'microsoft_connected',
  'google_oauth_failed',
  'microsoft_oauth_failed',
  'google_oauth_credential_changed',
  'microsoft_oauth_credential_changed',
  'google_oauth_client_secret_invalid',
  'microsoft_oauth_client_secret_invalid',
  'invalid_oauth_state',
])

type Provider = 'google' | 'microsoft'

export function IntegrationCallbackBanner({
  canManage, onSecretInvalid, missing, rejectedProviders, rotatedProviders, syncingProviders,
}: {
  canManage?: boolean
  onSecretInvalid?: (provider: Provider) => void
  missing?: Provider | null
  rejectedProviders?: readonly Provider[]
  rotatedProviders?: readonly Provider[]
  syncingProviders?: string[]
}) {
  const params = useSearchParams()
  const success = params.get('success')
  const error = params.get('error')
  const errorCode = params.get('error_code')
  const [callbackParams, setCallbackParams] = useState({ success, error, errorCode })
  useEffect(() => {
    if (!success && !error && !errorCode) return
    // Keep the outcome visible after consuming callback parameters. The account status fetch
    // independently reads the current server state; clearing the URL must not erase success.
    setCallbackParams({ success, error, errorCode })
    const query = new URLSearchParams(window.location.search)
    query.delete('success')
    query.delete('error')
    query.delete('error_code')
    const search = query.toString()
    window.history.replaceState({}, '', `${window.location.pathname}${search ? `?${search}` : ''}${window.location.hash}`)
  }, [success, error, errorCode])
  const code = resolveConnectionCallbackCode(callbackParams)
  const outcome = readConnectionCallbackOutcome(callbackParams)
  const t = useTranslations('settings.integrationsPage.callback')
  const secretProvider = code === 'microsoft_oauth_client_secret_invalid' ? 'microsoft'
    : code === 'google_oauth_client_secret_invalid' ? 'google' : null
  useEffect(() => {
    if (secretProvider) onSecretInvalid?.(secretProvider)
  }, [secretProvider, onSecretInvalid])

  const provider = missing ?? (secretProvider && !rotatedProviders?.includes(secretProvider)
    ? secretProvider : rejectedProviders?.[0])
  if (provider) {
    const name = t(`providers.${provider}`)
    return (
      <Alert
        id="connection-result"
        role="alert"
        tone="danger"
        icon="status.error"
        title={missing ? t('missing', { provider: name }) : t(`outcomes.${provider}_oauth_client_secret_invalid.title`)}
        description={canManage === undefined ? undefined : (
          <div className={styles.form}>
            {t(canManage ? 'admin' : 'member', { provider: name })}
            {canManage ? (
              <div className={styles.actions}>
                <Button asChild variant="secondary" size="sm">
                  <a href={`#oauth-${provider}`}>{t(missing ? 'setup' : 'replace', { provider: name })}</a>
                </Button>
              </div>
            ) : null}
          </div>
        )}
      />
    )
  }
  if (secretProvider || !outcome || !code) return null

  const known = KNOWN_CODES.has(code)
  const title = known
    ? t(`outcomes.${code}.title`)
    : outcome.tone === 'error'
      ? t('unknown.errorTitle')
      : t('unknown.successTitle')
  const syncing = syncingProviders?.some((provider) => code === `${provider}_connected`)
  const detail = syncing ? t('syncStarted') : known ? t(`outcomes.${code}.detail`) : t('unknown.detail', { code })

  return (
    <Alert
      id="connection-result"
      role={outcome.tone === 'success' ? 'status' : 'alert'}
      className={styles.notice}
      tone={outcome.tone === 'error' ? 'danger' : 'success'}
      icon={outcome.tone === 'error' ? 'status.error' : 'status.success'}
      title={title}
      description={
        detail || code === 'connection_in_trash' ? (
          <>
            {detail}
            {code === 'connection_in_trash' ? (
              <>
                {' '}
                <a href="#connection-trash" className={styles.inlineLink}>{t('openTrash')}</a>
              </>
            ) : null}
          </>
        ) : undefined
      }
    />
  )
}
