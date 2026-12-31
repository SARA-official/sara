import {
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
  type DatabaseConnection,
  type Driver,
  type QueryResult,
} from 'kysely'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { Database } from '../../../../config/database'
import {
  SUBPROCESS_LATE_RESULT_CANCELLATION_BINDING_UNAVAILABLE,
  SUBPROCESS_LATE_RESULT_CONTRACT_INVALID,
  SUBPROCESS_LATE_RESULT_OBSERVATION_REQUIRED,
  SubprocessResultConflictError,
  SubprocessResultPersistenceService,
} from '../resultPersistence'
import { ids, subprocessEnvelope } from '../testFixtures'
import { SUBPROCESS_LATE_RESULT_LEDGER_SCHEMA_UNAVAILABLE } from './contracts'
import {
  LATE_POST_CANCELLATION_LEDGER_REQUIRED_COLUMNS,
  LATE_POST_CANCELLATION_LEDGER_REQUIRED_CONSTRAINTS,
  LATE_POST_CANCELLATION_LEDGER_REQUIRED_POLICIES,
  LATE_POST_CANCELLATION_LEDGER_REQUIRED_TRIGGERS,
  SUBPROCESS_LATE_RESULT_LEDGER_REFUSED_TOKEN,
  inspectLatePostCancellationLedgerSchema,
  loadCancellationJournalBinding,
  recordLatePostCancellationResultInDatabase,
} from './databasePersistence'

type Responder = (sqlText: string, parameters: readonly unknown[]) => unknown[]

/** A Postgres-compiling Kysely whose driver answers by statement text and records every statement. */
function scriptedDb(respond: Responder) {
  const executed: ExecutedStatement[] = []
  const connection: DatabaseConnection = {
    async executeQuery<R>(query: CompiledQuery): Promise<QueryResult<R>> {
      executed.push({ sql: query.sql, parameters: query.parameters })
      return { rows: respond(query.sql, query.parameters) as R[] }
    },
    // eslint-disable-next-line require-yield
    async *streamQuery() {
      throw new Error('streaming is not scripted')
    },
  }
  const driver: Driver = {
    init: async () => {},
    acquireConnection: async () => connection,
    beginTransaction: async () => {},
    commitTransaction: async () => {},
    rollbackTransaction: async () => {},
    releaseConnection: async () => {},
    destroy: async () => {},
  }
  const db = new Kysely<Database>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: (instance) => new PostgresIntrospector(instance),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })
  return { db, executed }
}

type SchemaShape = {
  relation: boolean
  forcedRls?: boolean
  dropColumns?: string[]
  dropConstraints?: string[]
  dropPolicies?: string[]
  disabledTriggers?: string[]
}

function censusResponder(shape: SchemaShape): Responder {
  return (sqlText) => {
    if (sqlText.includes('relation.relrowsecurity AS rls_enabled')) {
      return shape.relation ? [{ rls_enabled: true, rls_forced: shape.forcedRls ?? true }] : []
    }
    if (sqlText.includes('pg_catalog.pg_attribute')) {
      return Object.entries(LATE_POST_CANCELLATION_LEDGER_REQUIRED_COLUMNS)
        .filter(([name]) => !shape.dropColumns?.includes(name))
        .map(([column_name, data_type]) => ({ column_name, data_type }))
    }
    if (sqlText.includes('pg_catalog.pg_constraint')) {
      return LATE_POST_CANCELLATION_LEDGER_REQUIRED_CONSTRAINTS.filter(
        (name) => !shape.dropConstraints?.includes(name)
      ).map((name) => ({ name, is_valid: true }))
    }
    if (sqlText.includes('pg_catalog.pg_policy')) {
      return LATE_POST_CANCELLATION_LEDGER_REQUIRED_POLICIES.filter(
        (name) => !shape.dropPolicies?.includes(name)
      ).map((name) => ({ name }))
    }
    if (sqlText.includes('pg_catalog.pg_trigger')) {
      return LATE_POST_CANCELLATION_LEDGER_REQUIRED_TRIGGERS.map((name) => ({
        name,
        enabled: shape.disabledTriggers?.includes(name) ? 'D' : 'O',
      }))
    }
    return []
  }
}

