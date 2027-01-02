'use client'

import Link from 'next/link'
import { useTranslations } from 'next-intl'
import { useEffect, useState } from 'react'
import {
  Alert,
  Button,
  Card,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  cn,
} from '@/design-system'
import {
  getAgentRuntimeRunsPage,
  type AgentRuntimeRunListPage,
  type AgentRuntimeRunListRow,
  type AgentRuntimeRunListStatus,
} from '@/lib/api/agent-runtime'
import { LoadingRows, OperationsPage, SelectField, ops } from '../../_parts/OperationsParts'
import { STAMP, formatDisplayStamp } from '@/i18n/formats'

type SourceFilter = 'all' | 'chat' | 'task' | 'chore' | 'research'
type StatusFilter = 'all' | AgentRuntimeRunListStatus

const PAGE_SIZE = 50

function formatTimestamp(value: string | null) {
  if (!value) return '—'
  const date = new Date(value)
  return Number.isNaN(date.getTime())
    ? value
    : formatDisplayStamp(null, date, undefined, { style: STAMP.mediumSeconds })
}

function formatDuration(milliseconds: number) {
  const seconds = Math.floor(milliseconds / 1000)
  const hours = Math.floor(seconds / 3600)
  const minutes = Math.floor((seconds % 3600) / 60)
  const remainder = seconds % 60
  if (hours) return `${hours}h ${minutes}m`
  if (minutes) return `${minutes}m ${remainder}s`
  return `${remainder}s`
}

function formatMicros(micros: string, currency: string | null) {
  try {
    const amount = BigInt(micros)
    const absolute = amount < 0n ? -amount : amount
    const whole = absolute / 1_000_000n
    const fraction = (absolute % 1_000_000n).toString().padStart(6, '0').replace(/0+$/, '')
    const value = `${amount < 0n ? '-' : ''}${whole}${fraction ? `.${fraction}` : ''}`
    return `${currency ?? 'Unknown currency'} ${value}`
  } catch {
    return `${currency ?? 'Unknown currency'} amount unavailable`
  }
}

function formatCost(run: AgentRuntimeRunListRow) {
  if (run.cost.status === 'unknown') return 'Unknown'
  const amounts = run.cost.amounts.map(
    (amount) =>
      `${amount.quality === 'estimated' ? '~' : ''}${formatMicros(amount.amount_micros, amount.currency)}`
  )
  if (!amounts.length) {
    return run.cost.attempt_count === 0 ? '0 (no provider calls)' : 'Unknown'
  }
  const value = amounts.join(' · ')
  return run.cost.status === 'incomplete' ? `${value} · incomplete` : value
}

function formatRunStatus(run: AgentRuntimeRunListRow) {
  if (run.status === 'running') return 'Running'
  if (run.status === 'failed') return 'Failed'
  return run.decision_state_after ? `Ended · ${run.decision_state_after}` : 'Ended · state unknown'
}

