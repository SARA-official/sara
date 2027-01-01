import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely'
import * as schemaReadiness from './schemaReadiness'
import type { Database } from '../../../config/database'

import {
  beginStepRecord,
  settleStepRecord,
  ActionLogStepReconciler,
  CORE_ENGINE_BACKED_CANONICAL_TOOL_KEYS,
  CanonicalStepReconciler,
  VERSION_FENCED_CANONICAL_TOOL_KEYS,
  VersionFenceStepReconciler,
  extractCoreEngineActionLogId,
  repairCompletedArtifactCard,
} from './stepRecovery'
import { deriveStepRecoveryToolMetadata, type DurableStepRecord } from './StepRecoveryService'

/**
 * Unit coverage for the impure half of the durable step contract.
 *
 * The reconcilers are exercised against a chainable query-builder fake rather than a database: what
 * is under test here is the decision each adapter makes from a given set of rows, not Kysely's SQL
 * generation. The rows themselves, and the reconcilers running against real tables, are covered by
 * stepRecovery.integration.test.ts.
 */

type TableRows = Record<string, unknown[]>

/**
 * Minimal chainable stand-in for the Kysely query builder: every builder method returns the same
 * object, and the terminal methods answer from the rows configured for the table named in
 * `selectFrom`. It fakes only transport — no rule about which rows count lives in here.
 */
function fakeDb(rows: TableRows) {
  const state = { table: '' }
  const builder: Record<string, unknown> = {}
  const chain = new Proxy(builder, {
    get(_target, property: string) {
      if (property === 'selectFrom') {
        return (table: string) => {
          state.table = table
          return chain
        }
      }
      if (property === 'execute') {
        return async () => rows[state.table] ?? []
      }
      if (property === 'executeTakeFirst') {
        return async () => (rows[state.table] ?? [])[0] ?? undefined
      }
      if (property === 'then') return undefined
      return () => chain
    },
  })
  return chain as never
}

const AGENT_ID = 'agent-1'
const TENANT_ID = 'tenant-1'

function step(overrides: Partial<DurableStepRecord> = {}): DurableStepRecord {
  return {
    id: 'step-1',
    runId: 'run-1',
    stepIndex: 1,
    toolCallId: 'call-1',
    toolKey: 'task_status_move',
    attempt: 1,
    status: 'running',
    inputHash: null,
    checkpointJson: null,
    startedAt: new Date('2026-08-14T10:00:00.000Z'),
    completedAt: null,
    errorJson: null,
    coreEngineIdempotencyKey: 'core-key-1',
    ...overrides,
  }
}

describe('extractCoreEngineActionLogId', () => {
  it('reads the id out of a journaling tool result', () => {
    expect(
      extractCoreEngineActionLogId('task_create', JSON.stringify({ action_log_id: 'log-9' }))
    ).toBe('log-9')
    expect(
      extractCoreEngineActionLogId(
        'chat_message_create',
        JSON.stringify({ action_log_id: 'log-3', status: 'ok' })
      )
    ).toBe('log-3')
  })

  it('keeps the CoreEngine journal id extractable from a failed chat result envelope', () => {
    expect(
      extractCoreEngineActionLogId(
        'chat_message_create',
        JSON.stringify({
          error_code: 'EXECUTION_ERROR',
          action_log_id: 'log-chat-failure',
          detected: {
            core_error_code: 'COREENGINE_EXECUTION_FAILED',
            core_error_class: 'TransformError',
            core_trace_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
          },
          runtime_retryable: false,
          planner_retryable: false,
        })
      )
    ).toBe('log-chat-failure')
  })

  it('records spawn journal correlation without changing spawn recovery classification', () => {
    expect(
      extractCoreEngineActionLogId(
        'helper_run_start',
        JSON.stringify({ action_log_id: 'spawn-log-4', subprocess: { status: 'accepted' } })
      )
    ).toBe('spawn-log-4')
    expect(CORE_ENGINE_BACKED_CANONICAL_TOOL_KEYS.has('helper_run_start')).toBe(false)
    expect(
      deriveStepRecoveryToolMetadata(
        { idempotent: false, side_effects: true },
        {
          toolKey: 'helper_run_start',
          coreEngineBackedToolKeys: CORE_ENGINE_BACKED_CANONICAL_TOOL_KEYS,
          versionFencedToolKeys: VERSION_FENCED_CANONICAL_TOOL_KEYS,
        }
      ).reconciliation
    ).toBe('unknown')
  })

  it('returns null for tools that never journal, so no id is invented for a direct write', () => {
    expect(
      extractCoreEngineActionLogId('task_status_move', JSON.stringify({ action_log_id: 'log-9' }))
    ).toBeNull()
    expect(
      extractCoreEngineActionLogId('task_comment_create', 'OK: created system comment')
    ).toBe(null)
  })

  it('survives the prose results the canonical tools actually return', () => {
    expect(extractCoreEngineActionLogId('task_create', 'OK: created')).toBeNull()
    expect(extractCoreEngineActionLogId('task_create', '{not json')).toBeNull()
    expect(extractCoreEngineActionLogId('task_create', JSON.stringify({}))).toBeNull()
    expect(extractCoreEngineActionLogId('task_create', null)).toBeNull()
  })
})

