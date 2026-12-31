import { createHash } from 'node:crypto'

import { z } from 'zod'

import type { C0ClosureBuildProof } from './C0ClosureBuildVerifier'

export const TOOL_BROKER_WORKLOAD_COLLECTION_SCHEMA =
  'sara.toolbroker.workload-collection.v1' as const
export const TOOL_BROKER_SUITE_COVERAGE_LEDGER_SCHEMA =
  'sara.toolbroker.suite-coverage-ledger.v1' as const

export const toolBrokerRequiredCoverageChecks = [
  'representative_load',
  'calibration',
  'cancellation',
  'security',
  'five_class',
  'rollback',
  'slo',
] as const
export type ToolBrokerRequiredCoverageCheck = (typeof toolBrokerRequiredCoverageChecks)[number]

export const toolBrokerObservationCategories = [
  'load',
  'calibration',
  'cancellation',
  'claim_state',
  'normalized_error',
  'security',
  'queue_slo',
  'rollback',
  'cleanup',
] as const
export type ToolBrokerObservationCategory = (typeof toolBrokerObservationCategories)[number]

const bounded = (maximum: number) => z.string().trim().min(1).max(maximum)
const boundedKey = bounded(200).regex(/^[a-zA-Z0-9][a-zA-Z0-9._:-]*$/)
const sha256 = z.string().regex(/^[a-f0-9]{64}$/)

const durableArtifactSchema = z
  .object({
    artifact_ref: bounded(500),
    artifact_hash: sha256,
  })
  .strict()

const workloadWindowBaseSchema = z
  .object({
    window_key: boundedKey,
    sequence: z.union([z.literal(1), z.literal(2)]),
    started_at: z.string().datetime(),
    ended_at: z.string().datetime(),
    immutable: z.literal(true),
    artifact_ref: bounded(500),
    artifact_hash: sha256,
  })
  .strict()

const workloadWindowSchema = workloadWindowBaseSchema.extend({ window_hash: sha256 }).strict()

export const toolBrokerWorkloadCollectionSchema = z
  .object({
    schema: z.literal(TOOL_BROKER_WORKLOAD_COLLECTION_SCHEMA),
    collection_key: boundedKey,
    source: z.enum(['synthetic_redacted', 'redacted_live_observation']),
    captured_at: z.string().datetime(),
    mutable_history_dependency: z.literal(false),
    capability: z.object({ id: bounded(200), version: bounded(100) }).strict(),
    build: z
      .object({
        identity_hash: sha256,
        build_commit: z.string().regex(/^[a-f0-9]{40}$/),
        capability_registry_digest: sha256,
      })
      .strict(),
    capability_graph: z
      .object({
        snapshot_id: bounded(200),
        snapshot_hash: sha256,
      })
      .strict(),
    versions: z
      .object({
        adapter_id: bounded(200),
        adapter_version: bounded(100),
        manifest_id: bounded(200),
        manifest_version: bounded(100),
        manifest_hash: sha256,
        normalized_schema_version: bounded(100),
      })
      .strict(),
    coverage: z
      .object({
        objective: bounded(500),
        expected_observation_count: z.number().int().min(1).max(200_000),
        observed_observation_count: z.number().int().min(0).max(200_000),
        status: z.enum(['complete_for_request', 'partial', 'unknown']),
        limitations: z.array(bounded(500)).max(100),
      })
      .strict(),
    windows: z.array(workloadWindowSchema).length(2),
    observation_bindings: z
      .array(
        z
          .object({
            observation_key: boundedKey,
            category: z.enum(toolBrokerObservationCategories),
            window_key: boundedKey,
            eval_run_id: bounded(200),
            trace_id: bounded(200),
            replay_artifact_ref: bounded(500),
            replay_artifact_hash: sha256,
            durable_artifact_ref: bounded(500),
            durable_artifact_hash: sha256,
          })
          .strict()
      )
      .min(1)
      .max(200_000),
  })
  .strict()

export type ToolBrokerWorkloadCollection = z.infer<typeof toolBrokerWorkloadCollectionSchema>

export const toolBrokerSuiteCoverageLedgerSchema = z
  .object({
    schema: z.literal(TOOL_BROKER_SUITE_COVERAGE_LEDGER_SCHEMA),
    entries: z
      .array(
        z
          .object({
            check: z.enum(toolBrokerRequiredCoverageChecks),
            status: z.literal('complete'),
            window_keys: z.array(boundedKey).length(2),
            observation_keys: z.array(boundedKey).max(200_000),
            artifacts: z.array(durableArtifactSchema).min(1).max(10_000),
          })
          .strict()
      )
      .length(toolBrokerRequiredCoverageChecks.length),
  })
  .strict()

export type ToolBrokerSuiteCoverageLedger = z.infer<typeof toolBrokerSuiteCoverageLedgerSchema>

function canonicalJson(value: unknown): string {
  if (value === null) return 'null'
  if (typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value)
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('Evidence JSON contains a non-finite number.')
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (typeof value !== 'object' || value === undefined) {
    throw new Error('Evidence JSON contains a non-JSON value.')
  }
  return `{${Object.entries(value as Record<string, unknown>)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, child]) => `${JSON.stringify(key)}:${canonicalJson(child)}`)
    .join(',')}}`
}

export function hashToolBrokerWorkloadEvidence(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value)).digest('hex')
}

export function hashToolBrokerWorkloadWindow(
  value: Omit<z.infer<typeof workloadWindowSchema>, 'window_hash'>
): string {
  return hashToolBrokerWorkloadEvidence(workloadWindowBaseSchema.parse(value))
}

