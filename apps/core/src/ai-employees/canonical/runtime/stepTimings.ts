import { AsyncLocalStorage } from 'node:async_hooks'
import type { DatabaseTrafficClass } from '../../../config/database-connection-scope'
import { beginLogolyticsTurnPhase, markChatTurn, currentKnowledgeRead, logKnowledgeDelivery } from '../../../observability/logolytics'
import { beginChatPreparationStage } from './chatPreparationStatus'

type Phase = { values: Record<string, number>; prefix: string; started: number; active: boolean }
type Sampler = { active: Set<Phase>; timer: ReturnType<typeof setInterval>; sample: () => void }
type WriteMeasurement = {
  metrics: Record<string, number>
  rootValues: Record<string, number>
  open: boolean
  enabled: boolean
  sealed: boolean
  owner?: string
}
export type ExecutorStopCheckSite = 'entry' | 'dispatch' | 'return_success' | 'return_error' | 'other'

type Scope = {
  origin: number
  values: Record<string, number>
  phases: Phase[]
  sampler: Sampler
  writes: WriteMeasurement
  executorStopCheckSite?: ExecutorStopCheckSite
}

// Numeric diagnostics only; nested dispatches keep separate values while sharing one sampler.
const current = new AsyncLocalStorage<Scope>()
const brokerEmailRead = new AsyncLocalStorage<{ values: Record<string, number>; open: boolean }>()
const stepMemos = new WeakMap<Record<string, number>, Map<string, Promise<unknown>>>()
const SAMPLE_MS = 20

/** Reuse work only within the current step; failed work can be retried. */
export function stepScopedMemo<T>(key: string, make: () => Promise<T>): Promise<T> {
  const values = current.getStore()?.values
  if (!values) return make()
  let memo = stepMemos.get(values)
  if (!memo) { memo = new Map(); stepMemos.set(values, memo) }
  const existing = memo.get(key)
  if (existing) return existing as Promise<T>
  let pending: Promise<T>
  try { pending = make() } catch (error) { return Promise.reject(error) }
  const promise = pending.catch(error => {
    if (memo!.get(key) === promise) memo!.delete(key)
    throw error
  })
  memo.set(key, promise)
  return promise
}

/** Background work must record its own timings instead of mutating the originating turn. */
export function withoutStepTimings<T>(fn: () => T): T {
  return current.exit(fn)
}

function createSampler(): Sampler {
  const active = new Set<Phase>()
  let expected = performance.now() + SAMPLE_MS
  const sample = () => {
    const now = performance.now()
    if (now < expected) return
    const due = expected
    expected = now + SAMPLE_MS
    for (const phase of active) {
      const key = `${phase.prefix}_event_loop_delay_max_ms`
      const delay = Math.max(0, now - Math.max(due, phase.started + SAMPLE_MS))
      phase.values[key] = Math.max(phase.values[key] ?? 0, delay)
    }
  }
  const timer = setInterval(sample, SAMPLE_MS)
  timer.unref()
  return { active, timer, sample }
}

export async function withStepTimings<T>(values: Record<string, number>, work: () => Promise<T>): Promise<T> {
  const parent = current.getStore()
  const sampler = parent?.sampler ?? createSampler()
  const parentWrites = parent?.writes.open ? parent.writes : undefined
  const writes = parentWrites ?? { metrics: {
    write_statements_before_final: 0, write_statements_after_final: 0,
    write_statements_final_sealed: 0, write_statements_measurement_complete: 0,
    write_statements_recognition_complete: 1,
  }, rootValues: values, open: true, enabled: false, sealed: false }
  try {
    return await current.run({ origin: performance.now(), values, phases: parent?.phases ?? [], sampler, writes, executorStopCheckSite: parent?.executorStopCheckSite }, work)
  } finally {
    const read = currentKnowledgeRead()
    if (read) {
      const revisionMs = values['knowledge.atomic.revision_ms']
      const rankMs = values['knowledge.atomic.rank_ms']
      const semanticRankMs = values['knowledge.atomic.semantic_rank_ms']
      if (revisionMs !== undefined) logKnowledgeDelivery(read, 'revision', 'pending', 'revision_measured',
        undefined, { revisionMs })
      if (rankMs !== undefined) logKnowledgeDelivery(read, 'rank', 'pending', 'rank_measured',
        undefined, { rankMs })
      if (semanticRankMs !== undefined) logKnowledgeDelivery(read, 'rank', 'pending', 'semantic_rank_measured',
        undefined, { rankMs: semanticRankMs })
    }
    if (!parentWrites) {
      writes.open = false
      if (writes.enabled) publishWriteMetric(writes, 'write_statements_measurement_closed', 1)
    }
    if (!parent) clearInterval(sampler.timer)
  }
}