describe('tool classification', () => {
  it('classifies the two journaling tools as core_engine', () => {
    for (const toolKey of ['task_create', 'chat_message_create']) {
      expect(
        deriveStepRecoveryToolMetadata(
          { idempotent: false, side_effects: true },
          {
            toolKey,
            coreEngineBackedToolKeys: CORE_ENGINE_BACKED_CANONICAL_TOOL_KEYS,
            versionFencedToolKeys: VERSION_FENCED_CANONICAL_TOOL_KEYS,
          }
        ).reconciliation
      ).toBe('core_engine')
    }
  })

  it('classifies the two decidable direct writers as version_fenced', () => {
    for (const toolKey of ['task_status_move', 'task_comment_create']) {
      expect(
        deriveStepRecoveryToolMetadata(
          { idempotent: false, side_effects: true },
          {
            toolKey,
            coreEngineBackedToolKeys: CORE_ENGINE_BACKED_CANONICAL_TOOL_KEYS,
            versionFencedToolKeys: VERSION_FENCED_CANONICAL_TOOL_KEYS,
          }
        ).reconciliation
      ).toBe('version_fenced')
    }
  })

  it('leaves every other side-effectful tool unclassified, which routes to a human', () => {
    for (const toolKey of [
      'task_subtask_create',
      'task_result_create',
      'email_send',
      'helper_run_start',
    ]) {
      expect(
        deriveStepRecoveryToolMetadata(
          { idempotent: false, side_effects: true },
          {
            toolKey,
            coreEngineBackedToolKeys: CORE_ENGINE_BACKED_CANONICAL_TOOL_KEYS,
            versionFencedToolKeys: VERSION_FENCED_CANONICAL_TOOL_KEYS,
          }
        ).reconciliation
      ).toBe('unknown')
    }
  })
})

describe('recovery ownership ordering', () => {
  it('pins P06 re-entry before legacy chat recovery until one owner is chosen', () => {
    const tickJobSource = readFileSync(join(__dirname, '../../../heartbeat/tickJob.ts'), 'utf8')
    const legacyChatRecovery = tickJobSource.indexOf('recoverStuckChatRuns()')
    const p06RuntimeReentry = tickJobSource.indexOf('await processAiEmployeeRuntimeReentry({')

    expect(legacyChatRecovery).toBeGreaterThanOrEqual(0)
    expect(p06RuntimeReentry).toBeGreaterThanOrEqual(0)
    expect(p06RuntimeReentry).toBeLessThan(legacyChatRecovery)
  })
})

