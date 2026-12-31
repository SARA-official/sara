import type { KnowledgeDeliveryEvent } from '../services/atomic-units/KnowledgeDelivery'
import type { ChatOwnerFeedbackVerdict } from '@sara/contracts'
import { AsyncLocalStorage } from 'node:async_hooks'
import { createHmac, randomBytes, randomUUID } from 'node:crypto'
import { writeSync } from 'node:fs'
import { access, appendFile, link, mkdir, readdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { getDatabaseTenantContext } from '../services/DatabaseTenantContext'
import { getCapturedRootManagedRuntimeIdentity } from '../config/runtimeEnvironment'
import { summarizeMemoryPassPoolHolds, withMemoryPassPoolHoldMeasurement, type MemoryPassPoolHoldMeasurement } from '../config/tenant-context-pool'

type Attribute = string | number | boolean
type Attributes = Record<string, Attribute>
type Scope = 'chat' | 'knowledge' | 'api'
type Selector = { tenantId?: string; turnId?: string; requestId?: string; jobId?: string; messageRequestKey?: string }
type Capture = {
  captureId: string
  scope: Scope | 'all'
  expiresAt: number
  selector: Selector
}
type SpanContext = { traceId: string; spanId: string; captureId: string; identity: Attributes; sourceRevision?: string }
export type SpanEnd = (attributes?: Attributes, failed?: boolean) => void

const runtime = getCapturedRootManagedRuntimeIdentity()
const configuredRoot = process.env.LOGOLYTICS_ROOT
const root = configuredRoot && isAbsolute(configuredRoot) ? configuredRoot : undefined
const current = new AsyncLocalStorage<SpanContext>()
const chatTurn = new AsyncLocalStorage<ChatTurnTiming>()
const instanceId = randomBytes(8).toString('hex')
const configuredFingerprintKey = process.env.LOGOLYTICS_FINGERPRINT_KEY
let fingerprintKey: string | Buffer = configuredFingerprintKey || randomBytes(32)
let fingerprintKeyScope = configuredFingerprintKey ? 'configured' : 'process'
let fingerprintKeyRead: Promise<void> | undefined
const epoch = BigInt(Date.now()) * 1_000_000n - process.hrtime.bigint()
const buildCommit = process.env.BUILD_COMMIT ?? process.env.SARA_BUILD_COMMIT ?? ''
const queueLimit = 8192
const batchSize = 512
const segmentBytes = 16 * 1024 * 1024
const uuidPattern = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i
const requestIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

let capture: Capture | undefined
let reading: Promise<void> | undefined
let nextRead = 0
let nextWarning = 0
let dropped = 0
let queue: ReturnType<typeof serializeSpan>[] = []
let timer: ReturnType<typeof setTimeout> | undefined
let writing = false
let segment = 0
let bytes = 0
let activePath: string | undefined
let activeDate: string | undefined

function warn(event: string) {
  const now = Date.now()
  if (now < nextWarning) return
  nextWarning = now + 60_000
  console.warn('[Logolytics]', { event, dropped_spans: dropped })
}

// Once per process: without this line, an exporter that has no capture file looks like a broken one.
if (root) {
  void access(join(root, 'captures', 'active.json')).catch(error => {
    if (error?.code === 'ENOENT') console.warn('[Logolytics]', { event: 'no_capture_file_at_start', root })
  })
}

function decodeCapture(text: string): Capture | undefined {
  const record = JSON.parse(text)
  const expiresAt = Date.parse(record?.expiresAt)
  if (record?.schemaVersion !== 1 ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(record.captureId) ||
      !['chat', 'knowledge', 'api', 'all'].includes(record.scope) ||
      !record.selector || typeof record.selector !== 'object' || Array.isArray(record.selector) ||
      !Number.isFinite(expiresAt)) throw new Error('Invalid capture manifest')
  for (const [key, value] of Object.entries(record.selector)) {
    if (!['tenantId', 'turnId', 'requestId', 'jobId'].includes(key) ||
        typeof value !== 'string' || value.length === 0) throw new Error('Invalid capture selector')
  }
  if (record.scope === 'api' &&
      (Object.keys(record.selector).length !== 1 ||
        typeof record.selector.requestId !== 'string' ||
        !requestIdPattern.test(record.selector.requestId))) throw new Error('Invalid API capture selector')
  return expiresAt > Date.now()
    ? { captureId: record.captureId, scope: record.scope, expiresAt, selector: record.selector }
    : undefined
}

async function activeCapture() {
  if (!root) return undefined
  if (!reading && Date.now() >= nextRead) {
    nextRead = Date.now() + 500
    reading = readFile(join(root, 'captures', 'active.json'), 'utf8')
      .then(text => { capture = decodeCapture(text) })
      .catch(error => {
        capture = undefined
        if (error?.code !== 'ENOENT') warn('capture_manifest_unavailable')
      })
      .finally(() => { reading = undefined })
  }
  await reading
  if (!capture || capture.expiresAt <= Date.now()) return undefined
  await ensureFingerprintKey()
  return capture
}

function ensureFingerprintKey() {
  if (!root || configuredFingerprintKey) return undefined
  fingerprintKeyRead ??= readFile(join(root, 'fingerprint.key'))
    .then(key => {
      if (key.length >= 32) {
        fingerprintKey = key
        fingerprintKeyScope = 'file'
      } else warn('fingerprint_key_invalid')
    })
    .catch(error => {
      if (error?.code !== 'ENOENT') warn('fingerprint_key_unavailable')
    })
  return fingerprintKeyRead
}

function attributes(values: Attributes) {
  return Object.entries(values).filter(([, value]) => typeof value !== 'number' || Number.isFinite(value))
    .map(([key, value]) => ({
      key,
      value: typeof value === 'string' ? { stringValue: value }
        : typeof value === 'boolean' ? { boolValue: value } : { doubleValue: value },
    }))
}

function serializeSpan(context: SpanContext, parent: SpanContext | undefined, name: string,
  started: bigint, data: Attributes, failed: boolean, lost: number) {
  return {
    traceId: context.traceId,
    spanId: context.spanId,
    ...(parent ? { parentSpanId: parent.spanId } : {}),
    name,
    kind: 1,
    startTimeUnixNano: started.toString(),
    endTimeUnixNano: (epoch + process.hrtime.bigint()).toString(),
    attributes: attributes({
      ...context.identity,
      ...data,
      'logolytics.capture_id': context.captureId,
      'logolytics.dropped_spans_before_export': lost,
    }),
    status: { code: failed ? 2 : 1 },
  }
}

function scheduleExport() {
  if (timer || writing) return
  timer = setTimeout(() => {
    timer = undefined
    void flush()
  }, 50)
  timer.unref()
}

async function flush() {
  if (!root || writing || queue.length === 0) return
  writing = true
  const batch = queue.splice(0, batchSize)
  try {
    const line = JSON.stringify({
      resourceSpans: [{
        resource: { attributes: attributes({
          'service.name': runtime.processName ?? 'sara-core',
          'service.instance.id': instanceId,
          'deployment.environment.name': runtime.runtimeEnvironment ?? 'unknown',
          'process.pid': process.pid,
          ...(/^[0-9a-f]{40}$/i.test(buildCommit) ? { 'service.version': buildCommit } : {}),
        }) },
        scopeSpans: [{ scope: { name: 'sara.logolytics', version: '1' }, spans: batch }],
      }],
    }) + '\n'
    const size = Buffer.byteLength(line)
    const now = new Date().toISOString().slice(0, 10)
    if (activePath && (bytes + size > segmentBytes || activeDate !== now)) {
      await rename(activePath, activePath.replace('.active.jsonl', '.jsonl'))
      activePath = undefined
      segment += 1
      bytes = 0
    }
    activePath ??= join(root, 'traces', `${now}-${process.pid}-${instanceId}-${segment}.active.jsonl`)
    activeDate = now
    await appendFile(activePath, line, { mode: 0o600 })
    bytes += size
  } catch {
    dropped += batch.length
    warn('trace_export_failed')
  } finally {
    writing = false
    if (queue.length) scheduleExport()
  }
}

function openSpan(name: string, context: SpanContext, parent?: SpanContext,
  started = epoch + process.hrtime.bigint()): SpanEnd {
  let finished = false
  return (data = {}, failed = false) => {
    if (finished) return
    finished = true
    try {
      if (queue.length >= queueLimit) {
        dropped += 1
        warn('trace_queue_full')
        return
      }
      queue.push(serializeSpan(context, parent, name, started, data, failed, dropped))
      scheduleExport()
    } catch { warn('trace_serialization_failed') }
  }
}

function child(parent: SpanContext): SpanContext {
  return { ...parent, spanId: randomBytes(8).toString('hex') }
}

async function runSpan<T>(context: SpanContext, name: string,
  work: (end: SpanEnd) => Promise<T>, parent?: SpanContext): Promise<T> {
  const end = openSpan(name, context, parent)
  try {
    const result = await current.run(context, work, end)
    end()
    return result
  } catch (error) {
    end({}, true)
    throw error
  }
}

const noop: SpanEnd = () => {}

async function selectCaptureContext(scope: Scope, observed: Selector): Promise<SpanContext | undefined> {
  const capture = await activeCapture()
  if (!capture ||
      (capture.scope !== scope && (scope === 'api' || capture.scope !== 'all')) ||
      Object.entries(capture.selector).some(([key, value]) => observed[key as keyof Selector] !== value)) {
    return undefined
  }
  const identity: Attributes = { 'sara.capture.scope': scope }
  const keys = {
    tenantId: 'sara.tenant_id', turnId: 'sara.turn_id', requestId: 'sara.request_id',
    jobId: 'sara.job_id', messageRequestKey: 'sara.message_request_key',
  }
  for (const field of Object.keys(keys) as Array<keyof Selector>) {
    const value = observed[field]
    // Display and correlate only UUIDs. Other selectors can still match.
    if (value && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) {
      identity[keys[field]] = value
    } else if (value && (field === 'jobId' || field === 'messageRequestKey')) {
      identity[keys[field] + '_hmac'] = hmac(value)
    }
  }
  return {
    traceId: randomBytes(16).toString('hex'), spanId: randomBytes(8).toString('hex'),
    captureId: capture.captureId, identity,
  }
}

export async function captureLogolytics<T>(scope: Scope, observed: Selector, name: string,
  work: (end: SpanEnd) => Promise<T>): Promise<T> {
  if (!root) return work(noop)
  const context = await selectCaptureContext(scope, observed)
  return context ? runSpan(context, name, work) : work(noop)
}

/** The Fastify continuation enters the span once. The response owns the span's end. */
export function withLogolyticsApiCapture(requestId: string, proceed: (end?: SpanEnd) => void): void {
  if (!root) {
    proceed()
    return
  }
  const started = epoch + process.hrtime.bigint()
  void selectCaptureContext('api', { requestId }).then(context => {
    if (!context) {
      proceed()
      return
    }
    const end = openSpan('sara.api.request', context, undefined, started)
    current.run(context, proceed, end)
  }, () => {
    warn('api_capture_unavailable')
    proceed()
  })
}

export function timeLogolytics<T>(name: string, work: (end: SpanEnd) => Promise<T>): Promise<T> {
  const parent = current.getStore()
  return parent ? runSpan(child(parent), name, work, parent) : work(noop)
}

/** True inside a running capture. Costly diagnostics, such as stack traces, run only then. */
export function isLogolyticsCapturing(): boolean {
  return current.getStore() !== undefined
}

export function withLogolyticsSourceRevision<T>(revision: string, work: () => T): T {
  const parent = current.getStore()
  if (!parent) return work()
  return current.run({ ...parent, sourceRevision: hmac(revision) }, work)
}

function hmac(value: string) {
  return createHmac('sha256', fingerprintKey).update(value).digest('hex')
}

type TurnPhase = 'model' | 'tools' | 'database'
type PhaseTimes = Record<TurnPhase, number>

// Additive, content-free per-turn diagnostics. Only identifiers, counts, timings
// and fixed status enums. Never prompts, SQL, arguments, results or user data.
export type LogolyticsProviderUsage = {
  inputTokens?: number
  cachedInputTokens?: number
  outputTokens?: number
  reasoningTokens?: number
}
export type LogolyticsProviderCall = {
  sequence: number
  workload?: string
  provider?: string
  model?: string
  startedAtUs: number
  endedAtUs: number
  firstChunkUs?: number
  firstContentUs?: number
  inputTokens?: number
  cachedInputTokens?: number
  outputTokens?: number
  reasoningTokens?: number
  status: 'succeeded' | 'failed'
  errorCode: string | null
}
export type LogolyticsToolCoverage = 'complete' | 'partial' | 'unknown'
export type LogolyticsToolCall = {
  stepIndex?: number
  stepId?: string
  toolCallId?: string
  tool?: string
  startedAtUs?: number
  endedAtUs: number
  latencyMs: number
  status: 'success' | 'error'
  errorCode: string | null
  resultBytes?: number
  coverage?: LogolyticsToolCoverage
  hasMore?: boolean
}
// Content-free query summary. Never SQL text, bind values, row contents, keys or identifiers
// beyond the already allowlisted read identity and the existing query-text HMAC.
export type LogolyticsQuery = {
  sequence: number
  operation: string
  phase: string | null
  fingerprint: string | null
  durationMs: number
  rows?: number
  commandRowCount?: number
  status: 'success' | 'error'
  readId?: string
  readPage?: number
  readAttempt?: number
  /** Code place that sent the statement, where the process captures it. No SQL, no values. */
  site?: string
}
export type LogolyticsValidation = { ok: boolean; errorCode: string | null; errorPath: string | null }
export type LogolyticsTerminalStatus = 'completed' | 'failed' | 'interrupted' | 'timeout'
export type LogolyticsTerminal = { status: LogolyticsTerminalStatus; reason: string | null }
export type LogolyticsDiagnostics = {
  schemaVersion: 1
  providerCalls: LogolyticsProviderCall[]
  toolCalls: LogolyticsToolCall[]
  queries: LogolyticsQuery[]
  validation?: LogolyticsValidation
  terminal?: LogolyticsTerminal
  providerCallsOmitted?: number
  toolCallsOmitted?: number
  queriesOmitted?: number
}
export type LogolyticsProviderCallInput = {
  workload?: unknown
  provider?: unknown
  model?: unknown
  startedAt?: number
  endedAt?: number
  firstChunkAt?: number
  firstContentAt?: number
  usage?: LogolyticsProviderUsage
  status: 'succeeded' | 'failed'
  errorCode?: unknown
}
export type LogolyticsProviderCallHandle = {
  firstChunk: () => void
  firstContent: () => void
  finish: (outcome: {
    status: LogolyticsProviderCall['status']
    errorCode?: unknown
    workload?: unknown
    provider?: unknown
    model?: unknown
    usage?: LogolyticsProviderUsage
  }) => void
}
export type LogolyticsQueryInput = {
  operation?: unknown
  phase?: unknown
  fingerprint?: unknown
  durationMs?: unknown
  rows?: unknown
  commandRowCount?: unknown
  status?: unknown
  readId?: unknown
  readPage?: unknown
  readAttempt?: unknown
  site?: unknown
}
export type LogolyticsToolCallInput = {
  stepIndex?: unknown
  stepId?: unknown
  toolCallId?: unknown
  tool?: unknown
  startedAt?: number
  endedAt?: number
  latencyMs?: unknown
  status?: unknown
  errorCode?: unknown
  resultBytes?: unknown
  coverage?: unknown
  hasMore?: unknown
}
const logolyticsQuerySitePattern = /^apps\/core\/(?:src|dist)\/[\w./\[\]-]{1,180}:\d{1,7}(?: [\w$.]{1,120})?$/
const logolyticsQueryOperationPattern = /^(?:SELECT|INSERT|UPDATE|DELETE|MERGE|WITH|BEGIN|START|COMMIT|ROLLBACK|LISTEN|UNLISTEN|NOTIFY|SET|OTHER)$/
const logolyticsQueryFingerprintPattern = /^[0-9a-f]{64}$/
const logolyticsCallerPhasePattern = /^[a-zA-Z_][a-zA-Z0-9_.]{0,119}$/
const safeMetadataPattern = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,199}$/

