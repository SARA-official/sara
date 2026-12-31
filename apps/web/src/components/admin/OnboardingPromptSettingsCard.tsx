'use client'

import { useEffect, useState, type FormEvent } from 'react'
import { useTranslations } from 'next-intl'
import { Alert, Button, Field, Input, PanelCard, StateNotice, Textarea } from '@/design-system'
import { getApiBaseUrl } from '@/lib/api-config'
import { authFetch } from '@/lib/auth-utils'

import styles from './admin.module.css'

type Settings = { prompt: string; revision: number }
type Status = 'saved' | 'stale' | 'saveFailed'
const route = '/api/admin/runtime-settings/onboarding'

export function OnboardingPromptSettingsCard() {
  const t = useTranslations('settings.onboardingPrompt')
  const [settings, setSettings] = useState<Settings>()
  const [prompt, setPrompt] = useState('')
  const [reason, setReason] = useState('')
  const [reload, setReload] = useState(0)
  const [loadFailed, setLoadFailed] = useState(false)
  const [status, setStatus] = useState<Status>()
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    const request = new AbortController()
    async function read() {
      try {
        const response = await authFetch(getApiBaseUrl() + route, {
          cache: 'no-store',
          signal: request.signal,
        })
        if (!response.ok) throw new Error('ONBOARDING_PROMPT_READ_FAILED')
        const value: Settings = await response.json()
        if (request.signal.aborted) return
        setSettings(value)
        setPrompt(value.prompt)
      } catch {
        if (!request.signal.aborted) setLoadFailed(true)
      }
    }
    void read()
    return () => request.abort()
  }, [reload])

  function refresh() {
    setLoadFailed(false)
    setStatus(undefined)
    setSettings(undefined)
    setReload((attempt) => attempt + 1)
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!settings || saving) return
    setSaving(true)
    setStatus(undefined)
    try {
      const response = await authFetch(getApiBaseUrl() + route, {
        method: 'PATCH',
        body: JSON.stringify({ prompt, expected_revision: settings.revision, reason }),
      })
      if (response.status === 409) {
        setStatus('stale')
        return
      }
      if (!response.ok) throw new Error('ONBOARDING_PROMPT_SAVE_FAILED')
      const value: Settings = await response.json()
      setSettings(value)
      setPrompt(value.prompt)
      setReason('')
      setStatus('saved')
    } catch {
      setStatus('saveFailed')
    } finally {
      setSaving(false)
    }
  }

  return (
    <PanelCard
      size="lg"
      title={t('title')}
      titleId="admin-onboarding-prompt-heading"
      description={t('description')}
      aria-labelledby="admin-onboarding-prompt-heading"
    >
      {settings ? (
        <form onSubmit={save} className={styles.stack}>
          <Field label={t('prompt')}>
            <Textarea
              id="admin-onboarding-prompt"
              value={prompt}
              onChange={(event) => setPrompt(event.target.value)}
              rows={7}
              required
              disabled={saving}
            />
          </Field>
          <Field label={t('reason')}>
            <Input
              id="admin-onboarding-reason"
              value={reason}
              onChange={(event) => setReason(event.target.value)}
              minLength={3}
              maxLength={500}
              required
              disabled={saving}
            />
          </Field>
          {status && <Alert tone={status === 'saved' ? 'success' : 'warning'}>{t(status)}</Alert>}
          <div className={styles.row}>
            <Button
              type="submit"
              size="sm"
              loading={saving}
              disabled={
                status === 'stale' ||
                !prompt.trim() ||
                prompt.trim() === settings.prompt ||
                reason.trim().length < 3
              }
            >
              {t('save')}
            </Button>
            {status === 'stale' && (
              <Button type="button" variant="neutral" size="sm" onClick={refresh}>
                {t('reload')}
              </Button>
            )}
          </div>
        </form>
      ) : (
        <StateNotice
          kind={loadFailed ? 'error' : 'loading'}
          message={t(loadFailed ? 'loadFailed' : 'loading')}
          action={loadFailed ? { label: t('reload'), onAction: refresh } : undefined}
        />
      )}
    </PanelCard>
  )
}
