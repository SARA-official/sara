import { createHash } from 'node:crypto'
import { sql, type Kysely } from 'kysely'
import { z } from 'zod'

import type { Database } from '../config/database'
import { buildAssetTextExtractionJobRequests } from '../services/assetTextExtraction'
import {
  PreparedAssetReadinessService,
  requirementForAssetJobType,
  shouldEnqueuePreparedAssetWork,
  type PreparedAssetReadiness,
} from '../services/prepared-work/PreparedAssetReadinessService'
import type {
  WorkPlannerNodeContinuation,
  WorkPlannerNodeExecutionResult,
  WorkPlannerNodeType,
} from './types'
import { WORKPLANNER_CONTINUATION_VERSION } from './types'
import {
  type WorkPlannerNodeExecutionContext,
  type WorkPlannerNodeExecutor,
} from './EmailRetrievalWorkPlannerNodeExecutor'

const assetRefSchema = z
  .object({
    asset_id: z.string().uuid(),
    asset_version_id: z.string().uuid(),
    filename: z.string().min(1).max(1_024),
    preparation_requirement: z.enum(['native_text', 'ocr']).optional(),
  })
  .strict()

const inputSchema = z
  .object({
    operation: z.enum(['ensure_asset_text', 'wait_for_asset_text']),
    assets: z.array(assetRefSchema).min(1).max(20),
  })
  .strict()

type AssetRef = z.infer<typeof assetRefSchema>

export type AssetPreparationWaitDisposition = 'ready' | 'waiting' | 'failed'
export const ACTIVE_WORKPLANNER_ASSET_PRIORITY = 40

/**
 * Preparation attempts are the fixed-point authority, including the valid
 * terminal `completed_empty` result. Requiring an `asset_text` row alone makes
 * empty-but-finished files wait forever and repeatedly dispatch continuation
 * jobs.
 */
export function assetPreparationWaitDisposition(input: {
  hasCanonicalText: boolean
  readiness: Pick<PreparedAssetReadiness, 'state' | 'quality'>
  hasRecoverableJob: boolean
}): AssetPreparationWaitDisposition {
  if (input.hasCanonicalText || input.readiness.state === 'ready_reusable') return 'ready'
  if (input.readiness.state === 'in_progress' || input.hasRecoverableJob) return 'waiting'
  return 'failed'
}

function continuationToken(assets: AssetRef[]): string {
  return `asset-text:${createHash('sha256')
    .update(
      assets
        .map((asset) => asset.asset_version_id)
        .sort()
        .join('\0')
    )
    .digest('hex')}`
}

async function assertActive(context: WorkPlannerNodeExecutionContext): Promise<void> {
  context.signal.throwIfAborted()
  if (await context.isCancellationRequested()) {
    throw new DOMException('WorkPlanner cancellation requested.', 'AbortError')
  }
}

export class AssetExtractionWorkPlannerNodeExecutor implements WorkPlannerNodeExecutor {
  constructor(private readonly db: Kysely<Database>) {}

  supports(nodeType: WorkPlannerNodeType, input: Readonly<Record<string, unknown>>): boolean {
    return (
      (nodeType === 'extraction_job_start' && input.operation === 'ensure_asset_text') ||
      (nodeType === 'extraction_job_wait' && input.operation === 'wait_for_asset_text')
    )
  }

  async execute(context: WorkPlannerNodeExecutionContext): Promise<WorkPlannerNodeExecutionResult> {
    const input = inputSchema.parse({
      operation: context.input.operation,
      assets: context.input.assets,
    })
    const assets = [
      ...new Map(input.assets.map((asset) => [asset.asset_version_id, asset])).values(),
    ]
    await assertActive(context)
    return input.operation === 'ensure_asset_text'
      ? this.ensureJobs(context, assets)
      : this.waitForText(context, assets)
  }

  async resume(
    context: WorkPlannerNodeExecutionContext,
    _continuation: WorkPlannerNodeContinuation
  ): Promise<WorkPlannerNodeExecutionResult> {
    const input = inputSchema.parse({
      operation: context.input.operation,
      assets: context.input.assets,
    })
    if (input.operation !== 'wait_for_asset_text') {
      throw new Error('Only asset text wait nodes support continuation.')
    }
    await assertActive(context)
    return this.waitForText(context, [
      ...new Map(input.assets.map((asset) => [asset.asset_version_id, asset])).values(),
    ])
  }

