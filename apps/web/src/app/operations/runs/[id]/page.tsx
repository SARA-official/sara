'use client'

import Link from 'next/link'
import { useTranslations } from 'next-intl'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { useParams } from 'next/navigation'
import { getApiBaseUrl } from '@/lib/api-config'
import { getAuthHeaders } from '@/lib/auth-utils'
import { Alert, Badge, Button, Card, PanelCard, StateNotice, cn, type PrimitiveTone } from '@/design-system'
import {
  getCapabilityDetail,
  getCapabilityRunSummary,
  listCapabilityEvaluations,
  listCapabilityPromotions,
  listCapabilityTests,
  type CapabilityDetail,
  type CapabilityEvaluation,
  type CapabilityPromotion,
  type CapabilityRunSummary,
  type CapabilityTestResult,
} from '@/lib/api/capabilities'
import {
  FactTile,
  LoadingRows,
  MetricGrid,
  OperationsPage,
  ops,
} from '../../_parts/OperationsParts'
import { STAMP, formatDisplayStamp } from '@/i18n/formats'

type RunDetailPayload = {
  run: {
    id: string
    content_restricted?: boolean
    duration_ms?: number
    status: 'planning' | 'running' | 'paused' | 'needs_input' | 'completed' | 'failed'
    goal: string
    run_type?: string | null
    hat_name?: string | null
    acting_agent_name?: string | null
    current_step: number
    max_steps: number
    total_cost_microcents?: number | null
    budget_limit_microcents?: number | null
    last_error?: string | null
    capability_summary?: CapabilityRunSummary | null
    updated_at: string
  }
  triage?: {
    urgency_score?: number | null
    importance_score?: number | null
    effort_score?: number | null
    risk_score?: number | null
    quadrant?: string | null
    next_action?: string | null
  }
  pointers?: {
    last_step_id?: string | null
    last_action_log_id?: string | null
    last_step_phase?: string | null
    last_step_intent_key?: string | null
  }
  steps: Array<{
    id: string
    step_number: number
    phase: string
    reasoning_summary?: string | null
    intent_key: string | null
    intent_payload?: unknown
    intent_result?: unknown
    action_log_id: string | null
    created_at: string
  }>
  todos: Array<{
    id: string
    description: string
    status: string
    assigned_agent_id: string | null
    updated_at: string
  }>
  events: Array<{
    id: string
    type: string
    status: string
    created_at: string
    payload: unknown
  }>
  action_logs: Array<{
    step_id: string
    step_number: number
    intent_key: string | null
    action_log: {
      id: string
      trace_id: string
      source: string
      status: string
      actor_type: string
      actor_id: string
      created_at: string
      intent_json?: unknown
      result_json?: unknown
      error: unknown
    }
  }>
}

type CapabilityRunEvidence = {
  summary: CapabilityRunSummary | null
  detail: CapabilityDetail | null
  tests: CapabilityTestResult[]
  evaluations: CapabilityEvaluation[]
  promotions: CapabilityPromotion[]
}

function formatDate(value?: string | null): string {
  if (!value) return '—'
  const d = new Date(value)
  if (Number.isNaN(d.getTime())) return value
  return formatDisplayStamp(null, d, undefined, { style: STAMP.full })
}

function formatBudget(limit?: number | null): string {
  if (!limit || limit <= 0) return 'unlimited'
  return `${limit.toLocaleString()} µc`
}

function extractCreatedTaskTitlesFromResult(result: unknown): string[] {
  if (!result || typeof result !== 'object') return []
  const value = result as Record<string, unknown>
  const data = Array.isArray(value.data) ? value.data : []
  const titles: string[] = []
  for (const item of data) {
    if (!item || typeof item !== 'object') continue
    const typed = item as Record<string, unknown>
    if (typed.type !== 'task.create.result') continue
    const task = typed.task
    if (!task || typeof task !== 'object') continue
    const title = (task as Record<string, unknown>).title
    if (typeof title === 'string' && title.trim().length > 0) {
      titles.push(title.trim())
    }
  }
  return titles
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
  if (!value) return 'none'
  return value.length <= 12 ? value : `${value.slice(0, 8)}...${value.slice(-4)}`
}

