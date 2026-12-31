import { createHash } from 'node:crypto'

import { sql, type Kysely } from 'kysely'

import type { Database } from '../../config/database'

export const RUNTIME_FAILURE_DIAGNOSTICS_SCHEMA = 'sara.runtime-failure-diagnostics.v1' as const

export const READ_COVERAGE_WARNING_CODE = 'UNSUPPORTED_ABSENCE_CLAIM' as const

export type RuntimeFailureDiagnosticCode =
  | typeof READ_COVERAGE_WARNING_CODE
  | 'REPEATED_SCHEMA_VALIDATION_FAILURE'
  | 'IDENTICAL_FAILED_TOOL_CALL'
  | 'SEMANTIC_NO_PROGRESS'
  | 'PHASE_BUDGET_OVERRUN'
  | 'PROMPT_TOKEN_GROWTH'

export interface RuntimeFailureObservation {
  ref: string
  sequence: number
  kind: 'tool_failure' | 'semantic_slice' | 'phase' | 'provider_attempt' | 'liveness'
  errorClass?: 'schema_validation' | 'other'
  toolKey?: string
  inputFingerprint?: string
  semanticFingerprint?: string
  phase?: string
  elapsedMs?: number
  budgetMs?: number
  promptInputTokens?: number
  causalModelSequenceKey?: string
}

export interface RuntimeFailureDiagnosticThresholds {
  repeatedSchemaFailures: number
  identicalFailedToolCalls: number
  semanticNoProgressSlices: number
  phaseOverrunRatio: number
  promptGrowthRatio: number
  promptGrowthAbsoluteTokens: number
  maxDiagnostics: number
  maxRefsPerDiagnostic: number
}

export const DEFAULT_RUNTIME_FAILURE_DIAGNOSTIC_THRESHOLDS: RuntimeFailureDiagnosticThresholds = {
  repeatedSchemaFailures: 3,
  identicalFailedToolCalls: 2,
  semanticNoProgressSlices: 3,
  phaseOverrunRatio: 1,
  promptGrowthRatio: 2,
  promptGrowthAbsoluteTokens: 20_000,
  maxDiagnostics: 12,
  maxRefsPerDiagnostic: 6,
}

export interface RuntimeFailureDiagnostic {
  code: RuntimeFailureDiagnosticCode
  count: number
  refs: string[]
}

export interface RuntimeFailureDiagnosticReport {
  schema: typeof RUNTIME_FAILURE_DIAGNOSTICS_SCHEMA
  observation_count: number
  diagnostics: RuntimeFailureDiagnostic[]
  truncated: boolean
}

/**
 * Produces bounded, read-only alert candidates. A diagnostic never changes run
 * state and deliberately excludes prompts, tool arguments, errors, and outputs.
 */
