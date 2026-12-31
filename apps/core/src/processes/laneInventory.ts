import type { RuntimeEnvironment } from '../config/runtimeEnvironment'
import { getHeartbeatLaneContract, getHeartbeatLaneQueueName } from '../heartbeat/laneContracts'
import type { ProcessLaneOverview, ProcessQueueOverview } from './processTypes'
import { getQueueWaitingCount, queueHasWaitingWithoutConsumer } from './queueConsumerFindings'

export const HEARTBEAT_LANE_FRESHNESS_MS = 5 * 60_000

interface LaneWorkerRow {
  runtime_role: string
  heartbeat_enabled: boolean | null
  last_seen_at: Date | string | null
  config: unknown
}

export function buildLaneInventory({
  workerRows,
  queues,
  runtimeEnvironment,
  measuredAt = Date.now(),
}: {
  workerRows: readonly LaneWorkerRow[]
  queues: readonly ProcessQueueOverview[]
  runtimeEnvironment: RuntimeEnvironment
  measuredAt?: number
}): ProcessLaneOverview[] {
  const freshSince = measuredAt - HEARTBEAT_LANE_FRESHNESS_MS
  const laneIds = new Set<string>()
  for (const worker of workerRows) {
    if (worker.runtime_role !== 'core_worker' || !worker.heartbeat_enabled || !worker.last_seen_at) continue
    const lastSeen = worker.last_seen_at instanceof Date
      ? worker.last_seen_at.getTime()
      : Date.parse(worker.last_seen_at)
    if (!Number.isFinite(lastSeen) || lastSeen < freshSince) continue
    const config = worker.config as { heartbeat_enabled_lanes?: unknown } | null
    const lanes = config?.heartbeat_enabled_lanes
    if (!Array.isArray(lanes)) continue
    for (const lane of lanes) {
      if (typeof lane === 'string' && lane.trim()) laneIds.add(lane)
    }
  }

  const queuesByName = new Map(queues.map(queue => [queue.queue_name, queue]))
  return [...laneIds].sort().map(lane => {
    const contract = getHeartbeatLaneContract(lane, runtimeEnvironment)
    const queueName = contract ? contract.queue : getHeartbeatLaneQueueName(lane, runtimeEnvironment)
    const queue = queueName === null ? undefined : queuesByName.get(queueName)
    return {
      lane,
      label: contract?.label ?? lane,
      execution: contract?.executionMode ?? 'no_contract',
      queue_name: queueName,
      consumer_count: queue?.consumer_count ?? null,
      waiting: queue?.read_ok ? getQueueWaitingCount(queue) : null,
      oldest_pending_at: queue?.oldest_pending_at ?? null,
      oldest_pending_complete: queue?.oldest_pending_complete ?? false,
      no_consumer_pending: queue ? queueHasWaitingWithoutConsumer(queue) : false,
    }
  })
}
