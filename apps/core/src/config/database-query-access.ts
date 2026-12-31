import { AsyncLocalStorage } from 'node:async_hooks'
import { dbWireQueryOrigin, type DbWireQueryOrigin } from './db-statement-counter'
import { beginStepWriteStatementMeasurement, currentStepDatabaseScopeProducer, hasStepWriteStatementMeasurement,
  recordStepDatabaseAuditedRead } from '../ai-employees/canonical/runtime/stepTimings'
import type {
  AccessMode, CompiledQuery, ConnectionBuilder, ConnectionProvider, DatabaseConnection, IsolationLevel,
  Kysely, KyselyPlugin, QueryExecutor, QueryId, QueryResult, RootOperationNode, Transaction, TransactionBuilder,
} from 'kysely'

import { isLogolyticsCapturing } from '../observability/logolytics'

// Scope only the execution, never transformQuery/compileQuery: compilation can
// precede execution or happen in a sibling branch. Unknown SQL is exclusive.
export type DatabaseCallClass = 'read_select' | 'audited_read' | 'schema_probe' | 'write_statement'
  | 'opaque_select' | 'opaque_sql' | 'reservation' | 'cursor' | 'read_transaction' | 'read_reservation'
type Access = { readOnly: boolean; kind: DatabaseCallClass; wireOrigin?: DbWireQueryOrigin }
const queryAccess = new AsyncLocalStorage<Access>()
type ReadTransactionCheckout = {
  connection?: DatabaseConnection
  disconnect?: Error
  detach?: () => void
  finished?: boolean
}
const readReservations = new AsyncLocalStorage<{
  kind: 'read_transaction' | 'read_reservation'
  claimed: boolean
  checkout?: ReadTransactionCheckout
}>()
export function isReadOnlyDatabaseConsumer(): boolean { return queryAccess.getStore()?.readOnly === true }
export function currentDbWireQueryOrigin(): DbWireQueryOrigin | undefined { return queryAccess.getStore()?.wireOrigin }
export function currentDatabaseCallClass(): DatabaseCallClass { return queryAccess.getStore()?.kind ?? 'reservation' }
// An audited producer may identify its exact compiled SELECT, including raw SQL.
// The declaration never spreads to sibling queries or a transaction reservation.
const auditedReads = new WeakSet<object>()

/** Declare the reservation before Kysely acquires a connection and sends BEGIN. */
export function withDatabaseTransactionReservations<DB>(db: Kysely<DB>): Kysely<DB> {
  return new Proxy(db, {
    get(target, property) {
      switch (property) {
        case 'transaction': return () => withTransactionReservation(target.transaction())
        case 'withPlugin': return (plugin: KyselyPlugin) => withDatabaseTransactionReservations(target.withPlugin(plugin))
        case 'withoutPlugins': return () => withDatabaseTransactionReservations(target.withoutPlugins())
        case 'withSchema': return (schema: string) => withDatabaseTransactionReservations(target.withSchema(schema))
        case 'withTables': return () => withDatabaseTransactionReservations(target.withTables())
        // The getter returns a callable module with properties such as countAll.
        case 'fn': return target.fn
        default: {
          const value = Reflect.get(target, property, target)
          return typeof value === 'function' && property !== 'constructor' ? value.bind(target) : value
        }
      }
    },
  })
}

function withTransactionReservation<DB>(builder: TransactionBuilder<DB>, accessMode?: AccessMode): TransactionBuilder<DB> {
  return new Proxy(builder, {
    get(target, property) {
      switch (property) {
        case 'setAccessMode': return (mode: AccessMode) => withTransactionReservation(target.setAccessMode(mode), mode)
        case 'setIsolationLevel': return (level: IsolationLevel) => withTransactionReservation(target.setIsolationLevel(level), accessMode)
        case 'execute': return <R>(work: (transaction: Transaction<DB>) => Promise<R>) => {
          const execute = accessMode === 'read only'
            ? () => target.execute(work).catch((error: unknown) => { reportReadOnlyViolation(error); throw error })
            : () => target.execute(work)
          const reservation = readReservations.getStore()
          // Reuse the helper's unclaimed reservation so it keeps the original checkout and timeout watch.
          if (accessMode !== 'read only' || reservation?.claimed === false) return execute()
          return readReservations.run({ kind: 'read_transaction', claimed: false }, execute)
        }
        default: {
          const value = Reflect.get(target, property, target)
          return typeof value === 'function' && property !== 'constructor' ? value.bind(target) : value
        }
      }
    },
  })
}