function exactSet(actual: Iterable<string>, expected: Iterable<string>, label: string): void {
  const actualValues = [...actual]
  const expectedValues = [...expected]
  const actualSet = new Set(actualValues)
  const expectedSet = new Set(expectedValues)
  if (
    actualSet.size !== actualValues.length ||
    expectedSet.size !== expectedValues.length ||
    actualSet.size !== expectedSet.size ||
    [...actualSet].some((item) => !expectedSet.has(item))
  ) {
    throw new Error(`${label} is missing, duplicated, or ambiguously bound.`)
  }
}

export interface ToolBrokerWorkloadEvidenceValidation {
  workload: ToolBrokerWorkloadCollection
  coverage_ledger: ToolBrokerSuiteCoverageLedger
  workload_hash: string
  coverage_ledger_hash: string
  window_hashes: string[]
}

export function assertToolBrokerWorkloadEvidence(input: {
  workload: unknown
  coverageLedger: unknown
  capability: { id: string; version: string }
  buildProof: C0ClosureBuildProof
  expectedObservationKeys: readonly string[]
  expectedCoverageObservationKeys: Readonly<
    Record<ToolBrokerRequiredCoverageCheck, readonly string[]>
  >
}): ToolBrokerWorkloadEvidenceValidation {
  const workload = toolBrokerWorkloadCollectionSchema.parse(input.workload)
  const ledger = toolBrokerSuiteCoverageLedgerSchema.parse(input.coverageLedger)
  if (
    workload.capability.id !== input.capability.id ||
    workload.capability.version !== input.capability.version
  ) {
    throw new Error('Workload provenance does not match the evaluated capability version.')
  }
  if (
    workload.build.identity_hash !== input.buildProof.identity_hash ||
    workload.build.build_commit !== input.buildProof.bundle.build_commit ||
    workload.build.capability_registry_digest !== input.buildProof.bundle.capability_registry_digest
  ) {
    throw new Error('Workload provenance does not match the exact immutable runtime build.')
  }

  const windows = [...workload.windows].sort((left, right) => left.sequence - right.sequence)
  if (windows[0]?.sequence !== 1 || windows[1]?.sequence !== 2) {
    throw new Error('Workload evidence requires exactly two ordered immutable windows.')
  }
  if (new Set(windows.map((window) => window.window_key)).size !== 2) {
    throw new Error('Workload window identities are ambiguous.')
  }
  for (const window of windows) {
    const { window_hash: windowHash, ...payload } = window
    if (hashToolBrokerWorkloadWindow(payload) !== windowHash) {
      throw new Error(`Workload window ${window.window_key} has an invalid immutable identity.`)
    }
    if (new Date(window.started_at).getTime() >= new Date(window.ended_at).getTime()) {
      throw new Error(`Workload window ${window.window_key} has an invalid time range.`)
    }
  }
  if (new Date(windows[0]!.ended_at).getTime() > new Date(windows[1]!.started_at).getTime()) {
    throw new Error('Workload windows overlap and cannot be reproduced independently.')
  }

  const bindingKeys = workload.observation_bindings.map((binding) => binding.observation_key)
  if (new Set(bindingKeys).size !== bindingKeys.length) {
    throw new Error('Workload observations have ambiguous duplicate provenance bindings.')
  }
  exactSet(bindingKeys, input.expectedObservationKeys, 'Workload observation provenance')
  const windowKeys = new Set(windows.map((window) => window.window_key))
  for (const binding of workload.observation_bindings) {
    if (!windowKeys.has(binding.window_key)) {
      throw new Error(`Observation ${binding.observation_key} references an unknown window.`)
    }
  }
  for (const windowKey of windowKeys) {
    if (!workload.observation_bindings.some((binding) => binding.window_key === windowKey)) {
      throw new Error(`Workload window ${windowKey} has no bound observations.`)
    }
  }
  if (
    workload.coverage.status !== 'complete_for_request' ||
    workload.coverage.limitations.length > 0 ||
    workload.coverage.expected_observation_count !== input.expectedObservationKeys.length ||
    workload.coverage.observed_observation_count !== input.expectedObservationKeys.length
  ) {
    throw new Error('Workload coverage is missing, partial, or inconsistent with observations.')
  }

  const ledgerChecks = ledger.entries.map((entry) => entry.check)
  exactSet(ledgerChecks, toolBrokerRequiredCoverageChecks, 'Suite coverage ledger')
  const bindingKeySet = new Set(bindingKeys)
  const bindingWindowByKey = new Map(
    workload.observation_bindings.map((binding) => [binding.observation_key, binding.window_key])
  )
  for (const entry of ledger.entries) {
    exactSet(entry.window_keys, windowKeys, `Coverage ledger windows for ${entry.check}`)
    exactSet(
      entry.observation_keys,
      input.expectedCoverageObservationKeys[entry.check],
      `Coverage ledger observations for ${entry.check}`
    )
    if (entry.observation_keys.some((key) => !bindingKeySet.has(key))) {
      throw new Error(`Coverage ledger ${entry.check} references an unbound observation.`)
    }
    const observedWindowKeys = new Set(
      entry.observation_keys.flatMap((key) => {
        const windowKey = bindingWindowByKey.get(key)
        return windowKey ? [windowKey] : []
      })
    )
    if (
      observedWindowKeys.size !== windowKeys.size ||
      [...windowKeys].some((windowKey) => !observedWindowKeys.has(windowKey))
    ) {
      throw new Error(
        `${entry.check} coverage must include observations from both workload windows.`
      )
    }
  }

  return {
    workload,
    coverage_ledger: ledger,
    workload_hash: hashToolBrokerWorkloadEvidence(workload),
    coverage_ledger_hash: hashToolBrokerWorkloadEvidence(ledger),
    window_hashes: windows.map((window) => window.window_hash),
  }
}
