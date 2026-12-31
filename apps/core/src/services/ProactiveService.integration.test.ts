import { executeAiEmployeeRunJob } from './AiEmployeeRunExecutor'
import type { AiEmployeeRunJobData } from '../queues'
import { loadDueSessions, enqueueDueSession } from '../ai-employees/agentTrigger'
import { sql } from 'kysely'
import { execFileSync } from 'node:child_process'
import { randomUUID, createHash } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as AIServiceModule from './AIService'
import { RuntimeProfileService } from '../ai-runtime/profiles/RuntimeProfileService'
import { TenantApiKeyService } from './TenantApiKeyService'
import { ChatTurnLifecycleService } from './chat/ChatTurnLifecycleService'
import { env } from '../config/env'

import { createTestDb, createTenantContextTestDb, createIntegrationAccount, createEmailMessage, ensureTenant } from '../tests/heartbeat/test-fixtures'
import { ProactiveService } from './ProactiveService'
import { verifiedProactiveWake, revalidateProactiveInstructions, proactiveWakeDisclosure, projectProactiveRuntimeInstructions } from './ProactivePolicy'
import { captureProactiveDelta } from './ProactiveDelta'
import { buildSessionWakeCauseTranscript, sessionWakeCausesFromRows } from '../ai-employees/canonical/runtime/SessionWakeInbox'
import { AgentService } from './AgentService'
import { getTenantTeamRegistry, invalidateTenantTeamRegistry } from '../coreengine/registry/teamRegistry'
import { resolveCoreContext } from '../coreengine/context/resolveContext'
import { getDatabaseTenantContext, runWithDatabaseTenantContext } from './DatabaseTenantContext'
import { CoreEngine } from '../coreengine/coreEngine'
import { loadOrPinSourceTurnOwnerPrompt, loadSourceTurnOwnerPrompt } from '../ai-employees/canonical/sharedVoice'
import { buildChatTurnFeedbackRequest } from './chat/chatSemanticMessages'
import { PROACTIVE_WAKE_FORMAT_VERSION, PROACTIVE_WAKE_TEXT_HEADER } from './ProactiveWakeText'

const queueBoundary = vi.hoisted(() => ({
  add: vi.fn(async (_name: string, data: Record<string, any>, options: { jobId?: string }) => ({
    id: options.jobId,
    data,
  })),
  getJob: vi.fn(async () => null),
  getJobCounts: vi.fn(async () => ({ waiting: 0, active: 0, delayed: 0 })),
}))
vi.mock('../queues', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../queues')>()),
  getWorkPlannerQueue: () => queueBoundary,
  resolveAiEmployeeRunQueueForJob: async () => queueBoundary,
}))
const runtimeEnvironmentBefore = vi.hoisted(() => {
  const prior = process.env.SARA_RUNTIME_ENVIRONMENT
  process.env.SARA_RUNTIME_ENVIRONMENT = 'dev'
  return prior
})
const durabilityBefore = process.env.AGENT_RUNTIME_DURABILITY_ENABLED
const buildBefore = process.env.BUILD_COMMIT
beforeAll(async () => {
  process.env.AGENT_RUNTIME_DURABILITY_ENABLED = '1'
  process.env.BUILD_COMMIT = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
  await sql`INSERT INTO user_roles (id,user_id,tenant_id,role,assigned_by,assigned_at) VALUES (${randomUUID()}::uuid,${userId}::uuid,${tenantId}::uuid,'admin',NULL,now()) ON CONFLICT DO NOTHING`.execute(
    admin
  )
})
const admin = createTestDb(),
  db = createTenantContextTestDb()
