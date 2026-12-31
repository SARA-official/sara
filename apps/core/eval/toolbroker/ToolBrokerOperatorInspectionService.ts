import { mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'

import { z } from 'zod'

import { getRuntimeBuildMetadata } from '../../src/services/RuntimeInstanceHeartbeatService'
import type { CapabilityGraphSnapshotService } from '../../src/toolbroker/capabilities/CapabilityGraphSnapshotService'
import { getToolBrokerCapabilityOwner } from '../../src/toolbroker/governance/CapabilityOwnershipRegistry'
import { assertImmutablePromotionBuildMetadata } from '../../src/toolbroker/rollout/PromotionBuildProvenance'
import type { ToolBrokerEvaluationService } from '../../src/toolbroker/rollout/ToolBrokerEvaluationService'
import type { ToolBrokerObservedQueue, ToolBrokerQueueSample } from '../../src/toolbroker/rollout/ToolBrokerQueueSloService'
import type { ToolBrokerRolloutService } from '../../src/toolbroker/rollout/ToolBrokerRolloutService'

export const TOOL_BROKER_OPERATOR_INSPECTION_SCHEMA =
  'sara.toolbroker.operator-inspection.v1' as const
export const MAX_TOOL_BROKER_OPERATOR_INSPECTION_BYTES = 512 * 1024
export const MAX_TOOL_BROKER_OPERATOR_CAPABILITIES = 500

const bounded = (maximum: number) => z.string().trim().min(1).max(maximum)

const queueSampleSchema = z
  .object({
    sampled_at: z.string().datetime(),
    queue: bounded(200),
    waiting: z.number().int().min(0),
    active: z.number().int().min(0),
    delayed: z.number().int().min(0),
    failed: z.number().int().min(0),
    oldest_waiting_age_ms: z.number().int().min(0).nullable(),
  })
  .strict()

export const toolBrokerOperatorInspectionSchema = z
  .object({
    schema: z.literal(TOOL_BROKER_OPERATOR_INSPECTION_SCHEMA),
    captured_at: z.string().datetime(),
    build: z
      .object({
        service_version: bounded(100),
        build_commit: bounded(200),
        build_time: z.string().datetime(),
        metadata_source: z.literal('bundle_manifest'),
      })
      .strict(),
    capability_snapshot: z
      .object({
        id: bounded(200),
        graph_hash: bounded(200),
        schema: bounded(200),
      })
      .strict(),
    summary: z
      .object({
        capability_count: z.number().int().min(0),
        executable_capability_count: z.number().int().min(0),
        emergency_disabled_count: z.number().int().min(0),
        passing_scorecard_count: z.number().int().min(0),
        active_eval_run_count: z.number().int().min(0),
        stale_eval_run_count: z.number().int().min(0),
        alert_count: z.number().int().min(0),
      })
      .strict(),
    capabilities: z
      .array(
        z
          .object({
            id: bounded(200),
            version: bounded(100),
            rollout_stage: z
              .enum(['disabled', 'shadow', 'canary', 'preferred', 'default'])
              .nullable(),
            execution_allowed: z.boolean(),
            emergency_disabled: z.boolean(),
            decision_id: bounded(200).nullable(),
            latest_scorecard_id: bounded(200).nullable(),
            latest_scorecard_status: z.enum(['passed', 'failed', 'incomplete']).nullable(),
            latest_scorecard_sample_size: z.number().int().min(0).nullable(),
            latest_scorecard_critical_regressions: z.number().int().min(0).nullable(),
          })
          .strict()
      )
      .max(MAX_TOOL_BROKER_OPERATOR_CAPABILITIES),
    eval_runs: z
      .array(
        z
          .object({
            id: bounded(200),
            capability_id: bounded(200),
            capability_version: bounded(100),
            mode: bounded(50),
            status: bounded(50),
            verdict: bounded(50).nullable(),
            age_ms: z.number().int().min(0),
            stale: z.boolean(),
          })
          .strict()
      )
      .max(100),
    queues: z.array(queueSampleSchema).max(100),
    alerts: z
      .array(
        z
          .object({
            severity: z.enum(['critical', 'warning']),
            code: bounded(160),
            subject: bounded(300),
            detail: bounded(1_000),
          })
          .strict()
      )
      .max(1_000),
    mutations_performed: z.literal(0),
  })
  .strict()

export type ToolBrokerOperatorInspection = z.infer<typeof toolBrokerOperatorInspectionSchema>

interface InspectionGraph {
  getPersistedHeadSnapshot: Pick<
    CapabilityGraphSnapshotService,
    'getPersistedHeadSnapshot'
  >['getPersistedHeadSnapshot']
}

interface InspectionEvaluations {
  listCapabilityScorecards: ToolBrokerEvaluationService['listCapabilityScorecards']
  listEvalRuns: ToolBrokerEvaluationService['listEvalRuns']
}

interface InspectionRollouts {
  getEffectiveRollouts: ToolBrokerRolloutService['getEffectiveRollouts']
}

interface InspectionQueues {
  sample(): Promise<ToolBrokerQueueSample[]>
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function stringOrNull(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function integerOrNull(value: unknown): number | null {
  const number = Number(value)
  return Number.isInteger(number) && number >= 0 ? number : null
}

function timestampMs(value: unknown): number {
  const timestamp = new Date(
    typeof value === 'string' || value instanceof Date ? value : 0
  ).getTime()
  return Number.isFinite(timestamp) ? timestamp : 0
}

function capabilityKey(id: string, version: string): string {
  return `${id}\u001f${version}`
}

/**
 * Produces a bounded, read-only operational snapshot. It delegates graph,
 * scorecard, rollout, and queue reads to their canonical owners and never
 * creates a rollout decision or evaluation artifact.
 */
export class ToolBrokerOperatorInspectionService {
  constructor(
    private readonly dependencies: {
      graph: InspectionGraph
      evaluations: InspectionEvaluations
      rollouts: InspectionRollouts
      queues: InspectionQueues
      now?: () => Date
      loadBuild?: typeof getRuntimeBuildMetadata
    }
  ) {}

  async inspect(input: {
    tenantId: string
    staleEvalRunAgeMs?: number
    queueWarningAgeMs?: number
  }): Promise<ToolBrokerOperatorInspection> {
    const now = this.dependencies.now?.() ?? new Date()
    const staleEvalRunAgeMs = Math.max(1_000, input.staleEvalRunAgeMs ?? 15 * 60_000)
    const queueWarningAgeMs = Math.max(1_000, input.queueWarningAgeMs ?? 2 * 60_000)
    const build = assertImmutablePromotionBuildMetadata(
      (this.dependencies.loadBuild ?? getRuntimeBuildMetadata)()
    )
    const snapshot = await this.dependencies.graph.getPersistedHeadSnapshot(input.tenantId)
    if (!snapshot) {
      throw new Error('No persisted Capability Graph head exists for operator inspection.')
    }
    const capabilities: Array<{ id: string; version: string }> = snapshot.snapshot.capabilities
      .map((entry: any) => ({ id: String(entry.card.id), version: String(entry.card.version) }))
      .sort((left: any, right: any) =>
        capabilityKey(left.id, left.version).localeCompare(capabilityKey(right.id, right.version))
      )
    if (capabilities.length > MAX_TOOL_BROKER_OPERATOR_CAPABILITIES) {
      throw new Error(
        `Operator inspection exceeds ${MAX_TOOL_BROKER_OPERATOR_CAPABILITIES} capabilities.`
      )
    }

    const [rollouts, scorecardRows, evalRunRows, queues] = await Promise.all([
      this.dependencies.rollouts.getEffectiveRollouts(
        input.tenantId,
        capabilities.map((item) => ({
          capabilityId: item.id,
          capabilityVersion: item.version,
        }))
      ),
      this.dependencies.evaluations.listCapabilityScorecards({
        tenantId: input.tenantId,
        limit: 100,
      }),
      this.dependencies.evaluations.listEvalRuns({ tenantId: input.tenantId, limit: 100 }),
      this.dependencies.queues.sample(),
    ])

    const rolloutByCapability = new Map(
      rollouts.map((item) => [capabilityKey(item.capability_id, item.capability_version), item])
    )
    const scorecardByCapability = new Map<string, Record<string, unknown>>()
    for (const raw of scorecardRows) {
      const row = asRecord(raw)
      const id = stringOrNull(row.capability_id)
      const version = stringOrNull(row.capability_version)
      if (id && version && !scorecardByCapability.has(capabilityKey(id, version))) {
        scorecardByCapability.set(capabilityKey(id, version), row)
      }
    }

    const alerts: ToolBrokerOperatorInspection['alerts'] = []
    const capabilityRows: ToolBrokerOperatorInspection['capabilities'] = capabilities.map(
      (capability) => {
        const key = capabilityKey(capability.id, capability.version)
        const rollout = rolloutByCapability.get(key)
        const scorecard = scorecardByCapability.get(key)
        const scorecardStatus = stringOrNull(scorecard?.status)
        const owner = getToolBrokerCapabilityOwner(capability.id, capability.version)
        if (rollout?.emergency_disabled) {
          alerts.push({
            severity: 'critical',
            code: 'CAPABILITY_EMERGENCY_DISABLED',
            subject: `${capability.id}@${capability.version}`,
            detail: 'The current applied rollout decision emergency-disables this capability.',
          })
        }
        const requiresPromotionScorecard =
          owner?.authorization !== 'verified_connection_read' &&
          owner?.governance !== 'legacy_compatibility'
        if (
          rollout?.execution_allowed &&
          requiresPromotionScorecard &&
          scorecardStatus !== 'passed'
        ) {
          alerts.push({
            severity: 'critical',
            code: 'EXECUTABLE_WITHOUT_PASSING_SCORECARD',
            subject: `${capability.id}@${capability.version}`,
            detail:
              'An executable capability version has no latest passing scorecard in this snapshot.',
          })
        }
        return {
          id: capability.id,
          version: capability.version,
          rollout_stage: rollout?.stage ?? null,
          execution_allowed: rollout?.execution_allowed ?? false,
          emergency_disabled: rollout?.emergency_disabled ?? false,
          decision_id: rollout?.decision_id ?? null,
          latest_scorecard_id: stringOrNull(scorecard?.id),
          latest_scorecard_status:
            scorecardStatus === 'passed' ||
            scorecardStatus === 'failed' ||
            scorecardStatus === 'incomplete'
              ? scorecardStatus
              : null,
          latest_scorecard_sample_size: integerOrNull(scorecard?.sample_size),
          latest_scorecard_critical_regressions: integerOrNull(
            scorecard?.critical_regression_count
          ),
        }
      }
    )

    const evalRuns: ToolBrokerOperatorInspection['eval_runs'] = evalRunRows.map((raw: unknown) => {
      const row = asRecord(raw)
      const createdAt = timestampMs(row.created_at)
      const ageMs = Math.max(0, now.getTime() - createdAt)
      const status = stringOrNull(row.status) ?? 'unknown'
      const stale = (status === 'created' || status === 'running') && ageMs > staleEvalRunAgeMs
      if (stale) {
        alerts.push({
          severity: 'warning',
          code: 'STALE_EVALUATION_RUN',
          subject: stringOrNull(row.id) ?? 'unknown-run',
          detail: `Evaluation run has remained ${status} for ${ageMs} ms.`,
        })
      }
      return {
        id: stringOrNull(row.id) ?? 'unknown-run',
        capability_id: stringOrNull(row.capability_id) ?? 'unknown-capability',
        capability_version: stringOrNull(row.capability_version) ?? 'unknown-version',
        mode: stringOrNull(row.mode) ?? 'unknown',
        status,
        verdict: stringOrNull(row.verdict),
        age_ms: ageMs,
        stale,
      }
    })

    for (const queue of queues) {
      if ((queue.oldest_waiting_age_ms ?? 0) > queueWarningAgeMs) {
        alerts.push({
          severity: 'warning',
          code: 'QUEUE_WAIT_AGE_HIGH',
          subject: queue.queue,
          detail: `Oldest waiting job age is ${queue.oldest_waiting_age_ms} ms.`,
        })
      }
    }

    return toolBrokerOperatorInspectionSchema.parse({
      schema: TOOL_BROKER_OPERATOR_INSPECTION_SCHEMA,
      captured_at: now.toISOString(),
      build: {
        service_version: build.service_version,
        build_commit: build.build_commit,
        build_time: build.build_time,
        metadata_source: build.metadata_source,
      },
      capability_snapshot: {
        id: snapshot.reference.id,
        graph_hash: snapshot.reference.graph_hash,
        schema: snapshot.reference.schema,
      },
      summary: {
        capability_count: capabilityRows.length,
        executable_capability_count: capabilityRows.filter((item) => item.execution_allowed).length,
        emergency_disabled_count: capabilityRows.filter((item) => item.emergency_disabled).length,
        passing_scorecard_count: capabilityRows.filter(
          (item) => item.latest_scorecard_status === 'passed'
        ).length,
        active_eval_run_count: evalRuns.filter(
          (item) => item.status === 'created' || item.status === 'running'
        ).length,
        stale_eval_run_count: evalRuns.filter((item) => item.stale).length,
        alert_count: alerts.length,
      },
      capabilities: capabilityRows,
      eval_runs: evalRuns,
      queues,
      alerts,
      mutations_performed: 0,
    })
  }
}

export async function writeToolBrokerOperatorInspection(input: {
  inspection: ToolBrokerOperatorInspection
  outputPath: string
}): Promise<{ path: string; bytes: number }> {
  const inspection = toolBrokerOperatorInspectionSchema.parse(input.inspection)
  const serialized = `${JSON.stringify(inspection, null, 2)}\n`
  const bytes = Buffer.byteLength(serialized, 'utf8')
  if (bytes > MAX_TOOL_BROKER_OPERATOR_INSPECTION_BYTES) {
    throw new Error(
      `Operator inspection exceeds ${MAX_TOOL_BROKER_OPERATOR_INSPECTION_BYTES} bytes.`
    )
  }
  const path = resolve(input.outputPath)
  const temporaryPath = `${path}.${process.pid}.tmp`
  await mkdir(dirname(path), { recursive: true })
  try {
    await writeFile(temporaryPath, serialized, { encoding: 'utf8', mode: 0o600 })
    await rename(temporaryPath, path)
  } catch (error) {
    await rm(temporaryPath, { force: true }).catch(() => undefined)
    throw error
  }
  return { path, bytes }
}

export type { ToolBrokerObservedQueue }
