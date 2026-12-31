'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslations } from 'next-intl'
import { Card, Skeleton, Switch } from '@/design-system'
import { ACTIVE_WORKSPACE_CHANGE_EVENT } from '@/lib/active-workspace'
import { getApiBaseUrl } from '@/lib/api-config'
import { authFetch } from '@/lib/auth-utils'
import { useAuth } from '@/lib/supabase/auth-context'
import { toast } from '@/lib/toast'
import styles from '../AiSettings.module.css'

interface ContactCreationSettings {
  enabled: boolean
  revision: number | null
  editable: boolean
  source: 'tenant_override' | 'platform_default' | 'product_default'
}

class ContactCreationRequestError extends Error {
  constructor(readonly status: number) {
    super('Contact creation settings request failed')
  }
}

async function requestSettings(options: RequestInit): Promise<ContactCreationSettings> {
  const response = await authFetch(`${getApiBaseUrl()}/api/settings/contact-creation`, {
    ...options,
    cache: 'no-store',
  })
  if (!response.ok) throw new ContactCreationRequestError(response.status)
  const payload: unknown = await response.json()
  if (!payload || typeof payload !== 'object' || Array.isArray(payload))
    throw new Error('Invalid contact creation settings response')
  const value = payload as Record<string, unknown>
  if (
    typeof value.enabled !== 'boolean' ||
    typeof value.editable !== 'boolean' ||
    !(
      value.revision === null ||
      (typeof value.revision === 'number' &&
        Number.isSafeInteger(value.revision) &&
        value.revision >= 0)
    ) ||
    !['tenant_override', 'platform_default', 'product_default'].includes(String(value.source))
  )
    throw new Error('Invalid contact creation settings response')
  return {
    enabled: value.enabled,
    editable: value.editable,
    revision: value.revision as number | null,
    source: value.source as ContactCreationSettings['source'],
  }
}

export function ContactAutoCreationSettingsPanel() {
  const t = useTranslations('settings.semanticMemoryPresentation')
  const { user, loading: authLoading } = useAuth()
  const userId = user?.id
  const [settings, setSettings] = useState<ContactCreationSettings | null>(null)
  const [saving, setSaving] = useState(false)
  const [loading, setLoading] = useState(true)
  const generation = useRef(0)
  const loadedGeneration = useRef<number | null>(null)
  const request = useRef<AbortController | null>(null)
  const saveInFlight = useRef(false)

  const load = useCallback(async () => {
    const current = ++generation.current
    loadedGeneration.current = null
    request.current?.abort()
    const controller = new AbortController()
    request.current = controller
    saveInFlight.current = false
    setSettings(null)
    setSaving(false)
    setLoading(true)
    try {
      const fresh = await requestSettings({ signal: controller.signal })
      if (generation.current === current && !controller.signal.aborted) {
        loadedGeneration.current = current
        setSettings(fresh)
      }
    } catch {
      if (generation.current === current && !controller.signal.aborted)
        toast.error({ title: t('contactAutoCreation.loadFailed') })
    } finally {
      if (generation.current === current) setLoading(false)
    }
  }, [t])

  useEffect(() => {
    if (!authLoading && userId) void load()
    else {
      loadedGeneration.current = null
      setSettings(null)
      setLoading(authLoading)
    }
    const scopeChanged = () => {
      if (!authLoading && userId) void load()
    }
    window.addEventListener(ACTIVE_WORKSPACE_CHANGE_EVENT, scopeChanged)
    return () => {
      generation.current++
      loadedGeneration.current = null
      request.current?.abort()
      window.removeEventListener(ACTIVE_WORKSPACE_CHANGE_EVENT, scopeChanged)
    }
  }, [authLoading, userId, load])

  const save = async (enabled: boolean) => {
    if (
      !settings?.editable ||
      authLoading ||
      !userId ||
      loadedGeneration.current !== generation.current ||
      saveInFlight.current ||
      enabled === settings.enabled ||
      !request.current
    )
      return
    const current = generation.current
    const controller = request.current
    saveInFlight.current = true
    setSaving(true)
    try {
      const fresh = await requestSettings({
        method: 'PUT',
        signal: controller.signal,
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': crypto.randomUUID() },
        body: JSON.stringify({ enabled, expectedRevision: settings.revision }),
      })
      if (generation.current === current && !controller.signal.aborted) {
        setSettings(fresh)
        toast.confirmation({ title: t('contactAutoCreation.saved') })
      }
    } catch (error) {
      if (generation.current !== current || controller.signal.aborted) return
      if (error instanceof ContactCreationRequestError && error.status === 409)
        toast.warning({ title: t('contactAutoCreation.changedElsewhere') })
      else toast.error({ title: t('contactAutoCreation.saveFailed') })
      // Re-read after a conflict or an ambiguous failed save; never retry a write with a new revision.
      await load()
    } finally {
      if (generation.current === current) {
        saveInFlight.current = false
        setSaving(false)
      }
    }
  }

  return (
    <Card
      role="group"
      aria-labelledby="contact-auto-creation-label"
      aria-busy={loading || saving}
    >
      <div className={styles.toggle}>
        <div className={styles.lines}>
          <label
            id="contact-auto-creation-label"
            htmlFor="contact-auto-creation"
            className={styles.name}
          >
            {t('contactAutoCreation.label')}
          </label>
          <p id="contact-auto-creation-description" className={styles.help}>
            {t('contactAutoCreation.description')}
          </p>
        </div>
        <div className={styles.switchSlot}>
          {!settings ? (
            <Skeleton size="sm" />
          ) : (
            <Switch
              flush
              id="contact-auto-creation"
              aria-labelledby="contact-auto-creation-label"
              aria-describedby="contact-auto-creation-description"
              checked={settings.enabled}
              disabled={!settings.editable || authLoading || !userId}
              loading={saving}
              onCheckedChange={(enabled) => void save(enabled)}
            />
          )}
        </div>
      </div>
    </Card>
  )
}
