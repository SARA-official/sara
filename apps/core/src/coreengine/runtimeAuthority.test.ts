import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

const coreRoot = join(__dirname, '..')
const authority = readFileSync(join(__dirname, 'runtimeAuthority.ts'), 'utf8')
const taskTools = readFileSync(
  join(coreRoot, 'ai-employees/canonical/tools/executor/taskTools.ts'),
  'utf8'
)
const loop = readFileSync(join(coreRoot, 'ai-employees/canonical/runtime/loop.ts'), 'utf8')

/**
 * Slice the region between two source anchors, failing loudly when an anchor no longer
 * resolves. A missing start anchor makes `indexOf` return -1, and `slice(-1, end)` then
 * yields '' — every `not.toContain` over that region would pass for free. The explicit
 * bounds checks keep this file's source-text guards falsifiable when the sources move.
 */
function regionBetween(source: string, startAnchor: string, endAnchor: string): string {
  const start = source.indexOf(startAnchor)
  expect(start, `start anchor no longer present in source: ${startAnchor}`).toBeGreaterThan(-1)
  const end = source.indexOf(endAnchor, start)
  expect(end, `end anchor no longer present after start anchor: ${endAnchor}`).toBeGreaterThan(
    start
  )
  return source.slice(start, end)
}

function caseBody(name: string, next: string): string {
  return regionBetween(taskTools, `case '${name}'`, `case '${next}'`)
}

describe('CoreEngine runtime authority no-bypass boundary', () => {
  it('routes both model-selected stops through the typed authority without direct adapter writes', () => {
    for (const body of [
      caseBody('person_question_ask', 'task_wait'),
      caseBody('task_wait', 'task_create'),
    ]) {
      expect(body).toContain('coreEngineRuntimeAuthority.execute(db, {')
      expect(body).toContain("type: 'runtime.wait.authorize'")
      expect(body).not.toContain('db.transaction()')
      expect(body).not.toContain("insertInto('task_comment')")
      expect(body).not.toContain("insertInto('agent_session_ask')")
      expect(body).not.toContain('openWait({')
    }
  })

  it('does not let the loop reproduce an authority-owned ask/dependency park', () => {
    const body = regionBetween(
      loop,
      "if (!toolResultIsError && toolCall.name === 'person_question_ask') {",
      "if (normalizeLegacyToolName(toolCall.name) === 'task_result_finalize') {"
    )
    // The region has to span both authority-owned parks, not just the ask handler.
    expect(body).toContain("toolCall.name === 'task_wait'")
    expect(body).not.toContain('parkCanonicalSessionForWait({')
  })
})