const tenantId = '11111111-1111-4111-8111-111111111111'
const userId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2'
const actor = { tenantId, userId, tenantRole: 'admin', isPlatformAdmin: false }
const asActor = <T>(fn: () => T) => runWithDatabaseTenantContext(actor, fn)
afterAll(async () => {
  await Promise.all([admin.destroy(), db.destroy()])
  for (const [key, prior] of [
    ['SARA_RUNTIME_ENVIRONMENT', runtimeEnvironmentBefore],
    ['AGENT_RUNTIME_DURABILITY_ENABLED', durabilityBefore],
    ['BUILD_COMMIT', buildBefore],
  ]) {
    if (prior === undefined) delete process.env[key!]
    else process.env[key!] = prior
  }
})
describe('Proactive durable canonical binding', () => {
  it('initializes once under concurrent first access and rejects stale config', async () => {
    const service = new ProactiveService(db)
    const [a, b] = await asActor(() =>
      Promise.all([
        service.getOrInitialize(tenantId, userId),
        service.getOrInitialize(tenantId, userId),
      ])
    )
    expect(a.settings).toEqual(b.settings)
    expect(a.settings.enabled).toBe(false)
    await asActor(() =>
      service.updateSettings(tenantId, userId, a.config_revision, {
        system_prompt: 'You are the isolated Proactive test employee.',
        enabled: true,
      })
    )
    await expect(
      asActor(() =>
        service.updateSettings(tenantId, userId, a.config_revision, { wake_prompt: 'stale' })
      )
    ).rejects.toMatchObject({ code: 'PROACTIVE_STALE_REVISION' })
  })

  it('runs manual input and two genuine runtime wakes through canonical reply authority and retained history', async () => {
    const service = new ProactiveService(db)
    const configured = await asActor(() => service.getOrInitialize(tenantId, userId))
    // Match a configured tenant: its active public team exists and excludes the private employee.
    const publicAgent = await new AgentService(admin).create({
      tenant_id: tenantId, name: 'Isolated public team member', role: 'communicator', status: 'active',
      capabilities: [], active_projects: [], created_by: 'user', default_role_id: null,
      policy_id: null, personality_profile_id: null, llm_profile_id: null, hat_id: null,
      avatar_storage_bucket: null, avatar_storage_path: null, avatar_content_type: null, avatar_uploaded_at: null,
    })
    const teamId = randomUUID()
    await sql`UPDATE team_config SET status='archived' WHERE tenant_id=${tenantId}::uuid AND status='active'`.execute(admin)
    await sql`INSERT INTO team_config(id,tenant_id,version,status,hash,created_by)
      VALUES(${teamId}::uuid,${tenantId}::uuid,1000000,'active',${teamId},${userId}::uuid)`.execute(admin)
    await sql`INSERT INTO agent_team_membership(team_config_id,agent_id,is_enabled,sort_order)
      VALUES(${teamId}::uuid,${publicAgent.id}::uuid,true,0)`.execute(admin)
    invalidateTenantTeamRegistry(tenantId)
    expect((await asActor(() => getTenantTeamRegistry(tenantId))).agents_by_id.has(configured.settings.agent_id)).toBe(false)
    const directory = mkdtempSync(join(tmpdir(), 'proactive-isolated-keyring-'))
    const priorKeyring = process.env.API_KEY_ENCRYPTION_KEYRING_FILE
    const priorRedis = env.REDIS_URL
    const keyring = join(directory, 'keys.json')
    writeFileSync(
      keyring,
      JSON.stringify({
        active: 'api-v2',
        legacy: 'api-v1',
        keys: { 'api-v1': '11'.repeat(32), 'api-v2': '22'.repeat(32) },
      }),
      { mode: 0o600 }
    )
    process.env.API_KEY_ENCRYPTION_KEYRING_FILE = keyring
    env.REDIS_URL = 'redis://127.0.0.1:1'
    const requests: Array<Record<string, unknown>> = []
    const openedHistory = new Set<string>()
    const runtimeFlags = {
      CHAT_TOOL_INTENT_RESOLVER_ENABLED: env.CHAT_TOOL_INTENT_RESOLVER_ENABLED,
      CANONICAL_AGENT_CONTEXT_BUILDER_V2_ENABLED: env.CANONICAL_AGENT_CONTEXT_BUILDER_V2_ENABLED,
      TOOL_BROKER_ENABLED: env.TOOL_BROKER_ENABLED,
      TOOL_BROKER_SESSIONS_ENABLED: env.TOOL_BROKER_SESSIONS_ENABLED,
      TOOL_BROKER_CONNECTOR_READS_ENABLED: env.TOOL_BROKER_CONNECTOR_READS_ENABLED,
    }
    env.CHAT_TOOL_INTENT_RESOLVER_ENABLED = true
    env.CANONICAL_AGENT_CONTEXT_BUILDER_V2_ENABLED = true
    env.TOOL_BROKER_ENABLED = true
    env.TOOL_BROKER_SESSIONS_ENABLED = true
    env.TOOL_BROKER_CONNECTOR_READS_ENABLED = true
    let deniedProbe = false
    let principalProbe = false
    let replayProbe = false
    const originalExecute = CoreEngine.prototype.execute
    const engine = vi.spyOn(CoreEngine.prototype, 'execute').mockImplementation(async function(this: CoreEngine, command, requestContext) {
      if (command.principal_id === configured.settings.agent_id) {
        expect(getDatabaseTenantContext()?.tenantRole).toBe('worker')
        expect(getDatabaseTenantContext()?.userId).toBe(userId)
      }
      if (!principalProbe && command.principal_id === configured.settings.agent_id) {
        const context = getDatabaseTenantContext()!
        expect(context.canonicalAgentOperation?.agentId).toBe(configured.settings.agent_id)
        const otherCommand = { ...command, raw_intent: { intent: 'tasks.create', payload: {} } }
        expect((await resolveCoreContext(otherCommand)).principal).toEqual({ type: 'agent', id: configured.settings.agent_id })
        for (const change of [{ userId: randomUUID() }, { leaseGeneration: -1 }, { tenantId: randomUUID() }]) {
          await expect(runWithDatabaseTenantContext({ ...context,
            canonicalAgentOperation: { ...context.canonicalAgentOperation!, ...change },
          }, () => resolveCoreContext(command))).rejects.toMatchObject({ code: 'FORBIDDEN' })
        }
        await expect(runWithDatabaseTenantContext({ ...context, canonicalAgentOperation: null },
          () => resolveCoreContext(command))).rejects.toMatchObject({ code: 'FORBIDDEN' })
        principalProbe = true
      }
      const result = await originalExecute.call(this, command, requestContext)
      if (!replayProbe && command.principal_id === configured.settings.agent_id && command.raw_intent?.intent === 'chat.message.create') {
        expect(result.status).toBe('success')
        const messages = () => admin.selectFrom('chat_messages').select('id')
          .where('thread_id', '=', configured.settings.thread_id).where('role', '=', 'assistant').execute()
        const before = await messages()
        const replay = await originalExecute.call(this, command, requestContext)
        expect(replay.status).toBe('success')
        expect(replay.action_log_id).toBe(result.action_log_id)
        const messageId = (response: typeof result) => (response.data as Array<{ type: string; message?: { id: string } }>)
          .find(item => item.type === 'chat.message.create.result')?.message?.id
        expect(messageId(replay)).toBe(messageId(result))
        expect(messageId(result)).toBeTruthy()
        const wrongKey = await originalExecute.call(this, { ...command, idempotency_key: `${command.idempotency_key}:wrong` }, requestContext)
          .catch(() => ({ status: 'error' as const }))
        expect(wrongKey.status).not.toBe('success')
        await expect(originalExecute.call(this, command, { ...requestContext,
          canonicalChatRunCommitAuthority: { ...requestContext!.canonicalChatRunCommitAuthority!, leaseGeneration: -1 },
        })).rejects.toMatchObject({ code: 'FORBIDDEN' })
        expect(await messages()).toEqual(before)
        replayProbe = true
      }
      return result
    })
    let providerCalls = 0
    let createdTaskProbe = false
    let malformedReplyProbe = false
    const committedTaskTitle = `Isolated Proactive repair continuity ${randomUUID()}`
    const factory = vi.spyOn(AIServiceModule, 'createAIService').mockImplementation(
      (configuration) =>
        ({
          chatCompletionWithTools: async (request: {
            messages: unknown[]
            tools?: unknown[]
            systemPrompt?: string
            toolChoice?: unknown
            onStreamDelta?: (delta: unknown) => Promise<unknown>
          }) => {
            if (++providerCalls > 12)
              throw new Error('Unexpected repeated provider calls in isolated Proactive proof')
            requests.push({
              messages: structuredClone(request.messages),
              tools: structuredClone(request.tools ?? []),
              system_prompt: request.systemPrompt ?? null,
              tool_choice: request.toolChoice ?? null,
              model: configuration.model,
              provider: configuration.provider,
            })
            // Native B reply arguments must stay private until authoritative acceptance.
            expect(request.onStreamDelta).toBeUndefined()
            if (!createdTaskProbe) {
              createdTaskProbe = true
              return {
                provider: 'deepseek', content: '',
                toolCalls: [{ id: randomUUID(), name: 'task_create',
                  arguments: { title: committedTaskTitle } }],
                usage: { prompt_tokens: 8, completion_tokens: 5, total_tokens: 13 },
              }
            }
            if (!malformedReplyProbe) {
              malformedReplyProbe = true
              return {
                provider: 'deepseek', content: '',
                toolCalls: [{ id: randomUUID(), name: 'chat_message_create',
                  arguments: { content: 'Invalid reply must remain private.', used_snippets: '[]', sources: '[]' } }],
                usage: { prompt_tokens: 8, completion_tokens: 5, total_tokens: 13 },
              }
            }
            if (
              !deniedProbe &&
              !(request.tools as Array<{ name: string }>).some(
                (tool) => tool.name === 'task_create'
              )
            ) {
              deniedProbe = true
              return {
                provider: 'deepseek',
                content: '',
                toolCalls: [
                  {
                    id: randomUUID(),
                    name: 'task_create',
                    arguments: { title: 'Forbidden Proactive isolated task' },
                  },
                ],
                usage: { prompt_tokens: 8, completion_tokens: 5, total_tokens: 13 },
              }
            }
            for (const message of request.messages as Array<{ content?: unknown }>) {
              if (typeof message.content !== 'string') continue
              let value: { read_handle?: string } | null = null
              try {
                value = JSON.parse(message.content)
              } catch {
                continue
              }
              const handle = value?.read_handle
              if (
                typeof handle === 'string' &&
                handle.startsWith('chat_context_result:') &&
                !openedHistory.has(handle)
              ) {
                openedHistory.add(handle)
                return {
                  provider: 'deepseek',
                  content: '',
                  toolCalls: [
                    {
                      id: randomUUID(),
                      name: 'workspace_read',
                      arguments: {
                        reads: [
                          {
                            domain: 'knowledge',
                            answer_contract: 'fact',
                            read_mode: 'object',
                            record_ref: handle,
                          },
                        ],
                        status_message: 'Read my earlier conversation result.',
                      },
                    },
                  ],
                  usage: { prompt_tokens: 8, completion_tokens: 5, total_tokens: 13 },
                }
              }
            }
            return {
              provider: 'deepseek',
              content: '',
              toolCalls: [
                {
                  id: randomUUID(),
                  name: 'chat_message_create',
                  arguments: {
                    content: `Isolated Proactive reply ${providerCalls}.`,
                    response_language: 'en',
                  },
                },
              ],
              usage: { prompt_tokens: 8, completion_tokens: 5, total_tokens: 13 },
            }
          },
        }) as unknown as ReturnType<typeof AIServiceModule.createAIService>
    )
    const profiled = vi
      .spyOn(AIServiceModule, 'createProfiledAIService')
      .mockImplementation(async (configuration) => AIServiceModule.createAIService(configuration))
    try {
      // Only this isolated fixture activates the existing canonical read capability.
      const rolloutEvidence = JSON.stringify({
        schema: 'sara.toolbroker.rollout-decision-evidence.v1',
        transition: {
          operator_activation_opt_in: true,
          operator_activation_allowed: true,
          operator_activation_scorecard_required: false,
          target_scorecard_required: false,
          legal_transition: true,
          operator_activation_target_stage: 'default',
        },
      })
      await sql`INSERT INTO public.tool_broker_capability_rollout_decision
        (tenant_id,capability_id,capability_version,idempotency_key,to_stage,decision,reason,evidence_json,decision_hash)
        VALUES (${tenantId}::uuid,'workspace.read','2.0.0',${randomUUID()},'default','applied','Isolated Proactive history fixture',${rolloutEvidence}::jsonb,${'e'.repeat(64)})`.execute(
        admin
      )
      await new RuntimeProfileService(admin).ensureTenantDefaults(tenantId)
      await new TenantApiKeyService(admin).createTenantApiKey({
        tenantId,
        providerType: 'deepseek',
        providerName: 'deepseek',
        apiKey: 'isolated-synthetic-proactive-test-key',
        baseUrl: 'https://api.deepseek.com',
      })
      const binding = configured.settings
      const session = await admin
        .selectFrom('agent_session')
        .selectAll()
        .where('id', '=', binding.session_id)
        .executeTakeFirstOrThrow()
      const run = async (messageId: string, turnId: string, reason: string) => {
        await asActor(() => new ChatTurnLifecycleService(db).dispatchNext({
          tenantId, threadId: binding.thread_id, sessionId: binding.session_id,
        }))
        const job = queueBoundary.add.mock.calls.at(-1)![1]
        expect(job.chat_turn_id).toBe(turnId)
        expect(job.chat_source_message_id).toBe(messageId)
        expect(job.source).toBe('manual')
        expect(job.requested_by_user_id).toBe(userId)
        expect(job.reason).toBe(reason)
        return executeAiEmployeeRunJob(job as AiEmployeeRunJobData, {
          ingressEnvironment: 'dev', ingressReleaseSha: process.env.BUILD_COMMIT!,
          workerEnvironment: 'dev', workerReleaseSha: process.env.BUILD_COMMIT!,
        })
      }
      const manualId = randomUUID()
      await admin
        .insertInto('chat_messages')
        .values({
          id: manualId,
          thread_id: binding.thread_id,
          role: 'user',
          content: 'Remember our isolated continuity proof.',
        } as never)
        .execute()
      const manualTurn = await asActor(() =>
        new ChatTurnLifecycleService(db).createOrGet({
          tenantId,
          threadId: binding.thread_id,
          userMessageId: manualId,
          requestedByUserId: userId,
          agentId: binding.agent_id,
          agentLoopVersion: session.agent_loop_version,
          agentSessionId: binding.session_id,
        })
      )
      const normalPersona = 'NORMAL_CHAT_PERSONA_MUST_NOT_REACH_PROACTIVE'
      const normalBehavior = 'NORMAL_CHAT_BEHAVIOR_MUST_NOT_REACH_PROACTIVE'
      await sql`INSERT INTO tenant_settings(tenant_id,key,value,revision)
        VALUES(${tenantId}::uuid,'chat_behavior',${JSON.stringify({ instruction: normalBehavior })}::jsonb,1)
        ON CONFLICT(tenant_id,key) DO UPDATE SET value=excluded.value,revision=tenant_settings.revision+1`.execute(admin)
      let normalProfile = await admin.selectFrom('prompt_profiles').select('id')
        .where('tenant_id', '=', tenantId).where('is_default', '=', true).executeTakeFirst()
      if (!normalProfile) normalProfile = await admin.insertInto('prompt_profiles').values({
        id: randomUUID(), tenant_id: tenantId, name: 'Isolated normal Chat profile', is_default: true,
      } as never).returning('id').executeTakeFirstOrThrow()
      await sql`UPDATE system_prompts SET is_active=false WHERE tenant_id=${tenantId}::uuid AND profile_id=${normalProfile.id}::uuid`.execute(admin)
      await sql`INSERT INTO system_prompts(id,tenant_id,profile_id,content,version,is_active)
        VALUES(${randomUUID()}::uuid,${tenantId}::uuid,${normalProfile.id}::uuid,${normalPersona},1000000,true)`.execute(admin)
      const promptSource = { tenantId, threadId: binding.thread_id, turnId: manualTurn.id,
        actorUserId: userId, sessionId: binding.session_id, sourceMessageId: manualId }
      // Reproduce the actual ordering: the auxiliary owner resolver runs before MAIN admission.
      const auxiliaryPrefix = await asActor(() => loadOrPinSourceTurnOwnerPrompt(db, promptSource))
      expect(auxiliaryPrefix).toContain(binding.system_prompt)
      expect(auxiliaryPrefix).not.toContain(normalPersona)
      const auxiliary = await asActor(() => buildChatTurnFeedbackRequest(db, {
        tenantId, threadId: binding.thread_id, turnId: manualTurn.id, userMessageId: manualId,
        userId, agentId: binding.agent_id, sessionId: binding.session_id,
        turnCreatedAt: manualTurn.created_at, allowSocialReply: true, ownerSystemPromptPrefix: auxiliaryPrefix,
      }))
      expect(auxiliary).toBeTruthy()
      expect(JSON.stringify(auxiliary!.messages[0])).toContain(binding.system_prompt)
      expect(JSON.stringify(auxiliary!.messages)).not.toContain(normalPersona)
      expect(JSON.stringify(auxiliary!.messages)).not.toContain(normalBehavior)
      expect((await asActor(() => loadSourceTurnOwnerPrompt(db, promptSource))).ownerPrefix).toBe(auxiliaryPrefix)
      console.info('PROACTIVE_AUXILIARY_PROMPT_PROOF', JSON.stringify({
        source_turn_id: manualTurn.id, own_prompt_present: true, normal_persona_present: false,
      }))
      expect((await run(manualId, manualTurn.id, 'chat_message_created')).status).toBe('completed')
      const processedHuman = async () =>
        (
          await admin
            .selectFrom('chat_threads')
            .select('last_processed_user_message_id')
            .where('id', '=', binding.thread_id)
            .executeTakeFirstOrThrow()
        ).last_processed_user_message_id
      expect(await processedHuman()).toBe(manualId)
      const sourceThreadId = randomUUID()
      const groundedSourceFact = 'Fictional source: the milestone review is Friday at 10:00.'
      await admin.insertInto('chat_threads').values({ id: sourceThreadId, tenant_id: tenantId,
        owner_user_id: userId, visibility: 'private', title: 'Fictional milestone source',
      } as never).execute()
      await admin.insertInto('chat_messages').values([
        { id: randomUUID(), thread_id: sourceThreadId, role: 'assistant', content: groundedSourceFact, ai_context_enabled: true },
        { id: randomUUID(), thread_id: sourceThreadId, role: 'assistant', content: 'Fictional source: preparation has two checklist items.', ai_context_enabled: true },
      ] as never).execute()
      const automaticWake = async (legacyFixture = false) => {
        // Represent an elapsed durable interval without changing the source/provider clock.
        // Merely forcing a due pin may no longer manufacture an early interval (9.10 R9).
        await admin.updateTable('user_settings').set({
          value: sql`jsonb_set(value, '{activated_at}', to_jsonb((now() - make_interval(mins => ${binding.interval_minutes ?? 15}) - interval '1 second')::text))`,
        }).where('tenant_id', '=', tenantId).where('user_id', '=', userId).where('key', '=', 'sara.proactive').execute()
        await admin.updateTable('agent_session_pending_event').set({
          processed_at: sql<Date>`now() - make_interval(mins => ${binding.interval_minutes ?? 15}) - interval '1 second'`,
        }).where('tenant_id', '=', tenantId).where('session_id', '=', binding.session_id)
          .where('event_type', '=', 'proactive.wakeup').where('processed_at', 'is not', null).execute()
        await admin
          .updateTable('agent_session')
          .set({ next_recheck_at: sql<Date>`now() - interval '1 second'` })
          .where('tenant_id', '=', tenantId)
          .where('id', '=', binding.session_id)
          .execute()
        const due = await asActor(() => loadDueSessions(db, { tenantId, limit: 100 }))
        const selected = due.find((candidate) => candidate.id === binding.session_id)
        expect(selected).toBeTruthy()
        const before = queueBoundary.add.mock.calls.length
        const dispatched = await asActor(() => enqueueDueSession({ db, session: selected! }))
        expect(dispatched.dispatched, `Heartbeat admission: ${JSON.stringify(dispatched)}`).toBe(true)
        expect(queueBoundary.add.mock.calls.length).toBe(before + 1)
        const job = queueBoundary.add.mock.calls.at(-1)![1]
        expect(job.agent_session_id).toBe(binding.session_id)
        expect(job.requested_by_user_id).toBe(userId)
        expect(job.source).toBe('heartbeat')
        expect(job.reason).toBe('proactive_wakeup')
        const event = await admin
          .selectFrom('agent_session_pending_event')
          .selectAll()
          .where('id', '=', job.trigger_id)
          .executeTakeFirstOrThrow()
        expect(event.event_payload.session_wake_cause.reason).toBe('proactive.interval')
        const message = await admin
          .selectFrom('chat_messages')
          .selectAll()
          .where('id', '=', job.chat_source_message_id)
          .executeTakeFirstOrThrow()
        expect(message.role).toBe('system')
        expect(message.semantic_type).toBe('system_notice')
        expect(message.message_key).toBe('chat.runtime.proactiveWake')
        expect((message.message_params as Record<string, unknown>).proactive_wake_id).toBe(event.id)
        const wakePrefix = '[PROACTIVE WAKE-UP — SYSTEM GENERATED]\n'
        expect(message.content.startsWith(`${PROACTIVE_WAKE_TEXT_HEADER}\n`)).toBe(true)
        expect(event.event_payload.proactive_format_version).toBe(PROACTIVE_WAKE_FORMAT_VERSION)
        expect(message.content).toBe(event.event_payload.proactive_instruction_text)
        expect(message.content).not.toContain('execution_principal')
        expect(message.content).not.toContain('time_zone_source')
        expect(message.content).not.toContain('"deltas"')
        if (legacyFixture) {
          // Establish a pre-version fixture before any provider call. Production never rewrites it.
          // New rows no longer store a `proactive_instruction` copy; rebuild the old shape from the row itself.
          const { proactive_instruction_text: _text, proactive_format_version: _version, preparation_timings: _timings,
            message_id: _messageId, session_wake_cause: _cause, ...legacyInstruction } = event.event_payload
          event.event_payload.proactive_instruction = legacyInstruction
          delete event.event_payload.proactive_format_version
          delete event.event_payload.proactive_instruction_text
          message.content = wakePrefix + JSON.stringify(event.event_payload.proactive_instruction)
          await admin.updateTable('agent_session_pending_event').set({ event_payload: event.event_payload })
            .where('id', '=', event.id).execute()
          await admin.updateTable('chat_messages').set({ content: message.content }).where('id', '=', message.id).execute()
        }
        const originalRequestKey = event.dedupe_key!.slice(`proactive:${binding.session_id}:`.length)
        expect(await asActor(() => service.requestWake(tenantId, userId, originalRequestKey)))
          .toEqual({ status: 'queued', wake_id: event.id })
        expect((await admin.selectFrom('chat_messages').select('content').where('id', '=', message.id)
          .executeTakeFirstOrThrow()).content).toBe(message.content)
        const cause = buildSessionWakeCauseTranscript(sessionWakeCausesFromRows([event], {
          tenantId, sessionId: binding.session_id,
        }))[0]!
        const stored = { messages: [{ role: 'system', content: message.content }, cause.message],
          message_metadata: [{ provenance: 'runtime_instruction', source_identity: `chat_message:${message.id}` },
            { provenance: cause.provenance, source_identity: cause.sourceIdentity }] }
        const frozenBytes = JSON.stringify(stored)
        expect(await asActor(() => revalidateProactiveInstructions(db, {
          tenantId, threadId: binding.thread_id, userId, stored,
        }))).toEqual(new Set([`chat_message:${message.id}`, cause.sourceIdentity]))
        expect(JSON.stringify(stored)).toBe(frozenBytes)
        expect(
          await asActor(() =>
            verifiedProactiveWake(db, tenantId, binding.thread_id, message.id, userId)
          )
        ).toBeTruthy()
        const turn = await admin
          .selectFrom('chat_turn')
          .selectAll()
          .where('id', '=', job.chat_turn_id)
          .executeTakeFirstOrThrow()
        expect(turn.agent_session_id).toBe(binding.session_id)
        expect(turn.status).toBe('dispatching')
        const firstProviderRequest = requests.length
        const result = await executeAiEmployeeRunJob(job as AiEmployeeRunJobData, {
          ingressEnvironment: 'dev',
          ingressReleaseSha: process.env.BUILD_COMMIT!,
          workerEnvironment: 'dev',
          workerReleaseSha: process.env.BUILD_COMMIT!,
        })
        expect(result.status).toBe('completed')
        if (!legacyFixture) {
          const representations = requests.slice(firstProviderRequest).map(request => {
            const body = (request.messages as Array<{ content?: unknown }>).flatMap(row =>
              typeof row.content === 'string' ? [row.content] : Array.isArray(row.content)
                ? row.content.flatMap(part => typeof part?.text === 'string' ? [part.text] : []) : []).join('\n')
            return body.split(message.content).length - 1
          })
          expect(representations.some(count => count === 1)).toBe(true)
          expect(representations.every(count => count <= 1)).toBe(true)
        }
      }
      const firstRequest = requests.length
      const blocked = await asActor(() =>
        service.updateSettings(tenantId, userId, configured.config_revision, {
          tool_denylist: ['task_create'],
        })
      )
      await automaticWake(true)
      const toolNames = (request: Record<string, unknown>) =>
        (request.tools as Array<{ name: string }>).map((tool) => tool.name)
      expect(toolNames(requests[firstRequest]!)).not.toContain('task_create')
      const secondRequest = requests.length
      await asActor(() =>
        service.updateSettings(tenantId, userId, blocked.config_revision, { tool_denylist: [] })
      )
      const newGroundedFact = 'Fictional follow-up: the review agenda contains two points.'
      await admin.insertInto('chat_messages').values({ id: randomUUID(), thread_id: sourceThreadId,
        role: 'assistant', content: newGroundedFact, ai_context_enabled: true,
      } as never).execute()
      await admin.updateTable('chat_threads').set({ updated_at: new Date() }).where('id', '=', sourceThreadId).execute()
      await automaticWake()
      expect(toolNames(requests[secondRequest]!)).toContain('task_create')
      expect((requests[secondRequest]!.messages as unknown[]).some(message => {
        const sent = JSON.stringify(message)
        return sent.includes(PROACTIVE_WAKE_TEXT_HEADER) && sent.includes(newGroundedFact)
      })).toBe(true)
      const replies = await admin
        .selectFrom('chat_messages')
        .selectAll()
        .where('thread_id', '=', binding.thread_id)
        .where('role', '=', 'assistant')
        .where('semantic_type', '=', 'plain')
        .execute()
      expect(replies).toHaveLength(3)
      expect(principalProbe).toBe(true)
      expect(replayProbe).toBe(true)
      expect(malformedReplyProbe).toBe(true)
      const committedTasks = await admin.selectFrom('task').select('id')
        .where('tenant_id', '=', tenantId).where('title', '=', committedTaskTitle).execute()
      expect(committedTasks).toHaveLength(1)
      const publicArgumentDeltas = await admin.selectFrom('agent_session_progress_event').select('id')
        .where('session_id', '=', binding.session_id)
        .where(sql<string>`event_payload->>'kind'`, '=', 'reply_delta').execute()
      expect(publicArgumentDeltas).toEqual([])
      expect(replies.every(reply => !reply.content.includes('Invalid reply must remain private.'))).toBe(true)
      expect(await processedHuman()).toBe(manualId)
      expect(new Set(replies.map((reply) => reply.agent_session_id))).toEqual(
        new Set([binding.session_id])
      )
      expect(
        replies.every((reply) => Boolean(reply.chat_turn_id && reply.agent_session_run_id))
      ).toBe(true)
      const manualReply = replies.find(reply => reply.chat_turn_id === manualTurn.id)!
      expect(JSON.stringify(requests.at(-1)).includes(manualReply.content)).toBe(true)
      expect(JSON.stringify(requests.at(-1))).toContain('SYSTEM GENERATED')
      expect(JSON.stringify(requests)).not.toContain('# Shared SARA voice')
      expect(JSON.stringify(requests)).toContain('proactive_user_denied')
      expect(
        await admin
          .selectFrom('task')
          .select('id')
          .where('tenant_id', '=', tenantId)
          .where('title', '=', 'Forbidden Proactive isolated task')
          .execute()
      ).toEqual([])
      expect(
        requests.every((request) => typeof request.model === 'string' && Boolean(request.model))
      ).toBe(true)
      expect(requests.every((request) => toolNames(request).includes('chat_message_create'))).toBe(
        true
      )
      console.info(
        'PROACTIVE_CANONICAL_PROOF',
        JSON.stringify({
          session_id: binding.session_id,
          reply_ids: replies.map((reply) => reply.id),
          run_ids: replies.map((reply) => reply.agent_session_run_id),
          scheduled_jobs: queueBoundary.add.mock.calls.filter(call => call[1].source === 'heartbeat').length,
          reopened_history_handles: openedHistory.size,
          models: [...new Set(requests.map((request) => request.model))],
        })
      )
      expect(JSON.stringify(requests)).toContain(groundedSourceFact)
    } finally {
      Object.assign(env, runtimeFlags)
      factory.mockRestore()
      engine.mockRestore()
      profiled.mockRestore()
      env.REDIS_URL = priorRedis
      if (priorKeyring === undefined) delete process.env.API_KEY_ENCRYPTION_KEYRING_FILE
      else process.env.API_KEY_ENCRYPTION_KEYRING_FILE = priorKeyring
      rmSync(directory, { recursive: true })
    }
  })
  it('captures actual authorized mail and other-chat facts, and withholds revoked bodies without rewriting pins', async () => {
    const tenantId = randomUUID()
    await ensureTenant(admin, tenantId)
    await admin.insertInto('user_roles').values({ id: randomUUID(), tenant_id: tenantId,
      user_id: userId, role: 'admin', assigned_by: null, assigned_at: new Date(),
    }).execute()
    const asActor = <T>(fn: () => T) => runWithDatabaseTenantContext({ ...actor, tenantId }, fn)
    const service = new ProactiveService(db)
    const initial = await asActor(() => service.getOrInitialize(tenantId, userId))
    const configured = await asActor(() => service.updateSettings(tenantId, userId, initial.config_revision, {
      system_prompt: 'You are the isolated source-capture test employee.',
      enabled: true, delta_sources: { mail: true, activity: true, tasks: true, knowledge: true },
    }))
    const accountId = await asActor(() => createIntegrationAccount(db, { tenantId, userId }))
    const emailThreadId = randomUUID()
    await asActor(() => db.insertInto('email_thread').values({ id: emailThreadId, tenant_id: tenantId,
      user_id: userId, source_provider: 'imap', source_account_id: accountId,
      source_object_id: `fictional-thread-${emailThreadId}`, last_message_at: new Date(),
    } as never).execute())
    const emailId = await asActor(() => createEmailMessage(db, { tenantId, userId, accountId }))
    const emailBody = 'Fictional supplier confirms delivery on Friday.'
    await asActor(() => db.updateTable('email_message').set({ subject: 'Fictional delivery update',
      thread_id: emailThreadId, provider_message_id: `fictional-message-${emailId}`,
      from_email_norm: 'fictional@example.test', from_name: 'Fictional supplier',
      to_emails_norm: sql`'["owner@example.test"]'::jsonb`,
      body_text: emailBody, body_clean_text: emailBody,
      body_hash: createHash('sha256').update(emailBody).digest('hex'),
    }).where('id', '=', emailId).execute())
    // Eleven native messages require three source pages; all content is fictional.
    const mailBaseTime = Date.now()
    await asActor(() => db.updateTable('email_message').set({ received_at: new Date(mailBaseTime) }).where('id', '=', emailId).execute())
    for (let index = 1; index <= 10; index++) {
      const extraId = await asActor(() => createEmailMessage(db, { tenantId, userId, accountId }))
      const body = `Fictional durable source page item ${index}.`
      await asActor(() => db.updateTable('email_message').set({ thread_id: emailThreadId,
        provider_message_id: `fictional-page-${extraId}`, subject: `Fictional source item ${index}`,
        from_email_norm: 'fictional@example.test', from_name: 'Fictional supplier',
        to_emails_norm: sql`'["owner@example.test"]'::jsonb`, received_at: new Date(Date.parse(configured.settings.delta_started_at) + Math.floor((mailBaseTime - Date.parse(configured.settings.delta_started_at)) * (11 - index) / 12)),
        body_text: body, body_clean_text: body, body_hash: createHash('sha256').update(body).digest('hex'),
      }).where('id', '=', extraId).execute())
    }
    const mailRef = { id: randomUUID() }
    await admin.insertInto('object_ref').values({ id: mailRef.id, tenant_id: tenantId,
      object_type: 'email_message', object_id: emailId, source_kind: 'provider_synced',
      source_hash: createHash('sha256').update(emailBody).digest('hex'), no_ai_usage: false,
    } as never).execute()
    const threadId = randomUUID(), humanId = randomUUID(), assistantId = randomUUID()
    await admin.insertInto('chat_threads').values({ id: threadId, tenant_id: tenantId,
      owner_user_id: userId, visibility: 'private', title: 'Fictional planning conversation',
    } as never).execute()
    await admin.insertInto('chat_messages').values([
      { id: humanId, thread_id: threadId, role: 'user', content: 'Fictional milestone is Friday.', ai_context_enabled: true },
      { id: assistantId, thread_id: threadId, role: 'assistant', content: 'Fictional checklist has two items.', ai_context_enabled: true },
    ] as never).execute()
    const hatId = randomUUID(), taskId = randomUUID()
    await admin.insertInto('hats').values({ id: hatId, tenant_id: tenantId, name: 'Fictional source scope' } as never).execute()
    await admin.insertInto('task').values({ id: taskId, tenant_id: tenantId, hat_id: hatId,
      title: 'Fictional checklist completed', status: 'done', description: 'Fictional source: both checklist items are complete.',
    } as never).execute()
    const subjectRef = randomUUID(), sourceRef = randomUUID(), unitId = randomUUID(), assessmentId = randomUUID()
    const sourceHash = createHash('sha256').update('Fictional milestone is Friday.').digest()
    const headHash = createHash('sha256').update(unitId).digest(), operationId = randomUUID()
    await admin.insertInto('object_ref').values([
      { id: subjectRef, tenant_id: tenantId, object_type: 'chat_thread', object_id: threadId,
        source_kind: 'user_created', source_hash: headHash.toString('hex'), no_ai_usage: false },
      { id: sourceRef, tenant_id: tenantId, object_type: 'chat_message', object_id: humanId,
        source_kind: 'user_created', source_hash: sourceHash.toString('hex'), no_ai_usage: false },
    ] as never).execute()
    // Isolated immutable ledger fixture. The head is installed through its real transition fence.
    await admin.insertInto('atomic_unit').values({ id: unitId, tenant_id: tenantId,
      subject_object_ref_id: subjectRef, primary_scope_object_ref_id: subjectRef,
      unit_type: 'fact', label_key: 'chat.source_fact', label_schema_version: 1, value_type: 'structured',
      value_json: { type: 'structured', schema_id: 'source_literal.v1', fields: { quote: 'Fictional knowledge recorded today about a 2024 milestone.' } },
      qualifiers_json: {}, qualifier_schema_version: 1, observed_at: new Date('2024-01-01T00:00:00Z'),
      semantic_fingerprint: headHash, canonical_meaning_hash: headHash, fingerprint_contract_version: 1,
      creation_origin_kind: 'candidate', creation_origin_ref: randomUUID(), creation_operation_id: randomUUID(),
      sensitivity: 'internal', retention_class: 'tenant_memory',
    } as never).execute()
    await admin.insertInto('atomic_unit_assessment').values({ id: assessmentId, tenant_id: tenantId,
      unit_id: unitId, support_state: 'supported', confirmation_state: 'user_confirmed',
      resolved_authority_class: 'source_explicit', confidence_kind: 'deterministic',
      source_set_hash: headHash, evidence_set_hash: headHash, authority_policy_version: 'isolated-v1',
      label_policy_version: '1', assessor_kind: 'canonical', assessor_version: '1', assessment_operation_id: randomUUID(),
    } as never).execute()
    await admin.insertInto('atomic_unit_derivation_source').values({ id: randomUUID(), tenant_id: tenantId,
      unit_id: unitId, source_object_ref_id: sourceRef, source_version: '1', source_hash: sourceHash,
      consumption_role: 'origin', observed_at: new Date('2024-01-01T00:00:00Z'), sensitivity: 'internal',
      origin_operation_id: randomUUID(), canonical_address_hash: headHash,
    } as never).execute()
    await admin.insertInto('atomic_unit_transition').values({ id: randomUUID(), tenant_id: tenantId,
      unit_id: unitId, unit_sequence: 1, previous_state: null, next_state: 'inactive', transition_type: 'materialized',
      reason_code: 'isolated_source_fixture', actor_type: 'system', transition_operation_id: randomUUID(), effective_at: new Date(),
    } as never).execute()
    await admin.insertInto('atomic_unit_transition').values({ id: randomUUID(), tenant_id: tenantId,
      unit_id: unitId, unit_sequence: 2, previous_state: 'inactive', next_state: 'active', transition_type: 'activate',
      reason_code: 'isolated_source_fixture', actor_type: 'system', affected_head_key: headHash,
      new_head_unit_id: unitId, new_head_assessment_id: assessmentId, new_head_exposure_state: 'active',
      expected_head_version: 0, resulting_head_version: 1, transition_operation_id: operationId, effective_at: new Date(),
    } as never).execute()
    await admin.insertInto('atomic_unit_head').values({ id: randomUUID(), tenant_id: tenantId,
      subject_object_ref_id: subjectRef, primary_scope_object_ref_id: subjectRef,
      label_key: 'chat.source_fact', label_semantic_major_version: 1, cardinality_key: unitId,
      head_key_hash: headHash, current_unit_id: unitId, current_assessment_id: assessmentId,
      exposure_state: 'active', head_version: 1, winning_operation_id: operationId,
    } as never).execute()
    // S74. Exercise the actual head, lineage, RLS and final source projection with active triggers.
    const { KnowledgeAtomicReadGateway } = await import('./read-adapters/KnowledgeAtomicReadGateway')
    const gateway = new KnowledgeAtomicReadGateway(db)
    const currentPage = () => asActor(() => gateway.read({ tenantId, userId, section: 'recent_changes',
      recentChanges: { unitRefs: [`atomic_unit:${unitId}`] } }))
    const original = await currentPage()
    expect(original?.records).toMatchObject([{ ref: `atomic_unit:${unitId}`, sources: [{ source_ref: `chat_message:${humanId}` }] }])
    await admin.updateTable('object_ref').set({ no_ai_usage: true }).where('id', '=', sourceRef).execute()
    try {
      expect((await currentPage())?.records).toEqual([])
    } finally {
      await admin.updateTable('object_ref').set({ no_ai_usage: false }).where('id', '=', sourceRef).execute()
    }
    expect((await currentPage())?.records).toEqual(original?.records)
    const receipt = await asActor(() => service.requestWake(tenantId, userId, randomUUID()))
    const event = await admin.selectFrom('agent_session_pending_event').selectAll().where('id', '=', receipt.wake_id!).executeTakeFirstOrThrow()
    expect(event.event_payload.information.mail).toEqual(expect.arrayContaining([expect.objectContaining({
      source_ref: `email_message:${emailId}`, content: emailBody,
    })]))
    expect(event.event_payload.information.chats).toEqual(expect.arrayContaining([
      expect.objectContaining({ source_ref: `chat_message:${humanId}`, author: 'user' }),
      expect.objectContaining({ source_ref: `chat_message:${assistantId}`, author: 'assistant' }),
    ]))
    expect(event.event_payload.information.tasks).toEqual(expect.arrayContaining([
      expect.objectContaining({ source_ref: `task:${taskId}`, status: 'done', change: 'record_updated' }),
    ]))
    expect(event.event_payload.information.knowledge).toEqual(expect.arrayContaining([
      expect.objectContaining({ source_ref: `atomic_unit:${unitId}`, observed_at: '2024-01-01T00:00:00.000Z',
        value: { type: 'structured', schema_id: 'source_literal.v1', fields: { quote: 'Fictional knowledge recorded today about a 2024 milestone.' } },
      }),
    ]))
    expect(event.event_payload.proactive_instruction_text).toContain('Fictional knowledge recorded today about a 2024 milestone.')
    expect(event.event_payload.proactive_instruction_text).not.toContain('schema_id')
    expect(event.event_payload.proactive_instruction_text).toContain(`workspace_read domain=chat, read_mode=transcript, record_ref=chat_thread:${threadId}`)
    const read = () => asActor(() => proactiveWakeDisclosure(db, tenantId, configured.settings.thread_id,
      userId, event.event_payload.message_id, event.id))
    expect(await read()).toMatchObject({ withheld: false, text: event.event_payload.proactive_instruction_text })
    await admin.updateTable('object_ref').set({ no_ai_usage: true }).where('id', '=', mailRef.id).execute()
    const revoked = await read()
    expect(revoked?.withheld).toBe(true)
    expect(revoked?.text).not.toContain(emailBody)
    expect(revoked?.text).not.toContain('Fictional milestone')
    expect(revoked?.text).toContain('counts unknown')
    const sourceIdentity = `session_wake_cause:${event.id}`
    for (const phase of ['revalidate', 'append'] as const) {
      const projections = await asActor(() => projectProactiveRuntimeInstructions({ tenantId,
        sessionId: configured.settings.session_id, sourceEntityId: configured.settings.thread_id,
        requestedByUserId: userId, phase, entries: [
          { sourceIdentity, content: event.event_payload.proactive_instruction_text },
          { sourceIdentity, content: 'different local projection must not bypass fresh authority' },
          { sourceIdentity: `chat_message:${event.event_payload.message_id}`, content: event.event_payload.proactive_instruction_text },
        ],
      }, db))
      expect(projections.get(sourceIdentity)).toBe(revoked?.text)
      expect(projections.get(`chat_message:${event.event_payload.message_id}`)).toBe(revoked?.text)
    }

    await admin.updateTable('object_ref').set({ no_ai_usage: false }).where('id', '=', mailRef.id).execute()
    expect(await read()).toMatchObject({ withheld: false })
    const retireOperation = randomUUID()
    await asActor(() => db.transaction().execute(async trx => {
      await trx.insertInto('atomic_unit_transition').values({ id: randomUUID(), tenant_id: tenantId,
        unit_id: unitId, unit_sequence: 3, previous_state: 'active', next_state: 'invalidated',
        transition_type: 'user_retract', reason_code: 'isolated_source_retraction', actor_type: 'system',
        affected_head_key: headHash, prior_head_unit_id: unitId, prior_head_assessment_id: assessmentId,
        prior_head_exposure_state: 'active', new_head_exposure_state: 'hidden',
        expected_head_version: 1, resulting_head_version: 2, transition_operation_id: retireOperation, effective_at: new Date(),
      } as never).execute()
      await trx.updateTable('atomic_unit_head').set({ current_unit_id: null, current_assessment_id: null,
        exposure_state: 'hidden', head_version: 2, winning_operation_id: retireOperation,
      } as never).where('tenant_id', '=', tenantId).where('current_unit_id', '=', unitId).execute()
    }))
    const retired = await asActor(() => new KnowledgeAtomicReadGateway(db).read({ tenantId, userId,
      section: 'recent_changes', recentChanges: { unitRefs: [`atomic_unit:${unitId}`] } }))
    expect(retired?.records[0]).toMatchObject({ status: 'retracted' })
    expect(retired?.records[0]).not.toHaveProperty('value')
    expect(await read()).toMatchObject({ withheld: true })
    const persisted = await admin.selectFrom('chat_messages').select('content')
      .where('id', '=', event.event_payload.message_id).executeTakeFirstOrThrow()
    expect(persisted.content).toBe(event.event_payload.proactive_instruction_text)
    await admin.updateTable('agent_session_pending_event').set({ processed_at: new Date(),
      event_payload: { ...event.event_payload, outcome: 'failed' },
    }).where('id', '=', event.id).execute()
    const replay = await asActor(() => captureProactiveDelta(db, tenantId, userId, configured.settings))
    expect(replay.retry_of).toBe(event.id)
    expect(replay.information).toEqual(event.event_payload.information)
    expect(replay.source_pages).toEqual(event.event_payload.source_pages)
    const withoutMail = await asActor(() => captureProactiveDelta(db, tenantId, userId, {
      ...configured.settings, delta_sources: { ...configured.settings.delta_sources, mail: false },
    }))
    expect(withoutMail.information?.mail).toEqual([])
    expect(withoutMail.information?.tasks).toEqual(replay.information?.tasks)
    expect(withoutMail.source_pages?.mail).toBeUndefined()
    expect(withoutMail.source_proofs?.some(proof => proof.ref === `email_message:${emailId}`)).toBe(false)
    // Model-free fixture acknowledgements exercise the same durable successful-capture cursor.
    const acknowledge = async (row: typeof event) => admin.updateTable('agent_session_pending_event').set({
      processed_at: new Date(), event_payload: { ...row.event_payload, outcome: 'completed' },
    }).where('id', '=', row.id).execute()
    const oldPages = structuredClone(event.event_payload.source_pages)
    delete oldPages.mail.checkpoint
    await acknowledge({ ...event, event_payload: { ...event.event_payload, source_pages: oldPages } })
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      vi.setSystemTime(new Date(mailBaseTime + 61 * 60 * 1000))
      const nextCapture = async () => {
        const receipt = await asActor(() => service.requestWake(tenantId, userId, `durable-page-${randomUUID()}`))
        return admin.selectFrom('agent_session_pending_event').selectAll()
          .where('id', '=', receipt.wake_id!).executeTakeFirstOrThrow()
      }
      const migration = await nextCapture()
      expect(migration.event_payload.deltas.find((delta: any) => delta.source === 'mail').restart_notice).toContain('Earlier pages may repeat')
      expect(migration.event_payload.source_pages.mail.checkpoint).toBeTruthy()
      expect(migration.event_payload.information.mail).toHaveLength(5)
      await acknowledge(migration)
      vi.setSystemTime(new Date(mailBaseTime + 122 * 60 * 1000))
      const second = await nextCapture()
      expect(second.event_payload.information.mail).toHaveLength(5)
      await acknowledge(second)
      vi.setSystemTime(new Date(mailBaseTime + 48 * 60 * 60 * 1000))
      const third = await nextCapture()
      expect(third.event_payload.information.mail).toHaveLength(1)
      expect(third.event_payload.source_pages.mail.checkpoint).toBeNull()
      expect(third.event_payload.deltas.find((delta: any) => delta.source === 'mail').has_more).toBe(false)
      const refs = [migration, second, third].flatMap(row => row.event_payload.information.mail.map((item: any) => item.source_ref))
      expect(new Set(refs).size).toBe(11)
      expect(second.event_payload.source_pages.mail.from).toBe(migration.event_payload.source_pages.mail.from)
      expect(third.event_payload.source_pages.mail.through).toBe(migration.event_payload.source_pages.mail.through)
    } finally { vi.useRealTimers() }

  })

})