export function detectRuntimeFailures(
  observations: RuntimeFailureObservation[],
  overrides: Partial<RuntimeFailureDiagnosticThresholds> = {}
): RuntimeFailureDiagnosticReport {
  const thresholds = validateThresholds({
    ...DEFAULT_RUNTIME_FAILURE_DIAGNOSTIC_THRESHOLDS,
    ...overrides,
  })
  const ordered = [...observations].sort(
    (left, right) => left.sequence - right.sequence || left.ref.localeCompare(right.ref)
  )
  const candidates: RuntimeFailureDiagnostic[] = []

  const schemaFailures = ordered.filter(
    (observation) =>
      observation.kind === 'tool_failure' && observation.errorClass === 'schema_validation'
  )
  if (schemaFailures.length >= thresholds.repeatedSchemaFailures) {
    candidates.push(
      diagnostic(
        'REPEATED_SCHEMA_VALIDATION_FAILURE',
        schemaFailures,
        thresholds.maxRefsPerDiagnostic
      )
    )
  }

  const identicalFailures = groupBy(
    ordered.filter(
      (observation) =>
        observation.kind === 'tool_failure' &&
        Boolean(observation.toolKey) &&
        Boolean(observation.inputFingerprint)
    ),
    (observation) => `${observation.toolKey}\u0000${observation.inputFingerprint}`
  )
  for (const group of identicalFailures.values()) {
    if (group.length >= thresholds.identicalFailedToolCalls) {
      candidates.push(
        diagnostic('IDENTICAL_FAILED_TOOL_CALL', group, thresholds.maxRefsPerDiagnostic)
      )
    }
  }

  for (const run of consecutiveSemanticRuns(ordered)) {
    if (run.length >= thresholds.semanticNoProgressSlices) {
      candidates.push(diagnostic('SEMANTIC_NO_PROGRESS', run, thresholds.maxRefsPerDiagnostic))
    }
  }

  const phaseOverruns = ordered.filter(
    (observation) =>
      observation.kind === 'phase' &&
      observation.elapsedMs !== undefined &&
      observation.budgetMs !== undefined &&
      observation.budgetMs > 0 &&
      observation.elapsedMs > observation.budgetMs * thresholds.phaseOverrunRatio
  )
  if (phaseOverruns.length > 0) {
    candidates.push(
      diagnostic('PHASE_BUDGET_OVERRUN', phaseOverruns, thresholds.maxRefsPerDiagnostic)
    )
  }

  const promptObservations = ordered.filter(
    (observation): observation is RuntimeFailureObservation & { promptInputTokens: number } =>
      observation.kind === 'provider_attempt' &&
      Boolean(observation.causalModelSequenceKey) &&
      observation.promptInputTokens !== undefined &&
      observation.promptInputTokens >= 0
  )
  const promptSequences = groupBy(
    promptObservations,
    (observation) => observation.causalModelSequenceKey!
  )
  for (const sequence of promptSequences.values()) {
    const firstPrompt = sequence[0]?.promptInputTokens
    const promptGrowth =
      firstPrompt === undefined
        ? []
        : sequence.filter(
            (observation) =>
              observation.promptInputTokens - firstPrompt >=
                thresholds.promptGrowthAbsoluteTokens &&
              (firstPrompt === 0 ||
                observation.promptInputTokens / firstPrompt >= thresholds.promptGrowthRatio)
          )
    if (promptGrowth.length > 0) {
      candidates.push(
        diagnostic('PROMPT_TOKEN_GROWTH', promptGrowth, thresholds.maxRefsPerDiagnostic)
      )
    }
  }

  candidates.sort(
    (left, right) =>
      right.count - left.count ||
      left.code.localeCompare(right.code) ||
      (left.refs[0] ?? '').localeCompare(right.refs[0] ?? '')
  )
  return {
    schema: RUNTIME_FAILURE_DIAGNOSTICS_SCHEMA,
    observation_count: observations.length,
    diagnostics: candidates.slice(0, thresholds.maxDiagnostics),
    truncated: candidates.length > thresholds.maxDiagnostics,
  }
}

function consecutiveSemanticRuns(
  observations: RuntimeFailureObservation[]
): RuntimeFailureObservation[][] {
  const runs: RuntimeFailureObservation[][] = []
  let current: RuntimeFailureObservation[] = []
  for (const observation of observations) {
    if (observation.kind === 'liveness') continue
    if (observation.kind !== 'semantic_slice' || !observation.semanticFingerprint) {
      if (current.length > 0) runs.push(current)
      current = []
      continue
    }
    const previous = current.at(-1)
    if (
      previous?.semanticFingerprint === observation.semanticFingerprint &&
      observation.sequence > previous.sequence
    ) {
      current.push(observation)
    } else {
      if (current.length > 0) runs.push(current)
      current = [observation]
    }
  }
  if (current.length > 0) runs.push(current)
  return runs
}

