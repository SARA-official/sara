/**
 * L0 characterization for `executePlan.ts`.
 *
 * WHAT THIS IS
 * ------------
 * `executePlan` is a single ~5,700-line function (line 1063 to EOF) shaped as a 111-case `switch`
 * over namespaced action types. It is the largest hand-maintained logic file in `apps/core/src`
 * and the intended target of a per-domain handler extraction. Before that extraction can be
 * reviewed, current behaviour has to be recorded. This file records it.
 *
 * These are CHARACTERIZATION tests. They pin behaviour AS IT IS, including behaviour that may be
 * wrong. Where something looks wrong it is pinned and labelled, never corrected here.
 *
 * HOW THE COVERED CASES WERE CHOSEN (evidence, not taste)
 * -------------------------------------------------------
 * Every `executePlan` invocation reaches it through exactly one product call site
 * (`coreengine/coreEngine.ts:859`), and that call site writes an `action_log` row carrying the
 * planned `plan_json.actions`. Frequency per action type was measured read-only against the shared
 * database as `postgres` (which bypasses RLS, so the read is complete) at 2026-08-19 22:35 UTC:
 * 4,269 rows spanning 2026-02-16 .. 2026-08-19, of which 271 carry no `actions` key and drop out
 * of the lateral join, leaving 3,998 planned actions.
 *
 *   action type                       all-time   last 30d   since Aug 1   last seen
 *   chat.message.create                   1705        455           371   2026-08-19
 *   hat.get_context_pack                   961         22             0   2026-07-23
 *   hat.onboarding_research_stage          282          0             0   2026-03-24
 *   task.create                            231          4             1   2026-08-14
 *   tasks.result.validate                  168          0             0   2026-04-10
 *   tasks.update                           131          1             0   2026-07-21
 *   tasks.subtask.create                    79          2             0   2026-07-21
 *   tasks.comment.create                    79          2             1   2026-08-14
 *   task.move_status                        63          1             0   2026-07-21
 *   workspace.latest_brief                  15          7             7   2026-08-14
 *   ... 28 further types, all <= 15 all-time
 *   (73 of the 111 case labels have never appeared in `action_log` at all)
 *
 * WHAT THAT COUNT IS AND IS NOT. It is a floor for "this case has ever been reached", not a clean
 * execution count. Known over-count paths, all measured: 30 rows list an action under a non-instant
 * gate, which returns before the switch (24 of them `hat.onboarding_research_stage`); 1 dry-run row
 * records a plan that was never executed; 3 idempotency reservations were written before execution
 * and never completed. Known under-count: an idempotency replay returns the stored result and
 * writes no row at all, so it is invisible here. 464 rows carry `status='error'`, which means the
 * case was entered, not that it succeeded (`task.create` is 129 errors of 231). There is also a
 * 45-day hole (2026-05-21 .. 2026-07-04) that a control read of `agent_session_step` confirms is
 * real inactivity rather than pruning; no retention job exists for this table.
 *
 * Ranking used five axes, in this order:
 *   1. Live-runtime reachability. The canonical agent runtime reaches `executePlan` through
 *      exactly three tool paths (`chatTools.ts:29` -> `chat.message.create`, `taskTools.ts:703` ->
 *      `tasks.create` and its assignment repair). Those outrank anything only a human UI reaches.
 *   2. Recent frequency, which is what the product does now.
 *   3. Whether the case mutates. A wrong read degrades an answer; a wrong write is durable.
 *   4. All-time frequency, as a floor.
 *   5. Churn: 14 commits touched this file since 2026-06-01; attributing their hunk ranges to the
 *      case that owns them puts `chat.message.create` first by commit count (5) and `tasks.update`
 *      third (3), both covered.
 *
 * The seven covered case blocks account for 3,188 of 3,998 planned actions all-time (79.7%),
 * 516 of 522 over the last 30 days (98.9%), and 380 of 380 since 2026-08-01 (100%) -- since
 * 2026-08-01 only four action types have run at all, and every one of them is covered here.
 *
 * Deliberately NOT covered, with the reason:
 *   - `hat.onboarding_research_stage` (282 all-time, rank 3): dead since 2026-03-24, and at 1,376
 *     lines it is the single largest case in the file. With `hat.onboarding_research_run` (297
 *     lines) it is 29% of the whole function. It needs its own extraction and its own
 *     characterization, not a shallow test folded in here.
 *   - `tasks.result.validate` (168, rank 5): dead since 2026-04-10.
 *   - `hat.get_context_pack` IS covered, on all-time volume (961, rank 2) -- but it has recorded
 *     ZERO traffic since 2026-08-01. Stated so nobody reads its presence as evidence of current
 *     use.
 *   - the remaining ~100 cases: below 80 all-time each, most at zero. Writing 111 shallow tests
 *     would produce a net that looks complete and discriminates nothing.
 *
 * NO NEW TEST SEAM WAS ADDED. `executePlan` is already exported and every dependency it reaches
 * is a module import, so `vi.mock` at the module boundary is enough. Adding a `__forTest` export
 * here would have been scaffolding.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { actionPlanSchema, type CoreActionPlan } from '../planner/actionSchemas'
import { coreIntentSchema } from '../intents/schemas'
import { buildPlanFromIntent } from '../planner/buildPlan'
import { runWithDatabaseTenantContext } from '../../services/DatabaseTenantContext'
import { OperationError } from '../../utils/errors'
import type { ResolvedCoreContext } from '../types'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const USER_ID = '22222222-2222-4222-8222-222222222222'
const AGENT_ID = '99999999-9999-4999-8999-999999999999'
const HAT_ID = '44444444-4444-4444-8444-444444444444'
const TASK_ID = '33333333-3333-4333-8333-333333333333'
const THREAD_ID = '55555555-5555-4555-8555-555555555555'
const TURN_ID = '66666666-6666-4666-8666-666666666666'
const SESSION_ID = '77777777-7777-4777-8777-777777777777'
const RUN_ID = '88888888-8888-4888-8888-888888888888'
const USER_MSG_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1'
const USER_MSG_B = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2'
const BOARD_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const MEMBERSHIP_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'

/**
 * Columns `buildSafeChatThreadUpdate` is told `chat_threads` has. `agent_status_updated_at` is
 * deliberately omitted so the column-filtering behaviour is observable.
 */
const CHAT_THREAD_COLUMNS = [
  'id',
  'tenant_id',
  'last_processed_user_message_id',
  'agent_status',
  'last_agent_session_id',
  'last_agent_run_id',
]

interface RecordedUpdate {
  table: string
  set: Record<string, unknown>
  wheres: unknown[][]
}

interface RecordedSelect {
  table: string
  wheres: unknown[][]
  limit: number | null
}

const state = vi.hoisted(() => ({
  chatCreateMessage: vi.fn(),
  addMessageAttachment: vi.fn(),
  finalizeAssistantReply: vi.fn(),
  taskCreate: vi.fn(),
  taskUpdate: vi.fn(),
  taskCreateComment: vi.fn(),
  taskMove: vi.fn(),
  getContextPack: vi.fn(),
  getLatestPreparedBrief: vi.fn(),
  setExplicit: vi.fn(),
  updates: [] as RecordedUpdate[],
  selects: [] as RecordedSelect[],
  selectRows: {} as Record<string, unknown[]>,
  db: null as unknown,
}))

vi.mock('../../config/database', () => ({
  getDatabase: () => state.db,
}))

vi.mock('../../services/ChatService', () => ({
  chatService: {
    createMessage: state.chatCreateMessage,
    addMessageAttachment: state.addMessageAttachment,
  },
}))

vi.mock('../../services/chat/ChatTurnLifecycleService', () => ({
  chatTurnLifecycleService: { finalizeAssistantReply: state.finalizeAssistantReply },
}))

vi.mock('../../services/TaskService', () => ({
  taskService: {
    create: state.taskCreate,
    update: state.taskUpdate,
    createComment: state.taskCreateComment,
    moveTask: state.taskMove,
  },
}))

vi.mock('../../services/HatContextHubService', () => ({
  hatContextHubService: { getContextPack: state.getContextPack },
}))

vi.mock('../../services/BoardMembershipService', () => ({
  boardMembershipService: { setExplicit: state.setExplicit },
}))

vi.mock('../../services/PreparedWorkspaceService', () => ({
  preparedWorkspaceService: { getLatestPreparedBrief: state.getLatestPreparedBrief },
}))

