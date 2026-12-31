/**
 * Per-span SQL statement counter.
 *
 * `pg_stat_statements` has no timestamps, so it can count the statements a chat
 * turn issues but cannot say which of them belong to worker setup and which to
 * the agent loop. Every historical "setup issues N statements" figure is
 * therefore unfalsifiable from the database alone: a later whole-turn count
 * cannot be compared against it without merging two different spans.
 *
 * This module closes that gap in code. A Kysely plugin counts each statement the
 * shared `Kysely` instance executes and attributes it to the phase the current
 * async context is in. The phase boundary is not hand-placed: the counter itself
 * recognises the `INSERT INTO agent_session_run` that stamps `started_at`, which
 * is exactly where the measured setup span (worker active -> run started) ends.
 * Nothing in the agent loop has to cooperate, and the boundary cannot drift away
 * from the definition the latency figure uses.
 *
 * Cost when unused is one `AsyncLocalStorage.getStore()` per statement: the
 * plugin returns immediately unless a caller opened a measurement scope.
 *
 * Limits of the phase/shape reports (the HTTP wire count is separate below):
 * - Only statements issued through the instrumented `Kysely` instance are seen.
 *   Statements issued straight on a `pg` pool/client (for example the tenant
 *   context `SET LOCAL`s) are not.
 * - Counting happens at query-compile time, once per execution attempt. A query
 *   that is compiled and never executed would still be counted; Kysely compiles
 *   on execute, so in practice these coincide.
 * - A nested scope also counts in every outer scope, for wire calls and for phases and shapes.
 *
 * HTTP requests and workers reuse this async scope, counting actual calls on shared pg
 * clients, including tenant-context setup/reset and failed attempts. Nested phase scopes
 * pass wire counts to their parent request. A call containing several SQL statements is
 * one client call. Chat also classifies wire calls using AST labels or a closed set of
 * raw operation names and source sites, without logging SQL or parameters.
 */

import { AsyncLocalStorage } from 'node:async_hooks'
import type {
  KyselyPlugin,
  PluginTransformQueryArgs,
  PluginTransformResultArgs,
  QueryResult,
  RootOperationNode,
  UnknownRow,
} from 'kysely'

import { isLogolyticsCapturing } from '../observability/logolytics'

export const DEFAULT_REQUEST_STATEMENT_WARN_THRESHOLD = 60

/**
 * `setup` is everything from the moment the measurement scope opens until the
 * agent run row is inserted; `run` is everything after it. A scope that never
 * sees that insert (an ingress request, a non-agent job) reports all of its
 * statements as `setup` and `boundary_observed: false` — read that as "one
 * undivided span", not as "setup was huge".
 */
export type DbStatementPhase = 'setup' | 'run'

const PHASES: readonly DbStatementPhase[] = ['setup', 'run']

/** The table whose INSERT stamps `agent_session_run.started_at`. */
const RUN_START_TABLE = 'agent_session_run'

export interface DbStatementShapeCount {
  shape: string
  calls: number
}

export interface DbStatementPhaseReport {
  total: number
  shapes: DbStatementShapeCount[]
}

export interface DbStatementCounterSnapshot {
  wire: number
  total: number
  shapes_total: number
  shapes: DbStatementShapeCount[]
  boundaryObserved: boolean
  setup: DbStatementPhaseReport
  run: DbStatementPhaseReport
  wireShapes?: {
    peak_active: number
    shapes: DbWireShapeReport[]
  }
}

interface DbWireShapeReport extends DbStatementShapeCount {
  elapsed_ms: number
  peak_active: number
  pending: number
  first_site: string
  first_query_site: string
  sites: Record<string, number>
}

interface DbWireShapeMeasurement extends Omit<DbWireShapeReport, 'sites'> {
  sites: Map<string, number>
}

interface DbWireShapeState {
  active: number
  peak: number
  shapes: Map<string, DbWireShapeMeasurement>
}

export interface DbWireQueryOrigin {
  sql: string
  shape: string
  site: string
  querySite: string
}

interface CounterState {
  wireQueries: number
  label: string
  wireParent?: CounterState
  wireShapes?: DbWireShapeState
  phase: DbStatementPhase
  boundaryObserved: boolean
  counts: Map<DbStatementPhase, Map<string, number>>
}

const storage = new AsyncLocalStorage<CounterState>()

