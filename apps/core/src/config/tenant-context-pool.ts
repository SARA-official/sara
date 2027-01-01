import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash, createHmac } from 'node:crypto'

import { getDatabaseTrafficContext } from './database-connection-scope'
import { readDbStatementLabel } from './db-statement-counter'
import { beginCandidatePhase, withoutCandidatePhaseTimings } from './candidate-phase-timings'
import { isPostgresTransactionTimeout, watchReadTransactionClient } from './database-query-access'
import * as pg from 'pg'

import { getDatabaseTenantContext } from '../services/DatabaseTenantContext'
import { recordStepTenantContextSet } from '../ai-employees/canonical/runtime/stepTimings'

/**
 * Tenant/request context propagation for pooled Postgres connections.
 *
 * The pool sends four identity GUCs (`app.tenant_id`, `app.user_id`, `app.tenant_role`,
 * `app.is_platform_admin`) and their tenant proof with `set_config(..., is_local => false)`, which
 * makes them session-scoped: they outlive the transaction, the query and the checkout, and they
 * stay on the physical connection while it idles in the pool. an internal task always sends the
 * admin setting as false; platform authority comes exclusively from the selected LOGIN-role pool.
 *
 * Two mechanisms keep that safe, and they are deliberately independent of each other:
 *
 * 1. `patchTenantContextClient` applies the caller's context before every query, memoized per
 *    connection so a checkout that keeps the same context applies it once. The context statement
 *    travels in the same round trip as the first statement that needs it (`queryWithContext`).
 * 2. `resetTenantContextOnRelease` clears privileged pools and unknown states on release.
 *    Ordinary pools retain known context; every patched query applies the current identity.
 *
 * G0-S1 (Decision 0002 §2) added (2). Before it, (1) was the only barrier: a connection released
 * after a platform-admin request kept `app.is_platform_admin='true'` at the Postgres session
 * level, and a single unpatched query path or memoization bug meant cross-tenant access with
 * platform privilege.
 */

type PgQueryCallback = (error: Error | null, result?: unknown) => void

const CONTEXT_STATEMENT = 'sara_tenant_context_v1'

/** Statements that behave the same inside the one implicit transaction of a shared pipeline. */
// Each repeated branch starts differently and ends in one way only, so no text backtracks.
const SHARES_ROUND_TRIP = /^(?:\s|--[^\n]*\n|\/\*(?:[^*]|\*(?!\/))*\*\/)*(?:SELECT|WITH|INSERT|UPDATE|DELETE|MERGE)\b/i

interface TenantContextPgClient {
  query: (...args: any[]) => any
  on(event: 'error', callback: (error: Error) => void): void
  removeListener(event: 'error', callback: (error: Error) => void): void
  release(error?: Error | boolean): void
  __saraTenantContextPatched?: boolean
  __saraTenantContextKey?: string
  __saraTenantContextAppliedKey?: string
  __saraTenantContextVerified?: boolean
  /** Set while a statement of this client is in work; the next one starts when it has settled. */
  __saraStatementTail?: Promise<void>
  __saraStatementIdentity?: string
  connection?: PgWireConnection
  __saraTenantContextOriginalQuery?: (...args: any[]) => any
  __saraPoolHold?: { started: number; statements: number; label: string; traffic: ReturnType<typeof getDatabaseTrafficContext>
    memoryPassHold?: MemoryPassPoolHoldInterval }
  __saraReadWatch?: { onError: (error: Error) => void; detach: () => void }
  __saraReadDisconnect?: Error
}

/** The parts of pg's protocol connection that a shared pipeline writes to. */
interface PgWireConnection {
  parsedStatements?: Record<string, string | undefined>
  stream: { cork?: () => void; uncork?: () => void }
  bind(config: { portal: string; statement: string; values: string[] }): void
  execute(config: { portal: string }): void
  sync(): void
}

export type MemoryPassPoolHoldInterval = { startedAtMs: number; releasedAtMs?: number }
export type MemoryPassPoolHoldMeasurement = { intervals: MemoryPassPoolHoldInterval[] }
export type MemoryPassPoolHoldTotals = {
  checkoutCount: number; totalHoldMs: number; heldWallMs: number; longestHoldMs: number; openAtEnd: number
}
const memoryPassPoolHolds = new AsyncLocalStorage<MemoryPassPoolHoldMeasurement>()

/** Count physical pool hold intervals only inside the active memory-pass execution. */
export function withMemoryPassPoolHoldMeasurement<T>(measurement: MemoryPassPoolHoldMeasurement, work: () => T): T {
  return memoryPassPoolHolds.run(measurement, work)
}

