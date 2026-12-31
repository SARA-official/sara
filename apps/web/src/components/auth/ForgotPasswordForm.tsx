'use client'

/**
 * ForgotPasswordForm Component
 *
 * Password reset request form.
 * Sends an email with reset link.
 */

import { useState } from 'react'
import { useAuth } from '@/lib/supabase/auth-context'
import Link from 'next/link'
import { useTranslations } from 'next-intl'
import { Alert, Button, Field, Input } from '@/design-system'
import styles from './Login.module.css'

export function ForgotPasswordForm({ selfHosted = false }: { selfHosted?: boolean }) {
  const t = useTranslations('auth.forgot')
  const { resetPassword } = useAuth()

  const [email, setEmail] = useState('')
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [success, setSuccess] = useState(false)

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    setError(null)
    setLoading(true)

    try {
      await resetPassword(email)
      setSuccess(true)
    } catch (err: any) {
      console.error('Password reset error:', err)
      setError(err.message || t('failed'))
    } finally {
      setLoading(false)
    }
  }

  if (success) {
    return (
      <>
        <h2 className={styles.title}>{t('sentTitle')}</h2>
        <div className={styles.form}>
          <Alert
            tone="success"
            icon="status.success"
            description={t.rich('sentTo', {
              email,
              strong: (chunks) => <strong>{chunks}</strong>,
            })}
          />
          <p className={styles.hint}>{t('sentHint')}</p>
          <Button asChild className={styles.submit} variant="secondary" size="lg" shape="pill">
            <Link href="/login">{t('back')}</Link>
          </Button>
        </div>
      </>
    )
  }

  return (
    <>
      <h2 className={styles.title}>{t('title')}</h2>
      <p className={styles.intro}>{t('description')}</p>
      {selfHosted && (
        <p className={styles.intro}>
          {t.rich('withoutMail', { code: (chunks) => <code>{chunks}</code> })}
        </p>
      )}
      <form className={styles.form} onSubmit={handleSubmit}>
        {error && (
          <div className={styles.error}>
            <Alert tone="danger" description={error} />
          </div>
        )}

        <Field label={t('email')}>
          <Input
            id="email"
            type="email"
            size="lg"
            placeholder={t('emailPlaceholder')}
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            required
            disabled={loading}
            autoComplete="email"
          />
        </Field>

        <Button className={styles.submit} type="submit" size="lg" shape="pill" loading={loading}>
          {t('submit')}
        </Button>
      </form>
      <footer className={`${styles.footer} ${styles.evenFooter}`}>
        <span>{t('remember')}</span>
        <Link href="/login">{t('signIn')}</Link>
      </footer>
    </>
  )
}
