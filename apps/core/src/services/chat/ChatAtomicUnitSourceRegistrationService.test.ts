import { describe, expect, it, vi } from 'vitest'
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely'
import type { Database } from '../../config/database'
import { createRecordingKysely } from '../../tests/recording-kysely'
import * as memoryPassAuthority from './memory-pass/ChatMemoryPassAuthority'
import { chatMemoryPassSourceRunId } from './memory-pass/ChatMemoryPassTrigger'

import {
  CHAT_ATOMIC_UNIT_SEMANTIC_PROPOSAL_BATCH_SCHEMA,
  type ChatAtomicUnitSemanticProposalBatchV1,
} from './ChatAtomicUnitShadowHookService'
import {
  ChatAtomicUnitSourceRegistrationService,
  KyselyChatAtomicUnitCanonicalSourceReader,
  KyselyChatAtomicUnitObjectRefWriter,
  createChatAtomicUnitSourceRegistrationService,
  chatMessageSourcePayload,
  hashCanonicalJson,
  registerCanonicalChatMessageSource,
  type CanonicalChatAtomicUnitSource,
  type ChatAtomicUnitCanonicalSourceReader,
  type ChatAtomicUnitObjectRefWriter,
} from './ChatAtomicUnitSourceRegistrationService'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const THREAD_ID = '22222222-2222-4222-8222-222222222222'
const USER_MESSAGE_ID = '33333333-3333-4333-8333-333333333333'
const ASSISTANT_MESSAGE_ID = '44444444-4444-4444-8444-444444444444'
const TURN_ID = '55555555-5555-4555-8555-555555555555'
const RUN_ID = '66666666-6666-4666-8666-666666666666'
const ACTOR_ID = '99999999-9999-4999-8999-999999999999'
const AGENT_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'

function payload(source: 'explicit' | 'terminal'): ChatAtomicUnitSemanticProposalBatchV1 {
  return {
    schema: CHAT_ATOMIC_UNIT_SEMANTIC_PROPOSAL_BATCH_SCHEMA,
    proposals: [
      {
        profile_id:
          source === 'explicit' ? 'chat.explicit-user-statement.v1' : 'chat.terminal-artifact.v1',
        category: 'goal',
        producer: {
          kind: 'model',
          key: 'chat.semantic.extractor',
          version: '1',
          model_provider: 'test-provider',
          model_name: 'test-model',
          prompt_version: 'chat-shadow-v1',
        },
        source:
          source === 'explicit'
            ? { kind: 'explicit_user_message', message_id: USER_MESSAGE_ID }
            : { kind: 'assistant_terminal_artifact' },
        meaning: {
          label: { key: 'chat.current_goal', version: 1 },
          unit_type: 'state',
          value: { type: 'string', value: 'Prepare the launch.' },
          qualifiers: { schema_id: 'empty.v1', schema_version: 1, fields: {} },
        },
        proposed_support: 'supported',
        confidence: { kind: 'model_self_assessment', value: 0.8 },
        limitations: [],
      },
    ],
  }
}

function source(
  objectType: CanonicalChatAtomicUnitSource['objectType'],
  objectId: string,
  sourceKind: CanonicalChatAtomicUnitSource['sourceKind'] = 'system_created'
): CanonicalChatAtomicUnitSource {
  return {
    objectType,
    objectId,
    sourceKind,
    ownerUserId: null,
    creatorUserId: null,
    visibilityScope: 'scope',
    privacyFlags: { sensitivity: 'normal' },
    noAiUsage: false,
    observedAt: new Date('2026-07-12T10:00:00.000Z'),
    sourcePayload: { object_type: objectType, object_id: objectId, version: 1 },
  }
}

function testDb() {
  return new Kysely<Database>({ dialect: {
    createDriver: () => new DummyDriver(), createAdapter: () => new PostgresAdapter(),
    createIntrospector: db => new PostgresIntrospector(db), createQueryCompiler: () => new PostgresQueryCompiler(),
  } })
}

function setup() {
  const reader: ChatAtomicUnitCanonicalSourceReader = {
    readSelected: vi.fn().mockImplementation(async ({ selected }) => {
      const sources = [
        source('chat_thread', THREAD_ID, 'user_created'),
        source('chat_run', RUN_ID),
        source('chat_turn', TURN_ID),
        ...selected.explicitUserMessageIds.map((id: string) =>
          source('chat_message', id, 'user_created')
        ),
        ...(selected.includeTerminalAssistantMessage
          ? [source('chat_message', ASSISTANT_MESSAGE_ID, 'agent_created')]
          : []),
      ]
      return {
        delivery: {
          kind: 'terminal_artifact_committed' as const,
          fence: {
            tenant_id: TENANT_ID,
            thread_id: THREAD_ID,
            message_id: ASSISTANT_MESSAGE_ID,
            turn_id: TURN_ID,
            run_id: RUN_ID,
            terminal_artifact_id: TURN_ID,
            state: 'completed' as const,
            exactly_once: true,
            current: true,
            superseded: false,
            invalidated: false,
            terminal_sequence: 1,
            cancellation_version: 0,
            ownership_epoch: 1,
            context_inclusion: { enabled: true, toggled_at: null, toggled_by: null },
          },
          eligible_user_message_ids: [...selected.explicitUserMessageIds],
        },
        sources,
      }
    }),
  }
  const writer: ChatAtomicUnitObjectRefWriter = { upsertSelected: vi.fn().mockResolvedValue(true) }
  return { reader, writer, service: new ChatAtomicUnitSourceRegistrationService(reader, writer, testDb()) }
}

const registrationInput = (semanticPayload: unknown) => ({
  tenantId: TENANT_ID,
  threadId: THREAD_ID,
  turnId: TURN_ID,
  runId: RUN_ID,
  finalMessageId: ASSISTANT_MESSAGE_ID,
  payload: semanticPayload,
})