/** Overlapping checkouts contribute once to held wall time and individually to total hold time. */
export function summarizeMemoryPassPoolHolds(measurement: MemoryPassPoolHoldMeasurement, endedAtMs = Date.now()): MemoryPassPoolHoldTotals {
  const intervals = measurement.intervals.map(interval => ({
    start: interval.startedAtMs, end: interval.releasedAtMs ?? endedAtMs,
  })).filter(interval => Number.isFinite(interval.start) && Number.isFinite(interval.end) && interval.end >= interval.start)
    .sort((a, b) => a.start - b.start || a.end - b.end)
  let heldWallMs = 0
  let wallStart: number | undefined
  let wallEnd = 0
  for (const interval of intervals) {
    if (wallStart === undefined) { wallStart = interval.start; wallEnd = interval.end; continue }
    if (interval.start > wallEnd) { heldWallMs += wallEnd - wallStart; wallStart = interval.start; wallEnd = interval.end }
    else wallEnd = Math.max(wallEnd, interval.end)
  }
  if (wallStart !== undefined) heldWallMs += wallEnd - wallStart
  return {
    checkoutCount: measurement.intervals.length,
    totalHoldMs: intervals.reduce((total, interval) => total + interval.end - interval.start, 0),
    heldWallMs,
    longestHoldMs: intervals.reduce((longest, interval) => Math.max(longest, interval.end - interval.start), 0),
    openAtEnd: measurement.intervals.filter(interval => interval.releasedAtMs === undefined).length,
  }
}

/**
 * The statement that sets the tenant GUCs also returns the values the
 * connection carried before it ran. `MATERIALIZED` makes Postgres read the old values before the
 * outer `set_config` calls (verified on Demo 11.12.2026: the second statement of one session read
 * the value the first one had set), so a checkout compares expected and actual in the same round
 * trip that re-establishes the context.
 */
const tenantContextSql = (generic: boolean) => `
        WITH observed AS MATERIALIZED (
          SELECT
            current_setting('app.tenant_id', true) AS tenant_id,
            current_setting('app.user_id', true) AS user_id,
            current_setting('app.tenant_role', true) AS tenant_role,
            current_setting('app.is_platform_admin', true) AS is_platform_admin,
            current_setting('app.tenant_proof', true) AS tenant_proof
        )
        SELECT
          set_config('app.tenant_id', $1, false),
          set_config('app.user_id', $2, false),
          set_config('app.tenant_role', $3, false),
          set_config('app.is_platform_admin', $4, false),
          set_config('app.tenant_proof', $5, false),
          observed.tenant_id AS observed_tenant_id,
          observed.user_id AS observed_user_id,
          observed.tenant_role AS observed_tenant_role,
          observed.is_platform_admin AS observed_is_platform_admin,
          observed.tenant_proof AS observed_tenant_proof
          ${generic ? ", set_config('plan_cache_mode', 'force_generic_plan', true)" : ''}
        FROM observed
      `
const TENANT_CONTEXT_SQL = tenantContextSql(false)
// The fixed point lookups have the same plan for each set of keys. Custom
// planning cost more than execution even after six calls. Use the existing
// context pipeline: SET LOCAL expires at its Sync, before another checkout.
// The five inputs and the identity and drift columns stay in their positions.
const DISCLOSURE_CONTEXT = 'sara_chat_disclosure_context_v1'
const DISCLOSURE_CONTEXT_SQL = tenantContextSql(true)

/**
 * Deny-by-default context: no tenant, no user, no role, no platform privilege. These are the
 * values `buildTenantContextKey()` produces when no context is active, so a cleared connection
 * and a genuinely context-free request describe the same state.
 */
const CLEARED_CONTEXT_VALUES = ['', '', '', 'false', '']
const CLEARED_CONTEXT_KEY = CLEARED_CONTEXT_VALUES.join('|')

/**
 * SQL shapes sent as named prepared statements, so Postgres can reuse their plan on a
 * connection. A shape opts in with the comment `named_plan:<entry>` at the start of its SQL; a
 * query builder sets it with `.modifyFront()`, which Kysely writes right after `select`. List a
 * shape only after measuring that its generic plan returns the same rows and reads at most 30 %
 * more blocks than its custom plan.
 */
