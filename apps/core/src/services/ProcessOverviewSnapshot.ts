import type Redis from 'ioredis'
import { getRedisConnection } from '../config/redis'
import { getCapturedRuntimeEnvironment, type RuntimeEnvironment } from '../config/runtimeEnvironment'
import { buildQueueConsumerFindings } from '../processes/queueConsumerFindings'
import { notificationService } from './NotificationService'
import type { ProcessOverviewOptions, ProcessOverviewResponse } from '../processes/processTypes'
import { processOverviewService, type ProcessOverviewService, type ProcessOverviewSnapshotData } from './ProcessOverviewService'

const SNAPSHOT_VERSION = 1
const STALE_AFTER_MS = 5 * 60_000

interface SnapshotEnvelope {
  version: number
  runtime_environment: RuntimeEnvironment
  snapshot: ProcessOverviewSnapshotData
}

interface SnapshotDependencies {
  redis?: Pick<Redis, 'get' | 'set'>
  builder?: Pick<ProcessOverviewService, 'buildSnapshot' | 'projectSavedSnapshot'>
  runtimeEnvironment?: () => RuntimeEnvironment
  notifications?: Pick<typeof notificationService, 'syncPipelineFindings'>
  now?: () => number
}

function isEnvelope(value: unknown, runtime: RuntimeEnvironment): value is SnapshotEnvelope {
  if (!value || typeof value !== 'object') return false
  const envelope = value as Partial<SnapshotEnvelope>
  const snapshot = envelope.snapshot
  return envelope.version === SNAPSHOT_VERSION && envelope.runtime_environment === runtime &&
    !!snapshot && Number.isFinite(Date.parse(snapshot.generated_at)) &&
    !!snapshot.source_freshness && Array.isArray(snapshot.tenants) &&
    Array.isArray(snapshot.items) && Array.isArray(snapshot.source_warnings)
}

/** One complete runtime-scoped snapshot. No request-side collection, including on cache failure. */
export class ProcessOverviewSnapshotService {
  constructor(private readonly dependencies: SnapshotDependencies = {}) {}

  private get builder() { return this.dependencies.builder ?? processOverviewService }
  private get redis() { return this.dependencies.redis ?? getRedisConnection() }
  private runtime() { return (this.dependencies.runtimeEnvironment ?? getCapturedRuntimeEnvironment)() }
  private key(runtime: RuntimeEnvironment) { return `sara:${runtime}:process-overview:snapshot:v${SNAPSHOT_VERSION}` }

  async refresh(signal?: AbortSignal): Promise<void> {
    const runtime = this.runtime()
    const snapshot = await this.builder.buildSnapshot(signal)
    if (signal?.aborted) return
    const envelope: SnapshotEnvelope = { version: SNAPSHOT_VERSION, runtime_environment: runtime, snapshot }
    // Atomic replacement; retain the last complete result during the next collection or failure.
    await this.redis.set(this.key(runtime), JSON.stringify(envelope))
    if (signal?.aborted) return
    try {
      const { findings, measuredKeys } = buildQueueConsumerFindings(snapshot.queues ?? [])
      await (this.dependencies.notifications ?? notificationService).syncPipelineFindings({
        scope: 'platform', environment: runtime, findings, measuredKeys, measuredCodes: [],
      })
    } catch (error) {
      console.warn('Process overview queue consumer notification sync failed', error)
    }
  }

  async getOverview(options: ProcessOverviewOptions): Promise<ProcessOverviewResponse | null> {
    // The saved value contains every tenant. Keep the platform boundary even for direct callers.
    if (!options.isPlatformAdmin) throw new Error('Platform admin required for process overview snapshots.')
    const runtime = this.runtime()
    try {
      const raw = await this.redis.get(this.key(runtime))
      if (!raw) return null
      const envelope: unknown = JSON.parse(raw)
      if (!isEnvelope(envelope, runtime)) return null
      const result = await this.builder.projectSavedSnapshot(envelope.snapshot, options)
      if ((this.dependencies.now ?? Date.now)() - Date.parse(result.generated_at) > STALE_AFTER_MS) {
        result.warnings.push({ source: 'process-overview.snapshot',
          message: `The saved process overview is older than five minutes (generated ${result.generated_at}); background refresh has not supplied a newer snapshot.` })
      }
      return result
    } catch {
      // Unavailable or invalid saved data is explicit at the route; never run collection here.
      return null
    }
  }
}

export const processOverviewSnapshotService = new ProcessOverviewSnapshotService()