describe('ChatAtomicUnitSourceRegistrationService', () => {
  it.each([false, true])('passes the supplied executor to scratchpad authority and preserves rejection (denied=%s)', async denied => {
    const fixture = setup()
    const db = testDb()
    const authority = { source: { tenantId: TENANT_ID, threadId: THREAD_ID, turnId: TURN_ID,
      sourceRunId: RUN_ID, replyMessageId: ASSISTANT_MESSAGE_ID } } as memoryPassAuthority.ChatMemoryPassAuthority
    const guard = vi.spyOn(memoryPassAuthority, 'requireChatMemoryPassAuthority')
    const read = vi.spyOn(KyselyChatAtomicUnitCanonicalSourceReader.prototype, 'readSelected')
      .mockImplementation(fixture.reader.readSelected)
    const write = vi.spyOn(KyselyChatAtomicUnitObjectRefWriter.prototype, 'upsertSelected')
      .mockResolvedValue(true)
    if (denied) guard.mockRejectedValue(new Error('MEMORY_PASS_LEASE_INVALID'))
    else guard.mockResolvedValue({} as never)
    try {
      await db.transaction().execute(async trx => {
        const service = createChatAtomicUnitSourceRegistrationService(trx)
        if (denied) {
          await expect(service.registerMemoryPassChatNote(authority)).rejects.toThrow('MEMORY_PASS_LEASE_INVALID')
          expect(read).not.toHaveBeenCalled()
          expect(write).not.toHaveBeenCalled()
        } else {
          await expect(service.registerMemoryPassChatNote(authority)).resolves.toBe(true)
          expect(read).toHaveBeenCalledWith({ tenantId: TENANT_ID, threadId: THREAD_ID,
            turnId: TURN_ID, runId: RUN_ID, finalMessageId: ASSISTANT_MESSAGE_ID,
            selected: { explicitUserMessageIds: [], includeTerminalAssistantMessage: true } })
          expect(write).toHaveBeenCalledWith(TENANT_ID, expect.arrayContaining([
            expect.objectContaining({ objectId: ASSISTANT_MESSAGE_ID, sourceHash: expect.any(String) }),
          ]))
        }
        expect(guard).toHaveBeenCalledWith(trx, authority)
      })
    } finally {
      guard.mockRestore(); read.mockRestore(); write.mockRestore()
      await db.destroy()
    }
  })

  it('registers only lifecycle sources plus the selected explicit user message', async () => {
    const fixture = setup()
    await expect(
      fixture.service.register(registrationInput(payload('explicit')))
    ).resolves.toMatchObject({
      ok: true,
      delivery: { eligible_user_message_ids: [USER_MESSAGE_ID] },
    })
    const written = vi.mocked(fixture.writer.upsertSelected).mock.calls[0][1]
    expect(written.map((item) => `${item.objectType}:${item.objectId}`)).toEqual([
      `chat_thread:${THREAD_ID}`,
      `chat_run:${RUN_ID}`,
      `chat_turn:${TURN_ID}`,
      `chat_message:${USER_MESSAGE_ID}`,
    ])
  })

  it('registers the final assistant message only for a selected terminal source', async () => {
    const fixture = setup()
    await fixture.service.register(registrationInput(payload('terminal')))
    const written = vi.mocked(fixture.writer.upsertSelected).mock.calls[0][1]
    expect(written.map((item) => `${item.objectType}:${item.objectId}`)).toContain(
      `chat_message:${ASSISTANT_MESSAGE_ID}`
    )
    expect(written.map((item) => item.objectId)).not.toContain(USER_MESSAGE_ID)
  })

  it('produces unchanged source hashes for an exact retry', async () => {
    const fixture = setup()
    await fixture.service.register(registrationInput(payload('explicit')))
    await fixture.service.register(registrationInput(payload('explicit')))
    const first = vi.mocked(fixture.writer.upsertSelected).mock.calls[0][1]
    const retry = vi.mocked(fixture.writer.upsertSelected).mock.calls[1][1]
    expect(retry.map((item) => item.sourceHash)).toEqual(first.map((item) => item.sourceHash))
  })

  it('creates no refs when the payload is malformed', async () => {
    const fixture = setup()
    await expect(fixture.service.register(registrationInput('raw prose'))).resolves.toMatchObject({
      ok: false,
    })
    expect(fixture.reader.readSelected).not.toHaveBeenCalled()
    expect(fixture.writer.upsertSelected).not.toHaveBeenCalled()
  })

  it('registers the exact current user turn without accepting model payload', async () => {
    const fixture = setup()
    await expect(
      fixture.service.registerExplicitTurn({
        tenantId: TENANT_ID,
        threadId: THREAD_ID,
        turnId: TURN_ID,
        runId: RUN_ID,
        finalMessageId: ASSISTANT_MESSAGE_ID,
        userMessageId: USER_MESSAGE_ID,
      })
    ).resolves.toMatchObject({ ok: true })
    expect(fixture.reader.readSelected).toHaveBeenCalledWith(
      expect.objectContaining({
        selected: {
          explicitUserMessageIds: [USER_MESSAGE_ID],
          includeTerminalAssistantMessage: false,
        },
      })
    )
  })
})