export const NAMED_PLAN_SHAPES = new Set<string>([
  // Transaction-local modes are selected by the reader before Bind.
  'knowledge_terms_v1',
  'knowledge_symbol_v1',
  'knowledge_correction_v1',
  'knowledge_hook_rank_v1',
  'knowledge_chat_rank_v1',
  'knowledge_chat_reference_rank_v1',
  'knowledge_bundle_v1',
  // PreparedChunkService.assertPreparedSourceCurrent, planned 49-59 ms for 0.2 ms work;
  // generic plan same row and same blocks (22/22 mail, 31/31 asset).
  'prepared_source_current_v1',
  // EmailIndexSources with exactly one id (sweeper verdict reload and single-mail
  // checks); generic plan same rows, 0-14 % more blocks over three mails and three option sets.
  'email_index_sources_v1',
  // Equal rows, custom/generic shared blocks on Demo (zero candidates each).
  'email_heartbeat_gate_discovery_v1', // 55,191 / 55,185
  'email_heartbeat_spam_discovery_v1', // 125,080 / 125,077
  'email_heartbeat_feed_discovery_v1', // 80,202 / 80,199
  'email_heartbeat_close_non_inbound_v1', // Isolated Schema V1: same update, 58 / 58 blocks.
  // With fixed states, warm generic plans use the same indexes and blocks.
  'email_heartbeat_spam_requeue_v1',
  'email_heartbeat_feed_requeue_v1',
  'email_heartbeat_gate_requeue_v1',
  'email_heartbeat_gate_semantic_failure_v1',
  // The four read-gateway shapes whose transaction head no longer forces a custom plan.
  // They are listed on the 11.12.2026 measurement that this card is built on (24 h window: 92,556 s
  // planning against 133,812 s executing; the shapes below are the planning heads of those reads),
  // not on a per-shape generic A/B: their SQL is 425 to 19,521 characters with 4 to 219 bind
  // parameters and is only built at run time, so the F2 comparison runs on the app in the
  // collective measurement after publish. Each shape still lets PostgreSQL replan whenever a custom
  // plan is cheaper; nothing here forces a generic plan.
  'email_attachment_detail_v1',
  'task_due_scan_v1',
  'knowledge_subject_ref_v1',
  'initiative_overview_v1',
  'prepared_scan_sources_v1',
  // Equal results, custom/generic shared blocks after warm-up.
  'speaker_view_current_v1', // Demo: 196/196 active, 240/240 including revoked.
  'obsolete_source_retirement_v1', // Isolated Schema V1: 39/39, one of two jobs retired.
  // Equal rows, warm custom/generic shared blocks 78/78 (subject), 12/12 and 8/8 (search).
  'knowledge_references_v1',
  'knowledge_rule_status_v1',
  'knowledge_id_candidates_v1',
  'knowledge_id_payload_v1',
  'knowledge_id_lineage_v1',
  'knowledge_id_roots_v1',
  // File and linked actions. Anchor resolution exceeded the block threshold.
  'knowledge_action_links_v1',
  'knowledge_action_candidates_v1',
  'knowledge_action_payload_v1',
  'knowledge_action_terminal_v1',
  'knowledge_action_predecessors_v1',
  // New and replacement writes under RLS. Equal rows, generic blocks <= custom.
  'atomic_candidate_id_v1',
  'atomic_candidate_producer_v1',
  'atomic_materialization_v1',
  'atomic_assessment_operation_v1',
  'atomic_head_key_v1',
  'atomic_resolve_ref_v1',
  'atomic_assessment_authority_v1',
  // Write shapes meeting the same 30% threshold, including both transition forms.
  'atomic_insert_ref_v1',
  'atomic_insert_unit_v1',
  'atomic_insert_history_v1',
  'atomic_update_candidate_v1',
  'atomic_update_head_v1',
  // The index progress count beside a search page. Demo, owner, 1 to 200 messages: equal
  // blocks, planning 11-15 ms custom against 0.2-0.3 ms generic.
  'email_index_lag_v1',
  // /: page proofs after ranking. The standalone name lookup stays unnamed.
  'development_evidence_v1',
  'chat_history_receipts_v1',
  'chat_disclosure_rows_v1',
  'knowledge_originals_v1',
  'derived_note_visibility_v1',
  'unit_resolution_v1',
  'chat_file_rights_v1',
  'chat_record_contents_v1',
  'chat_mailbox_scope_v1',
  'chat_program_steps_v1',
  // Each start of a chat reads these. Planning cost more than reading.
  'gone_sources_v1',
  'historical_entry_v1',
  'unit_resolution_path_v1',
  'chat_answer_receipts_v1',
])

const NAMED_PLAN_MARKER = /^\s*(?:select\s+)?\/\*\s*named_plan:([a-z0-9_]+)\s*\*\//i

/** Returns the arguments unchanged unless the SQL carries the marker of a listed shape. */
function withNamedPlan(args: any[]): any[] {
  const [query, values] = args
  const config = typeof query === 'string' ? { text: query } : query
  // A submittable (cursor, stream) or an already named statement keeps its own protocol handling.
  if (typeof config?.text !== 'string' || config.name || typeof config.submit === 'function') return args
  // Kysely places write modifiers after the statement, including writes with a CTE.
  const shape = NAMED_PLAN_MARKER.exec(config.text)?.[1] ??
    (/^(?:insert into|update|with) /i.test(config.text)
      ? /\/\* named_plan:([a-z0-9_]+) \*\/$/.exec(config.text)?.[1]
      : undefined)
  if (!shape || !NAMED_PLAN_SHAPES.has(shape)) return args
  // One shape can have several SQL texts (optional clauses, IN lists), and pg rejects a name that
  // is reused for another text. Postgres compares only the first 63 characters of a name.
  return [{ ...config, name: planName(shape, config.text), values: values ?? config.values }]
}
const planName = (shape: string, text: string) => `${shape.slice(0, 50)}_${createHash('sha256').update(text).digest('hex').slice(0, 12)}`

/** A plan lives on the connection that made it. Of the free connections the one that has it is taken, so a large statement
 * is not planned again on the next one. It is only a wish: any other connection gives the same answer. */
const wantedPlan = new AsyncLocalStorage<{ shape: string; text?: string; leave?: boolean }>()
export const onConnectionWithPlan = <T>(shape: string, text: string | undefined, run: () => T): T => wantedPlan.run({ shape, text }, run)
/** For work that holds its connection while others beside it run the statement: it takes one without the plan and leaves the other free. */
export const leaveConnectionWithPlan = <T>(shape: string, run: () => T): T => wantedPlan.run({ shape, leave: true }, run)
export function takeConnectionWithPlan(idle: { client: { connection?: { parsedStatements?: Record<string, unknown> } } }[] | undefined, wanted = wantedPlan.getStore()) {
  if (!wanted || !Array.isArray(idle) || idle.length < 2) return
  const names = idle.map(item => Object.keys(item.client.connection?.parsedStatements ?? {})), exact = wanted.text && planName(wanted.shape, wanted.text)
  const at = exact ? names.findLastIndex(list => list.includes(exact)) : -1
  const found = at >= 0 ? at : names.findLastIndex(list => list.some(name => name.startsWith(wanted.shape + '_')) !== !!wanted.leave)
  // pg hands out the last one.
  if (found >= 0) idle.push(...idle.splice(found, 1))
}

