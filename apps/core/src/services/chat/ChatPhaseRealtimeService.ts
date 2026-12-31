import { EventEmitter } from 'node:events'
import { randomUUID } from 'node:crypto'
import { sql } from 'kysely'
import * as pg from 'pg'
import { getDatabase } from '../../config/database'
import { databaseSslOptions, withGovernedApplicationName } from '../../config/database-runtime'
import { loadEnv } from '../../config/env-loader'

/**
 * Ephemeral chat preparation phases (/ Loop v2).
 *
 * A phase hint is display-only: it never authorizes a read and it is never persisted as a
 * `chat.progress` row. The worker publishes locally and through PostgreSQL NOTIFY; every Core
 * process LISTENs once and fans out to the exact turn's SSE subscribers. A reconnect gets the
 * latest observed phase from this process's memory, so the status line cannot stall at the
 * first deterministic preflight frame.
 */
export const CHAT_PHASE_REALTIME_CHANNEL = 'sara_chat_phase_realtime'

export type ChatPhaseRealtimePhase = 'started' | 'completed' | 'errored'
export type ChatPhaseRealtimeStatus = 'running' | 'complete' | 'error'

export interface ChatPhaseRealtimeScope {
  tenantId: string
  threadId: string
  sessionId: string
  chatTurnId: string
  sourceMessageId?: string | null
}

export interface ChatPhaseRealtimeEvent {
  tenantId: string
  threadId: string
  sessionId: string
  chatTurnId: string
  sourceMessageId: string | null
  eventId: string
  toolName: string
  progressKey: string | null
  label: string | null
  detail: string | null
  statusMessage: string | null
  preflight: boolean
  phase: ChatPhaseRealtimePhase
  status: ChatPhaseRealtimeStatus
  createdAt: string
}

export type ChatPhaseRealtimeEventInput = {
  tenantId: string
  threadId: string
  sessionId: string
  chatTurnId: string
  sourceMessageId?: string | null
  eventId: string
  toolName: string
  progressKey?: string | null
  label?: string | null
  detail?: string | null
  statusMessage?: string | null
  preflight?: boolean
  phase?: ChatPhaseRealtimePhase
  status?: ChatPhaseRealtimeStatus
  createdAt?: string
}

function nonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function optionalText(value: unknown): value is string | null {
  return value === null || typeof value === 'string'
}

export function isChatPhaseRealtimeEvent(value: unknown): value is ChatPhaseRealtimeEvent {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const event = value as Record<string, unknown>
  return nonEmpty(event.tenantId) && nonEmpty(event.threadId) && nonEmpty(event.sessionId) &&
    nonEmpty(event.chatTurnId) && optionalText(event.sourceMessageId) &&
    nonEmpty(event.eventId) && nonEmpty(event.toolName) &&
    optionalText(event.progressKey) && optionalText(event.label) && optionalText(event.detail) &&
    optionalText(event.statusMessage) && typeof event.preflight === 'boolean' &&
    (event.phase === 'started' || event.phase === 'completed' || event.phase === 'errored') &&
    (event.status === 'running' || event.status === 'complete' || event.status === 'error') &&
    typeof event.createdAt === 'string' && Number.isFinite(Date.parse(event.createdAt))
}

function normalizeEvent(input: ChatPhaseRealtimeEventInput): ChatPhaseRealtimeEvent | null {
  const event: ChatPhaseRealtimeEvent = {
    tenantId: input.tenantId,
    threadId: input.threadId,
    sessionId: input.sessionId,
    chatTurnId: input.chatTurnId,
    sourceMessageId: input.sourceMessageId ?? null,
    eventId: input.eventId,
    toolName: input.toolName,
    progressKey: input.progressKey ?? null,
    label: input.label ?? null,
    detail: input.detail ?? null,
    statusMessage: input.statusMessage ?? null,
    preflight: input.preflight ?? false,
    phase: input.phase ?? 'started',
    status: input.status ?? 'running',
    createdAt: input.createdAt ?? new Date().toISOString(),
  }
  return isChatPhaseRealtimeEvent(event) ? event : null
}

function turnKey(tenantId: string, chatTurnId: string): string {
  return JSON.stringify([tenantId, chatTurnId])
}

function matchesScope(event: ChatPhaseRealtimeEvent, scope: ChatPhaseRealtimeScope): boolean {
  return event.tenantId === scope.tenantId && event.chatTurnId === scope.chatTurnId &&
    event.threadId === scope.threadId && event.sessionId === scope.sessionId &&
    (!scope.sourceMessageId || !event.sourceMessageId || event.sourceMessageId === scope.sourceMessageId)
}