function safeMetadataValue(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed && safeMetadataPattern.test(trimmed) ? trimmed : undefined
}

function nonNegativeNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}

function nonNegativeInteger(value: unknown): number | undefined {
  const number = nonNegativeNumber(value)
  return number === undefined ? undefined : Math.round(number)
}

function relativeUs(timeline: Timeline | undefined, at: number): number | undefined {
  if (!timeline) return undefined
  return Math.max(0, Math.round((at - timeline.origin) * 1000))
}
type TurnTimings = {
  queueMs: number | null
  activeMs: PhaseTimes
  exclusiveMs: PhaseTimes & { overlap: number }
  queryCount: number
  poolWaitMs: number
}
// Relative microseconds only. Never persist SQL, bind values, session keys or row data.
type Operation = 'model' | 'tools' | 'pool' | 'scope' | 'query' | 'transaction' | 'tenant' | 'lag'
type TurnMark = 'readStart' | 'rankReady' | 'pageChecked' | 'jevReady' | 'contextReady' | 'contextIncomplete'
  | 'runInsert' | 'firstModel' | 'firstMainModel' | 'firstText' | 'firstProviderChunk' | 'firstContent'
  | 'epochMiss' | 'end'
type Timeline = {
  marks: { name: TurnMark; detail?: string; temperature?: string; atUs: number; sql: number; sqlWithoutTransactions: number
    readSql: number; readSqlWithoutTransactions: number }[]
  transactions: number
  readSql: number
  readTransactions: number
  createdAtMs?: number
  runStartedAtMs?: number
  origin: number
  cpu: NodeJS.CpuUsage
  firstTextUs?: number
  firstTextCpu?: NodeJS.CpuUsage
  operations: [Operation, number, number, number?, number?][]
  phases: string[]
}

