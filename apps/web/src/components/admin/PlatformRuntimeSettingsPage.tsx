'use client'

import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'
import Link from 'next/link'
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
  Alert,
  Badge,
  Button,
  Checkbox,
  CodeBlock,
  Field,
  Input,
  PanelCard,
  Skeleton,
  StatTile,
  StateNotice,
  Switch,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/design-system'
import {
  getHeartbeatSystemDiagnostics,
  getWorkerRuntimeSettings,
  updateWorkerRuntimeSettings,
  WORKER_RUNTIME_LIMITED_SAFE_PROFILE,
  type HeartbeatSystemDiagnostics,
  type WorkerRuntimeFieldState,
  type WorkerRuntimeSettingsPatch,
  type WorkerRuntimeSettingsResponse,
  type WorkerRuntimeSettingValue,
} from '@/lib/api/settings-system'

import { AdminPage } from './AdminPage'
import styles from './admin.module.css'
import { STAMP, formatDisplayStamp } from '@/i18n/formats'

function formatDateTime(value: unknown): string {
  if (typeof value !== 'string') return '—'
  const parsed = new Date(value)
  if (Number.isNaN(parsed.getTime())) return value
  return formatDisplayStamp(null, parsed, undefined, { style: STAMP.full })
}

function formatMs(value: unknown): string {
  if (typeof value !== 'number' || Number.isNaN(value)) return '—'
  return `${value.toLocaleString()} ms`
}

function valuesEqual(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b)
}

function valueLabel(value: WorkerRuntimeSettingValue | null | undefined, options?: string[]) {
  if (value === null || value === undefined) return 'not set'
  if (Array.isArray(value)) {
    if (value.length === 0 && options?.length) return `all ${options.length}`
    return value.length ? value.join(', ') : 'none'
  }
  if (typeof value === 'boolean') return value ? 'enabled' : 'disabled'
  return String(value)
}

function stringArrayInputValue(value: WorkerRuntimeSettingValue): string {
  return Array.isArray(value) ? value.join(', ') : ''
}

function parseStringArrayInput(value: string): string[] {
  return value
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)
}

type WorkerSettingsNotice = {
  tone: 'success' | 'warning'
  title: string
  description: string
}

function cloneWorkerRuntimeValue(value: WorkerRuntimeSettingValue): WorkerRuntimeSettingValue {
  return Array.isArray(value) ? [...value] : value
}

function runtimeProcessLabel(label: string, processName: string | null | undefined): string {
  return processName ? `${label} (${processName})` : label
}

function getRestartRequiredProcessLabels(settings: WorkerRuntimeSettingsResponse): string[] {
  const labels: string[] = []
  if (settings.runtime.worker?.restart_required) {
    labels.push(runtimeProcessLabel('Worker process', settings.runtime.worker.process_name))
  }
  if (settings.runtime.core?.restart_required) {
    labels.push(runtimeProcessLabel('Core process', settings.runtime.core.process_name))
  }
  return labels
}

function getSavedWorkerSettingsNotice(
  settings: WorkerRuntimeSettingsResponse
): WorkerSettingsNotice {
  const restartTargets = getRestartRequiredProcessLabels(settings)
  if (restartTargets.length > 0) {
    return {
      tone: 'warning',
      title: 'Overrides saved - restart required',
      description: `Runtime reports pending restart for ${restartTargets.join(
        ' and '
      )}. Saving did not restart PM2.`,
    }
  }

  return {
    tone: 'success',
    title: 'Overrides saved',
    description: 'Runtime reports no pending process restart after this save.',
  }
}

function RuntimeWarningList({
  warnings,
}: {
  warnings: Array<{ code: string; severity: string; message: string }>
}) {
  if (warnings.length === 0) return null

  return (
    <div className={styles.stackTight}>
      {warnings.map((warning) => (
        <Alert
          key={warning.code}
          tone={
            warning.severity === 'critical'
              ? 'danger'
              : warning.severity === 'warning'
                ? 'warning'
                : 'info'
          }
          role="status"
          icon="status.warning"
          title={`${warning.severity}: ${warning.code}`}
          description={warning.message}
        />
      ))}
    </div>
  )
}

/** Lines in the place of content that is on its way. */
function LoadingLines({ label, rows = 3 }: { label: string; rows?: number }) {
  return (
    <div className={styles.stackTight} role="status" aria-label={label}>
      {Array.from({ length: rows }, (_, row) => (
        <Skeleton key={row} size="md" />
      ))}
    </div>
  )
}

