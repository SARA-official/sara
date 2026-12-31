import { insertAuthorizedArgumentRepairLog } from '../../../../db/repositories/agentSession'
import { agentSessionScope, getUnrepairedArgumentStep } from '../../../../db/repositories/agentSession'
import { randomUUID } from 'node:crypto'
import { sql } from 'kysely'
import { normalizationRepairSnapshot } from '../../../../ai-runtime/tools/ToolCallNormalizer'
import { redactSensitiveForPersistence } from '../../../../services/logging/SensitiveLogRedaction'
import { runWithDatabaseTenantContext } from '../../../../services/DatabaseTenantContext'
import { parseCanonicalAgentToolError } from '../contracts/errors'
import type { CanonicalAgentExecutorInput, Db } from './shared'
import { applyExecutionToolErrorContract } from './executionToolErrors'

export interface ArgumentRepairAttempt {
  stage: 'A' | 'C'
  before: unknown
  after: unknown
  reason: string
  durationMs: number
  outcome: 'pending' | 'executed_ok' | 'rejected' | 'to_model'
  errorCode?: string | null
  correctiveAction?: string | null
}

/** Keep all arguments, with explicit credential redaction instead of silent truncation. */
export const repairLogValue = redactSensitiveForPersistence

export function changedArgumentPaths(before: unknown, after: unknown, path: string[] = []): string[] {
  if (JSON.stringify(before) === JSON.stringify(after)) return []
  if (!before || !after || typeof before !== 'object' || typeof after !== 'object' ||
      Array.isArray(before) !== Array.isArray(after)) return [path.join('.') || '$']
  const left = before as Record<string, unknown>, right = after as Record<string, unknown>
  return [...new Set([...Object.keys(left), ...Object.keys(right)])]
    .flatMap(key => changedArgumentPaths(left[key], right[key], [...path, key]))
}

export function repairResultErrors(result: string): NonNullable<ReturnType<typeof parseCanonicalAgentToolError>>[] {
  const root = parseCanonicalAgentToolError(result, { includeStatusErrorObject: true })
  if (root) return [root]
  let value: unknown
  try { value = JSON.parse(result) } catch { return [] }
  const visit = (value: unknown): NonNullable<ReturnType<typeof parseCanonicalAgentToolError>>[] => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return []
    const object = value as Record<string, unknown>
    if (object.schema === 'canonical_agent_tool_error.v1') {
      const error = parseCanonicalAgentToolError(JSON.stringify(object))
      return error ? [error] : []
    }
    return ['entries', 'errors', 'results', 'reads', 'error', 'result', 'tool_result'].flatMap(key =>
      Array.isArray(object[key]) ? (object[key] as unknown[]).flatMap(visit) : visit(object[key]))
  }
  return visit(value)
}

/** Mandatory durable logging before effects; a persistence failure is never swallowed.
 * No runtime means a non-run caller: do not invent a run or store in business data.
 */
export class ToolArgumentRepairLog {
  private pending: string[] = []
  private attempted = false
  private currentPayload: unknown
  constructor(private db: Db, private input: Pick<CanonicalAgentExecutorInput, 'tenantId' | 'toolName' | 'payload' | 'runtime'>) { this.currentPayload = input.payload }

  async append(attempt: ArgumentRepairAttempt): Promise<void> {
    this.attempted = true
    const runtime = this.input.runtime
    if (!runtime?.runId) return
    const id = randomUUID()
    const before = repairLogValue(attempt.before), after = repairLogValue(attempt.after)
    await runWithDatabaseTenantContext({ tenantId: this.input.tenantId }, async () => {
      const inserted = await insertAuthorizedArgumentRepairLog(agentSessionScope(this.input.tenantId, this.db), {
        id, runId: runtime.runId, stepId: runtime.stepId, toolCallId: runtime.toolCallId,
        toolName: this.input.toolName, operation: this.operation(), stage: attempt.stage,
        fieldPaths: changedArgumentPaths(before, after), before, after, reason: String(repairLogValue(attempt.reason)),
        durationMs: attempt.durationMs, outcome: attempt.outcome,
        errorCode: attempt.errorCode, correctiveAction: attempt.correctiveAction == null ? null : String(repairLogValue(attempt.correctiveAction)),
      })
      if (inserted.rows.length !== 1) throw new Error('Argument repair log has no authorized run.')
    })
    if (attempt.outcome === 'pending') { this.pending.push(id); this.currentPayload = attempt.after }
  }

  private operation(): string | null {
    const payload = this.input.payload
    return payload && typeof payload === 'object' && 'operation' in payload && typeof payload.operation === 'string'
      ? payload.operation : null
  }

  async deterministic(before: unknown, after: unknown, repairs: readonly { kind: string; detail: string }[],
    schemaValid: boolean, durationMs: number): Promise<void> {
    this.currentPayload = after
    if (!repairs.length && schemaValid) return
    const snapshots = [...new Set(repairs.map(normalizationRepairSnapshot).filter(snapshot => snapshot !== undefined))]
    const first = snapshots[0]
    await this.append({ stage: 'A', before: first?.before ?? before, after,
      reason: repairs.length ? repairs.map(receipt => receipt.kind).join(',') : 'SCHEMA_VALIDATION_FAILED',
      durationMs: durationMs + snapshots.reduce((sum, snapshot) => sum + snapshot.durationMs, 0),
      outcome: schemaValid ? 'pending' : 'rejected',
      errorCode: schemaValid ? null : 'SCHEMA_VALIDATION_FAILED' })
  }

  async finish(result: string): Promise<void> {
    const errors = repairResultErrors(result)
    await this.settle(errors[0]?.error_code ?? null)
    if (errors.length) await this.append({ stage: 'C', before: this.currentPayload, after: errors,
      reason: errors.map(error => error.error_code).join(','), durationMs: 0, outcome: 'to_model',
      errorCode: errors[0]!.error_code,
      correctiveAction: errors.map(error => error.corrective_action).filter(Boolean).join('\n') })
  }

  async settle(errorCode: string | null): Promise<void> {
    if (!this.attempted || !this.pending.length) return
    await runWithDatabaseTenantContext({ tenantId: this.input.tenantId }, () => sql`
      update public.tool_argument_repair_log set outcome = ${errorCode ? 'rejected' : 'executed_ok'},
        result_error_code = ${errorCode}
      where tenant_id = ${this.input.tenantId}::uuid and run_id = ${this.input.runtime!.runId}::uuid
        and id in (${sql.join(this.pending.map(id => sql`${id}::uuid`))}) and outcome = 'pending'`.execute(this.db))
    this.pending = []
  }
}

/** Admission refusals never enter the executor. Settlement owns their durable C receipt;
 * an executor-produced receipt wins, so the same feedback is never counted twice.
 */
export async function recordUndispatchedArgumentRefusal(input: {
  db: Db; tenantId: string; runId: string; stepId: string; result: string
}): Promise<void> {
  const step = await getUnrepairedArgumentStep(agentSessionScope(input.tenantId, input.db), { runId: input.runId, stepId: input.stepId })
  if (!step) return
  const log = new ToolArgumentRepairLog(input.db, { tenantId: input.tenantId,
    toolName: step.tool_key as CanonicalAgentExecutorInput['toolName'], payload: step.input_json,
    runtime: { runId: input.runId, sessionId: step.session_id, stepId: input.stepId, toolCallId: step.tool_call_id } })
  await log.finish(applyExecutionToolErrorContract(step.tool_key, input.result))
}
