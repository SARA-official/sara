import { withPointVisibility } from '../db/repositories/knowledgeRead'
import { atomicUnitValidityBoundary } from '../db/repositories/atomicUnitContext'
import * as pg from 'pg'
import { sql, type Kysely } from 'kysely'
import { executeReadOnlyDatabaseTransaction } from '../config/database-query-access'
import { databaseSslOptions, withGovernedApplicationName } from '../config/database-runtime'
import { loadEnv } from '../config/env-loader'
import { getDatabase } from '../config/database'
import { ATOMIC_UNIT_CHAT_EXPLICIT_PREFERENCE_LABELS, ATOMIC_UNIT_SARA_WORKING_NOTE_LABEL } from '../services/atomic-units/policies/AtomicUnitAuthorityPolicy'
import { getDatabaseTenantContext } from '../services/DatabaseTenantContext'
import { tenantAccessService } from '../services/TenantAccessService'
import { currentStepTimingsSnapshot, recordStepTiming, timeStepAwait } from '../ai-employees/canonical/runtime/stepTimings'
import { RuntimeConfigurationEpochCache, userDataCounter, type RuntimeEpochSnapshot,
  type RuntimeRevisionScope } from './RuntimeConfigurationEpochCache'

export const RUNTIME_CONFIGURATION_CHANGED_CHANNEL = 'sara_runtime_configuration_changed'
export const CHAT_STREAM_SOURCE_CHANGED_CHANNEL = 'sara_chat_stream_source_changed'
/** Payload: the account whose access facts changed (migration V20261224120000). */
export const GUEST_ACCESS_CHANGED_CHANNEL = 'sara_guest_access_changed'

const epochs = new RuntimeConfigurationEpochCache(input =>
  readRuntimeConfigurationEpoch(input.database as Kysely<any>, input.tenantId, input.scope))
let listener: pg.Client | null = null
let connecting: Promise<void> | null = null
let listenerReady = false
export const CHAT_PREWARM_CHANNEL = 'sara_chat_prewarm'
let warmChat: ((payload: string) => void) | undefined

/** Only the chat consumer owns the data read on the next turn. No new connection. */
export function onChatPrewarmHint(warm: (payload: string) => void) {
  warmChat = warm
  ensureListener()
}

const chatSourceSubscribers = new Set<(payload: string | null) => void>()

function chatSourceHint(payload: string | null): void {
  for (const subscriber of chatSourceSubscribers) {
    // Subscribers only revoke local attempts. One failed consumer cannot silence the others.
    try { subscriber(payload) } catch { /* The subscription consumer owns its fail-closed state. */ }
  }
}

/** Shares the configuration listener; null means the transport can no longer prove continuity. */
export function subscribeChatStreamSourceChanges(onHint: (payload: string | null) => void) {
  chatSourceSubscribers.add(onHint)
  ensureListener()
  return { readyAtRegistration: listenerReady, close: () => { chatSourceSubscribers.delete(onHint) } }
}

const configurationSubscribers = new Set<(tenantId: string | null) => void>()

/**
 * Tells a running turn that another writer moved a counter; null means any workspace. A hint only lets work
 * start early. It is no authority: a lost one costs time, because every check reads the live counters itself.
 */
export function subscribeRuntimeConfigurationChanges(onHint: (tenantId: string | null) => void): () => void {
  configurationSubscribers.add(onHint)
  ensureListener()
  return () => { configurationSubscribers.delete(onHint) }
}

function configurationHint(tenantId: string | null): void {
  for (const subscriber of configurationSubscribers) {
    try { subscriber(tenantId) } catch { /* One failed consumer cannot silence the others. */ }
  }
}

function invalidateHint(payload: string): void {
  try {
    const value: unknown = JSON.parse(payload)
    if (value && typeof value === 'object') {
      const hint = value as Record<string, unknown>
      if ((hint.scope === 'config' || hint.scope === 'user') &&
          (hint.tenant_id === null || typeof hint.tenant_id === 'string' &&
            /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(hint.tenant_id))) {
        const tenantId = typeof hint.tenant_id === 'string' ? hint.tenant_id.toLowerCase() : null
        epochs.invalidate(tenantId, hint.scope)
        configurationHint(tenantId)
        return
      }
    }
  } catch { /* A malformed hint cannot establish a configuration or permission value. */ }
  epochs.invalidate(null, 'config')
  epochs.invalidate(null, 'user')
  configurationHint(null)
}