/**
 * A write or a row lock inside a declared read is a defect in that read. Its reader still fails; this
 * line names the cause for the operator, because a caller may turn the failure into "unavailable".
 * There is no fallback to a writable transaction.
 */
function reportReadOnlyViolation(error: unknown): void {
  if (!(error instanceof Error) || (error as { code?: unknown }).code !== '25006') return
  console.error('[Database] A read only transaction tried to write', {
    event: 'database.read_only_transaction_write', code: '25006', phase: currentStepDatabaseScopeProducer(), message: error.message })
}

/** Reviewed source sites, not SQL text, user input, or an inherited read permit. */
export type AuditedDatabaseReadSite =
  | 'chat.transcript.messages'
  | 'chat.files.history'
  | 'chat.files.assets'
  | 'chat.source_snapshot.assets'
  | 'chat.capabilities.schema'
  | 'chat.capabilities.write_schema'

/** Only reviewed, side-effect-free SELECT call sites may use this declaration. */
export async function executeReadOnlyDatabaseQuery<R>(
  executor: Pick<QueryExecutor, 'executeQuery'>,
  query: CompiledQuery<R>,
  site?: AuditedDatabaseReadSite
): Promise<QueryResult<R>> {
  if (site) recordStepDatabaseAuditedRead(site)
  auditedReads.add(query)
  try { return await executor.executeQuery(query) }
  finally { auditedReads.delete(query) }
}

/** The callback receives a server-enforced READ ONLY transaction, never a write-capable lease. */
export async function executeReadOnlyDatabaseTransaction<DB, R>(
  db: Kysely<DB>,
  work: (transaction: Transaction<DB>) => Promise<R>,
  isolationLevel: IsolationLevel,
  options?: { watchForTransactionTimeout: boolean },
): Promise<R> {
  const checkout: ReadTransactionCheckout | undefined = options?.watchForTransactionTimeout ? {} : undefined
  try {
    return await readReservations.run({ kind: 'read_transaction', claimed: false, checkout }, () =>
      db.transaction().setIsolationLevel(isolationLevel).setAccessMode('read only').execute(work))
  } catch (error) {
    // Kysely's rollback can fail on the closed client and replace its original error.
    throw checkout?.disconnect ?? error
  } finally {
    if (checkout) {
      checkout.finished = true
      checkout.detach?.()
    }
  }
}

/**
 * Read inside the caller's transaction when it hands one over, otherwise in an own one.
 *
 * Kysely refuses a transaction on a transaction handle. A source check that runs as part of a write
 * must therefore join: a second connection would not see the caller's rows, and its answer would
 * not commit or roll back with them. With `owned` false the caller's isolation and transaction-local
 * settings stay in force, so the work must not set its own statement timeout or plan mode.
 */
export function readInDatabaseTransaction<DB, R>(
  db: Kysely<DB>,
  work: (transaction: Transaction<DB>, owned: boolean) => Promise<R>,
  isolationLevel: IsolationLevel,
): Promise<R> {
  return db.isTransaction
    ? work(db as Transaction<DB>, false)
    : executeReadOnlyDatabaseTransaction(db, transaction => work(transaction, true), isolationLevel)
}

/** Bind once, on the pinned client's first query (BEGIN). Pool acquisition may run in another reader's context. */
export function watchReadTransactionClient(detach: () => void): ((error: Error) => void) | undefined {
  const checkout = readReservations.getStore()?.checkout
  if (!checkout || checkout.finished || checkout.detach) return undefined
  checkout.detach = detach
  return error => { checkout.disconnect ??= error }
}

export function isDisconnectedReadTransactionConnection(connection: DatabaseConnection): boolean {
  const checkout = readReservations.getStore()?.checkout
  return checkout !== undefined && checkout.connection === connection && checkout.disconnect !== undefined
}

export function isPostgresTransactionTimeout(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === '25P04'
}

