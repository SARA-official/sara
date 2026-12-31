import { describe, expect, it } from 'vitest'
import {
  RuntimeInstanceHeartbeatService,
  sanitizeRuntimeHeartbeatError,
} from '../../services/RuntimeInstanceHeartbeatService'

function createFakeDb() {
  const writes: any[] = []
  const db = {
    insertInto(table: string) {
      return {
        values(value: any) {
          writes.push({ table, value })
          return this
        },
        onConflict(callback: any) {
          callback({
            column() {
              return {
                doUpdateSet() {
                  return undefined
                },
              }
            },
          })
          return this
        },
        async execute() {
          return []
        },
      }
    },
  }

  return { db, writes }
}

describe('RuntimeInstanceHeartbeatService', () => {
  it('registers, refreshes, and stops a runtime instance', async () => {
    const { db, writes } = createFakeDb()
    let current = new Date('2026-05-18T10:00:00.000Z')
    const service = new RuntimeInstanceHeartbeatService(
      {
        runtimeRole: 'core_api',
        processName: 'sara-core-dev',
        instanceId: 'runtime-test-1',
        refreshIntervalMs: 60_000,
        queues: ['queue.b', 'queue.a', 'queue.a'],
        config: { build_commit: 'abc123' },
      },
      {
        db: db as any,
        now: () => current,
      }
    )

    await service.start()
    current = new Date('2026-05-18T10:00:30.000Z')
    await service.refresh()
    current = new Date('2026-05-18T10:01:00.000Z')
    await service.stop()

    expect(writes.map((write) => write.value.status)).toEqual([
      'starting',
      'running',
      'running',
      'stopping',
      'stopped',
    ])
    expect(writes[0].table).toBe('runtime_instance_heartbeat')
    expect(writes[0].value.instance_id).toBe('runtime-test-1')
    expect(writes[0].value.queues).toEqual(['queue.a', 'queue.b'])
    expect(writes.at(-1)?.value.stopped_at).toEqual(new Date('2026-05-18T10:01:00.000Z'))
  })

  it('sanitizes secret-shaped runtime errors', () => {
    const safe = sanitizeRuntimeHeartbeatError(
      new Error('failed with refresh_token=abc123 and client_secret: xyz789')
    )

    expect(safe.errorClass).toBe('Error')
    expect(safe.messageSafe).toContain('refresh_token=[redacted]')
    expect(safe.messageSafe).toContain('client_secret=[redacted]')
    expect(safe.messageSafe).not.toContain('abc123')
    expect(safe.messageSafe).not.toContain('xyz789')
  })
})