/**
 * Switching a guest off reaches this process at once and not after the cache time. Called at the start
 * of Core and with every request of a guest: a lost connection is opened again by the next one.
 */
export function startConfigurationListener(): void {
  ensureListener()
}

/** One LISTEN-only connection per runtime; no timer, queue, or tenant credential data. */
function ensureListener(): void {
  if (listener || connecting) return
  epochs.transportChanged(false)
  listenerReady = false
  try {
    const connectionString = withGovernedApplicationName(loadEnv().DATABASE_URL, 'config-listener')
    const connection = new pg.Client({ connectionString,
      ssl: databaseSslOptions(connectionString), connectionTimeoutMillis: 1000 })
    listener = connection
    const lost = () => {
      if (listener === connection) {
        listener = null; connecting = null
        listenerReady = false
        epochs.transportChanged(false)
        chatSourceHint(null)
      }
      void connection.end().catch(() => undefined)
    }
    connection.on('error', lost)
    connection.on('end', () => {
      if (listener === connection) {
        listener = null; connecting = null
        listenerReady = false
        epochs.transportChanged(false)
        chatSourceHint(null)
      }
    })
    connection.on('notification', event => {
      if (event.channel === RUNTIME_CONFIGURATION_CHANGED_CHANNEL && event.payload) invalidateHint(event.payload)
      if (event.channel === CHAT_PREWARM_CHANNEL && event.payload) warmChat?.(event.payload)
      if (event.channel === CHAT_STREAM_SOURCE_CHANGED_CHANNEL) chatSourceHint(event.payload ?? '')
      if (event.channel === GUEST_ACCESS_CHANGED_CHANNEL && event.payload) tenantAccessService.invalidateUserAccess(event.payload)
    })
    connecting = connection.connect().then(async () => {
      await connection.query(`LISTEN ${RUNTIME_CONFIGURATION_CHANGED_CHANNEL}`)
      await connection.query(`LISTEN ${CHAT_STREAM_SOURCE_CHANGED_CHANNEL}`)
      await connection.query(`LISTEN ${GUEST_ACCESS_CHANGED_CHANNEL}`)
      await connection.query(`LISTEN ${CHAT_PREWARM_CHANNEL}`)
      // What was changed while nobody listened is not known here.
      tenantAccessService.invalidateAllAccess()
      // LISTEN alone succeeds even before its migration exists. Reuse may only start
      // after this database proves all seven revocation producers are installed/enabled.
      // One connection-start catalog read; absent producers keep H4's old full SQL checks.
      let sourceProducersReady = false
      try {
        const proof = await connection.query<{ ready: boolean }>(`SELECT
          count(*) = 7 AND bool_and(source_trigger.tgenabled IN ('O', 'A')) AS ready
          FROM pg_catalog.pg_trigger source_trigger
          JOIN pg_catalog.pg_class source ON source.oid = source_trigger.tgrelid
          JOIN pg_catalog.pg_namespace namespace ON namespace.oid = source.relnamespace
          WHERE namespace.nspname = 'public' AND NOT source_trigger.tgisinternal
            AND source_trigger.tgname = 'chat_stream_source_changed_v1'
            AND source_trigger.tgfoid = pg_catalog.to_regprocedure('public.chat_stream_source_changed_v1()')
            AND source.relname IN ('chat_threads', 'chat_messages', 'object_ref', 'user_roles',
              'chat_turn', 'agent_session', 'agent_session_pending_event')`)
        sourceProducersReady = proof?.rows?.[0]?.ready === true
      } catch { /* No source continuity proof: retain per-release SQL, not a cached permit. */ }
      if (listener === connection) { listenerReady = sourceProducersReady; epochs.transportReady() }
      // A listener must not keep an otherwise drained CLI/test process alive.
      ;(connection as unknown as { connection?: { stream?: { unref?: () => void } } })
        .connection?.stream?.unref?.()
    }).catch(lost).finally(() => { if (listener === connection) connecting = null })
  } catch {
    listener = null; connecting = null
    listenerReady = false
    chatSourceHint(null)
    // Without a live listener every call reads the authoritative PK epochs; DB failures throw.
  }
}