/** Preserve the measured reservation boundary for one classified, exact SELECT. */
export function executeReadOnlyReservedDatabaseQuery<R>(
  connection: Pick<ConnectionBuilder<any>, 'execute'>,
  query: CompiledQuery<R>,
  hooks: { onReserved: () => void; onQuerySettled: () => void }
): Promise<QueryResult<R>> {
  const execute = () => connection.execute(async db => {
    hooks.onReserved()
    try { return await db.executeQuery(query) }
    finally { hooks.onQuerySettled() }
  })
  // Unknown SQL retains its existing exclusive reservation, without retry or denial.
  return isReadOnlyDatabaseQuery(query)
    ? readReservations.run({ kind: 'read_reservation', claimed: false }, execute)
    : execute()
}

const readNodes = new Set([
  'SelectQueryNode', 'AliasNode', 'AndNode', 'OrNode', 'ParensNode', 'FromNode',
  'TableNode', 'SchemableIdentifierNode', 'IdentifierNode', 'SelectionNode',
  'SelectAllNode', 'ReferenceNode', 'ColumnNode', 'WhereNode', 'HavingNode',
  'JoinNode', 'OnNode', 'OrderByNode', 'OrderByItemNode', 'GroupByNode',
  'GroupByItemNode', 'LimitNode', 'OffsetNode', 'ValueNode', 'ValueListNode',
  'PrimitiveValueListNode', 'BinaryOperationNode', 'UnaryOperationNode',
  'OperatorNode', 'FunctionNode', 'AggregateFunctionNode', 'OverNode',
  'PartitionByNode', 'PartitionByItemNode', 'SetOperationNode', 'WithNode',
  'CommonTableExpressionNode', 'CommonTableExpressionNameNode',
  'SelectModifierNode', 'CaseNode', 'WhenNode', 'TupleNode', 'ListNode', 'CastNode',
])
const readFunctions = new Set([
  'count', 'sum', 'avg', 'min', 'max', 'coalesce', 'nullif', 'greatest', 'least',
  'lower', 'upper', 'length', 'char_length', 'trim', 'concat', 'concat_ws',
  'json_agg', 'jsonb_agg', 'json_build_array', 'array_agg', 'string_agg', 'bool_and', 'bool_or',
  'row_number', 'rank', 'dense_rank',
])
const readOperators = new Set([
  '=', '!=', '<>', '<', '<=', '>', '>=', 'in', 'not in', 'is', 'is not', 'is not distinct from',
  'like', 'not like', 'ilike', 'not ilike', 'between', 'not between',
  'exists', 'not exists', 'not', '+', '-', '*', '/', '%', '||',
])

function isReadNode(value: unknown): boolean {
  if (Array.isArray(value)) return value.every(isReadNode)
  if (!value || typeof value !== 'object') return true
  const node = value as Record<string, unknown>
  if (typeof node.kind !== 'string' || !readNodes.has(node.kind)) return false
  // Parameter values and identifiers are data, not embedded SQL operation nodes.
  if (['ValueNode', 'PrimitiveValueListNode', 'IdentifierNode'].includes(node.kind)) return true
  if (node.kind === 'SelectQueryNode' && node.into) return false
  if (node.kind === 'SelectModifierNode' && node.modifier !== 'Distinct') return false
  if (node.kind === 'OperatorNode' && !readOperators.has(String(node.operator))) return false
  if (['FunctionNode', 'AggregateFunctionNode'].includes(node.kind)
      && !readFunctions.has(String(node.func))) return false
  if (node.kind === 'CastNode') {
    // The pager casts to text. Kysely also accepts raw SQL as a cast target.
    const target = node.dataType as { kind?: string; dataType?: string } | undefined
    return target?.kind === 'DataTypeNode' && target.dataType === 'text' && isReadNode(node.expression)
  }
  if (node.kind === 'OrderByItemNode') {
    return Object.entries(node).every(([key, child]) => {
      if (key === 'kind') return true
      // Kysely itself encodes the validated direction as RawNode('asc'|'desc').
      // Admit those exact constants ONLY here; arbitrary raw SQL stays exclusive.
      if (key === 'direction' && child && typeof child === 'object') {
        const direction = child as { kind?: string; sqlFragments?: readonly string[]; parameters?: readonly unknown[] }
        if (direction.kind === 'RawNode' && direction.parameters?.length === 0
            && direction.sqlFragments?.length === 1
            && ['asc', 'desc'].includes(direction.sqlFragments[0]!)) return true
      }
      return isReadNode(child)
    })
  }
  // for-in, not Object.entries: this walks every node of every typed SELECT.
  for (const key in node) if (key !== 'kind' && !isReadNode(node[key])) return false
  return true
}