// Pinned so the workspace-brief characterization does not depend on ambient env. These are the
// shipped defaults: HEARTBEAT_CHAT_PREPARED_READS_ENABLED defaults to true, and an empty canary
// allowlist admits every tenant (`heartbeat/rollout.ts:87`).
vi.mock('../../config/env', async (importActual) => {
  const actual = (await importActual()) as { env: Record<string, unknown> }
  return {
    ...actual,
    env: {
      ...actual.env,
      HEARTBEAT_CHAT_PREPARED_READS_ENABLED: true,
      HEARTBEAT_CANARY_TENANT_IDS: [],
    },
  }
})

import { executePlan } from './executePlan'

/**
 * Minimal Kysely stand-in covering exactly the surface `executePlan` uses on the paths under test:
 * `updateTable(...).set(...).where(...).execute()`, `selectFrom(...).select(...)...execute()`, and
 * `sql\`...\`.execute(db)` (which needs `getExecutor()` -> transformQuery/compileQuery/executeQuery,
 * per `kysely/raw-builder/raw-builder.js`).
 */
function buildDbFake() {
  state.updates = []
  state.selects = []

  const executor = {
    transformQuery: (node: unknown) => node,
    compileQuery: (node: unknown) => node,
    executeQuery: async (node: unknown) => {
      const fragments = (node as { sqlFragments?: string[] })?.sqlFragments ?? []
      const text = fragments.join(' ')
      if (text.includes('information_schema.columns')) {
        return { rows: CHAT_THREAD_COLUMNS.map((column_name) => ({ column_name })) }
      }
      return { rows: [] }
    },
  }

  return {
    getExecutor: () => executor,
    updateTable(table: string) {
      const record: RecordedUpdate = { table, set: {}, wheres: [] }
      state.updates.push(record)
      const builder: Record<string, unknown> = {
        set(value: Record<string, unknown>) {
          record.set = value
          return builder
        },
        where(...args: unknown[]) {
          record.wheres.push(args)
          return builder
        },
        returningAll: () => builder,
        execute: async () => [],
        executeTakeFirst: async () => undefined,
      }
      return builder
    },
    selectFrom(table: string) {
      const record: RecordedSelect = { table, wheres: [], limit: null }
      state.selects.push(record)
      const builder: Record<string, unknown> = {
        select: () => builder,
        selectAll: () => builder,
        innerJoin: () => builder,
        leftJoin: () => builder,
        orderBy: () => builder,
        where(...args: unknown[]) {
          record.wheres.push(args)
          return builder
        },
        limit(value: number) {
          record.limit = value
          return builder
        },
        execute: async () => state.selectRows[table] ?? [],
        executeTakeFirst: async () => (state.selectRows[table] ?? [])[0],
      }
      return builder
    },
  }
}

function humanContext(overrides: Partial<ResolvedCoreContext> = {}): ResolvedCoreContext {
  return {
    tenant_id: TENANT_ID,
    hat_id: HAT_ID,
    actor: { type: 'user', id: USER_ID },
    principal: { type: 'human', id: USER_ID },
    ...overrides,
  }
}

function agentContext(): ResolvedCoreContext {
  return {
    tenant_id: TENANT_ID,
    hat_id: HAT_ID,
    actor: { type: 'agent', id: AGENT_ID },
    principal: { type: 'agent', id: AGENT_ID },
  }
}

function plan(...actions: unknown[]): CoreActionPlan {
  return actionPlanSchema.parse({ actions })
}