function contextValue(value: string | null | undefined): string {
  return value?.trim() || ''
}

export interface TenantContextPoolOptions {
  /**
   * All Core pools always send `app.is_platform_admin='false'`, whatever the request context says.
   * Retained for existing callers; no option can enable session-setting authority (24.3).
   */
  platformAdminSetting?: 'never'
  /** The pool authenticates with the platform administrator LOGIN role. */
  privilegedPool?: boolean
}

function tenantProofWindow(): number {
  return Math.floor(Date.now() / 600_000)
}

/** Sign the exact GUC values, including empty user or role on operator connections. */
export function tenantContextProof(
  tenantId: string,
  userId: string,
  tenantRole: string,
  window = tenantProofWindow()
): string {
  const key = process.env.SARA_TENANT_CONTEXT_PROOF_KEY
  if (!key || !tenantId) return ''
  const mac = createHmac('sha256', key)
    .update(`v1|${window}|${tenantId}|${userId}|${tenantRole}`)
    .digest('hex')
  return `${window}.${mac}`
}

function buildTenantContextKey() {
  const context = getDatabaseTenantContext()
  const tenantId = contextValue(context?.tenantId)
  const userId = contextValue(context?.userId)
  const tenantRole = contextValue(context?.tenantRole)
  // The server-owned flag selects a LOGIN-role pool at checkout; it is never SQL authority.
  const isPlatformAdmin = 'false'

  // Use one clock sample for memoization and signing, even on a window boundary.
  const window = tenantId && process.env.SARA_TENANT_CONTEXT_PROOF_KEY ? tenantProofWindow() : undefined
  return {
    key: [tenantId, userId, tenantRole, isPlatformAdmin, window].join('|'),
    tenantId, userId, tenantRole, isPlatformAdmin, window,
  }
}

type CallerCounts = { sets: number; clears: number; checkouts: number }

const callerCounts = new Map<string, CallerCounts>()
let callerCountsTimer: ReturnType<typeof setTimeout> | undefined

/**
 * Counts context statements and checkouts per checkout caller label, for this
 * process and all of its pools. Counting only; it changes nothing about when context is set.
 */
function countForCaller(label: string, field: keyof CallerCounts): void {
  let counts = callerCounts.get(label)
  if (!counts) {
    counts = { sets: 0, clears: 0, checkouts: 0 }
    callerCounts.set(label, counts)
  }
  counts[field] += 1
  if (callerCountsTimer) return
  callerCountsTimer = setTimeout(writeCallerCounts, 60_000)
  callerCountsTimer.unref()
}

function writeCallerCounts(): void {
  callerCountsTimer = undefined
  const callers = [...callerCounts].map(([label, counts]) => ({ label, ...counts }))
  callerCounts.clear()
  // One JSON line with every caller: console's object formatting would wrap it and omit entries.
  // `at` because the process logs carry no timestamps of their own.
  console.warn(`[database] tenant_context_counts ${JSON.stringify({ at: new Date().toISOString(), callers })}`)
}

function readObservedContextKey(result: unknown): string | undefined {
  const row = (result as { rows?: Array<Record<string, unknown>> } | undefined)?.rows?.[0]
  if (!row || !('observed_tenant_id' in row)) return undefined
  const platformAdmin =
    row.observed_is_platform_admin == null ? 'false' : String(row.observed_is_platform_admin).trim()
  return [
    contextValue(row.observed_tenant_id as string | null),
    contextValue(row.observed_user_id as string | null),
    contextValue(row.observed_tenant_role as string | null),
    platformAdmin,
    row.observed_tenant_proof ?? '',
  ].join('|')
}

/**
 * A connection whose applied key equals the request key must still carry that key
 * at the session level; a statement on the connection may have changed it. The line names the
 * caller and carries no values.
 */
function reportTenantContextDrift(): void {
  console.warn(
    `[database] tenant_context_drift ${JSON.stringify({ at: new Date().toISOString(), caller: readCheckoutCallerLabel() })}`
  )
}

type PendingContext = { key: string; values: string[]; generic?: boolean }

/** The context this connection must apply before its next statement; nothing while the memo holds. */
function pendingTenantContext(client: TenantContextPgClient): PendingContext | undefined {
  const { key, tenantId, userId, tenantRole, isPlatformAdmin, window } = buildTenantContextKey()
  // The memo saves the statement only within one checkout; a new checkout reads
  // the session GUCs back instead of trusting the key it recorded earlier.
  if (client.__saraTenantContextKey === key && client.__saraTenantContextVerified === true) {
    return undefined
  }
  recordStepTenantContextSet('apply')
  countForCaller(client.__saraPoolHold?.label ?? 'unknown', 'sets')
  const proof = window === undefined ? '' : tenantContextProof(tenantId, userId, tenantRole, window)
  return { key, values: [tenantId, userId, tenantRole, isPlatformAdmin, proof] }
}