const cancelledResultId = '10000000-0000-4000-8000-000000000009'
const lateResultId = '10000000-0000-4000-8000-000000000010'
const cancellationKey = 'a'.repeat(64)
const cancellationCorrelation = 'parent-run:tool-call-2'
const humanActionLogId = '10000000-0000-4000-8000-000000000015'
const humanUserId = '10000000-0000-4000-8000-000000000016'
const humanTaskId = '10000000-0000-4000-8000-000000000017'

function humanCancellationAction() {
  return {
    type: 'coreengine.subprocess.human_cancel',
    actionLogId: humanActionLogId,
    idempotencyKey: cancellationKey,
    correlationId: `${ids.subprocess}:subprocess.human_cancel:${humanUserId}`,
    actor: { userId: humanUserId },
    target: {
      tenantId: ids.tenant,
      subprocessId: ids.subprocess,
      parentSessionId: ids.parentSession,
      childSessionId: ids.childSession,
      taskId: humanTaskId,
      ownerEmployeeId: ids.owner,
      expectedCancellationVersion: 3,
      nextCancellationVersion: 4,
    },
    cancellationState: {
      resultId: cancelledResultId,
      terminalStatus: 'cancelled',
      outboxState: 'pending',
      reason: 'owner_stop',
      actionLogRef: `action_log:${humanActionLogId}`,
    },
    policyEvidence: {
      decision: 'allow',
      policy_key: 'core.agent_coordination.subprocess.human_cancel.v1',
      authority: 'coreengine',
      authorization: 'task_owner',
      target_scope: 'parent_task_assigned_employee_subprocess_only',
    },
  }
}

type HumanCancellationJournalRow = {
  id: string
  source: string
  actor_type: string
  actor_id: string | null
  idempotency_key: string | null
  action: unknown
}

function humanCancellationJournalRow(
  overrides: Partial<HumanCancellationJournalRow> = {}
): HumanCancellationJournalRow {
  return {
    id: humanActionLogId,
    source: 'ui',
    actor_type: 'user',
    actor_id: humanUserId,
    idempotency_key: cancellationKey,
    action: humanCancellationAction(),
    ...overrides,
  }
}

function dispatchRow() {
  const envelope = subprocessEnvelope()
  return {
    id: ids.subprocess,
    tenant_id: ids.tenant,
    owner_employee_id: ids.owner,
    root_session_id: ids.rootSession,
    parent_session_id: ids.parentSession,
    parent_run_id: ids.parentRun,
    parent_step_id: ids.parentStep,
    parent_tool_call_id: envelope.lineage.parent_tool_call_id,
    child_session_id: ids.childSession,
    objective: envelope.objective,
    expected_output_schema_json: envelope.expected_output_schema_json,
    context_refs_json: envelope.context_refs,
    evidence_refs_json: envelope.evidence_refs,
    allowed_tools_json: envelope.authority.allowed_tools,
    denied_tools_json: envelope.authority.denied_tools,
    write_scope_json: {
      data_scopes: envelope.authority.data_scopes,
      write_scopes: envelope.authority.write_scopes,
    },
    budget_reserved_json: envelope.budget_reserved,
    policy_snapshot_ref: envelope.policy_snapshot_ref,
    idempotency_key: envelope.idempotency_key,
    deadline_at: new Date(envelope.deadline_at),
    created_at: new Date('2026-08-15T00:00:00.000Z'),
  }
}

function cancelledRow() {
  return {
    id: cancelledResultId,
    tenant_id: ids.tenant,
    subprocess_id: ids.subprocess,
    terminal_status: 'cancelled',
    result_json: { reason_code: 'owner_cancelled' },
    evidence_refs_json: [],
    artifact_refs_json: [],
    created_refs_json: [],
    unresolved_json: [],
    next_actions_json: [],
    schema_valid: false,
    outbox_state: 'pending',
    attempt: 0,
    next_attempt_at: new Date('2026-08-15T00:00:00.000Z'),
    lease_owner: null,
    lease_generation: 0,
    lease_until: null,
    blocked_reason: null,
    created_at: new Date('2026-08-15T00:00:00.000Z'),
    delivered_at: null,
  }
}

