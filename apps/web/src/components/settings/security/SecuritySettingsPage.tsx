'use client'

import { useCallback, useEffect, useState, type FormEvent } from 'react'
import Link from 'next/link'
import { useLocale, useTranslations } from 'next-intl'

import {
  AlertDialog,
  AlertDialogContent,
  Badge,
  Button,
  Field,
  Input,
  SaraIcon,
  useToast,
} from '@/design-system'
import { getApiBaseUrl } from '@/lib/api-config'
import { authFetch } from '@/lib/auth-utils'

import {
  BlockIndent,
  BlockRow,
  ErrorRow,
  InlineRow,
  QuietRow,
  SettingsGroup,
} from '../shared/SettingsControls'
import { SettingsPageFrame } from '../shared/SettingsPageFrame'
import { isHandheld, readUserAgent } from './device-name'
import styles from './SecuritySettingsPage.module.css'
import { STAMP, formatDisplayStamp } from '@/i18n/formats'

interface Device {
  id: string
  current: boolean
  name: string
  handheld: boolean
  lastActiveAt: string | null
}

interface SignIns {
  available: boolean
  devices: Device[]
  automatic: { count: number; lastActiveAt: string | null } | null
}

/** What a confirmation is about: one device, or a whole group. */
type SignOutTarget = { which: 'one'; device: Device } | { which: 'other_devices' | 'automatic'; count: number }

type SessionsState = 'loading' | 'error' | SignIns

const PASSWORD_FIELDS = [
  { key: 'current', autoComplete: 'current-password' },
  { key: 'next', autoComplete: 'new-password' },
  { key: 'repeat', autoComplete: 'new-password' },
] as const
type PasswordFieldKey = (typeof PASSWORD_FIELDS)[number]['key']

