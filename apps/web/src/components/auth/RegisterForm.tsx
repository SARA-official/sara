'use client'

/**
 * RegisterForm Component
 *
 * User registration with email/password.
 * Includes password strength validation.
 */

import { useEffect, useState, type KeyboardEvent } from 'react'
import { useRouter, useSearchParams } from 'next/navigation'
import { useAuth } from '@/lib/supabase/auth-context'
import { getApiBaseUrl } from '@/lib/api-config'
import Link from 'next/link'
import { useLocale, useTranslations } from 'next-intl'
import { Alert, Button, Checkbox, Field, Input, SaraIcon } from '@/design-system'
import { authFetch } from '@/lib/auth-utils'
import { setActiveWorkspaceId } from '@/lib/active-workspace'
import styles from './Login.module.css'

/** Enter on a native checkbox submits its form; the Radix one swallows the key. */
function submitOnEnter(event: KeyboardEvent<HTMLButtonElement>) {
  if (event.key !== 'Enter') return
  event.currentTarget.form?.querySelector<HTMLButtonElement>('button[type="submit"]')?.click()
}

export function RegisterForm() {
  const t = useTranslations('auth.register')
  const locale = useLocale()
  const router = useRouter()
  const searchParams = useSearchParams()
  const { signUp, user } = useAuth()

  const [email, setEmail] = useState('')
  const [invitationToken, setInvitationToken] = useState('')
  const [invitedEmail, setInvitedEmail] = useState<string | null>(null)
  const [inviteLoading, setInviteLoading] = useState(false)
  const [password, setPassword] = useState('')
  const [confirmPassword, setConfirmPassword] = useState('')
  const [showPassword, setShowPassword] = useState(false)
  const [showConfirmPassword, setShowConfirmPassword] = useState(false)
  const [acceptTerms, setAcceptTerms] = useState(false)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  // Password strength indicators
  const hasMinLength = password.length >= 12
  const hasUpperCase = /[A-Z]/.test(password)
  const hasLowerCase = /[a-z]/.test(password)
  const hasNumber = /[0-9]/.test(password)
  const hasSpecial = /[^A-Za-z0-9]/.test(password)
  const isStrong = hasMinLength && hasUpperCase && hasLowerCase && hasNumber && hasSpecial
  const inviteTokenFromUrl = searchParams.get('invite')?.trim() ?? ''

  useEffect(() => {
    if (!inviteTokenFromUrl) {
      return
    }

    setInvitationToken(inviteTokenFromUrl)

    const controller = new AbortController()

    async function loadInvitation() {
      setInviteLoading(true)
      try {
        const response = await fetch(
          `${getApiBaseUrl()}/api/auth/register/invitation?token=${encodeURIComponent(inviteTokenFromUrl)}`,
          { signal: controller.signal }
        )
        const data = await response.json().catch(() => null)

        if (!response.ok || data?.status !== 'success') {
          throw new Error(data?.error || t('invalidInvitation'))
        }

        const invited = data?.invitation?.email
        if (typeof invited === 'string' && invited.trim()) {
          setInvitedEmail(invited)
          setEmail(invited)
          setError(null)
        }
      } catch (err: any) {
        if (err?.name === 'AbortError') {
          return
        }
        setInvitedEmail(null)
        setError(err?.message || t('invalidInvitation'))
      } finally {
        if (!controller.signal.aborted) {
          setInviteLoading(false)
        }
      }
    }

    void loadInvitation()

    return () => controller.abort()
  }, [inviteTokenFromUrl])

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    setError(null)

    // Validation
    if (password !== confirmPassword) {
      setError(t('mismatch'))
      return
    }

    if (!isStrong) {
      setError(t('weak'))
      return
    }

    if (!invitationToken.trim()) {
      setError(t('tokenRequired'))
      return
    }

    if (!acceptTerms) {
      setError(t('termsRequired'))
      return
    }

    setLoading(true)

    try {
      await signUp(email.trim(), password, {
        invitationToken: invitationToken.trim(),
        uiLocale: locale,
        metadata: {
          full_name: email.split('@')[0],
        },
      })

      // Redirect to login page with success message
      router.push('/login?registered=true')
    } catch (err: any) {
      console.error('Registration error:', err)
      setError(err.message || t('failed'))
    } finally {
      setLoading(false)
    }
  }

  const acceptForExistingAccount = async () => {
    if (!user || !invitationToken.trim()) return
    setLoading(true)
    setError(null)
    try {
      const response = await authFetch(`${getApiBaseUrl()}/api/auth/register/invitation/accept`, {
        method: 'POST',
        cache: 'no-store',
        body: JSON.stringify({ invitation_token: invitationToken.trim() }),
      })
      const payload = await response.json().catch(() => null)
      if (!response.ok) throw new Error(payload?.error || t('acceptFailed'))
      if (typeof payload?.tenant?.id === 'string') {
        setActiveWorkspaceId(user.id, payload.tenant.id)
      }
      router.push('/')
      router.refresh()
    } catch (acceptError) {
      setError(acceptError instanceof Error ? acceptError.message : t('acceptFailed'))
    } finally {
      setLoading(false)
    }
  }

  const passwordRules = [
    { met: hasMinLength, label: t('minLength') },
    { met: hasUpperCase, label: t('upperCase') },
    { met: hasLowerCase, label: t('lowerCase') },
    { met: hasNumber, label: t('number') },
    { met: hasSpecial, label: t('special') },
  ]

  return (
    <>
      <h2 className={styles.title}>{t('title')}</h2>
      <p className={styles.intro}>{t('description')}</p>
      {user && invitationToken.trim() ? (
        <div className={styles.form}>
          {error ? (
            <div className={styles.error}>
              <Alert tone="danger" description={error} />
            </div>
          ) : null}
          <p>{t('signedInAs', { email: user.email ?? '' })}</p>
          <Button
            className={styles.submit}
            size="lg"
            shape="pill"
            loading={loading}
            disabled={inviteLoading}
            onClick={() => void acceptForExistingAccount()}
          >
            {t('acceptInvitation')}
          </Button>
        </div>
      ) : (
        /* `method="post"`: before hydration a submit is native, and a GET would put the
           password and the one-time code into the URL and every access log on the way. */
        <form method="post" className={styles.form} onSubmit={handleSubmit}>
          {error && (
            <div className={styles.error}>
              <Alert tone="danger" description={error} />
            </div>
          )}

          <div className={styles.fields}>
            <Field
              label={t('email')}
              description={
                inviteLoading
                  ? t('checkingInvitation')
                  : invitedEmail
                    ? t('invitationFor', { email: invitedEmail })
                    : undefined
              }
            >
              <Input
                id="email"
                name="email"
                type="email"
                size="lg"
                placeholder={t('emailPlaceholder')}
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                required
                disabled={loading || inviteLoading || Boolean(invitedEmail)}
                autoComplete="email"
              />
            </Field>

            <Field label={t('token')}>
              <Input
                id="invitation-token"
                name="invitation-token"
                type="text"
                size="lg"
                placeholder={t('tokenPlaceholder')}
                value={invitationToken}
                onChange={(e) => {
                  setInvitationToken(e.target.value)
                  setInvitedEmail(null)
                }}
                required
                disabled={loading || inviteLoading}
                autoComplete="one-time-code"
              />
            </Field>

            <Field label={t('password')}>
              <Input
                id="password"
                type={showPassword ? 'text' : 'password'}
                size="lg"
                placeholder={t('passwordPlaceholder')}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                required
                disabled={loading}
                autoComplete="new-password"
                trailingAction={
                  <Button
                    size="md"
                    variant="ghost"
                    iconOnly
                    icon={showPassword ? 'action.hideContext' : 'action.showContext'}
                    aria-label={showPassword ? t('hidePassword') : t('showPassword')}
                    disabled={loading}
                    onClick={() => setShowPassword(!showPassword)}
                  />
                }
              />
            </Field>
            {password && (
              <ul className={styles.rules}>
                {passwordRules.map((rule) => (
                  <li key={rule.label} data-met={rule.met || undefined}>
                    <SaraIcon
                      name={rule.met ? 'action.approve' : 'action.close'}
                      size="xs"
                      decorative
                    />
                    {rule.label}
                  </li>
                ))}
              </ul>
            )}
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
                disabled={loading}
                autoComplete="new-password"
                trailingAction={
                  <Button
                    size="md"
                    variant="ghost"
                    iconOnly
                    icon={showConfirmPassword ? 'action.hideContext' : 'action.showContext'}
                    aria-label={showConfirmPassword ? t('hidePassword') : t('showPassword')}
                    disabled={loading}
                    onClick={() => setShowConfirmPassword(!showConfirmPassword)}
                  />
                }
              />
            </Field>
          </div>

          <div className={styles.terms}>
            <Checkbox
              id="terms"
              checked={acceptTerms}
              onCheckedChange={(checked) => setAcceptTerms(checked === true)}
              disabled={loading}
              required
              onKeyDown={submitOnEnter}
            />
            <label htmlFor="terms" className={styles.termsText}>
              {t.rich('terms', { link: (chunks) => <Link href="/terms">{chunks}</Link> })}
            </label>
          </div>

          <Button
            type="submit"
            size="lg"
            shape="pill"
            loading={loading}
            disabled={inviteLoading || !isStrong || !acceptTerms || !invitationToken.trim()}
          >
            {t('submit')}
          </Button>
        </form>
      )}
      {!(user && invitationToken.trim()) && (
        <footer className={`${styles.footer} ${styles.evenFooter}`}>
          <span>{t('haveAccount')}</span>
          <Link
            href={`/login?returnUrl=${encodeURIComponent(`/register?invite=${invitationToken}`)}`}
          >
            {t('signIn')}
          </Link>
        </footer>
      )}
    </>
  )
}