describe('ActionLogStepReconciler', () => {
  const reconciler = (rows: TableRows) =>
    new ActionLogStepReconciler({ db: fakeDb(rows), agentId: AGENT_ID })

  it('requires the exact durable key even when the step already recorded an action_log_id', async () => {
    const outcome = await reconciler({
      action_log: [{ id: 'log-7', status: 'success', idempotency_key: 'core-key-1' }],
    }).reconcile({
      tenantId: TENANT_ID,
      step: step({ toolKey: 'chat_message_create', actionLogId: 'log-7' }),
    })
    expect(outcome).toMatchObject({ kind: 'landed', actionLogId: 'log-7' })
  })

  it('reports a landing when exactly one successful journal row matches the durable key', async () => {
    const outcome = await reconciler({
      action_log: [{ id: 'log-1', status: 'success' }],
    }).reconcile({ tenantId: TENANT_ID, step: step({ toolKey: 'chat_message_create' }) })
    expect(outcome).toMatchObject({ kind: 'landed', actionLogId: 'log-1' })
  })

  it('reports not_found when the journal is empty, so the step may be re-executed', async () => {
    const outcome = await reconciler({ action_log: [] }).reconcile({
      tenantId: TENANT_ID,
      step: step({ toolKey: 'chat_message_create' }),
    })
    expect(outcome).toEqual({ kind: 'not_found' })
  })

  it('treats a failed journal row as not landed', async () => {
    const outcome = await reconciler({
      action_log: [{ id: 'log-1', status: 'error' }],
    }).reconcile({ tenantId: TENANT_ID, step: step({ toolKey: 'chat_message_create' }) })
    expect(outcome).toEqual({ kind: 'not_found' })
  })

  it('reports in_progress for a queued row rather than deciding it', async () => {
    const outcome = await reconciler({
      action_log: [{ id: 'log-1', status: 'queued' }],
    }).reconcile({ tenantId: TENANT_ID, step: step({ toolKey: 'chat_message_create' }) })
    expect(outcome).toMatchObject({ kind: 'in_progress', actionLogId: 'log-1' })
  })

  it('refuses to choose between two matching journal rows', async () => {
    const outcome = await reconciler({
      action_log: [
        { id: 'log-1', status: 'success' },
        { id: 'log-2', status: 'success' },
      ],
    }).reconcile({ tenantId: TENANT_ID, step: step({ toolKey: 'chat_message_create' }) })
    expect(outcome.kind).toBe('unsupported')
  })

  it('refuses a pre-contract row that has no exact idempotency correlation', async () => {
    const outcome = await reconciler({ action_log: [] }).reconcile({
      tenantId: TENANT_ID,
      step: step({ toolKey: 'chat_message_create', coreEngineIdempotencyKey: null }),
    })
    expect(outcome.kind).toBe('unsupported')
  })

  it('accepts task_create only when the exact journal proves create and persisted assignment', async () => {
    const outcome = await reconciler({
      action_log: [
        {
          id: 'log-1',
          status: 'success',
          result_json: { data: [{ type: 'task.create.result', task: { id: 'task-1' } }] },
        },
      ],
      task: [{ id: 'task-1', assigned_agent_id: 'agent-2', status: 'todo' }],
    }).reconcile({
      tenantId: TENANT_ID,
      step: step({
        toolKey: 'task_create',
        normalizedInputJson: { assigned_agent_id: 'agent-2', status: 'todo' },
      }),
    })
    expect(outcome).toMatchObject({ kind: 'landed', actionLogId: 'log-1' })
  })

  it('fails task_create closed when assignment post-condition does not match', async () => {
    const outcome = await reconciler({
      action_log: [
        {
          id: 'log-1',
          status: 'success',
          result_json: { data: [{ type: 'task.create.result', task: { id: 'task-1' } }] },
        },
      ],
      task: [{ id: 'task-1', assigned_agent_id: null, status: 'todo' }],
    }).reconcile({
      tenantId: TENANT_ID,
      step: step({
        toolKey: 'task_create',
        normalizedInputJson: { assigned_agent_id: 'agent-2', status: 'todo' },
      }),
    })
    expect(outcome).toMatchObject({ kind: 'unsupported' })
  })
})