function newState(label?: string, includeWireShapes = false): CounterState {
  return {
    wireQueries: 0,
    label: label ?? storage.getStore()?.label ?? 'unknown',
    wireParent: storage.getStore(),
    ...(includeWireShapes ? { wireShapes: { active: 0, peak: 0, shapes: new Map() } } : {}),
    phase: 'setup',
    boundaryObserved: false,
    counts: new Map(PHASES.map((phase) => [phase, new Map<string, number>()])),
  }
}

/** Callback scope for HTTP; reuses the worker's existing async statement scope. */
export function createDbStatementCounterScope(label?: string) {
  const state = newState(label)
  return {
    run<T>(fn: () => T): T { return storage.run(state, fn) },
    wireQueries(): number { return state.wireQueries },
    snapshot(): DbStatementCounterSnapshot { return snapshotOf(state) },
  }
}

export function readDbStatementLabel(): string {
  return storage.getStore()?.label ?? 'unknown'
}

/**
 * Capture source metadata only. Never return the stack, SQL, or query parameter values. A stack of
 * fifty frames costs about 0.2 ms on the main thread, so only a running capture pays for it.
 */
function databaseCallerSites(): { site: string; querySite: string } {
  if (!isLogolyticsCapturing()) return { site: 'unknown', querySite: 'unknown' }
  // Kysely's own frames fill Node's ten before the first application frame.
  const previousLimit = Error.stackTraceLimit
  Error.stackTraceLimit = 50
  const stack = new Error().stack
  Error.stackTraceLimit = previousLimit
  return callerSitesOf(stack ?? '')
}

export function callerSitesOf(stack: string): { site: string; querySite: string } {
  let querySite = 'unknown'
  for (const line of stack.split('\n')) {
    const match = /\/(apps\/core\/src\/[a-zA-Z0-9_./\[\]-]+\.[cm]?[jt]sx?):(\d+):\d+/.exec(line)
    if (!match) {
      // A release runs one bundle per process: the function name and the bundle line name the place.
      const bundled = /^\s*at (?:async )?(?:new )?([\w$.]+) \([^()]*\/(apps\/core\/dist\/[\w./-]+\.js):(\d+):\d+\)/.exec(line)
      if (!bundled) continue
      const [, name, file, row] = bundled
      if (/^(?:databaseCallerSites|dbWireQueryOrigin|describeWireCall|recordDbWireQuery|_?ScopedQueryExecutor\d*\.|_?RequestConnectionProvider\d*\.)/.test(name!)) continue
      const location = `${file}:${row} ${name}`
      return { site: location, querySite: querySite === 'unknown' ? location : querySite }
    }
    const [, file, row] = match
    if (!file || /^apps\/core\/src\/config\/(?:db-statement-counter|database-|tenant-context)/.test(file) ||
        file.endsWith('/observability/logolytics.ts')) continue
    const location = `${file}:${row}`
    if (querySite === 'unknown') querySite = location
    if (!file.startsWith('apps/core/src/db/')) return { site: location, querySite }
  }
  return { site: 'unknown', querySite }
}

function wireShapeState(): DbWireShapeState | undefined {
  for (let state = storage.getStore(); state; state = state.wireParent) {
    if (state.wireShapes) return state.wireShapes
  }
  return undefined
}

export function dbWireQueryOrigin(sql: string, node: RootOperationNode | undefined): DbWireQueryOrigin | undefined {
  if (!wireShapeState()) return undefined
  // Legacy executeQuery callers supply SQL and parameters without a Kysely node.
  const shape = node ? describeStatementShape(node) : 'raw'
  return { sql, shape, ...databaseCallerSites() }
}

function describeWireCall(query: unknown, origin?: DbWireQueryOrigin): Omit<DbWireQueryOrigin, 'sql'> {
  const config = typeof query === 'object' && query !== null ? query as { name?: unknown; text?: unknown } : undefined
  const sql = typeof query === 'string' ? query : config?.text
  const callers = origin ?? databaseCallerSites()
  const { site, querySite } = callers
  if (config?.name === 'sara_tenant_context_v1') return { shape: 'tenant_context', site, querySite }
  const exactOrigin = origin && origin.sql === sql ? origin : undefined
  if (exactOrigin && exactOrigin.shape !== 'raw') return { shape: exactOrigin.shape, site, querySite }

  // Distinguish application raw forms by their source line. Driver-only traffic, including
  // transaction control, has its own closed operation labels and no fabricated source line.
  const operation = typeof sql === 'string'
    ? /^\s*(select|with|insert|update|delete|merge|begin|start|commit|rollback|savepoint|release|set|reset|show|notify|listen|unlisten|explain)\b/i.exec(sql)?.[1]?.toLowerCase()
    : undefined
  const source = exactOrigin && querySite !== 'unknown' ? `@${querySite}` : ''
  return { shape: `raw:${operation ?? 'unclassified'}${source}`, site, querySite }
}