// Positive grammar for the existing pure schema probes, not a general SQL parser.
const schemaProbe = String.raw`(?:pg_catalog\.)?to_reg(?:class|procedure)\('[a-zA-Z0-9_.,()\[\] ]+'\)\s+IS\s+NOT\s+NULL`
const schemaProbeColumn = `${schemaProbe}(?:\\s+AND\\s+${schemaProbe})*\\s+AS\\s+[a-zA-Z_][a-zA-Z0-9_]*`
const schemaProbeQuery = new RegExp(`^\\s*SELECT\\s+${schemaProbeColumn}(?:\\s*,\\s*${schemaProbeColumn})*\\s*$`, 'i')

export function isReadOnlyDatabaseQuery(query: CompiledQuery): boolean {
  return classifyDatabaseQuery(query).readOnly
}

export function classifyDatabaseQuery(query: CompiledQuery): Access {
  if (auditedReads.has(query)) return { readOnly: true, kind: 'audited_read' }
  if (query.query?.kind === 'SelectQueryNode' && isReadNode(query.query)) return { readOnly: true, kind: 'read_select' }
  if (query.parameters?.length === 0 && schemaProbeQuery.test(query.sql)) return { readOnly: true, kind: 'schema_probe' }
  if (query.query?.kind === 'SelectQueryNode') return { readOnly: false, kind: 'opaque_select' }
  if (['InsertQueryNode', 'UpdateQueryNode', 'DeleteQueryNode', 'MergeQueryNode'].includes(query.query?.kind)) {
    return { readOnly: false, kind: 'write_statement' }
  }
  return { readOnly: false, kind: 'opaque_sql' }
}

type WriteDescription = { kind: 'write' | 'unknown' | 'none'; operation: string; table: string }
const dataWriteNodes = new Set(['InsertQueryNode', 'UpdateQueryNode', 'DeleteQueryNode', 'MergeQueryNode'])

function diagnosticIdentifier(value: string): string {
  // Metadata identifiers only. An unusual/dynamic identifier is explicit unknown, never SQL text.
  return /^[a-zA-Z_][a-zA-Z0-9_.]*$/.test(value) ? value : 'unknown'
}

function diagnosticTable(node: Record<string, unknown>): string {
  const table = node.table as { identifier?: { name?: string }; schema?: { name?: string } } | undefined
  if (node.kind === 'TableNode' && table?.identifier?.name) {
    return diagnosticIdentifier([table.schema?.name, table.identifier.name].filter(Boolean).join('.'))
  }
  if (node.kind === 'AliasNode' && node.node && typeof node.node === 'object') {
    return diagnosticTable(node.node as Record<string, unknown>)
  }
  return 'unknown'
}

const dollarQuote = /\$(?:[a-zA-Z_][a-zA-Z0-9_]*)?\$/y
const sqlWord = /[a-zA-Z_][a-zA-Z0-9_$]*/y

function matchAt(pattern: RegExp, text: string, index: number): string | undefined {
  pattern.lastIndex = index
  return pattern.exec(text)?.[0]
}

/** SQL vocabulary for diagnostics only. Strings/comments/dollar bodies never become metadata.
 * Match in place: copying the rest per character made one long statement cost up to 40 ms. */
