'use client'

import { useCallback, useEffect, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'

import {
  Alert,
  Button,
  Checkbox,
  Field,
  Input,
  Skeleton,
  Textarea,
  useToast,
} from '@/design-system'
import { getApiBaseUrl } from '@/lib/api-config'
import { authFetch } from '@/lib/auth-utils'
import { useAuth } from '@/lib/supabase/auth-context'

import {
  BlockIndent,
  BlockRow,
  ErrorRow,
  InlineRow,
  SettingsGroup,
} from '../shared/SettingsControls'
import { SettingsPageFrame, useSettingsVisibility } from '../shared/SettingsPageFrame'
import styles from './DataPrivacySettingsPage.module.css'

interface ExportRequest {
  id: string
  status: 'pending' | 'processing' | 'completed' | 'failed'
  export_url: string | null
  file_size: number | null
  expires_at: string | null
  created_at: string | null
}

interface DeletionRequest {
  status: string
  scheduled_for: string | null
}

type PartState = 'loading' | 'ready' | 'error'
type DeletionStep = 'idle' | 'confirm'

const EXPORT_STATUSES = ['pending', 'processing', 'completed', 'failed'] as const
const EXPORT_POLL_MS = 20000
const INCLUDED = ['profile', 'records', 'activity', 'other'] as const
const DELETED = ['profile', 'records', 'activity', 'access', 'workspaces'] as const

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function toExportRequest(value: unknown): ExportRequest | null {
  if (!isRecord(value) || typeof value.id !== 'string') return null
  const status = EXPORT_STATUSES.find((candidate) => candidate === value.status)
  if (!status) return null
  return {
    id: value.id,
    status,
    export_url: typeof value.export_url === 'string' && value.export_url ? value.export_url : null,
    file_size: typeof value.file_size === 'number' ? value.file_size : null,
    expires_at: typeof value.expires_at === 'string' ? value.expires_at : null,
    created_at: typeof value.created_at === 'string' ? value.created_at : null,
  }
}

function timeOf(value: string | null): number {
  if (!value) return 0
  const time = new Date(value).getTime()
  return Number.isNaN(time) ? 0 : time
}

export function DataPrivacySettingsPage() {
  const t = useTranslations('settings.accountPages.data')
  const locale = useLocale()
  const group = useSettingsVisibility()
  const { user } = useAuth()
  const { toast } = useToast()
  const accountEmail = user?.email?.trim() ?? ''

  const [exportState, setExportState] = useState<PartState>('loading')
  const [latestExport, setLatestExport] = useState<ExportRequest | null>(null)
  const [exportBusy, setExportBusy] = useState(false)
  const [exportError, setExportError] = useState<string | null>(null)
  const [includedOpen, setIncludedOpen] = useState(false)

  const [deletionState, setDeletionState] = useState<PartState>('loading')
  const [deletion, setDeletion] = useState<DeletionRequest | null>(null)
  const [deletionStep, setDeletionStep] = useState<DeletionStep>('idle')
  const [deletionBusy, setDeletionBusy] = useState(false)
  const [deletionError, setDeletionError] = useState<string | null>(null)
  const [reason, setReason] = useState('')
  const [understood, setUnderstood] = useState(false)
  const [typedEmail, setTypedEmail] = useState('')

  const loadExports = useCallback(async () => {
    try {
      const response = await authFetch(`${getApiBaseUrl()}/api/user/data-export`, {
        cache: 'no-store',
      })
      if (!response.ok) throw new Error('exports-load-failed')
      const payload: unknown = await response.json()
      const rows = isRecord(payload) && Array.isArray(payload.data) ? payload.data : []
      const requests = rows
        .map(toExportRequest)
        .filter((row): row is ExportRequest => row !== null)
        .sort((a, b) => timeOf(b.created_at) - timeOf(a.created_at))
      setLatestExport(requests[0] ?? null)
      setExportState('ready')
    } catch {
      setExportState((current) => (current === 'ready' ? current : 'error'))
    }
  }, [])

  const loadDeletion = useCallback(async () => {
    try {
      const response = await authFetch(`${getApiBaseUrl()}/api/user/account-deletion`, {
        cache: 'no-store',
      })
      if (!response.ok) throw new Error('deletion-load-failed')
      const payload: unknown = await response.json()
      const row = isRecord(payload) && isRecord(payload.data) ? payload.data : null
      setDeletion(
        row && typeof row.status === 'string'
          ? {
              status: row.status,
              scheduled_for: typeof row.scheduled_for === 'string' ? row.scheduled_for : null,
            }
          : null
      )
      setDeletionState('ready')
    } catch {
      // Without the status the page cannot tell whether a request is already running, so it
      // offers neither "request" nor "withdraw" until the status has been read.
      setDeletionState('error')
    }
  }, [])

  useEffect(() => {
    void loadExports()
    void loadDeletion()
  }, [loadExports, loadDeletion])

  const preparing = latestExport?.status === 'pending' || latestExport?.status === 'processing'

  // The export is prepared in the background; look again while this page stays open.
  useEffect(() => {
    if (!preparing) return
    const timer = window.setInterval(() => void loadExports(), EXPORT_POLL_MS)
    return () => window.clearInterval(timer)
  }, [preparing, loadExports])

  const startExport = async () => {
    if (exportBusy || preparing) return
    setExportBusy(true)
    setExportError(null)
    try {
      const response = await authFetch(`${getApiBaseUrl()}/api/user/data-export`, {
        method: 'POST',
      })
      if (!response.ok) throw new Error('export-create-failed')
      await loadExports()
      toast({ title: t('export.startedToast') })
    } catch {
      setExportError(t('export.startError'))
    } finally {
      setExportBusy(false)
    }
  }

  const formatDate = (value: string) =>
    new Date(value).toLocaleDateString(locale, { year: 'numeric', month: 'long', day: 'numeric' })

  const formatSize = (bytes: number) =>
    t('export.megabytes', {
      size: (bytes / (1024 * 1024)).toLocaleString(locale, {
        minimumFractionDigits: 1,
        maximumFractionDigits: 1,
      }),
    })

  const expired =
    latestExport?.status === 'completed' &&
    latestExport.expires_at !== null &&
    timeOf(latestExport.expires_at) <= Date.now()
  const downloadUrl =
    latestExport?.status === 'completed' && !expired ? latestExport.export_url : null

  const closeDeletion = () => {
    setDeletionStep('idle')
    setReason('')
    setUnderstood(false)
    setTypedEmail('')
    setDeletionError(null)
  }

  // Both confirmations are required: the explicit acknowledgement the request has always needed,
  // and typing the account's own address. An account without an address keeps the first one.
  const emailConfirmed =
    !accountEmail || typedEmail.trim().toLowerCase() === accountEmail.toLowerCase()
  const deletionReady = understood && emailConfirmed

  const requestDeletion = async () => {
    if (!deletionReady || deletionBusy) return
    setDeletionBusy(true)
    setDeletionError(null)
    try {
      const response = await authFetch(`${getApiBaseUrl()}/api/user/account-deletion`, {
        method: 'POST',
        body: JSON.stringify({ reason: reason.trim() || null }),
      })
      if (!response.ok) throw new Error('deletion-request-failed')
      closeDeletion()
      await loadDeletion()
      toast({ title: t('deletion.requestedToast') })
    } catch {
      setDeletionError(t('deletion.requestError'))
    } finally {
      setDeletionBusy(false)
    }
  }

  const withdrawDeletion = async () => {
    if (deletionBusy) return
    setDeletionBusy(true)
    setDeletionError(null)
    try {
      const response = await authFetch(`${getApiBaseUrl()}/api/user/account-deletion`, {
        method: 'DELETE',
      })
      if (!response.ok) throw new Error('deletion-withdraw-failed')
      setDeletion(null)
      toast({ title: t('deletion.withdrawnToast') })
    } catch {
      setDeletionError(t('deletion.withdrawError'))
    } finally {
      setDeletionBusy(false)
    }
  }

  const errorRow = (message: string, retry: () => void) => (
    <ErrorRow message={message} retryLabel={t('retry')} onRetry={retry} />
  )
  const loadingRow = (
    <div className={styles.loading}>
      <Skeleton size="md" />
    </div>
  )

  const exportHint = exportError ? (
    <span role="alert" className={styles.danger}>
      {exportError}
    </span>
  ) : preparing ? (
    t('export.hintPreparing')
  ) : latestExport?.status === 'failed' ? (
    <span className={styles.danger}>{t('export.hintFailed')}</span>
  ) : downloadUrl ? (
    <span className={styles.ready}>
      {[
        t('export.ready'),
        latestExport?.file_size ? formatSize(latestExport.file_size) : null,
        latestExport?.expires_at
          ? t('export.availableUntil', { date: formatDate(latestExport.expires_at) })
          : null,
      ]
        .filter(Boolean)
        .join(' · ')}
    </span>
  ) : expired ? (
    t('export.hintExpired')
  ) : (
    t('export.hint')
  )

  const exportButtonLabel = t(
    latestExport?.status === 'failed'
      ? 'export.retry'
      : latestExport?.status === 'completed'
        ? 'export.again'
        : 'export.start'
  )

  const pendingDeletion = deletion?.status === 'pending' ? deletion : null
  const daysLeft = pendingDeletion?.scheduled_for
    ? Math.max(
        0,
        Math.ceil((timeOf(pendingDeletion.scheduled_for) - Date.now()) / (24 * 60 * 60 * 1000))
      )
    : null

  const deletionErrorLine = deletionError ? (
    <span role="alert" className={styles.danger}>
      {deletionError}
    </span>
  ) : null

  return (
    <SettingsPageFrame title={t('title')} description={t('description')}>
      <SettingsGroup title={t('export.group')} {...group('me')}>
        {exportState === 'loading' ? (
          loadingRow
        ) : exportState === 'error' ? (
          errorRow(t('export.loadError'), () => {
            setExportState('loading')
            void loadExports()
          })
        ) : (
          <>
            <InlineRow
              icon="action.download"
              label={t('export.label')}
              hint={exportHint}
              wide={false}
            >
              <span className={styles.actions}>
                {downloadUrl ? (
                  <Button asChild variant="secondary" size="sm" trailingIcon="action.download">
                    <a href={downloadUrl} target="_blank" rel="noopener noreferrer">
                      {t('export.download')}
                    </a>
                  </Button>
                ) : null}
                <Button
                  variant={preparing ? 'secondary' : downloadUrl ? 'ghost' : 'primary'}
                  size="sm"
                  loading={preparing || exportBusy}
                  onClick={() => void startExport()}
                >
                  {preparing ? t('export.preparing') : exportButtonLabel}
                </Button>
              </span>
            </InlineRow>
            <InlineRow label={t('export.included.label')} wide={false}>
              <Button
                variant="ghost"
                size="sm"
                trailingIcon={includedOpen ? 'navigation.chevronUp' : 'action.expand'}
                aria-expanded={includedOpen}
                aria-controls="data-export-included"
                onClick={() => setIncludedOpen((open) => !open)}
              >
                {t(includedOpen ? 'export.included.hide' : 'export.included.show')}
              </Button>
            </InlineRow>
            {includedOpen ? (
              <div id="data-export-included" className={styles.included}>
                <ul className={styles.bullets}>
                  {INCLUDED.map((item) => (
                    <li key={item}>{t(`export.included.items.${item}`)}</li>
                  ))}
                </ul>
              </div>
            ) : null}
          </>
        )}
      </SettingsGroup>

      <SettingsGroup title={t('deletion.group')} tone="danger">
        {deletionState === 'loading' ? (
          loadingRow
        ) : deletionState === 'error' ? (
          errorRow(t('deletion.loadError'), () => {
            setDeletionState('loading')
            void loadDeletion()
          })
        ) : pendingDeletion ? (
          <InlineRow
            icon="status.warning"
            label={
              pendingDeletion.scheduled_for
                ? t('deletion.scheduled.label', {
                    date: formatDate(pendingDeletion.scheduled_for),
                  })
                : t('deletion.scheduled.labelNoDate')
            }
            hint={
              deletionErrorLine ?? (
                <span className={styles.warning}>
                  {[
                    daysLeft === null
                      ? null
                      : t('deletion.scheduled.daysLeft', { count: daysLeft }),
                    t('deletion.scheduled.hint'),
                  ]
                    .filter(Boolean)
                    .join(' ')}
                </span>
              )
            }
            wide={false}
          >
            <Button
              variant="secondary"
              size="sm"
              loading={deletionBusy}
              onClick={() => void withdrawDeletion()}
            >
              {t('deletion.scheduled.withdraw')}
            </Button>
          </InlineRow>
        ) : deletionStep === 'confirm' ? (
          <BlockRow
            icon="action.delete"
            label={t('deletion.label')}
            hint={t('deletion.confirm.hint')}
          >
            <BlockIndent>
              <div className={styles.confirm}>
                <div>
                  <p>{t('deletion.confirm.intro')}</p>
                  <ul className={styles.bullets}>
                    {DELETED.map((item) => (
                      <li key={item}>{t(`deletion.confirm.items.${item}`)}</li>
                    ))}
                  </ul>
                </div>

                <Alert icon="action.download">
                  <div className={styles.exportFirst}>
                    <span className={styles.exportFirstText}>
                      {t('deletion.confirm.exportFirst')}
                    </span>
                    {downloadUrl ? (
                      <Button asChild variant="secondary" size="sm">
                        <a href={downloadUrl} target="_blank" rel="noopener noreferrer">
                          {t('export.download')}
                        </a>
                      </Button>
                    ) : (
                      <Button
                        variant="secondary"
                        size="sm"
                        disabled={exportBusy || preparing || exportState !== 'ready'}
                        onClick={() => void startExport()}
                      >
                        {preparing ? t('export.preparing') : t('export.start')}
                      </Button>
                    )}
                  </div>
                </Alert>

                <Field label={t('deletion.confirm.reasonLabel')} className={styles.field}>
                  <Textarea
                    rows={2}
                    size="sm"
                    value={reason}
                    disabled={deletionBusy}
                    onChange={(event) => setReason(event.target.value)}
                    placeholder={t('deletion.confirm.reasonPlaceholder')}
                  />
                </Field>

                <label className={styles.understood}>
                  <Checkbox
                    checked={understood}
                    disabled={deletionBusy}
                    onCheckedChange={(checked) => setUnderstood(checked === true)}
                  />
                  <span>{t('deletion.confirm.understood')}</span>
                </label>

                {accountEmail ? (
                  <Field label={t('deletion.confirm.emailLabel')} className={styles.field}>
                    <Input
                      size="sm"
                      value={typedEmail}
                      disabled={deletionBusy}
                      onChange={(event) => setTypedEmail(event.target.value)}
                      placeholder={accountEmail}
                      autoComplete="off"
                      spellCheck={false}
                    />
                  </Field>
                ) : null}

                {deletionErrorLine ? <p>{deletionErrorLine}</p> : null}

                <div className={styles.confirmActions}>
                  <Button
                    variant="danger"
                    size="sm"
                    leadingIcon="action.delete"
                    loading={deletionBusy}
                    disabled={!deletionReady}
                    onClick={() => void requestDeletion()}
                  >
                    {t('deletion.confirm.submit')}
                  </Button>
                  <Button variant="ghost" size="sm" disabled={deletionBusy} onClick={closeDeletion}>
                    {t('deletion.confirm.cancel')}
                  </Button>
                </div>
              </div>
            </BlockIndent>
          </BlockRow>
        ) : (
          <InlineRow
            icon="action.delete"
            label={t('deletion.label')}
            hint={deletionErrorLine ?? t('deletion.hint')}
            wide={false}
          >
            <Button
              variant="secondary"
              tone="alert"
              size="sm"
              onClick={() => {
                setDeletionError(null)
                setDeletionStep('confirm')
              }}
            >
              {t('deletion.open')}
            </Button>
          </InlineRow>
        )}
      </SettingsGroup>
    </SettingsPageFrame>
  )
}
