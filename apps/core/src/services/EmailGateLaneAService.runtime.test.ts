import type { Kysely } from 'kysely'
import { describe, expect, it, vi } from 'vitest'
import type { Database } from '../config/database'
import type { RuntimeEnvironment } from '../config/runtimeEnvironment'
import type { QueueDepthMetrics } from './HeartbeatQueueMetricsService'

const mocks = vi.hoisted(() => ({
  getRuntimeEnvironment: vi.fn<() => RuntimeEnvironment>(() => 'production'),
  getQueueDepthMetrics: vi.fn<() => Promise<QueueDepthMetrics[]>>(async () => []),
}))

vi.mock('../config/database', () => ({
  getDatabase: () => ({}) as unknown,
}))

vi.mock('../config/env', () => ({
  env: { HEARTBEAT_ENABLED: true },
}))

vi.mock('../config/runtimeEnvironment', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../config/runtimeEnvironment')>()),
  getCapturedRuntimeEnvironment: mocks.getRuntimeEnvironment,
}))

vi.mock('./HeartbeatQueueMetricsService', () => ({
  createHeartbeatQueueMetricsService: () => ({
    getQueueDepthMetrics: mocks.getQueueDepthMetrics,
  }),
}))

import { EmailGateLaneAService } from './EmailGateLaneAService'

const queueMetrics: QueueDepthMetrics[] = [
  {
    queue: 'queue.heartbeat.gate',
    waiting: 1,
    active: 2,
    delayed: 3,
    failed: 4,
    oldest_waiting_age_ms: 500,
  },
  {
    queue: 'queue.demo.heartbeat.gate',
    waiting: 5,
    active: 6,
    delayed: 7,
    failed: 8,
    oldest_waiting_age_ms: 900,
  },
]

function createFakeDb(): Kysely<Database> {
  return {
    selectFrom() {
      const query = {
        select() {
          return query
        },
        where() {
          return query
        },
        orderBy() {
          return query
        },
        limit() {
          return query
        },
        async execute() {
          return []
        },
        async executeTakeFirst() {
          return { count: 0 }
        },
      }
      return query
    },
  } as unknown as Kysely<Database>
}

describe('EmailGateLaneAService.getRuntime queue diagnostics', () => {
  it.each([
    ['production', 'queue.heartbeat.gate'],
    ['dev', 'queue.heartbeat.gate'],
    ['demo', 'queue.demo.heartbeat.gate'],
  ] as const)(
    'uses the %s runtime queue name without changing App/Dev names',
    async (runtimeEnvironment, expectedQueueName) => {
      mocks.getRuntimeEnvironment.mockReturnValue(runtimeEnvironment)
      mocks.getQueueDepthMetrics.mockResolvedValue(queueMetrics)

      const service = new EmailGateLaneAService(createFakeDb())
      const runtime = await service.getRuntime({ tenantId: 'tenant-1', userId: 'user-1' })

      expect(runtime.queue_name).toBe(expectedQueueName)
      expect(runtime.queue).toEqual(queueMetrics.find(({ queue }) => queue === expectedQueueName))
    }
  )
})