export function runtimeFailureDiagnosticIdempotencyKey(
  diagnostic: RuntimeFailureDiagnostic
): string {
  return createHash('sha256')
    .update(RUNTIME_FAILURE_DIAGNOSTICS_SCHEMA)
    .update('\0')
    .update(diagnostic.code)
    .update('\0')
    .update([...diagnostic.refs].sort().join('\0'))
    .digest('hex')
}

export interface RuntimeFailureDiagnosticPersistenceResult {
  diagnosticKey: string
  inserted: boolean
}

export class KyselyAgentSessionRuntimeDiagnosticEventAdapter {
  constructor(private readonly db: Kysely<Database>) {}

  async persist(input: {
    tenantId: string
    sessionId: string
    runId: string
    report: RuntimeFailureDiagnosticReport
  }): Promise<RuntimeFailureDiagnosticPersistenceResult[]> {
    const results: RuntimeFailureDiagnosticPersistenceResult[] = []
    for (const item of input.report.diagnostics) {
      const diagnosticKey = runtimeFailureDiagnosticIdempotencyKey(item)
      const eventId = runtimeFailureAgentSessionEventId({
        tenantId: input.tenantId,
        sessionId: input.sessionId,
        runId: input.runId,
        diagnosticKey,
      })
      const inserted = await this.db
        .insertInto('agent_session_event')
        .values({
          id: eventId,
          session_id: input.sessionId,
          tenant_id: input.tenantId,
          run_id: input.runId,
          event_type: 'runtime.diagnostic.detected',
          event_payload: {
            schema: input.report.schema,
            diagnostic_key: diagnosticKey,
            code: item.code,
            count: item.count,
            refs: item.refs,
          },
          created_at: new Date(),
        })
        .onConflict((conflict) => conflict.column('id').doNothing())
        .returning('id')
        .executeTakeFirst()
      results.push({ diagnosticKey, inserted: Boolean(inserted) })
    }
    return results
  }
}

export class KyselyRuntimeFailureDiagnosticEventAdapter {
  constructor(private readonly db: Kysely<Database>) {}

  async persist(input: {
    tenantId: string
    runId: string
    nodeId?: string | null
    report: RuntimeFailureDiagnosticReport
  }): Promise<RuntimeFailureDiagnosticPersistenceResult[]> {
    const results: RuntimeFailureDiagnosticPersistenceResult[] = []
    for (const item of input.report.diagnostics) {
      const diagnosticKey = runtimeFailureDiagnosticIdempotencyKey(item)
      const eventType = `workplanner.diagnostic.${item.code.toLowerCase()}`
      const inserted = await this.db.transaction().execute(async (transaction) => {
        await sql`SELECT pg_advisory_xact_lock(hashtext(${`${input.tenantId}:${input.runId}:${diagnosticKey}`}))`.execute(
          transaction
        )
        const existing = await transaction
          .selectFrom('workplanner_event')
          .select('id')
          .where('tenant_id', '=', input.tenantId)
          .where('run_id', '=', input.runId)
          .where('event_type', '=', eventType)
          .where(sql<boolean>`safe_detail_json ->> 'diagnostic_key' = ${diagnosticKey}`)
          .executeTakeFirst()
        if (existing) return false
        await (transaction as any)
          .insertInto('workplanner_event')
          .values({
            tenant_id: input.tenantId,
            run_id: input.runId,
            node_id: input.nodeId ?? null,
            category: 'diagnostic',
            event_type: eventType,
            status: 'warning',
            safe_detail_json: {
              schema: input.report.schema,
              diagnostic_key: diagnosticKey,
              code: item.code,
              count: item.count,
              refs: item.refs,
            },
            coverage_json: {},
          })
          .execute()
        return true
      })
      results.push({ diagnosticKey, inserted })
    }
    return results
  }
}