/** Compare what the connection carried with what this process last applied to it. */
function checkTenantContextDrift(client: TenantContextPgClient, context: PendingContext, observed: string | undefined): void {
  if (observed !== undefined && client.__saraTenantContextAppliedKey === context.key &&
      observed !== context.values.join('|')) {
    reportTenantContextDrift()
  }
}

function rememberTenantContext(client: TenantContextPgClient, context: PendingContext): void {
  client.__saraTenantContextKey = context.key
  client.__saraTenantContextAppliedKey = context.key
  client.__saraTenantContextVerified = true
}

/** A rollback may have restored an older identity: apply again and expect nothing. */
function forgetTenantContext(client: TenantContextPgClient): void {
  client.__saraTenantContextKey = undefined
  client.__saraTenantContextAppliedKey = undefined
}

async function applyTenantContext(
  client: TenantContextPgClient,
  originalQuery: (...args: any[]) => any,
  context: PendingContext
): Promise<void> {
  const finish = beginCandidatePhase('rls_setup')
  try {
    const result = await originalQuery({ name: context.generic ? DISCLOSURE_CONTEXT : CONTEXT_STATEMENT,
      text: context.generic ? DISCLOSURE_CONTEXT_SQL : TENANT_CONTEXT_SQL, values: context.values })
    checkTenantContextDrift(client, context, readObservedContextKey(result))
    rememberTenantContext(client, context)
  } catch (error) {
    finish?.(true)
    throw error
  } finally {
    finish?.()
  }
}

/**
 * Whether the context statement can travel in one pipeline with this statement: it is already
 * prepared on the connection, and the statement uses the extended protocol (or can, being alone).
 */
function canShareRoundTrip(client: TenantContextPgClient, query: unknown, values: unknown, generic?: boolean): boolean {
  if (!client.connection?.parsedStatements?.[generic ? DISCLOSURE_CONTEXT : CONTEXT_STATEMENT]) return false
  const config = (typeof query === 'string' ? { text: query } : query) as {
    text?: unknown; name?: unknown; values?: unknown[]; submit?: unknown; rows?: unknown
  } | undefined
  if (typeof config?.text !== 'string' || config.submit || config.rows) return false
  if (!SHARES_ROUND_TRIP.test(config.text)) return false
  // Nothing pg could refuse after the context messages are written may get this far.
  const parameters = (values ?? config.values) as unknown
  if (parameters !== undefined && parameters !== null && !Array.isArray(parameters)) return false
  const previous = typeof config.name === 'string' ? client.connection.parsedStatements[config.name] : undefined
  if (previous !== undefined && previous !== config.text) return false
  return Boolean(config.name) || Boolean((parameters as unknown[] | undefined)?.length) || !config.text.includes(';')
}

interface PgQueryHandlers {
  submit(connection: PgWireConnection): Error | null
  handleDataRow(message: unknown): void
  handleCommandComplete(message: unknown, connection: unknown): void
  handleError(error: unknown, connection: unknown): void
}

type ContextStatement = new (
  client: TenantContextPgClient, context: PendingContext, config: unknown, values: unknown
) => object

let contextStatementClass: ContextStatement | undefined

/**
 * pg's query with the context statement in front of it, in one pipeline with one Sync. The server
 * runs them in order, and an error in the first makes it skip the second: no statement can ever run
 * under the connection's previous identity. Both share one implicit transaction, so an error in the
 * second also takes the context back, and the memo is dropped. A subclass, built once, rather than
 * methods replaced on every query object.
 */
function contextStatement(): ContextStatement {
  if (contextStatementClass) return contextStatementClass
  const Query = pg.Query as unknown as new (config: unknown, values: unknown) => PgQueryHandlers
  const base = Query.prototype as PgQueryHandlers
  class StatementWithContext extends Query {
    private contextPending = true
    private observed: string | undefined
    private submitting = false
    private failedWhileSubmitting = false

    constructor(
      private readonly client: TenantContextPgClient, private readonly context: PendingContext,
      config: unknown, values: unknown
    ) {
      super(config, values)
    }

    override submit(connection: PgWireConnection): null {
      connection.stream.cork?.()
      try {
        connection.bind({ portal: '', statement: this.context.generic ? DISCLOSURE_CONTEXT : CONTEXT_STATEMENT, values: this.context.values })
        connection.execute({ portal: '' })
        this.submitting = true
        const refused = base.submit.call(this, connection)
        if (refused) this.handleError(refused, connection)
        // pg sends no Sync when it refuses a statement or cannot bind a value; without one the
        // connection would never answer.
        if (this.failedWhileSubmitting) connection.sync()
        return null
      } finally {
        this.submitting = false
        connection.stream.uncork?.()
      }
    }

    // No Describe is sent for the context statement: its row arrives first, as text, without names.
    override handleDataRow(message: { fields: Array<string | null> }): void {
      if (!this.contextPending) return base.handleDataRow.call(this, message)
      const [tenantId, userId, tenantRole, isPlatformAdmin, proof] = message.fields.slice(5)
      this.observed = [contextValue(tenantId), contextValue(userId), contextValue(tenantRole),
        isPlatformAdmin == null ? 'false' : isPlatformAdmin.trim(), proof ?? ''].join('|')
    }

    override handleCommandComplete(message: unknown, connection: unknown): void {
      if (!this.contextPending) return base.handleCommandComplete.call(this, message, connection)
      this.contextPending = false
      checkTenantContextDrift(this.client, this.context, this.observed)
    }

    override handleError(error: unknown, connection: unknown): void {
      if (this.submitting) this.failedWhileSubmitting = true
      return base.handleError.call(this, error, connection)
    }
  }
  return (contextStatementClass = StatementWithContext as unknown as ContextStatement)
}