const EMPTY_PASSWORD: Record<PasswordFieldKey, string> = { current: '', next: '', repeat: '' }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function textOrNull(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

export function SecuritySettingsPage() {
  const t = useTranslations('settings.accountPages.security')
  const locale = useLocale()
  const { toast } = useToast()

  const [passwordOpen, setPasswordOpen] = useState(false)
  const [password, setPassword] = useState(EMPTY_PASSWORD)
  const [passwordVisible, setPasswordVisible] = useState(false)
  const [passwordBusy, setPasswordBusy] = useState(false)
  const [passwordError, setPasswordError] = useState<string | null>(null)

  const [sessionsState, setSessionsState] = useState<SessionsState>('loading')
  const [target, setTarget] = useState<SignOutTarget | null>(null)
  const [endingKey, setEndingKey] = useState<string | null>(null)
  const [sessionError, setSessionError] = useState<string | null>(null)

  const loadSessions = useCallback(async () => {
    try {
      const response = await authFetch(`${getApiBaseUrl()}/api/user/sessions`, {
        cache: 'no-store',
      })
      if (!response.ok) throw new Error('sessions-load-failed')
      const payload: unknown = await response.json()
      const data = isRecord(payload) && isRecord(payload.data) ? payload.data : null
      if (!data || !Array.isArray(data.devices)) throw new Error('sessions-load-failed')
      const automatic = isRecord(data.automatic) ? data.automatic : null
      setSessionsState({
        available: data.available === true,
        devices: data.devices.filter(isRecord).map((row) => {
          const { browser, device } = readUserAgent(textOrNull(row.user_agent))
          const deviceName = device ? t(`sessions.devices.${device}`) : null
          return {
            id: String(row.id),
            current: row.current === true,
            name: browser && deviceName
              ? t('sessions.browserOnDevice', { browser, device: deviceName })
              : (browser ?? deviceName ?? t('sessions.unknownDevice')),
            handheld: isHandheld(device),
            lastActiveAt: textOrNull(row.last_active_at),
          }
        }),
        automatic: automatic
          ? { count: Number(automatic.count), lastActiveAt: textOrNull(automatic.last_active_at) }
          : null,
      })
    } catch {
      setSessionsState('error')
    }
  }, [t])

  useEffect(() => {
    void loadSessions()
  }, [loadSessions])

  const rules = [
    { key: 'length', met: password.next.length >= 8 },
    { key: 'case', met: /[a-z]/u.test(password.next) && /[A-Z]/u.test(password.next) },
    { key: 'number', met: /\d/u.test(password.next) },
    { key: 'match', met: Boolean(password.next) && password.next === password.repeat },
  ] as const
  const passwordReady = Boolean(password.current) && rules.every((rule) => rule.met)

  const closePassword = () => {
    setPasswordOpen(false)
    setPassword(EMPTY_PASSWORD)
    setPasswordVisible(false)
    setPasswordError(null)
  }

  const submitPassword = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (!passwordReady || passwordBusy) return
    setPasswordBusy(true)
    setPasswordError(null)
    try {
      const response = await authFetch(`${getApiBaseUrl()}/api/user/password`, {
        method: 'POST',
        body: JSON.stringify({
          current_password: password.current,
          new_password: password.next,
        }),
      })
      if (!response.ok) {
        // The server's own wording is English; a 400 here means the current password was refused.
        setPasswordError(
          t(
            response.status === 400
              ? 'password.errorCurrent'
              : response.status === 422
                ? 'password.errorSame'
                : response.status === 429
                  ? 'password.errorRateLimit'
                  : 'password.errorFailed'
          )
        )
        return
      }
      closePassword()
      toast({ title: t('password.changed') })
      await loadSessions()
    } catch {
      setPasswordError(t('password.errorFailed'))
    } finally {
      setPasswordBusy(false)
    }
  }

  const signOut = async (chosen: SignOutTarget) => {
    setTarget(null)
    setEndingKey(chosen.which === 'one' ? chosen.device.id : chosen.which)
    setSessionError(null)
    try {
      const path = chosen.which === 'one' ? `/${encodeURIComponent(chosen.device.id)}` : `?which=${chosen.which}`
      const response = await authFetch(`${getApiBaseUrl()}/api/user/sessions${path}`, { method: 'DELETE' })
      if (!response.ok) throw new Error('session-revoke-failed')
      const payload: unknown = await response.json()
      const ended = isRecord(payload) && isRecord(payload.data) ? Number(payload.data.ended) : 0
      toast({
        title: chosen.which === 'one'
          ? t('sessions.revoked', { name: chosen.device.name })
          : t(chosen.which === 'automatic' ? 'sessions.automatic.ended' : 'sessions.others.ended', { count: ended }),
      })
      await loadSessions()
    } catch {
      setSessionError(t('sessions.revokeError'))
    } finally {
      setEndingKey(null)
    }
  }

  const lastActive = (value: string | null): string | null => {
    if (!value) return null
    const date = new Date(value)
    if (Number.isNaN(date.getTime())) return null
    const minutes = Math.floor((Date.now() - date.getTime()) / 60000)
    if (minutes < 1) return t('sessions.activeNow')
    if (minutes < 60) return t('sessions.minutesAgo', { count: minutes })
    const hours = Math.floor(minutes / 60)
    if (hours < 24) return t('sessions.hoursAgo', { count: hours })
    return t('sessions.lastActiveOn', {
      date: formatDisplayStamp(locale, date, undefined, { style: STAMP.medium, plain: true }),
    })
  }

  const signIns = typeof sessionsState === 'object' ? sessionsState : null
  const otherCount = signIns?.devices.filter((device) => !device.current).length ?? 0

  return (
    <SettingsPageFrame title={t('title')} description={t('description')}>
      <SettingsGroup title={t('password.group')}>
        {passwordOpen ? (
          <BlockRow icon="action.lock" label={t('password.change')} hint={t('password.openHint')}>
            {/* `method="post"`: before hydration a submit is native, and a GET would put the old
                and the new password into the URL and into every access log on the way. */}
            <form method="post" onSubmit={(event) => void submitPassword(event)}>
              <BlockIndent>
                <div className={styles.form}>
                  <div className={styles.fields}>
                    {PASSWORD_FIELDS.map(({ key, autoComplete }) => {
                      const mismatch =
                        key === 'repeat' &&
                        Boolean(password.repeat) &&
                        password.next !== password.repeat
                      return (
                        <Field key={key} label={t(`password.fields.${key}`)}>
                          <Input
                            id={`security-password-${key}`}
                            type={passwordVisible ? 'text' : 'password'}
                            size="sm"
                            value={password[key]}
                            autoComplete={autoComplete}
                            autoFocus={key === 'current'}
                            disabled={passwordBusy}
                            invalid={mismatch}
                            onChange={(event) =>
                              setPassword((current) => ({ ...current, [key]: event.target.value }))
                            }
                            trailingAction={
                              <Button
                                variant="ghost"
                                size="xs"
                                iconOnly
                                icon={passwordVisible ? 'action.hide' : 'action.show'}
                                aria-label={t(passwordVisible ? 'password.hide' : 'password.show')}
                                title={t(passwordVisible ? 'password.hide' : 'password.show')}
                                aria-pressed={passwordVisible}
                                onClick={() => setPasswordVisible((visible) => !visible)}
                              />
                            }
                          />
                        </Field>
                      )
                    })}
                  </div>

                  {passwordError ? (
                    <p role="alert" className={styles.error}>
                      {passwordError}
                    </p>
                  ) : null}

                  <div className={styles.footer}>
                    <ul className={styles.rules}>
                      {rules.map((rule) => (
                        <li key={rule.key} className={styles.rule} data-met={rule.met || undefined}>
                          <SaraIcon
                            name={rule.met ? 'status.success' : 'field.select'}
                            size="xs"
                            decorative
                          />
                          <span>{t(`password.rules.${rule.key}`)}</span>
                          <span className="sr-only">
                            {t(rule.met ? 'password.ruleMet' : 'password.ruleOpen')}
                          </span>
                        </li>
                      ))}
                    </ul>
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={closePassword}
                      disabled={passwordBusy}
                    >
                      {t('password.cancel')}
                    </Button>
                    <Button
                      type="submit"
                      size="sm"
                      loading={passwordBusy}
                      disabled={!passwordReady}
                    >
                      {t('password.change')}
                    </Button>
                  </div>
                </div>
              </BlockIndent>
            </form>
          </BlockRow>
        ) : (
          <InlineRow
            icon="action.lock"
            label={t('password.label')}
            hint={t('password.closedHint')}
            wide={false}
          >
            <Button variant="neutral" size="sm" onClick={() => setPasswordOpen(true)}>
              {t('password.change')}
            </Button>
          </InlineRow>
        )}
      </SettingsGroup>

      <SettingsGroup
        title={t('sessions.group')}
        description={
          signIns?.available
            ? t('sessions.count', { count: signIns.devices.length })
            : undefined
        }
        footnote={t('sessions.footnote')}
      >
        {sessionsState === 'loading' ? null : sessionsState === 'error' ? (
          <ErrorRow
            message={t('sessions.loadError')}
            retryLabel={t('sessions.retry')}
            onRetry={() => {
              setSessionsState('loading')
              void loadSessions()
            }}
          />
        ) : !sessionsState.available ? (
          <QuietRow>{t('sessions.notAvailable')}</QuietRow>
        ) : (
          <>
            <ul className={styles.sessions}>
              {sessionsState.devices.map((device) => {
                const meta = device.current ? t('sessions.activeNow') : lastActive(device.lastActiveAt)
                return (
                  <li key={device.id} className={styles.session}>
                    <span className={styles.sessionIcon}>
                      <SaraIcon name={device.handheld ? 'entity.device' : 'field.website'} size="md" decorative />
                    </span>
                    <span className={styles.sessionText}>
                      <span className={styles.sessionName}>
                        {device.name}
                        {device.current ? (
                          <Badge size="xs" tone="info" icon={false}>
                            {t('sessions.thisDevice')}
                          </Badge>
                        ) : null}
                      </span>
                      {meta ? <span className={styles.sessionMeta}>{meta}</span> : null}
                    </span>
                    {device.current ? null : (
                      <Button
                        variant="neutral"
                        size="sm"
                        leadingIcon="action.signOut"
                        loading={endingKey === device.id}
                        disabled={endingKey !== null}
                        onClick={() => setTarget({ which: 'one', device })}
                      >
                        {t('sessions.signOutDevice')}
                      </Button>
                    )}
                  </li>
                )
              })}
            </ul>
            {otherCount > 0 ? (
              <InlineRow
                icon="action.signOut"
                label={t('sessions.others.label')}
                hint={sessionsState.automatic ? t('sessions.others.hintWithAutomatic') : t('sessions.others.hint')}
                wide={false}
              >
                <Button
                  variant="neutral"
                  size="sm"
                  loading={endingKey === 'other_devices'}
                  disabled={endingKey !== null}
                  onClick={() => setTarget({ which: 'other_devices', count: otherCount })}
                >
                  {t('sessions.others.action')}
                </Button>
              </InlineRow>
            ) : null}
            {sessionsState.automatic ? (
              <InlineRow
                icon="entity.key"
                label={t('sessions.automatic.label', { count: sessionsState.automatic.count })}
                hint={
                  <>
                    {t('sessions.automatic.hint')}
                    <span className={styles.sessionMeta}>{lastActive(sessionsState.automatic.lastActiveAt)}</span>
                  </>
                }
                wide={false}
              >
                <Button
                  variant="neutral"
                  size="sm"
                  loading={endingKey === 'automatic'}
                  disabled={endingKey !== null}
                  onClick={() => setTarget({ which: 'automatic', count: sessionsState.automatic?.count ?? 0 })}
                >
                  {t('sessions.automatic.action')}
                </Button>
              </InlineRow>
            ) : null}
            {sessionError ? (
              <p role="alert" className={styles.sessionError}>
                {sessionError}
              </p>
            ) : null}
          </>
        )}
      </SettingsGroup>

      <SettingsGroup title={t('apiKeys.group')} description={t('apiKeys.description')}>
        <InlineRow
          icon="entity.key"
          label={t('apiKeys.label')}
          hint={t('apiKeys.hint')}
          wide={false}
        >
          <Button asChild variant="neutral" size="sm" trailingIcon="navigation.forward">
            <Link href="/settings/integrations#ai-providers">{t('apiKeys.open')}</Link>
          </Button>
        </InlineRow>
      </SettingsGroup>

      <AlertDialog
        open={target !== null}
        onOpenChange={(open) => {
          if (!open) setTarget(null)
        }}
      >
        {target ? (
          <AlertDialogContent
            title={t(`sessions.confirm.${target.which}.title`)}
            verb={t(`sessions.confirm.${target.which}.verb`)}
            target={target.which === 'one' ? target.device.name : t(`sessions.confirm.${target.which}.target`, { count: target.count })}
            consequence={t(`sessions.confirm.${target.which}.consequence`)}
            cancelLabel={t('sessions.confirm.cancel')}
            confirmLabel={t(`sessions.confirm.${target.which}.title`)}
            onConfirm={() => void signOut(target)}
          />
        ) : null}
      </AlertDialog>
    </SettingsPageFrame>
  )
}