function publishWriteMetric(state: WriteMeasurement, key: string, value: number): void {
  state.metrics[key] = value
  try { state.rootValues[key] = value } catch { /* Diagnostics cannot fail a database operation. */ }
}

function enableWriteMeasurement(state: WriteMeasurement): void {
  if (state.enabled) return
  state.enabled = true
  for (const [key, value] of Object.entries(state.metrics)) publishWriteMetric(state, key, value)
}

function addWriteMetric(state: WriteMeasurement, key: string, value = 1): void {
  publishWriteMetric(state, key, (state.metrics[key] ?? 0) + value)
}

function updateWriteMeasurementCompleteness(state: WriteMeasurement): void {
  publishWriteMetric(state, 'write_statements_measurement_complete', Number(
    state.sealed && (state.metrics.write_statements_before_final_pending ?? 0) === 0
  ))
}

/**
 * Capture this once for the server-owned tenant/run. Call ONLY after that run's authoritative
 * final reply transaction committed, never on Working, first token or a failed writer. A nested
 * run cannot seal its parent's counter. Owner identity stays in memory and never enters metrics.
 */
export function createWriteStatementsFinalFence(owner: string): () => void {
  const state = current.getStore()?.writes
  if (!state?.open) return () => undefined
  enableWriteMeasurement(state)
  if (typeof owner !== 'string' || !owner.trim()) return () => {
    if (state.open && !state.sealed) addWriteMetric(state, 'write_statements_final_fence_owner_conflicts')
  }
  state.owner ??= owner
  const ownsMeasurement = state.owner === owner
  return () => {
    if (!state.open || state.sealed) return
    if (!ownsMeasurement) {
      addWriteMetric(state, 'write_statements_final_fence_owner_conflicts')
      return
    }
    state.sealed = true
    publishWriteMetric(state, 'write_statements_final_sealed', 1)
    publishWriteMetric(state, 'write_statements_before_final_pending_at_final',
      state.metrics.write_statements_before_final_pending ?? 0)
    updateWriteMeasurementCompleteness(state)
  }
}

export function hasStepWriteStatementMeasurement(): boolean {
  return current.getStore()?.writes.open === true
}

export interface StepWriteStatementDescription {
  kind: 'write' | 'unknown'
  operation: string
  /** Metadata identifiers only: never compiled SQL, parameter values or a query hash. */
  table: string
  site: string
  legacyWriteClass: boolean
}

/**
 * Counts executor invocations, including queued and failed writes. An invocation belongs to the
 * side of the final fence on which it STARTED; a pending invocation is not claimed as completed.
 * This is not a physical PostgreSQL commit clock. Unknown SQL coverage has its own explicit flag.
 */
export function beginStepWriteStatementMeasurement(
  description: StepWriteStatementDescription
): ((outcome: 'succeeded' | 'failed') => void) | null {
  const state = current.getStore()?.writes
  if (!state?.open) return null
  enableWriteMeasurement(state)
  const started = performance.now()
  const side = state.sealed ? 'after_final' : 'before_final'
  const prefix = description.kind === 'write' ? `write_statements_${side}` : `unclassified_statements_${side}`
  addWriteMetric(state, prefix)
  addWriteMetric(state, `${prefix}_pending`)
  if (description.kind === 'unknown' && !state.sealed) {
    publishWriteMetric(state, 'write_statements_recognition_complete', 0)
  }
  if (description.legacyWriteClass) addWriteMetric(state, `write_statement_class_${side}`)
  const detail = description.kind === 'write'
    ? `${prefix}.site.${description.site}.${description.operation}.${description.table}` : null
  if (detail) {
    addWriteMetric(state, `${detail}.calls`)
    if (description.site === 'unknown') addWriteMetric(state, `${prefix}_unknown_sites`)
    if (description.table.split('+').includes('unknown')) addWriteMetric(state, `${prefix}_unknown_tables`)
  }
  let settled = false
  return outcome => {
    // Detached work cannot continue mutating the turn's already-persisted diagnostics.
    if (settled || !state.open) return
    settled = true
    const elapsed = Math.max(0, performance.now() - started)
    addWriteMetric(state, `${prefix}_pending`, -1)
    addWriteMetric(state, `${prefix}_${outcome}`)
    addWriteMetric(state, `${prefix}_sum_ms`, elapsed)
    if (detail) {
      addWriteMetric(state, `${detail}.${outcome}`)
      addWriteMetric(state, `${detail}.sum_ms`, elapsed)
    }
    if (description.kind === 'write' && side === 'before_final' && state.sealed) {
      addWriteMetric(state, 'write_statements_before_final_completed_after_final')
    }
    updateWriteMeasurementCompleteness(state)
  }
}