async function queryWithContext(
  client: TenantContextPgClient,
  originalQuery: (...args: any[]) => any,
  context: PendingContext,
  args: any[]
): Promise<unknown> {
  const [query, values] = args
  const config = typeof query === 'string' ? { text: query } : query
  const settled = new Promise<unknown>((resolve, reject) => {
    const statement = new (contextStatement())(client, context, { ...config, queryMode: 'extended' }, values)
    originalQuery(statement, (error: Error | null, result: unknown) => {
      if (error) {
        forgetTenantContext(client)
        reject(error)
        return
      }
      rememberTenantContext(client, context)
      resolve(result)
    })
  })
  try {
    return await settled
  } catch (error) {
    // As pg does for its own promises: the stack leads back to the caller, not to the socket read.
    if (error instanceof Error) Error.captureStackTrace(error)
    throw error
  }
}

/**
 * G0-S1: clear privileged connections and connections with an unknown context on release.
 *
 * Runs on the pool's `release` event, which pg-pool emits before the client becomes acquirable
 * again; pg preserves per-connection query order, so the clearing statement always runs ahead of
 * whatever the next consumer sends.
 */
function resetTenantContextOnRelease(
  client: TenantContextPgClient,
  pool: pg.Pool,
  privilegedPool: boolean,
  label: string
): void {
  const originalQuery = client.__saraTenantContextOriginalQuery
  if (!originalQuery) {
    return
  }
  if (!privilegedPool && client.__saraTenantContextKey !== undefined) {
    return
  }

  // Synchronous, before anything can await: whatever becomes of the statement below, the next
  // query on this connection can no longer take the memoized short circuit.
  client.__saraTenantContextKey = undefined
  client.__saraTenantContextAppliedKey = CLEARED_CONTEXT_KEY

  recordStepTenantContextSet('clear')
  countForCaller(label, 'clears')
  Promise.resolve(
    withoutCandidatePhaseTimings(() => originalQuery({ name: CONTEXT_STATEMENT, text: TENANT_CONTEXT_SQL, values: CLEARED_CONTEXT_VALUES }))
  ).catch((error: unknown) => {
    client.__saraTenantContextKey = undefined
    if (!shuttingDownPools.has(pool)) {
      console.error('[database] Failed to clear tenant context on released client:', error)
    }
  })
}

const shuttingDownPools = new WeakSet<pg.Pool>()

function bindReadTransactionError(client: TenantContextPgClient): void {
  if (client.__saraReadWatch) return
  const detach = () => {
    client.removeListener('error', onError)
    if (client.__saraReadWatch?.onError === onError) client.__saraReadWatch = undefined
  }
  const recordDisconnect = watchReadTransactionClient(detach)
  if (!recordDisconnect) return
  const onError = (error: Error) => {
    if (client.__saraReadWatch?.onError !== onError) return
    recordDisconnect(error)
    if (client.__saraReadDisconnect) return
    client.__saraReadDisconnect = error
    // Kysely releases the client without an error argument. Force pg-pool to discard it.
    const release = client.release.bind(client)
    client.release = () => release(error)
  }
  client.__saraReadWatch = { onError, detach }
  client.on('error', onError)
}

/**
 * One statement of a client at a time, its context included. A context statement and the statement
 * that needs it can be two round trips, and the memo trusts what was applied last: a statement of
 * another identity in between would run as that other one. pg sends one query at a time anyway, so
 * this adds nothing to the wire. Kysely queues its own statements on a held connection; what gets
 * here side by side is, for instance, what a failed `Promise.all` in a transaction leaves running
 * on a connection that is already lent to the next request.
 */
function inClientOrder(client: TenantContextPgClient, send: () => Promise<any>): Promise<any> {
  const context = getDatabaseTenantContext()
  const identity = [context?.tenantId, context?.userId, context?.tenantRole].map(contextValue).join('|')
  const previous = client.__saraStatementTail
  if (previous && client.__saraStatementIdentity !== identity) {
    console.error(`[database] tenant_context_concurrent_identity ${
      JSON.stringify({ at: new Date().toISOString(), caller: readCheckoutCallerLabel() })}`)
  }
  // The next statement waits on its own promise: a second reaction on the caller's promise would
  // cut the async stack of a failed statement.
  let release!: () => void
  const tail = new Promise<void>(resolve => { release = resolve })
  client.__saraStatementTail = tail
  client.__saraStatementIdentity = identity
  // This async function keeps the caller's async context, so a waiting statement applies its own
  // identity. With nothing before it, the statement starts at once.
  return (async () => {
    try {
      if (previous) await previous
      return await send()
    } finally {
      if (client.__saraStatementTail === tail) {
        client.__saraStatementTail = undefined
        client.__saraStatementIdentity = undefined
      }
      release()
    }
  })()
}

