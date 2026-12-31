import { watchLogolyticsQuery } from '../../observability/logolytics'
import * as pg from 'pg'
import { loadEnv } from '../../config/env-loader'
import { databaseSslOptions, withGovernedApplicationName } from '../../config/database-runtime'

export const CHAT_MESSAGE_WAKE_CHANNEL = 'sara_chat_message_persisted'
export interface ChatMessageWakeScope {
  tenant_id: string
  thread_id: string
  chat_turn_id: string
  /** Optional exact durable-receipt wake; ordinary streams retain all message hints. */
  message_id?: string
  /** Ordinary streams may also wake for durable progress in their current session/run. */
  session_id?: string
  run_id?: string
}
const disconnected = Symbol('chat-message-wake-disconnected')
const subscriptions = new Set<(payload: unknown) => void>()
let client: pg.Client | null = null
let connecting: Promise<void> | null = null

/** One LISTEN-only connection for active chat streams. Payloads never authorize a read. */
export async function listenForChatMessageWake(scope: ChatMessageWakeScope) {
  let version = 0
  let messageNotification: { messageId: string; at: number } | null = null
  let releaseWait: (() => void) | null = null
  const receive = (payload: unknown) => {
    if (payload === disconnected) { releaseWait?.(); return }
    if (!payload || typeof payload !== 'object') return
    const row = payload as Record<string, unknown>
    if (row.tenant_id !== scope.tenant_id || row.thread_id !== scope.thread_id) return
    if (row.event_type === 'chat.progress') {
      // A progress hint cannot satisfy a durable message/Utility receipt. It only wakes an
      // already scoped stream; the payload never authorizes delivery or supplies its content.
      if (scope.message_id !== undefined || !scope.session_id ||
          row.session_id !== scope.session_id || typeof row.run_id !== 'string' ||
          (scope.run_id !== undefined && row.run_id !== scope.run_id)) return
    } else if (row.chat_turn_id !== scope.chat_turn_id || typeof row.message_id !== 'string' ||
        (scope.message_id !== undefined && row.message_id !== scope.message_id)) return
    if (row.event_type !== 'chat.progress') {
      messageNotification = { messageId: row.message_id as string, at: Date.now() }
    }
    version += 1
    releaseWait?.()
  }
  subscriptions.add(receive)
  try {
    if (!client) {
      const connectionString = withGovernedApplicationName(loadEnv().DATABASE_URL, 'chat-wake')
      const connection = new pg.Client({ connectionString, ssl: databaseSslOptions(connectionString),
        connectionTimeoutMillis: 1000 })
      watchLogolyticsQuery(connection)
      client = connection
      connection.on('notification', (event) => {
        if (event.channel !== CHAT_MESSAGE_WAKE_CHANNEL || !event.payload) return
        try {
          const payload: unknown = JSON.parse(event.payload)
          for (const subscription of subscriptions) subscription(payload)
        } catch { /* An invalid hint cannot affect authorized durable reads. */ }
      })
      connection.on('error', () => {
        if (client === connection) {
          client = null; connecting = null
          for (const subscription of subscriptions) subscription(disconnected)
        }
        void connection.end().catch(() => undefined)
        // Existing one-second reconciliation remains the recovery owner.
      })
      connecting = connection.connect().then(async () => {
        await connection.query(`LISTEN ${CHAT_MESSAGE_WAKE_CHANNEL}`)
      }).catch(() => {
        if (client === connection) { client = null; connecting = null }
        void connection.end().catch(() => undefined)
      })
    }
    await connecting
  } catch { /* Optional wake setup failed; durable one-second reconciliation remains active. */ }
  const listeningClient = client
  return {
    get ready() { return listeningClient !== null && client === listeningClient },
    get version() { return version },
    get messageNotification() { return messageNotification },
    wait(since: number, timeoutMs: number) {
      if (since !== version) return Promise.resolve()
      return new Promise<void>((resolve) => {
        const finish = () => { clearTimeout(timer); releaseWait = null; resolve() }
        const timer = setTimeout(finish, timeoutMs)
        releaseWait = finish
      })
    },
    close() {
      releaseWait?.()
      subscriptions.delete(receive)
      if (subscriptions.size === 0 && client) {
        const connection = client
        client = null; connecting = null
        void connection.end().catch(() => undefined)
      }
    },
  }
}
