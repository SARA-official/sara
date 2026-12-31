import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import Fastify from 'fastify'

const originalRuntimeEnvironment = vi.hoisted(() => {
  const previous = process.env.SARA_RUNTIME_ENVIRONMENT
  process.env.SARA_RUNTIME_ENVIRONMENT = 'dev'
  return previous
})

afterAll(() => {
  if (originalRuntimeEnvironment === undefined) delete process.env.SARA_RUNTIME_ENVIRONMENT
  else process.env.SARA_RUNTIME_ENVIRONMENT = originalRuntimeEnvironment
})

const EMAIL_CANARY_SUMMARY = {
  version: 1,
  revision: 3,
  status: 'active',
  rollout_id: '11111111-1111-4111-8111-111111111111',
  target_tenant_id: '22222222-2222-4222-8222-222222222222',
  selection_policy: 'newest_spam_pending_v1',
  stage_ceiling: 'gate',
  cohort_hash: `sha256:${'a'.repeat(64)}`,
  cohort_size: 2,
  prepared_at: '2026-08-23T20:00:00.000Z',
  activated_at: '2026-08-23T20:01:00.000Z',
  expires_at: '2026-08-23T22:00:00.000Z',
  killed_at: null,
  updated_at: '2026-08-23T20:02:00.000Z',
  invalid_reason: null,
}

const LATEST_TICK = {
  tick_number: 42,
  worker_id: 'heartbeat-worker-1',
  status: 'success',
  config: { email_canary: EMAIL_CANARY_SUMMARY },
  lanes: [
    {
      lane: 'artifact.render',
      discovered: 0,
      claimed: 0,
      enqueued: 0,
      errors: 0,
      status: 'skipped',
      skip_reason: 'disabled_by_heartbeat_lane_gate',
    },
    { lane: 'connector.fetch', discovered: 0, claimed: 0, enqueued: 0, errors: 0 },
    { lane: 'email.spam_scan', discovered: 0, claimed: 0, enqueued: 0, errors: 0 },
    { lane: 'email.gate', discovered: 0, claimed: 0, enqueued: 0, errors: 0 },
    { lane: 'email.enrich', discovered: 0, claimed: 0, enqueued: 0, errors: 0 },
    { lane: 'feed.materialize', discovered: 0, claimed: 0, enqueued: 0, errors: 0 },
    { lane: 'asset.extract', discovered: 0, claimed: 0, enqueued: 0, errors: 0 },
    { lane: 'activity.aggregate', discovered: 0, claimed: 0, enqueued: 0, errors: 0 },
    { lane: 'object.enrich', discovered: 0, claimed: 0, enqueued: 0, errors: 0 },
    { lane: 'prepared.advance', discovered: 0, claimed: 0, enqueued: 0, errors: 0 },
    { lane: 'memory.firewall', discovered: 0, claimed: 0, enqueued: 0, errors: 0 },
    { lane: 'automation.schedule_dispatch', discovered: 0, claimed: 0, enqueued: 0, errors: 0 },
    {
      lane: 'task_tool.mutation_repair',
      discovered: 0,
      claimed: 0,
      enqueued: 0,
      errors: 0,
    },
    { lane: 'ai_employee.runtime_reentry', discovered: 0, claimed: 0, enqueued: 0, errors: 0 },
    { lane: 'ai_budget.reservation_expiry', discovered: 0, claimed: 0, enqueued: 0, errors: 0 },
    {
      lane: 'tool_broker.result_retention',
      discovered: 1,
      claimed: 1,
      enqueued: 1,
      errors: 0,
      aged_late_cleanup_tombstone_count: 3,
      aged_late_cleanup_tombstone_count_scope: 'probed_tenants',
    },
    { lane: 'integration.sync_run_reaper', discovered: 0, claimed: 0, enqueued: 0, errors: 0 },
    {
      lane: 'contacts.purge',
      discovered: 0,
      claimed: 0,
      enqueued: 0,
      errors: 0,
      status: 'skipped',
      skip_reason: 'disabled_by_heartbeat_lane_gate',
    },
    {
      lane: 'outbound.send_drain',
      discovered: 0,
      claimed: 0,
      enqueued: 0,
      errors: 0,
      status: 'skipped',
      skip_reason: 'disabled_by_heartbeat_lane_gate',
    },
    // Written out rather than derived from HEARTBEAT_EXPECTED_LANES on purpose: a new expected
    // lane that no tick reports is exactly what `missing_lanes` is for, so this fixture has to
    // fail until someone states what the new lane does in a tick.
    {
      lane: 'contacts.waiting_assessor',
      discovered: 0,
      claimed: 0,
      enqueued: 0,
      errors: 0,
      status: 'skipped',
      skip_reason: 'disabled_by_heartbeat_lane_gate',
    },
  ],
}
const mockGetLatestTick = vi.fn(async (): Promise<Record<string, unknown>> => LATEST_TICK)
const mockGetStuckLeaseCounts = vi.fn(async () => ({
  connector_fetch: 1,
  email_spam_scan: 0,
  email_gate: 0,
  email_enrich: 2,
  feed_materialize: 0,
  activity_aggregate: 0,
}))
const mockGetQueueDepthMetrics = vi.fn(async () => [
  {
    queue: 'queue.heartbeat.tick.v2',
    waiting: 0,
    active: 1,
    delayed: 0,
    failed: 0,
    oldest_waiting_age_ms: null,
  },
])