/** Shared pg execution boundary, including tenant context setup/reset queries. */
export function recordDbWireQuery(query?: unknown, origin?: DbWireQueryOrigin): (() => void) | null {
  let detail: DbWireShapeState | undefined
  for (let state = storage.getStore(); state; state = state.wireParent) {
    state.wireQueries += 1
    detail ??= state.wireShapes
  }
  if (!detail) return null

  const { shape, site, querySite } = describeWireCall(query, origin)
  let entry = detail.shapes.get(shape)
  if (!entry) {
    entry = {
      shape, calls: 0, elapsed_ms: 0, pending: 0, peak_active: 0,
      first_site: site, first_query_site: querySite, sites: new Map(),
    }
    detail.shapes.set(shape, entry)
  }
  entry.sites.set(site, (entry.sites.get(site) ?? 0) + 1)
  entry.calls += 1
  entry.peak_active = Math.max(entry.peak_active, ++entry.pending)
  detail.peak = Math.max(detail.peak, ++detail.active)
  const started = performance.now()
  const run = detail
  const measuredShape = entry
  let settled = false
  return () => {
    if (settled) return
    settled = true
    measuredShape.elapsed_ms += performance.now() - started
    measuredShape.pending -= 1
    run.active -= 1
  }
}

function identifierName(value: unknown): string | null {
  if (!value || typeof value !== 'object') return null
  const node = value as { kind?: unknown; name?: unknown; identifier?: unknown; table?: unknown }
  if (node.kind === 'IdentifierNode' && typeof node.name === 'string') return node.name
  // SchemableIdentifierNode wraps an IdentifierNode; TableNode wraps that again.
  return identifierName(node.identifier) ?? identifierName(node.table)
}

function collectTableNames(value: unknown, into: string[]): void {
  if (!value || typeof value !== 'object' || into.length >= 4) return
  if (Array.isArray(value)) {
    for (const item of value) collectTableNames(item, into)
    return
  }
  const node = value as { kind?: unknown }
  if (node.kind === 'TableNode') {
    const name = identifierName(node)
    if (name && !into.includes(name)) into.push(name)
    return
  }
  if (node.kind === 'AliasNode') {
    collectTableNames((node as { node?: unknown }).node, into)
  }
}

/**
 * A stable, cheap label for a statement: its operation kind plus the tables it
 * names at the top level. Deliberately coarse — this instrument answers "how
 * many round trips, and to which tables", not "which plan did Postgres pick".
 */
export function describeStatementShape(node: RootOperationNode): string {
  const kind =
    typeof (node as { kind?: unknown }).kind === 'string'
      ? (node as { kind: string }).kind
      : 'UnknownNode'
  const operation = kind
    .replace(/QueryNode$/, '')
    .replace(/Node$/, '')
    .toLowerCase()
  const tables: string[] = []
  const candidate = node as {
    from?: { froms?: unknown }
    into?: unknown
    table?: unknown
  }
  collectTableNames(candidate.from?.froms, tables)
  collectTableNames(candidate.into, tables)
  collectTableNames(candidate.table, tables)
  return tables.length > 0 ? `${operation}:${tables.join(',')}` : operation
}

function isRunStartInsert(node: RootOperationNode): boolean {
  if ((node as { kind?: unknown }).kind !== 'InsertQueryNode') return false
  const tables: string[] = []
  collectTableNames((node as { into?: unknown }).into, tables)
  return tables.includes(RUN_START_TABLE)
}

function report(counts: Map<string, number>): DbStatementPhaseReport {
  let total = 0
  const shapes: DbStatementShapeCount[] = []
  for (const [shape, calls] of counts) {
    total += calls
    shapes.push({ shape, calls })
  }
  shapes.sort((left, right) => right.calls - left.calls || left.shape.localeCompare(right.shape))
  return { total, shapes }
}

function snapshotOf(state: CounterState): DbStatementCounterSnapshot {
  const setup = report(state.counts.get('setup') as Map<string, number>)
  const run = report(state.counts.get('run') as Map<string, number>)
  const counts = new Map<string, number>()
  for (const entry of [...setup.shapes, ...run.shapes]) {
    counts.set(entry.shape, (counts.get(entry.shape) ?? 0) + entry.calls)
  }
  const { shapes } = report(counts)
  return {
    wire: state.wireQueries,
    shapes_total: shapes.length,
    shapes,
    total: setup.total + run.total,
    boundaryObserved: state.boundaryObserved,
    setup,
    run,
    ...(state.wireShapes ? {
      wireShapes: {
        peak_active: state.wireShapes.peak,
        shapes: [...state.wireShapes.shapes.values()]
          .sort((left, right) => right.calls - left.calls || left.shape.localeCompare(right.shape))
          .map(({ sites, ...shape }) => ({ ...shape, elapsed_ms: Math.round(shape.elapsed_ms), sites: Object.fromEntries(sites) })),
      },
    } : {}),
  }
}