describe('VersionFenceStepReconciler — task_status_move', () => {
  const reconciler = (rows: TableRows) =>
    new VersionFenceStepReconciler({ db: fakeDb(rows), agentId: AGENT_ID })

  const expected = '2026-08-14T09:00:00.000Z'
  const movePayload = {
    task_ids: ['task-1'],
    status: 'done',
    expected_task_updated_at_by_task_id: { 'task-1': expected },
  }

  it('reports not_found while the version token still matches — the write never committed', async () => {
    const outcome = await reconciler({
      task: [{ id: 'task-1', updated_at: new Date(expected), status: 'in_progress' }],
    }).reconcile({
      tenantId: TENANT_ID,
      step: step({ normalizedInputJson: movePayload }),
    })
    expect(outcome).toEqual({ kind: 'not_found' })
  })

  it('reports landed when the version moved and the requested status is in place', async () => {
    const outcome = await reconciler({
      task: [{ id: 'task-1', updated_at: new Date('2026-08-14T10:00:01.000Z'), status: 'done' }],
    }).reconcile({
      tenantId: TENANT_ID,
      step: step({ normalizedInputJson: movePayload }),
    })
    expect(outcome).toEqual({ kind: 'landed', actionLogId: null })
  })

  it('refuses to decide when the version moved but the status is somebody else’s', async () => {
    const outcome = await reconciler({
      task: [{ id: 'task-1', updated_at: new Date('2026-08-14T10:00:01.000Z'), status: 'blocked' }],
    }).reconcile({
      tenantId: TENANT_ID,
      step: step({ normalizedInputJson: movePayload }),
    })
    expect(outcome.kind).toBe('unsupported')
  })

  it('refuses to decide when the task is gone', async () => {
    const outcome = await reconciler({ task: [] }).reconcile({
      tenantId: TENANT_ID,
      step: step({ normalizedInputJson: movePayload }),
    })
    expect(outcome.kind).toBe('unsupported')
  })

  it('refuses to decide without a persisted normalized input', async () => {
    const outcome = await reconciler({}).reconcile({
      tenantId: TENANT_ID,
      step: step({ normalizedInputJson: null }),
    })
    expect(outcome.kind).toBe('unsupported')
  })
})

describe('VersionFenceStepReconciler — task_comment_create', () => {
  const expected = '2026-08-14T09:00:00.000Z'
  const commentPayload = {
    task_id: 'task-1',
    body: '  hello  ',
    expected_task_updated_at: expected,
  }
  const reconciler = (rows: TableRows) =>
    new VersionFenceStepReconciler({ db: fakeDb(rows), agentId: AGENT_ID })

  it('reports not_found while the version token still matches', async () => {
    const outcome = await reconciler({
      task: [{ id: 'task-1', updated_at: new Date(expected), status: 'in_progress' }],
    }).reconcile({
      tenantId: TENANT_ID,
      step: step({ toolKey: 'task_comment_create', normalizedInputJson: commentPayload }),
    })
    expect(outcome).toEqual({ kind: 'not_found' })
  })

  it('reports landed when the version moved and this agent’s comment is present', async () => {
    const outcome = await reconciler({
      task: [{ id: 'task-1', updated_at: new Date('2026-08-14T10:00:01.000Z'), status: 'x' }],
      task_comment: [{ id: 'comment-1' }],
    }).reconcile({
      tenantId: TENANT_ID,
      step: step({ toolKey: 'task_comment_create', normalizedInputJson: commentPayload }),
    })
    expect(outcome).toEqual({ kind: 'landed', actionLogId: null })
  })

  it('refuses to decide when the version moved without this agent’s comment', async () => {
    const outcome = await reconciler({
      task: [{ id: 'task-1', updated_at: new Date('2026-08-14T10:00:01.000Z'), status: 'x' }],
      task_comment: [],
    }).reconcile({
      tenantId: TENANT_ID,
      step: step({ toolKey: 'task_comment_create', normalizedInputJson: commentPayload }),
    })
    expect(outcome.kind).toBe('unsupported')
  })
})

describe('CanonicalStepReconciler routing', () => {
  it('sends unregistered tools to unsupported instead of guessing', async () => {
    const outcome = await new CanonicalStepReconciler({
      db: fakeDb({}),
      agentId: AGENT_ID,
    }).reconcile({
      tenantId: TENANT_ID,
      step: step({ toolKey: 'task_result_create' }),
    })
    expect(outcome.kind).toBe('unsupported')
  })
})

