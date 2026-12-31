import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import type { ToolBrokerRuntimeBuildMetadata } from '../../src/toolbroker/rollout/PromotionBuildProvenance'
import { canonicalAtomicUnitEvaluationJson } from './AtomicUnitAu3FixtureRegistry'
import {
  AtomicUnitAu3OperatorRunner,
  parseAtomicUnitAu3FinalCanaryJson,
  type AtomicUnitAu3Clock,
  type AtomicUnitAu3PrecomputedCanary,
} from './AtomicUnitAu3OperatorRunner'

const temporaryDirectories: string[] = []

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((path) => rm(path, { recursive: true })))
})

function build(): ToolBrokerRuntimeBuildMetadata {
  return {
    service_version: '1.0.0',
    build_commit: 'a'.repeat(40),
    build_time: '2026-07-13T04:00:00.000Z',
    build_dirty: false,
    capability_registry_digest: 'b'.repeat(64),
    metadata_source: 'bundle_manifest',
  }
}

const FIXTURE_PACK_HASH = '9292f06a3d9f46980d875172e7319622489527a5f6537c324376c71a3e23a98b'

function buildIdentityHash(): string {
  const value = build()
  return createHash('sha256')
    .update(
      canonicalAtomicUnitEvaluationJson({
        service_version: value.service_version,
        build_commit: value.build_commit,
        build_time: value.build_time,
        build_dirty: value.build_dirty,
        capability_registry_digest: value.capability_registry_digest,
        metadata_source: value.metadata_source,
      })
    )
    .digest('hex')
}

function output<T extends { schema: string }>(value: T): AtomicUnitAu3PrecomputedCanary {
  const sourceFamily = value.schema.includes('dam-smoke')
    ? 'dam_document'
    : value.schema.includes('chat-smoke')
      ? 'chat_explicit'
      : value.schema.includes('memory-smoke')
        ? 'memory_firewall'
        : 'initiative'
  return {
    stdout: `bounded diagnostic\n${JSON.stringify(value)}\n`,
    wallClockMs: 25,
    capturedAt: '2026-07-13T04:01:00.000Z',
    buildIdentityHash: buildIdentityHash(),
    fixturePackHash: FIXTURE_PACK_HASH,
    measuredEvidence: {
      schema: 'sara.atomic-unit.au3-measured-canary.v1',
      measurement_run_id: `measured:${sourceFamily}`,
      source_family: sourceFamily,
      build_identity_hash: buildIdentityHash(),
      fixture_pack_hash: FIXTURE_PACK_HASH,
      manifest_hash: 'c'.repeat(64),
      source_snapshot_hash: 'd'.repeat(64),
      request_profile_hash: 'e'.repeat(64),
      security: {
        hostile_rls_attempts: 1,
        hostile_rls_blocked: 1,
        no_ai_usage_attempts: 1,
        no_ai_usage_blocked: 1,
        secret_or_private_payload_exposures: 0,
      },
      lifecycle: {
        invalidation_attempts: 100,
        invalidation_succeeded: 100,
        invalidation_latency_p95_ms: 10,
        cancellation_attempts: 100,
        cancellation_succeeded: 100,
        late_activations: 0,
        retry_attempts: 100,
        retry_exactly_once: 100,
        duplicate_current_states: 0,
        stale_writer_commits: 0,
      },
    },
  }
}

function precomputedCanaries() {
  const base = {
    passed: true,
    rollout_stage: 'shadow',
    model_calls: 0,
    provider_calls: 0,
    consumer_reads_enabled: false,
    cleanup_verified: true,
  }
  return {
    initiative: output({
      schema: 'sara.atomic-units.au2-shadow-smoke.v1',
      ...base,
      virtual_unit_count: 1,
      candidate_count: 0,
      canonical_unit_count: 0,
    }),
    dam_document: output({
      schema: 'sara.atomic-units.au2-dam-smoke.v1',
      ...base,
      virtual_unit_count: 1,
      candidate_count: 0,
      canonical_unit_count: 0,
      physical_visual_page_ref_count: 0,
      visual_abstention: true,
    }),
    chat_explicit: output({
      schema: 'sara.atomic-units.au2-chat-smoke.v1',
      ...base,
      created_kind: 'created',
      retry_kind: 'already_finalized',
      cancelled_kind: 'cancelled',
      candidate_count: 1,
      canonical_unit_count: 0,
      cancelled_message_count: 0,
    }),
    memory_firewall: output({
      schema: 'sara.atomic-units.au2-memory-smoke.v1',
      ...base,
      primary_record_count: 1,
      primary_reused_on_retry: true,
      shadow_candidate_count: 1,
      canonical_unit_count: 1,
      primary_write_preceded_shadow: true,
    }),
  } as const
}