function patchTenantContextClient(client: TenantContextPgClient): void {
  if (client.__saraTenantContextPatched) {
    return
  }

  const originalQuery = client.query.bind(client)
  client.__saraTenantContextOriginalQuery = originalQuery

  client.query = (...args: any[]) => {
    if (client.__saraPoolHold) client.__saraPoolHold.statements += 1
    bindReadTransactionError(client)
    if (client.__saraReadDisconnect) {
      // The server already ended the transaction. Preserve the cause without sending SQL.
      const callback = args.at(-1)
      if (typeof callback === 'function') { callback(client.__saraReadDisconnect); return undefined }
      return Promise.reject(client.__saraReadDisconnect)
    }
    const callback =
      typeof args[args.length - 1] === 'function' ? (args.pop() as PgQueryCallback) : undefined

    const text = typeof args[0] === 'string' ? args[0] : args[0]?.text
    const endsTransactionState = typeof text === 'string' && /^\s*(?:COMMIT|END|ROLLBACK|ABORT)\b/i.test(text)
    // ROLLBACK must also work in an aborted transaction: set_config would itself
    // fail with 25P02 there. Control statements read no tenant rows; their next
    // data query re-establishes all four GUCs after the boundary below.
    // `await`, not `then`: a failed statement's stack then still names the caller.
    const send = async (): Promise<any> => {
      const context = endsTransactionState ? undefined : pendingTenantContext(client)
      const planned = withNamedPlan(args)
      if (context && planned !== args && planned[0].name.startsWith('chat_disclosure_rows_v1_')) context.generic = true
      if (context && !canShareRoundTrip(client, planned[0], planned[1], context.generic)) {
        await applyTenantContext(client, originalQuery, context)
        // The setting for the kept plan ends with its own round trip. Now that the context statement is known here, it goes
        // with the statement. Otherwise the first use of a connection would make a plan that nobody keeps.
        if (!context.generic || !canShareRoundTrip(client, planned[0], planned[1], true)) return await originalQuery(...planned)
      }
      // The wrapper below `originalQuery` reads the calling context, so send in a microtask.
      await undefined
      return context
        ? await queryWithContext(client, originalQuery, context, planned)
        : await originalQuery(...planned)
    }
    let runQuery = inClientOrder(client, send)
    if (endsTransactionState) {
      // Session GUCs survive a successful COMMIT (including END). An aborted COMMIT reports
      // ROLLBACK instead; every other boundary/result/error must invalidate the memo because
      // Postgres may have restored an older identity. Release clearing remains independent.
      runQuery = runQuery.then((result) => {
        if (result?.command !== 'COMMIT') forgetTenantContext(client)
        return result
      }, (error) => {
        forgetTenantContext(client)
        throw error
      })
    }

    const readWatch = client.__saraReadWatch
    if (readWatch) {
      runQuery = runQuery.catch((error) => {
        // pg routes the server error to the active query when there is one, otherwise
        // to the client's error event. A later socket error can lack the SQLSTATE.
        if (isPostgresTransactionTimeout(error) || error?.severity === 'FATAL') readWatch.onError(error)
        throw error
      })
    }

    if (callback) {
      runQuery.then(
        (result) => callback(null, result),
        (error) => callback(error)
      )
      return undefined
    }

    return runQuery
  }

  client.__saraTenantContextPatched = true
}

function readCheckoutCallerLabel(): string {
  const previousLimit = Error.stackTraceLimit
  let stack: string | undefined
  try {
    Error.stackTraceLimit = 50
    stack = new Error().stack
  } finally {
    Error.stackTraceLimit = previousLimit
  }
  for (const frame of stack?.split('\n').slice(1) ?? []) {
    const caller = frame.match(/(?:^|[\s(/])(apps\/core\/src\/(?!config\/)[^:]+:\d+):\d+\)?$/)
    if (caller) return `job:${caller[1]}`
  }
  return 'job:ohne-aufrufer'
}

/**
 * Routine checkout diagnostics repeat several times per request, so they are opt-in through the
 * existing `LOG_LEVEL` verbosity (default `info` in `config/env-loader.ts`). Read `process.env`
 * directly because this module is imported by operator scripts that must not trigger validated
 * environment loading. The long-hold warning below stays unconditional.
 */
function poolCheckoutDiagnosticEnabled(): boolean {
  return process.env.LOG_LEVEL === 'debug' || process.env.LOG_LEVEL === 'trace'
}

/**
 * Single entry point: every pool that carries request-scoped tenant context must be hardened
 * here, so the two barriers are never installed by halves.
 */