// Keep the numeric duration intact. The observer reads the ID beside it, including
// when the reply writer takes a snapshot from a nested tool scope.
const memoryReadKey = 'context.memory.readId'
export function recordMemoryReadId(readId: string): void {
  const scope = current.getStore()
  if (scope) Object.assign(scope.values, { [memoryReadKey]: readId })
}

export function markStepTiming(key: string): void {
  const scope = current.getStore()
  if (scope) scope.values[key] = performance.now() - scope.origin
}

/** Content-free diagnostics measured outside an await (for example a graph cache hit). */
export function recordStepTiming(key: string, value: number): void {
  const scope = current.getStore()
  if (scope && Number.isFinite(value)) scope.values[key] = value
}

// A timed-out knowledge transaction can end between phases. Record zero work only
// for phases never entered in this step. Parent turn timings belong to other reads.
export function recordKnowledgeReadDeadline(): void {
  const values = current.getStore()?.values
  if (!values) return
  values['knowledge.atomic.deadline_reached'] = 1
  for (const phase of ['object_links', 'resolution', 'chat_origins', 'mail_senders', 'revision']) {
    const prefix = 'knowledge.atomic.' + phase
    if (values[prefix + '_calls'] === undefined && values[prefix + '_ms'] === undefined) {
      values[prefix + '_calls'] = 0
      values[prefix + '_ms'] = 0
    }
  }
}

export function withExecutorStopCheckSite<T>(site: ExecutorStopCheckSite, work: () => T): T {
  const scope = current.getStore()
  return scope ? current.run({ ...scope, executorStopCheckSite: site }, work) : work()
}

export function recordStopCheckSelect(table: 'agent_session' | 'agent_session_run'): void {
  const scope = current.getStore()
  if (!scope) return
  const site = scope.executorStopCheckSite ? `executor.${scope.executorStopCheckSite}` : 'loop'
  const values = scope.phases.find(phase => phase.prefix === 'turn.execution')?.values ?? scope.values
  const key = `stop_check.${site}.${table}_selects`
  values[key] = (values[key] ?? 0) + 1
}

/** One stop/lease check answered by the shared run stop state, counted per check site. */
export function recordStopCheckShared(readPerformed: boolean): void {
  const scope = current.getStore()
  if (!scope) return
  const site = scope.executorStopCheckSite ? `executor.${scope.executorStopCheckSite}` : 'loop'
  const values = scope.phases.find(phase => phase.prefix === 'turn.execution')?.values ?? scope.values
  const key = `stop_check.${site}.shared_calls`
  values[key] = (values[key] ?? 0) + 1
  if (readPerformed) values['run_stop_state.read_calls'] = (values['run_stop_state.read_calls'] ?? 0) + 1
}

/** Separate concurrent internal email reads without putting diagnostics into source results or cursors. */
export async function collectBrokerEmailReadTimings<T>(values: Record<string, number>, work: () => Promise<T>): Promise<T> {
  const scope = { values, open: true }
  try {
    return await brokerEmailRead.run(scope, work)
  } finally {
    scope.open = false
  }
}

export function addBrokerEmailReadMetric(key: string, value: number): void {
  const scope = brokerEmailRead.getStore()
  if (!scope?.open) return
  const metric = `email_read.${key}`
  scope.values[metric] = (scope.values[metric] ?? 0) + value
}