describe('CoreEngine runtime authority atomicity', () => {
  it('keeps every authoritative write in one transaction and fanout after commit', () => {
    expect(authority.match(/db\.transaction\(\)\.execute/g)).toHaveLength(1)
    for (const write of [
      "insertInto('task_comment')",
      "insertInto('agent_session_ask')",
      'waitService.openWait({',
      "updateTable('agent_session_run')",
      "updateTable('agent_session')",
      "insertInto('action_log')",
      'agent_loop_version: session.agent_loop_version',
      'core_engine_idempotency_key: idempotencyKey',
      'persistRuntimeEventInTransaction(',
    ]) {
      expect(authority).toContain(write)
    }
    expect(authority.indexOf('const committed = await db.transaction()')).toBeLessThan(
      authority.indexOf('const fanout = createRuntimeEventDualWriteFanout')
    )
  })

  it('uses the locked Task row as the write fence instead of round-tripping its timestamp through Date', () => {
    expect(authority).toContain(".selectFrom('task')")
    expect(authority).toContain('.forUpdate()')
    expect(authority).not.toContain(".where('updated_at', '=', task.updated_at)")
    expect(authority).toContain('RUNTIME_WAIT_TASK_OCC_MISMATCH')
  })

  it('has one explicit CoreEngine intent-policy-action contract with journal evidence', () => {
    expect(authority).toContain("type: 'runtime.wait.authorize'")
    expect(authority).toContain('authorizeRuntimeWaitPolicy(command)')
    expect(authority).toContain("policy_key: 'core.runtime.model_selected_task_wait.v1'")
    expect(authority).toContain('policy_evidence: policyEvidence')
    expect(authority).toContain('return executeAuthorizedRuntimeWaitAction(db, intent.command)')
  })

  it('persists only an exact same-run subprocess dependency selected by the model', () => {
    expect(caseBody('task_wait', 'task_create')).toContain(
      'dependencySubprocessId: payload.dependency_subprocess_id ?? null'
    )
    expect(authority).toContain(".selectFrom('agent_subprocess_dispatch')")
    expect(authority).toContain(".where('parent_session_id', '=', command.sessionId)")
    expect(authority).toContain(".where('parent_run_id', '=', command.runId)")
    expect(authority).toContain('RUNTIME_WAIT_SUBPROCESS_BINDING_INVALID')
    expect(authority).toContain('RUNTIME_WAIT_DEPENDENCY_TARGET_REQUIRED')
    expect(authority).toContain(
      'dependency_subprocess_id: command.intent.dependencySubprocessId ?? null'
    )
  })

  it('quietly parks only after validating the exact pending future Task due wake', () => {
    const dueValidation = regionBetween(
      authority,
      "if (command.intent.kind === 'task_due_date') {",
      'const now = new Date()'
    )
    expect(dueValidation).toContain('buildTaskDueWakeCauseId')
    expect(dueValidation).toContain('taskDueWakeSourceFromPayload(payload)')
    expect(dueValidation).toContain('source.dueDateToken !== task.due_date_token')
    expect(dueValidation).toContain('source.assignmentVersion !== task.assignment_version')
    expect(dueValidation).toContain('mandateVersion: source.mandateVersion')
    expect(dueValidation).toContain(".where('processed_at', 'is', null)")
    expect(dueValidation).toContain('RUNTIME_WAIT_TASK_DUE_DATE_CHANGED')
    expect(dueValidation).toContain('RUNTIME_WAIT_TASK_DUE_WAKE_NOT_PENDING')
    expect(dueValidation).not.toContain("insertInto('task_comment')")
    expect(dueValidation).not.toContain("updateTable('task')")
    expect(authority).toContain('supersedeFutureSessionTimerWakeCauses({')
    expect(authority).toContain('waitId: openedWait?.requestId ?? null')
  })

  it('does not replay best-effort legacy fanout for an idempotency journal hit', () => {
    expect(authority).toContain('...(waitEventDraft ? [waitEventDraft.event_id] : [])')
    expect(authority).toContain('return { result: replay, events: [] }')
    expect(authority).toContain('for (const event of committed.events)')
    expect(authority).toContain("createRuntimeEventFanoutErrorReporter('coreengine_runtime_wait')")
  })

  it('fences authority by session, run lease generation, step, tool call, and normalized input', () => {
    for (const fence of [
      'expectedSessionVersion',
      'runLeaseOwner',
      'runLeaseGeneration',
      'stepId',
      'toolCallId',
      'normalizedInput',
    ]) {
      expect(authority).toContain(fence)
    }
  })

  it('settles the exact durable step before terminalizing its run without fabricated latency', () => {
    const stepWrite = authority.indexOf(".updateTable('agent_session_step')")
    const runWrite = authority.indexOf(".updateTable('agent_session_run')")
    expect(stepWrite).toBeGreaterThan(-1)
    expect(stepWrite).toBeLessThan(runWrite)
    expect(authority).toContain(".where('lease.lease_expires_at', '>', stepWriteAt)")
    expect(authority).toContain(".where('lease_expires_at', '>', terminalWriteAt)")
    expect(authority).not.toContain('latency_ms: 0')
  })

  it('lets the loop skip generic settlement only after exact durable authority verification', () => {
    expect(loop).toContain('await hasExactAuthoritySettledStep({')
    expect(loop).toContain('? writeAheadStepId')
    expect(loop).toContain(': await settleStepRecord({')
  })

  it('rejects malformed non-JSON command values before fingerprinting', () => {
    expect(authority).toContain(
      "if (current === undefined) throw new Error('RUNTIME_WAIT_COMMAND_NOT_JSON')"
    )
    expect(authority).toContain('if (visiting.has(current))')
    expect(authority).toContain('!Number.isFinite(current)')
  })
})