export function installTenantContextPoolHardening(pool: pg.Pool, options: TenantContextPoolOptions = {}): void {
  const poolName = options.privilegedPool === true ? 'sara_platform_admin' : 'sara_app'
  const holders = new Set<TenantContextPgClient>()
  let pressureTimer: ReturnType<typeof setInterval> | undefined
  let lastPressureLog = 0
  const reportPressure = () => {
    if (pool.waitingCount === 0 || pool.idleCount > 0) {
      if (pressureTimer) clearInterval(pressureTimer)
      pressureTimer = undefined
      return
    }
    const now = Date.now()
    if (now - lastPressureLog < 5000) return
    lastPressureLog = now
    const pressureHolders = [...holders]
      .map((client) => {
        const hold = client.__saraPoolHold!
        return {
          label: hold.label,
          hold_ms: now - hold.started,
          statements: hold.statements,
          traffic_class: hold.traffic.trafficClass,
          chat_turn_id: hold.traffic.chatTurnId,
        }
      })
      .sort((a, b) => b.hold_ms - a.hold_ms)
    console.warn('[database] pool_pressure', {
      pool: poolName,
      max: pool.options.max,
      totalCount: pool.totalCount,
      idleCount: pool.idleCount,
      waitingCount: pool.waitingCount,
      holders: pressureHolders,
    })
  }
  const originalConnect = pool.connect.bind(pool)
  pool.connect = ((...args: any[]) => {
    const measurement = memoryPassPoolHolds.getStore()
    const scopeLabel = readDbStatementLabel()
    const label = scopeLabel === 'unknown' ? readCheckoutCallerLabel() : scopeLabel
    // pg may resolve a queued checkout in the context of a different releaser.
    const traffic = getDatabaseTrafficContext()
    const assignHolder = (client: TenantContextPgClient | undefined) => {
      if (client?.__saraPoolHold) {
        client.__saraPoolHold.label = label
        client.__saraPoolHold.traffic = traffic
        if (measurement && !client.__saraPoolHold.memoryPassHold) {
          const interval = { startedAtMs: client.__saraPoolHold.started }
          measurement.intervals.push(interval)
          client.__saraPoolHold.memoryPassHold = interval
        }
        countForCaller(label, 'checkouts')
      }
    }
    if (typeof args[0] === 'function') {
      const callback = args[0]
      args[0] = (error: Error | undefined, client: TenantContextPgClient | undefined, release: unknown) => {
        assignHolder(client)
        callback(error, client, release)
      }
    }
    takeConnectionWithPlan((pool as unknown as { _idle?: Parameters<typeof takeConnectionWithPlan>[0] })._idle)
    const result = (originalConnect as (...args: any[]) => any)(...args)
    if (pool.waitingCount > 0 && pool.idleCount === 0 && !pressureTimer) {
      // Ignore queues that drain immediately; report only sustained pressure.
      pressureTimer = setTimeout(function checkPressure() {
        pressureTimer = undefined
        if (pool.waitingCount > 0 && pool.idleCount === 0) {
          reportPressure()
          pressureTimer = setInterval(reportPressure, 5000)
          pressureTimer.unref()
        }
      }, 1000)
      pressureTimer.unref()
    }
    return result && typeof result.then === 'function'
      ? result.then((client: TenantContextPgClient) => { assignHolder(client); return client })
      : (assignHolder(result as TenantContextPgClient | undefined), result)
  }) as pg.Pool['connect']
  pool.on('connect', (client) => patchTenantContextClient(client as unknown as TenantContextPgClient))
  pool.on('acquire', (rawClient) => {
    const client = rawClient as unknown as TenantContextPgClient
    // Every checkout verifies the session GUCs once, even when the memo already
    // holds the expected key from an earlier checkout of this connection.
    client.__saraTenantContextVerified = false
    client.__saraPoolHold = { started: Date.now(), statements: 0, label: 'unknown', traffic: getDatabaseTrafficContext() }
    holders.add(client)
  })
  pool.on('release', (_error, client) => {
    const tracked = client as unknown as TenantContextPgClient
    tracked.__saraTenantContextVerified = false
    const hold = tracked.__saraPoolHold
    if (hold?.memoryPassHold) hold.memoryPassHold.releasedAtMs = Date.now()
    holders.delete(tracked)
    tracked.__saraPoolHold = undefined
    if (hold && poolCheckoutDiagnosticEnabled()) console.info('[database] pool_checkout', JSON.stringify({
      pool: poolName, label: hold.label, hold_ms: Date.now() - hold.started,
      waitingCount: pool.waitingCount, statements: hold.statements,
    }))
    if (hold && Date.now() - hold.started > 2000) {
      console.warn('[database] pool_hold', {
        pool: poolName,
        max: pool.options.max,
        label: hold.label,
        hold_ms: Date.now() - hold.started,
        statements: hold.statements,
      })
    }
    tracked.__saraReadWatch?.detach()
    if (tracked.__saraReadDisconnect) {
      tracked.__saraReadDisconnect = undefined
      return
    }
    resetTenantContextOnRelease(tracked, pool, options.privilegedPool === true, hold?.label ?? 'unknown')
  })

  // A clearing statement issued just before shutdown loses its connection and reports failure.
  // Knowing the pool is ending keeps every process teardown from logging an alarm that is not
  // one — a connection being destroyed carries nothing into a later request.
  const originalEnd = pool.end.bind(pool)
  pool.end = ((...args: Parameters<pg.Pool['end']>) => {
    shuttingDownPools.add(pool)
    if (pressureTimer) clearInterval(pressureTimer)
    return originalEnd(...args)
  }) as pg.Pool['end']
}