/** Keep the original promise and observe both outcomes, including a rejected native page. */
export function timeBrokerEmailRead<T>(key: string, work: () => Promise<T>, finished?: (at: number) => void): Promise<T> {
  const scope = brokerEmailRead.getStore()
  if (!scope?.open) return work()
  const started = performance.now()
  addBrokerEmailReadMetric(`${key}_calls`, 1)
  const settle = (succeeded: boolean) => {
    if (!scope.open) return
    const now = performance.now()
    addBrokerEmailReadMetric(`${key}_ms`, now - started)
    addBrokerEmailReadMetric(`${key}_${succeeded ? 'completed' : 'failed'}`, 1)
    finished?.(now)
  }
  try {
    const pending = work()
    void pending.then(() => settle(true), () => settle(false))
    return pending
  } catch (error) {
    settle(false)
    throw error
  }
}

/** The authoritative reply writer may settle a step before the outer loop can persist it. */
export function currentStepTimingsSnapshot(): Record<string, number> {
  const scope = current.getStore()
  if (!scope) return {}
  const values = Object.assign({}, ...scope.phases.map(phase => phase.values), scope.values)
  const root = scope.phases.find(phase => phase.prefix === 'turn.execution')
    ?? scope.phases.find(phase => phase.prefix === 'worker.turn_db_scope')
  for (const [key, value] of Object.entries(root?.values ?? {})) {
    if (key.startsWith('turn.db.tenant_context_') || key.startsWith('turn.auth.tenant_decision_') ||
        key.startsWith('stop_check.') ||
        /^turn\.gateway\.(main|other|utility|nonutility_entry)\.scope_/.test(key)) values[key] = value
  }
  // Shared final-fence counters win over stale child snapshots from parallel tool branches.
  if (scope.writes.enabled) Object.assign(values, scope.writes.metrics)
  const snapshot = Object.fromEntries(Object.entries(values).filter((entry): entry is [string, number] =>
    typeof entry[1] === 'number' && Number.isFinite(entry[1])))
  const readId = values[memoryReadKey]
  return typeof readId === 'string' ? Object.assign(snapshot, { [memoryReadKey]: readId }) : snapshot
}

export async function timeStepAwait<T>(key: string, work: () => Promise<T>): Promise<T> {
  // A measured preparation phase of a chat turn is also what the chat shows as running.
  const endStage = beginChatPreparationStage(key)
  if (endStage) { const measured = work; work = async () => { try { return await measured() } finally { endStage() } } }
  // ProviderClientDispatcher accounts for its own attempts. Observe its existing network
  // awaits here, including when a Logolytics turn has no step timing scope.
  if (key === 'turn.gateway.main.http_dispatch_ms') markChatTurn('firstMainModel')
  const endModel = /^turn\.gateway\.(main|utility|other)\.(http_dispatch|response_body)_ms$/.test(key)
    ? beginLogolyticsTurnPhase('model') : undefined
  const awaited = endModel ? async () => {
    try {
      return await work()
    } finally {
      endModel()
    }
  } : work
  const scope = current.getStore()
  if (!scope) return awaited()
  // Start the Chat turn's wait counter before any branch (including Lean) can finish.
  // Actual feedback waits accumulate below; scopes that never start a turn stay unknown.
  if (key === 'turn.execution_ms') scope.values['turn.utility.feedback_wait_ms'] ??= 0
  const start = performance.now()
  const prefix = key.endsWith('_ms') ? key.slice(0, -3) : key
  const phase = { values: scope.values, prefix, started: start, active: true }
  const calls = `${prefix}_calls`
  scope.values[calls] = (scope.values[calls] ?? 0) + 1
  for (const metric of ['event_loop_delay_max_ms', 'pool_acquire_wait_ms', 'pool_acquire_calls']) {
    scope.values[`${prefix}_${metric}`] ??= 0
  }
  scope.sampler.active.add(phase)
  try {
    return await current.run({ ...scope, phases: [...scope.phases, phase] }, awaited)
  } finally {
    // A blocked loop can finish its phase before the interval callback gets a turn.
    // Sample the overdue interval here too, before removing this active phase.
    scope.sampler.sample()
    phase.active = false
    scope.sampler.active.delete(phase)
    scope.values[key] = (scope.values[key] ?? 0) + performance.now() - start
  }
}

