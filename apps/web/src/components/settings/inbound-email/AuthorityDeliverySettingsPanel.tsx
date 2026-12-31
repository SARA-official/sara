'use client'

import { useEffect, useRef, useState } from 'react'
import { useTranslations } from 'next-intl'
import { z } from 'zod'

import { Button, Field, Skeleton, Textarea } from '@/design-system'
import { SettingsGroup } from '@/components/settings/shared/SettingsControls'
import { toast } from '@/lib/toast'
import {
  getAuthorityDeliverySettings,
  InboundEmailRequestError,
  isForbidden,
  updateAuthorityDeliverySettings,
  type AuthorityDeliverySettings,
} from '@/lib/api/settings-inbound-email'

import styles from './AuthorityDeliverySettingsPanel.module.css'

const senderSchema = z.string().email()

/** The editable list is resolved by Core; loading this view never writes a setting. */
export function AuthorityDeliverySettingsPanel() {
  const t = useTranslations('settings.inboundEmail.authorityDelivery')
  const [settings, setSettings] = useState<AuthorityDeliverySettings | null>(null)
  const [draft, setDraft] = useState('')
  const [saving, setSaving] = useState(false)
  const [forbidden, setForbidden] = useState(false)
  const [reload, setReload] = useState(0)
  const inFlight = useRef(false)

  useEffect(() => {
    const controller = new AbortController()
    void getAuthorityDeliverySettings({ signal: controller.signal })
      .then((value) => {
        if (controller.signal.aborted) return
        setSettings(value)
        setDraft(value.senders.join('\n'))
        setForbidden(false)
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return
        setForbidden(isForbidden(error))
        toast({
          title: t('loadFailed'),
          variant: 'destructive',
          action: (
            <Button variant="secondary" onClick={() => setReload((value) => value + 1)}>
              {t('reload')}
            </Button>
          ),
        })
      })
    return () => controller.abort()
  }, [reload, t])

  async function save() {
    if (!settings || inFlight.current || forbidden) return
    const senders = [
      ...new Set(
        draft
          .split(/\r?\n/u)
          .map((value) => value.trim().toLowerCase())
          .filter(Boolean)
      ),
    ]
    if (senders.some((sender) => !senderSchema.safeParse(sender).success)) {
      toast({ title: t('invalid'), variant: 'destructive' })
      return
    }
    inFlight.current = true
    setSaving(true)
    try {
      const value = await updateAuthorityDeliverySettings({
        senders,
        expected_revision: settings.revision,
      })
      setSettings(value)
      setDraft(value.senders.join('\n'))
      toast({ title: t('saved'), variant: 'confirmation' })
    } catch (error) {
      setForbidden(isForbidden(error))
      if (error instanceof InboundEmailRequestError && error.status === 409) {
        try {
          // Keep the user's draft; a second explicit save uses the current revision.
          setSettings(await getAuthorityDeliverySettings())
          toast({ title: t('stale'), variant: 'destructive' })
        } catch {
          toast({ title: t('saveFailed'), variant: 'destructive' })
        }
      } else {
        toast({ title: t('saveFailed'), variant: 'destructive' })
      }
    } finally {
      inFlight.current = false
      setSaving(false)
    }
  }

  const unchanged = settings !== null && draft === settings.senders.join('\n')
  return (
    <SettingsGroup
        padded
        title={t('heading')}
        description={t('description')}
        data-mail-settings-reference
        aria-busy={settings === null}
        wrapDescription
      >
      <form
        className={styles.form}
        onSubmit={(event) => {
          event.preventDefault()
          void save()
        }}
      >
        <div className={styles.field}>
          <Field label={t('senders')} description={t('senderHint')}>
            <Textarea
              rows={5}
              value={draft}
              disabled={settings === null || saving || forbidden}
              onChange={(event) => setDraft(event.target.value)}
              autoCapitalize="none"
              spellCheck={false}
            />
          </Field>
          {settings === null ? <Skeleton className={styles.loading} /> : null}
        </div>
        <div className={styles.actions}>
          <Button
            type="submit"
            size="sm"
            loading={saving}
            disabled={settings === null || unchanged || forbidden}
          >
            {t('save')}
          </Button>
        </div>
      </form>
    </SettingsGroup>
  )
}