describe('write-ahead ordering in the loop', () => {
  const loopSource = readFileSync(join(__dirname, 'loop.ts'), 'utf8')

  /**
   * The durable step contract is an ordering contract, and ordering cannot be observed from the
   * outside once the process is dead. This pins it at the only place it is decided: every site that
   * dispatches a tool must have written the step ahead of the dispatch.
   *
   * The behavioural half of the proof — that the row is really on disk when the process dies — is
   * the fault-injection case in stepRecovery.integration.test.ts and the kill-test harness.
   */
  it('writes the step ahead of every executeTool dispatch', () => {
    const dispatches = [...loopSource.matchAll(/await sourceAdapter\.executeTool\(\{/g)]
    expect(dispatches.length).toBeGreaterThan(0)
    for (const dispatch of dispatches) {
      const preceding = loopSource.slice(Math.max(0, dispatch.index - 4000), dispatch.index)
      expect(preceding).toContain('beginStepRecord(')
    }
  })

  it('never closes a step before it was opened', () => {
    const firstBegin = loopSource.indexOf('beginStepRecord(')
    const firstSettle = loopSource.indexOf('settleStepRecord(')
    expect(firstBegin).toBeGreaterThan(-1)
    expect(firstSettle).toBeGreaterThan(firstBegin)
  })

  it('keeps a single insert path — the loop declares no step INSERT of its own', () => {
    expect(loopSource).not.toContain("insertInto('agent_session_step')")
  })

  it('passes each provider tool_call_id into the executor runtime for exact ask correlation', () => {
    expect(loopSource).not.toContain('runtime: buildExecutorRuntime(),')

    // Every executor dispatch binds a tool call id: the unified seam and the direct-text rescue.
    const dispatchCount = loopSource.split('sourceAdapter.executeTool({').length - 1
    const runtimeBindings = [
      ...loopSource.matchAll(/runtime:\s*\{\s*\.\.\.buildExecutorRuntime\(([^)]*)\),/g),
    ]
    expect(dispatchCount).toBeGreaterThan(0)
    expect(runtimeBindings).toHaveLength(dispatchCount)
    for (const binding of runtimeBindings) expect(binding[1].trim()).not.toBe('')

    // The seam binds the provider id and its write-ahead step to the one tool dispatch.
    const seamStart = loopSource.indexOf('const executeOneToolCall = async (')
    const seamEnd = loopSource.indexOf(
      'const { emitRunTerminal, persistCommittedTerminalEvents, markTerminalEmitted }',
      seamStart
    )
    expect(seamStart).toBeGreaterThan(-1)
    expect(seamEnd).toBeGreaterThan(seamStart)
    const seam = loopSource.slice(seamStart, seamEnd)
    expect(seam).toContain('toolCallId: toolCall.id,')
    expect(seam).toContain('...buildExecutorRuntime(toolCall.id, stepId),')
    expect(seam).toContain('providerTurnUsage: params.providerTurnUsage ?? null,')
    expect(loopSource).toContain('...buildExecutorRuntime(toolCallId),')
    expect(loopSource).toContain('providerTurnUsage: providerTurnUsage ?? null,')

    // Both schedulers and the single path reach the executor only through the seam, handing it
    // the provider id (a generated id only when the provider sent none).
    const batchStart = loopSource.indexOf('if (turn.toolCalls.length > 1) {')
    const singleStart = loopSource.indexOf('const toolCall = turn.toolCalls[0]')
    expect(batchStart).toBeGreaterThan(seamEnd)
    expect(singleStart).toBeGreaterThan(batchStart)
    const batch = loopSource.slice(batchStart, singleStart)
    const single = loopSource.slice(singleStart)
    expect(batch).not.toContain('sourceAdapter.executeTool(')
    expect(single).not.toContain('sourceAdapter.executeTool(')
    expect(batch).toContain('id: toolCall.id || crypto.randomUUID(),')
    expect(batch).toContain('executeOneToolCall({\n            toolCall: batchToolCalls[index],')
    expect(single).toContain('const toolCallId = toolCall.id || crypto.randomUUID()')
    expect(single).toContain('executeOneToolCall({\n        toolCall: {\n          id: toolCallId,')
  })
})

// These tests exercise only delivery. The real sweep/lease and reload proof is the integration test.
describe('completed artifact delivery repair', () => {
  const ownerUserId = '22222222-2222-4222-8222-222222222222'
  const sessionId = '55555555-5555-4555-8555-555555555555'
  const runId = '66666666-6666-4666-8666-666666666666'
  const stepId = '77777777-7777-4777-8777-777777777777'
  const turnId = '88888888-8888-4888-8888-888888888888'
  const revisionId = '99999999-9999-4999-8999-999999999999'
  const threadId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
  const receipt = {
    artifact_ref: 'art_abcdefghjkmnpqrstuvwxy',
    revision_ref: revisionId,
    operation_ref: null,
    state: 'ready',
    outputs: [],
    warnings: [{ code: 'CARD_PERSIST_FAILED', message: 'Retry delivery' }],
  }
  const envelope = () => ({
    schema: 'sara.artifact-receipt.v1',
    receipt: structuredClone(receipt),
    message_part: {
      type: 'artifact',
      artifact_ref: receipt.artifact_ref,
      revision_ref: revisionId,
      operation_ref: null,
    },
  })
  function fixture() {
    const step = {
      result_json: {
        tool_result: JSON.stringify(envelope()),
        runtime_references: { original: true },
      },
      tool_call_id: 'call_original',
    }
    const turn = {
      id: turnId,
      thread_id: threadId,
      requested_by_user_id: ownerUserId,
      agent_session_id: sessionId,
      active_run_id: runId,
      status: 'running',
      final_message_id: null,
    }
    const rows: Record<string, unknown> = {
      agent_session_step: step,
      agent_session: {
        active_run_id: runId,
        status: 'active',
        source_entity_type: 'chat_thread',
        source_entity_id: threadId,
      },
      chat_turn: turn,
      'artifact_revision as revision': { id: revisionId },
    }
    const cards: Record<string, unknown>[] = []
    const predicates: unknown[][] = []
    const locks: string[] = []
    let failCard = false
    const builder = (table: string, mode: string) => {
      let values: Record<string, unknown> = {}
      const query: Record<string, unknown> = {}
      const proxy = new Proxy(query, {
        get(_target, key: string) {
          if (key === 'where')
            return (...args: unknown[]) => {
              predicates.push([table, ...args])
              return proxy
            }
          if ((key === 'forUpdate' || key === 'forNoKeyUpdate') || key === 'noWait')
            return () => {
              locks.push(`${table}:${key}`)
              return proxy
            }
          if (key === 'values' || key === 'set')
            return (value: Record<string, unknown>) => {
              values = value
              return proxy
            }
          if (key === 'executeTakeFirst') return async () => rows[table]
          if (key === 'execute')
            return async () => {
              if (mode === 'insert') {
                if (failCard) throw new Error('technical card failure')
                cards.push(values)
              }
              if (mode === 'update') Object.assign(step, values)
              return []
            }
          if (key === 'then') return undefined
          return () => proxy
        },
      })
      return proxy
    }
    const trx = {
      isTransaction: true,
      selectFrom: (table: string) => builder(table, 'select'),
      insertInto: (table: string) => builder(table, 'insert'),
      updateTable: (table: string) => builder(table, 'update'),
    } as never
    return {
      input: { trx, tenantId: TENANT_ID, sessionId, runId, stepId, ownerUserId },
      rows,
      step,
      turn,
      cards,
      predicates,
      locks,
      fail: () => {
        failCard = true
      },
    }
  }

  it('repairs only the card, clears its warning, and skips a repeated delivery', async () => {
    const f = fixture()
    expect(await repairCompletedArtifactCard(f.input)).toBe(true)
    expect(f.cards).toHaveLength(1)
    expect(f.cards[0]).toMatchObject({
      thread_id: threadId,
      chat_turn_id: turnId,
      message_params: { artifact_ref: receipt.artifact_ref, artifact_revision_ref: revisionId },
    })
    expect(JSON.parse(f.step.result_json.tool_result).receipt.warnings).toEqual([])
    expect(f.step.result_json.runtime_references).toEqual({ original: true })
    expect(f.predicates).toContainEqual([
      'artifact_revision as revision',
      'instance.owner_user_id',
      '=',
      ownerUserId,
    ])
    expect(f.predicates).toContainEqual([
      'artifact_revision as revision',
      'relation.causative_tool_call_id',
      '=',
      stepId,
    ])
    expect(f.predicates).toContainEqual([
      'artifact_revision as revision',
      'revision.tenant_id',
      '=',
      TENANT_ID,
    ])
    expect(f.locks).toContain('chat_turn:noWait')
    expect(await repairCompletedArtifactCard(f.input)).toBe(false)
    expect(f.cards).toHaveLength(1)
  })

  it('retains the actionable receipt on a technical insert failure', async () => {
    const f = fixture()
    f.fail()
    const original = f.step.result_json.tool_result
    expect(await repairCompletedArtifactCard(f.input)).toBe(false)
    expect(f.cards).toEqual([])
    expect(f.step.result_json.tool_result).toBe(original)
  })

  it.each(['requested_by_user_id', 'active_run_id', 'status'] as const)(
    'refuses a changed turn %s',
    async (field) => {
      const f = fixture()
      f.turn[field] = field === 'status' ? 'cancelled' : 'changed'
      await expect(repairCompletedArtifactCard(f.input)).rejects.toThrow(/authoriz|requester/)
      expect(f.cards).toEqual([])
      expect(JSON.parse(f.step.result_json.tool_result).receipt.warnings).toEqual(receipt.warnings)
    }
  )

  it('refuses an owned-looking receipt without the exact original relation and revision', async () => {
    const f = fixture()
    f.rows['artifact_revision as revision'] = undefined
    await expect(repairCompletedArtifactCard(f.input)).rejects.toThrow('REFERENCE_NOT_ACCESSIBLE')
    expect(f.cards).toEqual([])
  })

  it('refuses altered message-part references before delivery', async () => {
    const f = fixture(),
      invalid = envelope()
    invalid.message_part.revision_ref = turnId
    f.step.result_json.tool_result = JSON.stringify(invalid)
    await expect(repairCompletedArtifactCard(f.input)).rejects.toThrow('RECEIPT_INVALID')
    expect(f.cards).toEqual([])
  })
})


describe('step writer session-before-run locking', () => {
  function fixture(missing?: 'session' | 'run') {
    const statements: CompiledQuery[] = []
    const connection = {
      executeQuery: async (query: CompiledQuery) => {
        statements.push(query)
        const statement = query.sql.trim()
        if (statement.startsWith('select "id" from "agent_session"'))
          return { rows: missing === 'session' ? [] : [{ id: 'session-lock-test' }] }
        if (statement.startsWith('select "id" from "agent_session_run"'))
          return { rows: missing === 'run' ? [] : [{ id: 'run-lock-test' }] }
        if (statement.startsWith('with step_session_lock as materialized'))
          return { rows: missing ? [] : [{ id: 'step-lock-test' }] }
        throw new Error('Unexpected test SQL: ' + statement)
      },
      streamQuery: async function* () { throw new Error('No streaming in step writer') },
    }
    class Driver extends DummyDriver {
      async acquireConnection() { return connection as never }
    }
    const db = new Kysely<Database>({ dialect: {
      createAdapter: () => new PostgresAdapter(), createDriver: () => new Driver(),
      createIntrospector: database => new PostgresIntrospector(database),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    } })
    return { db, statements }
  }
  const identity = { tenantId: 'tenant-lock-test', sessionId: 'session-lock-test',
    runId: 'run-lock-test', runLeaseOwner: 'owner-lock-test', runLeaseGeneration: 7,
    stepIndex: 1, toolCallId: 'call-lock-test', toolKey: 'email_message_search',
    inputJson: {}, normalizedInputJson: {} }

  function expectFusedGuard(query: CompiledQuery, durable: boolean) {
    const statement = query.sql
    expect(statement.trim()).toMatch(/^with step_session_lock as materialized/u)
    expect(statement).toContain('select session_id from agent_session_run')
    expect(statement).toContain('session.tenant_id =')
    expect(statement).toContain('for no key update of session')
    expect(statement).toContain('step_run_lock as materialized')
    expect(statement).toContain('inner join step_session_lock session on session.id = run.session_id')
    expect(statement).toContain('where run.id =')
    expect(statement).toContain('and run.tenant_id =')
    expect(statement).toContain('run.finished_at is null')
    expect(statement).toContain('for no key update of run')
    expect(statement.match(/for no key update/gu)).toHaveLength(2)
    expect(statement).toContain('step_live_run as materialized')
    expect(statement).toContain('select id, session_id from step_run_lock')
    expect(statement.indexOf('for no key update of session')).toBeLessThan(statement.indexOf('step_run_lock as materialized'))
    expect(statement.indexOf('for no key update of run')).toBeLessThan(statement.indexOf('step_live_run as materialized'))
    expect(query.parameters).toContain(identity.tenantId)
    expect(query.parameters).toContain(identity.runId)
    if (durable) {
      expect(statement).toContain('where lease_owner =')
      expect(statement).toContain('and lease_generation =')
      expect(statement).toContain('and lease_expires_at > clock_timestamp()')
      expect(statement.indexOf('lease_expires_at > clock_timestamp()')).toBeGreaterThan(statement.indexOf('for no key update of run'))
      expect(query.parameters).toContain(identity.runLeaseOwner)
      expect(query.parameters).toContain(identity.runLeaseGeneration)
    } else {
      for (const column of ['lease_owner', 'lease_generation', 'lease_expires_at']) expect(statement).not.toContain(column)
    }
  }

  it.each([false, true])('locks Session then Run and admits the live fence in the INSERT (durable=%s)', async durable => {
    const readiness = vi.spyOn(schemaReadiness, 'isAgentRuntimeDurabilityReady').mockResolvedValue(durable)
    const { db, statements } = fixture()
    try {
      await beginStepRecord({ ...identity, db }, { startedAt: new Date('2026-10-24T07:33:00Z') })
      expect(statements).toHaveLength(1)
      expectFusedGuard(statements[0]!, durable)
      expect(statements[0]!.parameters).toContain(identity.sessionId)
      expect(statements[0]!.sql).toContain('and session.id =')
      expect(statements[0]!.sql).toContain('insert into agent_session_step')
      expect(statements[0]!.sql).toContain('from step_live_run')
      expect(statements[0]!.sql).toContain('on conflict (run_id, tool_call_id) do nothing')
    } finally { readiness.mockRestore(); await db.destroy() }
  })

  it.each(['session', 'run'] as const)('rejects a missing or foreign %s before any step write', async missing => {
    const readiness = vi.spyOn(schemaReadiness, 'isAgentRuntimeDurabilityReady').mockResolvedValue(true)
    const { db, statements } = fixture(missing)
    try {
      await expect(beginStepRecord({ ...identity, db }, { startedAt: new Date() })).rejects.toMatchObject({ code: 'RUN_LEASE_LOST' })
      expectFusedGuard(statements[0]!, true)
      expect(statements[1]!.sql).toMatch(/^select "id" from "agent_session"/u)
      expect(statements.slice(1).every(query => !query.sql.includes('insert into agent_session_step'))).toBe(true)
    } finally { readiness.mockRestore(); await db.destroy() }
  })

  it('settlement derives the session from the tenant-bound run without changing its public authority input', async () => {
    const readiness = vi.spyOn(schemaReadiness, 'isAgentRuntimeDurabilityReady').mockResolvedValue(true)
    const { db, statements } = fixture()
    try {
      await settleStepRecord({ db, tenantId: identity.tenantId, runId: identity.runId,
        runLeaseOwner: identity.runLeaseOwner, runLeaseGeneration: identity.runLeaseGeneration,
        stepId: 'step-lock-test', toolKey: identity.toolKey, resultStatus: 'success',
        resultJson: {}, latencyMs: 1, actionLogId: null })
      expect(statements).toHaveLength(1)
      expectFusedGuard(statements[0]!, true)
      expect(statements[0]!.sql).toContain('update agent_session_step')
      expect(statements[0]!.sql).toContain('from step_live_run lease')
      expect(statements[0]!.sql).toContain('where lease.id = step.run_id')
    } finally { readiness.mockRestore(); await db.destroy() }
  })
})
