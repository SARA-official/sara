import { Kysely, PostgresDialect } from 'kysely'
import { describe, expect, it, vi } from 'vitest'
import type { Database } from '../../config/database'
import { resolveCapturedInteractiveObserverQueueNames } from '../../queues/runtimeQueueNames'
import {
  CHAT_WORKER_HEALTH_CACHE_MS,
  ChatWorkerHealthRegistry,
  hasFreshAiEmployeeWorkerOwner,
  type ChatWorkerHeartbeatRow,
} from './ChatWorkerHealthRegistry'

/** A `runtime_instance_heartbeat` read that counts how often it actually ran. */
function countingDb(answer: () => Promise<ChatWorkerHeartbeatRow[]>) {
  const state = { reads: 0 }
  const builder: Record<string, unknown> = {}
  for (const method of ['select', 'where', 'orderBy', 'limit']) {
    builder[method] = () => builder
  }
  builder.execute = () => {
    state.reads += 1
    return answer()
  }
  return { db: { selectFrom: () => builder } as never, state }
}

const rowsSeenAt = (at: string): ChatWorkerHeartbeatRow[] => [
  { status: 'running', last_seen_at: new Date(at), queues: ['queue.dev.ai_employee.run'] },
]

const anythingIsUsable = () => true

describe('hasFreshAiEmployeeWorkerOwner', () => {
  it('checks the current Chat queue directly and propagates an unreadable heartbeat', async () => {
    const query = vi
      .fn()
      .mockResolvedValueOnce({ command: 'SELECT', rowCount: 1, rows: [{ available: false }] })
      .mockResolvedValueOnce({ command: 'SELECT', rowCount: 1, rows: [{ available: true }] })
      .mockRejectedValueOnce(new Error('heartbeat unavailable'))
    const client = { query, release: () => undefined }
    const db = new Kysely<Database>({
      dialect: new PostgresDialect({ pool: { connect: async () => client, end: async () => {} } }),
    })
    const now = new Date('2026-12-02T18:00:00.000Z')

    await expect(hasFreshAiEmployeeWorkerOwner({ db, now })).resolves.toBe(false)
    await expect(hasFreshAiEmployeeWorkerOwner({ db, now })).resolves.toBe(true)
    await expect(hasFreshAiEmployeeWorkerOwner({ db, now })).rejects.toThrow('heartbeat unavailable')
    expect(query).toHaveBeenCalledTimes(3)

    const [statement, parameters] = query.mock.calls[0]!
    expect(statement.replace(/\s+/g, ' ').trim()).toBe(
      "SELECT EXISTS ( SELECT 1 FROM runtime_instance_heartbeat WHERE runtime_role = 'core_worker' " +
        "AND status = 'running' AND last_seen_at >= $1 AND queues && $2::text[] ) AS available"
    )
    expect(parameters).toEqual([
      new Date('2026-12-02T17:59:15.000Z'),
      resolveCapturedInteractiveObserverQueueNames('ai_employee_chat'),
    ])
  })
})

describe('ChatWorkerHealthRegistry', () => {
  it('reads the table once and serves the rows from memory after that', async () => {
    const { db, state } = countingDb(async () => rowsSeenAt('2026-08-28T12:00:00.000Z'))
    let clock = 1_000
    const registry = new ChatWorkerHealthRegistry(db, () => clock)

    await registry.read(anythingIsUsable)
    await registry.read(anythingIsUsable)
    await registry.read(anythingIsUsable)

    expect(state.reads).toBe(1)
  })

  it('re-reads behind the request once the cached copy ages out, without making it wait', async () => {
    const { db, state } = countingDb(async () => rowsSeenAt('2026-08-28T12:00:00.000Z'))
    let clock = 1_000
    const registry = new ChatWorkerHealthRegistry(db, () => clock)

    await registry.read(anythingIsUsable)
    clock += CHAT_WORKER_HEALTH_CACHE_MS + 1
    await registry.read(anythingIsUsable)
    // The refresh is started, not awaited; let its microtasks run before counting.
    await Promise.resolve()
    await Promise.resolve()

    expect(state.reads).toBe(2)
  })

  it('re-reads before answering when the cached rows no longer satisfy the caller', async () => {
    // This is the liveness half: a worker that came back must not be missed just because the last
    // read predates it. The registry never refuses on the strength of rows it could re-read.
    let live = false
    const { db, state } = countingDb(async () =>
      live ? rowsSeenAt('2026-08-28T12:00:00.000Z') : []
    )
    let clock = 1_000
    const registry = new ChatWorkerHealthRegistry(db, () => clock)

    await registry.read(anythingIsUsable)
    expect(state.reads).toBe(1)

    live = true
    const rows = await registry.read((cached) => cached.length > 0)

    expect(state.reads).toBe(2)
    expect(rows).toHaveLength(1)
  })

  it('collapses a burst on a cold cache into one read', async () => {
    // Without single-flight this fix would remove one round trip per message and add them straight
    // back under the concurrency it exists for.
    let release: (rows: ChatWorkerHeartbeatRow[]) => void = () => undefined
    const pending = new Promise<ChatWorkerHeartbeatRow[]>((resolve) => {
      release = resolve
    })
    const { db, state } = countingDb(() => pending)
    const registry = new ChatWorkerHealthRegistry(db, () => 1_000)

    const reads = [
      registry.read(anythingIsUsable),
      registry.read(anythingIsUsable),
      registry.read(anythingIsUsable),
    ]
    release(rowsSeenAt('2026-08-28T12:00:00.000Z'))
    await Promise.all(reads)

    expect(state.reads).toBe(1)
  })

  it('throws when it has never read and cannot', async () => {
    // Admission turns this into the same CHAT_WORKER_STATUS_UNAVAILABLE 503 it raises today.
    const { db } = countingDb(async () => {
      throw new Error('database unavailable')
    })
    const registry = new ChatWorkerHealthRegistry(db, () => 1_000)

    await expect(registry.read(anythingIsUsable)).rejects.toThrow('database unavailable')
  })

  it('keeps serving cached rows when a re-read fails, and lets them age out on their own', async () => {
    let failing = false
    const { db } = countingDb(async () => {
      if (failing) throw new Error('database unavailable')
      return rowsSeenAt('2026-08-28T12:00:00.000Z')
    })
    let clock = 1_000
    const registry = new ChatWorkerHealthRegistry(db, () => clock)

    await registry.read(anythingIsUsable)
    failing = true
    clock += CHAT_WORKER_HEALTH_CACHE_MS + 1

    // The caller's own check still runs against last_seen_at, so these rows stop being usable at
    // the same wall-clock moment they would have without any cache. Cache age never extends the
    // freshness window; it can only delay noticing a worker that returned.
    const rows = await registry.read(() => false)
    expect(rows).toHaveLength(1)
    expect(rows[0]!.last_seen_at).toEqual(new Date('2026-08-28T12:00:00.000Z'))
  })
})