function diagnosticSqlTokens(sqlText: string): string[] {
  const tokens: string[] = []
  let index = 0
  while (index < sqlText.length) {
    if (sqlText.startsWith('--', index)) {
      const end = sqlText.indexOf('\n', index + 2)
      index = end < 0 ? sqlText.length : end + 1
    } else if (sqlText.startsWith('/*', index)) {
      let depth = 1
      index += 2
      while (index < sqlText.length && depth) {
        if (sqlText.startsWith('/*', index)) { depth += 1; index += 2 }
        else if (sqlText.startsWith('*/', index)) { depth -= 1; index += 2 }
        else index += 1
      }
    } else if (sqlText[index] === "'") {
      const escapes = /^(?:[^a-zA-Z0-9_])?e$/i.test(sqlText.slice(Math.max(0, index - 2), index))
      index += 1
      while (index < sqlText.length) {
        if (escapes && sqlText[index] === '\\') index += 2
        else if (sqlText[index] === "'" && sqlText[index + 1] === "'") index += 2
        else if (sqlText[index++] === "'") break
      }
    } else if (sqlText[index] === '"') {
      let identifier = ''
      index += 1
      while (index < sqlText.length) {
        if (sqlText[index] === '"' && sqlText[index + 1] === '"') { identifier += '"'; index += 2 }
        else if (sqlText[index] === '"') { index += 1; break }
        else identifier += sqlText[index++]
      }
      tokens.push(`@${diagnosticIdentifier(identifier)}`)
    } else {
      const dollar = matchAt(dollarQuote, sqlText, index)
      if (dollar) {
        const end = sqlText.indexOf(dollar, index + dollar.length)
        index = end < 0 ? sqlText.length : end + dollar.length
        continue
      }
      const word = matchAt(sqlWord, sqlText, index)
      if (word) { tokens.push(word); index += word.length }
      else if (sqlText[index] === '.') { tokens.push('.'); index += 1 }
      else index += 1
    }
  }
  return tokens
}

// The text alone decides this label. Parameters, rows and actors are never part of it.
const textDescriptions = new Map<string, WriteDescription>()
const MAX_TEXT_DESCRIPTIONS = 2000

function describeWriteText(sqlText: string): WriteDescription {
  const known = textDescriptions.get(sqlText)
  if (known) return known
  const description = readWriteText(sqlText)
  if (textDescriptions.size >= MAX_TEXT_DESCRIPTIONS) textDescriptions.delete(textDescriptions.keys().next().value!)
  textDescriptions.set(sqlText, description)
  return description
}

/** Recognize one writing statement, even when a CTE contains several DML operations. No admission permit. */
export function describeDatabaseWriteQuery(query: CompiledQuery): WriteDescription {
  const operations = new Set<string>(), tables = new Set<string>(), visited = new Set<object>()
  const inspect = (value: unknown): void => {
    if (!value || typeof value !== 'object' || visited.has(value)) return
    visited.add(value)
    if (Array.isArray(value)) { for (const item of value) inspect(item); return }
    const node = value as Record<string, unknown>
    // JSON parameter content may itself contain a `kind` property. It is data, not query AST.
    if (['ValueNode', 'PrimitiveValueListNode', 'IdentifierNode'].includes(String(node.kind))) return
    if (dataWriteNodes.has(String(node.kind))) {
      operations.add(String(node.kind).replace('QueryNode', '').toLowerCase())
      const target = node.into ?? node.table ?? (node.from as { froms?: unknown[] } | undefined)?.froms?.[0]
      tables.add(target && typeof target === 'object' ? diagnosticTable(target as Record<string, unknown>) : 'unknown')
    }
    for (const [key, child] of Object.entries(node)) if (key !== 'kind') inspect(child)
  }
  inspect(query.query)
  if (operations.size) return { kind: 'write', operation: [...operations].sort().join('+'), table: [...tables].sort().join('+') }
  if (classifyDatabaseQuery(query).readOnly) return { kind: 'none', operation: 'read', table: 'none' }
  return describeWriteText(query.sql)
}