function lateCandidate() {
  return {
    id: lateResultId,
    tenant_id: ids.tenant,
    subprocess_id: ids.subprocess,
    terminal_status: 'completed' as const,
    result_json: { answer_ref: 'object:answer:1' },
    evidence_refs: [],
    artifact_refs: [],
    created_refs: [],
    unresolved: [],
    next_actions: [],
  }
}

const observation = Object.freeze({
  observedAt: new Date('2026-08-15T00:05:00.000Z'),
  runtimeRunId: '10000000-0000-4000-8000-000000000011',
  runtimeStepId: '10000000-0000-4000-8000-000000000012',
  producerAttempt: 1,
})

/** A cancelled winner already exists; the late candidate loses the terminal insert. */
function cancelledWinnerResponder(
  schema: SchemaShape,
  journal: 'present' | 'absent' | 'human' = 'present',
  humanJournal = humanCancellationJournalRow()
): Responder {
  const census = censusResponder(schema)
  return (sqlText, parameters) => {
    if (sqlText.includes('from "agent_subprocess_dispatch"')) return [dispatchRow()]
    if (sqlText.startsWith('insert into "agent_subprocess_result"')) return []
    if (sqlText.includes('from "agent_subprocess_result"')) return [cancelledRow()]
    if (sqlText.includes('FROM public.action_log')) {
      if (sqlText.includes("source = 'agent'")) {
        return journal === 'present'
          ? [{ idempotency_key: cancellationKey, correlation_id: cancellationCorrelation }]
          : []
      }
      if (sqlText.includes("source = 'ui'")) return journal === 'human' ? [humanJournal] : []
    }
    if (sqlText.includes('INSERT INTO public.agent_subprocess_late_result')) {
      return [{ late_result_id: parameters[5] }]
    }
    return census(sqlText, parameters)
  }
}

const validator = { validate: () => ({ valid: true, issueRefs: [] }) }

type ExecutedStatement = { sql: string; parameters: readonly unknown[] }

function lateResultWrites(executed: readonly ExecutedStatement[]) {
  return executed.filter((statement) =>
    statement.sql.includes('INSERT INTO public.agent_subprocess_late_result')
  )
}

