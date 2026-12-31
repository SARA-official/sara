import { readFileSync } from 'node:fs'
import { join } from 'node:path'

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
import { beforeEach, describe, expect, it, vi } from 'vitest'

const coreEngineExecute = vi.hoisted(() => vi.fn())
const resolveDefaultBoard = vi.hoisted(() => vi.fn())

vi.mock('../../../../coreengine/coreEngine', () => ({
  coreEngine: { execute: coreEngineExecute },
}))
vi.mock('../../../../services/DefaultIntegrationAccountService', () => ({
  defaultIntegrationAccountService: { resolveDefaultBoard },
}))
// The credential judge is an external model call; the create authority is decided before it.
vi.mock('./credentialReference', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./credentialReference')>()
  return {
    ...actual,
    protectCredentialsInWorkspaceText: async (
      _ctx: unknown,
      fields: Record<string, unknown>
    ) => ({ fields, replaced: false }),
  }
})

import { executeCanonicalAgentTaskTool } from './taskTools'

const source = readFileSync(join(__dirname, 'taskTools.ts'), 'utf8')
const recovery = readFileSync(join(__dirname, '../../runtime/stepRecovery.ts'), 'utf8')
const body = source.slice(
  source.indexOf("case 'task_create'"),
  source.indexOf('default:', source.indexOf("case 'task_create'"))
)

