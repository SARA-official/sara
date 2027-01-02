'use client'

import Link from 'next/link'
import { useTranslations } from 'next-intl'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { useParams } from 'next/navigation'
import {
  Alert,
  Badge,
  Button,
  Card,
  CodeBlock,
  PanelCard,
  StateNotice,
  type PrimitiveTone,
} from '@/design-system'
import {
  getCapabilityArtifactContent,
  getCapabilityDetail,
  getCapabilityRunSummary,
  getCapabilityTestLogs,
  listCapabilityArtifacts,
  listCapabilityEvaluations,
  listCapabilityTests,
  type CapabilityArtifactContent,
  type CapabilityArtifactEvidence,
  type CapabilityDetail,
  type CapabilityEvaluation,
  type CapabilityRunSummary,
  type CapabilityTestLogs,
  type CapabilityTestResult,
} from '@/lib/api/capabilities'
import {
  evidenceKindLabel,
  selectArtifactForRun,
  selectGeneratedCodeTest,
  testActualOutput,
} from '@/lib/capability-result-utils'
import {
  FactTile,
  JsonBlock,
  LoadingRows,
  MetricGrid,
  OperationsPage,
  ops,
} from '../../../_parts/OperationsParts'
import { STAMP, formatDisplayStamp } from '@/i18n/formats'

function formatDateTime(value?: string | null): string {
  if (!value) return 'not recorded'
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? value : formatDisplayStamp(null, date, undefined, { style: STAMP.full })
}

function formatPercent(value: string | number | null | undefined): string {
  const number = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(number)) return 'n/a'
  return `${Math.round(number * 100)}%`
}

function formatAction(value?: string | null): string {
  return value ? value.replace(/_/g, ' ') : 'none'
}

function shortValue(value?: string | null): string {
  if (!value) return 'not recorded'
  return value.length <= 14 ? value : `${value.slice(0, 10)}...${value.slice(-4)}`
}

function StatusPill({ value }: { value?: string | null }) {
  const normalized = value || 'not recorded'
  const passed =
    normalized === 'passed' ||
    normalized === 'completed' ||
    normalized === 'private_active' ||
    normalized === 'promotion_candidate'
  const failed =
    normalized === 'failed' ||
    normalized === 'blocked' ||
    normalized === 'missing' ||
    normalized === 'stale_failed'
  const tone: PrimitiveTone = passed ? 'success' : failed ? 'danger' : 'neutral'
  return (
    <Badge size="xs" tone={tone} icon={tone === 'neutral' ? false : undefined}>
      <span className={ops.capitalize}>{formatAction(normalized)}</span>
    </Badge>
  )
}

function JsonPanel({ title, value }: { title: string; value: unknown }) {
  return (
    <div className={ops.stack}>
      <p className={ops.strong}>{title}</p>
      <JsonBlock value={value} label={title} />
    </div>
  )
}