export type StepPoolState = { total: number; idle: number; waiting: number }

export function recordStepTenantReadDecision(kind: 'hits' | 'misses' | 'fresh_calls'): void {
  const scope = current.getStore()
  if (!scope) return
  const root = scope.phases.find(phase => phase.prefix === 'turn.execution')
    ?? scope.phases.find(phase => phase.prefix === 'worker.turn_db_scope')
  const key = `turn.auth.tenant_decision_${kind}`
  for (const values of new Set([scope.values, ...(root ? [root.values] : [])])) {
    values[key] = (values[key] ?? 0) + 1
  }
}

/** Count actual four-GUC statements before changing their memoization semantics. */
export function recordStepTenantContextSet(kind: 'apply' | 'clear'): void {
  const scope = current.getStore()
  if (!scope) return
  const root = scope.phases.find(phase => phase.prefix === 'turn.execution')
    ?? scope.phases.find(phase => phase.prefix === 'worker.turn_db_scope')
  for (const values of new Set([scope.values, ...(root ? [root.values] : [])])) {
    const total = 'turn.db.tenant_context_set_calls'
    const detail = `turn.db.tenant_context_${kind}_calls`
    values[total] = (values[total] ?? 0) + 1
    values[detail] = (values[detail] ?? 0) + 1
  }
}

/** Existing server-owned phase only; no SQL, stack traces, tenant or user identifiers. */
export function currentStepDatabaseScopeProducer(): string {
  return current.getStore()?.phases.filter(phase => phase.active).at(-1)?.prefix ?? 'unphased'
}

export type StepScopeLeaseHolder = {
  phase: string; callClass: string; readOnly: boolean; assignedAt: number; releasedAt?: number
}

/** Worst boundary gauge per run; a later zero must not hide an earlier held transaction. */
export function recordStepDatabaseScopeLeaseState(
  prefix: string, held: number, released: number, holders: readonly StepScopeLeaseHolder[] = []
): () => void {
  const scope = current.getStore()
  if (!scope) return () => undefined
  const root = scope.phases.find(phase => phase.prefix === 'turn.execution')
    ?? scope.phases.find(phase => phase.prefix === 'worker.turn_db_scope')
  const stores = new Set([scope.values, ...(root ? [root.values] : [])])
  // Retain the old mixed MAIN gauge under an explicit name, rather than hiding it.
  const prefixes = prefix === 'turn.gateway.main' || prefix === 'turn.gateway.other'
    ? [prefix, 'turn.gateway.nonutility_entry'] : [prefix]
  const startedAt = performance.now()
  for (const values of stores) for (const label of prefixes) {
    const checks = `${label}.scope_lease_checks`
    values[checks] = (values[checks] ?? 0) + 1
    const heldKey = `${label}.scope_leases_held`
    values[heldKey] = Math.max(values[heldKey] ?? 0, held)
    const releasedKey = `${label}.scope_idle_leases_released`
    values[releasedKey] = (values[releasedKey] ?? 0) + released
    for (const holder of holders) {
      const key = `${label}.scope_holder.${holder.phase}.${holder.callClass}.${holder.readOnly ? 'read' : 'exclusive'}`
      values[`${key}.calls`] = (values[`${key}.calls`] ?? 0) + 1
      values[`${key}.age_max_ms`] = Math.max(values[`${key}.age_max_ms`] ?? 0, startedAt - holder.assignedAt)
    }
  }
  return () => {
    const finishedAt = performance.now()
    for (const values of stores) for (const label of prefixes) for (const holder of holders) {
      const key = `${label}.scope_holder.${holder.phase}.${holder.callClass}.${holder.readOnly ? 'read' : 'exclusive'}`
      // Intersection of this provider-call lifetime with the already-active DB consumer.
      // Not the whole holder lifetime, and not proof of a transaction for a plain SELECT.
      const overlap = Math.max(0, Math.min(holder.releasedAt ?? finishedAt, finishedAt) - startedAt)
      values[`${key}.overlap_ms`] = (values[`${key}.overlap_ms`] ?? 0) + overlap
      values[`${key}.overlap_max_ms`] = Math.max(values[`${key}.overlap_max_ms`] ?? 0, overlap)
    }
  }
}