function LoadingTiles({ label }: { label: string }) {
  return (
    <div className={styles.tiles} role="status" aria-label={label}>
      {[0, 1, 2, 3].map((tile) => (
        <Skeleton key={tile} size="lg" />
      ))}
    </div>
  )
}

function getDraftValue(
  draft: WorkerRuntimeSettingsPatch,
  field: WorkerRuntimeFieldState
): WorkerRuntimeSettingValue | null {
  if (Object.prototype.hasOwnProperty.call(draft, field.key)) {
    return draft[field.key] ?? null
  }
  return field.override_value
}

function getDisplayValue(
  draft: WorkerRuntimeSettingsPatch,
  field: WorkerRuntimeFieldState
): WorkerRuntimeSettingValue {
  const draftValue = getDraftValue(draft, field)
  return draftValue !== null ? draftValue : field.effective_value
}

function RuntimeSettingEditor({
  field,
  draft,
  onChange,
  onReset,
}: {
  field: WorkerRuntimeFieldState
  draft: WorkerRuntimeSettingsPatch
  onChange: (key: string, value: WorkerRuntimeSettingValue) => void
  onReset: (key: string) => void
}) {
  const draftValue = getDraftValue(draft, field)
  const displayValue = getDisplayValue(draft, field)
  const hasDraftOverride = draftValue !== null
  const resetDisabled = field.override_value === null && draftValue === null

  return (
    <div className={styles.setting}>
      <div className={styles.rowBetween}>
        <div className={styles.settingName}>
          <div className={styles.strong}>{field.label}</div>
          <code className={styles.mono}>{field.key}</code>
        </div>
        <div className={styles.row}>
          <Badge
            size="xs"
            icon={false}
            tone={
              field.source === 'override' ? 'warning' : field.source === 'env' ? 'info' : 'neutral'
            }
          >
            {field.source}
          </Badge>
          <Button
            iconOnly
            icon="action.retry"
            variant="ghost"
            size="sm"
            onClick={() => onReset(field.key)}
            disabled={resetDisabled}
            aria-label="Reset to .env/default"
            title="Reset to .env/default"
          />
        </div>
      </div>

      {field.type === 'boolean' ? (
        <div className={styles.check}>
          <Switch
            flush
            checked={displayValue === true}
            onCheckedChange={(checked) => onChange(field.key, checked)}
            aria-label={field.label}
          />
          <span>{displayValue === true ? 'Enabled' : 'Disabled'}</span>
        </div>
      ) : field.type === 'number' ? (
        <div className={styles.inputShort}>
          <Input
            type="number"
            size="sm"
            min={field.min}
            max={field.max}
            value={Number(displayValue)}
            onChange={(event) => onChange(field.key, Number(event.target.value))}
            aria-label={field.label}
          />
        </div>
      ) : field.options?.length ? (
        <div className={styles.options}>
          {(field.options ?? []).map((option) => {
            const selected = Array.isArray(displayValue)
              ? displayValue.length === 0 || displayValue.includes(option)
              : false
            return (
              <label key={option} className={styles.check}>
                <Checkbox
                  flush
                  size="sm"
                  checked={selected}
                  onCheckedChange={(checked) => {
                    const current =
                      Array.isArray(displayValue) && displayValue.length > 0
                        ? displayValue.map(String)
                        : [...(field.options ?? [])]
                    const next = checked
                      ? Array.from(new Set([...current, option]))
                      : current.filter((item) => item !== option)
                    if (next.length > 0) {
                      onChange(field.key, next)
                    }
                  }}
                />
                <span className={styles.optionName}>{option}</span>
              </label>
            )
          })}
        </div>
      ) : (
        <div className={styles.prose}>
          <Input
            type="text"
            size="sm"
            value={stringArrayInputValue(displayValue)}
            onChange={(event) => onChange(field.key, parseStringArrayInput(event.target.value))}
            placeholder="tenant-id-1, tenant-id-2"
            aria-label={field.label}
          />
        </div>
      )}

      <div className={styles.settingValues}>
        <span>Effective: {valueLabel(field.effective_value, field.options)}</span>
        <span>Override: {valueLabel(draftValue, field.options)}</span>
        <span>
          .env/default: {valueLabel(field.env_value ?? field.default_value, field.options)}
        </span>
      </div>
      {hasDraftOverride && !valuesEqual(draftValue, field.override_value) ? (
        <p className={styles.warningText}>Unsaved override change</p>
      ) : null}
    </div>
  )
}