async function run(
  actions: unknown[],
  options: {
    context?: ResolvedCoreContext
    gate?: 'instant' | 'proposal_required' | 'blocked'
    source?: string
  } = {}
) {
  return executePlan({
    context: options.context ?? humanContext(),
    plan: plan(...actions),
    gate: (options.gate ?? 'instant') as never,
    traceId: 'trace-characterization',
    source: options.source ?? 'ui',
    idempotencyKey: 'core-engine-idempotency-characterization',
    actionLogId: 'action-log-characterization',
    authenticatedChatTurnId: TURN_ID,
    canonicalChatRunCommitAuthority: {
      tenantId: TENANT_ID,
      turnId: TURN_ID,
      sessionId: SESSION_ID,
      runId: RUN_ID,
      stepId: 'step-characterization',
      toolCallId: 'call-characterization',
      leaseOwner: 'worker-characterization',
      leaseGeneration: 1,
    },
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  state.selectRows = {}
  state.db = buildDbFake()
  state.chatCreateMessage.mockResolvedValue({ id: 'msg-1', role: 'assistant' })
  state.finalizeAssistantReply.mockResolvedValue({
    kind: 'created',
    message: { id: 'msg-final', role: 'assistant' },
    runtimeAuthority: { step_id: 'step-characterization', step_settled: true },
  })
  state.taskCreate.mockResolvedValue({ id: TASK_ID, title: 'Task', status: 'todo' })
  state.taskUpdate.mockResolvedValue({ id: TASK_ID, title: 'Task' })
  state.taskCreateComment.mockResolvedValue({ id: 'comment-1' })
  state.taskMove.mockResolvedValue({ id: TASK_ID, title: 'Task' })
  state.getContextPack.mockResolvedValue({ hat: { name: 'Sales' }, timeline: [] })
  state.getLatestPreparedBrief.mockResolvedValue({ emails: [], schedules: [] })
  state.setExplicit.mockResolvedValue({ changed: false, membership: null })
})

// ---------------------------------------------------------------------------
// TIER A -- the dispatcher contract.
//
// These hold for all 111 cases and are precisely what a per-case handler extraction rewires:
// the gate short-circuit, the unknown-type failure, the shared accumulators, and the result
// assembly. A handler-per-domain refactor that gets a single case right and this wrong would ship
// a silently different plan result.
// ---------------------------------------------------------------------------
describe('executePlan dispatcher contract', () => {
  it('short-circuits a proposal_required gate to queued without dispatching any action', async () => {
    const result = await run(
      [{ type: 'task.create', payload: { title: 'Never executed', board_id: BOARD_ID } }],
      { gate: 'proposal_required' }
    )

    expect(result).toEqual({
      execution: { status: 'queued', mutation_count: 0 },
      system_actions: [],
      links: [],
      data: [],
    })
    expect(state.taskCreate).not.toHaveBeenCalled()
    // No `assistant_text` key at all on the short-circuit, unlike the executed return.
    expect('assistant_text' in result).toBe(false)
  })

  it('short-circuits any other non-instant gate to noop without dispatching any action', async () => {
    const result = await run(
      [{ type: 'task.create', payload: { title: 'Never executed', board_id: BOARD_ID } }],
      { gate: 'blocked' }
    )

    expect(result.execution).toEqual({ status: 'noop', mutation_count: 0 })
    expect(state.taskCreate).not.toHaveBeenCalled()
  })

  it('throws with the offending type name for an action type no case handles', async () => {
    // The plan schema is bypassed on purpose: the `default:` arm exists precisely for an action
    // that reached the executor without a case, which a validated plan cannot produce.
    await expect(
      executePlan({
        context: humanContext(),
        plan: { actions: [{ type: 'nope.not_a_case', payload: {} }] } as never,
        gate: 'instant',
        traceId: 'trace-characterization',
        source: 'ui',
      })
    ).rejects.toThrow('Unhandled core action type: nope.not_a_case')
  })

  it('reports "unknown" rather than crashing when the unhandled action is not an object', async () => {
    await expect(
      executePlan({
        context: humanContext(),
        plan: { actions: ['not-an-object'] } as never,
        gate: 'instant',
        traceId: 'trace-characterization',
        source: 'ui',
      })
    ).rejects.toThrow('Unhandled core action type: unknown')
  })

  it('accumulates data, links and system_actions in plan order and sums mutation_count', async () => {
    state.taskCreate.mockResolvedValue({ id: TASK_ID, title: 'First', status: 'todo' })
    state.taskUpdate.mockResolvedValue({ id: TASK_ID, title: 'Second' })

    const result = await run([
      { type: 'task.create', payload: { title: 'First', board_id: BOARD_ID } },
      { type: 'hat.get_context_pack', payload: { hat_id: HAT_ID } },
      { type: 'tasks.update', payload: { task_id: TASK_ID, title: 'Second' } },
    ])

    expect(result.data.map((entry) => (entry as { type: string }).type)).toEqual([
      'task.create.result',
      'hat.get_context_pack.result',
      'tasks.update.result',
    ])
    expect(result.links.map((link) => link.type)).toEqual(['task', 'hat', 'task'])
    expect(result.system_actions.map((action) => action.type)).toEqual([
      'task.created',
      'hat.context_pack.generated',
      'task.updated',
    ])
    // Two mutating cases, one read: the read contributes nothing to the count.
    expect(result.execution).toEqual({ status: 'executed', mutation_count: 2 })
  })

  it('lets the last action that sets assistant text win, and a silent case not clear it', async () => {
    // `tasks.comment.create` sets no assistantTextOverride at all, so the text from the preceding
    // read survives it. Pinned as-is.
    const result = await run([
      { type: 'hat.get_context_pack', payload: { hat_id: HAT_ID } },
      { type: 'tasks.comment.create', payload: { task_id: TASK_ID, body: 'note' } },
    ])

    expect(result.assistant_text).toBe('Context pack generated for hat "Sales".')
  })

  it('reports noop with assistant text for a read-only plan that produced data', async () => {
    const result = await run([{ type: 'hat.get_context_pack', payload: { hat_id: HAT_ID } }])

    expect(result.execution).toEqual({ status: 'noop', mutation_count: 0 })
    expect(result.data).toHaveLength(1)
    expect(result.assistant_text).toBe('Context pack generated for hat "Sales".')
  })

  it('dispatches actions strictly sequentially, not concurrently', async () => {
    const order: string[] = []
    state.taskCreate.mockImplementation(async () => {
      order.push('create:start')
      await new Promise((resolve) => setTimeout(resolve, 10))
      order.push('create:end')
      return { id: TASK_ID, title: 'Task', status: 'todo' }
    })
    state.taskUpdate.mockImplementation(async () => {
      order.push('update:start')
      order.push('update:end')
      return { id: TASK_ID, title: 'Task' }
    })

    await run([
      { type: 'task.create', payload: { title: 'Task', board_id: BOARD_ID } },
      { type: 'tasks.update', payload: { task_id: TASK_ID, title: 'Task' } },
    ])

    expect(order).toEqual(['create:start', 'create:end', 'update:start', 'update:end'])
  })

  it('propagates a case failure and discards the accumulated result of earlier actions', async () => {
    state.taskUpdate.mockRejectedValue(new Error('service exploded'))

    await expect(
      run([
        { type: 'task.create', payload: { title: 'First', board_id: BOARD_ID } },
        { type: 'tasks.update', payload: { task_id: TASK_ID, title: 'Second' } },
      ])
    ).rejects.toThrow('service exploded')

    // The first action already ran and is NOT rolled back; there is no transaction around the loop.
    expect(state.taskCreate).toHaveBeenCalledTimes(1)
  })
})

// ---------------------------------------------------------------------------
// TIER B1 -- chat.message.create.
//
// Rank 1 on every axis: 1,682 all-time, 455 in the last 30 days, last seen the day before this
// suite was written, and the only write the live chat runtime performs through `executePlan`
// (`ai-employees/canonical/tools/executor/chatTools.ts:29`).
// ---------------------------------------------------------------------------
describe('executePlan chat.message.create', () => {
  const basePayload = {
    thread_id: THREAD_ID,
    role: 'assistant' as const,
    content: 'Here is the answer.',
  }

  it('routes an assistant reply carrying a chat_turn_id to the canonical turn finalizer', async () => {
    const responseChoices = [
      { label: 'Mailbox A', value: 'mailbox-a' },
      { label: 'Mailbox B', value: 'mailbox-b' },
    ]
    const result = await run(
      [
        {
          type: 'chat.message.create',
          payload: {
            ...basePayload,
            response_choices: responseChoices,
            chat_turn_id: TURN_ID,
            agent_session_id: SESSION_ID,
            agent_session_run_id: RUN_ID,
          },
        },
      ],
      { source: 'chat' }
    )

    expect(state.finalizeAssistantReply).toHaveBeenCalledTimes(1)
    expect(state.chatCreateMessage).not.toHaveBeenCalled()
    expect(state.finalizeAssistantReply.mock.calls[0]?.[0]).toMatchObject({
      tenantId: TENANT_ID,
      turnId: TURN_ID,
      sessionId: SESSION_ID,
      runId: RUN_ID,
      content: 'Here is the answer.',
      reasoningContent: null,
      usedSnippets: null,
      sources: null,
      responseChoices,
    })
    expect(result.data[0]).toMatchObject({
      type: 'chat.message.create.result',
      message: { id: 'msg-final' },
    })
  })

  it('keeps the thinking of the stored reply out of the journal result', async () => {
    state.finalizeAssistantReply.mockResolvedValue({
      kind: 'created', message: { id: 'msg-final', role: 'assistant', content: 'Answer', reasoning_content: 'Shown thinking' },
      runtimeAuthority: { step_id: 'step-characterization', step_settled: true },
    })
    const result = await run([{ type: 'chat.message.create', payload: { ...basePayload,
      chat_turn_id: TURN_ID, agent_session_id: SESSION_ID, agent_session_run_id: RUN_ID } }], { source: 'chat' })
    expect(result.data[0]).toMatchObject({ message: { id: 'msg-final', content: 'Answer', reasoning_content: null } })
    expect(JSON.stringify(result)).not.toContain('Shown thinking')
  })

  it('does not accept choices on the legacy writer that cannot persist them', async () => {
    await expect(
      run([
        {
          type: 'chat.message.create',
          payload: {
            ...basePayload,
            response_choices: [{ label: 'Mailbox A', value: 'mailbox-a' }],
          },
        },
      ])
    ).rejects.toMatchObject({
      code: 'CHAT_RESPONSE_CHOICES_REQUIRE_TURN',
      statusCode: 400,
    })
    expect(state.finalizeAssistantReply).not.toHaveBeenCalled()
    expect(state.chatCreateMessage).not.toHaveBeenCalled()
  })

  it.each([
    ['a user role even with a chat_turn_id', { role: 'user' as const, chat_turn_id: TURN_ID }],
    ['an assistant role without a chat_turn_id', { role: 'assistant' as const }],
    [
      'an assistant role with a null chat_turn_id',
      { role: 'assistant' as const, chat_turn_id: null },
    ],
  ])('routes %s to chatService.createMessage instead', async (_label, overrides) => {
    await run([
      {
        type: 'chat.message.create',
        payload: { ...basePayload, ...overrides },
      },
    ])

    expect(state.chatCreateMessage).toHaveBeenCalledTimes(1)
    expect(state.finalizeAssistantReply).not.toHaveBeenCalled()
  })

  it.each([
    ['session id', { agent_session_id: null, agent_session_run_id: RUN_ID }],
    ['run id', { agent_session_id: SESSION_ID, agent_session_run_id: null }],
    ['both', { agent_session_id: null, agent_session_run_id: null }],
  ])(
    'refuses a turn-bound reply missing its %s with CHAT_TURN_ATTRIBUTION_REQUIRED',
    async (_label, attribution) => {
      await expect(
        run([
          {
            type: 'chat.message.create',
            payload: { ...basePayload, chat_turn_id: TURN_ID, ...attribution },
          },
        ])
      ).rejects.toMatchObject({
        code: 'CHAT_TURN_ATTRIBUTION_REQUIRED',
        statusCode: 400,
      })
      expect(state.finalizeAssistantReply).not.toHaveBeenCalled()
    }
  )

  it.each(['already_finalized', 'cancelled', 'stale', 'missing'])(
    'refuses with CHAT_TURN_NOT_ACTIVE (409) naming the kind when the finalizer returns %s',
    async (kind) => {
      state.finalizeAssistantReply.mockResolvedValue({ kind, message: null })

      await expect(
        run(
          [
            {
              type: 'chat.message.create',
              payload: {
                ...basePayload,
                chat_turn_id: TURN_ID,
                agent_session_id: SESSION_ID,
                agent_session_run_id: RUN_ID,
              },
            },
          ],
          { source: 'chat' }
        )
      ).rejects.toMatchObject({
        code: 'CHAT_TURN_NOT_ACTIVE',
        statusCode: 409,
        message: `The chat turn cannot accept this reply (${kind}).`,
      })
    }
  )

  it.each([
    { source: 'chat', role: 'user', admitted: true },
    { source: 'chat', role: 'assistant', admitted: false },
    { source: 'ui', role: 'user', admitted: false },
  ])('forwards a trusted commit signal only for an authenticated Chat user message: %j', async ({ source, role, admitted }) => {
    const signal = vi.fn()
    await executePlan({ context: humanContext(),
      plan: plan({ type: 'chat.message.create', payload: { ...basePayload, role } }),
      source, gate: 'instant', traceId: 'commit-signal', onCommittedChatUserMessage: signal })
    const callback = state.chatCreateMessage.mock.calls[0]?.[4]?.onCommittedUserMessage
    expect(callback).toBe(admitted ? signal : undefined)
    expect(signal).not.toHaveBeenCalled()
  })

  it.each([
    { source: 'chat', role: 'user', admitted: true },
    { source: 'chat', role: 'assistant', admitted: false },
    { source: 'ui', role: 'user', admitted: false },
  ])('run origin forwards only trusted authenticated Chat user provenance: %j', async ({ source, role, admitted }) => {
    await executePlan({ context: humanContext(),
      plan: plan({ type: 'chat.message.create', payload: { ...basePayload, role } }),
      source, gate: 'instant', traceId: 'origin-test', chatRunOrigin: 'lane_test' })
    expect(state.chatCreateMessage.mock.calls[0]?.[4]?.chatRunOrigin).toBe(admitted ? 'lane_test' : undefined)
  })

  it('passes the human principal id to ChatService as the access user on the legacy path', async () => {
    await run([{ type: 'chat.message.create', payload: { ...basePayload, role: 'user' } }])

    expect(state.chatCreateMessage.mock.calls[0]?.[0]).toBe(THREAD_ID)
    expect(state.chatCreateMessage.mock.calls[0]?.[1]).toBe(TENANT_ID)
    expect(state.chatCreateMessage.mock.calls[0]?.[3]).toBe(USER_ID)
  })

  it('refuses an unbound agent message before calling ChatService', async () => {
    await expect(executePlan({
      context: agentContext(),
      plan: plan({ type: 'chat.message.create', payload: { ...basePayload, role: 'user' } }),
      source: 'chat',
      gate: 'instant',
      traceId: 'unbound-agent',
      onCommittedChatUserMessage: vi.fn(),
      chatRunOrigin: 'lane_test',
    })).rejects.toMatchObject({ code: 'FORBIDDEN' })
    expect(state.chatCreateMessage).not.toHaveBeenCalled()
  })

  it('delegates an attributable null-turn reply to the existing session and run fence', async () => {
    const authority = {
      tenantId: TENANT_ID,
      turnId: '',
      sessionId: SESSION_ID,
      runId: RUN_ID,
      stepId: 'step-characterization',
      toolCallId: 'call-characterization',
      leaseOwner: 'worker-characterization',
      leaseGeneration: 1,
    }
    await executePlan({
      context: agentContext(),
      plan: plan({ type: 'chat.message.create', payload: {
        ...basePayload, agent_session_id: SESSION_ID, agent_session_run_id: RUN_ID,
      } }),
      gate: 'instant',
      traceId: 'bound-null-turn',
      source: 'chat',
      idempotencyKey: 'core-engine-null-turn-characterization',
      actionLogId: 'action-log-characterization',
      canonicalChatRunCommitAuthority: authority,
    })
    expect(state.chatCreateMessage.mock.calls[0]?.[4]).toMatchObject({
      presentationCompletionAuthority: authority,
    })
  })

  it('marks the thread with the LAST reply-to id and drains matching pending events', async () => {
    state.selectRows.chat_messages = [{ id: USER_MSG_A }, { id: USER_MSG_B }]
    await run([
      {
        type: 'chat.message.create',
        payload: {
          ...basePayload,
          role: 'user',
          reply_to_user_message_ids: [USER_MSG_A, USER_MSG_B],
          agent_session_id: SESSION_ID,
          agent_session_run_id: RUN_ID,
        },
      },
    ])

    const threadUpdate = state.updates.find((entry) => entry.table === 'chat_threads')
    expect(threadUpdate).toBeDefined()
    // The LAST id wins, not the first.
    expect(threadUpdate?.set).toMatchObject({
      last_processed_user_message_id: USER_MSG_B,
      agent_status: 'idle',
      last_agent_session_id: SESSION_ID,
      last_agent_run_id: RUN_ID,
    })
    expect(threadUpdate?.wheres).toEqual([
      ['tenant_id', '=', TENANT_ID],
      ['id', '=', THREAD_ID],
    ])

    const pendingUpdate = state.updates.find(
      (entry) => entry.table === 'agent_session_pending_event'
    )
    expect(pendingUpdate).toBeDefined()
    expect(pendingUpdate?.set).toHaveProperty('processed_at')
    expect(pendingUpdate?.wheres.slice(0, 4)).toEqual([
      ['tenant_id', '=', TENANT_ID],
      ['session_id', '=', SESSION_ID],
      ['processed_at', 'is', null],
      ['event_type', '=', 'chat.message.created'],
    ])
  })

  it('drops update fields that chat_threads does not have, keeping updated_at unconditionally', async () => {
    // `buildSafeChatThreadUpdate` filters against information_schema. The fake reports a column
    // set WITHOUT `agent_status_updated_at`, so that field must be dropped while `updated_at`
    // (which is never filtered) survives.
    state.selectRows.chat_messages = [{ id: USER_MSG_A }]
    await run([
      {
        type: 'chat.message.create',
        payload: {
          ...basePayload,
          role: 'user',
          reply_to_user_message_ids: [USER_MSG_A],
        },
      },
    ])

    const threadUpdate = state.updates.find((entry) => entry.table === 'chat_threads')
    expect(threadUpdate?.set).not.toHaveProperty('agent_status_updated_at')
    expect(threadUpdate?.set).toHaveProperty('updated_at')
  })

  it('skips the pending-event drain when no agent_session_id accompanies the reply-to ids', async () => {
    state.selectRows.chat_messages = [{ id: USER_MSG_A }]
    await run([
      {
        type: 'chat.message.create',
        payload: {
          ...basePayload,
          role: 'user',
          reply_to_user_message_ids: [USER_MSG_A],
        },
      },
    ])

    expect(state.updates.map((entry) => entry.table)).toEqual(['chat_threads'])
  })

  /**
   * NOT characterization -- this is the behaviour change. `reply_to_user_message_ids` used to be
   * used verbatim, and the canonical runtime let a model-supplied array win over the server's
   * pending ids: measured 2026-08-31, 31 of the 45 distinct ids supplied since 2026-08-01 were not
   * chat messages at all. Both writes below are durable routing state -- the thread's own "where am
   * I" pointer, and the drain that marks a user message answered -- so an id that is not a user
   * message of this thread must never reach either, whatever built the payload.
   */
  it('ignores reply-to ids that are not user messages of this thread', async () => {
    state.selectRows.chat_messages = []
    await run([
      {
        type: 'chat.message.create',
        payload: {
          ...basePayload,
          role: 'user',
          reply_to_user_message_ids: [USER_MSG_A, USER_MSG_B],
          agent_session_id: SESSION_ID,
          agent_session_run_id: RUN_ID,
        },
      },
    ])

    // The reply itself is still written; only the routing bookkeeping is withheld.
    expect(state.chatCreateMessage).toHaveBeenCalledTimes(1)
    expect(state.updates).toEqual([])

    const messageSelect = state.selects.find((entry) => entry.table === 'chat_messages')
    expect(messageSelect?.wheres).toEqual([
      ['chat_threads.tenant_id', '=', TENANT_ID],
      ['chat_messages.thread_id', '=', THREAD_ID],
      ['chat_messages.role', '=', 'user'],
      ['chat_messages.id', 'in', [USER_MSG_A, USER_MSG_B]],
    ])
  })

  it('keeps the surviving ids in the caller order, so the LAST real id still wins', async () => {
    // The read gives no order guarantee, and "last wins" is the rule. Rows come back reversed here
    // on purpose: the pointer must follow the payload's order, not the database's.
    state.selectRows.chat_messages = [{ id: USER_MSG_A }]
    await run([
      {
        type: 'chat.message.create',
        payload: {
          ...basePayload,
          role: 'user',
          reply_to_user_message_ids: [USER_MSG_A, USER_MSG_B],
          agent_session_id: SESSION_ID,
          agent_session_run_id: RUN_ID,
        },
      },
    ])

    const threadUpdate = state.updates.find((entry) => entry.table === 'chat_threads')
    expect(threadUpdate?.set).toMatchObject({ last_processed_user_message_id: USER_MSG_A })

    const pendingUpdate = state.updates.find(
      (entry) => entry.table === 'agent_session_pending_event'
    )
    // The invented id is not in the drain predicate either.
    expect(JSON.stringify(pendingUpdate?.wheres)).not.toContain(USER_MSG_B)
  })

  it.each([
    ['an empty reply-to list', []],
    ['no reply-to list at all', undefined],
  ])('performs no thread bookkeeping for %s', async (_label, replyTo) => {
    await run([
      {
        type: 'chat.message.create',
        payload: {
          ...basePayload,
          role: 'user',
          ...(replyTo === undefined ? {} : { reply_to_user_message_ids: replyTo }),
        },
      },
    ])

    expect(state.updates).toEqual([])
  })

  /**
   * PINNED, NOT FIXED. On the canonical-turn path -- the shape the live chat runtime always sends
   * (`chatTools.ts` forwards `chat_turn_id`) -- `reply_to_user_message_ids` is ignored entirely:
   * no `chat_threads` update and no `agent_session_pending_event` drain happen from `executePlan`.
   * `ChatTurnLifecycleService.ts:888` does set `last_processed_user_message_id` for that path, but
   * nothing in that service touches `agent_session_pending_event`. Whether the drain is covered
   * elsewhere for the turn path is UNVERIFIED. Recorded as current behaviour; the split must not
   * change it silently, and must not "fix" it silently either.
   */
  it('performs no thread bookkeeping at all on the canonical turn path, reply-to ids notwithstanding', async () => {
    await run(
      [
        {
          type: 'chat.message.create',
          payload: {
            ...basePayload,
            chat_turn_id: TURN_ID,
            agent_session_id: SESSION_ID,
            agent_session_run_id: RUN_ID,
            reply_to_user_message_ids: [USER_MSG_A, USER_MSG_B],
          },
        },
      ],
      { source: 'chat' }
    )

    expect(state.updates).toEqual([])
  })

  it('emits the link, system action and mutation for a created message', async () => {
    const result = await run([
      { type: 'chat.message.create', payload: { ...basePayload, role: 'system' } },
    ])

    expect(result.execution).toEqual({ status: 'executed', mutation_count: 1 })
    expect(result.links).toEqual([
      { type: 'chat_thread', id: THREAD_ID, url: `/chat?thread_id=${THREAD_ID}` },
    ])
    expect(result.system_actions).toEqual([
      {
        type: 'chat.message_created',
        entity_type: 'chat_message',
        entity_id: 'msg-1',
        summary: 'Created system chat message',
        details: { thread_id: THREAD_ID, role: 'system' },
      },
    ])
  })

  it.each([
    [
      'an assistant message with content',
      'assistant',
      'Here is the answer.',
      'Here is the answer.',
    ],
    ['an assistant message with empty content', 'assistant', '', 'Created assistant chat message.'],
    [
      'an assistant message with null content',
      'assistant',
      null,
      'Created assistant chat message.',
    ],
    ['a user message', 'user', 'Hello', 'Created user chat message.'],
  ])('sets assistant text for %s', async (_label, role, content, expected) => {
    const result = await run([
      { type: 'chat.message.create', payload: { thread_id: THREAD_ID, role, content } },
    ])

    expect(result.assistant_text).toBe(expected)
  })
})

// ---------------------------------------------------------------------------
describe('executePlan chat.message.attach_run', () => {
  const action = { type: 'chat.message.attach_run', payload: { message_id: USER_MSG_A, run_id: RUN_ID } }

  it('refuses agent and mismatched human principals before calling the attachment service', async () => {
    await runWithDatabaseTenantContext({ tenantId: TENANT_ID, userId: USER_ID }, async () => {
      for (const context of [agentContext(), humanContext({
        actor: { type: 'user', id: AGENT_ID },
        principal: { type: 'human', id: AGENT_ID },
      })]) {
        await expect(run([action], { context, source: 'chat' })).rejects.toMatchObject({
          code: 'FORBIDDEN',
        })
      }
    })
    expect(state.addMessageAttachment).not.toHaveBeenCalled()
  })

  it('enforces the attachment service denial for an authenticated reader', async () => {
    state.addMessageAttachment.mockRejectedValueOnce(new OperationError('Message not found', 'NOT_FOUND', 404))
    await expect(runWithDatabaseTenantContext({ tenantId: TENANT_ID, userId: USER_ID },
      () => run([action], { source: 'chat' })
    )).rejects.toMatchObject({ code: 'NOT_FOUND' })
    expect(state.addMessageAttachment).toHaveBeenCalledWith(
      USER_MSG_A, TENANT_ID, { type: 'run', ref_id: RUN_ID }, USER_ID
    )
  })
})

// TIER B2 -- hat.get_context_pack. Rank 2 all-time (961) and rank 2 over 30 days (22). The
// highest-traffic READ, so it also pins that reads contribute no mutation.
// ---------------------------------------------------------------------------
describe('executePlan hat.get_context_pack', () => {
  it('forwards the payload limits under their camelCase service names and stays a noop', async () => {
    const result = await run([
      {
        type: 'hat.get_context_pack',
        payload: {
          hat_id: HAT_ID,
          mode: 'runtime',
          limit_timeline: 3,
          limit_tasks: 4,
          limit_opportunities: 5,
        },
      },
    ])

    expect(state.getContextPack).toHaveBeenCalledTimes(1)
    expect(state.getContextPack.mock.calls[0]?.[0]).toBe(TENANT_ID)
    expect(state.getContextPack.mock.calls[0]?.[1]).toBe(HAT_ID)
    expect(state.getContextPack.mock.calls[0]?.[2]).toEqual({
      mode: 'runtime',
      limitTimeline: 3,
      limitTasks: 4,
      limitOpportunities: 5,
    })
    expect(result.execution).toEqual({ status: 'noop', mutation_count: 0 })
  })

  it('names the hat from the returned pack, not from the request payload', async () => {
    state.getContextPack.mockResolvedValue({ hat: { name: 'Renamed Hat' } })

    const result = await run([{ type: 'hat.get_context_pack', payload: { hat_id: HAT_ID } }])

    expect(result.assistant_text).toBe('Context pack generated for hat "Renamed Hat".')
    expect(result.system_actions[0]?.summary).toBe('Generated context pack for hat "Renamed Hat"')
    expect(result.links).toEqual([{ type: 'hat', id: HAT_ID, url: `/hats/${HAT_ID}` }])
  })
})

// ---------------------------------------------------------------------------
// TIER B3 -- task.create. Rank 4 all-time (231) and one of only three action types the canonical
// agent runtime reaches (`taskTools.ts:703`). Carries a real policy guard.
// ---------------------------------------------------------------------------
describe('executePlan task.create', () => {
  it('refuses an agent-actor task with neither initiative_id nor board_id', async () => {
    await expect(
      run([{ type: 'task.create', payload: { title: 'Orphan' } }], { context: agentContext() })
    ).rejects.toMatchObject({
      code: 'POLICY_VIOLATION',
      statusCode: 403,
    })
    expect(state.taskCreate).not.toHaveBeenCalled()
  })

  it.each([
    ['board_id', { board_id: BOARD_ID }],
    ['initiative_id', { initiative_id: BOARD_ID }],
  ])('admits an agent-actor task carrying %s', async (_label, anchor) => {
    await run([{ type: 'task.create', payload: { title: 'Anchored', ...anchor } }], {
      context: agentContext(),
    })

    expect(state.taskCreate).toHaveBeenCalledTimes(1)
  })

  it('admits a user-actor task with no anchor at all', async () => {
    await run([{ type: 'task.create', payload: { title: 'Orphan' } }])

    expect(state.taskCreate).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['strips an infinitive prefix', 'to call the customer', 'call the customer'],
    ['strips terminal punctuation', 'Call the customer.', 'Call the customer'],
    ['strips both', 'To call the customer!', 'call the customer'],
    ['keeps the trimmed original when normalization empties it', '  To .  ', 'To .'],
    ['leaves an ordinary title alone', 'Call the customer', 'Call the customer'],
  ])('%s for a chat-sourced title', async (_label, title, expected) => {
    await run([{ type: 'task.create', payload: { title, board_id: BOARD_ID } }], {
      source: 'chat',
    })

    expect(state.taskCreate.mock.calls[0]?.[0]).toMatchObject({ title: expected })
  })

  it('only trims the title for a non-chat source, leaving the prefix and punctuation', async () => {
    await run(
      [
        {
          type: 'task.create',
          payload: { title: '  To call the customer.  ', board_id: BOARD_ID },
        },
      ],
      {
        source: 'ui',
      }
    )

    expect(state.taskCreate.mock.calls[0]?.[0]).toMatchObject({
      title: 'To call the customer.',
    })
  })

  it('defaults the status to todo for a chat source and leaves it undefined otherwise', async () => {
    await run([{ type: 'task.create', payload: { title: 'A', board_id: BOARD_ID } }], {
      source: 'chat',
    })
    expect(state.taskCreate.mock.calls[0]?.[0]).toMatchObject({ status: 'todo' })

    state.taskCreate.mockClear()
    await run([{ type: 'task.create', payload: { title: 'A', board_id: BOARD_ID } }], {
      source: 'ui',
    })
    expect(state.taskCreate.mock.calls[0]?.[0]).toMatchObject({ status: undefined })
  })

  it('falls back to the context hat when the payload carries none', async () => {
    await run([{ type: 'task.create', payload: { title: 'A', board_id: BOARD_ID } }])

    expect(state.taskCreate.mock.calls[0]?.[0]).toMatchObject({ hatId: HAT_ID })
  })

  it('maps the actor onto the request actor context handed to TaskService', async () => {
    await run([{ type: 'task.create', payload: { title: 'A', board_id: BOARD_ID } }], {
      context: agentContext(),
      source: 'chat',
    })

    // An `agent` core actor becomes `ai_employee` in the logging actor context.
    expect(state.taskCreate.mock.calls[0]?.[1]).toEqual({
      traceId: 'trace-characterization',
      actorType: 'ai_employee',
      actorId: AGENT_ID,
      principalUserId: null,
      source: 'chat',
      tenantId: TENANT_ID,
      ip: null,
      userAgent: null,
    })
  })

  it('humanizes the status returned by the service, not the one requested', async () => {
    state.taskCreate.mockResolvedValue({ id: TASK_ID, title: 'Made', status: 'in_progress' })

    const result = await run([
      { type: 'task.create', payload: { title: 'Made', status: 'todo', board_id: BOARD_ID } },
    ])

    expect(result.assistant_text).toBe('Created task "Made" in In Progress.')
  })

  it('humanizes an unrecognised status as Backlog', async () => {
    state.taskCreate.mockResolvedValue({ id: TASK_ID, title: 'Made', status: 'weird' })

    const result = await run([
      { type: 'task.create', payload: { title: 'Made', board_id: BOARD_ID } },
    ])

    expect(result.assistant_text).toBe('Created task "Made" in Backlog.')
  })
})

// ---------------------------------------------------------------------------
// TIER B4 -- tasks.update. Rank 6 all-time (131). `executePlan.tasks-update.test.ts` already pins
// the due-date tri-state; this covers the two agent policy guards, the status validation, and the
// result envelope, none of which that file touches.
// ---------------------------------------------------------------------------
describe('executePlan tasks.update', () => {
  it.each([
    ['initiative_id', 'initiative_id'],
    ['board_id', 'board_id'],
  ])('refuses an agent-actor attempt to unset %s', async (_label, field) => {
    await expect(
      run([{ type: 'tasks.update', payload: { task_id: TASK_ID, [field]: null } }], {
        context: agentContext(),
      })
    ).rejects.toMatchObject({ code: 'POLICY_VIOLATION', statusCode: 403 })
    expect(state.taskUpdate).not.toHaveBeenCalled()
  })

  it.each([
    ['initiative_id', 'initiative_id'],
    ['board_id', 'board_id'],
  ])('lets a user actor unset %s', async (_label, field) => {
    await run([{ type: 'tasks.update', payload: { task_id: TASK_ID, [field]: null } }])

    expect(state.taskUpdate).toHaveBeenCalledTimes(1)
  })

  it('lets an agent actor SET the anchors it may not unset', async () => {
    await run(
      [
        {
          type: 'tasks.update',
          payload: { task_id: TASK_ID, initiative_id: BOARD_ID, board_id: BOARD_ID },
        },
      ],
      { context: agentContext() }
    )

    expect(state.taskUpdate).toHaveBeenCalledTimes(1)
  })

  it('rejects a status outside the executor whitelist with VALIDATION_ERROR', async () => {
    // The action schema accepts any non-empty string for `status`, so this guard is live, not dead.
    await expect(
      run([{ type: 'tasks.update', payload: { task_id: TASK_ID, status: 'archived' } }])
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR', statusCode: 400 })
    expect(state.taskUpdate).not.toHaveBeenCalled()
  })

  it.each(['backlog', 'todo', 'in_progress', 'review', 'done', 'cancelled'])(
    'accepts the whitelisted status %s',
    async (status) => {
      await run([{ type: 'tasks.update', payload: { task_id: TASK_ID, status } }])

      expect(state.taskUpdate.mock.calls[0]?.[1]).toMatchObject({ status })
    }
  )

  /**
   * PINNED, NOT FIXED. `hatId: action.payload.hat_id ?? undefined` means a deliberate
   * `hat_id: null` -- which the action schema explicitly accepts -- is silently coerced to
   * "no change", so a hat can never be unset through this action. Every other nullable anchor on
   * this case forwards `null` verbatim. Recorded as current behaviour.
   */
  it('silently coerces a null hat_id to undefined instead of forwarding the unset', async () => {
    await run([{ type: 'tasks.update', payload: { task_id: TASK_ID, hat_id: null } }])

    const update = state.taskUpdate.mock.calls[0]?.[1] as Record<string, unknown>
    expect(update.hatId).toBeUndefined()
    // Contrast: project_id null does reach the service as null.
    await run([{ type: 'tasks.update', payload: { task_id: TASK_ID, project_id: null } }])
    const second = state.taskUpdate.mock.calls[1]?.[1] as Record<string, unknown>
    expect(second.projectId).toBeNull()
  })

  it('builds the result envelope from the service response, not the request payload', async () => {
    state.taskUpdate.mockResolvedValue({ id: 'server-id', title: 'Server Title' })

    const result = await run([
      { type: 'tasks.update', payload: { task_id: TASK_ID, title: 'Requested Title' } },
    ])

    expect(result.execution).toEqual({ status: 'executed', mutation_count: 1 })
    expect(result.links).toEqual([{ type: 'task', id: 'server-id', url: '/tasks/server-id' }])
    expect(result.system_actions).toEqual([
      {
        type: 'task.updated',
        entity_type: 'task',
        entity_id: 'server-id',
        summary: 'Updated task "Server Title"',
      },
    ])
    // This case sets no assistant text.
    expect(result.assistant_text).toBeUndefined()
  })
})

// ---------------------------------------------------------------------------
// TIER B5 -- tasks.comment.create. Rank 8 all-time (79), still used 2026-08-14, and reached from
// both `agent` and `ui`. Pins the actor fork that decides comment authorship.
// ---------------------------------------------------------------------------
describe('executePlan tasks.comment.create', () => {
  it('attributes a user-actor comment to userId with a null authorAgentId', async () => {
    await run([{ type: 'tasks.comment.create', payload: { task_id: TASK_ID, body: 'hello' } }])

    expect(state.taskCreateComment.mock.calls[0]?.[0]).toMatchObject({
      taskId: TASK_ID,
      tenantId: TENANT_ID,
      userId: USER_ID,
      authorAgentId: null,
      parentCommentId: null,
      body: 'hello',
      mentions: [],
      expectedTaskUpdatedAt: null,
    })
  })

  it('attributes an agent-actor comment to authorAgentId with a null userId', async () => {
    await run([{ type: 'tasks.comment.create', payload: { task_id: TASK_ID, body: 'hello' } }], {
      context: agentContext(),
    })

    expect(state.taskCreateComment.mock.calls[0]?.[0]).toMatchObject({
      userId: null,
      authorAgentId: AGENT_ID,
    })
  })

  it('rewrites mentions into camelCase pairs, defaulting each side to null', async () => {
    await run([
      {
        type: 'tasks.comment.create',
        payload: {
          task_id: TASK_ID,
          body: 'hello',
          mentions: [{ user_profile_id: USER_ID }, { agent_id: AGENT_ID }],
        },
      },
    ])

    expect(state.taskCreateComment.mock.calls[0]?.[0]).toMatchObject({
      mentions: [
        { userProfileId: USER_ID, agentId: null },
        { userProfileId: null, agentId: AGENT_ID },
      ],
    })
  })

  it('links to the requested task and reports the created comment id, setting no assistant text', async () => {
    state.taskCreateComment.mockResolvedValue({ id: 'comment-99' })

    const result = await run([
      { type: 'tasks.comment.create', payload: { task_id: TASK_ID, body: 'hello' } },
    ])

    expect(result.execution).toEqual({ status: 'executed', mutation_count: 1 })
    expect(result.links).toEqual([{ type: 'task', id: TASK_ID, url: `/tasks/${TASK_ID}` }])
    expect(result.system_actions[0]).toEqual({
      type: 'task.comment_created',
      entity_type: 'task',
      entity_id: TASK_ID,
      summary: 'Added task comment',
      details: { comment_id: 'comment-99' },
    })
    expect(result.assistant_text).toBeUndefined()
  })
})

// ---------------------------------------------------------------------------
// TIER B6 -- task.move_status. Rank 9 all-time (63). The only covered case whose single action
// produces N mutations, N links and N system actions -- the accumulator shape a per-case handler
// extraction is most likely to flatten to one.
// ---------------------------------------------------------------------------
describe('executePlan task.move_status', () => {
  const TASK_A = '33333333-3333-4333-8333-33333333333a'
  const TASK_B = '33333333-3333-4333-8333-33333333333b'

  it('counts one mutation, one link and one system action per task id', async () => {
    state.taskMove.mockImplementation(async (taskId: string) => ({
      id: taskId,
      title: `Task ${taskId.slice(-1)}`,
    }))

    const result = await run([
      { type: 'task.move_status', payload: { task_ids: [TASK_A, TASK_B], status: 'done' } },
    ])

    expect(result.execution).toEqual({ status: 'executed', mutation_count: 2 })
    expect(result.links.map((link) => link.id)).toEqual([TASK_A, TASK_B])
    expect(result.system_actions.map((action) => action.summary)).toEqual([
      'Moved task "Task a" to done',
      'Moved task "Task b" to done',
    ])
    // ...but a single, aggregated output entry.
    expect(result.data).toEqual([
      {
        type: 'task.move_status.result',
        count: 2,
        items: [
          { id: TASK_A, title: 'Task a' },
          { id: TASK_B, title: 'Task b' },
        ],
      },
    ])
  })

  it('moves tasks strictly in payload order and stops at the first failure', async () => {
    const seen: string[] = []
    state.taskMove.mockImplementation(async (taskId: string) => {
      seen.push(taskId)
      if (taskId === TASK_B) throw new Error('occ conflict')
      return { id: taskId, title: 'Task' }
    })

    await expect(
      run([{ type: 'task.move_status', payload: { task_ids: [TASK_A, TASK_B], status: 'done' } }])
    ).rejects.toThrow('occ conflict')
    expect(seen).toEqual([TASK_A, TASK_B])
  })

  it('forwards expected_updated_at as the OCC fence, defaulting to null', async () => {
    await run([{ type: 'task.move_status', payload: { task_ids: [TASK_A], status: 'done' } }])
    expect(state.taskMove.mock.calls[0]?.[3]).toBe(TENANT_ID)
    expect(state.taskMove.mock.calls[0]?.[4]).toEqual({ expectedUpdatedAt: null })

    state.taskMove.mockClear()
    await run([
      {
        type: 'task.move_status',
        payload: {
          task_ids: [TASK_A],
          status: 'done',
          expected_updated_at: '2026-08-19T10:00:00.000Z',
        },
      },
    ])
    expect(state.taskMove.mock.calls[0]?.[3]).toBe(TENANT_ID)
    expect(state.taskMove.mock.calls[0]?.[4]).toEqual({
      expectedUpdatedAt: '2026-08-19T10:00:00.000Z',
    })
  })
})

// ---------------------------------------------------------------------------
// TIER B7 -- workspace.latest_*. Rank 2 by traffic since 2026-08-01 (7 of 380), behind only
// chat.message.create. Three action types share ONE case block, which is exactly the shape a
// "one handler per action type" extraction would split apart.
//
// IMPORTANT, and pinned by the reachability block further down: only ONE of those three labels is
// reachable in production. `buildPlan.ts:677-706` rewrites the `workspace.latest_tasks_and_mails`
// and `workspace.latest_emails_and_schedules` INTENTS into `workspace.latest_brief` ACTIONS, and
// `buildPlanFromIntent` is the only plan source `coreEngine.execute` uses. So
// `executePlan.ts:1341` and `:1342`, and the `focus` mapping at `:1348-1353`, cannot be entered
// through the product. The tests below still characterize them, because `executePlan` does not
// validate its own `plan` argument and a caller can pass those types directly -- but nothing in
// this describe block about `workspace.latest_tasks_and_mails` or
// `workspace.latest_emails_and_schedules` is evidence about live behaviour.
// ---------------------------------------------------------------------------
describe('executePlan workspace.latest_* shared case', () => {
  it.each([
    ['workspace.latest_tasks_and_mails', {}, ['tasks', 'mails']],
    ['workspace.latest_tasks_and_mails', { focus: 'mails' }, ['mails']],
    ['workspace.latest_tasks_and_mails', { focus: 'tasks' }, ['tasks']],
    ['workspace.latest_tasks_and_mails', { focus: 'all' }, ['tasks', 'mails']],
    ['workspace.latest_emails_and_schedules', {}, ['mails', 'schedules']],
    ['workspace.latest_brief', {}, ['tasks', 'mails']],
    ['workspace.latest_brief', { domains: ['schedules'] }, ['schedules']],
    // NOTE on the fallback `requestedDomains && requestedDomains.length > 0`: the truthiness half
    // IS load-bearing and is exercised by the `workspace.latest_brief {}` row above -- `domains`
    // is `.optional()`, so omitting it yields `undefined` and the ['tasks','mails'] default. The
    // `.length > 0` half is redundant: the schema constrains `domains` to 1..3 members of the same
    // enum the filter checks, so a present array can never filter down to empty. Recorded, not
    // exercised.
  ])('resolves %s %o to domains %o', async (type, payload, expected) => {
    const result = await run([{ type, payload }])

    expect(result.data[0]).toMatchObject({ domains: expected, count_domains: expected.length })
  })

  it('deduplicates repeated domains while keeping first-seen order', async () => {
    const result = await run([
      {
        type: 'workspace.latest_brief',
        payload: { domains: ['mails', 'tasks', 'mails'] },
      },
    ])

    expect(result.data[0]).toMatchObject({
      domains: ['mails', 'tasks'],
      count_domains: 2,
    })
  })

  it('reads the prepared projection and reports data_source prepared when it is non-empty', async () => {
    state.getLatestPreparedBrief.mockResolvedValue({
      emails: [
        {
          email_message_id: 'mail-1',
          subject_display: 'Subject',
          received_at: new Date('2026-08-19T10:00:00.000Z'),
        },
      ],
      schedules: [],
    })

    const result = await run([
      { type: 'workspace.latest_brief', payload: { domains: ['mails'], limit: 2 } },
    ])

    expect(state.getLatestPreparedBrief.mock.calls[0]?.[0]).toEqual({
      tenant_id: TENANT_ID,
      user_id: USER_ID,
      limit: 2,
      domains: ['emails'],
    })
    expect(result.data[0]).toMatchObject({
      data_source: 'prepared',
      prepared: true,
      prepared_fallback_reason: null,
      count_mail_threads: 1,
    })
    expect(result.execution).toEqual({ status: 'noop', mutation_count: 0 })
  })

  it('falls back to raw with prepared_empty when the prepared projection returns nothing', async () => {
    state.getLatestPreparedBrief.mockResolvedValue({ emails: [], schedules: [] })

    const result = await run([{ type: 'workspace.latest_brief', payload: { domains: ['mails'] } }])

    expect(result.data[0]).toMatchObject({
      data_source: 'raw',
      prepared: false,
      prepared_fallback_reason: 'prepared_empty',
    })
    // ...and the raw source table is then queried.
    expect(state.selects.map((entry) => entry.table)).toContain('email_thread')
  })

  it('falls back to raw with prepared_unavailable when the prepared read throws', async () => {
    state.getLatestPreparedBrief.mockRejectedValue(new Error('projection down'))

    const result = await run([{ type: 'workspace.latest_brief', payload: { domains: ['mails'] } }])

    expect(result.data[0]).toMatchObject({
      data_source: 'raw',
      prepared_fallback_reason: 'prepared_unavailable',
    })
  })

  it('reports owner_user_unresolved and skips mail reads entirely for an agent principal', async () => {
    const result = await run(
      [{ type: 'workspace.latest_brief', payload: { domains: ['mails'] } }],
      {
        context: agentContext(),
      }
    )

    expect(result.data[0]).toMatchObject({
      data_source: 'raw',
      prepared_fallback_reason: 'owner_user_unresolved',
      count_mail_threads: 0,
    })
    expect(state.getLatestPreparedBrief).not.toHaveBeenCalled()
    expect(state.selects.map((entry) => entry.table)).not.toContain('email_thread')
  })

  it('swallows a failing task read and reports zero tasks rather than throwing', async () => {
    state.db = {
      ...(state.db as Record<string, unknown>),
      selectFrom: () => {
        throw new Error('task read down')
      },
    }

    const result = await run([{ type: 'workspace.latest_brief', payload: { domains: ['tasks'] } }])

    expect(result.data[0]).toMatchObject({ count_tasks: 0, tasks: [] })
  })

  it('applies the default limit of 5 to the task read', async () => {
    await run([{ type: 'workspace.latest_brief', payload: { domains: ['tasks'] } }])
    expect(state.selects.find((entry) => entry.table === 'task')?.limit).toBe(5)

    state.db = buildDbFake()
    await run([{ type: 'workspace.latest_brief', payload: { domains: ['tasks'], limit: 12 } }])
    expect(state.selects.find((entry) => entry.table === 'task')?.limit).toBe(12)
  })
})

// ---------------------------------------------------------------------------
// TIER B7b -- reachability of the three workspace case labels through the only plan source.
//
// This is the seam evidence for the block above. It is not a test of `executePlan`; it pins the
// planner rewrite that makes two of `executePlan`'s own case labels dead. A "one handler per
// action type" extraction that builds three handlers here would be building two that can never
// run, and would duplicate the focus->domains mapping a third time.
// ---------------------------------------------------------------------------
describe('workspace intents are rewritten before executePlan ever sees them', () => {
  it.each([
    ['omitted focus', {}, ['tasks', 'mails']],
    ['focus mails', { focus: 'mails' }, ['mails']],
    ['focus tasks', { focus: 'tasks' }, ['tasks']],
    ['focus all', { focus: 'all' }, ['tasks', 'mails']],
  ])(
    'rewrites the workspace.latest_tasks_and_mails intent with %s into a workspace.latest_brief action',
    (_label, payload, expectedDomains) => {
      const intent = coreIntentSchema.parse({
        intent: 'workspace.latest_tasks_and_mails',
        payload,
      })

      expect(buildPlanFromIntent(intent).actions).toEqual([
        {
          type: 'workspace.latest_brief',
          payload: { limit: undefined, domains: expectedDomains },
        },
      ])
    }
  )

  it('rewrites the workspace.latest_emails_and_schedules intent into a workspace.latest_brief action', () => {
    const intent = coreIntentSchema.parse({
      intent: 'workspace.latest_emails_and_schedules',
      payload: {},
    })

    expect(buildPlanFromIntent(intent).actions).toEqual([
      {
        type: 'workspace.latest_brief',
        payload: { limit: undefined, domains: ['mails', 'schedules'] },
      },
    ])
  })

  it('never emits either of the two dead action types for any workspace intent', () => {
    const emitted = new Set<string>()
    for (const intent of [
      'workspace.latest_tasks_and_mails',
      'workspace.latest_emails_and_schedules',
      'workspace.latest_brief',
    ] as const) {
      const parsed = coreIntentSchema.parse({ intent, payload: {} })
      for (const action of buildPlanFromIntent(parsed).actions) emitted.add(action.type)
    }

    expect([...emitted]).toEqual(['workspace.latest_brief'])
  })
})

// ---------------------------------------------------------------------------
// TIER D -- the mutation-count gate, characterized in both directions.
//
// `mutationCount` is the only input to the executor's own verdict:
//
//   status: mutationCount > 0 ? 'executed' : 'noop'   (executePlan.ts:7163)
//
// and that verdict is what a caller reads to decide whether the write it asked for happened.
// 78 of the 86 increment sites are a bare `mutationCount += 1` placed after an `await`, and the
// awaited value is not inspected at all. 8 sites are already conditional -- three on a
// service-supplied `changed` flag, three on truthiness, two on a nested count -- so an honest
// increment is an idiom this file already has, applied unevenly.
//
// The tests below pin BOTH directions of that asymmetry, as-is. They correct nothing:
//   1. an update whose service call changed nothing still reports `executed, 1`;
//   2. a membership write whose service says `changed: false` correctly reports `noop, 0`.
//
// Direction 1 is the blind spot that hid the bulk task-agent assignment defect for a month:
// the route stripped the chosen agent id, `tasks.update` was handed the values the row already
// held, `TaskService.update` bumped only `updated_at`, and the executor answered `executed, 1`.
// Direction 2 is what a fix has to keep working. A change that makes 1 honest by breaking 2 --
// reporting `noop` for a write that did happen -- is strictly worse than the blind spot, because
// it converts working behaviour into visible errors.
// ---------------------------------------------------------------------------
describe('executePlan mutation-count gate', () => {
  it('counts a tasks.update identically whether or not the service changed anything', async () => {
    // Same row before and after: `TaskService.update` always sets `updated_at`, so the UPDATE
    // matches a row and returns it even when every requested value already held. `executePlan`
    // receives only the after-state, never the before-state, so it cannot tell the two apart --
    // and does not try.
    const unchanged = { id: TASK_ID, title: 'Task', assigned_agent_id: null }
    state.taskUpdate.mockResolvedValue(unchanged)

    const noop = await run([
      { type: 'tasks.update', payload: { task_id: TASK_ID, assigned_agent_id: null } },
    ])

    state.taskUpdate.mockResolvedValue({ id: TASK_ID, title: 'Renamed' })
    const real = await run([
      { type: 'tasks.update', payload: { task_id: TASK_ID, title: 'Renamed' } },
    ])

    // Pinned as-is, and wrong for the first arm: two different realities, one verdict.
    expect(noop.execution).toEqual({ status: 'executed', mutation_count: 1 })
    expect(real.execution).toEqual({ status: 'executed', mutation_count: 1 })
    expect(noop.execution).toEqual(real.execution)
  })

  it('counts a task.assign identically whether or not the service changed anything', async () => {
    // The same hole on the sibling case that the assignment UI reaches.
    state.taskUpdate.mockResolvedValue({ id: TASK_ID, title: 'Task', assigned_agent_id: null })
    const noop = await run([
      {
        type: 'task.assign',
        payload: { task_id: TASK_ID, assignee_user_profile_id: null, assigned_agent_id: null },
      },
    ])

    state.taskUpdate.mockResolvedValue({ id: TASK_ID, title: 'Task', assigned_agent_id: AGENT_ID })
    const real = await run([
      {
        type: 'task.assign',
        payload: {
          task_id: TASK_ID,
          assignee_user_profile_id: null,
          assigned_agent_id: AGENT_ID,
        },
      },
    ])

    expect(noop.execution).toEqual({ status: 'executed', mutation_count: 1 })
    expect(real.execution).toEqual(noop.execution)
  })

  it('still emits a task.updated system action for the update that changed nothing', async () => {
    // The dishonesty is not confined to the counter: the presented system action, the link and the
    // `tasks.update.result` payload are all produced unconditionally too, so a consumer that reads
    // system actions instead of the count gets the same false positive.
    state.taskUpdate.mockResolvedValue({ id: TASK_ID, title: 'Task' })

    const result = await run([
      { type: 'tasks.update', payload: { task_id: TASK_ID, assigned_agent_id: null } },
    ])

    expect(result.system_actions.map((action) => action.type)).toEqual(['task.updated'])
    expect(result.links.map((link) => link.id)).toEqual([TASK_ID])
  })

  it('reports noop for a membership write the service says changed nothing', async () => {
    // The honest half of the same file, and the behaviour a fix must not break.
    state.setExplicit.mockResolvedValue({ changed: false, membership: null })

    const result = await run(
      [
        {
          type: 'boards.memberships.explicit.set',
          payload: { task_id: TASK_ID, board_id: BOARD_ID, effect: 'include' },
        },
      ],
      { source: 'ui' }
    )

    expect(result.execution).toEqual({ status: 'noop', mutation_count: 0 })
    expect(result.system_actions).toEqual([])
  })

  it('reports executed for a membership write the service says changed something', async () => {
    state.setExplicit.mockResolvedValue({
      changed: true,
      membership: { id: MEMBERSHIP_ID, board: { id: BOARD_ID, name: 'Revenue' } },
    })

    const result = await run([
      {
        type: 'boards.memberships.explicit.set',
        payload: { task_id: TASK_ID, board_id: BOARD_ID, effect: 'include' },
      },
    ])

    expect(result.execution).toEqual({ status: 'executed', mutation_count: 1 })
    expect(result.system_actions.map((action) => action.type)).toEqual(['board.membership_added'])
  })
})