export function runtimeFailureAgentSessionEventId(input: {
  tenantId: string
  sessionId: string
  runId: string
  diagnosticKey: string
}): string {
  const hex = createHash('sha256')
    .update(RUNTIME_FAILURE_DIAGNOSTICS_SCHEMA)
    .update('\0')
    .update(input.tenantId)
    .update('\0')
    .update(input.sessionId)
    .update('\0')
    .update(input.runId)
    .update('\0')
    .update(input.diagnosticKey)
    .digest('hex')
    .slice(0, 32)
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20)}`
}

/**
 * Bounded model-context replacement for repeated raw failures. Callers should
 * inject this summary once and omit the corresponding raw tool/error payloads.
 */
export function compactRuntimeFailureDiagnosticsForModel(
  report: RuntimeFailureDiagnosticReport
): string | null {
  if (report.diagnostics.length === 0) return null
  return [
    `Runtime diagnostics (${report.schema}):`,
    ...report.diagnostics.map(
      (item) => `- ${item.code}: ${item.count} occurrence(s); refs=${item.refs.join(',') || 'none'}`
    ),
    report.truncated ? '- Additional diagnostic groups were omitted.' : '',
  ]
    .filter(Boolean)
    .join('\n')
    .slice(0, 4_000)
}

export function compactRepeatedRuntimeToolFailureForModel(input: {
  diagnosticCodes: ReadonlySet<string>
  payload: Record<string, unknown>
  result: string
  isError: boolean
}): {
  payload: Record<string, unknown>
  result: string
  compacted: boolean
} {
  const compacted =
    input.isError &&
    (input.diagnosticCodes.has('IDENTICAL_FAILED_TOOL_CALL') ||
      input.diagnosticCodes.has('REPEATED_SCHEMA_VALIDATION_FAILURE'))
  if (!compacted) {
    return { payload: input.payload, result: input.result, compacted: false }
  }
  return {
    payload: { diagnostic: 'runtime_failure_compacted' },
    result: JSON.stringify({
      error_code: 'RUNTIME_FAILURE_COMPACTED',
      message: 'Repeated raw tool failure omitted. Use the adjacent compact runtime diagnostic.',
    }),
    compacted: true,
  }
}

function diagnostic(
  code: RuntimeFailureDiagnosticCode,
  observations: RuntimeFailureObservation[],
  maxRefs: number
): RuntimeFailureDiagnostic {
  return {
    code,
    count: observations.length,
    refs: observations.slice(0, maxRefs).map((observation) => safeRef(observation.ref)),
  }
}

function safeRef(value: string): string {
  const normalized = value.trim()
  if (/^[A-Za-z0-9][A-Za-z0-9:._/-]{0,99}$/.test(normalized)) return normalized
  return 'redacted-ref'
}

function groupBy<T>(values: T[], key: (value: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>()
  for (const value of values) {
    const groupKey = key(value)
    const group = groups.get(groupKey) ?? []
    group.push(value)
    groups.set(groupKey, group)
  }
  return groups
}

function validateThresholds(
  thresholds: RuntimeFailureDiagnosticThresholds
): RuntimeFailureDiagnosticThresholds {
  const positiveIntegers: Array<keyof RuntimeFailureDiagnosticThresholds> = [
    'repeatedSchemaFailures',
    'identicalFailedToolCalls',
    'semanticNoProgressSlices',
    'promptGrowthAbsoluteTokens',
    'maxDiagnostics',
    'maxRefsPerDiagnostic',
  ]
  for (const key of positiveIntegers) {
    if (!Number.isSafeInteger(thresholds[key]) || thresholds[key] < 1) {
      throw new Error(`Runtime diagnostic threshold ${key} must be a positive integer.`)
    }
  }
  if (!Number.isFinite(thresholds.phaseOverrunRatio) || thresholds.phaseOverrunRatio <= 0) {
    throw new Error('Runtime diagnostic threshold phaseOverrunRatio must be positive.')
  }
  if (!Number.isFinite(thresholds.promptGrowthRatio) || thresholds.promptGrowthRatio <= 1) {
    throw new Error('Runtime diagnostic threshold promptGrowthRatio must be greater than one.')
  }
  return thresholds
}
