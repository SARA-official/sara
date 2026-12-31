import { sql, type Kysely } from 'kysely'
import { getDatabase } from '../../config/database'
import {
  platformControlSettingsService,
  type PlatformControlSettingsService,
} from '../../settings/PlatformControlSettingsService'
import { AI_WORKLOAD_CATALOG, AI_WORKLOAD_CATALOG_VERSION } from './catalog'
import type { AIWorkloadRolloutMode } from './types'

export interface AIWorkloadRolloutReadiness {
  ready: boolean
  window_hours: 24
  expected_workloads: number
  observed_workloads: number
  exact_events: number
  accepted_runtime_key_events: number
  mismatch_events: number
  missing_workloads: string[]
}

export class AIWorkloadRolloutControlService {
  constructor(
    private readonly db: Kysely<any> = getDatabase() as Kysely<any>,
    private readonly settings: Pick<
      PlatformControlSettingsService,
      'get' | 'mutate'
    > = platformControlSettingsService
  ) {}

  async getState(): Promise<{
    mode: AIWorkloadRolloutMode
    catalog_version: string | number | null
    current_catalog_version: string
    revision: number
    readiness: AIWorkloadRolloutReadiness
  }> {
    const [record, readiness] = await Promise.all([
      this.settings.get<{ mode?: unknown; catalog_version?: unknown }>('ai.workload_rollout'),
      this.getReadiness(),
    ])
    const mode = record?.value.mode
    const catalogVersion = record?.value.catalog_version
    return {
      mode: mode === 'legacy' || mode === 'canonical' ? mode : 'shadow',
      catalog_version:
        typeof catalogVersion === 'string' || typeof catalogVersion === 'number'
          ? catalogVersion
          : null,
      current_catalog_version: AI_WORKLOAD_CATALOG_VERSION,
      revision: record?.revision ?? 0,
      readiness,
    }
  }

  async update(input: {
    mode: AIWorkloadRolloutMode
    expectedRevision: number
    reason: string
    actorId: string
    requestId?: string | null
  }): Promise<Awaited<ReturnType<AIWorkloadRolloutControlService['getState']>>> {
    await this.settings.mutate({
      key: 'ai.workload_rollout',
      expectedRevision: input.expectedRevision,
      reason: input.reason,
      actorId: input.actorId,
      requestId: input.requestId,
      buildValue: async ({ current }) => {
        // Shadow parity authorizes entering canonical mode. A reviewed deployment also needs
        // to align its catalog while already canonical; decide from the same locked row as CAS.
        if (input.mode === 'canonical' && current?.value.mode !== 'canonical') {
          const readiness = await this.getReadiness()
          if (!readiness.ready) {
            const error = new Error('Canonical activation is blocked until complete shadow parity.')
            Object.assign(error, { code: 'AI_WORKLOAD_SHADOW_PARITY_REQUIRED', readiness })
            throw error
          }
        }
        return { mode: input.mode, catalog_version: AI_WORKLOAD_CATALOG_VERSION }
      },
    })
    return this.getState()
  }

  async getReadiness(): Promise<AIWorkloadRolloutReadiness> {
    const result = await sql<{
      workload: string
      exact_events: string | number
      accepted_runtime_key_events: string | number
      mismatch_events: string | number
    }>`
      SELECT
        workload,
        count(*) FILTER (WHERE parity = 'exact') AS exact_events,
        count(*) FILTER (WHERE parity = 'runtime_key_mismatch') AS accepted_runtime_key_events,
        count(*) FILTER (
          WHERE parity NOT IN ('exact', 'runtime_key_mismatch')
        ) AS mismatch_events
      FROM ai_workload_resolution_event
      WHERE rollout_mode = 'shadow'
        AND created_at >= now() - interval '24 hours'
      GROUP BY workload
    `.execute(this.db)
    const expected = Object.keys(AI_WORKLOAD_CATALOG)
    const observed = new Map(result.rows.map((row) => [row.workload, row]))
    const missing = expected.filter((workload) => !observed.has(workload))
    const exactEvents = result.rows.reduce((sum, row) => sum + Number(row.exact_events), 0)
    const acceptedRuntimeKeyEvents = result.rows.reduce(
      (sum, row) => sum + Number(row.accepted_runtime_key_events),
      0
    )
    const mismatchEvents = result.rows.reduce((sum, row) => sum + Number(row.mismatch_events), 0)
    return {
      ready:
        missing.length === 0 &&
        mismatchEvents === 0 &&
        exactEvents + acceptedRuntimeKeyEvents >= expected.length,
      window_hours: 24,
      expected_workloads: expected.length,
      observed_workloads: expected.length - missing.length,
      exact_events: exactEvents,
      accepted_runtime_key_events: acceptedRuntimeKeyEvents,
      mismatch_events: mismatchEvents,
      missing_workloads: missing,
    }
  }
}

export const aiWorkloadRolloutControlService = new AIWorkloadRolloutControlService()
