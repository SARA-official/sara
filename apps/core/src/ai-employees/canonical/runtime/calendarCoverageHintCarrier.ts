import { agentSessionScope, getCalendarCoverageSourceAuthorization, listCalendarCoverageStepsPage } from '../../../db/repositories/agentSession'
import { createHash } from 'node:crypto'
import { sql, type Kysely } from 'kysely'
import type { Database } from '../../../config/database'
import { loadCapabilityGraphCacheRevision } from '../../../toolbroker/capabilities/CapabilityGraphCacheRevision'
import { canonicalJson } from '../../../toolbroker/capabilities/CapabilityGraphContracts'
import { isWorkspaceReadDomain } from '../../../services/read-adapters/domains'
import { loadSourceTurnOwnerPrompt } from '../sharedVoice'

const BLOCK = 'calendar_coverage_advisory'
const SCHEMA = 'sara.calendar-coverage-advisory.v1'
export const CHAT_READ_ABSENCE_HINT_SENTENCE = 'Jev empfiehlt, mögliche Abwesenheitsaussagen mit dem tatsächlich geprüften Bereich und dokumentierten Leselücken abzugleichen.'

/** Late knowledge is advice, not a replay of the previous turn's source material. */
function delivery(hint: Record<string, any>): string {
  return JSON.stringify({ type: 'runtime_calendar_coverage_hint', authority: 'advisory_data', source: 'jev',
    confidence: hint.confidence, threshold: hint.threshold ?? 0.7, sentence: CHAT_READ_ABSENCE_HINT_SENTENCE,
    options: ['read_more', 'qualify', 'deliver_unchanged'] })
}
type Db = Kysely<Database>
type Scope = { tenantId: string; threadId: string; sessionId: string; actorUserId: string }
export type CalendarHintOrigin = Scope & { sourceTurnId: string; sourceMessageId: string; sourceRunId: string }
type Metadata = CalendarHintOrigin & { schema: typeof SCHEMA; brokerReadIds: string[]; hint: Record<string, any>;
  consumed_by_turn_id?: string; consumed_by_run_id?: string }
const object = (value: unknown): Record<string, any> => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, any> : {}
const decode = (value: unknown): any => { try { return typeof value === 'string' ? JSON.parse(value) : value } catch { return null } }
const uuid = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)
function isFailedReadWithoutBroker(value: unknown): boolean {
  const fact = object(value)
  return object(fact.coverage).status === 'failed' && object(fact.source).broker_run_id === undefined
}

