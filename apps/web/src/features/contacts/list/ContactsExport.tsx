'use client'

import { useState } from 'react'
import {
  Button,
  Field,
  Progress,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  StateNotice,
} from '@/design-system'
import type { SelectionScope } from './ContactsSelection'
import styles from './contacts-list.module.css'

export type ExportFormat = 'csv' | 'vcf' | 'json'

export interface ExportProgress {
  status: 'queued' | 'running' | 'complete' | 'failed'
  completed: number
  total: number | null
  downloadUrl?: string
  error?: string
}

interface Props {
  scope: SelectionScope
  selectedIds: readonly string[]
  total: number | null
  start: (input: {
    format: ExportFormat
    scope: SelectionScope
    ids: readonly string[]
  }) => Promise<{ jobId: string }>
  readProgress: (jobId: string) => Promise<ExportProgress>
  download?: (input: {
    format: ExportFormat
    scope: SelectionScope
    ids: readonly string[]
  }) => Promise<string>
  formatLabel: string
  exportLabel: string
  downloadLabel: string
  progressLabel: (completed: number, total: number | null) => string
  errorLabel: string
  disabled?: boolean
  /** Inside the selection bar: one line of small controls, the label only for assistive technology. */
  inline?: boolean
}

export function ContactsExport({
  scope,
  selectedIds,
  total,
  start,
  readProgress,
  download,
  formatLabel,
  exportLabel,
  downloadLabel,
  progressLabel,
  errorLabel,
  disabled = false,
  inline = false,
}: Props) {
  const [format, setFormat] = useState<ExportFormat>('csv')
  const [progress, setProgress] = useState<ExportProgress | null>(null)
  const [pending, setPending] = useState(false)

  async function begin() {
    setPending(true)
    setProgress(null)
    try {
      if (download) {
        setProgress({ status: 'running', completed: 0, total })
        const downloadUrl = await download({ format, scope, ids: selectedIds })
        setProgress({
          status: 'complete',
          completed: total ?? selectedIds.length,
          total,
          downloadUrl,
        })
        return
      }
      const { jobId } = await start({ format, scope, ids: selectedIds })
      let next = await readProgress(jobId)
      setProgress(next)
      while (next.status === 'queued' || next.status === 'running') {
        await new Promise((resolve) => window.setTimeout(resolve, 250))
        next = await readProgress(jobId)
        setProgress(next)
      }
    } catch (cause) {
      setProgress({
        status: 'failed',
        completed: 0,
        total,
        error: cause instanceof Error ? cause.message : errorLabel,
      })
    } finally {
      setPending(false)
    }
  }

  const field = (
    <SelectTrigger
      size={inline ? 'sm' : 'md'}
      fill={!inline}
      aria-label={inline ? formatLabel : undefined}
    >
      <SelectValue />
    </SelectTrigger>
  )
  const trigger = inline ? (
    field
  ) : (
    <Field className={styles.fill} label={formatLabel}>
      {field}
    </Field>
  )

  return (
    <section className={styles.export} data-inline={inline || undefined} aria-busy={pending}>
      <span className={styles.exportFormat}>
        <Select
          value={format}
          disabled={disabled || pending}
          onValueChange={(value) => setFormat(value as ExportFormat)}
        >
          {trigger}
          <SelectContent>
            {/* i18n-exempt-start: file format names are not translated */}
            <SelectItem value="csv">CSV</SelectItem>
            <SelectItem value="vcf">vCard</SelectItem>
            <SelectItem value="json">JSON</SelectItem>
            {/* i18n-exempt-end */}
          </SelectContent>
        </Select>
      </span>
      <Button
        type="button"
        variant={inline ? 'neutral' : 'primary'}
        size={inline ? 'sm' : 'md'}
        besideField={inline}
        onClick={begin}
        disabled={
          disabled ||
          pending ||
          (scope === 'page' && !selectedIds.length) ||
          (scope === 'query' && total === null)
        }
      >
        {exportLabel}
      </Button>
      {progress && (progress.status === 'queued' || progress.status === 'running') ? (
        <div role="status" aria-live="polite">
          <span>{progressLabel(progress.completed, progress.total)}</span>
          <Progress
            label={progressLabel(progress.completed, progress.total)}
            statusText={progressLabel(progress.completed, progress.total)}
            value={progress.total ? progress.completed : undefined}
            max={progress.total ?? 100}
          />
        </div>
      ) : null}
      {progress?.status === 'failed' ? (
        <StateNotice kind="error" message={progress.error ?? errorLabel} />
      ) : null}
      {progress?.status === 'complete' && progress.downloadUrl ? (
        <Button
          asChild
          variant="neutral"
          size={inline ? 'sm' : 'md'}
          besideField={inline}
          leadingIcon="action.download"
        >
          <a href={progress.downloadUrl} download>
            {downloadLabel}
          </a>
        </Button>
      ) : null}
    </section>
  )
}
