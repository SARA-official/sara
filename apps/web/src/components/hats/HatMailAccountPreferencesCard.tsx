'use client'

import { useEffect, useId, useMemo, useState } from 'react'

import {
  Alert,
  AlertDescription,
  AlertTitle,
  Badge,
  Button,
  Label,
  PanelCard,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Separator,
  Skeleton,
  StateNotice,
  Switch,
} from '@/design-system'
import styles from './hats.module.css'
import { getAuthHeaders } from '@/lib/auth-utils'
import { STAMP, formatDisplayStamp } from '@/i18n/formats'

type MailPreferenceAccount = {
  id: string
  provider: 'google' | 'microsoft' | 'imap'
  label: string | null
  email: string | null
  status: string
  is_primary: boolean
  is_provider_primary: boolean
}

type MailPreferenceResponse = {
  preference: {
    prefer_provider_primary: boolean
    preferred_integration_account_id: string | null
    updated_at: string | null
  }
  effective_account_id: string | null
  available_accounts: MailPreferenceAccount[]
  provider_primaries: Array<{
    provider: 'google' | 'microsoft' | 'imap'
    primary_account_id: string | null
    primary_account_email: string | null
  }>
}

function providerLabel(provider: MailPreferenceAccount['provider']) {
  if (provider === 'google') return 'Google'
  if (provider === 'microsoft') return 'Microsoft'
  return 'IMAP'
}

export function HatMailAccountPreferencesCard({ hatId }: { hatId: string }) {
  const switchId = useId()
  const overrideHintId = useId()
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [data, setData] = useState<MailPreferenceResponse | null>(null)
  const [preferProviderPrimary, setPreferProviderPrimary] = useState(true)
  const [preferredAccountId, setPreferredAccountId] = useState<string>('')

  const selectedAccount = useMemo(
    () => data?.available_accounts.find((account) => account.id === preferredAccountId) || null,
    [data, preferredAccountId]
  )

  const load = async () => {
    setLoading(true)
    setError(null)
    try {
      const headers = await getAuthHeaders()
      const response = await fetch(`/api/hats/${hatId}/mail-preferences`, {
        headers,
        cache: 'no-store',
      })
      if (!response.ok) {
        const payload = await response.text().catch(() => response.statusText)
        throw new Error(payload || 'Failed to load hat mail preferences')
      }
      const payload = (await response.json()) as MailPreferenceResponse
      setData(payload)
      setPreferProviderPrimary(payload.preference.prefer_provider_primary)
      setPreferredAccountId(payload.preference.preferred_integration_account_id || '')
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load hat mail preferences')
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    void load()
  }, [hatId])

  const save = async () => {
    setSaving(true)
    setError(null)
    try {
      const headers = await getAuthHeaders()
      const response = await fetch(`/api/hats/${hatId}/mail-preferences`, {
        method: 'PATCH',
        headers,
        body: JSON.stringify({
          prefer_provider_primary: preferProviderPrimary,
          preferred_integration_account_id: preferProviderPrimary
            ? null
            : preferredAccountId || null,
        }),
      })
      if (!response.ok) {
        const payload = await response.text().catch(() => response.statusText)
        throw new Error(payload || 'Failed to save hat mail preferences')
      }
      await load()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save hat mail preferences')
    } finally {
      setSaving(false)
    }
  }

  return (
    <PanelCard
      as="h4"
      icon="entity.email"
      title="Mail Account Defaults"
      description="Choose which mailbox this Hat should prefer for onboarding, mailbox discovery, and other mail-aware flows. By default, the Hat falls back to the provider primary account."
    >
      {loading ? (
        <div className="space-y-3" aria-busy="true">
          <Skeleton size="xs" className="w-1/2" />
          <Skeleton size="md" />
          <Skeleton size="md" />
        </div>
      ) : (
        <>
          <div className={styles.settingRow}>
            <div className="space-y-1">
              <Label htmlFor={switchId}>Use provider primary account</Label>
              <p className={styles.quiet}>
                Recommended. The Hat will inherit the active primary mailbox from Google, Microsoft,
                or IMAP unless you override it below.
              </p>
            </div>
            <Switch
              flush
              id={switchId}
              checked={preferProviderPrimary}
              onCheckedChange={setPreferProviderPrimary}
              disabled={saving || loading}
            />
          </div>

          <div className="grid gap-1">
            <Label>Preferred mailbox override</Label>
            <Select
              value={preferredAccountId || '__none__'}
              onValueChange={(value) => setPreferredAccountId(value === '__none__' ? '' : value)}
              disabled={preferProviderPrimary || saving || loading}
            >
              <SelectTrigger
                fill
                aria-label="Preferred mailbox override"
                aria-describedby={overrideHintId}
              >
                <SelectValue placeholder="Select a mailbox for this Hat" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="__none__">No explicit override</SelectItem>
                {(data?.available_accounts || []).map((account) => (
                  <SelectItem key={account.id} value={account.id}>
                    {`${providerLabel(account.provider)} · ${account.email || account.label || 'Mailbox'}`}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <p id={overrideHintId} className={styles.quiet}>
              Use this when one Hat should default to a different mailbox than the provider primary.
            </p>
          </div>

          {selectedAccount ? (
            <Alert tone="success" icon="status.success">
              <AlertTitle>
                Effective override: {selectedAccount.email || selectedAccount.label || 'Mailbox'}
              </AlertTitle>
              <AlertDescription>
                {providerLabel(selectedAccount.provider)} · status {selectedAccount.status}
              </AlertDescription>
            </Alert>
          ) : null}

          <div className="space-y-2">
            <h5 className={styles.factsTitle}>Provider primaries</h5>
            {(data?.provider_primaries || []).length === 0 ? (
              <StateNotice kind="empty" message="No active mail accounts yet." />
            ) : (
              (data?.provider_primaries || []).map((entry) => (
                <div key={entry.provider} className={styles.facts}>
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-sm font-medium">{providerLabel(entry.provider)}</span>
                    <Badge size="xs" icon={false}>
                      Primary
                    </Badge>
                  </div>
                  <p className={styles.quiet}>
                    {entry.primary_account_email || 'No provider primary selected'}
                  </p>
                </div>
              ))
            )}
          </div>

          <Separator />
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="text-xs text-sara-color-text-secondary">
              Updated:{' '}
              {data?.preference.updated_at
                ? formatDisplayStamp(null, data.preference.updated_at, undefined, { style: STAMP.full })
                : 'Never'}
            </div>
            <Button
              size="sm"
              onClick={() => void save()}
              loading={saving}
              disabled={saving || (!preferProviderPrimary && !preferredAccountId)}
            >
              Save Mail Defaults
            </Button>
          </div>

          {error ? <Alert tone="danger" icon="status.error" description={error} /> : null}
        </>
      )}
    </PanelCard>
  )
}
