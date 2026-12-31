'use client'

import { useCallback, useEffect, useState } from 'react'

import { Card, Badge, PanelCard } from '@/design-system'

import {
  SemanticMemorySettingsRequestError,
  getSemanticMemorySettings,
  getSourceStatus,
  isForbidden,
  semanticMemorySettingSourceLabel,
  type SemanticMemoryEffectiveSettingsResponse,
  type SemanticMemorySourceStatusAggregate,
} from '@/lib/api/settings-semantic-memory'
import { PanelState } from './units/PanelState'
import styles from './knowledge.module.css'

/**
 * The Operations mirror of the Semantic Memory settings surface: what scope is *asked for*, what is
 * actually *in effect*, which scopes are prepared but not switched on, and how much work, cost and
 * error the knowledge runtime is carrying right now.
 *
 * Read-only on purpose. Every mutation this surface could tempt someone into lives in Settings,
 * behind the manager capability; this page shows the same truth to anyone who may see the page and
 * says out loud where the switches are.
 */

export interface KnowledgeRuntimeLoad {
  runningJobs: number
  pendingJobs: number
  failedJobs: number
  embeddingsReady: boolean
  embeddingModel: string
  embeddingPolicy: string
  currentEmbeddings: number
}

export interface KnowledgeSemanticStatusPanelProps {
  load: KnowledgeRuntimeLoad
  /** When the surrounding dashboard last got fresh data; drives the stale state. */
  lastLoadedAt: Date | null
  /** The dashboard's own refresh cadence. Older than twice this, and the view is stale. */
  refreshIntervalMs?: number
  now?: () => number
  loadSettings?: typeof getSemanticMemorySettings
  loadCoverage?: typeof getSourceStatus
}

function workloadState(load: KnowledgeRuntimeLoad): { label: string; tone: 'ok' | 'busy' } {
  if (load.runningJobs > 0) {
    return { label: `Working — ${load.runningJobs} job(s) running`, tone: 'busy' }
  }
  if (load.pendingJobs > 0) {
    return { label: `Queued — ${load.pendingJobs} job(s) waiting`, tone: 'busy' }
  }
  return { label: 'Idle — no knowledge job is running', tone: 'ok' }
}

function costState(load: KnowledgeRuntimeLoad): string {
  if (!load.embeddingsReady) {
    return 'No embedding runtime is available, so no vector cost is being incurred right now.'
  }
  return `Embeddings are billable work and they are on: model ${load.embeddingModel}, policy ${load.embeddingPolicy.replace(/_/g, ' ')}, ${load.currentEmbeddings} current vector rows.`
}

function errorState(load: KnowledgeRuntimeLoad): { label: string; tone: 'ok' | 'bad' } {
  return load.failedJobs > 0
    ? { label: `${load.failedJobs} knowledge job(s) failed`, tone: 'bad' }
    : { label: 'No failed knowledge job', tone: 'ok' }
}

function ageLabel(ms: number): string {
  const seconds = Math.round(ms / 1000)
  if (seconds < 90) return `${seconds} seconds`
  return `${Math.round(seconds / 60)} minutes`
}