// Use only on an owned, sequential input snapshot. Restore transaction settings before any
// other reader runs. Both assembly and dispatch independently verify the full validity boundary.
export function readChatInstructionRevision(db: Kysely<any>, tenantId: string, known?: string | null) {
  const read = async (trx: Kysely<any>) => known && await revisionStillHolds(trx, tenantId, known)
    ? known
    : withPointVisibility(trx, () =>
        loadRuntimeConfigurationRevision(trx, tenantId, 'chat_instructions', { fresh: true }))
  return db.isTransaction ? read(db) : executeReadOnlyDatabaseTransaction(db, read, 'repeatable read')
}

/**
 * A known revision is its four live counters plus the next validity boundary. The boundary follows
 * from user/tenant heads, their units and transitions, the readability of their sources and pricing.
 * V20261224193000 makes each of those writes advance a counter, so equal counters and a boundary
 * still ahead on the database clock mean that the full read would return the same revision.
 * V20261225040000 leaves facts about other topics out of the counter "instruction" that is read here.
 */
async function revisionStillHolds(db: Kysely<any>, tenantId: string, known: string): Promise<boolean> {
  const actor = getDatabaseTenantContext()
  if (!actor?.userId || actor.tenantId !== tenantId) return false
  const match = /^(\d+:\d+:\d+:\d+):(\d+|unbounded)$/.exec(known)
  if (!match) return false
  const { rows } = await instructionCounters(tenantId).execute(db)
  return sameInstructionCounters(tenantId, known, rows)
}

type Counter = { scope_key: string; epoch: string; now_ms: string }
const instructionKeys = (tenantId: string) => ['config:global', `config:${tenantId}`, 'instruction:global', `instruction:${tenantId}`]

export function instructionCounters(tenantId: string) {
  return sql<Counter>`
    /* runtime_configuration_revision_check */
    SELECT scope_key, sum(epoch)::bigint::text AS epoch,
      (extract(epoch FROM statement_timestamp()) * 1000)::text AS now_ms
    FROM public.runtime_configuration_epoch WHERE scope_key IN (${sql.join(instructionKeys(tenantId))}) GROUP BY scope_key`
}

export function sameInstructionCounters(tenantId: string, known: string, rows: Counter[]) {
  const match = /^(\d+:\d+:\d+:\d+):(\d+|unbounded)$/.exec(known)
  const live = new Map(rows.map(row => [row.scope_key, row.epoch]))
  return !!match && rows.length > 0 && instructionKeys(tenantId).map(key => live.get(key) ?? '0').join(':') === match[1] &&
    (match[2] === 'unbounded' || Number(rows[0]!.now_ms) < Number(match[2]))
}

/** Persisted commit epochs replace the former per-request whole-table digests. */
export async function loadRuntimeConfigurationRevision(
  db: Kysely<any>, tenantId: string, scope: RuntimeRevisionScope = 'model', options: { fresh?: boolean } = {}
): Promise<string> {
  const actor = getDatabaseTenantContext()
  if (actor?.tenantId && actor.tenantId !== tenantId) throw new Error('POLICY_TENANT_MISMATCH')
  if (userDataCounter(scope) && !actor?.userId) throw new Error('CHAT_USER_CONTEXT_ACTOR_REQUIRED')
  // The listener is bound to DATABASE_URL. An injected/alternate database cannot borrow
  // its notifications as authority, even when its rows use the same tenant UUID.
  if (db.isTransaction || db !== getDatabase()) return (await readRuntimeConfigurationEpoch(db, tenantId, scope)).revision
  // Start LISTEN beside a cold PK read; only a subsequent verified snapshot can be reused.
  ensureListener()
  return epochs.get({ database: db, tenantId, scope, actorKey: JSON.stringify(actor ?? null) }, options.fresh)
}