vi.mock('../../middleware/auth', () => ({
  requireAuth: async () => {},
  requirePlatformAdmin: async () => {},
}))

vi.mock('../../heartbeat/config', () => ({
  createHeartbeatConfig: () => ({
    intervalSeconds: 60,
    leaseSeconds: 120,
    maxAttempts: 5,
    batchSizes: {
      connector: 20,
      spam: 100,
      gate: 100,
      enrich: 50,
      feed: 100,
      activityAggregate: 500,
    },
    activityAggregateEnabled: true,
    activityAggregateIntervalSeconds: 60,
  }),
}))

vi.mock('../../heartbeat/healthStore', () => ({
  createHeartbeatHealthStore: () => ({
    getLatestTick: mockGetLatestTick,
    getStuckLeaseCounts: mockGetStuckLeaseCounts,
  }),
}))

vi.mock('../../services/HeartbeatQueueMetricsService', () => ({
  createHeartbeatQueueMetricsService: () => ({
    getQueueDepthMetrics: mockGetQueueDepthMetrics,
  }),
}))

import {
  buildHeartbeatLaneDiagnostics,
  heartbeatHealthRoutes,
  sanitizeHeartbeatTickForDiagnostics,
} from '../../routes/heartbeat-health'

describe('Heartbeat health endpoint', () => {
  beforeEach(() => {
    mockGetLatestTick.mockResolvedValue(LATEST_TICK)
  })

  it('returns heartbeat health payload', async () => {
    const app = Fastify()
    await app.register(heartbeatHealthRoutes)

    const response = await app.inject({
      method: 'GET',
      url: '/api/heartbeat/health',
    })

    expect(response.statusCode).toBe(200)

    const body = response.json()
    expect(body.config.interval_seconds).toBe(60)
    expect(body.config.email_canary).toEqual(EMAIL_CANARY_SUMMARY)
    expect(body.latest_tick.tick_number).toBe(42)
    expect(body.heartbeat_lanes.ai_employee_runtime_reentry_present).toBe(true)
    expect(body.heartbeat_lanes.missing_lanes).toEqual([])
    expect(body.heartbeat_lanes.disabled_lanes).toContain('contacts.purge')
    // A lane that is off by owner activation reports itself as skipped and belongs under
    // `disabled_lanes`. Only a lane absent from the tick is missing, and missing raises a warning.
    expect(body.heartbeat_lanes.disabled_lanes).toContain('contacts.waiting_assessor')
    expect(body.heartbeat_lanes.lane_states).toContainEqual(
      expect.objectContaining({
        lane: 'contacts.waiting_assessor',
        status: 'skipped',
        disabled_reason: 'disabled_by_heartbeat_lane_gate',
      })
    )
    expect(body.heartbeat_lanes.lane_states).toContainEqual(
      expect.objectContaining({
        lane: 'tool_broker.result_retention',
        status: 'unknown_worker',
        required_queues: ['queue.heartbeat.tick.v2'],
        aged_late_cleanup_tombstone_count: 3,
        aged_late_cleanup_tombstone_count_scope: 'probed_tenants',
      })
    )
    expect(body.heartbeat_lanes.lane_states).toContainEqual(
      expect.objectContaining({
        lane: 'contacts.purge',
        status: 'skipped',
        required_queues: ['queue.heartbeat.tick.v2'],
      })
    )
    expect(body.queues[0].queue).toBe('queue.heartbeat.tick.v2')
    expect(body.stuck_leases.email_enrich).toBe(2)

    await app.close()
  })

  it('reports a missing tick worker for an enabled contact purge lane', () => {
    const diagnostics = buildHeartbeatLaneDiagnostics(
      {
        config: { enabled: true },
        lanes: [{ lane: 'contacts.purge', discovered: 1, claimed: 1, enqueued: 0, errors: 0 }],
      },
      {
        ok: true,
        live: true,
        runtime_status: 'running',
        process_name: 'core-worker',
        instance_id: 'worker-1',
        last_seen_at: new Date().toISOString(),
        heartbeat_enabled: true,
        owned_queues: [],
        ownedQueues: new Set(),
        warning: null,
      }
    )

    expect(diagnostics.no_worker_lanes).toContain('contacts.purge')
    expect(diagnostics.lane_states).toContainEqual(
      expect.objectContaining({
        lane: 'contacts.purge',
        status: 'no_worker',
        missing_worker_queues: ['queue.heartbeat.tick.v2'],
      })
    )
  })

  it('reports Demo tick ownership with its isolated physical queue name', () => {
    const diagnostics = buildHeartbeatLaneDiagnostics(
      {
        config: { enabled: true },
        lanes: [
          {
            lane: 'connector.fetch',
            discovered: 1,
            claimed: 1,
            enqueued: 1,
            errors: 0,
          },
          {
            lane: 'artifact.render',
            discovered: 1,
            claimed: 1,
            enqueued: 1,
            errors: 0,
          },
          {
            lane: 'tool_broker.result_retention',
            discovered: 1,
            claimed: 1,
            enqueued: 1,
            errors: 0,
          },
        ],
      },
      {
        ok: true,
        live: true,
        runtime_status: 'running',
        process_name: 'sara-core-worker-demo',
        instance_id: 'worker-demo-1',
        last_seen_at: new Date().toISOString(),
        heartbeat_enabled: true,
        owned_queues: [
          'queue.demo.heartbeat.tick.v2',
          'queue.demo.heartbeat.artifact_render',
          'queue.demo.heartbeat.connector',
        ],
        ownedQueues: new Set([
          'queue.demo.heartbeat.tick.v2',
          'queue.demo.heartbeat.artifact_render',
          'queue.demo.heartbeat.connector',
        ]),
        warning: null,
      },
      ['queue.demo.ai_employee.run'],
      'demo'
    )

    expect(diagnostics.tick_queue).toBe('queue.demo.heartbeat.tick.v2')
    expect(diagnostics.lane_states).toContainEqual(
      expect.objectContaining({
        lane: 'connector.fetch',
        status: 'observed',
        required_queues: ['queue.demo.heartbeat.connector'],
        missing_worker_queues: [],
      })
    )
    expect(diagnostics.lane_states).toContainEqual(
      expect.objectContaining({
        lane: 'artifact.render',
        status: 'observed',
        required_queues: ['queue.demo.heartbeat.artifact_render'],
        missing_worker_queues: [],
      })
    )
    expect(diagnostics.lane_states).toContainEqual(
      expect.objectContaining({
        lane: 'tool_broker.result_retention',
        status: 'observed',
        required_queues: ['queue.demo.heartbeat.tick.v2'],
        missing_worker_queues: [],
      })
    )
  })

  it('reports Demo ownership for all namespaced Heartbeat lane queues', () => {
    const expectedQueues = {
      'email.spam_scan': 'queue.demo.heartbeat.spam',
      'email.gate': 'queue.demo.heartbeat.gate',
      'email.enrich': 'queue.demo.heartbeat.enrich',
      'feed.materialize': 'queue.demo.heartbeat.feed',
      'prepared.advance': 'queue.demo.heartbeat.prepared',
      'memory.firewall': 'queue.demo.heartbeat.memory_firewall',
    }
    const lanes = Object.keys(expectedQueues).map((lane) => ({
      lane,
      discovered: 0,
      claimed: 0,
      enqueued: 0,
      errors: 0,
      status: 'skipped' as const,
      skip_reason: 'disabled_by_heartbeat_lane_gate',
    }))
    const ownedQueues = Object.values(expectedQueues)
    const diagnostics = buildHeartbeatLaneDiagnostics(
      { config: { enabled: true }, lanes },
      {
        ok: true,
        live: true,
        runtime_status: 'running',
        process_name: 'sara-core-worker-demo',
        instance_id: 'worker-demo-1',
        last_seen_at: new Date().toISOString(),
        heartbeat_enabled: true,
        owned_queues: ownedQueues,
        ownedQueues: new Set(ownedQueues),
        warning: null,
      },
      ['queue.demo.ai_employee.run'],
      'demo'
    )

    for (const [lane, queue] of Object.entries(expectedQueues)) {
      expect(diagnostics.lane_states).toContainEqual(
        expect.objectContaining({
          lane,
          required_queues: [queue],
          missing_worker_queues: [],
        })
      )
    }
  })

  it('fails closed instead of leaking exact cohort IDs or message content from persisted JSON', async () => {
    const sentinelMessageId = '33333333-3333-4333-8333-333333333333'
    const sentinelSubject = 'private persisted email subject'
    mockGetLatestTick.mockResolvedValueOnce({
      ...LATEST_TICK,
      config: {
        email_canary: {
          ...EMAIL_CANARY_SUMMARY,
          message_ids: [sentinelMessageId],
          subject: sentinelSubject,
        },
      },
    })
    const app = Fastify()
    await app.register(heartbeatHealthRoutes)

    const response = await app.inject({ method: 'GET', url: '/api/heartbeat/health' })

    expect(response.statusCode).toBe(200)
    const body = response.json()
    expect(body.config.email_canary).toBeNull()
    expect(body.latest_tick.config.email_canary).toBeNull()
    expect(response.body).not.toContain(sentinelMessageId)
    expect(response.body).not.toContain(sentinelSubject)
    await app.close()
  })

  it('uses the same strict content-free projection for historical system tick rows', () => {
    const sentinelMessageId = '44444444-4444-4444-8444-444444444444'
    const sanitized = sanitizeHeartbeatTickForDiagnostics({
      tick_number: 41,
      config: {
        email_canary: {
          ...EMAIL_CANARY_SUMMARY,
          messageIds: [sentinelMessageId],
        },
      },
    })

    expect(sanitized.config.email_canary).toBeNull()
    expect(JSON.stringify(sanitized)).not.toContain(sentinelMessageId)
  })
})