  private async ensureJobs(
    context: WorkPlannerNodeExecutionContext,
    assets: AssetRef[]
  ): Promise<WorkPlannerNodeExecutionResult> {
    const versionIds = assets.map((asset) => asset.asset_version_id)
    const versions = await this.db
      .selectFrom('asset_versions as version')
      .innerJoin('assets as asset', 'asset.id', 'version.asset_id')
      .select([
        'version.id',
        'version.asset_id',
        'version.filename',
        'version.mime',
        'version.status',
        'asset.no_ai_usage',
        // A planner run is not an agent run. Use the broker's exact chat binding, if present.
        sql<Record<string, string> | null>`(
          SELECT jsonb_strip_nulls(jsonb_build_object('budget_source_thread_id', s.source_entity_id,
            'budget_source_message_id', turn.user_message_id, 'budget_source_run_id', r.id))
          FROM workplanner_run w JOIN tool_broker_run b ON b.id = w.parent_broker_run_id AND b.tenant_id = w.tenant_id
          JOIN agent_session_run r ON r.id = b.agent_session_run_id AND r.tenant_id = w.tenant_id
          JOIN agent_session s ON s.id = r.session_id AND s.tenant_id = w.tenant_id AND s.source_entity_type = 'chat_thread'
          LEFT JOIN chat_turn turn ON turn.id = r.chat_turn_id AND turn.tenant_id = w.tenant_id AND turn.thread_id = s.source_entity_id
          WHERE w.id = ${context.runId}::uuid AND w.tenant_id = ${context.tenantId}::uuid
        )`.as('origin'),
      ])
      .where('asset.tenant_id', '=', context.tenantId)
      .where('asset.deleted_at', 'is', null)
      .where('version.deleted_at', 'is', null)
      .where('version.id', 'in', versionIds)
      .execute()
    if (versions.length !== new Set(versionIds).size) {
      throw new Error('One or more chat-upload asset versions are unavailable.')
    }

    const readiness = new PreparedAssetReadinessService(this.db)
    const readyVersionIds = new Set<string>()
    const blockedVersionIds = new Set<string>()
    const jobIds: string[] = []

    for (const version of versions) {
      await assertActive(context)
      if (version.no_ai_usage) {
        blockedVersionIds.add(version.id)
        continue
      }
      const terminalIngest = await this.db
        .selectFrom('asset_processing_jobs')
        .select('id')
        .where('tenant_id', '=', context.tenantId)
        .where('asset_version_id', '=', version.id)
        .where('job_type', '=', 'attachment_ingest')
        .where('status', '=', 'dead_letter')
        .executeTakeFirst()
      if (version.status === 'failed' || terminalIngest) {
        blockedVersionIds.add(version.id)
        continue
      }
      const requests = buildAssetTextExtractionJobRequests({
        mime: version.mime,
        filename: version.filename,
      }).filter((request) => {
        const requested = assets.find(
          (asset) => asset.asset_version_id === version.id
        )?.preparation_requirement
        if (!requested) return true
        return requested === 'ocr' ? request.type === 'ocr' : request.type === 'text_extract'
      })
      if (requests.length === 0) {
        throw new Error(`No supported text preparation path exists for ${version.filename}.`)
      }

      for (const request of requests) {
        const state = await readiness.resolve({
          tenantId: context.tenantId,
          assetId: version.asset_id,
          assetVersionId: version.id,
          requirement: requirementForAssetJobType(request.type),
          explicitOcr: request.type === 'ocr',
        })
        if (state.state === 'ready_reusable' || state.reason === 'ocr_not_required_native_usable') {
          if (
            state.quality === 'usable' ||
            state.identity.requirement === 'ocr' ||
            state.reason === 'ocr_not_required_native_usable'
          ) {
            readyVersionIds.add(version.id)
          }
          continue
        }
        if (!shouldEnqueuePreparedAssetWork(state) && state.state !== 'in_progress') continue
        const existing = await this.db
          .selectFrom('asset_processing_jobs')
          .select(['id', 'status'])
          .where('tenant_id', '=', context.tenantId)
          .where('asset_version_id', '=', version.id)
          .where('job_type', '=', request.type)
          .where('status', 'in', ['pending', 'running', 'failed'])
          .where(sql<boolean>`attempts < max_attempts`)
          .orderBy('created_at', 'asc')
          .executeTakeFirst()
        if (existing) {
          if (existing.status !== 'running') {
            await this.db
              .updateTable('asset_processing_jobs')
              .set({
                priority: sql`least(priority, ${ACTIVE_WORKPLANNER_ASSET_PRIORITY})`,
                payload: sql`coalesce(payload, '{}'::jsonb) || ${JSON.stringify({
                  requested_by: 'workplanner_asset_preparation',
                  workplanner_run_id: context.runId,
                })}::jsonb`,
              })
              .where('tenant_id', '=', context.tenantId)
              .where('id', '=', existing.id)
              .where('status', 'in', ['pending', 'failed'])
              .where(sql<boolean>`attempts < max_attempts`)
              .execute()
          }
          jobIds.push(existing.id)
          continue
        }

        const inserted = await this.db
          .insertInto('asset_processing_jobs')
          .values({
            tenant_id: context.tenantId,
            asset_id: version.asset_id,
            asset_version_id: version.id,
            job_type: request.type,
            status: 'pending',
            priority: Math.min(request.priority, ACTIVE_WORKPLANNER_ASSET_PRIORITY),
            payload: {
              ...request.payload,
              ...version.origin,
              requested_by: 'workplanner_asset_preparation',
              workplanner_run_id: context.runId,
            },
          })
          .onConflict((conflict) => conflict.doNothing())
          .returning('id')
          .executeTakeFirst()
        if (inserted?.id) jobIds.push(inserted.id)
      }
    }

    return {
      status: 'completed',
      output: {
        asset_refs: assets.map((asset) => `asset:${asset.asset_id}`),
        asset_version_refs: assets.map((asset) => `asset_version:${asset.asset_version_id}`),
        extraction_job_ids: [...new Set(jobIds)],
      },
      coverage: {
        requested_assets: assets.length,
        already_ready: readyVersionIds.size,
        jobs_available: new Set(jobIds).size,
        blocked_assets: blockedVersionIds.size,
      },
      safe_detail: {
        label:
          assets.length === 1
            ? `Preparing ${assets[0].filename}`
            : `Preparing ${assets.length} files`,
        asset_count: assets.length,
      },
    }
  }