async function readRuntimeConfigurationEpoch(
  db: Kysely<any>, tenantId: string, scope: RuntimeRevisionScope
): Promise<RuntimeEpochSnapshot> {
  const userData = userDataCounter(scope)
  const configGlobal = 'config:global', configTenant = `config:${tenantId}`
  const userGlobal = `${userData}:global`, userTenant = `${userData}:${tenantId}`
  const keys = [configGlobal, configTenant, ...(userData ? [userGlobal, userTenant] : [])]
  const boundaries = [
    sql`SELECT effective_from AS at FROM public.ai_pricing_version
      WHERE effective_from > statement_timestamp()
        AND (scope = 'platform' OR (scope = 'tenant' AND tenant_id = ${tenantId}::uuid))`,
    sql`SELECT effective_until AS at FROM public.ai_pricing_version
      WHERE effective_until > statement_timestamp()
        AND (scope = 'platform' OR (scope = 'tenant' AND tenant_id = ${tenantId}::uuid))`,
  ]
  if (userData) {
    const userId = getDatabaseTenantContext()!.userId!
    const labels = [...ATOMIC_UNIT_CHAT_EXPLICIT_PREFERENCE_LABELS, ATOMIC_UNIT_SARA_WORKING_NOTE_LABEL]
    // Same current/contested and reverse-lineage closure as the canonical preference reader;
    // never scan all document units merely to find a profile's next validity boundary.
    boundaries.push(atomicUnitValidityBoundary(tenantId, userId, labels))
  }
  const previous = currentStepTimingsSnapshot()
  recordStepTiming('runtime_cache.epoch.database_reads', (previous['runtime_cache.epoch.database_reads'] ?? 0) + 1)
  const query = sql<{
    revision: string | null; user_revision: string | null; next_boundary_at: Date | string | null
  }>`/* runtime_configuration_revision */ /* commit_epoch */
    WITH revisions AS (
      -- Reuse the existing board-epoch writer-counter design: disjoint writers never
      -- serialize background work on a new per-tenant hot row. Contributions are durable.
      SELECT scope_key, sum(epoch)::bigint AS epoch FROM public.runtime_configuration_epoch
      WHERE scope_key IN (${sql.join(keys)})
      GROUP BY scope_key
    )
    SELECT
      (max(epoch) FILTER (WHERE scope_key = ${configGlobal}))::text || ':' ||
        coalesce((max(epoch) FILTER (WHERE scope_key = ${configTenant}))::text, '0') AS revision,
      ${userData ? sql`(max(epoch) FILTER (WHERE scope_key = ${userGlobal}))::text || ':' ||
        coalesce((max(epoch) FILTER (WHERE scope_key = ${userTenant}))::text, '0')` : sql`NULL::text`} AS user_revision,
      (SELECT min(at) FROM (${sql.join(boundaries, sql` UNION ALL `)}) boundary) AS next_boundary_at
    FROM revisions
  `
  const result = await timeStepAwait('runtime_cache.epoch.read', () => db.isTransaction
    ? query.execute(db)
    : executeReadOnlyDatabaseTransaction(db, trx => query.execute(trx), 'repeatable read'))
  const row = result.rows[0]
  if (!row?.revision || userData && !row.user_revision) {
    throw new Error('RUNTIME_CONFIGURATION_REVISION_UNAVAILABLE')
  }
  const validUntil = row.next_boundary_at == null ? null : new Date(row.next_boundary_at).getTime()
  if (validUntil !== null && !Number.isFinite(validUntil)) throw new Error('RUNTIME_CONFIGURATION_BOUNDARY_UNAVAILABLE')
  return { revision: [row.revision, ...(userData ? [row.user_revision!] : []),
    validUntil ?? 'unbounded'].join(':'), validUntil,
    epochs: /^\d+(?::\d+)*$/.test([row.revision, ...(userData ? [row.user_revision!] : [])].join(':'))
      ? [row.revision, ...(userData ? [row.user_revision!] : [])].join(':').split(':') : undefined }
}