function isSideEffecting(value?: string | null): boolean {
  return Boolean(value && value !== 'none' && value !== 'read_only')
}

function isTerminalRunStatus(value?: string | null): boolean {
  return value === 'completed' || value === 'failed'
}

function recordFrom(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function arrayFrom(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

function numberFrom(value: unknown): number | null {
  const number = Number(value)
  return Number.isFinite(number) ? number : null
}

function testDataSource(test: CapabilityTestResult): Record<string, unknown> {
  const input = recordFrom(test.test_input)
  const output = recordFrom(test.actual_output)
  const metadata = recordFrom(output.metadata)
  return recordFrom(input.real_data_source ?? metadata.real_data_source)
}

function testCandidateCount(test: CapabilityTestResult): number | null {
  const output = recordFrom(test.actual_output)
  const data = recordFrom(output.data)
  const count = numberFrom(data.candidate_count)
  if (count != null) return count
  const newsletterCandidates = arrayFrom(data.newsletter_candidates)
  if (newsletterCandidates.length > 0) return newsletterCandidates.length
  const candidates = arrayFrom(data.candidates)
  return candidates.length > 0 ? candidates.length : null
}

function compactTerms(value: unknown): string {
  const terms = Array.isArray(value) ? value.map((item) => String(item)).filter(Boolean) : []
  return terms.slice(0, 14).join(', ')
}

function summaryDataPlanTerms(summary: CapabilityRunSummary): string {
  const dataPlan = recordFrom(summary.data_plan)
  const localeTerms = Array.isArray(dataPlan.locale_terms) ? dataPlan.locale_terms : []
  if (localeTerms.length > 0) return compactTerms(localeTerms)
  const signals = arrayFrom(dataPlan.signals).map(recordFrom)
  return compactTerms(signals.flatMap((signal) => arrayFrom(signal.terms)))
}

function testLabel(test: CapabilityTestResult): string {
  const source = testDataSource(test)
  if (source.table === 'email_message') return 'Real email data'
  if (test.test_type === 'golden_case') return 'Golden case'
  return 'Representative fixture'
}

/** The state word of a run, build or attempt, with the tone the word stands for. */
function StateBadge({ value }: { value?: string | null }) {
  const tone: PrimitiveTone | null =
    value === 'completed' || value === 'passed' || value === 'done'
      ? 'success'
      : value === 'failed' || value === 'blocked'
        ? 'danger'
        : value === 'needs_input' || value === 'paused'
          ? 'warning'
          : value === 'running' || value === 'planning'
            ? 'info'
            : null
  return (
    <Badge size="xs" tone={tone ?? 'neutral'} icon={tone ? undefined : false}>
      <span className={ops.capitalize}>{formatAction(value)}</span>
    </Badge>
  )
}

export default function RunDetailPage() {
  const tChat = useTranslations('chat')
  const params = useParams<{ id: string }>()
  const runId = String(params?.id || '')
  const [loading, setLoading] = useState(true)
  const [refreshing, setRefreshing] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [detail, setDetail] = useState<RunDetailPayload | null>(null)
  const [capabilityEvidence, setCapabilityEvidence] = useState<CapabilityRunEvidence>({
    summary: null,
    detail: null,
    tests: [],
    evaluations: [],
    promotions: [],
  })
  const [capabilityError, setCapabilityError] = useState<string | null>(null)

  const load = useCallback(
    async (mode: 'initial' | 'manual' | 'poll') => {
      if (!runId) return
      if (mode === 'manual') setRefreshing(true)
      if (mode === 'initial') setLoading(true)
      setError(null)
      try {
        const headers = await getAuthHeaders()
        const response = await fetch(`${getApiBaseUrl()}/api/agentic/runs/${runId}/detail`, {
          headers,
          cache: 'no-store',
        })
        const payload = await response.json().catch(() => null)
        if (!response.ok) {
          throw new Error(
            payload?.error?.message || payload?.message || 'Failed to load run detail'
          )
        }
        setDetail(payload)
        setCapabilityError(null)
        if (payload?.run?.run_type === 'capability_build' && !payload.run.content_restricted) {
          try {
            const summary =
              payload.run.capability_summary ?? (await getCapabilityRunSummary(payload.run.id))
            if (summary?.capability_id) {
              const [capabilityDetail, tests, evaluations, promotions] = await Promise.all([
                getCapabilityDetail(summary.capability_id),
                listCapabilityTests(summary.capability_id),
                listCapabilityEvaluations(summary.capability_id),
                listCapabilityPromotions(summary.capability_id),
              ])
              setCapabilityEvidence({
                summary,
                detail: capabilityDetail,
                tests,
                evaluations,
                promotions,
              })
            } else {
              setCapabilityEvidence({
                summary,
                detail: null,
                tests: [],
                evaluations: [],
                promotions: [],
              })
            }
          } catch (capabilityLoadError) {
            setCapabilityError(
              capabilityLoadError instanceof Error
                ? capabilityLoadError.message
                : 'Failed to load capability build evidence'
            )
          }
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Failed to load run detail')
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

  useEffect(() => {
    if (!detail || isTerminalRunStatus(detail.run.status)) return undefined
    const timer = window.setInterval(() => {
      void load('poll')
    }, 3000)
    return () => window.clearInterval(timer)
  }, [detail, load])

  const doneCount = useMemo(
    () => detail?.todos.filter((todo) => todo.status === 'done').length ?? 0,
    [detail]
  )
  const currentTests = useMemo(() => {
    const summary = capabilityEvidence.summary
    if (!summary) return []
    return capabilityEvidence.tests.filter(
      (test) =>
        test.capability_version_id === summary.capability_version_id &&
        (!summary.attempt_id || test.attempt_id === summary.attempt_id)
    )
  }, [capabilityEvidence.summary, capabilityEvidence.tests])
  const currentEvaluations = useMemo(() => {
    const summary = capabilityEvidence.summary
    if (!summary) return []
    return capabilityEvidence.evaluations.filter(
      (evaluation) =>
        evaluation.capability_version_id === summary.capability_version_id &&
        (!summary.attempt_id || evaluation.attempt_id === summary.attempt_id)
    )
  }, [capabilityEvidence.summary, capabilityEvidence.evaluations])
  const failedEvaluations = useMemo(
    () => currentEvaluations.filter((evaluation) => !evaluation.passed),
    [currentEvaluations]
  )
  const passedTests = currentTests.filter((test) => test.passed).length
  const failedTests = currentTests.length - passedTests
  const isCapabilityBuild = detail?.run.run_type === 'capability_build'
  const autoRefreshActive = Boolean(detail && !isTerminalRunStatus(detail.run.status))
  const reviewRequired =
    isCapabilityBuild &&
    (failedEvaluations.length > 0 ||
      capabilityEvidence.summary?.next_action === 'review_failed_evaluators' ||
      capabilityEvidence.summary?.next_action ===
        'human_review_required_for_side_effecting_workflow')

  const capability = capabilityEvidence.summary
  const dataPlan = recordFrom(capability?.data_plan)
  const retrieval = recordFrom(capability?.retrieval_evidence)

  return (
    <OperationsPage
      title={isCapabilityBuild ? 'Capability Build Run Detail' : 'Execution Run Detail'}
      description={<span className={ops.mono}>{runId}</span>}
      actions={
        <>
          {autoRefreshActive ? <span className={ops.meta}>Auto-refresh while running</span> : null}
          <Button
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
      {error ? (
        <Alert tone="danger" icon="status.danger" description={`Run detail: ${error}`} />
      ) : null}

      {loading && !detail ? <LoadingRows label="Loading run detail" rows={5} /> : null}

      {detail?.run.content_restricted ? (
        <Card>
          <div className={ops.row}>
            <StateBadge value={detail.run.status} />
            <span>{formatDate(detail.run.updated_at)}</span>
            {detail.run.duration_ms != null ? (
              <span>{tChat('timeline.toolFailure.durationSeconds', { duration: detail.run.duration_ms / 1000 })}</span>
            ) : null}
          </div>
          <Alert description={tChat('run.restricted')} />
        </Card>
      ) : detail ? (
        <>
          <Card>
            <div className={ops.stack}>
              <div className={ops.row}>
                <StateBadge value={detail.run.status} />
                <span className={ops.meta}>Step {detail.run.current_step}</span>
                <span className={ops.meta}>Hat: {detail.run.hat_name || 'Unassigned'}</span>
                <span className={ops.meta}>
                  Agent: {detail.run.acting_agent_name || 'Unassigned'}
                </span>
              </div>
              <p className={ops.goal}>{detail.run.goal}</p>
              <div className={cn(ops.facts, ops.factsSmall)}>
                <span>Updated: {formatDate(detail.run.updated_at)}</span>
                <span>
                  Budget: {(detail.run.total_cost_microcents ?? 0).toLocaleString()} /{' '}
                  {formatBudget(detail.run.budget_limit_microcents)}
                </span>
                <span>
                  Todos done: {doneCount}/{detail.todos.length}
                </span>
              </div>
              {detail.run.last_error ? (
                <Alert
                  tone="warning"
                  density="compact"
                  icon="status.warning"
                  description={detail.run.last_error}
                />
              ) : null}
            </div>
          </Card>

          {isCapabilityBuild ? (
            <PanelCard
              title="Capability Build Result"
              icon="entity.codeFile"
              description="This run built and evaluated a capability candidate. Canary execution is a separate step after promotion."
              actions={
                <>
                  <Button asChild variant="secondary" size="sm" leadingIcon="entity.codeFile">
                    <Link href={`/operations/runs/${runId}/capability-result`}>
                      Open Build Result
                    </Link>
                  </Button>
                  <Button asChild variant="neutral" size="sm">
                    <Link
                      href={`/operations/capabilities?runId=${encodeURIComponent(runId)}${
                        capability?.capability_id
                          ? `&capabilityId=${encodeURIComponent(capability.capability_id)}`
                          : ''
                      }`}
                    >
                      Open Capability Engine
                    </Link>
                  </Button>
                </>
              }
            >
              {capabilityError ? (
                <Alert
                  tone="warning"
                  density="compact"
                  icon="status.warning"
                  description={capabilityError}
                />
              ) : null}

              {capability ? (
                <>
                  <div className={ops.row}>
                    <span className={ops.strong}>{capability.capability_name}</span>
                    <StateBadge value={capability.promotion_status} />
                  </div>
                  <MetricGrid>
                    <FactTile label="Score" value={formatPercent(capability.evaluator_score)} />
                    <FactTile
                      label="Tests"
                      value={`${passedTests} passed / ${failedTests} failed`}
                    />
                    <FactTile label="Side effects" value={capability.side_effect_level} />
                    <FactTile label="Runtime" value={capability.runtime_type} />
                  </MetricGrid>
                  <Card size="sm">
                    <p className={ops.text}>
                      Next action:{' '}
                      <span className={ops.strong}>{formatAction(capability.next_action)}</span>
                    </p>
                  </Card>
                  {capability.data_plan ? (
                    <Card size="sm">
                      <div className={ops.stack}>
                        <div className={ops.rowBetween}>
                          <span className={ops.strong}>Thinking / Data Plan</span>
                          <span className={ops.meta}>{String(dataPlan.source || 'unknown')}</span>
                        </div>
                        <div className={cn(ops.facts, ops.factsSmall)}>
                          <span>
                            generated by{' '}
                            {String(recordFrom(dataPlan.generated_by).source || 'unknown')}
                          </span>
                          <span>coverage {String(dataPlan.mode || 'unknown')}</span>
                          <span>
                            dedupe by {String(recordFrom(dataPlan.dedupe).key || 'unknown')}
                          </span>
                        </div>
                        {summaryDataPlanTerms(capability) ? (
                          <p className={ops.meta}>Signals: {summaryDataPlanTerms(capability)}</p>
                        ) : null}
                        {capability.retrieval_evidence ? (
                          <p className={ops.meta}>
                            Retrieval: {Number(retrieval.source_row_count ?? 0).toLocaleString()}{' '}
                            total, {Number(retrieval.matched_row_count ?? 0).toLocaleString()}{' '}
                            matched, {Number(retrieval.analyzed_row_count ?? 0).toLocaleString()}{' '}
                            analyzed, coverage {String(retrieval.coverage_status || 'unknown')}.
                          </p>
                        ) : null}
                      </div>
                    </Card>
                  ) : null}
                  <Card size="sm">
                    <div className={ops.stack}>
                      <div className={ops.rowBetween}>
                        <span className={ops.strong}>Evidence tests</span>
                        <span className={ops.meta}>
                          {currentTests.length} current-version test
                          {currentTests.length === 1 ? '' : 's'}
                        </span>
                      </div>
                      {currentTests.length === 0 ? (
                        <StateNotice
                          kind="empty"
                          message="No tests are linked to this capability version yet."
                        />
                      ) : null}
                      <ul className={ops.rows}>
                        {currentTests.map((test) => {
                          const source = testDataSource(test)
                          const sourceRows = numberFrom(source.source_row_count)
                          const matchedRows = numberFrom(source.matched_row_count)
                          const analyzedRows = numberFrom(source.analyzed_row_count)
                          const candidateCount = testCandidateCount(test)
                          const isRealEmail = source.table === 'email_message'
                          return (
                            <li key={test.id} className={ops.stackTight}>
                              <div className={ops.row}>
                                <span className={ops.strong}>{testLabel(test)}</span>
                                <Badge size="xs" tone={test.passed ? 'success' : 'danger'}>
                                  {test.passed ? 'passed' : 'failed'}
                                </Badge>
                                <span className={ops.meta}>{formatAction(test.test_type)}</span>
                                {candidateCount != null ? (
                                  <span className={ops.meta}>{candidateCount} candidates</span>
                                ) : null}
                                {test.duration_ms != null ? (
                                  <span className={ops.meta}>{test.duration_ms} ms</span>
                                ) : null}
                              </div>
                              {isRealEmail ? (
                                <p className={ops.meta}>
                                  Data plan scanned {sourceRows ?? 'n/a'} tenant{' '}
                                  <code className={ops.mono}>email_message</code> rows, matched{' '}
                                  {matchedRows ?? 'n/a'}, analyzed {analyzedRows ?? 'n/a'}; coverage{' '}
                                  {String(source.coverage_status || 'unknown')}; synthetic fixture:{' '}
                                  {source.synthetic_fixture === false ? 'no' : 'unknown'}.
                                </p>
                              ) : (
                                <p className={ops.meta}>
                                  Deterministic fixture test for generated-code behavior.
                                </p>
                              )}
                              {test.error ? (
                                <p className={cn(ops.meta, ops.danger)}>{test.error}</p>
                              ) : null}
                            </li>
                          )
                        })}
                      </ul>
                    </div>
                  </Card>
                  {capability.builder_setting ? (
                    <Card size="sm">
                      <div className={ops.stack}>
                        <div className={ops.rowBetween}>
                          <span className={ops.strong}>Builder profile</span>
                          <StateBadge value={capability.builder_setting.status} />
                        </div>
                        <div className={cn(ops.facts, ops.factsSmall)}>
                          <span>{capability.builder_setting.name}</span>
                          <span>hash {shortValue(capability.builder_setting.config_hash)}</span>
                          <span>{capability.builder_setting.step_count} steps</span>
                        </div>
                      </div>
                    </Card>
                  ) : null}
                  {capability.attempt_loop ? (
                    <Card size="sm">
                      <div className={ops.stack}>
                        <div className={ops.rowBetween}>
                          <span className={ops.strong}>Build attempt loop</span>
                          <StateBadge value={capability.attempt_loop.status} />
                        </div>
                        <div className={cn(ops.facts, ops.factsSmall)} data-columns="4">
                          <span>completed attempts {capability.attempt_loop.attempt_count}</span>
                          <span>retry cap {capability.attempt_loop.max_attempts}</span>
                          <span>sleep {capability.attempt_loop.sleep_ms} ms</span>
                          <span>
                            {capability.attempt_loop.blocked_reason
                              ? formatAction(capability.attempt_loop.blocked_reason)
                              : 'no blocker'}
                          </span>
                        </div>
                        <ul className={ops.rows}>
                          {capability.attempt_loop.attempts.map((attempt) => (
                            <li key={attempt.attempt_id} className={ops.row}>
                              <span className={ops.strong}>attempt {attempt.attempt_number}</span>
                              <span className={ops.meta}>
                                {attempt.test_passed ? 'test passed' : 'test failed'}
                              </span>
                              <span className={ops.meta}>
                                {formatPercent(attempt.evaluator_score)}
                              </span>
                              <span className={ops.meta}>
                                {attempt.issues[0] ? formatAction(attempt.issues[0]) : 'no issue'}
                              </span>
                            </li>
                          ))}
                        </ul>
                      </div>
                    </Card>
                  ) : null}
                  {reviewRequired ? (
                    <Alert
                      tone="warning"
                      icon="status.warning"
                      title="Human review required"
                      description={
                        isSideEffecting(capability.side_effect_level)
                          ? 'This candidate is side-effecting, so it needs dry-run, approval, rollback, and verification evidence before live activation.'
                          : 'One or more evaluators blocked promotion. Review the failed evaluator evidence.'
                      }
                    >
                      {failedEvaluations.slice(0, 3).map((evaluation) => (
                        <p key={evaluation.id} className={ops.meta}>
                          {evaluation.evaluator_type.replace(/_/g, ' ')}:{' '}
                          {formatAction(evaluation.promotion_recommendation)}
                        </p>
                      ))}
                    </Alert>
                  ) : null}
                </>
              ) : (
                <StateNotice
                  kind="empty"
                  message="No capability summary is linked to this build run yet."
                />
              )}
            </PanelCard>
          ) : null}

          <PanelCard title="Todos" icon="entity.checklist">
            {detail.todos.length === 0 ? <StateNotice kind="empty" message="No todos." /> : null}
            <ul className={ops.rows}>
              {detail.todos.map((todo) => (
                <li key={todo.id} className={ops.rowBetween}>
                  <span className={cn(ops.text, ops.grow)}>{todo.description}</span>
                  <span className={cn(ops.meta, ops.capitalize)}>{todo.status}</span>
                </li>
              ))}
            </ul>
          </PanelCard>

          <PanelCard title="Steps" icon="navigation.list">
            {detail.steps.length === 0 ? (
              <StateNotice kind="empty" message="No steps yet." />
            ) : null}
            <ul className={ops.rows}>
              {detail.steps.map((step) => (
                <li key={step.id} className={ops.stackTight}>
                  <div className={ops.row}>
                    <span className={ops.strong}>#{step.step_number}</span>
                    <Badge size="xs" icon={false}>
                      <span className={ops.capitalize}>{step.phase}</span>
                    </Badge>
                    <span className={ops.small}>{step.intent_key || 'n/a'}</span>
                    <span className={ops.meta}>{formatDate(step.created_at)}</span>
                  </div>
                  {step.reasoning_summary ? (
                    <p className={ops.small}>{step.reasoning_summary}</p>
                  ) : null}
                  {step.action_log_id ? (
                    <p className={ops.meta}>Action log: {step.action_log_id}</p>
                  ) : null}
                  {extractCreatedTaskTitlesFromResult(step.intent_result).map((title) => (
                    <p key={title} className={ops.small}>
                      Created task: <span className={ops.strong}>{title}</span>
                    </p>
                  ))}
                </li>
              ))}
            </ul>
          </PanelCard>

          <PanelCard title="Events" icon="navigation.activity">
            {detail.events.length === 0 ? <StateNotice kind="empty" message="No events." /> : null}
            <ul className={ops.rows}>
              {detail.events.map((event) => (
                <li key={event.id} className={ops.row}>
                  <span className={ops.small}>{event.type}</span>
                  <StateBadge value={event.status} />
                  <span className={ops.meta}>{formatDate(event.created_at)}</span>
                </li>
              ))}
            </ul>
          </PanelCard>
        </>
      ) : null}
    </OperationsPage>
  )
}
