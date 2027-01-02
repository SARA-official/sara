'use client'

import { useContext, useEffect, useRef, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslations } from 'next-intl'
import { Button, Dialog, DialogContent, FilePicker, SaraIcon, Skeleton, toast } from '@/design-system'
import { assetsAPI, type InitUploadResponse } from '@/lib/api/assets'
import { getImportOverview } from '@/lib/api/integrations'
import { getAuthHeaders, getAuthenticatedSession } from '@/lib/auth-utils'
import { getApiBaseUrl } from '@/lib/api-config'
import { AuthContext } from '@/lib/supabase/auth-context'
import { ACTIVE_WORKSPACE_CHANGE_EVENT, getActiveWorkspaceId } from '@/lib/active-workspace'
import { AccountGroup, AccountRow, InfoPopover } from './IntegrationAccountParts'
import styles from './IntegrationAccounts.module.css'
import archiveStyles from './MailArchiveImport.module.css'
import { STAMP, formatDisplayStamp } from '@/i18n/formats'

const MAX_ARCHIVE_BYTES = 5_368_709_120
const JOBS_CHANGED = 'sara:mail-archive-imports-changed'
const terminal = (status: string) => ['completed', 'failed', 'success', 'partial', 'error'].includes(status)
const jobsKey = (scope: string) => `sara.mail-archive-jobs:${scope}`
type Counters = Record<string, unknown>
type ArchiveJob = {
  id: string
  status: string
  failed_reason: string | null
  runs: Array<{ id: string; status: string; counters: Counters; error: unknown; finished_at: string | null }>
}

function rememberedJobs(scope: string): string[] {
  try {
    const ids: unknown = JSON.parse(localStorage.getItem(jobsKey(scope)) || '[]')
    return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string' && /^mail-import-[0-9a-f-]{36}$/.test(id)) : []
  } catch { return [] }
}

function useArchiveScope() {
  const userId = useContext(AuthContext)?.user?.id
  const [, refresh] = useState(0)
  useEffect(() => {
    const changed = () => refresh((value) => value + 1)
    window.addEventListener(ACTIVE_WORKSPACE_CHANGE_EVENT, changed)
    return () => window.removeEventListener(ACTIVE_WORKSPACE_CHANGE_EVENT, changed)
  }, [])
  return userId ? `${userId}:${getActiveWorkspaceId(userId) ?? ''}` : null
}

async function scopeHeaders(scope: string) {
  const session = await getAuthenticatedSession()
  if (!session || `${session.user.id}:${getActiveWorkspaceId(session.user.id) ?? ''}` !== scope) {
    throw new Error('MAIL_IMPORT_SCOPE_CHANGED')
  }
  const headers = new Headers(await getAuthHeaders({ session: async () => session }))
  const tenantId = scope.split(':')[1]
  if (tenantId) headers.set('X-SARA-Tenant-ID', tenantId)
  else headers.delete('X-SARA-Tenant-ID')
  return headers
}

async function archiveRequest<T>(scope: string, path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`${getApiBaseUrl()}/api/mail-imports${path}`, {
    ...init, headers: await scopeHeaders(scope), cache: 'no-store',
  })
  const body = await response.json()
  if (!response.ok) throw new Error(typeof body?.code === 'string' ? body.code : 'MAIL_IMPORT_REQUEST_FAILED')
  return body as T
}

function useArchiveReason() {
  const t = useTranslations('settings.integrationsPage.integration.archive')
  return (problem: unknown) => {
    const data = problem as { code?: unknown; reason?: unknown; message?: unknown } | null
    const code = typeof problem === 'string' ? problem : data?.reason ?? data?.code ?? data?.message
    if (typeof code !== 'string' || !/^[A-Za-z][A-Za-z0-9_]+$/.test(code)) return t('importProblem')
    return t.has(`reason.${code}`) ? t(`reason.${code}`) : t('unknownReason', { code })
  }
}

export function MailArchiveImportDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const scope = useArchiveScope()
  return scope && open ? <ArchiveDialog key={scope} scope={scope} onOpenChange={onOpenChange} /> : null
}

