import { describe, expect, it } from 'vitest'
import { buildLaneInventory, HEARTBEAT_LANE_FRESHNESS_MS } from './laneInventory'
import type { ProcessQueueOverview } from './processTypes'

const measuredAt = Date.parse('2026-11-20T09:00:00Z')
const oldest = '2026-11-20T08:59:00Z'
const queue: ProcessQueueOverview = {
  queue_name: 'queue.demo.heartbeat.connector',
  read_ok: true,
  consumer_count: 0,
  counts: { waiting: 2, prioritized: 1 },
  oldest_pending_at: oldest,
  oldest_pending_complete: true,
  failed_retention: '',
  expected_outcomes: null,
}

function worker(lanes: string[] | null, ageMs = 0) {
  return {
    runtime_role: 'core_worker',
    heartbeat_enabled: true,
    last_seen_at: new Date(measuredAt - ageMs),
    config: { heartbeat_enabled_lanes: lanes },
  }
}

describe('buildLaneInventory', () => {
  it('unions the lanes of fresh heartbeat workers and uses the existing queue snapshot', () => {
    const inventory = buildLaneInventory({
      workerRows: [
        worker(['connector.fetch', 'automation.schedule_dispatch', 'lagebild.refresh']),
        worker(null),
        worker(['connector.fetch', 'artifact.render'], HEARTBEAT_LANE_FRESHNESS_MS),
        worker(['email.gate'], HEARTBEAT_LANE_FRESHNESS_MS + 1),
        { ...worker(['email.enrich']), heartbeat_enabled: false },
        { ...worker(['email.spam_scan']), runtime_role: 'core_api' },
      ],
      queues: [
        queue,
        { ...queue, queue_name: 'queue.demo.heartbeat.artifact_render', consumer_count: 1 },
      ],
      runtimeEnvironment: 'demo',
      measuredAt,
    })

    expect(inventory.map(lane => lane.lane)).toEqual([
      'artifact.render', 'automation.schedule_dispatch', 'connector.fetch', 'lagebild.refresh',
    ])
    expect(inventory).toEqual([
      expect.objectContaining({
        execution: 'no_contract', queue_name: 'queue.demo.heartbeat.artifact_render',
        consumer_count: 1, no_consumer_pending: false,
      }),
      expect.objectContaining({
        execution: 'inline_control', queue_name: null, waiting: null, no_consumer_pending: false,
      }),
      expect.objectContaining({
        label: 'Connector fetch', execution: 'queued', queue_name: queue.queue_name,
        consumer_count: 0, waiting: 3, oldest_pending_at: oldest, no_consumer_pending: true,
      }),
      expect.objectContaining({
        label: 'lagebild.refresh', execution: 'no_contract', queue_name: null, no_consumer_pending: false,
      }),
    ])
  })

  it('does not highlight delayed jobs or pretend an unavailable queue was measured', () => {
    const options = {
      workerRows: [worker(['connector.fetch'])],
      runtimeEnvironment: 'demo' as const,
      measuredAt,
    }
    expect(buildLaneInventory({
      ...options,
      queues: [{ ...queue, counts: { delayed: 2 }, oldest_pending_complete: false }],
    })).toEqual([expect.objectContaining({
      waiting: 0, oldest_pending_complete: false, no_consumer_pending: false,
    })])
    expect(buildLaneInventory({ ...options, queues: [] })).toEqual([expect.objectContaining({
      consumer_count: null, waiting: null, oldest_pending_complete: false, no_consumer_pending: false,
    })])
  })
})