// A path that already recorded its own physical provider call (AIService) suppresses
// a nested gateway record for the same attempt, so one provider call stays one entry.
const providerCallSuppressed = new AsyncLocalStorage<boolean>()
export function withoutLogolyticsProviderCall<T>(work: () => T): T {
  return providerCallSuppressed.run(true, work)
}
export function isLogolyticsProviderCallSuppressed(): boolean {
  return providerCallSuppressed.getStore() === true
}

// Keep concurrent bootstrap work in the turn totals, but outside the reader count.
type ChatReadIdentity = Readonly<{ readId: string; page?: number; attempt?: number }>
const readingPackage = new AsyncLocalStorage<true | ChatReadIdentity>()
let firstProcessRead = true
export function withChatPackageRead<T>(work: () => T): T {
  return chatTurn.getStore()?.timeline && !readingPackage.getStore() ? readingPackage.run(true, work) : work()
}

// Chat SQL attribution stays separate from the knowledge door's per-statement delivery log.
export function currentChatRead(): ChatReadIdentity | undefined {
  const identity = readingPackage.getStore()
  return identity === true ? undefined : identity
}

export function withChatRead<T>(identity: ChatReadIdentity, work: () => T): T {
  return chatTurn.getStore()?.timeline ? readingPackage.run(identity, work) : work()
}

export function recordChatTimestamp(key: 'createdAtMs' | 'runStartedAtMs', date: Date | string) {
  const timeline = chatTurn.getStore()?.timeline
  if (!timeline || !date) return
  const ms = date instanceof Date ? date.getTime() : Date.parse(date)
  if (Number.isFinite(ms)) timeline[key] ??= ms
}

export function markChatTurn(name: TurnMark, detail?: string) {
  const timing = chatTurn.getStore()
  const timeline = timing?.timeline
  if (!timing || timing.closed || !timeline) return
  if ((name === 'firstModel' || name === 'firstMainModel' || name === 'firstProviderChunk' ||
      name === 'firstContent') && timeline.marks.some(mark => mark.name === name)) return
  const temperature = name === 'readStart' ? (firstProcessRead ? 'process-first' : 'process-subsequent') : undefined
  if (name === 'readStart') firstProcessRead = false
  timeline.marks.push({ name, ...(detail ? { detail } : {}), temperature, atUs: elapsedUs(timeline, performance.now()), sql: timing.queryCount,
    sqlWithoutTransactions: timing.queryCount - timeline.transactions, readSql: timeline.readSql,
    readSqlWithoutTransactions: timeline.readSql - timeline.readTransactions })
}

function elapsedUs(timeline: Timeline, at: number) {
  return Math.round((at - timeline.origin) * 1000)
}

function phaseIndex(timeline: Timeline, name?: string) {
  if (!name || !/^[a-z][a-z._0-9]*$/i.test(name)) return -1
  const index = timeline.phases.indexOf(name)
  return index < 0 ? timeline.phases.push(name) - 1 : index
}

function statementKind(input: unknown): 'tenant' | 'transaction' | 'query' {
  const config = input as { name?: string; text?: string } | null
  if (config?.name === 'sara_tenant_context_v1') return 'tenant'
  const text = typeof input === 'string' ? input : config?.text
  return typeof text === 'string' && /^\s*(?:begin|start transaction|commit|rollback|savepoint|release)\b/i.test(text)
    ? 'transaction' : 'query'
}

type ChatTurnTiming = TurnTimings & {
  timeline?: Timeline
  turnId: string | null
  firstTextTimings: TurnTimings | null
  memoryPass: { jobs: string[]; notQueued: number; enqueueFailed: number }
  providerCalls: LogolyticsProviderCall[]
  providerCallCount: number
  toolCalls: LogolyticsToolCall[]
  queries: LogolyticsQuery[]
  querySequence: number
  validation: LogolyticsValidation | null
  terminal: LogolyticsTerminal | null
  last: number
  inFlight: PhaseTimes
  poolInFlight: number
  closed: boolean
}

function emptyPhaseTimes(): PhaseTimes {
  return { model: 0, tools: 0, database: 0 }
}

function startChatTurnTiming(turnId: string | null, queueMs: number | null): ChatTurnTiming {
  return {
    turnId, firstTextTimings: null, queueMs,
    memoryPass: { jobs: [], notQueued: 0, enqueueFailed: 0 },
    providerCalls: [], providerCallCount: 0,
    toolCalls: [],
    queries: [], querySequence: 0,
    validation: null, terminal: null,
    last: performance.now(), inFlight: emptyPhaseTimes(), activeMs: emptyPhaseTimes(),
    exclusiveMs: { ...emptyPhaseTimes(), overlap: 0 }, queryCount: 0, poolWaitMs: 0, poolInFlight: 0, closed: false,
  }
}

function advanceChatTurn(timing: ChatTurnTiming, now: number) {
  const elapsed = now - timing.last
  timing.last = now
  timing.poolWaitMs += elapsed * timing.poolInFlight
  let running = 0
  let lastPhase: TurnPhase = 'model'
  for (const phase of ['model', 'tools', 'database'] as const) {
    if (!timing.inFlight[phase]) continue
    timing.activeMs[phase] += elapsed
    running += 1
    lastPhase = phase
  }
  if (running > 1) timing.exclusiveMs.overlap += elapsed
  if (running === 1) timing.exclusiveMs[lastPhase] += elapsed
}

