'use client'

import { useEffect, useRef, useState, useSyncExternalStore, type FormEvent } from 'react'
import Link from 'next/link'
import { useSearchParams } from 'next/navigation'
import { useTranslations } from 'next-intl'
import { Alert, Avatar, Button, Input, Label } from '@/design-system'
import { useAuth } from '@/lib/supabase/auth-context'
import { authFetch } from '@/lib/auth-utils'
import { getApiBaseUrl } from '@/lib/api-config'
import { runWithRequestDeadline } from '@/lib/api/request-deadline'
import {
  readWelcomeAccess,
  resolveWelcomeLoginDestination,
} from '@/features/onboarding/entry-routing'
import { LoginFormSkeleton } from './LoginFormSkeleton'
import styles from './Login.module.css'

function subscribeToHash(update: () => void) {
  window.addEventListener('hashchange', update)
  return () => window.removeEventListener('hashchange', update)
}

function Account({ user }: { user: NonNullable<ReturnType<typeof useAuth>['user']> }) {
  const t = useTranslations('auth.login')
  const [profile, setProfile] = useState<{ name?: string; image?: string }>({})
  useEffect(() => {
    const controller = new AbortController()
    void authFetch(`${getApiBaseUrl()}/api/user/profile`, {
      signal: controller.signal,
      cache: 'no-store',
    })
      .then(async (response) => {
        if (!response.ok) return
        const { data } = await response.json()
        if (!controller.signal.aborted) {
          setProfile({ name: data?.display_name || data?.full_name, image: data?.avatar_url })
        }
      })
      .catch(() => undefined)
    return () => controller.abort()
  }, [user.id])

  const name =
    [profile.name, user.user_metadata?.full_name, user.user_metadata?.name].find(
      (value) => typeof value === 'string' && value.trim()
    ) ||
    user.email?.split('@')[0] ||
    t('account')
  return (
    <div className={styles.account}>
      <Avatar
        size="lg"
        variant="ghost"
        decorative
        name={name}
        src={profile.image || user.user_metadata?.avatar_url}
      />
      <div>
        <strong>{name}</strong>
        <p>{user.email}</p>
      </div>
    </div>
  )
}

export function LoginForm({ registrationOpen = true }: { registrationOpen?: boolean }) {
  const t = useTranslations('auth.login')
  const searchParams = useSearchParams()
  const { signIn, user, loading } = useAuth()
  const switching = useSyncExternalStore(
    subscribeToHash,
    () => location.hash === '#login',
    () => false
  )
  const [showPassword, setShowPassword] = useState(false)
  const [pending, setPending] = useState<'credentials' | 'continue' | null>(null)
  const [error, setError] = useState<string | null>(null)
  const title = useRef<HTMLHeadingElement>(null)
  const selecting = !!user && !switching && pending !== 'credentials'

  useEffect(() => {
    function resetForm() {
      setError(null)
      setShowPassword(false)
      requestAnimationFrame(() => title.current?.focus())
    }
    window.addEventListener('hashchange', resetForm)
    return () => window.removeEventListener('hashchange', resetForm)
  }, [])

  async function enter(event?: FormEvent<HTMLFormElement>) {
    event?.preventDefault()
    if (pending) return
    setError(null)
    setPending(event ? 'credentials' : 'continue')
    try {
      if (event) {
        const form = new FormData(event.currentTarget)
        await runWithRequestDeadline({ timeoutMessage: 'LOGIN_TIMEOUT' }, ({ guard }) =>
          guard(signIn(String(form.get('email')).trim(), String(form.get('password'))))
        )
      }
      // Resolve the workspace and onboarding with the active identity before entering the app.
      await runWithRequestDeadline(
        { timeoutMessage: 'Workspace bootstrap timed out.' },
        ({ signal, guard }) => guard(authFetch('/api/me', { cache: 'no-store', signal }))
      ).catch(() => undefined)
      const access = await runWithRequestDeadline(
        { timeoutMessage: 'Welcome lookup timed out.' },
        ({ signal, guard }) => guard(readWelcomeAccess(signal))
      ).catch(() => null)
      const target = resolveWelcomeLoginDestination(access, searchParams.get('returnUrl') || '/')
      // A fresh document discards cached workspace and account data after a switch.
      window.location.replace(window.location.origin + target)
    } catch (error) {
      setError(
        error instanceof Error && error.message === 'LOGIN_TIMEOUT'
          ? t('timeoutError')
          : t('unknownError')
      )
      setPending(null)
    }
  }

  if (loading && !pending && !error) return <LoginFormSkeleton label={t('loadingForm')} />

  return (
    <>
      <h2 className={styles.title} ref={title} tabIndex={-1}>
        {selecting ? t('signedIn') : t('signIn')}
      </h2>
      {selecting ? (
        <>
          <Account user={user} key={user.id} />
          {error && (
            <div className={styles.error}>
              <Alert tone="danger" description={error} />
            </div>
          )}
          <div className={styles.actions}>
            <Button
              type="button"
              size="lg"
              shape="pill"
              loading={!!pending}
              onClick={() => void enter()}
            >
              {t('home')}
            </Button>
            {!pending && <a href="#login">{t('switchAccount')}</a>}
          </div>
        </>
      ) : (
        <>
          <p className={styles.intro}>{t('description')}</p>
          <form method="post" className={styles.form} onSubmit={enter}>
            {!error && searchParams.get('registered') === 'true' && (
              <div className={styles.error}>
                <Alert tone="success" description={t('registered')} />
              </div>
            )}
            {error && (
              <div className={styles.error}>
                <Alert tone="danger" description={error} />
              </div>
            )}
            <div className={styles.field}>
              <Label htmlFor="email">{t('email')}</Label>
              <Input
                id="email"
                name="email"
                type="email"
                size="lg"
                autoComplete="username"
                autoCapitalize="none"
                spellCheck={false}
                placeholder={t('emailPlaceholder')}
                required
                disabled={!!pending}
              />
            </div>
            <div className={styles.field}>
              <Label htmlFor="password">{t('password')}</Label>
              <Input
                id="password"
                name="password"
                type={showPassword ? 'text' : 'password'}
                size="lg"
                placeholder={t('passwordPlaceholder')}
                autoComplete="current-password"
                required
                minLength={8}
                disabled={!!pending}
                trailingAction={
                  <Button
                    type="button"
                    size="md"
                    variant="ghost"
                    iconOnly
                    icon={showPassword ? 'action.hideContext' : 'action.showContext'}
                    aria-label={showPassword ? t('hidePassword') : t('showPassword')}
                    aria-controls="password"
                    disabled={!!pending}
                    onClick={() => setShowPassword((visible) => !visible)}
                  />
                }
              />
            </div>
            <Link className={styles.forgot} href="/forgot-password">
              {t('forgotPassword')}
            </Link>
            <Button
              type="submit"
              size="lg"
              shape="pill"
              data-testid="login-submit"
              loading={!!pending}
            >
              {t('signIn')}
            </Button>
            <p className={styles.hint} role="status">
              {pending ? t('signingIn') : t('staySignedInHint')}
            </p>
          </form>
          {user && !pending && (
            <a className={styles.back} href="#session">
              {t('back')}
            </a>
          )}
          {registrationOpen && (
            <footer className={styles.footer}>
              <span>{t('noAccount')}</span>
              <Link href="/register">{t('signUp')}</Link>
            </footer>
          )}
        </>
      )}
    </>
  )
}