/**
 * Counts every statement executed inside an open measurement scope and flips the
 * scope from `setup` to `run` when it sees the agent run row being inserted. The
 * boundary statement itself is attributed to `setup`, because it is the
 * statement that writes `started_at`.
 */
export const dbStatementCounterPlugin: KyselyPlugin = {
  transformQuery(args: PluginTransformQueryArgs): RootOperationNode {
    const shape = storage.getStore() && describeStatementShape(args.node)
    if (!shape) return args.node
    for (let state = storage.getStore(); state; state = state.wireParent) {
      const phaseCounts = state.counts.get(state.phase) as Map<string, number>
      phaseCounts.set(shape, (phaseCounts.get(shape) ?? 0) + 1)
      if (!state.boundaryObserved && isRunStartInsert(args.node)) {
        state.boundaryObserved = true
        state.phase = 'run'
      }
    }
    return args.node
  },
  async transformResult(args: PluginTransformResultArgs): Promise<QueryResult<UnknownRow>> {
    return args.result
  },
}

/**
 * Opens a measurement scope around `fn` and returns both its value and the
 * statement counts. Intended for tests, where a throw should fail the test
 * rather than be reported; use {@link withDbStatementCounter} in product code,
 * which reports on both paths.
 */
export async function measureDbStatements<T>(
  fn: () => Promise<T>
): Promise<{ value: T; snapshot: DbStatementCounterSnapshot }> {
  const state = newState()
  const value = await storage.run(state, fn)
  return { value, snapshot: snapshotOf(state) }
}

/**
 * Opens a measurement scope around `fn` and hands the counts to `onSnapshot`
 * whether `fn` returns or throws. A failed job's counts are the interesting ones
 * often enough that losing them on the error path would be a hole in the
 * instrument.
 */
export async function withDbStatementCounter<T>(
  fn: () => Promise<T>,
  onSnapshot: (snapshot: DbStatementCounterSnapshot) => void,
  label?: string,
  includeWireShapes = false
): Promise<T> {
  const state = newState(label, includeWireShapes)
  try {
    return await storage.run(state, fn)
  } finally {
    try {
      onSnapshot(snapshotOf(state))
    } catch {
      // An instrument must never be able to fail the thing it measures.
    }
  }
}

/**
 * The counts accumulated so far in the enclosing scope, or `null` outside one.
 */
export function readDbStatementCounter(): DbStatementCounterSnapshot | null {
  const state = storage.getStore()
  return state ? snapshotOf(state) : null
}

/**
 * Whether workers should write their per-span statement counts to the run log.
 * On by default — the count is the only place the setup/loop split is visible —
 * and switched off with `SARA_DB_STATEMENT_COUNTER=0` if a log consumer needs
 * the line gone.
 */
export function isDbStatementCounterLoggingEnabled(): boolean {
  return (process.env.SARA_DB_STATEMENT_COUNTER ?? '1').trim() !== '0'
}

/**
 * Retains the legacy summary line. Detailed Chat snapshots also emit a machine-readable
 * second line with every observed wire and compiled statement shape.
 */
export function formatDbStatementSnapshot(
  snapshot: DbStatementCounterSnapshot,
  topShapes = 10
): string {
  const top = snapshot.shapes
    .slice(0, topShapes)
    .map((entry) => `${entry.shape}=${entry.calls}`)
    .join(' ')
  const summary = [
    `statements wire=${snapshot.wire}`,
    `total=${snapshot.total}`,
    `shapes_total=${snapshot.shapes_total}`,
    `setup=${snapshot.setup.total}`,
    `run=${snapshot.run.total}`,
    `boundary=${snapshot.boundaryObserved ? 'observed' : 'not_observed'}`,
    `top[${top}]`,
    ...(snapshot.shapes_total > topShapes
      ? [`+${snapshot.shapes_total - topShapes} weitere`]
      : []),
  ].join(' ')
  if (!snapshot.wireShapes) return summary
  return `${summary}\nstatements shapes=${JSON.stringify({
    ...snapshot.wireShapes, compiled_shapes: snapshot.shapes,
  })}`
}