export function beginLogolyticsTurnPhase(
  phase: TurnPhase, databaseOperation?: 'query' | 'pool' | 'scope', query?: unknown, caller?: () => string,
): ((attributes?: Attributes) => void) | undefined {
  const timing = chatTurn.getStore()
  if (!timing || timing.closed) return undefined
  const started = performance.now()
  advanceChatTurn(timing, started)
  timing.inFlight[phase] += 1
  if (phase === 'model') markChatTurn('firstModel')
  if (databaseOperation === 'pool') timing.poolInFlight += 1
  const timeline = timing.timeline
  const operation = databaseOperation === 'query' ? statementKind(query) : databaseOperation ??
    (phase === 'database' ? 'query' : phase)
  if (databaseOperation === 'query') {
    timing.queryCount += 1
    if (timeline) {
      if (operation === 'transaction') timeline.transactions++
      if (readingPackage.getStore()) {
        timeline.readSql++
        if (operation === 'transaction') timeline.readTransactions++
      }
      // The insert can follow the locked_provenance_turn and consumed_test_actor CTEs.
      const text = typeof query === 'string' ? query : (query as { text?: string } | null)?.text
      if (text && /\binsert\s+into\s+(?:"?public"?\.)?"?agent_session_run"?\s*\(/i.test(text)) markChatTurn('runInsert')
    }
  }
  const span = timeline ? [operation, elapsedUs(timeline, started), -1] as Timeline['operations'][number] : undefined
  if (timeline && span) {
    if (caller) span[3] = phaseIndex(timeline, caller())
    timeline.operations.push(span)
  }
  let settled = false
  return attributes => {
    if (settled || timing.closed) return
    settled = true
    const now = performance.now()
    if (timeline && span) {
      span[2] = elapsedUs(timeline, now)
      if (operation === 'scope') {
        const assignedAt = attributes?.['sara.db.scope.assigned_ms']
        const producer = attributes?.['sara.db.caller_phase']
        span[3] = phaseIndex(timeline, typeof producer === 'string' ? producer : undefined)
        if (typeof assignedAt === 'number') span[4] = attributes?.['sara.db.scope.queued'] === true
          ? Math.max(span[1], Math.min(span[2], elapsedUs(timeline, assignedAt))) : span[1]
      }
    }
    advanceChatTurn(timing, now)
    timing.inFlight[phase] -= 1
    if (databaseOperation === 'pool') timing.poolInFlight -= 1
  }
}

function turnTimingsSnapshot(timing: ChatTurnTiming): TurnTimings {
  return {
    queueMs: timing.queueMs, activeMs: { ...timing.activeMs }, exclusiveMs: { ...timing.exclusiveMs },
    queryCount: timing.queryCount, poolWaitMs: timing.poolWaitMs,
  }
}

/** Freeze the existing execution counters at the first public text committed for this turn. */
export function markLogolyticsChatFirstText(turnId: string) {
  const timing = chatTurn.getStore()
  if (!timing || timing.closed || timing.turnId !== turnId || timing.firstTextTimings) return
  advanceChatTurn(timing, performance.now())
  if (timing.timeline) {
    markChatTurn('firstText')
    timing.timeline.firstTextUs = elapsedUs(timing.timeline, timing.last)
    timing.timeline.firstTextCpu = process.cpuUsage(timing.timeline.cpu)
  }
  timing.firstTextTimings = turnTimingsSnapshot(timing)
}

function appendProviderCall(timing: ChatTurnTiming, input: LogolyticsProviderCallInput, sequenceOverride?: number) {
  const timeline = timing.timeline
  if (!timeline) return
  const endedAt = typeof input.endedAt === 'number' && Number.isFinite(input.endedAt) ? input.endedAt : performance.now()
  const startedAt = typeof input.startedAt === 'number' && Number.isFinite(input.startedAt) ? input.startedAt : endedAt
  const sequence = sequenceOverride ?? timing.providerCallCount + 1
  if (sequenceOverride === undefined) timing.providerCallCount = sequence
  const workload = safeMetadataValue(input.workload)
  const provider = safeMetadataValue(input.provider)
  const model = safeMetadataValue(input.model)
  const usage = input.usage ?? {}
  const entry: LogolyticsProviderCall = {
    sequence,
    ...(workload ? { workload } : {}),
    ...(provider ? { provider } : {}),
    ...(model ? { model } : {}),
    startedAtUs: relativeUs(timeline, startedAt) ?? 0,
    endedAtUs: relativeUs(timeline, endedAt) ?? 0,
    ...(typeof input.firstChunkAt === 'number' && Number.isFinite(input.firstChunkAt)
      ? { firstChunkUs: relativeUs(timeline, input.firstChunkAt) } : {}),
    ...(typeof input.firstContentAt === 'number' && Number.isFinite(input.firstContentAt)
      ? { firstContentUs: relativeUs(timeline, input.firstContentAt) } : {}),
    ...(nonNegativeInteger(usage.inputTokens) !== undefined ? { inputTokens: nonNegativeInteger(usage.inputTokens) } : {}),
    ...(nonNegativeInteger(usage.cachedInputTokens) !== undefined
      ? { cachedInputTokens: nonNegativeInteger(usage.cachedInputTokens) } : {}),
    ...(nonNegativeInteger(usage.outputTokens) !== undefined ? { outputTokens: nonNegativeInteger(usage.outputTokens) } : {}),
    ...(nonNegativeInteger(usage.reasoningTokens) !== undefined
      ? { reasoningTokens: nonNegativeInteger(usage.reasoningTokens) } : {}),
    status: input.status === 'succeeded' ? 'succeeded' : 'failed',
    errorCode: safeMetadataValue(input.errorCode) ?? null,
  }
  timing.providerCalls.push(entry)
}

export function recordLogolyticsProviderCall(input: LogolyticsProviderCallInput): void {
  try {
    const timing = chatTurn.getStore()
    if (!timing || timing.closed || !timing.timeline) return
    appendProviderCall(timing, input)
  } catch { /* Diagnostics never own request behavior. */ }
}

export function beginLogolyticsProviderCall(input: {
  workload?: unknown; provider?: unknown; model?: unknown
}): LogolyticsProviderCallHandle {
  try {
    const timing = chatTurn.getStore()
    if (!timing || timing.closed || !timing.timeline) return noopProviderCallHandle
    const sequence = timing.providerCallCount + 1
    timing.providerCallCount = sequence
    const startedAt = performance.now()
    let firstChunkAt: number | undefined
    let firstContentAt: number | undefined
    let finished = false
    return {
      firstChunk() {
        try {
          if (finished) return
          const currentTiming = chatTurn.getStore()
          if (!currentTiming || currentTiming.closed || !currentTiming.timeline) return
          firstChunkAt ??= performance.now()
          markChatTurn('firstProviderChunk')
        } catch { /* Diagnostics never own stream handling. */ }
      },
      firstContent() {
        try {
          if (finished) return
          const currentTiming = chatTurn.getStore()
          if (!currentTiming || currentTiming.closed || !currentTiming.timeline) return
          firstContentAt ??= performance.now()
          markChatTurn('firstContent')
        } catch { /* Diagnostics never own stream handling. */ }
      },
      finish(outcome) {
        try {
          if (finished) return
          finished = true
          if (timing.closed || !timing.timeline) return
          appendProviderCall(timing, {
            workload: outcome.workload ?? input.workload,
            provider: outcome.provider ?? input.provider,
            model: outcome.model ?? input.model,
            startedAt,
            endedAt: performance.now(),
            ...(firstChunkAt === undefined ? {} : { firstChunkAt }),
            ...(firstContentAt === undefined ? {} : { firstContentAt }),
            usage: outcome.usage,
            status: outcome.status,
            errorCode: outcome.errorCode,
          }, sequence)
        } catch { /* Diagnostics never own request behavior. */ }
      },
    }
  } catch {
    return noopProviderCallHandle
  }
}

const noopProviderCallHandle: LogolyticsProviderCallHandle = {
  firstChunk() {},
  firstContent() {},
  finish() {},
}

export function recordLogolyticsToolCall(input: LogolyticsToolCallInput): void {
  try {
    const timing = chatTurn.getStore()
    const timeline = timing?.timeline
    if (!timing || timing.closed || !timeline) return
    const endedAt = typeof input.endedAt === 'number' && Number.isFinite(input.endedAt)
      ? input.endedAt : performance.now()
    const startedAt = typeof input.startedAt === 'number' && Number.isFinite(input.startedAt)
      ? input.startedAt : undefined
    const latencyMs = nonNegativeInteger(input.latencyMs) ??
      (startedAt === undefined ? 0 : Math.max(0, Math.round(endedAt - startedAt)))
    const stepIndex = nonNegativeInteger(input.stepIndex)
    const stepId = safeMetadataValue(input.stepId)
    const toolCallId = safeMetadataValue(input.toolCallId)
    const tool = safeMetadataValue(input.tool)
    const resultBytes = nonNegativeInteger(input.resultBytes)
    const coverage = input.coverage === 'complete' || input.coverage === 'partial' || input.coverage === 'unknown'
      ? input.coverage : undefined
    const entry: LogolyticsToolCall = {
      ...(stepIndex === undefined ? {} : { stepIndex }),
      ...(stepId ? { stepId } : {}),
      ...(toolCallId ? { toolCallId } : {}),
      ...(tool ? { tool } : {}),
      ...(startedAt === undefined ? {} : { startedAtUs: relativeUs(timeline, startedAt) }),
      endedAtUs: relativeUs(timeline, endedAt) ?? 0,
      latencyMs,
      status: input.status === 'success' ? 'success' : 'error',
      errorCode: safeMetadataValue(input.errorCode) ?? null,
      ...(resultBytes === undefined ? {} : { resultBytes }),
      ...(coverage ? { coverage } : {}),
      ...(typeof input.hasMore === 'boolean' ? { hasMore: input.hasMore } : {}),
    }
    timing.toolCalls.push(entry)
  } catch { /* Diagnostics never own tool execution. */ }
}

function appendQuery(timing: ChatTurnTiming, input: LogolyticsQueryInput, sequenceOverride?: number) {
  if (!timing.timeline) return
  const sequence = sequenceOverride ?? timing.querySequence + 1
  if (sequenceOverride === undefined) timing.querySequence = sequence
  const operation = typeof input.operation === 'string' && logolyticsQueryOperationPattern.test(input.operation)
    ? input.operation : 'OTHER'
  const phase = typeof input.phase === 'string' && input.phase !== 'unphased' &&
    logolyticsCallerPhasePattern.test(input.phase) ? input.phase : null
  const fingerprint = typeof input.fingerprint === 'string' && logolyticsQueryFingerprintPattern.test(input.fingerprint)
    ? input.fingerprint : null
  const durationMs = nonNegativeNumber(input.durationMs)
  const rows = nonNegativeInteger(input.rows)
  const commandRowCount = nonNegativeInteger(input.commandRowCount)
  const readId = safeMetadataValue(input.readId)
  const readPage = nonNegativeInteger(input.readPage)
  const readAttempt = nonNegativeInteger(input.readAttempt)
  const entry: LogolyticsQuery = {
    sequence,
    operation,
    phase,
    fingerprint,
    durationMs: Math.round((durationMs ?? 0) * 1000) / 1000,
    ...(rows === undefined ? {} : { rows }),
    ...(commandRowCount === undefined ? {} : { commandRowCount }),
    status: input.status === 'success' ? 'success' : 'error',
    ...(readId ? { readId } : {}),
    ...(readPage === undefined ? {} : { readPage }),
    ...(readAttempt === undefined ? {} : { readAttempt }),
    ...(typeof input.site === 'string' && logolyticsQuerySitePattern.test(input.site) ? { site: input.site } : {}),
  }
  timing.queries.push(entry)
}

export function recordLogolyticsQuery(input: LogolyticsQueryInput): void {
  try {
    const timing = chatTurn.getStore()
    if (!timing || timing.closed || !timing.timeline) return
    appendQuery(timing, input)
  } catch { /* Diagnostics never own query behavior. */ }
}

export function recordLogolyticsValidationSuccess(): void {
  try {
    const timing = chatTurn.getStore()
    if (!timing || timing.closed || !timing.timeline) return
    timing.validation = { ok: true, errorCode: null, errorPath: null }
  } catch { /* Diagnostics never own validation. */ }
}

function validationFailure(error: unknown): { errorCode: string | null; errorPath: string | null } {
  const record = error && typeof error === 'object' ? error as { issues?: unknown; errors?: unknown; code?: unknown } : undefined
  const issues = Array.isArray(record?.issues) ? record.issues
    : Array.isArray(record?.errors) ? record.errors : []
  const issue = issues[0] && typeof issues[0] === 'object' ? issues[0] as { code?: unknown; path?: unknown } : undefined
  if (!issue) return { errorCode: safeMetadataValue(record?.code) ?? null, errorPath: null }
  const rawCode = issue.code
  const errorCode = typeof rawCode === 'string' && /^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(rawCode)
    ? rawCode : null
  const path = Array.isArray(issue.path) ? issue.path.slice(0, 16) : []
  const segments = path.map(segment => {
    if (typeof segment === 'string' && /^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(segment)) return segment
    if (typeof segment === 'number' && Number.isSafeInteger(segment) && segment >= 0) return String(segment)
    return '*'
  })
  return { errorCode, errorPath: segments.length ? segments.join('.') : null }
}

export function recordLogolyticsValidationFailure(error: unknown): void {
  try {
    const timing = chatTurn.getStore()
    if (!timing || timing.closed || !timing.timeline) return
    // Only Zod issue code/path. Never values, messages, input or error payloads.
    timing.validation = { ok: false, ...validationFailure(error) }
  } catch { /* Diagnostics never own validation. */ }
}

export function recordLogolyticsTerminal(input: { status?: unknown; reason?: unknown }): void {
  try {
    const timing = chatTurn.getStore()
    if (!timing || timing.closed || !timing.timeline) return
    const status = input.status
    if (status !== 'completed' && status !== 'failed' && status !== 'interrupted' && status !== 'timeout') return
    timing.terminal = { status, reason: safeMetadataValue(input.reason) ?? null }
  } catch { /* Diagnostics never own turn outcome. */ }
}

function diagnosticsSnapshot(timing: ChatTurnTiming): LogolyticsDiagnostics {
  return {
    schemaVersion: 1,
    providerCalls: timing.providerCalls,
    toolCalls: timing.toolCalls,
    queries: timing.queries,
    ...(timing.validation ? { validation: timing.validation } : {}),
    ...(timing.terminal ? { terminal: timing.terminal } : {}),
    // Retain every settled entry. Also disclose starts still outstanding at the observation boundary.
    providerCallsOmitted: Math.max(0, timing.providerCallCount - timing.providerCalls.length),
    toolCallsOmitted: 0,
    queriesOmitted: Math.max(0, timing.querySequence - timing.queries.length),
  }
}

export function isLogolyticsChatSummaryEnabled(): boolean {
  return root !== undefined
}

async function writeChatTurnPart(turnId: string, file: string, data: object, firstOnly = false) {
  if (!root) return
  await writeLogolyticsPart(join(root, 'chat-turn-parts', turnId), file, data, firstOnly)
}

async function writeLogolyticsPart(directory: string, file: string, data: object, firstOnly = false) {
  const temp = join(directory, `.${randomUUID()}.tmp`)
  try {
    await mkdir(directory, { recursive: true, mode: 0o700 })
    await writeFile(temp, JSON.stringify(data) + '\n', { flag: 'wx', mode: 0o600 })
    const destination = join(directory, file)
    if (firstOnly) await link(temp, destination)
    else await rename(temp, destination)
  } catch (error) {
    if (!firstOnly || (error as NodeJS.ErrnoException)?.code !== 'EEXIST') warn('chat_turn_part_unavailable')
  } finally {
    await unlink(temp).catch(() => undefined)
  }
}

export async function summarizeLogolyticsChatTurn<T>(input: {
  turnId: string | null
  jobKind?: 'chat' | 'compare' | 'prewarm'
  jobId?: string
  attempt?: number
  queueName?: string
  tenantId: string
  workerBuild: string
  claimReceivedAtMs: number
  queueMs: number | null
}, work: () => Promise<T>): Promise<T> {
  if (!root || !uuidPattern.test(input.tenantId) ||
      !(input.turnId ? uuidPattern.test(input.turnId) : input.jobKind === 'prewarm')) return work()
  const turnId = input.turnId?.toLowerCase() ?? null
  const timing = startChatTurnTiming(turnId, input.queueMs)
  const timeline: Timeline = { origin: timing.last,
    marks: [], transactions: 0, readSql: 0, readTransactions: 0, cpu: process.cpuUsage(), phases: [], operations: [] }
  timing.timeline = timeline
  // Only the overdue part of a timer tick counts as lag. Use the same cadence as stepTimings.
  let due = timeline.origin + 20
  const sample = (now: number) => {
    if (now > due) timeline.operations.push(['lag', elapsedUs(timeline, due), elapsedUs(timeline, now)])
    due = now + 20
  }
  const timer = setInterval(() => sample(performance.now()), 20)
  timer.unref()
  let status: LogolyticsTerminalStatus = 'completed'
  try {
    return await chatTurn.run(timing, async () => {
      try {
        const result = await work()
        // The chat owner can settle a failed run and return it without rejecting the job.
        // Never let introspection of a generic callback result change its outcome.
        try {
          const outcome = (result as { status?: unknown } | null)?.status
          if (outcome === 'failed' || outcome === 'timeout') status = outcome
          else if (outcome === 'cancelled' || outcome === 'interrupted' ||
              outcome === 'yielded' || outcome === 'escalated') status = 'interrupted'
        } catch { /* Diagnostics never own the result. */ }
        return result
      } catch (error) {
        status = 'failed'
        throw error
      } finally {
        markChatTurn('end')
      }
    })
  } finally {
    advanceChatTurn(timing, performance.now())
    timing.closed = true
    timing.terminal ??= { status, reason: null }
    clearInterval(timer)
    sample(timing.last)
    const tenantId = input.tenantId.toLowerCase()
    const file = `worker-${input.claimReceivedAtMs}-${randomUUID()}.json`
    const endedAtMs = Date.now()
    const processCpu = process.cpuUsage(timeline.cpu)
    const jobId = input.jobId
    if (jobId && !uuidPattern.test(jobId)) await ensureFingerprintKey()
    await writeChatTurnPart(input.jobKind === 'compare' ? '_background' : turnId ?? '_background', file, {
      jobKind: input.jobKind ?? 'chat', attempt: input.attempt ?? 1, queueName: input.queueName, instanceId,
      ...(jobId && (uuidPattern.test(jobId) ? { jobId } : { jobIdHmac: hmac(jobId) })),
      endedAtMs, createdAtMs: timeline.createdAtMs, runStartedAtMs: timeline.runStartedAtMs,
      schemaVersion: 1, turnId, tenantId, workerBuild: input.workerBuild, claimReceivedAtMs: input.claimReceivedAtMs,
      timings: turnTimingsSnapshot(timing), firstTextTimings: timing.firstTextTimings,
      memoryPass: timing.memoryPass,
      diagnostics: diagnosticsSnapshot(timing),
      // In-flight operations end at the observation boundary for union calculations only.
      timeline: {
        unit: 'us', endUs: elapsedUs(timeline, timing.last), firstTextUs: timeline.firstTextUs,
        processCpu, firstTextProcessCpu: timeline.firstTextCpu,
        originAtMs: performance.timeOrigin + timeline.origin, marks: timeline.marks,
        phases: timeline.phases, operations: timeline.operations,
      },
    })
    if (turnId && timing.firstTextTimings && (!input.jobKind || input.jobKind === 'chat')) await joinBrowserTiming(turnId, tenantId, file)
  }
}

export function noteLogolyticsMemoryPassDispatch(turnId: string, preparedJobId: string | null, failed = false): void {
  const timing = chatTurn.getStore()
  if (!timing || timing.closed || timing.turnId !== turnId.toLowerCase()) return
  if (failed) timing.memoryPass.enqueueFailed += 1
  else if (preparedJobId === null) timing.memoryPass.notQueued += 1
  else timing.memoryPass.jobs.push(preparedJobId)
}

export function recordLogolyticsExternalMemoryPassDispatch(input: {
  turnId: string
  tenantId: string
  preparedJobId: string | null
  enqueueFailed: boolean
}): void {
  if (!root || !uuidPattern.test(input.turnId) || !uuidPattern.test(input.tenantId)) return
  if (input.preparedJobId !== null && !uuidPattern.test(input.preparedJobId)) return
  const turnId = input.turnId.toLowerCase()
  const tenantId = input.tenantId.toLowerCase()
  const preparedJobId = input.preparedJobId?.toLowerCase() ?? null
  const outcome = preparedJobId ? 'job' : input.enqueueFailed ? 'failed' : 'empty'
  const file = preparedJobId ? `external-dispatch-job-${preparedJobId}.json` : `external-dispatch-${outcome}.json`
  void writeChatTurnPart(turnId, file, {
    schemaVersion: 1, turnId, tenantId, outcome, preparedJobId, dispatchedAt: new Date().toISOString(),
  }, true)
}

export type LogolyticsMemoryPassBinding = { turnId: string; purpose: string; queuedAt: string }
type LogolyticsMemoryPassResult = {
  completed: boolean
  metrics: Record<string, unknown> & {
    memory_pass_status?: string
    memory_pass_reason?: string
    memory_pass_ended_at?: string
    entry_actions?: Record<string, number>
  }
}

export async function summarizeLogolyticsMemoryPass<T extends LogolyticsMemoryPassResult>(input: {
  tenantId: string
  preparedJobId: string
  workerBuild: string
}, work: (bind: (binding: LogolyticsMemoryPassBinding) => void) => Promise<T>): Promise<T> {
  if (!root) return work(() => {})
  const startedAtMs = Date.now()
  const timing = startChatTurnTiming(null, null)
  let binding: LogolyticsMemoryPassBinding | undefined
  let result: T | undefined
  const poolHolds: MemoryPassPoolHoldMeasurement = { intervals: [] }
  try {
    result = await chatTurn.run(timing, () => withMemoryPassPoolHoldMeasurement(poolHolds,
      () => work(value => { binding = value })))
    return result
  } finally {
    advanceChatTurn(timing, performance.now())
    timing.closed = true
    if (binding && [binding.turnId, input.tenantId, input.preparedJobId].every(value => uuidPattern.test(value))) {
      const { purpose, queuedAt } = binding
      const turnId = binding.turnId.toLowerCase()
      const preparedJobId = input.preparedJobId.toLowerCase()
      const metrics = result?.metrics
      await writeChatTurnPart(turnId, `memory-pass-${preparedJobId}-${startedAtMs}.json`, {
        schemaVersion: 1, turnId, tenantId: input.tenantId.toLowerCase(), preparedJobId, purpose,
        workerBuild: input.workerBuild, queuedAt, startedAt: new Date(startedAtMs).toISOString(),
        endedAt: metrics?.memory_pass_ended_at ?? new Date().toISOString(),
        status: result ? metrics?.memory_pass_status ?? (result.completed ? 'completed' : 'not_completed') : 'error',
        reason: result ? metrics?.memory_pass_reason ?? null : 'execution_error',
        entryActions: metrics?.entry_actions ?? {}, timings: turnTimingsSnapshot(timing),
        databaseHolds: summarizeMemoryPassPoolHolds(poolHolds),
      })
    }
  }
}

// The browser and the worker finish in either order. The second atomic publication
// joins the two observations. Client wall time is never derived from server elapsed time.
async function joinBrowserTiming(turnId: string, tenantId: string, workerFile?: string) {
  if (!root) return
  const directory = join(root, 'chat-turn-parts', turnId)
  try {
    const names = await readdir(directory)
    const browserFile = names.find(name => /^browser-[a-f0-9-]+\.json$/.test(name))
    if (!browserFile) return
    const sample = JSON.parse(await readFile(join(directory, browserFile), 'utf8'))
    if (sample.tenantId !== tenantId || sample.turnId !== turnId || !Number.isFinite(sample.browser?.firstTextRenderedAtMs)) return
    for (const name of workerFile ? [workerFile] : names.filter(n => /^worker-[a-f0-9-]+\.json$/.test(n))) {
      const part = JSON.parse(await readFile(join(directory, name), 'utf8'))
      if (part.tenantId !== tenantId || part.turnId !== turnId || part.jobKind !== 'chat' ||
          !part.firstTextTimings || part.browser) continue
      await writeChatTurnPart(turnId, name, { ...part, browser: sample.browser })
    }
  } catch { warn('chat_turn_browser_join_unavailable') }
}

export async function recordLogolyticsChatBrowser(input: {
  turnId: string
  tenantId: string
  userId: string
  messageRequestKey?: string
  received: number | null
  rendered: number | null
  renderedAtMs?: number | null
  reconnects: number
}): Promise<void> {
  if (!root || ![input.turnId, input.tenantId, input.userId].every(value => uuidPattern.test(value))) return
  if (input.received !== null && input.rendered !== null && input.rendered < input.received) return
  const turnId = input.turnId.toLowerCase()
  const tenantId = input.tenantId.toLowerCase()
  const userId = input.userId.toLowerCase()
  const value = input.messageRequestKey
  const isUuid = value !== undefined && uuidPattern.test(value)
  if (value && !isUuid) await ensureFingerprintKey()
  await writeChatTurnPart(turnId, `browser-${userId}.json`, {
    schemaVersion: 1, turnId, tenantId, userId,
    ...(value ? (isUuid ? { messageRequestKey: value } : { messageRequestKeyHmac: hmac(value) }) : {}),
    browser: { firstTextReceivedMs: input.received, firstTextRenderedMs: input.rendered,
      firstTextRenderedAtMs: input.renderedAtMs, reconnects: input.reconnects },
  }, true)
  if (input.rendered !== null && input.renderedAtMs != null) await joinBrowserTiming(turnId, tenantId)
}

/** Replace the user's state while the caller holds the rated chat's database lock. */
export async function recordLogolyticsChatFeedback(input: {
  tenantId: string
  userId: string
  verdict: ChatOwnerFeedbackVerdict
  changedAt: string
  feedbackMessageId: string
} & (
  | { turnId: string; models: string[]; tools: string[] }
  | { turnId: null; messageId: string }
)): Promise<void> {
  const ratedId = input.turnId === null ? input.messageId : input.turnId
  if (!root || ![ratedId, input.tenantId, input.userId, input.feedbackMessageId]
    .every(value => uuidPattern.test(value))) return

  const id = ratedId.toLowerCase()
  const userId = input.userId.toLowerCase()
  const file = `feedback-${userId}.json`
  const directory = join(root, input.turnId === null ? 'chat-feedback-without-turn' : 'chat-turn-parts', id)
  const feedback = {
    schemaVersion: 1,
    tenantId: input.tenantId.toLowerCase(),
    userId,
    verdict: input.verdict,
    changedAt: input.changedAt,
    feedbackMessageId: input.feedbackMessageId,
  }
  try {
    const previous = await readFile(join(directory, file), 'utf8').catch(error => {
      if (error.code !== 'ENOENT') throw error
      return null
    })
    // The post-commit observer for an earlier click can arrive after a later transition.
    if (previous !== null && JSON.parse(previous).changedAt > input.changedAt) return

    if (input.turnId === null) {
      await writeLogolyticsPart(directory, file, {
        ...feedback,
        message_id: id,
        turn_id: null,
        models: 'unknown_before_turn_capture',
        tools: 'unknown_before_turn_capture',
      })
    } else {
      await writeChatTurnPart(id, file, { ...feedback, turnId: id, models: input.models, tools: input.tools })
    }
  } catch {
    warn('chat_turn_feedback_part_unavailable')
  }
}

type ReadIdentity = Pick<KnowledgeDeliveryEvent, 'readId' | 'attempt' | 'page' | 'recipientId'>
const knowledgeRead = new AsyncLocalStorage<ReadIdentity>()

export function withKnowledgeRead<T>(identity: ReadIdentity, work: () => T): T {
  return knowledgeRead.run(identity, work)
}

export function currentKnowledgeRead() {
  return knowledgeRead.getStore()
}

// Same host monotonic clock as the harness. Capture the identity at entry because pg
// and HTTP completion callbacks can run in another request's async context.
export function knowledgeClockMs() {
  return Number(process.hrtime.bigint()) / 1e6
}

export function logKnowledgeDelivery(identity: ReadIdentity, phase: string, state: KnowledgeDeliveryEvent['state'],
  reason: string, started?: number, fields: Record<string, number | string> = {}) {
  const monoMs = knowledgeClockMs()
  const event: KnowledgeDeliveryEvent = { ...identity, atMs: Date.now(), state, reason }
  try {
    const line = 'knowledge_delivery ' + JSON.stringify({ ...event, phase, monoMs,
      ...(started === undefined ? {} : { durationMs: monoMs - started }), ...fields })
    // Node cannot flush queued console writes after process exit.
    if (reason === 'process_exit') writeSync(1, line + '\n')
    else console.info(line)
  } catch {
    // A diagnostic sink must never break a pg callback or an HTTP response.
    warn('knowledge_delivery_log_failed')
  }
}

export function beginLogolyticsSpan(name: string): SpanEnd | undefined {
  const parent = current.getStore()
  const endTrace = parent ? openSpan(name, child(parent), parent) : undefined
  const endTiming = name === 'sara.db.pool.acquire' ? beginLogolyticsTurnPhase('database', 'pool')
    : name === 'sara.db.scope.wait' ? beginLogolyticsTurnPhase('database', 'scope') : undefined
  const read = name === 'sara.db.pool.acquire' ? currentKnowledgeRead() : undefined
  if (!endTiming && !read) return endTrace
  const started = read ? knowledgeClockMs() : undefined
  return (data, failed) => {
    endTiming?.(data)
    // Per-statement detail serves one traced read. Without its ID nothing can join the line.
    if (read?.readId) logKnowledgeDelivery(read, 'poolWait', 'pending', failed ? 'acquire_failed' : 'acquired', started)
    endTrace?.(data, failed)
  }
}

function stableParameter(value: unknown): unknown {
  if (value instanceof Date) return ['date', value.toISOString()]
  if (Buffer.isBuffer(value)) return ['buffer', value.toString('base64')]
  if (Array.isArray(value)) return ['array', value.map(stableParameter)]
  if (value && typeof value === 'object') return ['object', Object.entries(value).sort()
    .map(([key, member]) => [key, stableParameter(member)])]
  return [typeof value, typeof value === 'bigint' ? String(value) : value]
}

export function logolyticsPostgresConnectionAttributes(client: object | undefined, callerPhase?: string): Attributes {
  // pg assigns processID on backend key exchange. Do not query for a PID or read the cancel key.
  const pid = (client as { processID?: unknown } | undefined)?.processID
  const attrs: Attributes = {}
  if (typeof pid === 'number' && Number.isSafeInteger(pid) && pid > 0) {
    attrs['db.postgresql.backend_pid'] = pid
  }
  if (callerPhase && callerPhase !== 'unphased' && /^[a-zA-Z_][a-zA-Z0-9_.]{0,119}$/.test(callerPhase)) {
    attrs['sara.db.caller_phase'] = callerPhase
  }
  return attrs
}

export function beginLogolyticsQuery(args: unknown[], client?: object, readCallerPhase?: () => string,
  readCallerSite?: (sql: unknown) => string | undefined) {
  let timing: ChatTurnTiming | undefined
  try {
    const active = chatTurn.getStore()
    if (active && !active.closed && active.timeline) timing = active
  } catch { timing = undefined }
  const finish = beginLogolyticsSpan('sara.db.query')
  const delivery = currentKnowledgeRead()
  // Capture before dispatch. The pool may complete this query in another read's context.
  const read = delivery ?? currentChatRead()
  if (!finish && !read && !timing) return undefined
  const startedAt = performance.now()
  const started = delivery ? knowledgeClockMs() : undefined
  let querySequence: number | undefined
  try {
    if (timing) {
      querySequence = timing.querySequence + 1
      timing.querySequence = querySequence
    }
  } catch { querySequence = undefined }
  const [query, parameters] = args
  // Read before dispatch, like the read identity: the pool may complete in another caller's context.
  let site: string | undefined
  try {
    if (timing) site = readCallerSite?.(typeof query === 'string' ? query : (query as { text?: unknown } | undefined)?.text)
  } catch { site = undefined }
  const attrs: Attributes = { 'db.system.name': 'postgresql' }
  try {
    Object.assign(attrs, logolyticsPostgresConnectionAttributes(client, readCallerPhase?.()))
    const config = query && typeof query === 'object' ? query as { text?: unknown; values?: unknown } : undefined
    const text = typeof query === 'string' ? query : config?.text
    if (typeof text === 'string') {
      attrs['db.query.fingerprint'] = hmac(text)
      attrs['db.operation.name'] = text.trimStart().match(/^(select|insert|update|delete|merge|with|begin|start|commit|rollback|listen|unlisten|notify|set)\b/i)?.[1]?.toUpperCase() ?? 'OTHER'
    }
    if (read?.readId) attrs['sara.read_id'] = read.readId
    if (read?.attempt != null) attrs['sara.read_attempt'] = read.attempt
    if (read?.page != null) attrs['sara.read_page'] = read.page
    if (delivery?.recipientId) attrs['sara.recipient_id'] = delivery.recipientId
    const values = config?.values ?? parameters
    if (finish && (values === undefined || typeof values === 'function' || Array.isArray(values))) {
      attrs['db.query.parameter_fingerprint'] = hmac(JSON.stringify(stableParameter(
        Array.isArray(values) ? values : [],
      )))
    }
    const authority = finish && getDatabaseTenantContext()
    if (authority) attrs['db.query.authority_fingerprint'] = hmac(JSON.stringify([
      authority.tenantId, authority.userId, authority.tenantRole, authority.isPlatformAdmin,
    ]))
    const revision = current.getStore()?.sourceRevision
    if (revision) attrs['db.query.source_revision'] = revision
    attrs['sara.db.fingerprint_scope'] = fingerprintKeyScope
  } catch { attrs['sara.db.fingerprint_incomplete'] = true }
  return (error: unknown, result?: unknown) => {
    const rows = result && typeof result === 'object' ? result as { rowCount?: unknown; rows?: unknown } : undefined
    if (Array.isArray(rows?.rows)) attrs['db.response.returned_rows'] = rows.rows.length
    if (typeof rows?.rowCount === 'number') attrs['sara.db.command_row_count'] = rows.rowCount
    if (Array.isArray(result)) attrs['sara.db.multi_statement_result'] = true
    try {
      if (timing && querySequence !== undefined && !timing.closed && timing.timeline) {
        const operation = attrs['db.operation.name']
        const fingerprint = attrs['db.query.fingerprint']
        const phase = attrs['sara.db.caller_phase']
        appendQuery(timing, {
          operation: typeof operation === 'string' ? operation : undefined,
          phase: typeof phase === 'string' ? phase : undefined,
          fingerprint: typeof fingerprint === 'string' ? fingerprint : undefined,
          durationMs: performance.now() - startedAt,
          rows: Array.isArray(rows?.rows) ? rows.rows.length : undefined,
          commandRowCount: typeof rows?.rowCount === 'number' ? rows.rowCount : undefined,
          status: error ? 'error' : 'success',
          readId: read?.readId ?? undefined,
          readPage: read?.page ?? undefined,
          readAttempt: read?.attempt ?? undefined,
          site,
        }, querySequence)
      }
    } catch { /* Query diagnostics never own query behavior. */ }
    if (delivery?.readId) {
      const pid = attrs['db.postgresql.backend_pid']
      const fingerprint = attrs['db.query.fingerprint']
      logKnowledgeDelivery(delivery, 'sql', 'pending', error ? 'sql_failed' : 'sql_complete', started, {
        ...(typeof pid === 'number' ? { pid } : {}),
        // The wire does not return pg_stat_statements.queryid. Preserve the native
        // Logolytics statement identity and its namespace, never infer a server ID.
        ...(typeof fingerprint === 'string' ? { queryid: fingerprint, queryIdSource: 'logolytics' } : {}),
      })
    }
    finish?.(attrs, Boolean(error))
  }
}

export function watchLogolyticsQuery<T extends { query: (...args: any[]) => any }>(
  client: T, before?: (query: unknown) => ((failed?: boolean) => void) | null, readCallerPhase?: () => string,
  readCallerSite?: (sql: unknown) => string | undefined,
) {
  const query = client.query
  client.query = function (this: T, ...args: any[]) {
    const finishExisting = before?.(args[0])
    const finishTiming = beginLogolyticsTurnPhase('database', 'query', args[0], readCallerPhase)
    const finish = beginLogolyticsQuery(args, this, readCallerPhase, readCallerSite)
    if (!finishExisting && !finishTiming && !finish) return query.apply(this, args)
    const settle = (error?: unknown, result?: unknown) => {
      finishTiming?.()
      finishExisting?.(Boolean(error))
      finish?.(error, result)
    }
    const callback = args.at(-1)
    if (typeof callback === 'function') {
      args[args.length - 1] = function (this: unknown, ...results: any[]) {
        settle(results[0], results[1])
        return callback.apply(this, results)
      }
    }
    try {
      const result = query.apply(this, args)
      if (typeof callback !== 'function') {
        if (result && typeof result.then === 'function') void result.then(
          (value: unknown) => settle(undefined, value), (error: unknown) => settle(error))
        else if (result && typeof result.once === 'function') {
          result.once('end', (value: unknown) => settle(undefined, value))
        } else settle()
      }
      return result
    } catch (error) {
      settle(error)
      throw error
    }
  } as T['query']
}

/** One authenticated, completed answer. Browser time starts at stream session start, on a
 * different clock from turn creation. No release may inspect another release's files. */
export async function readCompletedBrowserTiming(input: {
  tenantId: string; userId: string; turnId: string; workerBuild: string; requestKey: string
}): Promise<number | null> {
  const { tenantId, userId, turnId, workerBuild, requestKey } = input
  if (!root || workerBuild !== buildCommit || !/^[0-9a-f]{40}$/i.test(workerBuild) ||
      ![tenantId, userId, turnId, requestKey].every(value => uuidPattern.test(value))) return null
  const directory = join(root, 'chat-turn-parts', turnId)
  try {
    const names = (await readdir(directory)).filter(name => /^worker-[a-f0-9-]+\.json$/.test(name))
    if (names.length !== 1) return null
    const [worker, sample] = await Promise.all([names[0]!, 'browser-' + userId + '.json']
      .map(async name => JSON.parse(await readFile(join(directory, name), 'utf8'))))
    if (![worker, sample].every(part => part?.schemaVersion === 1 && part.tenantId === tenantId && part.turnId === turnId) ||
        worker.workerBuild !== workerBuild || worker.jobKind !== 'chat' || worker.diagnostics?.terminal?.status !== 'completed' ||
        !worker.firstTextTimings || sample.userId !== userId || sample.messageRequestKey !== requestKey) return null
    const ms = sample.browser?.firstTextRenderedMs
    return Number.isFinite(ms) && ms >= 0 && worker.browser?.firstTextRenderedMs === ms ? ms : null
  } catch { return null }
}
