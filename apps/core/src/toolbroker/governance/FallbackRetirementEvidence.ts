import { createHash } from 'node:crypto'

import { z } from 'zod'

import type { ToolBrokerFallbackArtifactRow } from './ToolBrokerFallbackRetirementStore'

export const FALLBACK_RETIREMENT_ARTIFACT_KINDS = {
  representativeSuite: 'representative_suite',
  scorecardReproduction: 'scorecard_reproduction',
  zeroReader: 'fallback_zero_reader',
  restoreRehearsal: 'fallback_restore_rehearsal',
} as const

export interface FallbackRetirementArtifactIds {
  readonly representativeSuite: string
  readonly scorecardReproduction: string
  readonly zeroReader: string
  readonly restoreRehearsal: string
}

const bounded = (maximum: number) => z.string().trim().min(1).max(maximum)

const zeroReaderEvidenceSchema = z
  .object({
    schema: z.literal('sara.toolbroker.fallback-zero-reader.v1'),
    fallback_capability_id: bounded(200),
    fallback_capability_version: bounded(100),
    observation_window_started_at: z.string().datetime(),
    observation_window_ended_at: z.string().datetime(),
    reader_count: z.literal(0),
    source: z.literal('runtime_telemetry'),
  })
  .strict()

const restoreRehearsalEvidenceSchema = z
  .object({
    schema: z.literal('sara.toolbroker.fallback-restore-rehearsal.v1'),
    fallback_capability_id: bounded(200),
    fallback_capability_version: bounded(100),
    passed: z.literal(true),
    exact_version_restored: z.literal(true),
    emergency_restore_verified: z.literal(true),
    admin_debug_verified: z.literal(true),
    rehearsed_at: z.string().datetime(),
  })
  .strict()

export interface ValidatedFallbackRetirementEvidence {
  readonly rolloutCreatedAt: string
  readonly artifacts: readonly {
    readonly id: string
    readonly kind: string
    readonly hash: string
  }[]
}

function timestamp(value: Date | string, field: string): number {
  const result = value instanceof Date ? value.getTime() : Date.parse(value)
  if (!Number.isFinite(result)) throw new Error(`${field} must be a valid timestamp.`)
  return result
}

function canonicalJson(value: unknown): string {
  if (value === null) return 'null'
  if (typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value)
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('Artifact contains a non-finite number.')
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (typeof value !== 'object' || value === undefined) {
    throw new Error('Artifact contains a non-JSON value.')
  }
  return `{${Object.entries(value as Record<string, unknown>)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, child]) => `${JSON.stringify(key)}:${canonicalJson(child)}`)
    .join(',')}}`
}

export function hashFallbackRetirementArtifact(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value)).digest('hex')
}

function expectedArtifact(
  rows: readonly ToolBrokerFallbackArtifactRow[],
  id: string,
  kind: string
): ToolBrokerFallbackArtifactRow {
  const matches = rows.filter((row) => row.id === id && row.artifact_kind === kind)
  if (matches.length !== 1) {
    throw new Error(`Required fallback retirement artifact is missing or ambiguous: ${kind}.`)
  }
  const artifact = matches[0]
  if (!artifact) throw new Error(`Required fallback retirement artifact is missing: ${kind}.`)
  return artifact
}

export function validateFallbackRetirementEvidence(input: {
  readonly rows: readonly ToolBrokerFallbackArtifactRow[]
  readonly ids: FallbackRetirementArtifactIds
  readonly capabilityId: string
  readonly capabilityVersion: string
  readonly fallbackCapabilityId: string
  readonly fallbackCapabilityVersion: string
  readonly scorecardId: string
  readonly rolloutCreatedAt: Date | string
  readonly minimumZeroReaderWindowMs: number
  readonly now?: Date
}): ValidatedFallbackRetirementEvidence {
  const requested = [
    [input.ids.representativeSuite, FALLBACK_RETIREMENT_ARTIFACT_KINDS.representativeSuite],
    [input.ids.scorecardReproduction, FALLBACK_RETIREMENT_ARTIFACT_KINDS.scorecardReproduction],
    [input.ids.zeroReader, FALLBACK_RETIREMENT_ARTIFACT_KINDS.zeroReader],
    [input.ids.restoreRehearsal, FALLBACK_RETIREMENT_ARTIFACT_KINDS.restoreRehearsal],
  ] as const
  const artifacts = requested.map(([id, kind]) => expectedArtifact(input.rows, id, kind))

  for (const artifact of artifacts) {
    if (
      artifact.capability_id !== input.capabilityId ||
      artifact.capability_version !== input.capabilityVersion ||
      artifact.scorecard_id !== input.scorecardId ||
      !/^[a-f0-9]{64}$/.test(artifact.artifact_hash) ||
      artifact.artifact_hash !== hashFallbackRetirementArtifact(artifact.artifact_json)
    ) {
      throw new Error('Fallback retirement evidence does not match the exact capability version.')
    }
  }

  const zeroReader = expectedArtifact(
    input.rows,
    input.ids.zeroReader,
    FALLBACK_RETIREMENT_ARTIFACT_KINDS.zeroReader
  )
  const parsedZeroReader = zeroReaderEvidenceSchema.parse(zeroReader.artifact_json)
  const rolloutCreatedAt = timestamp(input.rolloutCreatedAt, 'Rollout created_at')
  const zeroReaderStartedAt = timestamp(
    parsedZeroReader.observation_window_started_at,
    'Zero-reader observation window start'
  )
  const zeroReaderEndedAt = timestamp(
    parsedZeroReader.observation_window_ended_at,
    'Zero-reader observation window end'
  )
  const now = (input.now ?? new Date()).getTime()
  if (
    parsedZeroReader.fallback_capability_id !== input.fallbackCapabilityId ||
    parsedZeroReader.fallback_capability_version !== input.fallbackCapabilityVersion ||
    zeroReaderEndedAt - zeroReaderStartedAt < input.minimumZeroReaderWindowMs ||
    zeroReaderStartedAt < rolloutCreatedAt ||
    zeroReaderEndedAt > now
  ) {
    throw new Error(
      'Zero-reader evidence does not match the exact fallback, rollout, or observation window.'
    )
  }

  const rehearsal = restoreRehearsalEvidenceSchema.parse(
    expectedArtifact(
      input.rows,
      input.ids.restoreRehearsal,
      FALLBACK_RETIREMENT_ARTIFACT_KINDS.restoreRehearsal
    ).artifact_json
  )
  if (
    rehearsal.fallback_capability_id !== input.fallbackCapabilityId ||
    rehearsal.fallback_capability_version !== input.fallbackCapabilityVersion ||
    timestamp(rehearsal.rehearsed_at, 'Restore rehearsal timestamp') < rolloutCreatedAt
  ) {
    throw new Error('Restore rehearsal evidence does not match the exact fallback rollout.')
  }

  return {
    rolloutCreatedAt: new Date(rolloutCreatedAt).toISOString(),
    artifacts: artifacts.map((artifact) => ({
      id: artifact.id,
      kind: artifact.artifact_kind,
      hash: artifact.artifact_hash,
    })),
  }
}