  private async waitForText(
    context: WorkPlannerNodeExecutionContext,
    assets: AssetRef[]
  ): Promise<WorkPlannerNodeExecutionResult> {
    const versionIds = assets.map((asset) => asset.asset_version_id)
    const readinessService = new PreparedAssetReadinessService(this.db)
    const [texts, jobs, readinessEntries] = await Promise.all([
      this.db
        .selectFrom('asset_text')
        .select(['asset_version_id', 'char_count', 'coverage_status', 'content_hash'])
        .where('asset_version_id', 'in', versionIds)
        .execute(),
      this.db
        .selectFrom('asset_processing_jobs')
        .select(['asset_version_id', 'status', 'attempts', 'max_attempts'])
        .where('tenant_id', '=', context.tenantId)
        .where('asset_version_id', 'in', versionIds)
        .where('job_type', 'in', ['text_extract', 'ocr'])
        .execute(),
      Promise.all(
        assets.map(async (asset) => {
          const requirement = asset.preparation_requirement ?? 'native_text'
          const readiness = await readinessService.resolve({
            tenantId: context.tenantId,
            assetId: asset.asset_id,
            assetVersionId: asset.asset_version_id,
            requirement,
            explicitOcr: requirement === 'ocr',
          })
          return [asset.asset_version_id, readiness] as const
        })
      ),
    ])
    const textByVersion = new Map(texts.map((text) => [text.asset_version_id, text]))
    const readinessByVersion = new Map(readinessEntries)
    const jobsByVersion = new Map<string, typeof jobs>()
    for (const job of jobs) {
      const current = jobsByVersion.get(job.asset_version_id) ?? []
      current.push(job)
      jobsByVersion.set(job.asset_version_id, current)
    }

    const ready: AssetRef[] = []
    const failed: AssetRef[] = []
    const waiting: AssetRef[] = []
    for (const asset of assets) {
      const versionJobs = jobsByVersion.get(asset.asset_version_id) ?? []
      const recoverable = versionJobs.some(
        (job) =>
          job.status === 'pending' ||
          job.status === 'running' ||
          (job.status === 'failed' && Number(job.attempts) < Number(job.max_attempts))
      )
      const readiness = readinessByVersion.get(asset.asset_version_id)
      if (!readiness) throw new Error(`Preparation readiness is missing for ${asset.filename}.`)
      const disposition = assetPreparationWaitDisposition({
        hasCanonicalText: textByVersion.has(asset.asset_version_id),
        readiness,
        hasRecoverableJob: recoverable,
      })
      if (disposition === 'ready') ready.push(asset)
      else if (disposition === 'waiting') waiting.push(asset)
      else failed.push(asset)
    }

    if (waiting.length > 0) {
      return {
        status: 'waiting_for_background',
        output: {
          asset_refs: assets.map((asset) => `asset:${asset.asset_id}`),
          ready_asset_version_ids: ready.map((asset) => asset.asset_version_id),
          waiting_asset_version_ids: waiting.map((asset) => asset.asset_version_id),
          unavailable_asset_version_ids: failed.map((asset) => asset.asset_version_id),
        },
        coverage: {
          requested_assets: assets.length,
          ready_assets: ready.length,
          waiting_assets: waiting.length,
          unavailable_assets: failed.length,
        },
        safe_detail: {
          label:
            waiting.length === 1
              ? `Preparing ${waiting[0].filename}`
              : `Preparing ${waiting.length} files`,
          ready_assets: ready.length,
          waiting_assets: waiting.length,
        },
        continuation: {
          version: WORKPLANNER_CONTINUATION_VERSION,
          token: continuationToken(assets),
          resume_at: new Date(Date.now() + 2_000).toISOString(),
          safe_state: {
            ready_assets: ready.length,
            waiting_assets: waiting.length,
            unavailable_assets: failed.length,
          },
        },
      }
    }

    return {
      status: 'completed',
      output: {
        asset_refs: assets.map((asset) => `asset:${asset.asset_id}`),
        asset_version_refs: assets.map((asset) => `asset_version:${asset.asset_version_id}`),
        prepared_assets: assets
          .map((asset) => {
            const text = textByVersion.get(asset.asset_version_id)
            const readiness = readinessByVersion.get(asset.asset_version_id)!
            return {
              asset_id: asset.asset_id,
              asset_version_id: asset.asset_version_id,
              filename: asset.filename,
              char_count: Number(text?.char_count ?? 0),
              coverage_status:
                text?.coverage_status ??
                (readiness.quality === 'completed_empty'
                  ? 'completed_empty'
                  : 'prepared_without_canonical_text'),
              content_hash: text?.content_hash ?? readiness.artifactFingerprint,
              quality_state: readiness.quality,
            }
          })
          .filter(
            (asset) =>
              !failed.some((failedAsset) => failedAsset.asset_version_id === asset.asset_version_id)
          ),
        unavailable_assets: failed.map((asset) => ({
          asset_id: asset.asset_id,
          asset_version_id: asset.asset_version_id,
          filename: asset.filename,
          reason: 'terminal_preparation_failure',
        })),
      },
      coverage: {
        requested_assets: assets.length,
        ready_assets: ready.length,
        unavailable_assets: failed.length,
        completed_empty_assets: assets.filter(
          (asset) =>
            !textByVersion.has(asset.asset_version_id) &&
            readinessByVersion.get(asset.asset_version_id)?.quality === 'completed_empty'
        ).length,
      },
      safe_detail: {
        label:
          assets.length === 1
            ? failed.length === 1
              ? `${assets[0].filename} is unavailable`
              : `${assets[0].filename} is ready`
            : `${ready.length} files are ready; ${failed.length} unavailable`,
        ready_assets: ready.length,
        unavailable_assets: failed.length,
      },
    }
  }
}