function terminalMutations(executed: readonly ExecutedStatement[]) {
  return executed.filter((statement) =>
    statement.sql.startsWith('update "agent_subprocess_result"')
  )
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('late post-cancellation ledger schema census', () => {
  it('is ready only for the complete reviewed relation', async () => {
    const { db } = scriptedDb(censusResponder({ relation: true }))
    await expect(inspectLatePostCancellationLedgerSchema(db)).resolves.toEqual({
      schemaReady: true,
      missingRequirements: [],
    })
  })

  it('reports an absent relation without inspecting anything else', async () => {
    const { db, executed } = scriptedDb(censusResponder({ relation: false }))
    await expect(inspectLatePostCancellationLedgerSchema(db)).resolves.toEqual({
      schemaReady: false,
      missingRequirements: ['relation:public.agent_subprocess_late_result'],
    })
    expect(executed).toHaveLength(1)
  })

  it('reports every weakened guarantee of a partially applied relation, sorted', async () => {
    const { db } = scriptedDb(
      censusResponder({
        relation: true,
        forcedRls: false,
        dropColumns: ['late_result_json'],
        dropConstraints: ['agent_subprocess_late_result_cancelled_winner_fk'],
        dropPolicies: ['agent_subprocess_late_result_tenant_insert_v1'],
        disabledTriggers: ['agent_subprocess_late_result_immutable_v1'],
      })
    )
    await expect(inspectLatePostCancellationLedgerSchema(db)).resolves.toEqual({
      schemaReady: false,
      missingRequirements: [
        'column:agent_subprocess_late_result.late_result_json:jsonb',
        'constraint:agent_subprocess_late_result_cancelled_winner_fk',
        'forced-rls:agent_subprocess_late_result',
        'policy:agent_subprocess_late_result.agent_subprocess_late_result_tenant_insert_v1',
        'trigger:agent_subprocess_late_result_immutable_v1',
      ],
    })
  })
})

describe('AR07-AC04: late post-cancellation output is retained durably or visibly refused', () => {
  it('refuses with a typed, logged schema-unavailable outcome and writes nothing when the ledger is absent', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { db, executed } = scriptedDb(cancelledWinnerResponder({ relation: false }))
    const schedule = vi.fn()
    const service = new SubprocessResultPersistenceService(db, validator, { schedule })

    const outcome = await service.commitTerminalResult({
      tenantId: ids.tenant,
      subprocessId: ids.subprocess,
      candidate: lateCandidate(),
      observation,
    })

    expect(outcome).toEqual({
      status: 'late_after_cancellation',
      cancelledResultId,
      authoritativeTerminalStatus: 'cancelled',
      deliveryTransition: 'none',
      retention: {
        status: 'unavailable',
        code: SUBPROCESS_LATE_RESULT_LEDGER_SCHEMA_UNAVAILABLE,
        missingRequirements: ['relation:public.agent_subprocess_late_result'],
        authoritativeTerminalStatus: 'cancelled',
        completionTransition: 'none',
        deliveryTransition: 'none',
      },
    })
    expect('delivery' in outcome).toBe(false)
    expect(schedule).not.toHaveBeenCalled()
    expect(lateResultWrites(executed)).toHaveLength(0)
    expect(terminalMutations(executed)).toHaveLength(0)
    expect(log).toHaveBeenCalledWith(
      `[Subprocess] ${SUBPROCESS_LATE_RESULT_LEDGER_REFUSED_TOKEN}`,
      expect.objectContaining({
        code: SUBPROCESS_LATE_RESULT_LEDGER_SCHEMA_UNAVAILABLE,
        cancelled_result_id: cancelledResultId,
      })
    )
  })

  it('treats a failing census as unavailable instead of crashing or reporting success', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const { db, executed } = scriptedDb((sqlText) => {
      if (sqlText.includes('pg_catalog')) throw new Error('catalog read failed')
      return []
    })

    await expect(
      recordLatePostCancellationResultInDatabase(db, {
        dispatch: subprocessEnvelope(),
        cancelledTerminal: {
          tenant_id: ids.tenant,
          dispatch_id: ids.subprocess,
          subprocess_id: ids.subprocess,
          cancelled_result_id: cancelledResultId,
          terminal_status: 'cancelled',
          cancellation_idempotency_key: cancellationKey,
          cancellation_correlation_id: cancellationCorrelation,
        },
        lateResult: lateCandidate(),
        metadata: {
          observed_at: observation.observedAt.toISOString(),
          source: 'internal_subprocess_runtime',
          runtime_run_id: observation.runtimeRunId,
          runtime_step_id: observation.runtimeStepId,
          producer_attempt: 1,
        },
      })
    ).resolves.toMatchObject({
      status: 'unavailable',
      code: SUBPROCESS_LATE_RESULT_LEDGER_SCHEMA_UNAVAILABLE,
      missingRequirements: ['census:inspection_failed'],
    })
    expect(lateResultWrites(executed)).toHaveLength(0)
  })

  it('refuses visibly without provenance and does not invent observation metadata', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const { db, executed } = scriptedDb(cancelledWinnerResponder({ relation: true }))

    const outcome = await new SubprocessResultPersistenceService(
      db,
      validator
    ).commitTerminalResult({
      tenantId: ids.tenant,
      subprocessId: ids.subprocess,
      candidate: lateCandidate(),
    })

    expect(outcome).toMatchObject({
      status: 'late_after_cancellation',
      retention: { status: 'unavailable', code: SUBPROCESS_LATE_RESULT_OBSERVATION_REQUIRED },
    })
    expect(lateResultWrites(executed)).toHaveLength(0)
  })

  it('refuses visibly when the cancellation journal binding cannot be re-proven', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const { db, executed } = scriptedDb(cancelledWinnerResponder({ relation: true }, 'absent'))

    const outcome = await new SubprocessResultPersistenceService(
      db,
      validator
    ).commitTerminalResult({
      tenantId: ids.tenant,
      subprocessId: ids.subprocess,
      candidate: lateCandidate(),
      observation,
    })

    expect(outcome).toMatchObject({
      status: 'late_after_cancellation',
      retention: {
        status: 'unavailable',
        code: SUBPROCESS_LATE_RESULT_CANCELLATION_BINDING_UNAVAILABLE,
      },
    })
    expect(lateResultWrites(executed)).toHaveLength(0)
  })

  it('retains the late output as one append-only row bound to the journaled cancellation', async () => {
    const { db, executed } = scriptedDb(cancelledWinnerResponder({ relation: true }))
    const schedule = vi.fn()

    const outcome = await new SubprocessResultPersistenceService(db, validator, {
      schedule,
    }).commitTerminalResult({
      tenantId: ids.tenant,
      subprocessId: ids.subprocess,
      candidate: lateCandidate(),
      observation,
    })

    expect(outcome).toMatchObject({
      status: 'late_after_cancellation',
      cancelledResultId,
      authoritativeTerminalStatus: 'cancelled',
      deliveryTransition: 'none',
      retention: {
        status: 'recorded',
        authoritativeTerminalStatus: 'cancelled',
        completionTransition: 'none',
        deliveryTransition: 'none',
      },
    })
    expect(schedule).not.toHaveBeenCalled()
    expect(terminalMutations(executed)).toHaveLength(0)
    const writes = lateResultWrites(executed)
    expect(writes).toHaveLength(1)
    expect(writes[0]?.parameters.slice(0, 5)).toEqual([
      ids.tenant,
      ids.subprocess,
      ids.subprocess,
      cancelledResultId,
      lateResultId,
    ])
    expect(writes[0]?.parameters).toEqual(
      expect.arrayContaining([cancellationKey, cancellationCorrelation])
    )
    // The winner is re-read last, after the journal, without an explicit row lock; the winner
    // foreign key carries atomicity. Nothing rewrites the terminal row.
    const journalIndex = executed.findIndex((statement) =>
      statement.sql.includes('FROM public.action_log')
    )
    const winnerReads = executed
      .map((statement, index) => ({ statement, index }))
      .filter(
        ({ statement }) =>
          statement.sql.startsWith('select "id", "subprocess_id", "terminal_status"') &&
          statement.sql.includes('from "agent_subprocess_result"')
      )
    expect(winnerReads).toHaveLength(1)
    expect(winnerReads[0]!.index).toBeGreaterThan(journalIndex)
    expect(winnerReads[0]!.statement.sql).not.toMatch(
      /\bfor (update|share|key share|no key update)\b/
    )
  })

  it('retains a late output bound to a strictly validated UI human-cancel journal', async () => {
    const action = humanCancellationAction()
    const humanJournal = humanCancellationJournalRow({
      action: {
        ...action,
        cancellationState: { ...action.cancellationState, reason: ' owner requested stop ' },
      },
    })
    const { db, executed } = scriptedDb(
      cancelledWinnerResponder({ relation: true }, 'human', humanJournal)
    )

    const outcome = await new SubprocessResultPersistenceService(
      db,
      validator
    ).commitTerminalResult({
      tenantId: ids.tenant,
      subprocessId: ids.subprocess,
      candidate: lateCandidate(),
      observation,
    })

    expect(outcome).toMatchObject({
      status: 'late_after_cancellation',
      retention: { status: 'recorded' },
    })
    expect(executed.filter((statement) => statement.sql.includes("source = 'ui'")).length).toBe(2)
    expect(lateResultWrites(executed)).toHaveLength(1)
  })

  it('does not bind a UI human-cancel journal when dispatch lineage is unavailable', async () => {
    const { db } = scriptedDb((sqlText) => {
      if (sqlText.includes("source = 'ui'")) return [humanCancellationJournalRow()]
      return []
    })

    await expect(
      loadCancellationJournalBinding(db, {
        tenantId: ids.tenant,
        cancelledResultId,
      })
    ).resolves.toBeNull()
  })

  it.each([
    ['non-UI source', humanCancellationJournalRow({ source: 'agent' })],
    ['non-user actor type', humanCancellationJournalRow({ actor_type: 'service' })],
    ['journal actor ID mismatch', humanCancellationJournalRow({ actor_id: ids.owner })],
    [
      'journal idempotency key mismatch',
      humanCancellationJournalRow({ idempotency_key: 'b'.repeat(64) }),
    ],
  ] as const)(
    'refuses human action rows with %s and writes no late-result ledger row',
    async (_label, humanJournal) => {
      const { db, executed } = scriptedDb(
        cancelledWinnerResponder({ relation: true }, 'human', humanJournal)
      )

      const outcome = await new SubprocessResultPersistenceService(
        db,
        validator
      ).commitTerminalResult({
        tenantId: ids.tenant,
        subprocessId: ids.subprocess,
        candidate: lateCandidate(),
        observation,
      })

      expect(outcome).toMatchObject({
        status: 'late_after_cancellation',
        retention: {
          status: 'unavailable',
          code: SUBPROCESS_LATE_RESULT_CANCELLATION_BINDING_UNAVAILABLE,
        },
      })
      expect(lateResultWrites(executed)).toHaveLength(0)
    }
  )

  it.each([
    [
      'wrong action actor',
      (action: ReturnType<typeof humanCancellationAction>) => ({
        ...action,
        actor: { userId: '10000000-0000-4000-8000-000000000018' },
      }),
    ],
    [
      'wrong action-log id',
      (action: ReturnType<typeof humanCancellationAction>) => ({
        ...action,
        actionLogId: '10000000-0000-4000-8000-000000000018',
      }),
    ],
    [
      'wrong correlation binding',
      (action: ReturnType<typeof humanCancellationAction>) => ({
        ...action,
        correlationId: 'unbound-correlation',
      }),
    ],
    [
      'wrong tenant',
      (action: ReturnType<typeof humanCancellationAction>) => ({
        ...action,
        target: { ...action.target, tenantId: '10000000-0000-4000-8000-000000000018' },
      }),
    ],
    [
      'wrong subprocess',
      (action: ReturnType<typeof humanCancellationAction>) => ({
        ...action,
        target: { ...action.target, subprocessId: '10000000-0000-4000-8000-000000000018' },
      }),
    ],
    [
      'wrong parent session',
      (action: ReturnType<typeof humanCancellationAction>) => ({
        ...action,
        target: { ...action.target, parentSessionId: '10000000-0000-4000-8000-000000000018' },
      }),
    ],
    [
      'wrong child session',
      (action: ReturnType<typeof humanCancellationAction>) => ({
        ...action,
        target: { ...action.target, childSessionId: '10000000-0000-4000-8000-000000000018' },
      }),
    ],
    [
      'wrong owner employee',
      (action: ReturnType<typeof humanCancellationAction>) => ({
        ...action,
        target: { ...action.target, ownerEmployeeId: '10000000-0000-4000-8000-000000000018' },
      }),
    ],
    [
      'wrong cancelled result',
      (action: ReturnType<typeof humanCancellationAction>) => ({
        ...action,
        cancellationState: {
          ...action.cancellationState,
          resultId: '10000000-0000-4000-8000-000000000018',
        },
      }),
    ],
    [
      'wrong action-log reference',
      (action: ReturnType<typeof humanCancellationAction>) => ({
        ...action,
        cancellationState: {
          ...action.cancellationState,
          actionLogRef: 'action_log:10000000-0000-4000-8000-000000000018',
        },
      }),
    ],
    [
      'non-consecutive cancellation version',
      (action: ReturnType<typeof humanCancellationAction>) => ({
        ...action,
        target: {
          ...action.target,
          nextCancellationVersion: action.target.expectedCancellationVersion + 2,
        },
      }),
    ],
    [
      'unrecognized action field',
      (action: ReturnType<typeof humanCancellationAction>) => ({ ...action, unrecognized: true }),
    ],
  ] as const)(
    'refuses a UI journal with %s and writes no late-result ledger row',
    async (_label, alterAction) => {
      const action = humanCancellationAction()
      const humanJournal = humanCancellationJournalRow({
        action: alterAction(action),
      })
      const { db, executed } = scriptedDb(
        cancelledWinnerResponder({ relation: true }, 'human', humanJournal)
      )

      const outcome = await new SubprocessResultPersistenceService(
        db,
        validator
      ).commitTerminalResult({
        tenantId: ids.tenant,
        subprocessId: ids.subprocess,
        candidate: lateCandidate(),
        observation,
      })

      expect(outcome).toMatchObject({
        status: 'late_after_cancellation',
        retention: {
          status: 'unavailable',
          code: SUBPROCESS_LATE_RESULT_CANCELLATION_BINDING_UNAVAILABLE,
        },
      })
      expect(lateResultWrites(executed)).toHaveLength(0)
    }
  )

  it('refuses a result whose id collides with a sibling subprocess cancellation instead of reporting it late', async () => {
    const sibling = '10000000-0000-4000-8000-0000000000ff'
    const { db, executed } = scriptedDb((sqlText, parameters) => {
      if (sqlText.includes('from "agent_subprocess_result"') && !sqlText.startsWith('insert')) {
        return [{ ...cancelledRow(), subprocess_id: sibling }]
      }
      return cancelledWinnerResponder({ relation: true })(sqlText, parameters)
    })

    await expect(
      new SubprocessResultPersistenceService(db, validator).commitTerminalResult({
        tenantId: ids.tenant,
        subprocessId: ids.subprocess,
        candidate: { ...lateCandidate(), id: cancelledResultId },
        observation,
      })
    ).rejects.toBeInstanceOf(SubprocessResultConflictError)
    expect(lateResultWrites(executed)).toHaveLength(0)
  })

  it('records a cancellation correlation longer than 256 characters up to the authority bound', async () => {
    const longCorrelation = `run:step:${'t'.repeat(300)}:subprocess.cancel`
    const { db, executed } = scriptedDb((sqlText, parameters) =>
      sqlText.includes('FROM public.action_log')
        ? [{ idempotency_key: cancellationKey, correlation_id: longCorrelation }]
        : cancelledWinnerResponder({ relation: true })(sqlText, parameters)
    )

    await expect(
      new SubprocessResultPersistenceService(db, validator).commitTerminalResult({
        tenantId: ids.tenant,
        subprocessId: ids.subprocess,
        candidate: lateCandidate(),
        observation,
      })
    ).resolves.toMatchObject({ retention: { status: 'recorded' } })
    expect(lateResultWrites(executed)[0]?.parameters[8]).toBe(longCorrelation)
  })

  it.each([
    [
      'a cancellation correlation over the authority bound',
      { correlation: 'c'.repeat(1_025) },
      'SUBPROCESS_LATE_RESULT_CONTRACT_INVALID',
    ],
    [
      'a non-uuid runtime run',
      { observation: { runtimeRunId: 'not-a-uuid' } },
      'SUBPROCESS_LATE_RESULT_CONTRACT_INVALID',
    ],
    [
      'a producer attempt below one',
      { observation: { producerAttempt: 0 } },
      'SUBPROCESS_LATE_RESULT_CONTRACT_INVALID',
    ],
    [
      'an invalid observation time',
      { observation: { observedAt: new Date('nope') } },
      'observation_invalid',
    ],
  ] as const)(
    'returns a typed contract refusal for %s, never a rejected commit',
    async (_label, variant, reason) => {
      const log = vi.spyOn(console, 'error').mockImplementation(() => {})
      const correlation = 'correlation' in variant ? variant.correlation : cancellationCorrelation
      const { db, executed } = scriptedDb((sqlText, parameters) =>
        sqlText.includes('FROM public.action_log')
          ? [{ idempotency_key: cancellationKey, correlation_id: correlation }]
          : cancelledWinnerResponder({ relation: true })(sqlText, parameters)
      )
      const schedule = vi.fn()

      const outcome = await new SubprocessResultPersistenceService(db, validator, {
        schedule,
      }).commitTerminalResult({
        tenantId: ids.tenant,
        subprocessId: ids.subprocess,
        candidate: lateCandidate(),
        observation: {
          ...observation,
          ...('observation' in variant ? variant.observation : {}),
        },
      })

      expect(outcome).toEqual({
        status: 'late_after_cancellation',
        cancelledResultId,
        authoritativeTerminalStatus: 'cancelled',
        deliveryTransition: 'none',
        retention: {
          status: 'unavailable',
          code: SUBPROCESS_LATE_RESULT_CONTRACT_INVALID,
          reason,
          authoritativeTerminalStatus: 'cancelled',
          completionTransition: 'none',
          deliveryTransition: 'none',
        },
      })
      expect(schedule).not.toHaveBeenCalled()
      expect(lateResultWrites(executed)).toHaveLength(0)
      expect(terminalMutations(executed)).toHaveLength(0)
      expect(log).toHaveBeenCalledWith(
        `[Subprocess] ${SUBPROCESS_LATE_RESULT_LEDGER_REFUSED_TOKEN}`,
        expect.objectContaining({ code: SUBPROCESS_LATE_RESULT_CONTRACT_INVALID, reason })
      )
    }
  )

  it('derives the dispatch correlation from the dispatch row, not the caller envelope', async () => {
    const { db, executed } = scriptedDb(cancelledWinnerResponder({ relation: true }))
    const service = new SubprocessResultPersistenceService(db, validator)

    await expect(
      service.recordLatePostCancellationResult({
        dispatch: subprocessEnvelope({ correlation_id: 'caller-chosen-correlation' }),
        cancelledTerminal: {
          tenant_id: ids.tenant,
          dispatch_id: ids.subprocess,
          subprocess_id: ids.subprocess,
          cancelled_result_id: cancelledResultId,
          terminal_status: 'cancelled',
          cancellation_idempotency_key: cancellationKey,
          cancellation_correlation_id: cancellationCorrelation,
        },
        lateResult: lateCandidate(),
        metadata: {
          observed_at: observation.observedAt.toISOString(),
          source: 'internal_subprocess_runtime',
          runtime_run_id: observation.runtimeRunId,
          runtime_step_id: observation.runtimeStepId,
          producer_attempt: 1,
        },
      })
    ).resolves.toMatchObject({ status: 'recorded' })
    expect(lateResultWrites(executed)[0]?.parameters[9]).toBe(
      `${ids.parentRun}:${ids.parentStep}:tool-call-1`
    )
  })

  it('returns a typed conflict when the claimed dispatch does not exist for the tenant', async () => {
    const { db, executed } = scriptedDb((sqlText, parameters) =>
      sqlText.includes('from "agent_subprocess_dispatch"')
        ? []
        : cancelledWinnerResponder({ relation: true })(sqlText, parameters)
    )

    await expect(
      new SubprocessResultPersistenceService(db, validator).recordLatePostCancellationResult({
        dispatch: subprocessEnvelope(),
        cancelledTerminal: {
          tenant_id: ids.tenant,
          dispatch_id: ids.subprocess,
          subprocess_id: ids.subprocess,
          cancelled_result_id: cancelledResultId,
          terminal_status: 'cancelled',
          cancellation_idempotency_key: cancellationKey,
          cancellation_correlation_id: cancellationCorrelation,
        },
        lateResult: lateCandidate(),
        metadata: {
          observed_at: observation.observedAt.toISOString(),
          source: 'internal_subprocess_runtime',
          runtime_run_id: observation.runtimeRunId,
          runtime_step_id: observation.runtimeStepId,
          producer_attempt: 1,
        },
      })
    ).resolves.toMatchObject({ status: 'conflict', reason: 'cancelled_terminal_mismatch' })
    expect(lateResultWrites(executed)).toHaveLength(0)
  })
})