export default function CapabilityResultPage() {
  const tChat = useTranslations('chat')
  const params = useParams<{ id: string }>()
  const runId = String(params?.id || '')
  const [loading, setLoading] = useState(true)
  const [refreshing, setRefreshing] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [summary, setSummary] = useState<CapabilityRunSummary | null>(null)
  const [detail, setDetail] = useState<CapabilityDetail | null>(null)
  const [artifacts, setArtifacts] = useState<CapabilityArtifactEvidence[]>([])
  const [tests, setTests] = useState<CapabilityTestResult[]>([])
  const [evaluations, setEvaluations] = useState<CapabilityEvaluation[]>([])
  const [artifactContent, setArtifactContent] = useState<CapabilityArtifactContent | null>(null)
  const [artifactContentError, setArtifactContentError] = useState<string | null>(null)
  const [testLogs, setTestLogs] = useState<CapabilityTestLogs | null>(null)
  const [testLogsError, setTestLogsError] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)

  const load = useCallback(
    async (mode: 'initial' | 'manual') => {
      if (!runId) return
      if (mode === 'initial') setLoading(true)
      if (mode === 'manual') setRefreshing(true)
      setError(null)
      setArtifactContentError(null)
      setTestLogsError(null)
      setCopied(false)
      try {
        const loadedSummary = await getCapabilityRunSummary(runId)
        setSummary(loadedSummary)
        setDetail(null)
        setArtifacts([])
        setTests([])
        setEvaluations([])
        setArtifactContent(null)
        setTestLogs(null)

        if (!loadedSummary?.capability_id) return

        const [loadedDetail, loadedArtifacts, loadedTests, loadedEvaluations] = await Promise.all([
          getCapabilityDetail(loadedSummary.capability_id),
          listCapabilityArtifacts(loadedSummary.capability_id),
          listCapabilityTests(loadedSummary.capability_id),
          listCapabilityEvaluations(loadedSummary.capability_id),
        ])
        setDetail(loadedDetail)
        setArtifacts(loadedArtifacts)
        setTests(loadedTests)
        setEvaluations(loadedEvaluations)

        const selectedArtifact = selectArtifactForRun(loadedArtifacts, loadedSummary)
        if (selectedArtifact) {
          try {
            const content = await getCapabilityArtifactContent(
              selectedArtifact.capability_id,
              selectedArtifact.id
            )
            setArtifactContent(content)
          } catch (contentError) {
            setArtifactContentError(
              contentError instanceof Error
                ? contentError.message
                : 'Artifact source content is unavailable'
            )
          }
        }

        const selectedTest = selectGeneratedCodeTest(loadedTests, loadedSummary)
        if (selectedTest?.logs_ref) {
          try {
            const logs = await getCapabilityTestLogs(selectedTest.capability_id, selectedTest.id)
            setTestLogs(logs)
          } catch (logsError) {
            setTestLogsError(
              logsError instanceof Error
                ? logsError.message
                : 'Capability test logs are unavailable'
            )
          }
        }
      } catch (loadError) {
        setError(
          loadError instanceof Error ? loadError.message : 'Failed to load capability result'
        )
      } finally {
        setLoading(false)
        setRefreshing(false)
      }
    },
    [runId]
  )

  useEffect(() => {
    void load('initial')
  }, [load])

  const selectedArtifact = useMemo(
    () => selectArtifactForRun(artifacts, summary),
    [artifacts, summary]
  )
  const codeRunTest = useMemo(() => selectGeneratedCodeTest(tests, summary), [tests, summary])
  const failedEvaluations = useMemo(
    () =>
      evaluations.filter(
        (evaluation) =>
          !evaluation.passed &&
          (!summary?.capability_version_id ||
            evaluation.capability_version_id === summary.capability_version_id) &&
          (!summary?.attempt_id || evaluation.attempt_id === summary.attempt_id)
      ),
    [evaluations, summary]
  )

  async function copyCode() {
    if (!artifactContent?.content) return
    await navigator.clipboard.writeText(artifactContent.content)
    setCopied(true)
    window.setTimeout(() => setCopied(false), 1600)
  }

  const capabilityName =
    summary?.capability_name || detail?.capability.name || 'Capability build result'
  const buildStatus = summary?.build_state || summary?.run_status || summary?.promotion_status
  const builderHash = summary?.builder_setting?.config_hash
  const attemptLoopStatus = summary?.attempt_loop?.status

  return (
    <OperationsPage
      title={capabilityName}
      description={
        <span className={ops.row}>
          <StatusPill value={buildStatus} />
          <span className={ops.mono}>run {runId}</span>
        </span>
      }
      actions={
        <>
          <Button asChild variant="neutral" size="sm" leadingIcon="navigation.back">
            <Link href={`/operations/runs/${runId}`}>Run Detail</Link>
          </Button>
          <Button
            type="button"
            variant="neutral"
            size="sm"
            leadingIcon="action.refresh"
            onClick={() => load('manual')}
            loading={refreshing}
          >
            Refresh
          </Button>
        </>
      }
    >
      {summary?.content_restricted ? (
        <Alert description={tChat('run.restricted')} title={summary.duration_ms == null ? undefined :
          tChat('timeline.toolFailure.durationSeconds', { duration: summary.duration_ms / 1000 })} />
      ) : <MetricGrid>
        <FactTile label="Build Status" value={<StatusPill value={buildStatus} />} />
        <FactTile label="Builder Profile Hash" value={shortValue(builderHash)} />
        <FactTile label="Attempt Loop" value={<StatusPill value={attemptLoopStatus} />} />
        <FactTile
          label="Promotion Status"
          value={<StatusPill value={summary?.promotion_status} />}
        />
      </MetricGrid>}

      {error ? (
        <Alert tone="danger" icon="status.danger" description={`Capability result: ${error}`} />
      ) : null}

      {loading ? <LoadingRows label="Loading capability result" rows={5} /> : null}

      {!loading && !summary ? (
        <Alert
          tone="warning"
          icon="status.warning"
          description="No capability summary is linked to this run yet."
        />
      ) : null}

      {!loading && summary && !summary.content_restricted ? (
        <>
          <PanelCard
            title="Generated Code"
            icon="entity.codeFile"
            actions={
              <>
                {selectedArtifact ? <StatusPill value={selectedArtifact.artifact_type} /> : null}
                <Button
                  type="button"
                  variant="neutral"
                  size="sm"
                  leadingIcon={copied ? 'action.approve' : 'action.copy'}
                  onClick={copyCode}
                  disabled={!artifactContent?.content}
                >
                  {copied ? 'Copied' : 'Copy Code'}
                </Button>
              </>
            }
          >
            {!selectedArtifact ? (
              <StateNotice kind="partial" message="No artifact generated yet." />
            ) : (
              <>
                <MetricGrid>
                  <FactTile label="Runtime" value={selectedArtifact.runtime || 'n/a'} />
                  <FactTile label="Language" value={selectedArtifact.language || 'n/a'} />
                  <FactTile label="Entrypoint" value={selectedArtifact.entrypoint || 'n/a'} />
                  <FactTile
                    label="Content Hash"
                    value={shortValue(selectedArtifact.content_hash)}
                  />
                </MetricGrid>
                <JsonPanel
                  title="Static Analysis"
                  value={selectedArtifact.static_analysis_result}
                />
                {artifactContent ? (
                  <CodeBlock maxHeight="lg" wrap label="Generated Code">
                    {artifactContent.content}
                  </CodeBlock>
                ) : (
                  <Alert
                    tone="warning"
                    icon="status.warning"
                    description={`Artifact metadata exists but source content is unavailable${
                      artifactContentError ? `: ${artifactContentError}` : '.'
                    }`}
                  />
                )}
              </>
            )}
          </PanelCard>

          <PanelCard
            title="Code Run Result"
            icon="action.run"
            actions={
              codeRunTest ? (
                <>
                  <StatusPill value={codeRunTest.passed ? 'passed' : 'failed'} />
                  <StatusPill value={evidenceKindLabel(codeRunTest)} />
                </>
              ) : (
                <StatusPill value="missing" />
              )
            }
          >
            {!codeRunTest ? (
              <StateNotice
                kind="partial"
                message="No generated-code execution test recorded yet."
              />
            ) : (
              <>
                <MetricGrid columns={5}>
                  <FactTile label="Execution" value={evidenceKindLabel(codeRunTest)} />
                  <FactTile label="Score" value={formatPercent(codeRunTest.score)} />
                  <FactTile
                    label="Duration"
                    value={
                      codeRunTest.duration_ms == null ? 'n/a' : `${codeRunTest.duration_ms} ms`
                    }
                  />
                  <FactTile label="Recorded" value={formatDateTime(codeRunTest.created_at)} />
                  <FactTile label="Logs Ref" value={codeRunTest.logs_ref || 'none'} />
                </MetricGrid>
                {codeRunTest.error ? (
                  <Alert tone="danger" icon="status.danger" description={codeRunTest.error} />
                ) : null}
                <div className={ops.grid3}>
                  <JsonPanel title="Actual Output" value={testActualOutput(codeRunTest)} />
                  <JsonPanel title="Input" value={codeRunTest.test_input} />
                  <JsonPanel title="Expected Output" value={codeRunTest.expected_output} />
                </div>
                <div className={ops.stack}>
                  <div className={ops.rowBetween}>
                    <p className={ops.strong}>Isolated Process Logs</p>
                    {testLogs ? (
                      <span className={ops.meta}>
                        stdout {testLogs.stdout_bytes.toLocaleString()} bytes
                        {testLogs.stdout_truncated ? ' truncated' : ''}, stderr{' '}
                        {testLogs.stderr_bytes.toLocaleString()} bytes
                        {testLogs.stderr_truncated ? ' truncated' : ''}
                      </span>
                    ) : null}
                  </div>
                  {testLogs ? (
                    <div className={ops.grid2}>
                      <div className={ops.stack}>
                        <p className={ops.meta}>stdout</p>
                        <CodeBlock maxHeight="md" wrap label="stdout">
                          {testLogs.stdout || '(empty)'}
                        </CodeBlock>
                      </div>
                      <div className={ops.stack}>
                        <p className={ops.meta}>stderr</p>
                        <CodeBlock maxHeight="md" wrap label="stderr">
                          {testLogs.stderr || '(empty)'}
                        </CodeBlock>
                      </div>
                    </div>
                  ) : (
                    <StateNotice
                      kind="empty"
                      message={
                        codeRunTest.logs_ref
                          ? testLogsError || 'Capability test logs are unavailable.'
                          : 'No isolated-process logs were recorded for this test.'
                      }
                    />
                  )}
                </div>
              </>
            )}
          </PanelCard>

          <PanelCard
            title="Attempts"
            icon="action.retry"
            actions={<StatusPill value={summary.attempt_loop?.status} />}
          >
            {!summary.attempt_loop ? (
              <StateNotice kind="empty" message="No build/improve/test attempt loop recorded." />
            ) : (
              <>
                <MetricGrid columns={3}>
                  <FactTile
                    label="Attempts"
                    value={`${summary.attempt_loop.attempt_count}/${summary.attempt_loop.max_attempts}`}
                  />
                  <FactTile label="Sleep" value={`${summary.attempt_loop.sleep_ms} ms`} />
                  <FactTile
                    label="Blocked Reason"
                    value={formatAction(summary.attempt_loop.blocked_reason)}
                  />
                </MetricGrid>
                {summary.attempt_loop.attempts.map((attempt) => (
                  <Card key={attempt.attempt_id} size="sm">
                    <div className={ops.stack}>
                      <div className={ops.rowBetween}>
                        <p className={ops.strong}>Attempt {attempt.attempt_number}</p>
                        <div className={ops.row}>
                          <StatusPill value={attempt.test_passed ? 'test passed' : 'test failed'} />
                          <StatusPill value={attempt.status} />
                          <span className={ops.meta}>
                            score {formatPercent(attempt.evaluator_score)}
                          </span>
                        </div>
                      </div>
                      <div className={ops.grid2}>
                        <div>
                          <p className={ops.meta}>Issues</p>
                          {attempt.issues.length ? (
                            <ul className={ops.list}>
                              {attempt.issues.map((issue) => (
                                <li key={issue}>{formatAction(issue)}</li>
                              ))}
                            </ul>
                          ) : (
                            <p className={ops.text}>No issues recorded.</p>
                          )}
                        </div>
                        <div>
                          <p className={ops.meta}>Required Changes</p>
                          {attempt.required_changes.length ? (
                            <ul className={ops.list}>
                              {attempt.required_changes.map((change) => (
                                <li key={change}>{change}</li>
                              ))}
                            </ul>
                          ) : (
                            <p className={ops.text}>No changes recorded.</p>
                          )}
                        </div>
                      </div>
                    </div>
                  </Card>
                ))}
              </>
            )}
          </PanelCard>

          {failedEvaluations.length ? (
            <PanelCard title="Failed Evaluators" icon="status.warning">
              {failedEvaluations.slice(0, 5).map((evaluation) => (
                <Card key={evaluation.id} size="sm">
                  <div className={ops.stack}>
                    <div className={ops.rowBetween}>
                      <span className={ops.strong}>{formatAction(evaluation.evaluator_type)}</span>
                      <span className={ops.meta}>score {formatPercent(evaluation.score)}</span>
                    </div>
                    <JsonBlock
                      maxHeight="sm"
                      label={formatAction(evaluation.evaluator_type)}
                      value={{
                        issues: evaluation.issues,
                        required_changes: evaluation.required_changes,
                        promotion_recommendation: evaluation.promotion_recommendation,
                      }}
                    />
                  </div>
                </Card>
              ))}
            </PanelCard>
          ) : null}
        </>
      ) : null}
    </OperationsPage>
  )
}