/** Exact reviewed query invocations; root counters survive parallel context branches. */
export function recordStepDatabaseAuditedRead(site: string): void {
  const scope = current.getStore()
  if (!scope) return
  const key = `db_audited_read.${site}.calls`
  scope.values[key] = (scope.values[key] ?? 0) + 1
  const root = scope.phases.find(phase => phase.prefix === 'turn.execution')
    ?? scope.phases.find(phase => phase.prefix === 'worker.turn_db_scope')
  if (root) {
    const rootKey = `${root.prefix}.audited_read.${site}.calls`
    root.values[rootKey] = (root.values[rootKey] ?? 0) + 1
  }
}

/** Assignment -> release: identifies the holders, separately from their waiters. */
export function recordStepDatabaseScopeHold(readOnly: boolean, callClass: string): (assignedAt: number) => void {
  const scope = current.getStore()
  if (!scope) return () => undefined
  // Capture the producer before any await: the releasing branch must not supply
  // another producer's timing context. Only existing server-owned phase labels.
  const phases = scope.phases.filter(phase => phase.active)
  const producer = phases.at(-1)?.prefix ?? 'unphased'
  const root = phases.find(phase => phase.prefix === 'turn.execution')
    ?? phases.find(phase => phase.prefix === 'worker.turn_db_scope')
  let recorded = false
  return assignedAt => {
    if (recorded) return
    recorded = true
    const held = Math.max(0, performance.now() - assignedAt)
    const mode = readOnly ? 'read' : 'exclusive'
    const add = (values: Record<string, number>, key: string, amount: number) => {
      values[key] = (values[key] ?? 0) + amount
    }
    const record = (values: Record<string, number>, prefix: string) => {
      add(values, `${prefix}_hold_calls`, 1)
      add(values, `${prefix}_hold_ms`, held)
      add(values, `${prefix}_${mode}_hold_ms`, held)
      add(values, `${prefix}_class_${callClass}_hold_calls`, 1)
      add(values, `${prefix}_class_${callClass}_hold_ms`, held)
      const maximum = `${prefix}_class_${callClass}_hold_max_ms`
      values[maximum] = Math.max(values[maximum] ?? 0, held)
    }
    record(scope.values, 'db_scope')
    if (root) {
      const prefix = `${root.prefix}_connection_scope`
      record(root.values, prefix)
      // A single innermost producer per holder: these phase totals partition
      // holding time instead of adding overlapping outer await spans.
      const phasePrefix = `${prefix}_holder_phase_${producer}`
      add(root.values, `${phasePrefix}_calls`, 1)
      add(root.values, `${phasePrefix}_hold_ms`, held)
      add(root.values, `${phasePrefix}_${mode}_hold_ms`, held)
    }
  }
}