function evaluationStore() {
  let runCount = 0
  let scorecardCount = 0
  return {
    registerFixtureMetadata: vi.fn(async (input: any) => ({
      id: `fixture:${input.fixture.fixture_key}`,
    })),
    createEvalRun: vi.fn(async () => ({
      id: `eval:${++runCount}`,
      status: 'created',
      result_json: {},
    })),
    startEvalRun: vi.fn(async () => ({ status: 'running' })),
    completeEvalRun: vi.fn(async () => ({
      verdict: 'passed',
      case_result: { critical_regression: false },
    })),
    recordShadowDiff: vi.fn(async () => ({ critical_regression: false })),
    failEvalRun: vi.fn(async () => ({ status: 'failed' })),
    createCapabilityScorecard: vi.fn(
      async (input: { evalRunIds?: string[]; minimumSampleSize: number }) => ({
        id: `scorecard:${++scorecardCount}`,
        scorecard_hash: createHash('sha256').update(String(scorecardCount)).digest('hex'),
        status:
          (input.evalRunIds?.length ?? 0) >= input.minimumSampleSize ? 'passed' : 'incomplete',
        critical_regression_count: 0,
      })
    ),
    persistEvaluationArtifact: vi.fn(async (input: any) => ({
      id: `artifact:${input.artifactKind}`,
      artifact_hash: input.artifactKind === 'au3_report' ? 'a'.repeat(64) : 'b'.repeat(64),
    })),
  }
}

const fixedClock: AtomicUnitAu3Clock = {
  now: () => new Date('2026-07-13T04:02:00.000Z'),
  monotonicMs: () => 100,
}