function readWriteText(sqlText: string): WriteDescription {
  const operations = new Set<string>(), tables = new Set<string>()
  const tokens = diagnosticSqlTokens(sqlText)
  const upper = tokens.map(token => token.toUpperCase())
  const tableAfter = (index: number): string => {
    const first = tokens[index]?.replace(/^@/, '') ?? ''
    const second = tokens[index + 1] === '.' ? tokens[index + 2]?.replace(/^@/, '') : null
    return diagnosticIdentifier(second ? `${first}.${second}` : first)
  }
  for (const [index, word] of upper.entries()) {
    let tableIndex: number | null = null
    if (word === 'INSERT' && upper[index + 1] === 'INTO') tableIndex = index + 2
    if (word === 'DELETE' && upper[index + 1] === 'FROM') tableIndex = index + 2
    if (word === 'MERGE' && upper[index + 1] === 'INTO') tableIndex = index + 2
    if (word === 'UPDATE' && tokens[index + 1] &&
        !['SET', 'OF', 'NOWAIT', 'SKIP'].includes(upper[index + 1]!) &&
        upper[index - 1] !== 'FOR' && upper[index - 1] !== 'KEY') tableIndex = index + 1
    if (tableIndex !== null) { operations.add(word.toLowerCase()); tables.add(tableAfter(tableIndex)) }
  }
  if (operations.size) return { kind: 'write', operation: [...operations].sort().join('+'), table: [...tables].sort().join('+') }
  if (['CREATE', 'ALTER', 'DROP', 'TRUNCATE', 'GRANT', 'REVOKE', 'COMMENT', 'REFRESH'].includes(upper[0] ?? '')) {
    return { kind: 'write', operation: 'ddl', table: 'unknown' }
  }
  if (!tokens.length || ['BEGIN', 'COMMIT', 'ROLLBACK', 'SET', 'RESET', 'SAVEPOINT', 'RELEASE'].includes(upper[0] ?? '')) {
    return { kind: 'none', operation: 'control', table: 'none' }
  }
  return { kind: 'unknown', operation: 'unknown', table: 'unknown' }
}

function observeWriteQuery(query: CompiledQuery, access: Access): ((outcome: 'succeeded' | 'failed') => void) | null {
  try {
    if (!hasStepWriteStatementMeasurement()) return null
    // The existing positive read grammar already proves these nodes contain no data writes.
    if (access.readOnly && access.kind !== 'audited_read') return null
    const description = describeDatabaseWriteQuery(query)
    if (description.kind === 'none') return null
    let site = 'unknown'
    if (description.kind === 'write' && isLogolyticsCapturing()) {
      const stack = new Error().stack
      if (typeof stack === 'string') {
        for (const line of stack.split('\n')) {
          const match = /\/(apps\/core\/src\/[a-zA-Z0-9_./\[\]-]+\.[cm]?[jt]sx?):(\d+):\d+/.exec(line)
          if (match && !match[1]!.endsWith('/config/database-query-access.ts')) {
            site = `${match[1]}:${match[2]}`
            break
          }
        }
      }
    }
    const finish = beginStepWriteStatementMeasurement({ ...description, site,
      legacyWriteClass: access.kind === 'write_statement' })
    return finish ? outcome => { try { finish(outcome) } catch { /* Diagnostics never change query results. */ } } : null
  } catch { return null }
}

type TransactionEnd = { ended: boolean; outer?: TransactionEnd }
const handedConnections = new WeakMap<DatabaseConnection, { raw: DatabaseConnection; end: TransactionEnd }>()

/**
 * After its COMMIT or ROLLBACK a handed-out connection sends nothing more. Kysely rolls back and
 * releases as soon as one statement of a `Promise.all` fails, while the others still wait for the
 * connection: they would run outside the transaction, or inside the next borrower's. A transaction
 * opened on a `connection()` scope ends only itself, not the scope around it.
 */
function refuseAfterTransactionEnd(connection: DatabaseConnection): DatabaseConnection {
  const outer = handedConnections.get(connection)
  const raw = outer?.raw ?? connection
  const end: TransactionEnd = { ended: false, outer: outer?.end }
  const refuse = (): Error | undefined => {
    for (let step: TransactionEnd | undefined = end; step; step = step.outer) {
      if (!step.ended) continue
      const error = new Error('STATEMENT_AFTER_TRANSACTION_END: the transaction of this connection is over')
      console.error(`[database] statement_after_transaction_end ${
        JSON.stringify({ at: new Date().toISOString(), stack: error.stack?.split('\n').slice(1, 9) })}`)
      return error
    }
    return undefined
  }
  const handed: DatabaseConnection = {
    executeQuery<R>(query: CompiledQuery<R>): Promise<QueryResult<R>> {
      // Kysely's own two, verbatim. A failed COMMIT is followed by ROLLBACK, which must pass.
      if (query.sql === 'commit' || query.sql === 'rollback') end.ended = true
      else {
        const error = refuse()
        if (error) return Promise.reject(error)
      }
      return raw.executeQuery(query)
    },
    async *streamQuery<R>(query: CompiledQuery<R>, size?: number): AsyncIterableIterator<QueryResult<R>> {
      const error = refuse()
      if (error) throw error
      yield* raw.streamQuery<R>(query, size as number)
    },
  }
  handedConnections.set(handed, { raw, end })
  return handed
}