export default function AgentRuntimeRunsPage() {
  const t = useTranslations('work')
  const runText = useTranslations('chat.run')
  const [source, setSource] = useState<SourceFilter>('all')
  const [status, setStatus] = useState<StatusFilter>('all')
  const [pageCursors, setPageCursors] = useState<Array<string | null>>([null])
  const [page, setPage] = useState<AgentRuntimeRunListPage | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [reloadVersion, setReloadVersion] = useState(0)
  const cursor = pageCursors[pageCursors.length - 1] ?? undefined

  useEffect(() => {
    let current = true
    setLoading(true)
    setError(null)
    void getAgentRuntimeRunsPage({
      source: source === 'all' ? undefined : source,
      status: status === 'all' ? undefined : status,
      cursor,
      limit: PAGE_SIZE,
    })
      .then((result) => {
        if (current) setPage(result)
      })
      .catch((loadError: unknown) => {
        if (current) {
          setError(loadError instanceof Error ? loadError.message : 'Could not load agent runs')
          setPage(null)
        }
      })
      .finally(() => {
        if (current) setLoading(false)
      })

    return () => {
      current = false
    }
  }, [source, status, cursor, reloadVersion])

  function changeSource(value: SourceFilter) {
    setSource(value)
    setPageCursors([null])
  }

  function changeStatus(value: StatusFilter) {
    setStatus(value)
    setPageCursors([null])
  }

  function reload() {
    setPageCursors([null])
    setReloadVersion((value) => value + 1)
  }

  function goNext() {
    if (page?.has_more && page.next_cursor) {
      setPageCursors((previous) => [...previous, page.next_cursor])
    }
  }

  function goPrevious() {
    setPageCursors((previous) => (previous.length > 1 ? previous.slice(0, -1) : previous))
  }

  return (
    <OperationsPage
      wide
      title="Agent Runs"
      description="Browse every recorded agent run. Pages load on demand, and each row keeps the recorded run end state and stop reason visible."
      actions={
        <Button
          variant="neutral"
          size="sm"
          leadingIcon="action.refresh"
          onClick={reload}
          loading={loading}
        >
          Reload
        </Button>
      }
    >
      <div className={ops.filters}>
        <SelectField
          label="Source"
          value={source}
          onValueChange={(value) => changeSource(value as SourceFilter)}
          options={[
            { value: 'all', label: 'All sources' },
            { value: 'chat', label: 'Chat' },
            { value: 'task', label: 'Task' },
            { value: 'chore', label: 'Chore' },
            { value: 'research', label: 'Research' },
          ]}
        />
        <SelectField
          label="Status"
          value={status}
          onValueChange={(value) => changeStatus(value as StatusFilter)}
          options={[
            { value: 'all', label: 'All statuses' },
            { value: 'running', label: 'Running' },
            { value: 'ended', label: 'Ended' },
            { value: 'failed', label: 'Failed' },
            { value: 'abandoned', label: t('reads.runStatuses.abandoned') },
          ]}
        />
      </div>

      {error ? (
        <Alert tone="danger" icon="status.danger" description={`Agent runs: ${error}`} />
      ) : null}

      {page?.runs.some(run => run.content_restricted) ? (
        <Alert description={runText('restricted')} />
      ) : null}

      {loading && !page ? (
        <LoadingRows label="Loading runs" rows={8} />
      ) : page ? (
        <Card flush>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Source</TableHead>
                <TableHead>Started</TableHead>
                <TableHead>Ended</TableHead>
                <TableHead>Duration</TableHead>
                <TableHead>Status</TableHead>
                <TableHead>Model</TableHead>
                <TableHead>Cost</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody
              emptyColumnCount={7}
              emptyState={{
                state: 'empty',
                title: 'No runs match these filters.',
                description: null,
              }}
            >
              {page.runs.map((run) => (
                <RunRow key={run.id} run={run} />
              ))}
            </TableBody>
          </Table>
        </Card>
      ) : null}

      <div className={ops.rowEnd}>
        <span className={ops.meta}>Page {pageCursors.length}</span>
        <Button
          variant="neutral"
          size="sm"
          onClick={goPrevious}
          disabled={loading || pageCursors.length <= 1}
        >
          Previous
        </Button>
        <Button variant="neutral" size="sm" onClick={goNext} disabled={loading || !page?.has_more}>
          Next
        </Button>
      </div>
    </OperationsPage>
  )
}

function RunRow({ run }: { run: AgentRuntimeRunListRow }) {
  const t = useTranslations('work')
  const entity = `${run.source_entity_type} · ${run.source_entity_id.slice(0, 8)}`
  return (
    <TableRow>
      <TableCell className={ops.nowrap}>
        <div className={ops.stackTight}>
          <span className={ops.capitalize}>{run.source}</span>
          {run.source_href ? (
            <Link
              href={run.source_href}
              title={`${run.source_entity_type} ${run.source_entity_id}`}
              className={cn(ops.meta, ops.link)}
            >
              {entity}
            </Link>
          ) : (
            <div className={ops.meta} title={run.source_entity_id}>
              {entity}
            </div>
          )}
        </div>
      </TableCell>
      <TableCell className={ops.nowrap} title={run.started_at}>
        {formatTimestamp(run.started_at)}
      </TableCell>
      <TableCell className={ops.nowrap} title={run.finished_at ?? undefined}>
        {formatTimestamp(run.finished_at)}
      </TableCell>
      <TableCell className={ops.nowrap}>{formatDuration(run.duration_ms)}</TableCell>
      <TableCell>
        <div className={ops.statusCell}>
          <div>
            {run.status === 'abandoned' ? t('reads.runStatuses.abandoned') : formatRunStatus(run)}
          </div>
          {run.stop_reason ? (
            <code className={cn(ops.meta, ops.mono)}>{run.stop_reason}</code>
          ) : null}
        </div>
      </TableCell>
      <TableCell title={`Model from ${run.model_source}`}>
        <div className={ops.statusCell}>
          {run.models.length ? run.models.join(', ') : 'Unknown'}
        </div>
      </TableCell>
      <TableCell>
        <div className={ops.statusCell}>{formatCost(run)}</div>
      </TableCell>
    </TableRow>
  )
}
