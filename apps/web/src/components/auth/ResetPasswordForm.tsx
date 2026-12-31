'use client'

/**
 * ResetPasswordForm Component
 *
 * New password form after clicking reset link.
 * Updates password with the token from the URL.
 */

import { useEffect, useState } from 'react'
import { useRouter } from 'next/navigation'
import Link from 'next/link'
import { useTranslations } from 'next-intl'
import { Alert, Button, Field, Input, StateNotice } from '@/design-system'
import styles from './Login.module.css'

/** Auth marks a session that began with a recovery link, and the mark stays in every later access token. */
function beganWithRecoveryLink(session: { access_token?: string } | null): boolean {
  try {
    const part = session?.access_token?.split('.')[1] ?? ''
    const claims = JSON.parse(atob(part.replace(/-/g, '+').replace(/_/g, '/'))) as { amr?: unknown }
    return Array.isArray(claims.amr) && claims.amr.some(entry => (entry as { method?: unknown } | null)?.method === 'recovery')
  } catch {
    return false
  }
}

export function ResetPasswordForm() {
  const t = useTranslations('auth.reset')
  const router = useRouter()

  const [password, setPassword] = useState('')
  const [confirmPassword, setConfirmPassword] = useState('')
  const [showPassword, setShowPassword] = useState(false)
  const [showConfirmPassword, setShowConfirmPassword] = useState(false)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [success, setSuccess] = useState(false)
  const [sessionState, setSessionState] = useState<'loading' | 'ready' | 'error'>('loading')

  useEffect(() => {
    let active = true

    const initializeRecoverySession = async () => {
      try {
        const hash = new URLSearchParams(window.location.hash.replace(/^#/, ''))
        const search = new URLSearchParams(window.location.search)
        // A used or expired link comes back with an error instead of a code. It must not open the form for
        // whoever else is signed in in this browser.
        if ([hash, search].some(params => params.has('error') || params.has('error_code'))) {
          throw new Error('The recovery link was refused.')
        }
        // An empty code is no code: nothing would be redeemed, and the form would open for whoever is signed in.
        const cameWithCode = Boolean(search.get('code'))
        const { getSupabaseClient } = await import('@/lib/supabase/client')
        const supabase = getSupabaseClient()
        const accessToken = hash.get('access_token')
        const refreshToken = hash.get('refresh_token')

        let session = null
        if (accessToken && refreshToken) {
          const result = await supabase.auth.setSession({
            access_token: accessToken,
            refresh_token: refreshToken,
          })
          if (result.error) throw result.error
          session = result.data.session
        } else {
          // The library redeems the code of the link itself while it starts, and takes it out of the address
          // when that worked. A code that is still there was not accepted by it.
          const result = await supabase.auth.getSession()
          if (result.error) throw result.error
          session = result.data.session
          const code = new URLSearchParams(window.location.search).get('code')
          if (code) {
            const exchanged = await supabase.auth.exchangeCodeForSession(code)
            if (exchanged.error) throw exchanged.error
            session = exchanged.data.session
          } else if (!cameWithCode && !beganWithRecoveryLink(session)) {
            // Nobody came here through a link. A sign-in alone does not open this form.
            if (active) router.replace('/forgot-password')
            return
          }
        }

        window.history.replaceState(null, document.title, window.location.pathname)
        if (!session) throw new Error('Recovery session is missing or expired.')
        if (active) setSessionState('ready')
      } catch {
        // Still refused after a reload.
        window.history.replaceState(null, document.title, `${window.location.pathname}?error=link`)
        if (active) {
          setSessionState('error')
        }
      }
    }

    void initializeRecoverySession()
    return () => {
      active = false
    }
  }, [router])

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    setError(null)

    if (password !== confirmPassword) {
      setError(t('mismatch'))
      return
    }

    if (password.length < 8) {
      setError(t('tooShort'))
      return
    }

    setLoading(true)

    try {
      const { getSupabaseClient } = await import('@/lib/supabase/client')
      const supabase = getSupabaseClient()

      const { error } = await supabase.auth.updateUser({
        password: password,
      })

      if (error) throw error

      await supabase.auth.signOut({ scope: 'local' })
      setSuccess(true)
      setTimeout(() => {
        router.push('/login?reset=true')
      }, 2000)
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : t('failed'))
    } finally {
      setLoading(false)
    }
  }

  if (success) {
    return (
      <>
        <h2 className={styles.title}>{t('doneTitle')}</h2>
        <div className={styles.form}>
          <Alert tone="success" icon="status.success" description={t('doneText')} />
        </div>
      </>
    )
  }

  const blocked = loading || sessionState !== 'ready'
  const visibleError = error ?? (sessionState === 'error' ? t('invalidLink') : null)

  return (
    <>
      <h2 className={styles.title}>{t('title')}</h2>
      <p className={styles.intro}>{t('description')}</p>
      {/* `method="post"`: before hydration a submit is native, and a GET would put the new
          password into the URL and every access log on the way. */}
      <form method="post" className={styles.form} onSubmit={handleSubmit}>
        {visibleError && (
          <div className={styles.error}>
            <Alert tone="danger" description={visibleError} />
            {sessionState === 'error' && <p className={styles.intro}><Link href="/forgot-password">{t('requestNew')}</Link></p>}
          </div>
        )}

        {sessionState === 'loading' && (
          <div className={styles.error}>
            <StateNotice kind="loading" message={t('preparing')} />
          </div>
        )}

        <div className={styles.fields}>
          <Field label={t('password')}>
            <Input
              id="password"
              type={showPassword ? 'text' : 'password'}
              size="lg"
              placeholder={t('passwordPlaceholder')}
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              required
              disabled={blocked}
              autoComplete="new-password"
              minLength={8}
              trailingAction={
                <Button
                  size="md"
                  variant="ghost"
                  iconOnly
                  icon={showPassword ? 'action.hideContext' : 'action.showContext'}
                  aria-label={showPassword ? t('hidePassword') : t('showPassword')}
                  disabled={blocked}
                  onClick={() => setShowPassword(!showPassword)}
                />
              }
            />
          </Field>
          <Field
            label={t('confirmPassword')}
            error={confirmPassword && password !== confirmPassword ? t('mismatch') : undefined}
          >
            <Input
              id="confirm-password"
              type={showConfirmPassword ? 'text' : 'password'}
              size="lg"
              placeholder={t('confirmPasswordPlaceholder')}
              value={confirmPassword}
              onChange={(e) => setConfirmPassword(e.target.value)}
              required
              disabled={blocked}
              autoComplete="new-password"
              trailingAction={
                <Button
                  size="md"
                  variant="ghost"
                  iconOnly
                  icon={showConfirmPassword ? 'action.hideContext' : 'action.showContext'}
                  aria-label={showConfirmPassword ? t('hidePassword') : t('showPassword')}
                  disabled={blocked}
                  onClick={() => setShowConfirmPassword(!showConfirmPassword)}
                />
              }
            />
          </Field>
        </div>

        <Button
          className={styles.submit}
          type="submit"
          size="lg"
          shape="pill"
          loading={loading}
          disabled={blocked || password !== confirmPassword || password.length < 8}
        >
          {t('submit')}
        </Button>
      </form>
      <footer className={`${styles.footer} ${styles.evenFooter}`}>
        <Link href="/login">{t('back')}</Link>
      </footer>
    </>
  )
}