describe('AtomicUnitAu3OperatorRunner', () => {
  it('parses only the final schema JSON line', () => {
    const parsed = parseAtomicUnitAu3FinalCanaryJson(
      `diagnostic\n${JSON.stringify({
        schema: 'expected.v1',
        cleanup_verified: true,
      })}\n`,
      'expected.v1'
    )
    expect(parsed).toMatchObject({ schema: 'expected.v1', cleanup_verified: true })
    expect(() =>
      parseAtomicUnitAu3FinalCanaryJson(
        `${JSON.stringify({ schema: 'expected.v1', cleanup_verified: true })}\ntrailing text\n`,
        'expected.v1'
      )
    ).toThrow(/final stdout line is not schema JSON/i)
  })

  it('persists exactly the observed AU3 and M11 samples and remains incomplete', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'sara-au3-operator-'))
    temporaryDirectories.push(directory)
    const outputPath = join(directory, 'report.json')
    const store = evaluationStore()
    const subprocess = { run: vi.fn(async () => ({ exitCode: 1, stdout: '', stderr: '' })) }
    const sourceIdentity = vi.fn(async () => undefined)
    const runner = new AtomicUnitAu3OperatorRunner(store as any, subprocess, fixedClock, {
      load: build,
      assertSourceIdentity: sourceIdentity,
    })

    const result = await runner.run({
      tenantId: 'fixture-tenant',
      idempotencyKey: 'bounded-au3-test',
      outputPath,
      precomputedCanaries: precomputedCanaries(),
    })

    expect(subprocess.run).not.toHaveBeenCalled()
    expect(sourceIdentity).toHaveBeenCalledTimes(2)
    expect(result.report.status).toBe('incomplete')
    expect(result.report.reports.au3.status).toBe('incomplete')
    expect(result.report.reports.m11.status).toBe('incomplete')
    expect(result.report.canonical_evaluation).toMatchObject({
      exact_observation_count: 21,
      au3_observation_count: 5,
      m11_observation_count: 16,
      capability_scorecards_created: 42,
      capability_local_scorecards_emitted: 6,
      sample_counts_fabricated: false,
    })
    expect(store.registerFixtureMetadata).toHaveBeenCalledTimes(23)
    expect(store.createEvalRun).toHaveBeenCalledTimes(23)
    expect(store.completeEvalRun).toHaveBeenCalledTimes(23)
    expect(store.recordShadowDiff).toHaveBeenCalledTimes(23)
    expect(store.createCapabilityScorecard).toHaveBeenCalledTimes(42)
    expect(store.persistEvaluationArtifact).toHaveBeenCalledTimes(44)
    expect(result.report.canonical_evaluation.evaluation_artifacts).toEqual([
      {
        artifact_kind: 'au3_report',
        artifact_id: 'artifact:au3_report',
        artifact_hash: 'a'.repeat(64),
        eval_run_id: 'eval:22',
      },
      {
        artifact_kind: 'm11_report',
        artifact_id: 'artifact:m11_report',
        artifact_hash: 'b'.repeat(64),
        eval_run_id: 'eval:23',
      },
    ])
    expect(result.report.safety).toEqual({
      consumer_promotion_allowed: false,
      rollout_mutated: false,
      promotion_decision_created: false,
      capability_local_decisions_emitted: 6,
      raw_canary_stdout_persisted: false,
    })
    const persisted = JSON.parse(await readFile(outputPath, 'utf8'))
    expect(persisted.artifact_hash).toBe(result.report.artifact_hash)
    expect(JSON.stringify(persisted)).not.toContain('bounded diagnostic')
    expect((await readFile(`${outputPath}.sha256`, 'utf8')).trim()).toContain(
      result.artifact.file_hash
    )
  })

  it('invokes every missing bounded canary through the injected subprocess', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'sara-au3-subprocess-'))
    temporaryDirectories.push(directory)
    const byScript = precomputedCanaries()
    const outputs = new Map([
      ['src/scripts/atomic-units-au2-shadow-smoke.ts', byScript.initiative.stdout],
      ['src/scripts/atomic-units-au2-dam-smoke.ts', byScript.dam_document.stdout],
      ['src/scripts/atomic-units-au2-chat-smoke.ts', byScript.chat_explicit.stdout],
      ['src/scripts/atomic-units-au2-memory-smoke.ts', byScript.memory_firewall.stdout],
    ])
    const subprocess = {
      run: vi.fn(async (input: any) => ({
        exitCode: 0,
        stdout: outputs.get(input.args.at(-1))!,
        stderr: '',
      })),
    }
    const runner = new AtomicUnitAu3OperatorRunner(
      evaluationStore() as any,
      subprocess,
      fixedClock,
      { load: build, assertSourceIdentity: async () => undefined }
    )
    const result = await runner.run({
      tenantId: 'fixture-tenant',
      idempotencyKey: 'subprocess-test',
      outputPath: join(directory, 'report.json'),
      coreWorkingDirectory: '/fixture/core',
    })

    expect(result.report.canaries).toHaveLength(4)
    expect(subprocess.run).toHaveBeenCalledTimes(4)
    expect(subprocess.run).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        command: 'pnpm',
        args: ['exec', 'tsx', 'src/scripts/atomic-units-au2-shadow-smoke.ts'],
        cwd: '/fixture/core',
      })
    )
  })

  it('fails closed when immutable build identity changes during collection', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'sara-au3-build-drift-'))
    temporaryDirectories.push(directory)
    let loadCount = 0
    const runner = new AtomicUnitAu3OperatorRunner(
      evaluationStore() as any,
      { run: vi.fn() },
      fixedClock,
      {
        load: () => ({
          ...build(),
          build_commit: loadCount++ === 0 ? 'a'.repeat(40) : 'c'.repeat(40),
        }),
        assertSourceIdentity: async () => undefined,
      }
    )
    await expect(
      runner.run({
        tenantId: 'fixture-tenant',
        idempotencyKey: 'drift-test',
        outputPath: join(directory, 'report.json'),
        precomputedCanaries: precomputedCanaries(),
      })
    ).rejects.toThrow(/build identity changed/i)
  })

  it('marks a newly started canonical evaluation failed when attachment fails', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'sara-au3-ledger-failure-'))
    temporaryDirectories.push(directory)
    const store = evaluationStore()
    store.completeEvalRun.mockRejectedValueOnce(new Error('bounded persistence failure'))
    const runner = new AtomicUnitAu3OperatorRunner(store as any, { run: vi.fn() }, fixedClock, {
      load: build,
      assertSourceIdentity: async () => undefined,
    })

    await expect(
      runner.run({
        tenantId: 'fixture-tenant',
        idempotencyKey: 'ledger-failure-test',
        outputPath: join(directory, 'report.json'),
        precomputedCanaries: precomputedCanaries(),
      })
    ).rejects.toThrow('bounded persistence failure')
    expect(store.failEvalRun).toHaveBeenCalledWith({
      tenantId: 'fixture-tenant',
      runId: 'eval:1',
      error: {
        code: 'AU3_OPERATOR_OBSERVATION_FAILED',
        message: 'bounded persistence failure',
        retryable: false,
      },
    })
  })
})