export function KnowledgeSemanticStatusPanel({
  load,
  lastLoadedAt,
  refreshIntervalMs = 12_000,
  now = () => Date.now(),
  loadSettings = getSemanticMemorySettings,
  loadCoverage = getSourceStatus,
}: KnowledgeSemanticStatusPanelProps) {
  const [settings, setSettings] = useState<SemanticMemoryEffectiveSettingsResponse | null>(null)
  const [coverage, setCoverage] = useState<SemanticMemorySourceStatusAggregate | null>(null)
  const [coverageError, setCoverageError] = useState<unknown>(null)
  const [error, setError] = useState<unknown>(null)

  const read = useCallback(async () => {
    setError(null)
    setSettings(null)
    try {
      setSettings(await loadSettings())
    } catch (caught) {
      setError(caught)
    }
    setCoverageError(null)
    try {
      setCoverage(await loadCoverage())
    } catch (caught) {
      setCoverageError(caught)
    }
  }, [loadCoverage, loadSettings])

  useEffect(() => {
    void read()
  }, [read])

  const workload = workloadState(load)
  const errors = errorState(load)
  const staleAfterMs = refreshIntervalMs * 2
  const age = lastLoadedAt ? now() - lastLoadedAt.getTime() : null
  const stale = age !== null && age > staleAfterMs

  return (
    <PanelCard
      size="lg"
      data-testid="knowledge-semantic-status"
      title="Semantic memory status"
      description="What scope is in effect, what is only prepared, and how much work the knowledge runtime is carrying. Changing any of it happens in Settings → Semantic Memory, which needs the workspace AI-management capability."
    >
      {stale && age !== null ? (
        <PanelState
          kind="stale"
          testId="knowledge-status-stale"
          message={`This view last got fresh numbers ${ageLabel(age)} ago, which is older than its own refresh interval. Treat the counts below as a snapshot, not as now.`}
        />
      ) : null}

      <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
        <Card size="sm" data-testid="knowledge-status-workload">
          <div className={`${styles.label} text-sara-color-text-muted`}>Workload</div>
          <div className={`${styles.text} mt-1`}>{workload.label}</div>
        </Card>
        <Card size="sm" data-testid="knowledge-status-cost">
          <div className={`${styles.label} text-sara-color-text-muted`}>Cost</div>
          <div className={`${styles.text} mt-1`}>{costState(load)}</div>
        </Card>
        <Card size="sm" data-testid="knowledge-status-errors">
          <div className={`${styles.label} text-sara-color-text-muted`}>Errors</div>
          <div
            className={`${styles.text} mt-1 ${errors.tone === 'bad' ? 'text-sara-color-status-danger-text' : ''}`}
          >
            {errors.label}
          </div>
        </Card>
      </div>

      {error ? (
        <PanelState
          kind={isForbidden(error) ? 'blocked' : 'failed'}
          testId="knowledge-scope-state"
          message={
            isForbidden(error)
              ? 'The configured scope is readable by workspace managers only. The runtime numbers above are still yours to see.'
              : error instanceof Error
                ? error.message
                : 'The semantic memory configuration could not be read.'
          }
          code={error instanceof SemanticMemorySettingsRequestError ? error.code : null}
          onRetry={() => void read()}
        />
      ) : settings === null ? (
        <PanelState
          kind="loading"
          testId="knowledge-scope-state"
          message="Reading the configured semantic memory scope…"
        />
      ) : (
        <div className="space-y-2" data-testid="knowledge-scope-summary">
          <div className="flex flex-wrap items-center gap-2">
            <Badge size="xs" icon={false}>
              Requested: {semanticMemorySettingSourceLabel(settings.source)}
            </Badge>
            <Badge size="xs" icon={false}>
              Effective scope: {settings.effective_settings.scope.effectiveKind}
            </Badge>
            <Badge size="xs" icon={settings.editable ? 'action.edit' : 'action.lock'}>
              {settings.editable
                ? 'You may change this in Settings'
                : 'Changing this needs a workspace manager'}
            </Badge>
          </div>
          <p className={`${styles.text} text-sara-color-text-muted`}>
            {settings.requested_settings
              ? 'This workspace has its own override stored; the effective values above are what the runtime actually uses.'
              : 'No workspace override is stored, so the effective values above come straight from the platform default.'}
          </p>
          <p
            className={`${styles.text} text-sara-color-text-muted`}
            data-testid="knowledge-runtime-activation"
          >
            Runtime activation: {settings.runtime_activation.state} (
            {settings.runtime_activation.reason_code.replace(/_/g, ' ')}).
          </p>
          <ul className="space-y-1" data-testid="knowledge-passive-scopes">
            {settings.scope_modes.map((mode) => (
              <li key={mode.kind} className={styles.text}>
                <span className={styles.strong}>{mode.label}</span>
                <span className="text-sara-color-text-muted">
                  {' '}
                  — {mode.status === 'effective' ? 'in effect now' : 'prepared, not switched on'} (
                  {mode.reason_code.replace(/_/g, ' ')})
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {coverageError ? (
        <PanelState
          kind={isForbidden(coverageError) ? 'blocked' : 'failed'}
          testId="knowledge-coverage-state"
          message={
            isForbidden(coverageError)
              ? 'Source coverage is a manager-only read in this workspace.'
              : 'I could not read source coverage, so I will not claim it is complete.'
          }
          code={
            coverageError instanceof SemanticMemorySettingsRequestError ? coverageError.code : null
          }
          onRetry={() => void read()}
        />
      ) : coverage ? (
        <p
          className={`${styles.text} text-sara-color-text-muted`}
          data-testid="knowledge-coverage-summary"
        >
          {coverage.limitations.length === 0 && !coverage.force_partial
            ? 'Source coverage is complete: nothing is holding a read back.'
            : `Source coverage is ${coverage.force_partial ? 'partial' : 'complete'}${coverage.stale ? ' and stale' : ''} — ${coverage.limitations.join(', ') || 'no limitation code reported'}.`}
        </p>
      ) : (
        // Not loaded yet is its own answer. Rendering nothing here would read as "coverage is
        // fine", which is the one thing a status surface must never say by omission.
        <PanelState
          kind="loading"
          testId="knowledge-coverage-state"
          message="Reading source coverage… until this answers I cannot tell you whether anything is holding a read back."
        />
      )}
    </PanelCard>
  )
}