export class ChatPhaseRealtimeHub {
  private readonly emitter = new EventEmitter()
  private readonly latest = new Map<string, ChatPhaseRealtimeEvent>()

  constructor(private readonly retainMs = 60 * 60 * 1000) {
    this.emitter.setMaxListeners(0)
  }

  subscribe(scope: ChatPhaseRealtimeScope, listener: (event: ChatPhaseRealtimeEvent) => void): () => void {
    const key = turnKey(scope.tenantId, scope.chatTurnId)
    const receive = (event: ChatPhaseRealtimeEvent) => {
      if (matchesScope(event, scope)) listener(event)
    }
    this.emitter.on(key, receive)
    const latest = this.latestEvent(scope)
    if (latest) listener(latest)
    let active = true
    return () => {
      if (!active) return
      active = false
      this.emitter.off(key, receive)
    }
  }

  publish(event: ChatPhaseRealtimeEvent): boolean {
    if (!isChatPhaseRealtimeEvent(event)) return false
    const key = turnKey(event.tenantId, event.chatTurnId)
    const previous = this.latest.get(key)
    if (!previous || Date.parse(event.createdAt) >= Date.parse(previous.createdAt)) {
      this.latest.set(key, event)
    }
    this.emitter.emit(key, event)
    return true
  }

  latestEvent(scope: ChatPhaseRealtimeScope): ChatPhaseRealtimeEvent | null {
    const key = turnKey(scope.tenantId, scope.chatTurnId)
    const event = this.latest.get(key)
    if (!event) return null
    if (Date.now() - Date.parse(event.createdAt) > this.retainMs) {
      this.latest.delete(key)
      return null
    }
    return matchesScope(event, scope) ? event : null
  }
}

const channel = CHAT_PHASE_REALTIME_CHANNEL
const processId = randomUUID()
const hub = new ChatPhaseRealtimeHub()
let client: pg.Client | null = null
let subscribers = 0
let reconnect: ReturnType<typeof setTimeout> | null = null

function closeListener(): void {
  if (reconnect) {
    clearTimeout(reconnect)
    reconnect = null
  }
  const connection = client
  client = null
  if (connection) void connection.end().catch(() => undefined)
}

/** One LISTEN connection per Core process; notifications are display hints, never authority. */
function startListener(): void {
  if (client || !subscribers) return
  let connection: pg.Client | null = null
  const disconnected = () => {
    if (client !== connection) return
    closeListener()
    if (subscribers) {
      reconnect = setTimeout(() => {
        reconnect = null
        startListener()
      }, 1000)
      reconnect.unref()
    }
  }
  try {
    const connectionString = withGovernedApplicationName(loadEnv().DATABASE_URL, 'chat-phase')
    connection = new pg.Client({
      connectionString,
      ssl: databaseSslOptions(connectionString),
      connectionTimeoutMillis: 1000,
    })
    client = connection
    connection.on('notification', notification => {
      if (notification.channel !== channel || !notification.payload) return
      let envelope: { processId?: unknown; event?: unknown }
      try {
        envelope = JSON.parse(notification.payload)
      } catch {
        return
      }
      if (!envelope || typeof envelope.processId !== 'string' || envelope.processId === processId) return
      if (!isChatPhaseRealtimeEvent(envelope.event)) return
      hub.publish(envelope.event)
    })
    connection.on('error', disconnected)
    connection.on('end', disconnected)
    void connection.connect().then(() => connection!.query(`LISTEN ${channel}`)).catch(disconnected)
  } catch {
    disconnected()
  }
}

export function subscribeChatPhaseRealtimeEvents(
  scope: ChatPhaseRealtimeScope,
  listener: (event: ChatPhaseRealtimeEvent) => void,
): () => void {
  const unsubscribe = hub.subscribe(scope, listener)
  subscribers += 1
  startListener()
  let active = true
  return () => {
    if (!active) return
    active = false
    unsubscribe()
    subscribers -= 1
    if (subscribers === 0) closeListener()
  }
}

/** Local delivery is immediate; the cross-process NOTIFY is fire-and-forget and writes no row. */
export function publishChatPhaseRealtimeEvent(input: ChatPhaseRealtimeEventInput): boolean {
  const event = normalizeEvent(input)
  if (!event) return false
  if (!hub.publish(event)) return false
  const payload = JSON.stringify({ processId, event })
  void Promise.resolve()
    .then(() => sql`SELECT pg_notify(${channel}, ${payload})`.execute(getDatabase()))
    .catch(() => undefined)
  return true
}