describe('KyselyChatAtomicUnitCanonicalSourceReader', () => {
  function canonicalDb(finalRunId = RUN_ID, overrides: {
    runId?: string
    actorUserId?: string
    agentId?: string
    lifecycleAt?: Date
    stopReason?: string
    messageAiContext?: boolean
  } = {}) {
    const now = new Date('2026-07-12T10:00:00.000Z')
    const lifecycleAt = overrides.lifecycleAt ?? now
    const whereCalls: { table: string; args: unknown[] }[] = []
    const rows = {
      chat_threads: {
        id: THREAD_ID,
        tenant_id: TENANT_ID,
        owner_user_id: '77777777-7777-4777-8777-777777777777',
        visibility: 'private',
        context_type: 'none',
        context_id: null,
        hat_id: null,
        title: 'AU2',
        is_archived: false,
        updated_at: now,
      },
      chat_turn: {
        id: TURN_ID,
        tenant_id: TENANT_ID,
        thread_id: THREAD_ID,
        user_message_id: USER_MESSAGE_ID,
        requested_by_user_id: overrides.actorUserId ?? ACTOR_ID,
        agent_id: overrides.agentId ?? AGENT_ID,
        active_run_id: null,
        final_message_id: ASSISTANT_MESSAGE_ID,
        status: 'completed',
        terminal_reason: 'assistant_reply_persisted',
        cancel_requested_at: null,
        completed_at: lifecycleAt,
        updated_at: lifecycleAt,
      },
      agent_session_run: {
        id: overrides.runId ?? RUN_ID,
        tenant_id: TENANT_ID,
        session_id: '88888888-8888-4888-8888-888888888888',
        chat_turn_id: TURN_ID,
        run_type: 'chat',
        execution_mode: 'foreground',
        agent_loop_version: 'e',
        stop_reason: overrides.stopReason ?? 'chat_message_create',
        finished_at: lifecycleAt,
        updated_at: lifecycleAt,
      },
      chat_messages: [
        {
          id: USER_MESSAGE_ID,
          thread_id: THREAD_ID,
          role: 'user',
          content: 'Remember the goal.',
          reasoning_content: null,
          agent_session_id: null,
          agent_session_run_id: null,
          chat_turn_id: null,
          ai_context_enabled: overrides.messageAiContext ?? true,
          ai_context_toggled_at: null,
          ai_context_toggled_by: null,
          created_at: now,
        },
        {
          id: ASSISTANT_MESSAGE_ID,
          thread_id: THREAD_ID,
          role: 'assistant',
          content: 'Understood.',
          reasoning_content: null,
          agent_session_id: '88888888-8888-4888-8888-888888888888',
          agent_session_run_id: overrides.runId ?? finalRunId,
          chat_turn_id: TURN_ID,
          ai_context_enabled: true,
          ai_context_toggled_at: null,
          ai_context_toggled_by: null,
          created_at: now,
        },
      ],
    }
    return {
      whereCalls,
      isTransaction: true,
      selectFrom(table: keyof typeof rows) {
        const builder = {
          select: () => builder,
          selectAll: () => builder,
          where: (...args: unknown[]) => { whereCalls.push({ table, args }); return builder },
          executeTakeFirst: async () => (Array.isArray(rows[table]) ? rows[table][0] : rows[table]),
          execute: async () => (Array.isArray(rows[table]) ? rows[table] : [rows[table]]),
        }
        return builder
      },
    }
  }

  it('always validates final assistant run ownership for explicit-only selection', async () => {
    const mismatched = new KyselyChatAtomicUnitCanonicalSourceReader(
      canonicalDb('99999999-9999-4999-8999-999999999999') as never
    )
    await expect(
      mismatched.readSelected({
        tenantId: TENANT_ID,
        threadId: THREAD_ID,
        turnId: TURN_ID,
        runId: RUN_ID,
        finalMessageId: ASSISTANT_MESSAGE_ID,
        selected: {
          explicitUserMessageIds: [USER_MESSAGE_ID],
          includeTerminalAssistantMessage: false,
        },
      })
    ).resolves.toBeNull()

    const current = new KyselyChatAtomicUnitCanonicalSourceReader(canonicalDb() as never)
    const snapshot = await current.readSelected({
      tenantId: TENANT_ID,
      threadId: THREAD_ID,
      turnId: TURN_ID,
      runId: RUN_ID,
      finalMessageId: ASSISTANT_MESSAGE_ID,
      selected: {
        explicitUserMessageIds: [USER_MESSAGE_ID],
        includeTerminalAssistantMessage: false,
      },
    })
    expect(snapshot?.sources.map((item) => item.objectId)).toContain(USER_MESSAGE_ID)
    expect(snapshot?.sources.map((item) => item.objectId)).not.toContain(ASSISTANT_MESSAGE_ID)
    expect(snapshot?.sources.find((item) => item.objectId === USER_MESSAGE_ID)?.creatorUserId).toBe(
      '99999999-9999-4999-8999-999999999999'
    )
  })

  const completedSelection = (runId = RUN_ID) => ({
    tenantId: TENANT_ID, threadId: THREAD_ID, turnId: TURN_ID, runId,
    finalMessageId: ASSISTANT_MESSAGE_ID,
    selected: { explicitUserMessageIds: [USER_MESSAGE_ID], includeTerminalAssistantMessage: false },
  })

  it('1.74 keeps the live run identity hash across terminal lifecycle updates', async () => {
    const first = await new KyselyChatAtomicUnitCanonicalSourceReader(canonicalDb() as never)
      .readSelected(completedSelection())
    const later = await new KyselyChatAtomicUnitCanonicalSourceReader(canonicalDb(RUN_ID, {
      lifecycleAt: new Date('2026-07-12T11:00:00.000Z'), stopReason: 'run_completed',
    }) as never).readSelected(completedSelection())
    const firstRun = first?.sources.find(item => item.objectType === 'chat_run')
    const laterRun = later?.sources.find(item => item.objectType === 'chat_run')
    // Exact parity with registerRunningRunSource/registerRunningToolArtifact, not just two
    // terminal calls agreeing on a lifecycle-dependent hash that already invalidated live facts.
    const liveIdentity = { run_id: RUN_ID, session_id: '88888888-8888-4888-8888-888888888888',
      actor_user_id: ACTOR_ID, agent_id: AGENT_ID }
    expect(firstRun?.sourcePayload).toEqual(liveIdentity)
    expect(laterRun?.sourcePayload).toEqual(liveIdentity)
    expect(hashCanonicalJson(firstRun?.sourcePayload)).toBe(hashCanonicalJson(liveIdentity))
    expect(hashCanonicalJson(laterRun?.sourcePayload)).toBe(hashCanonicalJson(liveIdentity))
    expect(firstRun?.observedAt).not.toEqual(laterRun?.observedAt)
    expect(first?.delivery.fence.ownership_epoch).not.toBe(later?.delivery.fence.ownership_epoch)
  })

  it.each([
    { name: 'actor', overrides: { actorUserId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' } },
    { name: 'agent', overrides: { agentId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' } },
    { name: 'run', overrides: { runId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' } },
  ])('1.74 changes the run evidence hash for a different $name identity', async ({ overrides }) => {
    const first = await new KyselyChatAtomicUnitCanonicalSourceReader(canonicalDb() as never)
      .readSelected(completedSelection())
    const different = await new KyselyChatAtomicUnitCanonicalSourceReader(canonicalDb(RUN_ID, overrides) as never)
      .readSelected(completedSelection('runId' in overrides ? overrides.runId : RUN_ID))
    const firstRun = first?.sources.find(item => item.objectType === 'chat_run')
    const differentRun = different?.sources.find(item => item.objectType === 'chat_run')
    expect(firstRun).toBeDefined()
    expect(differentRun).toBeDefined()
    expect(hashCanonicalJson(differentRun?.sourcePayload)).not.toBe(hashCanonicalJson(firstRun?.sourcePayload))
  })

  it('1.74 retains selected-message no-AI, private scope and deletion filtering', async () => {
    const db = canonicalDb(RUN_ID, { messageAiContext: false })
    const snapshot = await new KyselyChatAtomicUnitCanonicalSourceReader(db as never)
      .readSelected(completedSelection())
    const selectedMessage = snapshot?.sources.find(item => item.objectId === USER_MESSAGE_ID)
    expect(selectedMessage).toMatchObject({ noAiUsage: true, visibilityScope: 'scope',
      privacyFlags: { chat_visibility: 'private', sensitivity: 'normal', ai_context_enabled: false } })
    expect(selectedMessage?.sourcePayload).toMatchObject({ ai_context_enabled: false })
    const deletionPredicate = db.whereCalls.find(call => call.table === 'chat_messages' &&
      call.args.length === 1)?.args[0] as { toOperationNode(): unknown } | undefined
    expect(deletionPredicate).toBeDefined()
    expect(JSON.stringify(deletionPredicate?.toOperationNode())).toContain('chat_messages.deleted_at IS NULL')
  })

  function runningDb(
    overrides: {
      refs?: Record<string, unknown>[]
      cancel?: boolean
      superseded?: boolean
      role?: string
      ownerUserId?: string
      requestedByUserId?: string
    } = {}
  ) {
    const now = new Date('2026-10-20T07:00:00.000Z')
    const rows = {
      chat_threads: {
        id: THREAD_ID,
        tenant_id: TENANT_ID,
        owner_user_id: overrides.ownerUserId ?? ACTOR_ID,
        visibility: 'private',
        context_type: 'none',
        context_id: null,
        hat_id: null,
        title: 'Running explicit preference',
        is_archived: false,
        updated_at: now,
      },
      chat_turn: {
        id: TURN_ID,
        tenant_id: TENANT_ID,
        thread_id: THREAD_ID,
        user_message_id: USER_MESSAGE_ID,
        requested_by_user_id: overrides.requestedByUserId ?? ACTOR_ID,
        active_run_id: RUN_ID,
        final_message_id: null,
        status: 'running',
        terminal_reason: null,
        cancel_requested_at: overrides.cancel ? now : null,
        completed_at: null,
        updated_at: now,
      },
      agent_session_run: {
        id: RUN_ID,
        tenant_id: TENANT_ID,
        session_id: '88888888-8888-4888-8888-888888888888',
        chat_turn_id: TURN_ID,
        run_type: 'chat',
        execution_mode: 'foreground',
        agent_loop_version: 'e',
        stop_reason: null,
        finished_at: null,
        updated_at: now,
      },
      chat_messages: {
        id: USER_MESSAGE_ID,
        thread_id: THREAD_ID,
        role: 'user',
        content: 'Bitte antworte knapp.',
        reasoning_content: null,
        agent_session_id: null,
        agent_session_run_id: null,
        chat_turn_id: TURN_ID,
        ai_context_enabled: true,
        ai_context_toggled_at: null,
        ai_context_toggled_by: null,
        superseded_by_message_id: overrides.superseded ? ASSISTANT_MESSAGE_ID : null,
        created_at: now,
      },
      user_roles: { user_id: ACTOR_ID, tenant_id: TENANT_ID, role: overrides.role ?? 'user' },
      object_ref: overrides.refs ?? [],
    }
    return {
      isTransaction: true,
      selectFrom(table: keyof typeof rows) {
        const builder = {
          select: () => builder,
          selectAll: () => builder,
          where: () => builder,
          forUpdate: () => builder,
          forNoKeyUpdate: () => builder,
          forShare: () => builder,
          executeTakeFirst: async () => (Array.isArray(rows[table]) ? rows[table][0] : rows[table]),
          execute: async () => (Array.isArray(rows[table]) ? rows[table] : [rows[table]]),
        }
        return builder
      },
    }
  }

  const runningInput = (requestedByUserId = ACTOR_ID) => ({
    tenantId: TENANT_ID,
    threadId: THREAD_ID,
    turnId: TURN_ID,
    runId: RUN_ID,
    userMessageId: USER_MESSAGE_ID,
    requestedByUserId,
  })

  it.each(['external_commit', 'chat_memory_pass'])('registers the memory pass source run for %s authority', async kind => {
    const memorySource = { tenantId: TENANT_ID, threadId: THREAD_ID, turnId: TURN_ID,
      sourceRunId: RUN_ID, userMessageId: USER_MESSAGE_ID, replyMessageId: ASSISTANT_MESSAGE_ID,
      requestedByUserId: ACTOR_ID }
    const passRunId = chatMemoryPassSourceRunId(memorySource as never)
    const authority = { source: memorySource } as memoryPassAuthority.ChatMemoryPassAuthority
    const guard = vi.spyOn(memoryPassAuthority, 'requireChatMemoryPassAuthority').mockResolvedValue({
      run: { id: kind === 'external_commit' ? RUN_ID : passRunId, started_at: new Date() },
      thread: { visibility: 'private' },
    } as never)
    const admission = vi.spyOn(memoryPassAuthority, 'readMemoryPassOwnerSource').mockResolvedValue(true as never)
    const register = vi.spyOn(ChatAtomicUnitSourceRegistrationService.prototype, 'registerExplicitTurn').mockResolvedValue({ ok: true } as never)
    const current = vi.spyOn(KyselyChatAtomicUnitCanonicalSourceReader.prototype, 'readCurrentMessage').mockResolvedValue(source('chat_message', USER_MESSAGE_ID))
    try {
      const reader = new KyselyChatAtomicUnitCanonicalSourceReader(runningDb() as never)
      const read = await reader.readRunningExplicitUserMessage({ ...runningInput(), memoryPass: authority })
      expect(read.ok).toBe(true)
      const sources = read.ok ? read.sources : []
      expect(sources.find(item => item.objectType === 'chat_run')).toMatchObject({
        objectId: passRunId, sourcePayload: { run_id: passRunId },
      })
    } finally {
      guard.mockRestore(); admission.mockRestore(); register.mockRestore(); current.mockRestore()
    }
  })

  it.each([false, true])('reads only exact typed source addresses (historical=%s)', async historical => {
    const { db, queries } = createRecordingKysely(() => [])
    const currentId = '77777777-7777-4777-8777-777777777777'
    await db.transaction().execute(trx => new KyselyChatAtomicUnitCanonicalSourceReader(trx)
      .readRunningExplicitUserMessage({ ...runningInput(), ...(historical ? { currentUserMessageId: currentId } : {}) }))
    const refs = queries.filter(query => query.sql.includes('from "object_ref"'))
    expect(refs).toHaveLength(1)
    expect(refs[0]!.parameters).toEqual([
      TENANT_ID, 'chat_thread', THREAD_ID, 'chat_run', RUN_ID, 'chat_turn', TURN_ID,
      'chat_message', USER_MESSAGE_ID, ...(historical ? ['chat_message', currentId] : []),
    ])
    expect(refs[0]!.sql.match(/"object_type" = \$\d+ and "object_id" = \$\d+/g))
      .toHaveLength(historical ? 5 : 4)
  })

  it.each([
    { object_type: 'chat_thread', object_id: THREAD_ID, no_ai_usage: true, reason: 'no_ai' },
    { object_type: 'chat_run', object_id: RUN_ID, deleted_at: new Date(), reason: 'deleted' },
    { object_type: 'chat_turn', object_id: TURN_ID, no_ai_usage: true, reason: 'no_ai' },
    { object_type: 'chat_message', object_id: USER_MESSAGE_ID, deleted_at: new Date(), reason: 'deleted' },
  ])('keeps the existing $object_type source fence', async ({ reason, ...ref }) => {
    const reader = new KyselyChatAtomicUnitCanonicalSourceReader(runningDb({ refs: [ref] }) as never)
    await expect(reader.readRunningExplicitUserMessage(runningInput())).resolves.toEqual({ ok: false, reason })
  })

  it('binds a running explicit source to the current authenticated actor and active run', async () => {
    const reader = new KyselyChatAtomicUnitCanonicalSourceReader(runningDb() as never)
    const read = await reader.readRunningExplicitUserMessage(runningInput())
    expect(read.ok).toBe(true)
    expect((read.ok ? read.sources : []).map((item) => `${item.objectType}:${item.objectId}`)).toEqual([
      `chat_thread:${THREAD_ID}`,
      `chat_run:${RUN_ID}`,
      `chat_turn:${TURN_ID}`,
      `chat_message:${USER_MESSAGE_ID}`,
    ])
  })

  it.each([
    { name: 'cancelled turn', overrides: { cancel: true }, actor: ACTOR_ID, reason: 'cancel_requested' },
    { name: 'superseded message', overrides: { superseded: true }, actor: ACTOR_ID, reason: 'message_superseded' },
    { name: 'viewer membership', overrides: { role: 'viewer' }, actor: ACTOR_ID, reason: 'role_mismatch' },
    {
      name: 'foreign actor',
      // Pass the private-thread fence so this exercises the turn's actor mismatch.
      overrides: { ownerUserId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
      actor: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      reason: 'sender_not_owner',
    },
    {
      name: 'foreign private-thread actor',
      overrides: {
        ownerUserId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        requestedByUserId: ACTOR_ID,
      },
      actor: ACTOR_ID,
      reason: 'private_thread',
    },
  ])('rejects a running explicit source with $name', async ({ overrides, actor, reason }) => {
    const reader = new KyselyChatAtomicUnitCanonicalSourceReader(runningDb(overrides) as never)
    const writer: ChatAtomicUnitObjectRefWriter = { upsertSelected: vi.fn() }
    const service = new ChatAtomicUnitSourceRegistrationService(reader, writer, testDb())
    await expect(service.registerRunningExplicitUserMessage(runningInput(actor))).resolves.toMatchObject({
      ok: false,
      reason,
    })
    expect(writer.upsertSelected).not.toHaveBeenCalled()
  })

  function applyIf<T>(this: T, enabled: boolean, apply: (query: T) => T) {
    return enabled ? apply(this) : this
  }

  function currentMessageDb(overrides: {
    role?: 'user' | 'assistant' | 'system'
    archived?: boolean
    visibility?: 'private' | 'tenant'
    ownerUserId?: string
    aiContext?: boolean
    superseded?: boolean
    membershipRole?: string
    missingThread?: boolean
    existingRef?: Record<string, unknown>
  } = {}) {
    const now = new Date('2026-10-20T10:00:00.000Z')
    const rows = {
      chat_messages: {
        id: USER_MESSAGE_ID, thread_id: THREAD_ID, role: overrides.role ?? 'user', content: 'Kurz.',
        reasoning_content: null, agent_session_id: null, agent_session_run_id: null,
        chat_turn_id: null, ai_context_enabled: overrides.aiContext ?? true,
        ai_context_toggled_at: null, ai_context_toggled_by: null,
        superseded_by_message_id: overrides.superseded ? ASSISTANT_MESSAGE_ID : null, created_at: now,
      },
      chat_threads: overrides.missingThread ? undefined : {
        id: THREAD_ID, tenant_id: TENANT_ID, owner_user_id: overrides.ownerUserId ?? ACTOR_ID,
        visibility: overrides.visibility ?? 'private', is_archived: overrides.archived ?? true,
      },
      user_roles: { role: overrides.membershipRole ?? 'user' },
      object_ref: overrides.existingRef,
      chat_turn: undefined,
    }
    return {
      selectFrom(table: keyof typeof rows) {
        const builder = {
          select: () => builder, selectAll: () => builder, where: () => builder, $if: applyIf,
          forUpdate: () => builder,
          forNoKeyUpdate: () => builder, forShare: () => builder,
          executeTakeFirst: async () => rows[table],
        }
        return builder
      },
    }
  }

  function commitControlledRegistrationDb(
    commit: (attempt: number, result: unknown) => unknown | Promise<unknown>
  ) {
    let attempts = 0
    const base = currentMessageDb()
    const selectFrom = base.selectFrom.bind(base)
    const trx = Object.assign(base, {
      isTransaction: true,
      insertInto: () => {
        const builder = {
          values: () => builder,
          onConflict: (apply: (conflict: { columns: () => { doUpdateSet: () => unknown } }) => unknown) => {
            apply({ columns: () => ({ doUpdateSet: () => builder }) })
            return builder
          },
          execute: async () => undefined,
        }
        return builder
      },
      selectFrom(table: string) {
        if (table !== 'object_ref') return selectFrom(table as never)
        const builder = {
          select: () => builder, selectAll: () => builder, where: () => builder, $if: applyIf,
          forUpdate: () => builder,
          forNoKeyUpdate: () => builder,
          forShare: () => builder,
          executeTakeFirst: async () => ({
            id: '77777777-7777-4777-8777-777777777777', source_kind: 'user_created',
            source_provider: 'sara-chat', no_ai_usage: false, deleted_at: null,
            owner_user_id: ACTOR_ID, creator_user_id: ACTOR_ID,
            visibility_scope: 'scope', privacy_flags: { sensitivity: 'normal' },
          }),
        }
        return builder
      },
    })
    const db = {
      isTransaction: false,
      transaction: () => ({ setIsolationLevel: (level: string) => {
        expect(level).toBe('read committed')
        return { execute: async (work: (transaction: unknown) => Promise<unknown>) => {
          attempts += 1
          return commit(attempts, await work(trx))
        } }
      } }),
    }
    return { db, attempts: () => attempts }
  }

  it.each([
    { name: 'short user message in an archived single-message chat', overrides: {} },
    { name: 'assistant message without a turn', overrides: { role: 'assistant' as const } },
  ])('reads a current original $name', async ({ overrides }) => {
    const reader = new KyselyChatAtomicUnitCanonicalSourceReader(currentMessageDb(overrides) as never)
    const source = await reader.readCurrentMessage({
      tenantId: TENANT_ID, userId: ACTOR_ID, messageId: USER_MESSAGE_ID,
    })
    expect(source).toMatchObject({ objectType: 'chat_message', objectId: USER_MESSAGE_ID,
      noAiUsage: false })
    expect(hashCanonicalJson(source?.sourcePayload)).toBe(hashCanonicalJson(chatMessageSourcePayload({
      id: USER_MESSAGE_ID, thread_id: THREAD_ID, role: overrides.role ?? 'user', content: 'Kurz.',
      reasoning_content: null, agent_session_id: null, agent_session_run_id: null, chat_turn_id: null,
      ai_context_enabled: true, ai_context_toggled_at: null, ai_context_toggled_by: null,
      created_at: new Date('2026-10-20T10:00:00.000Z'),
    })))
  })

  it('retains an existing restrictive scope and confidential privacy flags', async () => {
    const reader = new KyselyChatAtomicUnitCanonicalSourceReader(currentMessageDb({
      visibility: 'tenant',
      existingRef: {
        source_kind: 'user_created', source_provider: 'sara-chat', no_ai_usage: false,
        deleted_at: null, owner_user_id: ACTOR_ID, creator_user_id: null,
        visibility_scope: 'scope',
        privacy_flags: { sensitivity: 'restricted', confidential: true, review_class: 'owner-only' },
      },
    }) as never)

    const source = await reader.readCurrentMessage({
      tenantId: TENANT_ID, userId: ACTOR_ID, messageId: USER_MESSAGE_ID,
    })

    expect(source).toMatchObject({
      visibilityScope: 'scope',
      privacyFlags: {
        sensitivity: 'restricted', confidential: true, review_class: 'owner-only',
        chat_visibility: 'tenant', ai_context_enabled: true,
      },
    })
  })

  it('locks the source rows and membership in one transaction before the canonical upsert', async () => {
    const events: string[] = []
    const objectRefId = '77777777-7777-4777-8777-777777777777'
    let objectRefReads = 0
    const now = new Date('2026-10-20T10:00:00.000Z')
    const rows = {
      chat_messages: { id: USER_MESSAGE_ID, thread_id: THREAD_ID, role: 'user', content: 'Kurz.',
        reasoning_content: null, agent_session_id: null, agent_session_run_id: null,
        chat_turn_id: TURN_ID, ai_context_enabled: true, ai_context_toggled_at: null,
        ai_context_toggled_by: null, superseded_by_message_id: null, created_at: now },
      chat_threads: { id: THREAD_ID, tenant_id: TENANT_ID, owner_user_id: ACTOR_ID,
        visibility: 'private', is_archived: true },
      user_roles: { role: 'user' },
      chat_turn: { thread_id: THREAD_ID, user_message_id: USER_MESSAGE_ID,
        requested_by_user_id: ACTOR_ID },
    }
    const trx = {
      isTransaction: true,
      selectFrom(table: string) {
        const builder = {
          select: () => builder, selectAll: () => builder, where: () => builder, $if: applyIf,
          forUpdate: () => { events.push(`lock:${table}`); return builder },
          forNoKeyUpdate: () => { events.push(`lock:${table}`); return builder },
          forShare: () => { events.push(`share:${table}`); return builder },
          executeTakeFirst: async () => {
            if (table === 'object_ref') {
              objectRefReads += 1
              return objectRefReads === 1 ? undefined : { id: objectRefId }
            }
            return rows[table as keyof typeof rows]
          },
        }
        return builder
      },
      insertInto(table: string) {
        const builder = {
          values: () => builder,
          onConflict: (apply: (conflict: { columns: () => { doUpdateSet: () => unknown } }) => unknown) => {
            apply({ columns: () => ({ doUpdateSet: () => builder }) })
            return builder
          },
          execute: async () => { events.push(`upsert:${table}`) },
        }
        return builder
      },
    }
    const db = {
      isTransaction: false,
      transaction: () => ({ setIsolationLevel: (level: string) => {
        expect(level).toBe('read committed')
        return { execute: (work: (transaction: unknown) => unknown) => work(trx) }
      } }),
    }

    await expect(registerCanonicalChatMessageSource(db as never, {
      tenantId: TENANT_ID, userId: ACTOR_ID, messageId: USER_MESSAGE_ID,
    })).resolves.toMatchObject({ ok: true, objectRefId })
    expect(events).toEqual([
      'lock:chat_messages', 'share:chat_threads', 'lock:object_ref', 'share:user_roles',
      'upsert:object_ref',
    ])
  })

  it('retries the whole helper-owned transaction after a commit-time SQLSTATE 40001', async () => {
    let transactionBodies = 0
    const fixture = commitControlledRegistrationDb((attempt, result) => {
      transactionBodies += 1
      if (attempt < 3) {
        throw Object.assign(new Error('serialization failure at commit'), { code: '40001' })
      }
      return result
    })

    await expect(registerCanonicalChatMessageSource(fixture.db as never, {
      tenantId: TENANT_ID, userId: ACTOR_ID, messageId: USER_MESSAGE_ID,
    })).resolves.toMatchObject({ ok: true })
    expect(fixture.attempts()).toBe(3)
    expect(transactionBodies).toBe(3)
  })

  it('stops after three whole-transaction commit serialization failures', async () => {
    const failure = Object.assign(new Error('serialization failure at commit'), { code: '40001' })
    const fixture = commitControlledRegistrationDb(() => { throw failure })

    await expect(registerCanonicalChatMessageSource(fixture.db as never, {
      tenantId: TENANT_ID, userId: ACTOR_ID, messageId: USER_MESSAGE_ID,
    })).rejects.toBe(failure)
    expect(fixture.attempts()).toBe(3)
  })

  it('re-reads policy on retry and denies when AI context was revoked', async () => {
    let attempts = 0
    const revoked = Object.assign(currentMessageDb({ aiContext: false }), { isTransaction: true })
    const db = {
      isTransaction: false,
      transaction: () => ({ setIsolationLevel: () => ({ execute: async (work: (trx: unknown) => unknown) => {
        attempts += 1
        if (attempts === 1) throw Object.assign(new Error('serialization failure'), { code: '40001' })
        return work(revoked)
      } }) }),
    }

    await expect(registerCanonicalChatMessageSource(db as never, {
      tenantId: TENANT_ID, userId: ACTOR_ID, messageId: USER_MESSAGE_ID,
    })).resolves.toEqual({ ok: false, issue: 'The chat message source is unavailable or forbidden.' })
    expect(attempts).toBe(2)
  })

  it('does not retry a permanent transaction error', async () => {
    let attempts = 0
    const failure = Object.assign(new Error('permission denied'), { code: '42501' })
    const db = {
      isTransaction: false,
      transaction: () => ({ setIsolationLevel: () => ({ execute: async () => {
        attempts += 1
        throw failure
      } }) }),
    }

    await expect(registerCanonicalChatMessageSource(db as never, {
      tenantId: TENANT_ID, userId: ACTOR_ID, messageId: USER_MESSAGE_ID,
    })).rejects.toBe(failure)
    expect(attempts).toBe(1)
  })

  it.each([
    { name: 'no-AI message', overrides: { aiContext: false } },
    { name: 'policy-blocked existing ref', overrides: { existingRef: { no_ai_usage: true } } },
    { name: 'foreign tenant source', overrides: { missingThread: true } },
    { name: 'foreign private-thread actor', overrides: { ownerUserId: USER_MESSAGE_ID } },
    { name: 'viewer membership', overrides: { membershipRole: 'viewer' } },
    { name: 'system message role', overrides: { role: 'system' as const } },
    { name: 'superseded message', overrides: { superseded: true } },
  ])('denies a current-message registration for $name', async ({ overrides }) => {
    const reader = new KyselyChatAtomicUnitCanonicalSourceReader(currentMessageDb(overrides) as never)
    await expect(reader.readCurrentMessage({
      tenantId: TENANT_ID, userId: ACTOR_ID, messageId: USER_MESSAGE_ID,
    })).resolves.toBeNull()
  })
})

describe('KyselyChatAtomicUnitObjectRefWriter', () => {
  async function upserts(sources: readonly CanonicalChatAtomicUnitSource[], liveAiContextEnabled = true) {
    const statements: CompiledQuery[] = []
    const driver = new DummyDriver()
    vi.spyOn(driver, 'acquireConnection').mockResolvedValue({
      async executeQuery<R>(query: CompiledQuery) {
        if (query.sql.startsWith('insert into "object_ref"')) statements.push(query)
        const messages = sources.filter(item => item.objectType === 'chat_message').map(item => ({
          id: item.objectId, ai_context_enabled: liveAiContextEnabled,
          ai_context_toggled_at: null, ai_context_toggled_by: null,
        }) as R)
        return { rows: query.sql.includes('for no key update') ? messages : [] }
      },
      async *streamQuery() {},
    })
    const db = new Kysely<Database>({
      dialect: {
        createDriver: () => driver, createAdapter: () => new PostgresAdapter(),
        createIntrospector: (kysely) => new PostgresIntrospector(kysely),
        createQueryCompiler: () => new PostgresQueryCompiler(),
      },
    })
    const accepted = await new KyselyChatAtomicUnitObjectRefWriter(db).upsertSelected(TENANT_ID, sources.map(item => ({
      ...item, sourceHash: hashCanonicalJson(item.sourcePayload),
    })))
    return { accepted, statements }
  }
  const message = {
    ...source('chat_message', USER_MESSAGE_ID, 'user_created'),
    privacyFlags: { ai_context_enabled: true },
    sourcePayload: { id: USER_MESSAGE_ID, ai_context_toggled_at: null, ai_context_toggled_by: null },
  }

  it('batches distinct targets in order and keeps the first run identity and restrictive metadata', async () => {
    // Live and terminal payloads differ, but facts keep reading the original run hash and version.
    const live = { run_id: RUN_ID, session_id: 'sess', actor_user_id: ACTOR_ID, agent_id: AGENT_ID }
    const terminal = { id: RUN_ID, session_id: 'sess', finished_at: '2026-11-03T11:53:01.431Z' }
    expect(hashCanonicalJson(live)).not.toBe(hashCanonicalJson(terminal))
    const selected = [
      source('chat_thread', THREAD_ID),
      { ...source('chat_run', RUN_ID), sourcePayload: terminal },
      source('chat_turn', RUN_ID),
      message,
    ]
    const { accepted, statements } = await upserts(selected)
    expect(accepted).toBe(true)
    expect(statements).toHaveLength(1)
    const [statement] = statements
    const hashes = selected.map(item => hashCanonicalJson(item.sourcePayload))
    expect(statement.parameters.filter(value => hashes.includes(String(value)))).toEqual(hashes)
    const update = statement.sql.slice(statement.sql.indexOf('do update set')).replace(/\s+/g, ' ')
    expect(update).toContain(`"source_hash" = CASE WHEN object_ref.object_type = 'chat_run' THEN object_ref.source_hash ELSE excluded.source_hash END`)
    expect(update).toContain(`"source_version" = CASE WHEN object_ref.object_type <> 'chat_run' AND object_ref.source_hash IS DISTINCT FROM excluded.source_hash THEN object_ref.source_version + 1 ELSE object_ref.source_version END`)
    expect(update).toContain("AND object_ref.visibility_scope IN ('restricted', 'audit_only')")
    expect(update).toContain('THEN excluded.privacy_flags || object_ref.privacy_flags ELSE excluded.privacy_flags END')
    expect(update).toContain('THEN object_ref.no_ai_usage OR excluded.no_ai_usage ELSE excluded.no_ai_usage END')
    expect(update).toContain("WHEN object_ref.object_type = 'chat_run' THEN object_ref.ai_enrichment_state")
    expect(update).toContain("WHEN object_ref.source_hash IS DISTINCT FROM excluded.source_hash THEN 'stale'")
    expect(update).toContain(`"deleted_at" = CASE WHEN object_ref.object_type = 'chat_run' THEN object_ref.deleted_at ELSE NULL END`)
  })

  it('writes repeated conflict keys one at a time in input order, including different versions', async () => {
    const turn = source('chat_turn', TURN_ID)
    const updatedTurn = {
      ...turn, objectId: TURN_ID.replaceAll('-', ''), sourcePayload: { ...turn.sourcePayload, version: 2 },
    }
    const selected = [turn, source('chat_run', RUN_ID), updatedTurn, turn]
    const { accepted, statements } = await upserts(selected)
    expect(accepted).toBe(true)
    const hashes = selected.map(item => hashCanonicalJson(item.sourcePayload))
    expect(statements.map(statement => statement.parameters.filter(value => hashes.includes(String(value)))))
      .toEqual(hashes.map(hash => [hash]))
  })

  it('does not upsert any selected source when message AI context has been disabled', async () => {
    const { accepted, statements } = await upserts([source('chat_run', RUN_ID), message], false)
    expect(accepted).toBe(false)
    expect(statements).toEqual([])
  })
})
