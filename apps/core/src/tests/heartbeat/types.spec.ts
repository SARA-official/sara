/**
 * Heartbeat Types Tests
 *
 * Tests for Heartbeat type definitions and constants.
 *
 * Spec: docs/heartbeat-dev-v1/01-runtime-foundation.md
 */

import { describe, it, expect } from 'vitest'
import {
  HEARTBEAT_TICK_QUEUE,
  HEARTBEAT_LANE_QUEUES,
  HEARTBEAT_EXPECTED_LANES,
  PREPARED_ADVANCE_WORK_LANES,
  type HeartbeatLane,
  type HeartbeatTickJobData,
  type TickDispatchResult,
  type HeartbeatRuntimeState,
  type HeartbeatConfig,
} from '../../heartbeat/types'

describe('Heartbeat Types', () => {
  describe('Constants', () => {
    it('should define tick queue name', () => {
      expect(HEARTBEAT_TICK_QUEUE).toBe('queue.heartbeat.tick.v2')
    })

    it('should define lane queue names', () => {
      expect(HEARTBEAT_LANE_QUEUES.CONNECTOR).toBe('queue.heartbeat.connector')
      expect(HEARTBEAT_LANE_QUEUES.SPAM).toBe('queue.heartbeat.spam')
      expect(HEARTBEAT_LANE_QUEUES.GATE).toBe('queue.heartbeat.gate')
      expect(HEARTBEAT_LANE_QUEUES.ENRICH).toBe('queue.heartbeat.enrich')
      expect(HEARTBEAT_LANE_QUEUES.FEED).toBe('queue.heartbeat.feed')
      expect(HEARTBEAT_LANE_QUEUES.ASSET_EXTRACT).toBe('queue.heartbeat.asset_extract')
      expect(HEARTBEAT_LANE_QUEUES.ACTIVITY_AGGREGATE).toBe('queue.heartbeat.activity_aggregate')
      expect(HEARTBEAT_LANE_QUEUES.MEMORY_FIREWALL).toBe('queue.heartbeat.memory_firewall')
    })

    it('should define the full expected heartbeat lane list', () => {
      expect(HEARTBEAT_EXPECTED_LANES).toEqual([
        'connector.fetch',
        'email.spam_scan',
        'email.gate',
        'email.enrich',
        'feed.materialize',
        'asset.extract',
        'activity.aggregate',
        'object.enrich',
        'prepared.advance',
        'memory.firewall',
        'artifact.render',
        'automation.schedule_dispatch',
        'task_tool.mutation_repair',
        'ai_employee.runtime_reentry',
        'ai_budget.reservation_expiry',
        'tool_broker.result_retention',
        'integration.sync_run_reaper',
        'contacts.purge',
        'outbound.send_drain',
        'contacts.waiting_assessor',
      ])
    })
  })

  describe('HeartbeatLane Type', () => {
    it('should accept valid lane values', () => {
      const validLanes: HeartbeatLane[] = [
        'connector.fetch',
        'email.spam_scan',
        'email.gate',
        'email.enrich',
        'feed.materialize',
        'asset.extract',
        'activity.aggregate',
        'object.enrich',
        'memory.firewall',
        'automation.schedule_dispatch',
        'task_tool.mutation_repair',
        'ai_employee.runtime_reentry',
        'ai_budget.reservation_expiry',
        'tool_broker.result_retention',
      ]

      expect(validLanes).toHaveLength(14)
    })

    it('should have expected lane values', () => {
      const lanes: HeartbeatLane[] = [
        'connector.fetch',
        'email.spam_scan',
        'email.gate',
        'email.enrich',
        'feed.materialize',
        'asset.extract',
        'activity.aggregate',
        'object.enrich',
        'memory.firewall',
        'automation.schedule_dispatch',
        'task_tool.mutation_repair',
        'ai_employee.runtime_reentry',
        'ai_budget.reservation_expiry',
        'tool_broker.result_retention',
      ]

      expect(lanes).toContain('connector.fetch')
      expect(lanes).toContain('email.spam_scan')
      expect(lanes).toContain('email.gate')
      expect(lanes).toContain('email.enrich')
      expect(lanes).toContain('feed.materialize')
      expect(lanes).toContain('asset.extract')
      expect(lanes).toContain('activity.aggregate')
      expect(lanes).toContain('object.enrich')
      expect(lanes).toContain('automation.schedule_dispatch')
      expect(lanes).toContain('ai_employee.runtime_reentry')
    })
  })

  describe('HeartbeatTickJobData', () => {
    it('should accept valid tick job data', () => {
      const data: HeartbeatTickJobData = {
        worker_id: 'heartbeat-test-123',
        tick_number: 1,
        tick_started_at: new Date().toISOString(),
      }

      expect(data.worker_id).toBe('heartbeat-test-123')
      expect(data.tick_number).toBe(1)
      expect(data.tick_started_at).toBeTruthy()
    })
  })

  describe('TickDispatchResult', () => {
    it('should accept valid dispatch result', () => {
      const result: TickDispatchResult = {
        tick_number: 1,
        worker_id: 'heartbeat-test-123',
        started_at: new Date().toISOString(),
        finished_at: new Date().toISOString(),
        lanes: [
          {
            lane: 'connector.fetch',
            discovered: 5,
            claimed: 5,
            enqueued: 5,
            errors: 0,
          },
          {
            lane: 'tool_broker.result_retention',
            discovered: 1,
            claimed: 1,
            enqueued: 0,
            errors: 0,
            aged_late_cleanup_tombstone_count: 2,
            aged_late_cleanup_tombstone_count_scope: 'probed_tenants',
          },
        ],
        status: 'success',
      }

      expect(result.tick_number).toBe(1)
      expect(result.lanes).toHaveLength(2)
      expect(result.lanes[0].lane).toBe('connector.fetch')
      expect(result.lanes[0].enqueued).toBe(5)
      expect(result.lanes[1].aged_late_cleanup_tombstone_count_scope).toBe('probed_tenants')
    })

    it('should accept result with error', () => {
      const result: TickDispatchResult = {
        tick_number: 1,
        worker_id: 'heartbeat-test-123',
        started_at: new Date().toISOString(),
        finished_at: new Date().toISOString(),
        lanes: [
          {
            lane: 'connector.fetch',
            discovered: 0,
            claimed: 0,
            enqueued: 0,
            errors: 1,
            error: 'Connection failed',
          },
        ],
        status: 'partial_failure',
      }

      expect(result.status).toBe('partial_failure')
      expect(result.lanes[0].error).toBe('Connection failed')
    })

    it('should accept all status values', () => {
      const statuses: Array<TickDispatchResult['status']> = [
        'success',
        'partial_failure',
        'failure',
      ]

      expect(statuses).toHaveLength(3)
    })
  })

  describe('HeartbeatRuntimeState', () => {
    it('should accept valid runtime state', () => {
      const state: HeartbeatRuntimeState = {
        enabled: true,
        workerId: 'heartbeat-test-123',
        lastTickAt: new Date().toISOString(),
        tickCount: 10,
        lanes: [
          {
            lane: 'connector.fetch',
            lagMs: 1000,
            stuckLeaseCount: 0,
          },
        ],
      }

      expect(state.enabled).toBe(true)
      expect(state.workerId).toBe('heartbeat-test-123')
      expect(state.tickCount).toBe(10)
      expect(state.lanes).toHaveLength(1)
    })

    it('should accept state with null last tick', () => {
      const state: HeartbeatRuntimeState = {
        enabled: true,
        workerId: 'heartbeat-test-123',
        lastTickAt: null,
        tickCount: 0,
        lanes: [],
      }

      expect(state.lastTickAt).toBeNull()
      expect(state.tickCount).toBe(0)
    })
  })

  describe('HeartbeatConfig', () => {
    it('should accept valid config', () => {
      const config: HeartbeatConfig = {
        enabled: true,
        enabledLanes: [...HEARTBEAT_EXPECTED_LANES],
        intervalSeconds: 60,
        imapConnectorIntervalSeconds: 300,
        leaseSeconds: 120,
        workerId: 'heartbeat-test-123',
        maxAttempts: 5,
        retryScheduleSeconds: [0, 120, 300, 900],
        batchSizes: {
          connector: 20,
          spam: 100,
          gate: 100,
          enrich: 50,
          feed: 100,
          assetExtract: 5,
          activityAggregate: 500,
          objectEnrich: 10,
          preparedAdvance: 5,
          memoryFirewall: 10,
        },
        preparedAdvanceWorkLanes: [...PREPARED_ADVANCE_WORK_LANES],
        activityAggregateEnabled: true,
        activityAggregateIntervalSeconds: 60,
        assetExtractEnabled: true,
        assetExtractOcrBatchSize: 1,
        objectEnrichEnabled: true,
        objectEnrichMaxAttempts: 3,
        memoryFirewallEnabled: false,
      }

      expect(config.enabled).toBe(true)
      expect(config.intervalSeconds).toBe(60)
      expect(config.maxAttempts).toBe(5)
      expect(config.batchSizes.connector).toBe(20)
    })

    it('should accept disabled config', () => {
      const config: HeartbeatConfig = {
        enabled: false,
        enabledLanes: [...HEARTBEAT_EXPECTED_LANES],
        intervalSeconds: 60,
        imapConnectorIntervalSeconds: 300,
        leaseSeconds: 120,
        workerId: 'heartbeat-test-123',
        maxAttempts: 5,
        retryScheduleSeconds: [0, 120, 300, 900],
        batchSizes: {
          connector: 20,
          spam: 100,
          gate: 100,
          enrich: 50,
          feed: 100,
          assetExtract: 5,
          activityAggregate: 500,
          objectEnrich: 10,
          preparedAdvance: 5,
          memoryFirewall: 10,
        },
        preparedAdvanceWorkLanes: [...PREPARED_ADVANCE_WORK_LANES],
        activityAggregateEnabled: true,
        activityAggregateIntervalSeconds: 60,
        assetExtractEnabled: true,
        assetExtractOcrBatchSize: 1,
        objectEnrichEnabled: true,
        objectEnrichMaxAttempts: 3,
        memoryFirewallEnabled: false,
      }

      expect(config.enabled).toBe(false)
    })
  })
})