/** Total admission/resume latency; physical checkout retains its separate pool metric. */
export function recordStepDatabaseScopeQueueWait(
  leases: number = 1, readOnly: boolean = false, callClass: string = 'unclassified',
  trafficClass: DatabaseTrafficClass = 'background',
): (assignment?: { assignedAt: number; queued: boolean }) => void {
  const scope = current.getStore()
  const phases = scope?.phases
  if (!phases?.length) return () => undefined
  const start = performance.now()
  let recorded = false
  return assignment => {
    if (recorded) return
    recorded = true
    const elapsed = performance.now() - start
    const slotWait = assignment ? Math.max(0, Math.min(elapsed, assignment.assignedAt - start)) : undefined
    const resumeWait = slotWait === undefined ? undefined : elapsed - slotWait
    // One invocation-local split plus the two enclosing turn totals. Keep the
    // original aggregate untouched; do not turn scheduling delay into a PASS.
    const recordAssignment = (values: Record<string, number>, prefix: string) => {
      if (!assignment || slotWait === undefined || resumeWait === undefined) return
      for (const [key, value] of [
        ['slot_wait_ms', slotWait], ['assigned_resume_ms', resumeWait],
        ['queued_calls', Number(assignment.queued)], ['immediate_calls', Number(!assignment.queued)],
      ] as const) values[`${prefix}_${key}`] = (values[`${prefix}_${key}`] ?? 0) + value
      const classWait = `${prefix}_slot_wait_ms_class_${trafficClass}`
      values[classWait] = (values[classWait] ?? 0) + slotWait
    }
    const recordClass = (values: Record<string, number>, prefix: string) => {
      const key = `${prefix}_${callClass}`
      values[`${key}_calls`] = (values[`${key}_calls`] ?? 0) + 1
      values[`${key}_queue_ms`] = (values[`${key}_queue_ms`] ?? 0) + elapsed
      if (slotWait !== undefined) values[`${key}_slot_wait_ms`] = (values[`${key}_slot_wait_ms`] ?? 0) + slotWait
    }
    if (scope) {
      recordAssignment(scope.values, 'db_scope')
      recordClass(scope.values, 'db_scope_class')
    }
    for (const phase of phases) {
      if (!phase.active) continue
      const key = `${phase.prefix}_connection_scope_queue_ms`
      const maximum = `${phase.prefix}_connection_scope_queue_max_ms`
      const calls = `${phase.prefix}_connection_scope_calls`
      const clients = `${phase.prefix}_connection_scope_slots_max`
      phase.values[clients] = Math.max(phase.values[clients] ?? 0, leases)
      if (phase.prefix === 'attach_session') {
        const classClients = `${clients}_class_${trafficClass}`
        phase.values[classClients] = Math.max(phase.values[classClients] ?? 0, leases)
      }
      phase.values[key] = (phase.values[key] ?? 0) + elapsed
      phase.values[maximum] = Math.max(phase.values[maximum] ?? 0, elapsed)
      phase.values[calls] = (phase.values[calls] ?? 0) + 1
      const mode = readOnly ? 'read' : 'exclusive'
      const modePrefix = `${phase.prefix}_connection_scope_${mode}`
      phase.values[`${modePrefix}_calls`] = (phase.values[`${modePrefix}_calls`] ?? 0) + 1
      phase.values[`${modePrefix}_queue_ms`] = (phase.values[`${modePrefix}_queue_ms`] ?? 0) + elapsed
      if (phase.prefix === 'worker.turn_db_scope' || phase.prefix === 'turn.execution') {
        recordAssignment(phase.values, `${phase.prefix}_connection_scope`)
        recordClass(phase.values, `${phase.prefix}_connection_scope_class`)
      }
    }
  }
}

type StepPoolAcquisition = {
  requested?: StepPoolState
  returned?: StepPoolState
  clientKind?: 'new' | 'reused' | 'failed'
}

/** Capture at connect entry: pg callbacks may arrive through another async context. */
export function recordStepPoolWait(entry?: StepPoolState): (result?: StepPoolAcquisition) => void {
  const phases = current.getStore()?.phases
  if (!phases?.length) return () => undefined
  const start = performance.now()
  let recorded = false
  return (result) => {
    if (recorded) return
    recorded = true
    const elapsed = performance.now() - start
    for (const phase of phases) {
      if (!phase.active) continue
      const wait = `${phase.prefix}_pool_acquire_wait_ms`
      const calls = `${phase.prefix}_pool_acquire_calls`
      phase.values[wait] = (phase.values[wait] ?? 0) + elapsed
      phase.values[calls] = (phase.values[calls] ?? 0) + 1
      // These are sampled gauge extrema, never sums or a count of simultaneous borrowers.
      for (const state of [entry, result?.requested, result?.returned]) {
        if (!state) continue
        for (const [metric, value, minimum] of [
          ['total_max', state.total, false], ['idle_min', state.idle, true],
          ['waiting_max', state.waiting, false],
        ] as const) {
          if (!Number.isFinite(value) || value < 0) continue
          const key = `${phase.prefix}_pool_${metric}`
          const prior = phase.values[key]
          phase.values[key] = prior === undefined ? value : minimum ? Math.min(prior, value) : Math.max(prior, value)
        }
      }
      if (result?.clientKind) {
        for (const kind of ['new', 'reused', 'failed'] as const) {
          const key = `${phase.prefix}_pool_acquire_${kind}_calls`
          phase.values[key] = (phase.values[key] ?? 0) + Number(kind === result.clientKind)
        }
      }
    }
  }
}