/** Keep Kysely's compiler, driver, plugins and transaction provider unchanged. */
export class ScopedQueryExecutor implements QueryExecutor {
  constructor(private readonly delegate: QueryExecutor) {}
  get adapter() { return this.delegate.adapter }
  get plugins() { return this.delegate.plugins }
  transformQuery<T extends RootOperationNode>(node: T, id: QueryId): T {
    return this.delegate.transformQuery(node, id)
  }
  compileQuery<R = unknown>(node: RootOperationNode, id: QueryId): CompiledQuery<R> {
    return this.delegate.compileQuery<R>(node, id)
  }
  executeQuery<R>(query: CompiledQuery<R>): Promise<QueryResult<R>> {
    const access = classifyDatabaseQuery(query)
    const wireOrigin = dbWireQueryOrigin(query.sql, query.query)
    const finish = observeWriteQuery(query, access)
    try {
      const result = queryAccess.run(wireOrigin ? { ...access, wireOrigin } : access, () => this.delegate.executeQuery(query))
      return finish ? result.then(value => { finish('succeeded'); return value }, error => {
        finish('failed'); throw error
      }) : result
    } catch (error) { finish?.('failed'); throw error }
  }
  // Cursor lifetimes and undeclared connection consumers remain exclusive.
  // A pinned transaction's clone keeps its original provider; read reservations
  // come from an exact query or a server-enforced READ ONLY transaction.
  async *stream<R>(query: CompiledQuery<R>, size: number): AsyncIterableIterator<QueryResult<R>> {
    const finish = observeWriteQuery(query, { readOnly: false, kind: 'cursor' })
    let failed = false
    let stream: AsyncIterableIterator<QueryResult<R>>
    try { stream = this.delegate.stream(query, size) }
    catch (error) { finish?.('failed'); throw error }
    try {
      while (true) {
        const item = await queryAccess.run({ readOnly: false, kind: 'cursor' }, () => stream.next())
        if (item.done) return
        yield item.value
      }
    } catch (error) {
      failed = true
      throw error
    } finally {
      try { await queryAccess.run({ readOnly: false, kind: 'cursor' }, () => stream.return?.()) }
      catch (error) { failed = true; throw error }
      finally { finish?.(failed ? 'failed' : 'succeeded') }
    }
  }
  provideConnection<T>(consumer: (connection: DatabaseConnection) => Promise<T>): Promise<T> {
    const reservation = readReservations.getStore()
    const checkout = reservation && !reservation.claimed ? reservation.checkout : undefined
    const access: Access = reservation && !reservation.claimed
      ? { readOnly: true, kind: reservation.kind } : { readOnly: false, kind: 'reservation' }
    if (reservation) reservation.claimed = true
    return queryAccess.run(access, () => this.delegate.provideConnection(connection => {
      if (checkout) checkout.connection = connection
      return consumer(refuseAfterTransactionEnd(connection))
    }))
  }
  withConnectionProvider(provider: ConnectionProvider): QueryExecutor {
    return new ScopedQueryExecutor(this.delegate.withConnectionProvider(provider))
  }
  withPlugin(plugin: KyselyPlugin): QueryExecutor { return new ScopedQueryExecutor(this.delegate.withPlugin(plugin)) }
  withPlugins(plugins: ReadonlyArray<KyselyPlugin>): QueryExecutor { return new ScopedQueryExecutor(this.delegate.withPlugins(plugins)) }
  withPluginAtFront(plugin: KyselyPlugin): QueryExecutor { return new ScopedQueryExecutor(this.delegate.withPluginAtFront(plugin)) }
  withoutPlugins(): QueryExecutor { return new ScopedQueryExecutor(this.delegate.withoutPlugins()) }
}