/** Canonical platform-wide runtime and diagnostics owner rendered only under /admin. */
export function PlatformRuntimeSettingsPage({ children }: { children?: ReactNode } = {}) {
  const [data, setData] = useState<HeartbeatSystemDiagnostics | null>(null)
  const [workerSettings, setWorkerSettings] = useState<WorkerRuntimeSettingsResponse | null>(null)
  const [workerDraft, setWorkerDraft] = useState<WorkerRuntimeSettingsPatch>({})
  const [workerChangeReason, setWorkerChangeReason] = useState('')
  const [subprocessLookupId, setSubprocessLookupId] = useState('')
  const [loading, setLoading] = useState(true)
  const [refreshing, setRefreshing] = useState(false)
  const [savingWorkerSettings, setSavingWorkerSettings] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [workerSettingsError, setWorkerSettingsError] = useState<string | null>(null)
  const [workerSettingsNotice, setWorkerSettingsNotice] = useState<WorkerSettingsNotice | null>(
    null
  )

  const load = useCallback(async (showSpinner: boolean) => {
    if (showSpinner) {
      setRefreshing(true)
    } else {
      setLoading(true)
    }

    try {
      setError(null)
      setWorkerSettingsError(null)
      const [diagnosticsResult, runtimeSettingsResult] = await Promise.allSettled([
        getHeartbeatSystemDiagnostics(15),
        getWorkerRuntimeSettings(),
      ])

      if (diagnosticsResult.status === 'fulfilled') {
        setData(diagnosticsResult.value)
      } else {
        setError(
          diagnosticsResult.reason instanceof Error
            ? diagnosticsResult.reason.message
            : 'Failed to load diagnostics'
        )
      }

      if (runtimeSettingsResult.status === 'fulfilled') {
        setWorkerSettings(runtimeSettingsResult.value)
        setWorkerDraft(runtimeSettingsResult.value.settings)
      } else {
        setWorkerSettings(null)
        setWorkerDraft({})
        setWorkerSettingsError(
          runtimeSettingsResult.reason instanceof Error
            ? runtimeSettingsResult.reason.message
            : 'Failed to load worker runtime settings'
        )
      }
    } catch (loadError) {
      setError(loadError instanceof Error ? loadError.message : 'Failed to load diagnostics')
    } finally {
      setLoading(false)
      setRefreshing(false)
    }
  }, [])

  useEffect(() => {
    void load(false)
  }, [load])

  const queueTotals = useMemo(() => {
    if (!data) {
      return { waiting: 0, active: 0, delayed: 0, failed: 0 }
    }
    return data.queues.reduce(
      (acc, queue) => {
        acc.waiting += queue.waiting
        acc.active += queue.active
        acc.delayed += queue.delayed
        acc.failed += queue.failed
        return acc
      },
      { waiting: 0, active: 0, delayed: 0, failed: 0 }
    )
  }, [data])

  const hasWorkerDraftChanges = useMemo(() => {
    if (!workerSettings) return false
    return !valuesEqual(workerDraft, workerSettings.settings)
  }, [workerDraft, workerSettings])

  const groupedWorkerFields = useMemo(() => {
    const groups: Record<string, WorkerRuntimeFieldState[]> = {
      worker: [],
      heartbeat: [],
      heavy_lanes: [],
      dam: [],
      chat_search: [],
      chat_runtime: [],
    }
    for (const field of workerSettings?.fields ?? []) {
      groups[field.category]?.push(field)
    }
    return groups
  }, [workerSettings])

  function updateWorkerDraft(key: string, value: WorkerRuntimeSettingValue) {
    setWorkerSettingsNotice(null)
    setWorkerDraft((current) => ({ ...current, [key]: value }))
  }

  function resetWorkerDraftField(key: string) {
    setWorkerSettingsNotice(null)
    setWorkerDraft((current) => ({ ...current, [key]: null }))
  }

  function applyWorkerSafeProfile() {
    if (!workerSettings) return
    const editableKeys = new Set(workerSettings.fields.map((field) => field.key))
    const limitedSafeProfile =
      workerSettings.limited_safe_profile ?? WORKER_RUNTIME_LIMITED_SAFE_PROFILE
    setWorkerSettingsNotice(null)
    setWorkerDraft((current) => {
      const next = { ...current }
      for (const [key, value] of Object.entries(limitedSafeProfile)) {
        if (editableKeys.has(key)) {
          next[key] = cloneWorkerRuntimeValue(value)
        }
      }
      return next
    })
  }

  async function saveWorkerRuntimeSettings() {
    if (!workerSettings || savingWorkerSettings) return
    const reason = workerChangeReason.trim()
    if (reason.length < 3) {
      setWorkerSettingsError('A change reason of at least 3 characters is required.')
      return
    }
    setSavingWorkerSettings(true)
    setWorkerSettingsError(null)
    try {
      const result = await updateWorkerRuntimeSettings({
        values: workerDraft,
        expectedRevision: workerSettings.revision,
        reason,
      })
      setWorkerSettings(result)
      setWorkerDraft(result.settings)
      setWorkerChangeReason('')
      setWorkerSettingsNotice(getSavedWorkerSettingsNotice(result))
    } catch (saveError) {
      setWorkerSettingsError(
        saveError instanceof Error ? saveError.message : 'Failed to save worker runtime settings'
      )
    } finally {
      setSavingWorkerSettings(false)
    }
  }

  return (
    <AdminPage
      title="Platform Runtime"
      description="Platform-wide worker overrides and runtime diagnostics. Changes require an optimistic revision and an audited operator reason."
      actions={
        <>
          <Button
            variant="neutral"
            size="sm"
            leadingIcon="action.refresh"
            onClick={() => load(true)}
            loading={refreshing}
          >
            Refresh
          </Button>
          <Button asChild variant="neutral" size="sm" leadingIcon="entity.memory">
            <Link href="/admin/capabilities">Capability governance</Link>
          </Button>
        </>
      }
    >
      <PanelCard size="lg" title="Subprocess detail (read-only)" icon="entity.workflow">
        <div className={styles.lookup}>
          <Field label="Subprocess ID">
            <Input
              id="subprocess-detail-id"
              size="sm"
              value={subprocessLookupId}
              onChange={(event) => setSubprocessLookupId(event.target.value)}
              placeholder="Enter a persisted dispatch ID"
              maxLength={128}
              autoComplete="off"
            />
          </Field>
          {subprocessLookupId.trim() ? (
            <Button asChild variant="neutral" size="sm">
              <Link
                href={`/admin/runtime/subprocesses/${encodeURIComponent(subprocessLookupId.trim())}`}
              >
                Open subprocess detail
              </Link>
            </Button>
          ) : (
            <Button variant="neutral" size="sm" disabled>
              Enter an ID to open detail
            </Button>
          )}
        </div>
        <p className={styles.meta}>
          Core resolves the active workspace and platform-admin authorization. This lookup does not
          send a client tenant ID and exposes read-only operational metadata only.
        </p>
      </PanelCard>

      <Alert
        tone="warning"
        role="note"
        icon="entity.policy"
        title="Mutation scope: platform-wide"
        description="These overrides affect the shared Core and Worker runtime. A selected workspace in the Admin shell does not narrow this operation."
      />

      {error && <Alert tone="danger" icon="status.error" description={error} />}

      <PanelCard
        size="lg"
        title="Runtime Overrides"
        icon="action.display"
        description="Platform-admin overrides are applied ahead of `.env` when Core or Worker starts. Saving does not restart PM2."
        actions={
          <>
            <Button
              variant="neutral"
              size="sm"
              leadingIcon="entity.policy"
              onClick={applyWorkerSafeProfile}
              disabled={!workerSettings || savingWorkerSettings}
              title="Set draft to the limited safe worker runtime profile"
            >
              {workerSettings?.limited_safe_profile_label ?? 'Limited safe profile'}
            </Button>
            <Button
              variant="neutral"
              size="sm"
              leadingIcon="action.retry"
              onClick={() => {
                if (!workerSettings) return
                setWorkerDraft(workerSettings.settings)
                setWorkerSettingsNotice(null)
              }}
              disabled={!workerSettings || !hasWorkerDraftChanges || savingWorkerSettings}
            >
              Revert draft
            </Button>
            <Button
              size="sm"
              leadingIcon="action.save"
              onClick={saveWorkerRuntimeSettings}
              loading={savingWorkerSettings}
              disabled={
                !workerSettings || !hasWorkerDraftChanges || workerChangeReason.trim().length < 3
              }
            >
              Save overrides
            </Button>
          </>
        }
      >
        <div className={styles.stack}>
          <div className={styles.prose}>
            <Field
              label="Change reason"
              description="Required for every save and recorded with the actor, request, before/after values, and revision."
            >
              <Input
                id="worker-runtime-change-reason"
                size="sm"
                value={workerChangeReason}
                onChange={(event) => setWorkerChangeReason(event.target.value)}
                placeholder="Why is this change required?"
                maxLength={500}
                disabled={!workerSettings || savingWorkerSettings}
              />
            </Field>
          </div>

          {workerSettingsError ? (
            <Alert tone="warning" icon="status.warning" description={workerSettingsError} />
          ) : null}

          {workerSettingsNotice ? (
            <Alert
              tone={workerSettingsNotice.tone}
              icon={workerSettingsNotice.tone === 'warning' ? 'status.warning' : 'status.success'}
              title={workerSettingsNotice.title}
              description={workerSettingsNotice.description}
            />
          ) : null}

          <RuntimeWarningList warnings={workerSettings?.runtime_warnings ?? []} />

          <RuntimeWarningList warnings={workerSettings?.pressure_warnings ?? []} />

          {workerSettings ? (
            <>
              <div className={styles.tiles} data-columns="3">
                <StatTile
                  size="sm"
                  label="Worker process"
                  value={workerSettings.runtime.worker?.process_name ?? 'not seen'}
                  hint={`Last seen: ${formatDateTime(workerSettings.runtime.worker?.last_seen_at)}`}
                  info={
                    workerSettings.runtime.worker?.restart_required ? (
                      <Badge size="xs" tone="warning">
                        Restart required
                      </Badge>
                    ) : undefined
                  }
                />
                <StatTile
                  size="sm"
                  label="Core process"
                  value={workerSettings.runtime.core?.process_name ?? 'not seen'}
                  hint={`Last seen: ${formatDateTime(workerSettings.runtime.core?.last_seen_at)}`}
                  info={
                    workerSettings.runtime.core?.restart_required ? (
                      <Badge size="xs" tone="warning">
                        Restart required
                      </Badge>
                    ) : undefined
                  }
                />
                <StatTile
                  size="sm"
                  label="Overrides updated"
                  value={formatDateTime(workerSettings.updated_at)}
                  hint={`Revision ${workerSettings.revision} · Active override fields: ${Object.keys(workerSettings.settings).length}`}
                />
              </div>

              {[
                ['worker', 'Worker queues'],
                ['heartbeat', 'Heartbeat scheduler'],
                ['heavy_lanes', 'Heavy lanes'],
                ['dam', 'DAM runner'],
                ['chat_search', 'Chat search'],
                ['chat_runtime', 'Chat runtime'],
              ].map(([category, title]) => (
                <section key={category} className={styles.settingGroup}>
                  <div className={styles.rowBetween}>
                    <h3 className={styles.subheading}>{title}</h3>
                    <span className={styles.meta}>
                      {category === 'dam' ||
                      category === 'chat_search' ||
                      category === 'chat_runtime'
                        ? 'Core restart target'
                        : 'Worker restart target'}
                    </span>
                  </div>
                  <div>
                    {(groupedWorkerFields[category] ?? []).map((field) => (
                      <RuntimeSettingEditor
                        key={field.key}
                        field={field}
                        draft={workerDraft}
                        onChange={updateWorkerDraft}
                        onReset={resetWorkerDraftField}
                      />
                    ))}
                  </div>
                </section>
              ))}
            </>
          ) : !workerSettingsError ? (
            <LoadingLines label="Loading runtime settings" rows={6} />
          ) : null}
        </div>
      </PanelCard>

      <PanelCard size="lg" title="Runtime State" icon="entity.server">
        {loading || !data ? (
          <LoadingTiles label="Loading heartbeat state" />
        ) : (
          <div className={styles.stack}>
            <div className={styles.tiles}>
              <StatTile size="sm" label="Heartbeat" value={data.enabled ? 'Enabled' : 'Disabled'} />
              <StatTile size="sm" label="Interval" value={`${data.config.interval_seconds}s`} />
              <StatTile size="sm" label="Lease" value={`${data.config.lease_seconds}s`} />
              <StatTile size="sm" label="Max Attempts" value={data.config.max_attempts} />
            </div>

            <dl className={styles.stackedFacts}>
              <div className={styles.fact}>
                <dt>Prepared Tools</dt>
                <dd>{data.rollout.tools_prepared_enabled ? 'ON' : 'OFF'}</dd>
              </div>
              <div className={styles.fact}>
                <dt>Prepared Chat Reads</dt>
                <dd>{data.rollout.chat_prepared_reads_enabled ? 'ON' : 'OFF'}</dd>
              </div>
              <div className={styles.fact}>
                <dt>Legacy Sync Queue</dt>
                <dd>{data.rollout.legacy_sync_queue_enabled ? 'ON' : 'OFF'}</dd>
              </div>
              <div className={styles.fact}>
                <dt>Legacy Emergency Mode</dt>
                <dd>{data.rollout.legacy_sync_queue_emergency_enabled ? 'ON' : 'OFF'}</dd>
              </div>
            </dl>

            <p className={styles.meta}>
              Canary tenants:{' '}
              {data.rollout.canary_tenant_ids.length > 0
                ? data.rollout.canary_tenant_ids.join(', ')
                : 'none'}
              <br />
              Last generated: {formatDateTime(data.generated_at)}
            </p>
          </div>
        )}
      </PanelCard>

      <PanelCard size="lg" title="Queue and Lease Health" icon="navigation.activity">
        {loading || !data ? (
          <LoadingTiles label="Loading queue metrics" />
        ) : (
          <div className={styles.stack}>
            <div className={styles.tiles}>
              <StatTile size="sm" label="Waiting" value={queueTotals.waiting} />
              <StatTile size="sm" label="Active" value={queueTotals.active} />
              <StatTile size="sm" label="Delayed" value={queueTotals.delayed} />
              <StatTile size="sm" label="Failed" value={queueTotals.failed} />
            </div>

            <Table density="compact" className={styles.tableNoWrap}>
              <TableHeader>
                <TableRow>
                  <TableHead>Queue</TableHead>
                  <TableHead numeric>Waiting</TableHead>
                  <TableHead numeric>Active</TableHead>
                  <TableHead numeric>Delayed</TableHead>
                  <TableHead numeric>Failed</TableHead>
                  <TableHead numeric>Oldest Wait</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {data.queues.map((queue) => (
                  <TableRow key={queue.queue}>
                    <TableCell className={styles.strong}>{queue.queue}</TableCell>
                    <TableCell numeric>{queue.waiting}</TableCell>
                    <TableCell numeric>{queue.active}</TableCell>
                    <TableCell numeric>{queue.delayed}</TableCell>
                    <TableCell numeric>{queue.failed}</TableCell>
                    <TableCell numeric>{formatMs(queue.oldest_waiting_age_ms)}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>

            <div className={styles.tiles}>
              <StatTile
                size="sm"
                label="Stuck Connector"
                value={data.stuck_leases.connector_fetch}
              />
              <StatTile size="sm" label="Stuck Spam" value={data.stuck_leases.email_spam_scan} />
              <StatTile size="sm" label="Stuck Enrich" value={data.stuck_leases.email_enrich} />
              <StatTile size="sm" label="Stuck Feed" value={data.stuck_leases.feed_materialize} />
            </div>

            <PanelCard
              tone="inset"
              as="h3"
              title="Communication Rebuild Queue"
              description="Background backfill jobs for historical email communication layers."
              actions={
                <Button asChild variant="neutral" size="sm">
                  <Link href="/operations/communication">Open Communication View</Link>
                </Button>
              }
            >
              <div className={styles.tiles} data-columns="5">
                <StatTile
                  size="sm"
                  label="Pending"
                  value={data.communication_rebuild.summary.pending}
                />
                <StatTile
                  size="sm"
                  label="Running"
                  value={data.communication_rebuild.summary.running}
                />
                <StatTile
                  size="sm"
                  label="Completed"
                  value={data.communication_rebuild.summary.completed}
                />
                <StatTile
                  size="sm"
                  label="Failed"
                  value={data.communication_rebuild.summary.failed}
                />
                <StatTile
                  size="sm"
                  label="Queue Active"
                  value={data.communication_rebuild.queue?.active ?? 0}
                />
              </div>
              <p className={styles.meta}>
                Last update: {formatDateTime(data.communication_rebuild.summary.latest_updated_at)}
              </p>
            </PanelCard>
          </div>
        )}
      </PanelCard>

      <PanelCard size="lg" title="Recent Tick Logs (Last 15)" icon="entity.duration">
        {loading || !data ? (
          <LoadingLines label="Loading tick logs" />
        ) : data.recent_ticks.length === 0 ? (
          <StateNotice kind="empty" message="No tick logs found." />
        ) : (
          <Accordion type="multiple">
            {data.recent_ticks.map((row, index) => (
              <AccordionItem key={String(row.id ?? index)} value={String(row.id ?? index)}>
                <AccordionTrigger>
                  Tick #{String(row.tick_number ?? '—')} · {String(row.status ?? 'unknown')} ·{' '}
                  {formatDateTime(row.created_at)}
                </AccordionTrigger>
                <AccordionContent>
                  <CodeBlock label={`Tick ${String(row.tick_number ?? '')}`} maxHeight="md">
                    {JSON.stringify(row, null, 2)}
                  </CodeBlock>
                </AccordionContent>
              </AccordionItem>
            ))}
          </Accordion>
        )}
      </PanelCard>

      <PanelCard size="lg" title="Recent Pipeline Logs (Last 15)" icon="entity.workflow">
        {loading || !data ? (
          <LoadingLines label="Loading pipeline logs" />
        ) : data.recent_pipeline_runs.length === 0 ? (
          <StateNotice kind="empty" message="No pipeline logs found." />
        ) : (
          <div>
            {data.recent_pipeline_runs.map((row, index) => (
              <div key={String(row.id ?? index)} className={styles.logRow}>
                <div className={styles.row}>
                  <span className={styles.strong}>{String(row.lane ?? 'unknown')}</span>
                  <Badge
                    size="xs"
                    tone={
                      row.status === 'success'
                        ? 'success'
                        : row.status === 'error' || row.status === 'permanent_error'
                          ? 'danger'
                          : 'neutral'
                    }
                  >
                    {String(row.status ?? 'unknown')}
                  </Badge>
                </div>
                <div className={styles.logFacts}>
                  <span>Updated: {formatDateTime(row.updated_at)}</span>
                  <span>Attempts: {String(row.attempt ?? '—')}</span>
                  <span>
                    Step: {String(row.step_name ?? '—')}@{String(row.step_version ?? '—')}
                  </span>
                  <span>Duration: {formatMs(row.duration_ms)}</span>
                  <span>
                    Object: {String(row.object_type ?? '—')} / {String(row.object_id ?? '—')}
                  </span>
                  <span>Worker: {String(row.worker_id ?? '—')}</span>
                </div>
                {row.last_error_message ? (
                  <Alert
                    tone="danger"
                    density="compact"
                    role="note"
                    icon="status.warning"
                    description={String(row.last_error_message)}
                  />
                ) : null}
              </div>
            ))}
          </div>
        )}
      </PanelCard>

      <PanelCard size="lg" title="Recent Communication Rebuild Jobs" icon="entity.workflow">
        {loading || !data ? (
          <LoadingLines label="Loading rebuild jobs" />
        ) : !data.communication_rebuild.recent_jobs?.length ? (
          <StateNotice kind="empty" message="No communication rebuild jobs found." />
        ) : (
          <div>
            {data.communication_rebuild.recent_jobs.map((row, index) => (
              <div key={String(row.id ?? index)} className={styles.logRow}>
                <div className={styles.row}>
                  <span className={styles.strong}>{String(row.status ?? 'unknown')}</span>
                  <span className={styles.meta}>{String(row.current_stage ?? 'queued')}</span>
                </div>
                <div className={styles.logFacts}>
                  <span>Created: {formatDateTime(row.created_at)}</span>
                  <span>Finished: {formatDateTime(row.finished_at)}</span>
                  <span>
                    Threads: {String(row.processed_threads ?? 0)} / {String(row.total_threads ?? 0)}
                  </span>
                  <span>Progress: {String(row.progress_percentage ?? 0)}%</span>
                </div>
                {row.error_message ? (
                  <Alert
                    tone="danger"
                    density="compact"
                    role="note"
                    icon="status.warning"
                    description={String(row.error_message)}
                  />
                ) : null}
              </div>
            ))}
          </div>
        )}
      </PanelCard>

      {children}
    </AdminPage>
  )
}
