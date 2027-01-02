'use client'

import { useTranslations } from 'next-intl'
import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  Alert,
  Badge,
  Button,
  Card,
  PanelCard,
  StatTile,
  StateNotice,
  type PrimitiveTone,
} from '@/design-system'
import {
  getSettingsLogs,
  type AutomationLogEntry,
  type ProposalLogEntry,
} from '@/lib/api/settings-logs'
import { JsonBlock, LoadingRows, MetricGrid, OperationsPage, ops } from '../_parts/OperationsParts'
import { STAMP, formatDisplayStamp } from '@/i18n/formats'

function formatDateTime(value: string | null): string {
  if (!value) return '—'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value
  return formatDisplayStamp(null, date, undefined, { style: STAMP.full })
}

function automationStatusTone(status: AutomationLogEntry['status']): PrimitiveTone {
  switch (status) {
    case 'success':
      return 'success'
    case 'partial':
      return 'warning'
    case 'running':
    case 'queued':
      return 'info'
    case 'failed':
    case 'blocked':
      return 'danger'
    default:
      return 'neutral'
  }
}

function proposalStatusTone(status: ProposalLogEntry['status']): PrimitiveTone {
  switch (status) {
    case 'accepted':
    case 'executed':
      return 'success'
    case 'proposed':
    case 'draft':
      return 'info'
    case 'cancelled':
      return 'warning'
    case 'rejected':
      return 'danger'
    default:
      return 'neutral'
  }
}

export default function SettingsLogsPage() {
  const t = useTranslations('common')
  const [automationLogs, setAutomationLogs] = useState<AutomationLogEntry[]>([])
  const [proposalLogs, setProposalLogs] = useState<ProposalLogEntry[]>([])
  const [loading, setLoading] = useState(true)
  const [refreshing, setRefreshing] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const loadLogs = useCallback(async (showSpinner: boolean) => {
    if (showSpinner) {
      setRefreshing(true)
    } else {
      setLoading(true)
    }

    setError(null)
    try {
      const response = await getSettingsLogs({
        automationLimit: 100,
        proposalLimit: 100,
      })
      setAutomationLogs(response.automation_logs)
      setProposalLogs(response.proposal_logs)
    } catch (loadError) {
      setError(loadError instanceof Error ? loadError.message : 'Failed to load logs')
    } finally {
      setLoading(false)
      setRefreshing(false)
    }
  }, [])

  useEffect(() => {
    void loadLogs(false)
  }, [loadLogs])

  const automationStats = useMemo(() => {
    return {
      total: automationLogs.length,
      success: automationLogs.filter((log) => log.status === 'success').length,
      partial: automationLogs.filter((log) => log.status === 'partial').length,
      failed: automationLogs.filter((log) => log.status === 'failed' || log.status === 'blocked')
        .length,
    }
  }, [automationLogs])

  const proposalStats = useMemo(() => {
    return {
      total: proposalLogs.length,
      proposed: proposalLogs.filter((log) => log.status === 'proposed' || log.status === 'draft')
        .length,
      accepted: proposalLogs.filter((log) => log.status === 'accepted').length,
      executed: proposalLogs.filter((log) => log.status === 'executed').length,
    }
  }, [proposalLogs])

  return (
    <OperationsPage
      title="Logs"
      description="Unified log history for Automation runs and AI Proposal activity used by Autonomy."
      actions={
        <Button
          variant="neutral"
          size="sm"
          leadingIcon="action.refresh"
          onClick={() => loadLogs(true)}
          loading={refreshing}
        >
          {refreshing ? 'Refreshing...' : 'Refresh'}
        </Button>
      }
    >
      {error ? <Alert tone="danger" icon="status.danger" description={`Logs: ${error}`} /> : null}

      <PanelCard title="Automation Run Logs" icon="navigation.activity">
        <MetricGrid>
          <StatTile size="sm" label="Total" value={automationStats.total} />
          <StatTile size="sm" label="Success" value={automationStats.success} />
          <StatTile size="sm" label="Partial" value={automationStats.partial} />
          <StatTile size="sm" label="Failed/Blocked" value={automationStats.failed} />
        </MetricGrid>

        {automationLogs.some(log => log.content_restricted) ? (
          <Alert description={t('automationErrorRestricted')} />
        ) : null}
        {loading ? (
          <LoadingRows label="Loading automation logs" />
        ) : automationLogs.length === 0 ? (
          <StateNotice kind="empty" message="No automation logs yet." />
        ) : (
          <div className={ops.stack}>
            {automationLogs.map((log) => (
              <Card key={log.id} size="sm">
                <div className={ops.stackTight}>
                  <div className={ops.row}>
                    <span className={ops.strong}>{log.automation_name}</span>
                    <Badge size="xs" tone={automationStatusTone(log.status)}>
                      {log.status}
                    </Badge>
                  </div>
                  <p className={ops.meta}>
                    {formatDateTime(log.started_at)} · input {log.input_count} · output{' '}
                    {log.output_count}
                  </p>
                  <p className={ops.meta}>Trace: {log.trace_id}</p>
                  {log.error ? (
                    <JsonBlock
                      value={log.error}
                      maxHeight="none"
                      label={`Error ${log.automation_name}`}
                    />
                  ) : null}
                </div>
              </Card>
            ))}
          </div>
        )}
      </PanelCard>

      <PanelCard title="AI Proposal Activity Logs" icon="navigation.proposals">
        <MetricGrid>
          <StatTile size="sm" label="Total" value={proposalStats.total} />
          <StatTile size="sm" label="Proposed" value={proposalStats.proposed} />
          <StatTile size="sm" label="Accepted" value={proposalStats.accepted} />
          <StatTile size="sm" label="Executed" value={proposalStats.executed} />
        </MetricGrid>

        {loading ? (
          <LoadingRows label="Loading proposal logs" />
        ) : proposalLogs.length === 0 ? (
          <StateNotice kind="empty" message="No proposal logs yet." />
        ) : (
          <div className={ops.stack}>
            {proposalLogs.map((log) => (
              <Card key={log.id} size="sm">
                <div className={ops.stackTight}>
                  <div className={ops.row}>
                    <span className={ops.strong}>{log.type}</span>
                    <Badge size="xs" tone={proposalStatusTone(log.status)}>
                      {log.status}
                    </Badge>
                  </div>
                  <p className={ops.meta}>Agent: {log.agent_name || log.agent_id}</p>
                  <p className={ops.meta}>
                    Feature: {log.source_feature || '—'} · Route: {log.source_route || '—'}
                  </p>
                  <p className={ops.meta}>Updated: {formatDateTime(log.updated_at)}</p>
                </div>
              </Card>
            ))}
          </div>
        )}
      </PanelCard>
    </OperationsPage>
  )
}