function ArchiveDialog({ scope, onOpenChange }: { scope: string; onOpenChange: (open: boolean) => void }) {
  const t = useTranslations('settings.integrationsPage.integration.archive')
  const queryClient = useQueryClient()
  const [selected, setSelected] = useState<string[]>([])
  const [query, setQuery] = useState('')
  const [busy, setBusy] = useState(false)
  const [uploading, setUploading] = useState(false)
  const [bytes, setBytes] = useState({ loaded: 0, total: 0 })
  const describeReason = useArchiveReason()
  const [problem, setProblem] = useState<string | null>(null)
  const upload = useRef<AbortController | null>(null)
  const submitting = useRef(false)
  // Keep the initialized object on an interrupted upload so selecting the file again resumes it.
  const initialized = useRef(new Map<string, InitUploadResponse>())
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false; upload.current?.abort() }
  }, [])

  async function importSelected() {
    if (submitting.current || uploading || selected.length !== 1) return
    submitting.current = true
    setBusy(true)
    setProblem(null)
    try {
      const job = await archiveRequest<{ id: string }>(scope, '', { method: 'POST', body: JSON.stringify({ asset_id: selected[0] }) })
      if (!mounted.current) return
      // These are navigation pointers only. Core rechecks the owner on every status request.
      const ids = Array.from(new Set([...rememberedJobs(scope), job.id]))
      try { localStorage.setItem(jobsKey(scope), JSON.stringify(ids)) }
      catch { toast({ title: t('trackingNotSaved'), variant: 'warning' }) }
      window.dispatchEvent(new CustomEvent(JOBS_CHANGED, { detail: { scope, id: job.id } }))
      void queryClient.invalidateQueries({ queryKey: ['mail-archive-overview', scope] })
      toast({ title: t('queued'), variant: 'success' })
      onOpenChange(false)
    } catch (error) {
      if (mounted.current) {
        setProblem(describeReason(error))
        toast({ title: t('startFailed'), variant: 'destructive' })
      }
    } finally { submitting.current = false; if (mounted.current) setBusy(false) }
  }

  return <Dialog open onOpenChange={(open) => { if (!busy) onOpenChange(open) }}>
    <DialogContent title={t('title')} description={t('description', { bytes: MAX_ARCHIVE_BYTES })} closeLabel={t('cancel')}>
      <div className={styles.dialogStack}>
        <div className={archiveStyles.picker}>
          <FilePicker layout="column" accept=".olm,.pst" multiple={false}
            selectedIds={selected} onToggle={(id) => { if (!busy) setSelected((current) => current.includes(id) ? [] : [id]) }}
            query={query} onQueryChange={setQuery} placeholder={t('search')}
            maxTotalBytes={MAX_ARCHIVE_BYTES} doneDisabled={busy || uploading || selected.length !== 1} doneLoading={busy}
            onDone={() => void importSelected()} formatMeta={(item) => t('fileMeta', { format: item.ext.toUpperCase(), bytes: item.sizeBytes })}
            onUpload={async (files) => {
              if (busy) return
              const file = files[0]
              if (files.length !== 1 || !file || !/\.(olm|pst)$/i.test(file.name)) {
                toast({ title: t('invalidFile'), variant: 'destructive' }); return
              }
              if (file.size > MAX_ARCHIVE_BYTES || file.size === 0) {
                toast({ title: t('sizeLimit', { bytes: MAX_ARCHIVE_BYTES }), variant: 'destructive' }); return
              }
              const mime = /\.olm$/i.test(file.name) ? 'application/x-outlook-olm' : 'application/vnd.ms-outlook-pst'
              const key = `${file.name}:${file.size}:${file.lastModified}`
              const controller = new AbortController()
              upload.current = controller
              setUploading(true)
              setProblem(null)
              setBytes({ loaded: 0, total: file.size })
              try {
                await scopeHeaders(scope)
                let init = initialized.current.get(key)
                if (!init) {
                  init = await assetsAPI.initUpload({ filename: file.name, mime, size: file.size, read_only: true, no_ai_usage: true })
                  initialized.current.set(key, init)
                }
                if (controller.signal.aborted) return
                const asset = await assetsAPI.uploadSigned(file, init, { contentType: mime, signal: controller.signal,
                  onProgress: ({ loadedBytes, totalBytes }) => { if (mounted.current) setBytes({ loaded: loadedBytes, total: totalBytes }) },
                })
                if (!mounted.current) return
                return { id: asset.id, title: file.name, ext: file.name.split('.').pop()!.toLowerCase(), sizeBytes: file.size, createdAt: Date.now() }
              } catch (error) {
                if (mounted.current && !controller.signal.aborted) {
                  setProblem(t('uploadFailed'))
                  toast({ title: t('uploadFailed'), variant: 'destructive' })
                }
              } finally { if (mounted.current) setUploading(false) }
            }}
            labels={{ clearSearch: t('clearSearch'), list: t('files'), upload: t('choose'), uploaded: t('files'),
              done: t('import'), trayEmpty: t('choose'), tray: (count, total) => t('selection', { count, bytes: total }),
              empty: t('empty'), filteredEmpty: t('empty'), }} />
        </div>
        <div className={styles.line}>
          <InfoPopover label={t('details')} title={t('title')} reason={problem}
            rows={[{ label: t('upload'), value: t('uploadedBytes', bytes) }, { label: t('access'), value: t('readOnly') }]} />
          <Button variant="secondary" size="sm" disabled={busy} onClick={() => onOpenChange(false)}>{t('cancel')}</Button>
        </div>
      </div>
    </DialogContent>
  </Dialog>
}