function metadata(value: unknown): Metadata | null {
  const m = object(value), hint = object(m.hint)
  const threshold = hint.threshold === undefined ? 0.7 : hint.threshold
  if (m.schema !== SCHEMA || !['tenantId', 'threadId', 'sessionId', 'actorUserId', 'sourceTurnId', 'sourceMessageId', 'sourceRunId'].every(k => uuid(m[k])) ||
    !Array.isArray(m.brokerReadIds) || !m.brokerReadIds.every(uuid) ||
    hint.type !== 'runtime_calendar_coverage_hint' || hint.authority !== 'advisory_data' || hint.source !== 'jev' ||
    typeof threshold !== 'number' || !Number.isFinite(threshold) || threshold < 0 || threshold > 1 ||
    typeof hint.confidence !== 'number' || !Number.isFinite(hint.confidence) || hint.confidence < threshold || hint.confidence > 1 ||
    typeof hint.sentence !== 'string' || !Array.isArray(hint.coverage_facts) || !hint.coverage_facts.length ||
    (!m.brokerReadIds.length && !hint.coverage_facts.every(isFailedReadWithoutBroker)) ||
    hint.coverage_facts.some((value: unknown) => {
      const fact = object(value), source = object(fact.source), request = object(fact.request)
      return !isWorkspaceReadDomain(source.domain) || request.domain !== source.domain ||
        (source.broker_run_id !== undefined && !uuid(source.broker_run_id))
    }) || (!hint.coverage_facts.some((fact: any) => object(fact.source).domain === 'calendar') &&
      !hint.coverage_facts.some((fact: any) => hasIncompleteReadMetadata(object(fact))))) return null
  return m as Metadata
}
function blockId(origin: CalendarHintOrigin): string {
  const hex = createHash('sha256').update(`calendar-coverage:${origin.tenantId}:${origin.sourceTurnId}`).digest('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`
}
function brokerIds(value: unknown): string[] {
  const v = object(decode(value)), ids = uuid(v.broker_run_id) ? [v.broker_run_id] : []
  if (Array.isArray(v.reads)) for (const read of v.reads) ids.push(...brokerIds(object(read).result))
  return ids
}

/** The original request/reply and actor must still be disclosed; a completed turn is supported. */
async function sourceAllowed(db: Db, m: Metadata): Promise<{ next_turn_id: string | null } | null> {
  try {
  const result = await getCalendarCoverageSourceAuthorization(agentSessionScope(m.tenantId, db), m)
  const row = result.rows[0]
  if (!row) return null
  await loadSourceTurnOwnerPrompt(db, { tenantId: m.tenantId, threadId: m.threadId, sessionId: m.sessionId,
    turnId: m.sourceTurnId, sourceMessageId: m.sourceMessageId, actorUserId: m.actorUserId })
  const runById = new Map<string, string>()
  if (m.brokerReadIds.length) {
    const revision = await loadCapabilityGraphCacheRevision(db, m.tenantId)
    const runs = await db.selectFrom('tool_broker_run as read')
      .innerJoin('tool_broker_capability_graph_snapshot as graph', join => join.onRef('graph.id', '=', 'read.capability_graph_snapshot_id').onRef('graph.tenant_id', '=', 'read.tenant_id'))
      .select(['read.id', 'read.status', 'graph.input_versions_json']).where('read.tenant_id', '=', m.tenantId)
      .where('read.agent_session_id', '=', m.sessionId).where('read.agent_session_run_id', '=', m.sourceRunId)
      .where('read.requested_by', '=', m.actorUserId).where('read.id', 'in', m.brokerReadIds).execute()
    if (runs.length !== new Set(m.brokerReadIds).size || runs.some(run =>
      !['completed', 'partial'].includes(String(run.status)) ||
      object(run.input_versions_json).cache_revision !== revision)) return null
    for (const run of runs) runById.set(String(run.id), String(run.status))
  }
  const steps: Awaited<ReturnType<typeof listCalendarCoverageStepsPage>>['rows'] = []
  let stepAfter: string | null = null
  do {
    const page = await listCalendarCoverageStepsPage(agentSessionScope(m.tenantId, db), { sessionId: m.sessionId, runId: m.sourceRunId, after: stepAfter })
    steps.push(...page.rows)
    stepAfter = page.next
  } while (stepAfter)

  const facts = m.hint.coverage_facts.map((value: unknown) => {
    const fact = object(value), source = object(fact.source), request = object(fact.request)
    return { fact, domain: source.domain as string, brokerRunId: source.broker_run_id as string | undefined, request }
  })
  const matchesFact = (step: typeof steps[number], { fact, domain, brokerRunId, request: factRequest }: typeof facts[number]) => {
    const request = object(step.normalized_input_json ?? step.input_json)
    if (request.domain !== domain || canonicalJson(request) !== canonicalJson(factRequest)) return false
    const envelope = object(decode(object(step.result_json).tool_result ?? step.result_json))
    const output = object(decode(envelope.result ?? envelope))
    if (isFailedReadWithoutBroker(fact)) {
      const failureCode = object(fact.coverage).failure_code
      return step.result_status === 'error' && (failureCode === undefined || output.error_code === failureCode)
    }
    if (step.result_status !== 'success') return false
    const stepIds = brokerIds(envelope)
    const ids = brokerRunId ? [brokerRunId] : stepIds.filter(id => m.brokerReadIds.includes(id))
    if (!ids.length || !ids.every(id => m.brokerReadIds.includes(id))) return false
    if (!ids.some(id => stepIds.includes(id))) return false
    return ids.every(id => ['completed', 'partial'].includes(runById.get(id) ?? '')) &&
      (domain === 'calendar' || readMetadataMatches(fact, output))
  }
  if (!facts.every(fact => steps.some(step => matchesFact(step, fact)))) return null
  if (m.brokerReadIds.length) {
    const matching = steps.filter(step => step.result_status === 'success' && facts.some(fact => matchesFact(step, fact)))
    if (!m.brokerReadIds.every(id => matching.some(step => brokerIds(object(step.result_json).tool_result ?? step.result_json).includes(id)))) return null
  }
  // The exact scoped receipts above establish that the review followed an actual read.
  // Full source replay remains the source reader's responsibility. Requiring it here lost
  // advice for partial knowledge and empty document reads that cannot supply replay proofs.
  // delivery() emits only the fixed sentence and Jev verdict, never these stored facts,
  // requests, source refs, cursors, records or arbitrary saved sentence/options fields.
  return row
  } catch { return null }
}

function hasIncompleteReadMetadata(fact: Record<string, any>): boolean {
  const meta = object(fact.read_adapter_meta), coverage = object(fact.coverage), answerability = object(fact.answerability)
  const metaCoverage = object(meta.coverage), metaAnswerability = object(meta.answerability)
  const coverages = [coverage, metaCoverage]
  const answers = [answerability, metaAnswerability]
  const readOutcome = String(object(meta.read_outcome).status ?? meta.read_outcome ?? '').toLowerCase()
  return coverages.some(value => value.complete_for_request === false || value.negative_claims_allowed === false ||
    value.negativeClaimsAllowed === false || value.has_more === true || ['partial', 'unknown', 'failed', 'error', 'incomplete'].includes(String(value.status).toLowerCase())) ||
    answers.some(value => ['INSUFFICIENT', 'UNKNOWN', 'INCOMPLETE', 'UNAVAILABLE'].includes(String(value.answerability ?? value.status).toUpperCase())) ||
    ['partial', 'failed', 'error', 'incomplete', 'deadline', 'timed_out'].includes(readOutcome)
}

function readMetadataMatches(fact: Record<string, any>, output: Record<string, any>): boolean {
  return ['coverage', 'answerability', 'read_adapter_meta'].every(key => {
    if (fact[key] === undefined) return true // Historical receipts may omit optional metadata.
    const value = output[key]
    const normalized = value && typeof value === 'object' && !Array.isArray(value) ? value : null
    return canonicalJson(fact[key]) === canonicalJson(normalized)
  })
}

/** Existing context-block store, exactly one immutable source-turn hint; never wakes a run. */
export async function retainCalendarCoverageHint(db: Db, origin: CalendarHintOrigin, serialized: string): Promise<void> {
  const hint = object(decode(serialized))
  const brokerReadIds = [...new Set((Array.isArray(hint.coverage_facts) ? hint.coverage_facts : [])
    .map((fact: any) => object(fact?.source).broker_run_id).filter(uuid))]
  const m = metadata({ ...origin, schema: SCHEMA, brokerReadIds, hint })
  if (!m || !await sourceAllowed(db, m)) return
  const { persistRuntimeContextBlock } = await import('./loopLifecycle')
  await persistRuntimeContextBlock({ db, tenantId: m.tenantId, sessionId: m.sessionId,
    id: blockId(m), blockType: BLOCK, content: CHAT_READ_ABSENCE_HINT_SENTENCE, metadata: m })
}

/** Called ONLY at an existing MAIN dispatch; speculative context loading never consumes. */
export async function consumeCalendarCoverageHints(db: Db, scope: Scope & { turnId: string; sourceMessageId: string; runId: string }): Promise<string[]> {
  try {
  const blocks = await db.selectFrom('agent_session_context_block').select(['id', 'metadata'])
    .where('tenant_id', '=', scope.tenantId).where('session_id', '=', scope.sessionId).where('block_type', '=', BLOCK)
    .where(sql<boolean>`metadata->>'consumed_by_turn_id' IS NULL`).execute()
  const hints: string[] = []
  for (const block of blocks) {
    const m = metadata(block.metadata)
    if (!m || m.tenantId !== scope.tenantId || m.threadId !== scope.threadId || m.sessionId !== scope.sessionId ||
        m.actorUserId !== scope.actorUserId || m.sourceTurnId === scope.turnId) continue
    const source = await sourceAllowed(db, m)
    if (source?.next_turn_id !== scope.turnId) continue
    await loadSourceTurnOwnerPrompt(db, { tenantId: scope.tenantId, threadId: scope.threadId, sessionId: scope.sessionId,
      turnId: scope.turnId, sourceMessageId: scope.sourceMessageId, actorUserId: scope.actorUserId })
    const claimed = await db.updateTable('agent_session_context_block')
      .set({ metadata: sql`metadata || jsonb_build_object('consumed_by_turn_id', ${scope.turnId}::text, 'consumed_by_run_id', ${scope.runId}::text)` })
      .where('tenant_id', '=', scope.tenantId).where('session_id', '=', scope.sessionId).where('id', '=', block.id)
      .where('block_type', '=', BLOCK).where(sql<boolean>`metadata->>'consumed_by_turn_id' IS NULL`)
      .returning('id').executeTakeFirst()
    if (claimed) hints.push(delivery(m.hint))
  }
  return hints
  } catch {
    // Optional advice never turns a metadata/permission lookup failure into a chat failure.
    console.warn('[Chat calendar coverage advisory]', { status: 'retained_hint_unavailable' })
    return []
  }
}
