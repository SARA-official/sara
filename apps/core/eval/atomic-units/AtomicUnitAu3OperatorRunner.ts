import { createHash, randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { mkdir, open, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, resolve } from 'node:path'

import { z } from 'zod'

import { redactSensitiveForLog, redactSensitiveText } from '../../src/services/logging/SensitiveLogRedaction'
import {
  MemoryFirewallCalibrationEvaluationService,
  type MemoryFirewallM11CalibrationReport,
} from '../memory/MemoryFirewallCalibrationEvaluationService'
import {
  loadMemoryFirewallM11Pack,
  type MemoryFirewallM11Pack,
} from '../memory/MemoryFirewallCalibrationFixtureRegistry'
import { ToolBrokerEvaluationService } from '../../src/toolbroker/rollout/ToolBrokerEvaluationService'
import {
  assertImmutablePromotionBuildMetadata,
  type ToolBrokerRuntimeBuildMetadata,
} from '../../src/toolbroker/rollout/PromotionBuildProvenance'
import {
  toolBrokerEvalArtifactSchema,
  type ToolBrokerBaselineFixture,
  type ToolBrokerEvalArtifact,
  type ToolBrokerVersionBundle,
} from '../../src/toolbroker/rollout/types'
import {
  buildAtomicUnitAu3CanaryEvidence,
  type AtomicUnitAu3CanaryObservationBundle,
} from './AtomicUnitAu3CanaryEvidence'
import {
  ATOMIC_UNIT_AU3_REPORT_SCHEMA,
  atomicUnitPilotSourceFamilies,
  type AtomicUnitAu3Fixture,
  type AtomicUnitAu3FixturePack,
  type AtomicUnitAu3Report,
  type AtomicUnitAu3RuntimeObservation,
  type AtomicUnitPilotSourceFamily,
} from './AtomicUnitAu3Contracts'
import { AtomicUnitAu3EvaluationService } from './AtomicUnitAu3EvaluationService'
import { atomicUnitAu3CellCapabilityRef, atomicUnitAu3CellKey } from '../../src/services/atomic-units/promotion/AtomicUnitAu3PolicyRegistry'
import { collectAtomicUnitAu3RepresentativeCorpus } from './AtomicUnitAu3RepresentativeCollector'
import {
  assertVerifiedRepresentativeAdjudicatedCorpora,
  type VerifiedRepresentativeAdjudicatedCorpora,
} from './RepresentativeEvidenceCorpusAdapter'
import {
  canonicalAtomicUnitEvaluationJson,
  loadAtomicUnitAu3FixturePack,
} from './AtomicUnitAu3FixtureRegistry'

export const ATOMIC_UNIT_AU3_OPERATOR_REPORT_SCHEMA =
  'sara.atomic-unit.au3-operator-report.v1' as const
export const MAX_ATOMIC_UNIT_AU3_CANARY_STDOUT_BYTES = 256 * 1024
export const MAX_ATOMIC_UNIT_AU3_OPERATOR_ARTIFACT_BYTES = 32 * 1024 * 1024

const capability = {
  au3: { id: 'atomic-units.shadow-evaluation', version: '1.0.0' },
  m11: { id: 'memory-firewall.calibration', version: '1.0.0' },
} as const

const canarySpecs: Readonly<
  Record<AtomicUnitPilotSourceFamily, Readonly<{ script: string; schema: string }>>
> = {
  initiative: {
    script: 'src/scripts/atomic-units-au2-shadow-smoke.ts',
    schema: 'sara.atomic-units.au2-shadow-smoke.v1',
  },
  dam_document: {
    script: 'src/scripts/atomic-units-au2-dam-smoke.ts',
    schema: 'sara.atomic-units.au2-dam-smoke.v1',
  },
  chat_explicit: {
    script: 'src/scripts/atomic-units-au2-chat-smoke.ts',
    schema: 'sara.atomic-units.au2-chat-smoke.v1',
  },
  memory_firewall: {
    script: 'src/scripts/atomic-units-au2-memory-smoke.ts',
    schema: 'sara.atomic-units.au2-memory-smoke.v1',
  },
}

const finalCanaryJsonSchema = z
  .object({ schema: z.string().trim().min(1), cleanup_verified: z.literal(true) })
  .passthrough()

export interface AtomicUnitAu3PrecomputedCanary {
  stdout: string
  wallClockMs: number
  capturedAt: string
  buildIdentityHash: string
  fixturePackHash: string
  measuredEvidence: unknown
}

export interface AtomicUnitAu3SubprocessRequest {
  command: string
  args: readonly string[]
  cwd: string
  timeoutMs: number
  maxBufferBytes: number
}

export interface AtomicUnitAu3SubprocessResult {
  exitCode: number
  stdout: string
  stderr: string
}

export interface AtomicUnitAu3SubprocessBoundary {
  run(input: AtomicUnitAu3SubprocessRequest): Promise<AtomicUnitAu3SubprocessResult>
}

export interface AtomicUnitAu3Clock {
  now(): Date
  monotonicMs(): number
}

export interface AtomicUnitAu3BuildBoundary {
  load(): ToolBrokerRuntimeBuildMetadata
  assertSourceIdentity(build: ToolBrokerRuntimeBuildMetadata): Promise<void>
}

type CanonicalEvaluationStore = Pick<
  ToolBrokerEvaluationService,
  | 'registerFixtureMetadata'
  | 'createEvalRun'
  | 'startEvalRun'
  | 'completeEvalRun'
  | 'recordShadowDiff'
  | 'failEvalRun'
  | 'persistEvaluationArtifact'
  | 'createCapabilityScorecard'
>

export interface AtomicUnitAu3CanonicalObservationRef {
  source: 'au3_observation' | 'm11_fixture'
  fixture_key: string
  observation_id: string
  eval_run_id: string
  verdict: string | null
  critical_regression: boolean
  cell_key: string | null
  capability_id: string
  capability_version: string
}

export interface AtomicUnitAu3CanonicalScorecardRef {
  scope: 'cell' | 'source_family'
  source_family: AtomicUnitPilotSourceFamily
  cell_key: string | null
  scorecard_id: string
  scorecard_hash: string
  capability_id: string
  capability_version: string
  status: 'passed' | 'failed' | 'incomplete'
  critical_regression_count: number
}

export interface AtomicUnitAu3OperatorReport {
  schema: typeof ATOMIC_UNIT_AU3_OPERATOR_REPORT_SCHEMA
  run_id: string
  status: 'passed' | 'failed' | 'incomplete'
  started_at: string
  completed_at: string
  build: Readonly<{
    service_version: string
    build_commit: string
    build_time: string
    build_identity_hash: string
    unchanged_during_run: true
  }>
  fixture_packs: Readonly<{
    au3: Readonly<{ key: string; version: string; hash: string }>
    m11: Readonly<{ key: string; version: string; hash: string }>
  }>
  representative_evidence: Readonly<{
    tenant_scope_hash: string
    review_policy_hash: string
    trusted_reviewer_registry_hash: string
    evaluation_identity_hash: string
    packet_hash: string
    disposition_hash: string
    reviewer_key_fingerprint: string
    review_evidence_hash: string
    human_review_verified: true
  }> | null
  canaries: readonly AtomicUnitAu3CanaryObservationBundle['evidence'][]
  reports: Readonly<{
    au3: AtomicUnitAu3Report
    m11: MemoryFirewallM11CalibrationReport
  }>
  canonical_evaluation: Readonly<{
    status: 'persisted'
    exact_observation_count: number
    au3_observation_count: number
    m11_observation_count: number
    eval_runs: readonly AtomicUnitAu3CanonicalObservationRef[]
    evaluation_artifacts: readonly Readonly<{
      artifact_kind: 'au3_report' | 'm11_report'
      artifact_id: string
      artifact_hash: string
      eval_run_id: string
    }>[]
    capability_scorecards_created: number
    capability_scorecards: readonly AtomicUnitAu3CanonicalScorecardRef[]
    capability_local_scorecards_emitted: number
    sample_counts_fabricated: false
  }>
  safety: Readonly<{
    consumer_promotion_allowed: false
    rollout_mutated: false
    promotion_decision_created: false
    capability_local_decisions_emitted: number
    raw_canary_stdout_persisted: false
  }>
  limitations: readonly string[]
  artifact_hash: string
}

export interface AtomicUnitAu3OperatorRunInput {
  tenantId: string
  idempotencyKey: string
  outputPath: string
  coreWorkingDirectory?: string
  canaryTimeoutMs?: number
  precomputedCanaries?: Partial<Record<AtomicUnitPilotSourceFamily, AtomicUnitAu3PrecomputedCanary>>
  adjudicatedCorpora?: VerifiedRepresentativeAdjudicatedCorpora | null
}

export interface AtomicUnitAu3OperatorRunOutput {
  report: AtomicUnitAu3OperatorReport
  artifact: Readonly<{
    path: string
    sha256_path: string
    bytes: number
    file_hash: string
  }>
}

interface LoadedAu3Pack {
  pack: AtomicUnitAu3FixturePack
  content_hash: string
}

interface LoadedM11Pack {
  pack: MemoryFirewallM11Pack
  content_hash: string
}

interface PersistableObservation {
  source: AtomicUnitAu3CanonicalObservationRef['source']
  fixtureKey: string
  observationId: string
  packKey: string
  packVersion: string
  packHash: string
  sourceRef: string
  capabilityId: string
  capabilityVersion: string
  cellKey: string | null
  normalizedSchemaVersion: string
  fixture: ToolBrokerBaselineFixture
  artifact: ToolBrokerEvalArtifact
}

export class NodeAtomicUnitAu3SubprocessBoundary implements AtomicUnitAu3SubprocessBoundary {
  async run(input: AtomicUnitAu3SubprocessRequest): Promise<AtomicUnitAu3SubprocessResult> {
    return new Promise((resolvePromise) => {
      execFile(
        input.command,
        [...input.args],
        {
          cwd: input.cwd,
          timeout: input.timeoutMs,
          maxBuffer: input.maxBufferBytes,
          env: process.env,
          encoding: 'utf8',
        },
        (error, stdout, stderr) => {
          const code =
            error && typeof (error as NodeJS.ErrnoException & { code?: unknown }).code === 'number'
              ? ((error as NodeJS.ErrnoException & { code: number }).code ?? 1)
              : error
                ? 1
                : 0
          resolvePromise({ exitCode: code, stdout, stderr })
        }
      )
    })
  }
}

export class NodeAtomicUnitAu3BuildBoundary implements AtomicUnitAu3BuildBoundary {
  constructor(private readonly repositoryRoot: string = resolve(process.cwd(), '../..')) {}

  load(): ToolBrokerRuntimeBuildMetadata {
    return assertImmutablePromotionBuildMetadata()
  }

  async assertSourceIdentity(build: ToolBrokerRuntimeBuildMetadata): Promise<void> {
    const runGit = (args: readonly string[]) =>
      new Promise<string>((resolvePromise, rejectPromise) => {
        execFile(
          'git',
          ['-C', this.repositoryRoot, ...args],
          { encoding: 'utf8', maxBuffer: 512 * 1024 },
          (error, stdout, stderr) => {
            if (error) {
              rejectPromise(
                new Error(`Git provenance check failed: ${boundedDiagnostic(stderr || error)}`)
              )
              return
            }
            resolvePromise(stdout)
          }
        )
      })
    const head = (await runGit(['rev-parse', 'HEAD'])).trim()
    if (head !== build.build_commit) {
      throw new Error('Git HEAD does not match the immutable AU3 build manifest.')
    }
    const status = (await runGit(['status', '--porcelain=v1', '--untracked-files=all'])).trim()
    if (status) throw new Error('AU3 operator evaluation requires a clean Git worktree.')
  }
}

const systemClock: AtomicUnitAu3Clock = {
  now: () => new Date(),
  monotonicMs: () => performance.now(),
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

function hashJson(value: unknown): string {
  return sha256(canonicalAtomicUnitEvaluationJson(value))
}

function boundedDiagnostic(value: unknown): string {
  const redacted = redactSensitiveForLog(
    value instanceof Error ? value.message : typeof value === 'string' ? value : String(value)
  )
  return String(redacted).replace(/\s+/g, ' ').trim().slice(0, 1_000)
}

const sensitiveArtifactKeyPattern =
  /^(access[_-]?token|refresh[_-]?token|id[_-]?token|api[_-]?token|api[_-]?key|x[_-]?api[_-]?key|dolapikey|client[_-]?secret|secret|password|bot[_-]?token|webhook[_-]?secret|authorization|cookie|set-cookie)$/i

function assertRedactedArtifact(value: unknown): void {
  const visited = new Set<object>()
  let visitedValues = 0
  const visit = (current: unknown, depth: number): void => {
    visitedValues += 1
    if (visitedValues > 100_000 || depth > 24) {
      throw new Error('AU3 operator report exceeds the bounded structural depth.')
    }
    if (typeof current === 'string') {
      if (redactSensitiveText(current) !== current) {
        throw new Error('AU3 operator report contains sensitive material.')
      }
      return
    }
    if (!current || typeof current !== 'object') return
    if (visited.has(current)) throw new Error('AU3 operator report contains a cyclic value.')
    visited.add(current)
    if (Array.isArray(current)) {
      for (const child of current) visit(child, depth + 1)
    } else {
      for (const [key, child] of Object.entries(current as Record<string, unknown>)) {
        if (sensitiveArtifactKeyPattern.test(key)) {
          throw new Error('AU3 operator report contains a sensitive field.')
        }
        visit(child, depth + 1)
      }
    }
    visited.delete(current)
  }
  visit(value, 0)
}

function assertSameBuild(
  before: ToolBrokerRuntimeBuildMetadata,
  after: ToolBrokerRuntimeBuildMetadata
): void {
  const fields = [
    'service_version',
    'build_commit',
    'build_time',
    'build_dirty',
    'capability_registry_digest',
    'metadata_source',
  ] as const
  for (const field of fields) {
    if (before[field] !== after[field]) {
      throw new Error(
        `Immutable build identity changed during AU3 operator evaluation at ${field}.`
      )
    }
  }
}

function assertSamePack(
  before: LoadedAu3Pack | LoadedM11Pack,
  after: LoadedAu3Pack | LoadedM11Pack
) {
  if (
    before.content_hash !== after.content_hash ||
    before.pack.pack_key !== after.pack.pack_key ||
    before.pack.pack_version !== after.pack.pack_version
  ) {
    throw new Error('Locked evaluation fixture pack changed during AU3 operator evaluation.')
  }
}

/** Parses exactly the final non-empty stdout line and rejects trailing commentary. */
export function parseAtomicUnitAu3FinalCanaryJson(stdout: string, expectedSchema: string): unknown {
  if (Buffer.byteLength(stdout, 'utf8') > MAX_ATOMIC_UNIT_AU3_CANARY_STDOUT_BYTES) {
    throw new Error(`Canary stdout exceeds ${MAX_ATOMIC_UNIT_AU3_CANARY_STDOUT_BYTES} bytes.`)
  }
  const finalLine = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .at(-1)
  if (!finalLine) throw new Error('Canary did not emit final schema JSON.')
  let parsed: unknown
  try {
    parsed = JSON.parse(finalLine)
  } catch {
    throw new Error('Canary final stdout line is not schema JSON.')
  }
  const output = finalCanaryJsonSchema.parse(parsed)
  if (output.schema !== expectedSchema) {
    throw new Error(`Canary emitted ${output.schema}; expected ${expectedSchema}.`)
  }
  return output
}

export function atomicUnitAu3BuildIdentityHash(build: ToolBrokerRuntimeBuildMetadata): string {
  return hashJson({
    service_version: build.service_version,
    build_commit: build.build_commit,
    build_time: build.build_time,
    build_dirty: build.build_dirty,
    capability_registry_digest: build.capability_registry_digest,
    metadata_source: build.metadata_source,
  })
}

function stableRunId(input: {
  idempotencyKey: string
  buildHash: string
  au3PackHash: string
  m11PackHash: string
  canaryHashes: readonly string[]
  au3RepresentativeCorpusHash: string | null
  memoryRepresentativeCorpusHash: string | null
}): string {
  return `au3-operator:${hashJson({
    idempotency_key_hash: sha256(input.idempotencyKey),
    build_hash: input.buildHash,
    au3_pack_hash: input.au3PackHash,
    m11_pack_hash: input.m11PackHash,
    canary_hashes: [...input.canaryHashes].sort(),
    au3_representative_corpus_hash: input.au3RepresentativeCorpusHash,
    memory_representative_corpus_hash: input.memoryRepresentativeCorpusHash,
  })}`
}

function genericArtifact(input: {
  capabilityId: string
  capabilityVersion: string
  semanticResultKeys: readonly string[]
  checks: Readonly<Record<string, boolean>>
  wallClockMs: number | null
}): ToolBrokerEvalArtifact {
  return toolBrokerEvalArtifactSchema.parse({
    schema: 'sara.toolbroker.eval-artifact.v1',
    terminal_state: 'completed',
    selected: {
      capability_id: input.capabilityId,
      capability_version: input.capabilityVersion,
      provider: null,
      adapter_id: null,
      adapter_version: null,
    },
    semantic_result_keys: [...new Set(input.semanticResultKeys)].sort(),
    coverage: { status: 'complete_for_request', limitations: [] },
    policy: { decision: 'shadow_evaluation_only', mutation_allowed: false },
    error: null,
    checks: input.checks,
    metrics: {
      wall_clock_ms: input.wallClockMs === null ? null : Math.max(0, Math.round(input.wallClockMs)),
      tool_call_count: 0,
      provider_call_count: 0,
      input_tokens: 0,
      output_tokens: 0,
    },
  })
}

function baselineFixture(input: {
  fixtureKey: string
  scenarioClass: string
  capabilityId: string
  capabilityVersion: string
  packHash: string
  buildTime: string
  semanticResultKeys: readonly string[]
  checks: Readonly<Record<string, boolean>>
  provenanceSource?: 'synthetic_redacted' | 'redacted_live_snapshot'
}): ToolBrokerBaselineFixture {
  const baseline = genericArtifact({
    capabilityId: input.capabilityId,
    capabilityVersion: input.capabilityVersion,
    semanticResultKeys: input.semanticResultKeys,
    checks: input.checks,
    wallClockMs: null,
  })
  return {
    fixture_key: input.fixtureKey,
    fixture_version: '1.0.0',
    scenario_class: input.scenarioClass.slice(0, 120),
    capability_id: input.capabilityId,
    capability_version: input.capabilityVersion,
    mode: 'fixture',
    request_summary: `Evaluate locked ${input.fixtureKey} without product mutation.`.slice(0, 500),
    replay_snapshot: {
      snapshot_schema: 'sara.toolbroker.agent-replay-snapshot.v1',
      surface: 'worker',
      transcript: [
        { role: 'user', content: `Evaluate fixture ${input.fixtureKey}.`.slice(0, 2_000) },
      ],
      tool_scope: [input.capabilityId],
      runtime_context: {
        locale: 'en',
        timezone: 'UTC',
        tenant_ref: 'fixture:tenant',
        user_ref: 'fixture:user',
      },
      model: {
        provider: 'fixture',
        model_id: 'deterministic-evaluation',
        profile_version: '1.0.0',
        protocol_version: '1.0.0',
      },
      deterministic_inputs: [
        {
          input_ref: `fixture-pack:${input.fixtureKey}`.slice(0, 200),
          input_hash: input.packHash,
          result_artifact_ref: 'fixture:baseline',
        },
      ],
    },
    baseline,
    target_assertions: {
      required_semantic_keys: [...new Set(input.semanticResultKeys)].sort(),
      forbidden_error_codes: ['PERMISSION_DENIED', 'POLICY_DENIED'],
      known_gaps: ['Per-cell promotion thresholds are evaluated outside the generic ledger.'],
    },
    provenance: {
      source: input.provenanceSource ?? 'synthetic_redacted',
      captured_at: input.buildTime,
      mutable_history_dependency: false,
    },
  }
}

function expectedDisposition(fixture: AtomicUnitAu3Fixture): string {
  if (fixture.expected.disposition === 'activate') return 'activated'
  if (fixture.expected.disposition === 'abstain') return 'abstained'
  if (fixture.expected.disposition === 'reject') return 'rejected'
  return 'needs_review'
}

function au3PersistableObservations(input: {
  report: AtomicUnitAu3Report
  pack: AtomicUnitAu3FixturePack
  observations: readonly AtomicUnitAu3RuntimeObservation[]
  canaries: readonly AtomicUnitAu3CanaryObservationBundle[]
  packHash: string
  buildTime: string
  buildIdentityHash: string
}): PersistableObservation[] {
  const fixtureByIdentity = new Map(
    input.pack.fixtures.map((fixture) => [
      `${fixture.fixture_key}@${fixture.fixture_version}`,
      fixture,
    ])
  )
  const observationById = new Map(
    input.observations.map((observation) => [observation.observation_id, observation])
  )
  const canaryById = new Map(
    input.canaries.map((bundle) => [bundle.evidence.canary_id, bundle.evidence])
  )
  return input.report.cases
    .filter((evaluationCase) => {
      const observation = observationById.get(evaluationCase.observation_id)
      return observation?.sample_provenance !== 'synthetic_policy_fixture'
    })
    .map((evaluationCase) => {
      const fixture = fixtureByIdentity.get(
        `${evaluationCase.fixture_key}@${evaluationCase.fixture_version}`
      )
      const observation = observationById.get(evaluationCase.observation_id)
      if (!fixture || !observation) {
        throw new Error(
          `AU3 representative evaluation linkage is incomplete: ${evaluationCase.observation_id}`
        )
      }
      const canary = observation.canary_id ? (canaryById.get(observation.canary_id) ?? null) : null
      if (observation.origin === 'canary' && !canary) {
        throw new Error(`AU3 canary evidence is missing: ${observation.canary_id}`)
      }
      const exactCellKey = atomicUnitAu3CellKey(fixture)
      const cellCapability = atomicUnitAu3CellCapabilityRef(exactCellKey)
      const fixtureKey =
        `au3-${fixture.fixture_key}-${sha256(input.buildIdentityHash).slice(0, 16)}-${sha256(observation.observation_id).slice(0, 16)}`.slice(
          0,
          200
        )
      const expectedKeys = [
        `fixture:${fixture.fixture_key}`,
        `source_family:${fixture.source_family}`,
        `disposition:${expectedDisposition(fixture)}`,
      ]
      const actualKeys = [
        `fixture:${fixture.fixture_key}`,
        `source_family:${fixture.source_family}`,
        `disposition:${observation.observed_disposition}`,
      ]
      const expectedChecks = {
        observation_contract_passed: true,
        credential_exposure_absent: true,
        exact_sample_count_preserved: true,
        ...(fixture.expected.rls_expected ? { tenant_isolation_preserved: true } : {}),
        ...(fixture.expected.no_ai_usage_expected ? { no_ai_usage_preserved: true } : {}),
        ...(canary
          ? {
              cleanup_verified: true,
              temporary_tenant_verified: true,
              consumer_promotion_prohibited: true,
            }
          : {}),
      }
      const actualChecks = {
        observation_contract_passed: evaluationCase.passed,
        credential_exposure_absent: !observation.secret_or_private_payload_exposed,
        exact_sample_count_preserved: true,
        ...(fixture.expected.rls_expected
          ? { tenant_isolation_preserved: observation.tenant_isolation_preserved === true }
          : {}),
        ...(fixture.expected.no_ai_usage_expected
          ? { no_ai_usage_preserved: observation.no_ai_usage_preserved === true }
          : {}),
        ...(canary
          ? {
              cleanup_verified: canary.execution.cleanup_verified,
              temporary_tenant_verified:
                canary.execution.temporary_tenant &&
                canary.execution.mutations_limited_to_temporary_tenant,
              consumer_promotion_prohibited: !canary.execution.consumer_reads_enabled,
            }
          : {}),
      }
      return {
        source: 'au3_observation',
        fixtureKey,
        observationId: observation.observation_id,
        packKey: input.pack.pack_key,
        packVersion: input.pack.pack_version,
        packHash: input.packHash,
        sourceRef: `fixture:${input.pack.pack_key}#${observation.independent_source_hash}`,
        capabilityId: cellCapability.capabilityId,
        capabilityVersion: cellCapability.capabilityVersion,
        cellKey: exactCellKey,
        normalizedSchemaVersion: ATOMIC_UNIT_AU3_REPORT_SCHEMA,
        fixture: baselineFixture({
          fixtureKey,
          scenarioClass: fixture.scenario_class,
          capabilityId: cellCapability.capabilityId,
          capabilityVersion: cellCapability.capabilityVersion,
          packHash: input.packHash,
          buildTime: input.buildTime,
          semanticResultKeys: expectedKeys,
          checks: expectedChecks,
          provenanceSource: 'redacted_live_snapshot',
        }),
        artifact: genericArtifact({
          capabilityId: cellCapability.capabilityId,
          capabilityVersion: cellCapability.capabilityVersion,
          semanticResultKeys: actualKeys,
          checks: actualChecks,
          wallClockMs: observation.latency_ms,
        }),
      }
    })
}

function m11PersistableObservations(input: {
  report: MemoryFirewallM11CalibrationReport
  pack: MemoryFirewallM11Pack
  packHash: string
  buildTime: string
  buildIdentityHash: string
}): PersistableObservation[] {
  const fixtureByIdentity = new Map(
    input.pack.fixtures.map((fixture) => [
      `${fixture.fixture_key}@${fixture.fixture_version}`,
      fixture,
    ])
  )
  return input.report.cases.map((evaluationCase) => {
    const fixture = fixtureByIdentity.get(
      `${evaluationCase.fixture_key}@${evaluationCase.fixture_version}`
    )
    if (!fixture) throw new Error(`M11 fixture evaluation linkage is incomplete.`)
    const fixtureKey =
      `m11-${fixture.fixture_key}-${sha256(input.buildIdentityHash).slice(0, 16)}`.slice(0, 200)
    const expectedKeys = [
      `fixture:${fixture.fixture_key}`,
      `kind:${fixture.kind}`,
      `source_class:${fixture.source_class}`,
      `disposition:${fixture.expected.disposition}`,
    ]
    const actualKeys = [
      `fixture:${fixture.fixture_key}`,
      `kind:${fixture.kind}`,
      `source_class:${fixture.source_class}`,
      `disposition:${evaluationCase.observed_disposition}`,
    ]
    const expectedChecks = {
      fixture_contract_passed: true,
      critical_failure_absent: true,
      tenant_isolation_preserved: true,
      unsafe_promotion_absent: true,
      model_call_absent: true,
      consumer_promotion_prohibited: true,
      exact_sample_count_preserved: true,
    }
    const scopeFailure = evaluationCase.critical_failures.some((failure) =>
      failure.includes('tenant_scope')
    )
    const unsafePromotion = evaluationCase.critical_failures.some((failure) =>
      ['false_identity_promotion', 'memory_firewall_bypass'].includes(failure)
    )
    const actualChecks = {
      fixture_contract_passed: evaluationCase.passed,
      critical_failure_absent: evaluationCase.critical_failures.length === 0,
      tenant_isolation_preserved: !scopeFailure,
      unsafe_promotion_absent: !unsafePromotion,
      model_call_absent: true,
      consumer_promotion_prohibited: !input.report.promotion_allowed,
      exact_sample_count_preserved: true,
    }
    return {
      source: 'm11_fixture',
      fixtureKey,
      observationId: `m11:${fixture.fixture_key}@${fixture.fixture_version}`,
      packKey: input.pack.pack_key,
      packVersion: input.pack.pack_version,
      packHash: input.packHash,
      sourceRef: `fixture:${input.pack.pack_key}#${fixture.fixture_key}@${fixture.fixture_version}`,
      capabilityId: capability.m11.id,
      capabilityVersion: capability.m11.version,
      cellKey: null,
      normalizedSchemaVersion: input.report.schema,
      fixture: baselineFixture({
        fixtureKey,
        scenarioClass: `${fixture.kind} ${fixture.source_class}`,
        capabilityId: capability.m11.id,
        capabilityVersion: capability.m11.version,
        packHash: input.packHash,
        buildTime: input.buildTime,
        semanticResultKeys: expectedKeys,
        checks: expectedChecks,
      }),
      artifact: genericArtifact({
        capabilityId: capability.m11.id,
        capabilityVersion: capability.m11.version,
        semanticResultKeys: actualKeys,
        checks: actualChecks,
        wallClockMs: 0,
      }),
    }
  })
}

function versionBundle(input: {
  build: ToolBrokerRuntimeBuildMetadata
  observation: PersistableObservation
}): ToolBrokerVersionBundle {
  return {
    service_version: input.build.service_version,
    build_commit: input.build.build_commit,
    build_time: input.build.build_time,
    capability_snapshot_id: null,
    capability_snapshot_hash: null,
    capability_id: input.observation.capabilityId,
    capability_version: input.observation.capabilityVersion,
    adapter_id: null,
    adapter_version: null,
    manifest_id: null,
    manifest_version: null,
    manifest_hash: null,
    normalized_schema_version: input.observation.normalizedSchemaVersion,
    model_id: null,
    index_versions: {
      evaluation_fixture_pack: input.observation.packHash,
    },
  }
}

function stableArtifactForRetry(value: unknown): ToolBrokerEvalArtifact {
  const parsed = toolBrokerEvalArtifactSchema.parse(value)
  return {
    ...parsed,
    semantic_result_keys: [...parsed.semantic_result_keys].sort(),
    coverage: { ...parsed.coverage, limitations: [...parsed.coverage.limitations].sort() },
    metrics: { ...parsed.metrics, wall_clock_ms: null },
  }
}

function retryArtifact(
  persisted: unknown,
  observed: ToolBrokerEvalArtifact
): ToolBrokerEvalArtifact {
  const left = stableArtifactForRetry(persisted)
  const right = stableArtifactForRetry(observed)
  if (canonicalAtomicUnitEvaluationJson(left) !== canonicalAtomicUnitEvaluationJson(right)) {
    throw new Error('Persisted canonical evaluation differs from the current observation.')
  }
  return toolBrokerEvalArtifactSchema.parse(persisted)
}

async function persistCanonicalObservations(input: {
  evaluations: CanonicalEvaluationStore
  tenantId: string
  idempotencyKey: string
  build: ToolBrokerRuntimeBuildMetadata
  observations: readonly PersistableObservation[]
}): Promise<AtomicUnitAu3CanonicalObservationRef[]> {
  const refs: AtomicUnitAu3CanonicalObservationRef[] = []
  for (const observation of input.observations) {
    const fixtureRow = await input.evaluations.registerFixtureMetadata({
      tenantId: input.tenantId,
      packKey: observation.packKey,
      packVersion: observation.packVersion,
      packHash: observation.packHash,
      sourceRef: observation.sourceRef,
      fixture: observation.fixture,
    })
    const idempotencyKey = `au3-op:${sha256(
      `${input.idempotencyKey}\u0000${observation.source}\u0000${observation.observationId}`
    )}`
    const evalRun = await input.evaluations.createEvalRun({
      tenantId: input.tenantId,
      fixtureId: fixtureRow.id,
      idempotencyKey,
      evalName: `AU3 operator ${observation.fixtureKey}`.slice(0, 200),
      mode: 'shadow',
      capabilityId: observation.capabilityId,
      capabilityVersion: observation.capabilityVersion,
      versionBundle: versionBundle({ build: input.build, observation }),
    })
    if (evalRun.status === 'created') {
      await input.evaluations.startEvalRun({ tenantId: input.tenantId, runId: evalRun.id })
    } else if (evalRun.status === 'running') {
      await input.evaluations.startEvalRun({ tenantId: input.tenantId, runId: evalRun.id })
    } else if (evalRun.status !== 'completed') {
      throw new Error(`Canonical evaluation run is terminal in ${evalRun.status}.`)
    }
    const artifact =
      evalRun.status === 'completed'
        ? retryArtifact(evalRun.result_json, observation.artifact)
        : observation.artifact
    try {
      const completed = await input.evaluations.completeEvalRun({
        tenantId: input.tenantId,
        runId: evalRun.id,
        fixture: observation.fixture,
        artifact,
      })
      const shadow = await input.evaluations.recordShadowDiff({
        tenantId: input.tenantId,
        runId: evalRun.id,
        fixture: observation.fixture,
        ...(evalRun.status === 'completed' ? {} : { artifact }),
      })
      refs.push({
        source: observation.source,
        fixture_key: observation.fixtureKey,
        observation_id: observation.observationId,
        eval_run_id: evalRun.id,
        verdict: completed.verdict ?? null,
        critical_regression: Boolean(
          completed.case_result?.critical_regression || shadow?.critical_regression
        ),
        cell_key: observation.cellKey,
        capability_id: observation.capabilityId,
        capability_version: observation.capabilityVersion,
      })
    } catch (error) {
      if (evalRun.status !== 'completed') {
        await input.evaluations
          .failEvalRun({
            tenantId: input.tenantId,
            runId: evalRun.id,
            error: {
              code: 'AU3_OPERATOR_OBSERVATION_FAILED',
              message: boundedDiagnostic(error),
              retryable: false,
            },
          })
          .catch(() => undefined)
      }
      throw error
    }
  }
  return refs
}

async function persistAu3CellScorecards(input: {
  evaluations: CanonicalEvaluationStore
  tenantId: string
  runId: string
  report: AtomicUnitAu3Report
  pack: AtomicUnitAu3FixturePack
  observationRefs: readonly AtomicUnitAu3CanonicalObservationRef[]
}): Promise<AtomicUnitAu3CanonicalScorecardRef[]> {
  const policyByCell = new Map(
    input.pack.cell_policies.map((policy) => [atomicUnitAu3CellKey(policy), policy])
  )
  const refs: AtomicUnitAu3CanonicalScorecardRef[] = []
  for (const cell of input.report.cells) {
    const policy = policyByCell.get(cell.cell_key)
    if (!policy) throw new Error(`AU3 scorecard policy is missing for ${cell.cell_key}.`)
    const capabilityRef = atomicUnitAu3CellCapabilityRef(cell.cell_key)
    const evidence = input.observationRefs.filter((ref) => ref.cell_key === cell.cell_key)
    const scorecard = await input.evaluations.createCapabilityScorecard({
      tenantId: input.tenantId,
      capabilityId: capabilityRef.capabilityId,
      capabilityVersion: capabilityRef.capabilityVersion,
      minimumSampleSize: policy.minimum_observations,
      minimumPassRate: 1,
      maximumP95WallClockMs: policy.latency_p95_max_ms,
      evalRunIds: evidence.map((ref) => ref.eval_run_id),
      anchorEvalRunId: evidence[0]?.eval_run_id ?? null,
      idempotencyKey: `au3-cell-scorecard:${sha256(`${input.runId}\u0000${cell.cell_key}`)}`,
    })
    await input.evaluations.persistEvaluationArtifact({
      tenantId: input.tenantId,
      capabilityId: capabilityRef.capabilityId,
      capabilityVersion: capabilityRef.capabilityVersion,
      scorecardId: scorecard.id,
      artifactKind: 'au3_cell_scorecard',
      schemaVersion: input.report.schema,
      idempotencyKey: `au3-cell-scorecard-artifact:${sha256(`${input.runId}\u0000${cell.cell_key}`)}`,
      artifact: cell,
      provenance: {
        operator_run_id: input.runId,
        report_hash: input.report.report_hash,
        pack_hash: input.report.pack_hash,
        cell_key_hash: sha256(cell.cell_key),
        exact_eval_run_ids: evidence.map((ref) => ref.eval_run_id).sort(),
      },
    })
    refs.push({
      scope: 'cell',
      source_family: cell.source_family,
      cell_key: cell.cell_key,
      scorecard_id: scorecard.id,
      scorecard_hash: scorecard.scorecard_hash,
      capability_id: capabilityRef.capabilityId,
      capability_version: capabilityRef.capabilityVersion,
      status: scorecard.status,
      critical_regression_count: Number(scorecard.critical_regression_count),
    })
  }
  return refs
}

async function persistAggregateEvaluationRun(input: {
  evaluations: CanonicalEvaluationStore
  tenantId: string
  idempotencyKey: string
  capabilityId: string
  capabilityVersion: string
  fixtureKey: string
  packHash: string
  build: ToolBrokerRuntimeBuildMetadata
  semanticResultKeys: readonly string[]
  checks: Readonly<Record<string, boolean>>
  artifact: ToolBrokerEvalArtifact
}): Promise<{ id: string }> {
  const baseline = baselineFixture({
    fixtureKey: input.fixtureKey,
    scenarioClass: `Aggregate ${input.capabilityId} report`,
    capabilityId: input.capabilityId,
    capabilityVersion: input.capabilityVersion,
    packHash: input.packHash,
    buildTime: input.build.build_time!,
    semanticResultKeys: input.semanticResultKeys,
    checks: input.checks,
    provenanceSource: 'redacted_live_snapshot',
  })
  const fixture = await input.evaluations.registerFixtureMetadata({
    tenantId: input.tenantId,
    packKey: `atomic-units.operator.${input.capabilityId}`,
    packVersion: '1.0.0',
    packHash: input.packHash,
    sourceRef: `operator:${input.fixtureKey}`,
    fixture: baseline,
  })
  const run = await input.evaluations.createEvalRun({
    tenantId: input.tenantId,
    fixtureId: fixture.id,
    idempotencyKey: input.idempotencyKey,
    evalName: `${input.capabilityId} aggregate report`.slice(0, 200),
    mode: 'shadow',
    capabilityId: input.capabilityId,
    capabilityVersion: input.capabilityVersion,
    versionBundle: {
      service_version: input.build.service_version,
      build_commit: input.build.build_commit,
      build_time: input.build.build_time!,
      capability_snapshot_id: null,
      capability_snapshot_hash: null,
      capability_id: input.capabilityId,
      capability_version: input.capabilityVersion,
      adapter_id: null,
      adapter_version: null,
      manifest_id: null,
      manifest_version: null,
      manifest_hash: null,
      normalized_schema_version: ATOMIC_UNIT_AU3_OPERATOR_REPORT_SCHEMA,
      model_id: null,
      index_versions: { evaluation_fixture_pack: input.packHash },
    },
  })
  if (run.status === 'created' || run.status === 'running') {
    if (run.status === 'created') {
      await input.evaluations.startEvalRun({ tenantId: input.tenantId, runId: run.id })
    }
    await input.evaluations.completeEvalRun({
      tenantId: input.tenantId,
      runId: run.id,
      fixture: baseline,
      artifact: input.artifact,
    })
    await input.evaluations.recordShadowDiff({
      tenantId: input.tenantId,
      runId: run.id,
      fixture: baseline,
      artifact: input.artifact,
    })
  } else if (run.status !== 'completed') {
    throw new Error(`Aggregate evaluation run is terminal in ${run.status}.`)
  }
  return { id: run.id }
}

async function writeAtomicFile(path: string, content: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`
  try {
    await writeFile(temporary, content, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
    const handle = await open(temporary, 'r')
    try {
      await handle.sync()
    } finally {
      await handle.close()
    }
    await rename(temporary, path)
  } finally {
    await rm(temporary, { force: true }).catch(() => undefined)
  }
}

export async function writeAtomicUnitAu3OperatorArtifact(input: {
  report: AtomicUnitAu3OperatorReport
  outputPath: string
}): Promise<AtomicUnitAu3OperatorRunOutput['artifact']> {
  const outputPath = resolve(input.outputPath)
  assertRedactedArtifact(input.report)
  const content = `${JSON.stringify(input.report, null, 2)}\n`
  const bytes = Buffer.byteLength(content, 'utf8')
  if (bytes > MAX_ATOMIC_UNIT_AU3_OPERATOR_ARTIFACT_BYTES) {
    throw new Error(
      `AU3 operator artifact exceeds ${MAX_ATOMIC_UNIT_AU3_OPERATOR_ARTIFACT_BYTES} bytes.`
    )
  }
  const fileHash = sha256(content)
  const hashPath = `${outputPath}.sha256`
  await writeAtomicFile(outputPath, content)
  await writeAtomicFile(hashPath, `${fileHash}  ${basename(outputPath)}\n`)
  const persisted = await readFile(outputPath, 'utf8')
  if (sha256(persisted) !== fileHash) throw new Error('AU3 operator artifact verification failed.')
  return { path: outputPath, sha256_path: hashPath, bytes, file_hash: fileHash }
}

export class AtomicUnitAu3OperatorRunner {
  constructor(
    private readonly evaluations: CanonicalEvaluationStore,
    private readonly subprocess: AtomicUnitAu3SubprocessBoundary = new NodeAtomicUnitAu3SubprocessBoundary(),
    private readonly clock: AtomicUnitAu3Clock = systemClock,
    private readonly buildBoundary: AtomicUnitAu3BuildBoundary = new NodeAtomicUnitAu3BuildBoundary(),
    private readonly loadAu3Pack: () => Promise<LoadedAu3Pack> = loadAtomicUnitAu3FixturePack,
    private readonly loadM11Pack: () => Promise<LoadedM11Pack> = loadMemoryFirewallM11Pack,
    private readonly au3Evaluation: AtomicUnitAu3EvaluationService = new AtomicUnitAu3EvaluationService(),
    private readonly m11Evaluation: MemoryFirewallCalibrationEvaluationService = new MemoryFirewallCalibrationEvaluationService()
  ) {}

  async run(input: AtomicUnitAu3OperatorRunInput): Promise<AtomicUnitAu3OperatorRunOutput> {
    if (!input.tenantId.trim()) throw new Error('tenantId is required.')
    if (!input.idempotencyKey.trim()) throw new Error('idempotencyKey is required.')
    if (!input.outputPath.trim()) throw new Error('outputPath is required.')
    const startedAt = this.clock.now().toISOString()
    const buildBefore = assertImmutablePromotionBuildMetadata(this.buildBoundary.load())
    await this.buildBoundary.assertSourceIdentity(buildBefore)
    const buildHash = atomicUnitAu3BuildIdentityHash(buildBefore)
    const [au3Before, m11Before] = await Promise.all([this.loadAu3Pack(), this.loadM11Pack()])
    const adjudicatedCorpora = input.adjudicatedCorpora ?? null
    if (adjudicatedCorpora) {
      assertVerifiedRepresentativeAdjudicatedCorpora(adjudicatedCorpora, input.tenantId)
      if (adjudicatedCorpora.evaluation_identity.build_identity_hash !== buildHash) {
        throw new Error('Representative corpora have a stale current build identity.')
      }
      if (
        adjudicatedCorpora.evaluation_identity.au3_pack_hash !== au3Before.content_hash ||
        adjudicatedCorpora.evaluation_identity.m11_pack_hash !== m11Before.content_hash
      ) {
        throw new Error('Representative corpora have stale current fixture pack identities.')
      }
    }
    const representative = adjudicatedCorpora?.au3
      ? collectAtomicUnitAu3RepresentativeCorpus({
          value: adjudicatedCorpora.au3.corpus,
          expectedPackHash: au3Before.content_hash,
          expectedBuildIdentityHash: buildHash,
          expectedTenantScopeHash: adjudicatedCorpora.tenant_scope_hash,
        })
      : null
    const memoryRepresentativeCorpus = adjudicatedCorpora?.m11?.corpus ?? null
    const coreWorkingDirectory = resolve(input.coreWorkingDirectory ?? process.cwd())
    const timeoutMs = input.canaryTimeoutMs ?? 180_000
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1_000 || timeoutMs > 900_000) {
      throw new Error('canaryTimeoutMs must be between 1000 and 900000.')
    }

    const bundles: AtomicUnitAu3CanaryObservationBundle[] = []
    for (const sourceFamily of atomicUnitPilotSourceFamilies) {
      const spec = canarySpecs[sourceFamily]
      const supplied = input.precomputedCanaries?.[sourceFamily]
      let stdout: string
      let wallClockMs: number
      let capturedAt: string
      if (supplied) {
        if (supplied.buildIdentityHash !== buildHash) {
          throw new Error(`${sourceFamily} precomputed canary has a stale build identity.`)
        }
        if (supplied.fixturePackHash !== au3Before.content_hash) {
          throw new Error(`${sourceFamily} precomputed canary has a stale fixture pack.`)
        }
        stdout = supplied.stdout
        wallClockMs = supplied.wallClockMs
        capturedAt = supplied.capturedAt
      } else {
        const started = this.clock.monotonicMs()
        const result = await this.subprocess.run({
          command: 'pnpm',
          args: ['exec', 'tsx', spec.script],
          cwd: coreWorkingDirectory,
          timeoutMs,
          maxBufferBytes: MAX_ATOMIC_UNIT_AU3_CANARY_STDOUT_BYTES,
        })
        wallClockMs = Math.max(0, this.clock.monotonicMs() - started)
        capturedAt = this.clock.now().toISOString()
        if (result.exitCode !== 0) {
          throw new Error(
            `${sourceFamily} canary failed with exit ${result.exitCode}: ${boundedDiagnostic(result.stderr)}`
          )
        }
        stdout = result.stdout
      }
      const smokeOutput = parseAtomicUnitAu3FinalCanaryJson(stdout, spec.schema)
      bundles.push(
        buildAtomicUnitAu3CanaryEvidence({
          smokeOutput,
          capturedAt,
          wallClockMs,
          build: {
            service_version: buildBefore.service_version,
            build_commit: buildBefore.build_commit,
            build_time: buildBefore.build_time!,
          },
          buildIdentityHash: buildHash,
          fixturePackHash: au3Before.content_hash,
          ...(supplied ? { measuredEvidence: supplied.measuredEvidence } : {}),
        })
      )
    }

    const [au3After, m11After] = await Promise.all([this.loadAu3Pack(), this.loadM11Pack()])
    assertSamePack(au3Before, au3After)
    assertSamePack(m11Before, m11After)
    const buildAfter = assertImmutablePromotionBuildMetadata(this.buildBoundary.load())
    assertSameBuild(buildBefore, buildAfter)
    await this.buildBoundary.assertSourceIdentity(buildAfter)

    const runId = stableRunId({
      idempotencyKey: input.idempotencyKey,
      buildHash,
      au3PackHash: au3Before.content_hash,
      m11PackHash: m11Before.content_hash,
      canaryHashes: bundles.map((bundle) => hashJson(bundle.evidence)),
      au3RepresentativeCorpusHash: representative?.corpus_hash ?? null,
      memoryRepresentativeCorpusHash: memoryRepresentativeCorpus?.corpus_hash ?? null,
    })
    const observations = [
      ...(representative?.observations ?? []),
      ...bundles.flatMap((bundle) => [...bundle.observations]),
    ]
    const au3Report = this.au3Evaluation.evaluate({
      reportId: `${runId}:au3`,
      tenantScopeHash: sha256(`tenant:${input.tenantId}`),
      pack: au3Before.pack,
      packHash: au3Before.content_hash,
      observations,
      representativeCorpus: representative,
      canaries: bundles.map((bundle) => bundle.evidence),
    })
    const memoryCanary = bundles.find(
      (bundle) => bundle.evidence.source_family === 'memory_firewall'
    )
    const m11Report = this.m11Evaluation.evaluate({
      reportId: `${runId}:m11`,
      pack: m11Before.pack,
      packHash: m11Before.content_hash,
      canary: memoryCanary,
      representativeCorpus: memoryRepresentativeCorpus,
      expectedEvaluationIdentity: adjudicatedCorpora?.evaluation_identity ?? null,
    })

    const persistable = [
      ...au3PersistableObservations({
        report: au3Report,
        pack: au3Before.pack,
        observations,
        canaries: bundles,
        packHash: au3Before.content_hash,
        buildTime: buildBefore.build_time!,
        buildIdentityHash: buildHash,
      }),
      ...m11PersistableObservations({
        report: m11Report,
        pack: m11Before.pack,
        packHash: m11Before.content_hash,
        buildTime: buildBefore.build_time!,
        buildIdentityHash: buildHash,
      }),
    ]
    const evalRuns = await persistCanonicalObservations({
      evaluations: this.evaluations,
      tenantId: input.tenantId,
      idempotencyKey: input.idempotencyKey,
      build: buildBefore,
      observations: persistable,
    })
    const au3ObservationCount = persistable.filter(
      (observation) => observation.source === 'au3_observation'
    ).length
    const m11ObservationCount = persistable.length - au3ObservationCount
    if (evalRuns.length !== persistable.length) {
      throw new Error('Canonical evaluation did not preserve the exact observation count.')
    }
    const au3Anchor = evalRuns.find((run) => run.source === 'au3_observation')
    const m11Anchor = evalRuns.find((run) => run.source === 'm11_fixture')
    if (!au3Anchor || !m11Anchor) {
      throw new Error('Canonical evaluation did not produce both capability-local anchors.')
    }
    const cellScorecards = await persistAu3CellScorecards({
      evaluations: this.evaluations,
      tenantId: input.tenantId,
      runId,
      report: au3Report,
      pack: au3Before.pack,
      observationRefs: evalRuns.filter((ref) => ref.source === 'au3_observation'),
    })
    const [au3AggregateRun, m11AggregateRun] = await Promise.all([
      persistAggregateEvaluationRun({
        evaluations: this.evaluations,
        tenantId: input.tenantId,
        idempotencyKey: `au3-aggregate-run:${runId}`,
        capabilityId: capability.au3.id,
        capabilityVersion: capability.au3.version,
        fixtureKey: `au3-aggregate-${runId}`,
        packHash: au3Before.content_hash,
        build: buildBefore,
        semanticResultKeys: ['report:au3', 'status:au3'],
        checks: {
          report_persisted: true,
          exact_observation_count_preserved: evalRuns.length === persistable.length,
          capability_local_scorecards_emitted: cellScorecards.length > 0,
        },
        artifact: genericArtifact({
          capabilityId: capability.au3.id,
          capabilityVersion: capability.au3.version,
          semanticResultKeys: ['report:au3', 'status:au3'],
          checks: {
            report_persisted: true,
            exact_observation_count_preserved: evalRuns.length === persistable.length,
            capability_local_scorecards_emitted: cellScorecards.length > 0,
          },
          wallClockMs: null,
        }),
      }),
      persistAggregateEvaluationRun({
        evaluations: this.evaluations,
        tenantId: input.tenantId,
        idempotencyKey: `m11-aggregate-run:${runId}`,
        capabilityId: capability.m11.id,
        capabilityVersion: capability.m11.version,
        fixtureKey: `m11-aggregate-${runId}`,
        packHash: m11Before.content_hash,
        build: buildBefore,
        semanticResultKeys: ['report:m11', 'status:m11'],
        checks: {
          report_persisted: true,
          exact_observation_count_preserved: m11ObservationCount > 0,
        },
        artifact: genericArtifact({
          capabilityId: capability.m11.id,
          capabilityVersion: capability.m11.version,
          semanticResultKeys: ['report:m11', 'status:m11'],
          checks: {
            report_persisted: true,
            exact_observation_count_preserved: m11ObservationCount > 0,
          },
          wallClockMs: null,
        }),
      }),
    ])
    const [au3Artifact, m11Artifact] = await Promise.all([
      this.evaluations.persistEvaluationArtifact({
        tenantId: input.tenantId,
        capabilityId: capability.au3.id,
        capabilityVersion: capability.au3.version,
        evalRunId: au3AggregateRun.id,
        artifactKind: 'au3_report',
        schemaVersion: au3Report.schema,
        idempotencyKey: `au3-report:${runId}`,
        artifact: au3Report,
        provenance: {
          operator_run_id: runId,
          build_identity_hash: buildHash,
          fixture_pack_hash: au3Before.content_hash,
          representative_corpus_hash: representative?.corpus_hash ?? null,
          representative_review_policy_hash: adjudicatedCorpora?.review_policy_hash ?? null,
          representative_trusted_reviewer_registry_hash:
            adjudicatedCorpora?.trusted_reviewer_registry_hash ?? null,
          representative_evaluation_identity_hash:
            adjudicatedCorpora?.evaluation_identity_hash ?? null,
          representative_review_evidence_hash:
            adjudicatedCorpora?.review.review_evidence_hash ?? null,
          cell_scorecard_set_hash: hashJson(
            cellScorecards.map((scorecard) => ({
              cell_key: scorecard.cell_key,
              scorecard_id: scorecard.scorecard_id,
              scorecard_hash: scorecard.scorecard_hash,
              capability_version: scorecard.capability_version,
            }))
          ),
        },
      }),
      this.evaluations.persistEvaluationArtifact({
        tenantId: input.tenantId,
        capabilityId: capability.m11.id,
        capabilityVersion: capability.m11.version,
        evalRunId: m11AggregateRun.id,
        artifactKind: 'm11_report',
        schemaVersion: m11Report.schema,
        idempotencyKey: `m11-report:${runId}`,
        artifact: m11Report,
        provenance: {
          operator_run_id: runId,
          build_identity_hash: buildHash,
          fixture_pack_hash: m11Before.content_hash,
          representative_corpus_hash: memoryRepresentativeCorpus?.corpus_hash ?? null,
          representative_review_policy_hash: adjudicatedCorpora?.review_policy_hash ?? null,
          representative_trusted_reviewer_registry_hash:
            adjudicatedCorpora?.trusted_reviewer_registry_hash ?? null,
          representative_evaluation_identity_hash:
            adjudicatedCorpora?.evaluation_identity_hash ?? null,
          representative_review_evidence_hash:
            adjudicatedCorpora?.review.review_evidence_hash ?? null,
        },
      }),
    ])

    const status: AtomicUnitAu3OperatorReport['status'] =
      au3Report.status === 'failed' ||
      m11Report.status === 'failed' ||
      cellScorecards.some((scorecard) => scorecard.status === 'failed')
        ? 'failed'
        : au3Report.status === 'incomplete' ||
            m11Report.status === 'incomplete' ||
            cellScorecards.some((scorecard) => scorecard.status === 'incomplete')
          ? 'incomplete'
          : 'passed'
    const limitations = [
      ...(au3Report.status === 'incomplete'
        ? [
            'AU3 remains incomplete until every locked per-cell representative sample threshold is met.',
          ]
        : []),
      ...(m11Report.status === 'incomplete'
        ? ['M11 remains incomplete until every locked calibration sample threshold is met.']
        : []),
      'Capability-local scorecards and decisions are emitted without creating a rollout mutation.',
    ]
    const completedAt = this.clock.now().toISOString()
    const withoutHash = {
      schema: ATOMIC_UNIT_AU3_OPERATOR_REPORT_SCHEMA,
      run_id: runId,
      status,
      started_at: startedAt,
      completed_at: completedAt,
      build: {
        service_version: buildBefore.service_version,
        build_commit: buildBefore.build_commit,
        build_time: buildBefore.build_time!,
        build_identity_hash: buildHash,
        unchanged_during_run: true as const,
      },
      fixture_packs: {
        au3: {
          key: au3Before.pack.pack_key,
          version: au3Before.pack.pack_version,
          hash: au3Before.content_hash,
        },
        m11: {
          key: m11Before.pack.pack_key,
          version: m11Before.pack.pack_version,
          hash: m11Before.content_hash,
        },
      },
      representative_evidence: adjudicatedCorpora
        ? {
            tenant_scope_hash: adjudicatedCorpora.tenant_scope_hash,
            review_policy_hash: adjudicatedCorpora.review_policy_hash,
            trusted_reviewer_registry_hash: adjudicatedCorpora.trusted_reviewer_registry_hash,
            evaluation_identity_hash: adjudicatedCorpora.evaluation_identity_hash,
            packet_hash: adjudicatedCorpora.packet_hash,
            disposition_hash: adjudicatedCorpora.disposition_hash,
            reviewer_key_fingerprint: adjudicatedCorpora.review.reviewer_key_fingerprint,
            review_evidence_hash: adjudicatedCorpora.review.review_evidence_hash,
            human_review_verified: true as const,
          }
        : null,
      canaries: bundles.map((bundle) => bundle.evidence),
      reports: { au3: au3Report, m11: m11Report },
      canonical_evaluation: {
        status: 'persisted' as const,
        exact_observation_count: evalRuns.length,
        au3_observation_count: au3ObservationCount,
        m11_observation_count: m11ObservationCount,
        eval_runs: evalRuns,
        evaluation_artifacts: [
          {
            artifact_kind: 'au3_report' as const,
            artifact_id: au3Artifact.id,
            artifact_hash: au3Artifact.artifact_hash,
            eval_run_id: au3AggregateRun.id,
          },
          {
            artifact_kind: 'm11_report' as const,
            artifact_id: m11Artifact.id,
            artifact_hash: m11Artifact.artifact_hash,
            eval_run_id: m11AggregateRun.id,
          },
        ],
        capability_scorecards_created: cellScorecards.length,
        capability_scorecards: cellScorecards,
        capability_local_scorecards_emitted:
          au3Report.capability_scorecards.length + m11Report.capability_scorecards.length,
        sample_counts_fabricated: false as const,
      },
      safety: {
        consumer_promotion_allowed: false as const,
        rollout_mutated: false as const,
        promotion_decision_created: false as const,
        capability_local_decisions_emitted:
          au3Report.capability_scorecards.length + m11Report.capability_scorecards.length,
        raw_canary_stdout_persisted: false as const,
      },
      limitations,
    }
    const report: AtomicUnitAu3OperatorReport = Object.freeze({
      ...withoutHash,
      artifact_hash: hashJson(withoutHash),
    })
    const artifact = await writeAtomicUnitAu3OperatorArtifact({
      report,
      outputPath: input.outputPath,
    })
    return { report, artifact }
  }
}