/** The same account rows and Import group in Settings and Operations; no mailbox actions. */
export function MailArchiveImports() {
  const scope = useArchiveScope()
  return scope ? <ArchiveAccounts key={scope} scope={scope} /> : null
}

function ArchiveAccounts({ scope }: { scope: string }) {
  const t = useTranslations('settings.integrationsPage.integration.archive')
  const describeReason = useArchiveReason()
  const [ids, setIds] = useState<string[]>(() => rememberedJobs(scope))
  const [open, setOpen] = useState<Record<string, boolean>>({})
  useEffect(() => {
    const linkedJob = new URL(window.location.href).searchParams.get('mail_import')
    if (linkedJob && /^mail-import-[0-9a-f-]{36}$/.test(linkedJob)) setIds((previous) => Array.from(new Set([...previous, linkedJob])))
    const changed = (event: Event) => {
      const detail = (event as CustomEvent<{ scope: string; id: string }>).detail
      if (detail?.scope === scope) setIds((previous) => Array.from(new Set([...previous, ...rememberedJobs(scope), detail.id])))
    }
    window.addEventListener(JOBS_CHANGED, changed)
    return () => window.removeEventListener(JOBS_CHANGED, changed)
  }, [scope])
  const overview = useQuery({ queryKey: ['mail-archive-overview', scope], queryFn: async () => {
      await scopeHeaders(scope)
      const result = await getImportOverview()
      const [userId, tenantId] = scope.split(':')
      if (result.user_id !== userId || (tenantId && result.tenant_id !== tenantId)) throw new Error('MAIL_IMPORT_SCOPE_CHANGED')
      return result
    },
    refetchInterval: (query) => query.state.data?.account_summaries.some((account) => account.provider === 'mail_import' && account.latest_mail_run.id && !account.latest_mail_run.finished_at) ? 5000 : 30000 })
  const accounts = overview.data?.account_summaries.filter((account) => account.provider === 'mail_import') ?? []
  const jobs = useQuery({ queryKey: ['mail-archive-jobs', scope, ids], enabled: ids.length > 0,
    queryFn: () => Promise.all(ids.map(async (id) => {
      try { return { id, job: await archiveRequest<ArchiveJob>(scope, `/${id}`), error: null } }
      catch (error) { return { id, job: null, error: error instanceof Error ? error.message : 'MAIL_IMPORT_STATUS_UNAVAILABLE' } }
    })),
    refetchInterval: (query) => query.state.data?.every((entry) => entry.job && terminal(entry.job.status)) ? false : 5000,
  })
  // Once the server's per-account projection contains a finished job, that projection owns it.
  useEffect(() => {
    const projected = new Set(accounts.map((account) => account.latest_mail_run.mail_import_job_id))
    const settled = new Set(jobs.data?.filter((entry) => entry.job && terminal(entry.job.status) && projected.has(entry.id)).map((entry) => entry.id))
    if (!settled.size) return
    const next = ids.filter((id) => !settled.has(id))
    setIds(next)
    try { localStorage.setItem(jobsKey(scope), JSON.stringify(next)) } catch { /* Server facts remain reachable. */ }
  }, [overview.data, jobs.data, ids, scope])

  function facts(counters: Counters) {
    return ['expected_total', 'imported', 'skipped_duplicate', 'failed', 'body_preview_only', 'attachments_absent_in_export'].map((key) => ({
      label: t(`counts.${key}`), value: typeof counters[key] === 'number' ? String(counters[key]) : t('unknown'),
    }))
  }
  function reasons(counters: Counters) {
    return ['failed_reasons', 'skipped_duplicate_reasons'].flatMap((kind) => {
      const value = counters[kind]
      return value && typeof value === 'object' && !Array.isArray(value)
        ? Object.entries(value).map(([reason, count]) => ({ label: t('reasonLabel', { kind: t(kind), reason: describeReason(reason) }), value: String(count) })) : []
    })
  }
  function row(id: string, name: string, status: string, counters: Counters, problem?: string | null, jobId?: string | null, date?: string | null) {
    const timestamp = date ? formatDisplayStamp(null, date, undefined, { style: STAMP.medium, plain: true }) : t('unknown')
    const rows = [...facts(counters), { label: t('lastImport'), value: timestamp }]
    const running = status !== 'unknown' && !terminal(status)
    const failed = status === 'failed' || status === 'error' || status === 'partial' || Number(counters.failed) > 0
    return <AccountRow key={id} id={`archive-${id}`} open={open[id] ?? false} onToggle={(value) => setOpen((previous) => ({ ...previous, [id]: value }))}
      icon={<SaraIcon name="entity.email" size="md" decorative />} address={name} provider={t('provider')}
      tone={status === 'unknown' ? 'idle' : failed ? 'danger' : running ? 'info' : 'ok'} word={t(status === 'unknown' ? 'unknown' : failed ? 'failed' : running ? 'running' : 'finished')}
      info={<InfoPopover label={t('details')} title={name} reason={problem} rows={[...rows, ...reasons(counters), { label: t('access'), value: t('readOnly') }]} />}>
      <AccountGroup title={t('group')}>
        <dl className={styles.infoList}>{rows.map(({ label, value }) => <div className={styles.infoPair} key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
        <InfoPopover label={t('reasons')} reason={problem} rows={reasons(counters)} />
        {jobId ? <Button variant="ghost" size="sm" asChild><a href={`/operations/imports?mail_import=${encodeURIComponent(jobId)}`}>{t('log')}</a></Button> : null}
      </AccountGroup>
    </AccountRow>
  }
  if (overview.isLoading) return <Skeleton size="lg" />
  if (!accounts.length && !ids.length && !overview.error) return null
  return <div data-mail-archive-imports>
    {overview.error ? <InfoPopover label={t('details')} reason={t('statusFailed')} /> : null}
    <ul className={styles.list}>
      {accounts.map((account) => row(account.id, account.account_name, !account.latest_mail_run.id ? 'unknown' : account.latest_mail_run.finished_at ? account.latest_mail_run.status || 'error' : 'running',
        account.latest_mail_run.counters ?? {}, account.latest_mail_run.error ? describeReason(account.latest_mail_run.error) : null, account.latest_mail_run.mail_import_job_id, account.latest_mail_run.finished_at || account.latest_mail_run.started_at))}
      {jobs.data?.filter((entry) => !accounts.some((account) => account.latest_mail_run.mail_import_job_id === entry.id)).map((entry) =>
        row(entry.id, t('provider'), entry.error ? 'failed' : entry.job!.status, entry.job?.runs[0]?.counters ?? {}, entry.error ? t('statusFailed') : entry.job?.failed_reason ? describeReason(entry.job.failed_reason) : null, entry.id, entry.job?.runs[0]?.finished_at))}
    </ul>
  </div>
}