describe('task_create exact CoreEngine authority', () => {
  it('creates and assigns under one command and one idempotency root', () => {
    expect(body.match(/coreEngine\.execute\(/g)).toHaveLength(1)
    expect(body).toContain('assigned_agent_id: payload.assigned_agent_id')
    expect(body).toContain("intent: 'tasks.create'")
    expect(body).not.toContain("intent: 'tasks.update'")
    expect(body).not.toContain('assignment_action_log_id')
    expect(body).not.toContain('runtime_task_create_assignment_repair')
  })

  it('succeeds only after persisted create, assignment, and status postconditions', () => {
    expect(body).toContain('loadPersistedTaskForCreateVerification')
    expect(body).toContain('persisted.assigned_agent_id !== assignedAgentId')
    expect(body).toContain('persisted.status !== requestedStatus')
    expect(body).toContain('task_create_postconditions')
  })

  it('recovery proves the same composite postconditions from the exact action journal', () => {
    expect(recovery).toContain("item?.type === 'task.create.result'")
    expect(recovery).toContain('persisted.assigned_agent_id !== requestedAgent')
    expect(recovery).toContain('persisted.status !== requestedStatus')
  })
})

// ProjectMem #1293 review M1: parent_task_id is model-chosen, so task_create protects the parent's
// broader ownership boundary (creator, or assignee when there is no creator). This check does not
// make the child run inherit a parent or assignee principal. It accepts a parent only when the
// boundary has no user or belongs to the user this run acts for.
describe('task_create parent principal', () => {
  const tenantId = '11111111-1111-4111-8111-111111111111'
  const actingUserId = '22222222-2222-4222-8222-222222222222'
  const otherUserId = '33333333-3333-4333-8333-333333333333'
  const parentTaskId = '44444444-4444-4444-8444-444444444444'
  const createdTaskId = '55555555-5555-4555-8555-555555555555'

  function run(options: {
    userId: string | null
    parent: { created_by_user_profile_id: string | null; assignee_user_profile_id: string | null }
    profiles?: Array<{ id: string; user_id: string }>
    runtime?: { chatThreadId?: string | null; chatTurnId?: string | null }
    payload?: Record<string, unknown>
    persistedBoardId?: string | null
    persistedAssignedAgentId?: string | null
  }) {
    const statements: CompiledQuery[] = []
    const respond = (query: CompiledQuery): unknown[] => {
      if (query.sql.includes('from "user_profiles"')) return options.profiles ?? []
      if (query.sql.includes('"created_by_user_profile_id"')) return [options.parent]
      if (query.sql.includes('from "task"')) {
        return [
          {
            id: createdTaskId,
            assigned_agent_id: options.persistedAssignedAgentId ?? null,
            assignee_user_profile_id: options.profiles?.[0]?.id ?? null,
            status: 'todo',
            board_id: options.persistedBoardId ?? null,
          },
        ]
      }
      return []
    }
    const connection: DatabaseConnection = {
      async executeQuery<R>(query: CompiledQuery): Promise<QueryResult<R>> {
        statements.push(query)
        return { rows: respond(query) as R[] }
      },
      // eslint-disable-next-line require-yield
      async *streamQuery() {
        throw new Error('streaming is not used by task_create')
      },
    }
    const driver: Driver = {
      async init() {},
      async acquireConnection() {
        return connection
      },
      async beginTransaction() {},
      async commitTransaction() {},
      async rollbackTransaction() {},
      async releaseConnection() {},
      async destroy() {},
    }
    const db = new Kysely<any>({
      dialect: {
        createAdapter: () => new PostgresAdapter(),
        createDriver: () => driver,
        createIntrospector: (database) => new PostgresIntrospector(database),
        createQueryCompiler: () => new PostgresQueryCompiler(),
      },
    })
    const payload = options.payload ?? {
      title: 'Go through the inbox',
      parent_task_id: parentTaskId,
    }
    return executeCanonicalAgentTaskTool({
      input: {
        tenantId,
        agentId: 'agent-1',
        userId: options.userId,
        toolName: 'task_create',
        payload,
        runtime: options.runtime as any,
      },
      db,
      parsed: { data: payload },
    } as any).then((raw) => ({ result: JSON.parse(raw!), statements }))
  }

  beforeEach(() => {
    resolveDefaultBoard.mockReset().mockResolvedValue({ state: 'unset', boardId: null })
    coreEngineExecute.mockReset().mockResolvedValue({
      status: 'success',
      action_log_id: 'action-1',
      execution: { status: 'success' },
      data: [{ type: 'task.create.result', task: { id: createdTaskId } }],
    })
  })

  it('creates a task under a parent that belongs to the acting user', async () => {
    const { result } = await run({
      userId: actingUserId,
      parent: { created_by_user_profile_id: actingUserId, assignee_user_profile_id: null },
      profiles: [{ id: actingUserId, user_id: actingUserId }],
      persistedBoardId: null,
    })
    expect(result.task_create_postconditions).toMatchObject({ created: true })
    expect(result.task_destination).toEqual({ label: 'Nicht zugewiesen', url: '/tasks?board=none' })
    expect(coreEngineExecute).toHaveBeenCalledTimes(1)
  })

  it('forwards active-team queue routing through the existing task.create authority', async () => {
    const { result } = await run({
      userId: actingUserId,
      parent: { created_by_user_profile_id: actingUserId, assignee_user_profile_id: null },
      payload: {
        title: 'Publish team research work',
        ai_assignment_mode: 'team_queue',
        ai_routing_keys: ['research'],
      },
    })

    expect(result.task_create_postconditions).toMatchObject({ created: true })
    expect(coreEngineExecute).toHaveBeenCalledTimes(1)
    expect(coreEngineExecute.mock.calls[0]![0].raw_intent).toMatchObject({
      intent: 'tasks.create',
      payload: {
        title: 'Publish team research work',
        ai_assignment_mode: 'team_queue',
        ai_routing_keys: ['research'],
      },
    })
  })

  it('accepts the acting user spelled as the other half of their profile', async () => {
    const profileId = '66666666-6666-4666-8666-666666666666'
    const { result } = await run({
      userId: actingUserId,
      parent: { created_by_user_profile_id: null, assignee_user_profile_id: profileId },
      profiles: [{ id: profileId, user_id: actingUserId }],
    })
    expect(result.task_create_postconditions).toMatchObject({ created: true })
  })

  it('uses the authenticated owner Chat user’s saved default Board for task creation', async () => {
    const boardId = '77777777-7777-4777-8777-777777777777'
    resolveDefaultBoard.mockResolvedValue({ state: 'available', boardId })

    const { result } = await run({
      userId: actingUserId,
      parent: { created_by_user_profile_id: actingUserId, assignee_user_profile_id: null },
      runtime: { chatThreadId: 'owner-chat-thread' },
      persistedBoardId: boardId,
    })

    expect(resolveDefaultBoard).toHaveBeenCalledWith(tenantId, actingUserId)
    expect(coreEngineExecute).toHaveBeenCalledTimes(1)
    expect(coreEngineExecute.mock.calls[0]![0].raw_intent.payload.board_id).toBe(boardId)
    expect(result.task_create_postconditions).toMatchObject({ board_persisted: true })
  })

  it('returns typed ask-once guidance before CoreEngine when owner Chat has no default Board', async () => {
    const error = await run({
      userId: actingUserId,
      parent: { created_by_user_profile_id: actingUserId, assignee_user_profile_id: null },
      runtime: { chatThreadId: 'owner-chat-thread' },
    }).then(
      () => null,
      (reason: unknown) => reason
    )

    expect(error).toBeInstanceOf(Error)
    const structured = JSON.parse((error as Error).message)
    expect(structured).toMatchObject({
      error_code: 'SCHEMA_VALIDATION_FAILED',
      detected: { reason: 'default_board_required', state: 'unset' },
      recovery: { strategy: 'ask_user_for_board_and_retry_with_exact_board_id' },
      runtime_retryable: false,
    })
    expect(structured.message).toMatch(/ask once which Board/i)
    expect(structured.message).toMatch(/offer to save/i)
    expect(coreEngineExecute).not.toHaveBeenCalled()
  })

  it('does not apply a Chat default to autonomous task creation; CoreEngine retains its fence', async () => {
    coreEngineExecute.mockResolvedValue({
      status: 'error',
      errors: [{ code: 'AGENT_AUTONOMY_RESTRICTED', message: 'Board selection is required.' }],
    })

    const error = await run({
      userId: actingUserId,
      parent: { created_by_user_profile_id: actingUserId, assignee_user_profile_id: null },
    }).then(
      () => null,
      (reason: unknown) => reason
    )

    expect(error).toBeInstanceOf(Error)
    expect(resolveDefaultBoard).not.toHaveBeenCalled()
    expect(coreEngineExecute).toHaveBeenCalledTimes(1)
    expect(coreEngineExecute.mock.calls[0]![0].raw_intent.payload.board_id).toBeUndefined()
  })

  it('does not replace an explicitly selected initiative with the owner’s default Board', async () => {
    const initiativeId = '88888888-8888-4888-8888-888888888888'
    const { result } = await run({
      userId: actingUserId,
      parent: { created_by_user_profile_id: actingUserId, assignee_user_profile_id: null },
      runtime: { chatThreadId: 'owner-chat-thread' },
      payload: { title: 'Create under initiative', initiative_id: initiativeId },
    })

    expect(resolveDefaultBoard).not.toHaveBeenCalled()
    expect(coreEngineExecute.mock.calls[0]![0].raw_intent.payload.initiative_id).toBe(initiativeId)
    expect(coreEngineExecute.mock.calls[0]![0].raw_intent.payload.board_id).toBeUndefined()
    expect(result.task_create_postconditions).toMatchObject({ created: true })
  })

  it.each([
    ['creator', { created_by_user_profile_id: otherUserId, assignee_user_profile_id: null }],
    ['assignee', { created_by_user_profile_id: null, assignee_user_profile_id: otherUserId }],
  ] as const)(
    'refuses a parent whose %s is another user, before anything is created',
    async (_role, parent) => {
      const { result } = await run({
        userId: actingUserId,
        parent,
        profiles: [{ id: otherUserId, user_id: otherUserId }],
      })
      expect(result.error_code).toBe('POLICY_DENIED')
      expect(result.detected).toMatchObject({
        reason: 'parent_task_principal_is_another_user',
        parent_task_id: parentTaskId,
      })
      expect(result.recovery).toMatchObject({ strategy: 'inform_the_human' })
      expect(result.message).toMatch(/cross the parent-task ownership boundary/)
      expect(coreEngineExecute).not.toHaveBeenCalled()
    }
  )

  it('refuses a parent with a principal when the run acts for no user', async () => {
    const { result } = await run({
      userId: null,
      parent: { created_by_user_profile_id: otherUserId, assignee_user_profile_id: null },
    })
    expect(result.error_code).toBe('POLICY_DENIED')
    expect(result.detected).toMatchObject({ reason: 'parent_task_principal_without_acting_user' })
    expect(coreEngineExecute).not.toHaveBeenCalled()
  })

  it('accepts a parent without a principal, whether or not the run acts for a user', async () => {
    for (const userId of [null, actingUserId]) {
      const { result } = await run({
        userId,
        parent: { created_by_user_profile_id: null, assignee_user_profile_id: null },
        profiles: [{ id: actingUserId, user_id: actingUserId }],
      })
      expect(result.task_create_postconditions).toMatchObject({ created: true })
    }
  })

  describe('task_create in an authenticated owner Chat turn', () => {
    const ownerChat = {
      parent: { created_by_user_profile_id: null, assignee_user_profile_id: null },
      runtime: { chatThreadId: 'owner-chat-thread', chatTurnId: 'owner-chat-turn' },
    }

    it('creates as the signed-in user so another employee may be assigned', async () => {
      await run({
        userId: actingUserId,
        ...ownerChat,
        payload: { title: 'Assign this task to another employee', assigned_agent_id: 'agent-1' },
        persistedAssignedAgentId: 'agent-1',
      })

      expect(coreEngineExecute).toHaveBeenCalledTimes(1)
      expect(coreEngineExecute.mock.calls[0]![0]).toMatchObject({
        actor: { type: 'user', id: actingUserId },
        principal_type: 'human',
        principal_id: actingUserId,
        thread_id: 'owner-chat-thread',
      })
      expect(coreEngineExecute.mock.calls[0]![1]).toMatchObject({
        authenticatedUserId: actingUserId,
        authenticatedChatTurnId: 'owner-chat-turn',
      })
    })

    it('keeps the agent actor when the Chat turn id is empty', async () => {
      await run({
        userId: actingUserId,
        ...ownerChat,
        runtime: { chatThreadId: 'owner-chat-thread', chatTurnId: '' },
        profiles: [{ id: actingUserId, user_id: actingUserId }],
      })

      expect(coreEngineExecute.mock.calls[0]![0]).toMatchObject({
        actor: { type: 'agent', id: 'agent-1' },
        principal_type: 'agent',
        principal_id: 'agent-1',
      })
      expect(coreEngineExecute.mock.calls[0]![0].thread_id).toBeUndefined()
      expect(coreEngineExecute.mock.calls[0]![1].authenticatedUserId).toBeUndefined()
      expect(coreEngineExecute.mock.calls[0]![1].authenticatedChatTurnId).toBeUndefined()
    })

    it('keeps the agent actor when no signed-in user is present', async () => {
      await run({
        userId: null,
        ...ownerChat,
      })

      expect(coreEngineExecute.mock.calls[0]![0]).toMatchObject({
        actor: { type: 'agent', id: 'agent-1' },
        principal_type: 'agent',
        principal_id: 'agent-1',
      })
      expect(coreEngineExecute.mock.calls[0]![1].authenticatedUserId).toBeUndefined()
    })
  })
})
