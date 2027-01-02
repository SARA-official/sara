'use client'

import { Fragment, useMemo, useState } from 'react'
import { Badge, Button, PanelCard, type IconName } from '@/design-system'
import styles from './ux.module.css'
import { STAMP, formatDisplayStamp } from '@/i18n/formats'

type RunStatus =
  | 'idle'
  | 'queued'
  | 'running'
  | 'success'
  | 'partial'
  | 'failed'
  | 'blocked'
  | 'needs_input'
  | 'unknown'

export interface RunStatusPanelLabels {
  queued: string
  running: string
  success: string
  partial: string
  failed: string
  blocked: string
  needsInput: string
  unknown: string
  showDiagnostics: string
  hideDiagnostics: string
  runId: string
  started: string
  finished: string
  noResult: string
}

interface RunStatusPanelProps {
  title?: string
  status?: RunStatus | null
  summary?: string | null
  runId?: string | null
  startedAt?: string | null
  finishedAt?: string | null
  diagnostics?: Record<string, unknown> | null
  className?: string
  defaultExpanded?: boolean
  labels?: Partial<RunStatusPanelLabels>
}

const DEFAULT_LABELS: RunStatusPanelLabels = {
  queued: 'Queued',
  running: 'Running',
  success: 'Success',
  partial: 'Partial',
  failed: 'Failed',
  blocked: 'Blocked',
  needsInput: 'Needs input',
  unknown: 'Unknown',
  showDiagnostics: 'Show diagnostics',
  hideDiagnostics: 'Hide diagnostics',
  runId: 'Run ID',
  started: 'Started',
  finished: 'Finished',
  noResult: 'No result yet.',
}

function statusTone(
  status: RunStatus,
  labels: RunStatusPanelLabels
): {
  label: string
  tone: 'neutral' | 'info' | 'success' | 'warning' | 'danger'
  icon?: IconName
} {
  switch (status) {
    case 'queued':
      return { label: labels.queued, tone: 'neutral' }
    case 'running':
      return { label: labels.running, tone: 'info', icon: 'status.running' }
    case 'success':
      return { label: labels.success, tone: 'success' }
    case 'partial':
      return { label: labels.partial, tone: 'warning' }
    case 'failed':
      return { label: labels.failed, tone: 'danger', icon: 'status.failed' }
    case 'blocked':
      return { label: labels.blocked, tone: 'danger', icon: 'status.blocked' }
    case 'needs_input':
      return { label: labels.needsInput, tone: 'warning' }
    default:
      return { label: labels.unknown, tone: 'neutral' }
  }
}

function prettyValue(value: unknown): string {
  if (value === null || value === undefined) return '-'
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

export function RunStatusPanel({
  title = 'Run status',
  status,
  summary,
  runId,
  startedAt,
  finishedAt,
  diagnostics,
  className,
  defaultExpanded = false,
  labels: suppliedLabels,
}: RunStatusPanelProps) {
  const labels = { ...DEFAULT_LABELS, ...suppliedLabels }
  const [advancedOpen, setAdvancedOpen] = useState(defaultExpanded)
  const safeStatus = (status || 'unknown') as RunStatus
  const tone = statusTone(safeStatus, labels)

  const diagnosticRows = useMemo(() => {
    if (!diagnostics) return []
    return Object.entries(diagnostics).filter(([, value]) => value !== undefined)
  }, [diagnostics])

  return (
    <PanelCard
      as="h3"
      className={className}
      title={title}
      actions={
        <Badge size="xs" tone={tone.tone} icon={tone.icon}>
          {tone.label}
        </Badge>
      }
    >
      <p className={styles.summary}>{summary || labels.noResult}</p>
      {runId || startedAt || finishedAt ? (
        <div className={styles.meta}>
          {runId ? (
            <span>
              {labels.runId}: {runId}
            </span>
          ) : null}
          {startedAt ? (
            <span>
              {labels.started}: {formatDisplayStamp(null, startedAt, undefined, { style: STAMP.full })}
            </span>
          ) : null}
          {finishedAt ? (
            <span>
              {labels.finished}: {formatDisplayStamp(null, finishedAt, undefined, { style: STAMP.full })}
            </span>
          ) : null}
        </div>
      ) : null}
      {diagnosticRows.length > 0 ? (
        <div className={styles.actions}>
          <Button
            variant="ghost"
            appearance="link"
            flush
            size="sm"
            aria-expanded={advancedOpen}
            onClick={() => setAdvancedOpen((prev) => !prev)}
          >
            {advancedOpen ? labels.hideDiagnostics : labels.showDiagnostics}
          </Button>
        </div>
      ) : null}
      {diagnosticRows.length > 0 && advancedOpen ? (
        <dl className={styles.diagnostics}>
          {diagnosticRows.map(([key, value]) => (
            <Fragment key={key}>
              <dt>{key}</dt>
              <dd>{prettyValue(value)}</dd>
            </Fragment>
          ))}
        </dl>
      ) : null}
    </PanelCard>
  )
}
