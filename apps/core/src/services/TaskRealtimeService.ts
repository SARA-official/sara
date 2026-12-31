import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { sql } from 'kysely'
import * as pg from 'pg'
import { getDatabase } from '../config/database'
import { databaseSslOptions, withGovernedApplicationName } from '../config/database-runtime'
import { loadEnv } from '../config/env-loader'

export type TaskRealtimeEvent = {
  tenantId: string
  taskId: string
  kind: string
  source?: string
  payload?: Record<string, unknown>
  createdAt: string
}

const channel = 'sara_task_realtime'
const processId = randomUUID()
let client: pg.Client | null = null
let subscribers = 0
let reconnect: ReturnType<typeof setTimeout> | null = null

function closeListener() {
  if (reconnect) { clearTimeout(reconnect); reconnect = null }
  const connection = client
  client = null
  if (connection) void connection.end().catch(() => undefined)
}

/** One LISTEN connection per subscribed process, using that process's environment database. */
function startListener() {
  if (client || !subscribers) return
  let connection: pg.Client | null = null
  const disconnected = () => {
    if (client !== connection) return
    closeListener()
    console.error('[TaskRealtimeService] PostgreSQL listener disconnected; reconnecting active subscriptions')
    if (subscribers) {
      reconnect = setTimeout(() => { reconnect = null; startListener() }, 1000)
      reconnect.unref()
    }
  }
  try {
    const connectionString = withGovernedApplicationName(loadEnv().DATABASE_URL, 'task-realtime')
    connection = new pg.Client({ connectionString, ssl: databaseSslOptions(connectionString),
      connectionTimeoutMillis: 1000 })
    client = connection
    connection.on('notification', notification => {
      if (notification.channel !== channel || !notification.payload) return
      let envelope: { processId?: unknown; event?: unknown }
      try { envelope = JSON.parse(notification.payload) } catch { return }
      if (!envelope || typeof envelope.processId !== 'string' || envelope.processId === processId) return
      const event = envelope.event as Partial<TaskRealtimeEvent> | null
      if (!event || typeof event.tenantId !== 'string' || !event.tenantId ||
          typeof event.taskId !== 'string' || !event.taskId || typeof event.kind !== 'string' || !event.kind ||
          typeof event.createdAt !== 'string' || !Number.isFinite(Date.parse(event.createdAt))) return
      // Only the existing tenant-keyed bus delivers to SSE; a notification never authorizes a read.
      taskRealtimeBus.emitTaskEvent(event as TaskRealtimeEvent)
    })
    connection.on('error', disconnected)
    connection.on('end', disconnected)
    void connection.connect().then(() => connection!.query(`LISTEN ${channel}`)).catch(disconnected)
  } catch { disconnected() }
}

class TaskRealtimeBus extends EventEmitter {
  emitTaskEvent(event: TaskRealtimeEvent) {
    this.emit(this.channelKey(event.tenantId), event)
  }

  subscribe(tenantId: string, listener: (event: TaskRealtimeEvent) => void) {
    const key = this.channelKey(tenantId)
    this.on(key, listener)
    subscribers += 1
    startListener()
    let active = true
    return () => {
      if (!active) return
      active = false
      this.off(key, listener)
      subscribers -= 1
      if (!subscribers) closeListener()
    }
  }

  private channelKey(tenantId: string) {
    return `tenant:${tenantId}`
  }
}

export const taskRealtimeBus = new TaskRealtimeBus()

export function publishTaskRealtimeEvent(event: Omit<TaskRealtimeEvent, 'createdAt'>) {
  const complete = { ...event, createdAt: new Date().toISOString() }
  taskRealtimeBus.emitTaskEvent(complete)
  // Current producers send identifiers/status hints, never task/comment bodies. Keep local
  // delivery independent of PostgreSQL availability and disclose a failed cross-process hint.
  void Promise.resolve().then(() => sql`SELECT pg_notify(${channel}, ${JSON.stringify({ processId, event: complete })})`
    .execute(getDatabase())).catch(() => {
      console.error('[TaskRealtimeService] Failed to publish PostgreSQL task notification')
    })
}
