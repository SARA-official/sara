'use client'

import { useEffect, useState } from 'react'
import { useTranslations } from 'next-intl'
import { Alert, Button, Skeleton } from '@/design-system'
import { isWorkspaceAdminTenant } from '@/components/settings/settings-route-policy'
import { getCurrentTenant } from '@/lib/api/current-tenant'
import { getMailVoiceSettings, updateMailVoiceSettings, type MailVoiceSettings } from '@/lib/api/mail-compose'
import styles from './processes.module.css'

/** Writing rules SARA drew from corrections in the chat. They apply once somebody confirms them. */
export function MailVoiceRuleProposals({ onChanged }: { onChanged?: () => void }) {
  const t = useTranslations('settings.processesPage.mailComposeModel')
  const [voice, setVoice] = useState<MailVoiceSettings | null>(null)
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  async function load() {
    setLoading(true)
    setError(null)
    try {
      setVoice(isWorkspaceAdminTenant(await getCurrentTenant()) ? await getMailVoiceSettings() : null)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t('ruleFailed'))
    } finally {
      setLoading(false)
    }
  }
  useEffect(() => { void load() }, [])

  async function resolveRule(rule: string, action: 'accept' | 'dismiss') {
    if (!voice || saving) return
    setSaving(true)
    setError(null)
    try {
      setVoice(await updateMailVoiceSettings({ expected_revision: voice.revision, rule_proposal: { rule, action } }))
      onChanged?.()
    } catch {
      setError(t('ruleFailed'))
    } finally {
      setSaving(false)
    }
  }

  if (loading) return <div className={styles.form} role="status" aria-busy="true" aria-label={t('loading')}><Skeleton /></div>
  if (!voice && !error) return null
  return (
    <section aria-label={t('ruleProposals')} className={styles.stack}>
      <h4 className={styles.subheading}>{t('ruleProposals')}</h4>
      <p className={styles.text}>{t('ruleHint')}</p>
      {error ? (
        <Alert tone="danger" density="compact" icon="status.error">
          <div className={styles.inline}>
            <span>{error}</span>
            <Button variant="neutral" size="xs" hitArea="always" onClick={() => void load()}>{t('retry')}</Button>
          </div>
        </Alert>
      ) : null}
      {voice?.pending_rules?.length ? voice.pending_rules.map((rule) => (
        <div key={rule} className={styles.stack}>
          <p className={styles.fieldValue}>{rule}</p>
          <div className={styles.actionRow}>
            <Button size="xs" hitArea="always" disabled={saving} onClick={() => void resolveRule(rule, 'accept')}>
              {t('ruleAccept')}
            </Button>
            <Button size="xs" variant="neutral" hitArea="always" disabled={saving} onClick={() => void resolveRule(rule, 'dismiss')}>
              {t('ruleDismiss')}
            </Button>
          </div>
        </div>
      )) : <p className={styles.editorNotice}>{t('ruleEmpty')}</p>}
    </section>
  )
}
