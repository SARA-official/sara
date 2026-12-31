import { withIndependentDatabaseConnectionScope, withoutDatabaseConnectionScope } from '../../../config/database-connection-scope'
import { authorizeComparisonInput, captureComparisonSources, HISTORICAL_READ_UNAVAILABLE, readComparisonSnapshot } from './chatComparisonSnapshotReader'
import { makeToolCallBatchMessage, makeToolResultBatchMessage } from './loopToolSupport'
import { DelayedError, PRIORITY_LIMIT, type Job } from 'bullmq'
import type { AiEmployeeRunJobData } from '../../../queues'
import { AuthenticatedJsonPayloadCipher } from '../../../security/AuthenticatedJsonPayloadCipher'
import { databaseHasFreeCapacity } from '../../../config/database-runtime'
import { runtimeEventDedupId } from './emitRuntimeEvent'
import { createHash } from 'node:crypto'
import { getDatabase } from '../../../config/database'
import { getDatabaseTenantContext, runWithDatabaseTenantContext } from '../../../services/DatabaseTenantContext'
import { withKnowledgeReadReuse } from '../../../services/read-adapters/knowledgeReadReuse'
import { SARA_OWNER_DEEPSEEK_TOKEN_PLAN_NATIVE_MODEL } from '../../../config/ownerTenant'
import { rebindResolvedProfileToModel } from '../../../ai-runtime/gateway/adapterFeatureFlags'
import { isProviderPayloadCaptureEnabled } from '../../../ai-runtime/gateway/providerPayloadCapture'
import type { ResolvedRuntimeProfile } from '../../../ai-runtime/profiles/types'
import { createAIService } from '../../../services/AIService'
import { resolveRunSettings } from '../sources/shared/runSettings'
import type { NativeToolDefinition } from '../../../ai-runtime/messages/chatTurnTypes'
import type { NativeToolTurnInput } from '../../../ai-runtime/gateway/chatTurnGateway'
import { agentSessionScope, finishRunForSessionService, loopLifecycleInsertRun } from '../../../db/repositories/agentSession'
import { readComparisonTestBinding, getChatTurnSnapshotScope, runWithChatTurnSnapshot } from '../../../services/chat/ChatTurnSnapshot'
import { buildChatQuestionContextPackage, renderComparisonQuestion, CHAT_QUESTION_PACKAGE_VERSION, knowledgeContextUsage, revalidateQuestionUnits, selectNoFocusPackage } from '../../../services/chat/ChatQuestionContextPackage'
import { CHAT_RUNTIME_CONTRACT } from '../sharedVoice'
import { metadataMap } from '../tools/metadata'
import type { ExposedCanonicalAgentToolName } from '../tools/schemas'
import { createCanonicalAgentToolReferenceStore } from './loopPromptCompaction'
import { dispatchNeutralizedServerEnvelopes, neutralizeServerEnvelopes } from './serverEnvelopeNeutralization'

export function comparisonReads(tools: NativeToolDefinition[]) {
  return tools.filter(tool => {
    const meta = metadataMap[tool.name as ExposedCanonicalAgentToolName]
    return meta?.action_class === 'H1' && meta.side_effects === false
  })
}

type Dispatch = Parameters<typeof dispatchNeutralizedServerEnvelopes>
const hash = (value: string) => createHash('sha256').update(value).digest('hex')

async function comparisonService(tenantId: string, userId: string, providerRuntimeProfile?: ResolvedRuntimeProfile | null) {
  const db = getDatabase()
  const runSettings = resolveRunSettings('chat')
  const runtimeProfileKey = runSettings.runtimeProfileKey
  const model = 'tokenplan/' + SARA_OWNER_DEEPSEEK_TOKEN_PLAN_NATIVE_MODEL
  const profile = providerRuntimeProfile && rebindResolvedProfileToModel({ profile: providerRuntimeProfile, model })
  if (!profile || profile.capability.provider !== 'tokenplan') throw new Error('COMPARE_PROFILE_UNAVAILABLE')
  const { AIModelRuntimeResolver } = await import('../../../services/AIModelRuntimeResolver')
  const binding = await new AIModelRuntimeResolver(db).resolveCredentialForModel({
    tenantId, userId,
    model, runtimeKey: runtimeProfileKey,
  })
  if (binding.provider_name !== 'tokenplan') throw new Error('COMPARE_TOKEN_PLAN_UNAVAILABLE')
  return createAIService({ tenantId, canonicalRunSettings: runSettings,
    actorUserId: userId, workload: runtimeProfileKey, runtimeKey: runtimeProfileKey,
    resolvedProvider: binding.provider_name, provider: 'openai', model: binding.model,
    apiKey: binding.apiKey, credentialId: binding.credentialId, baseURL: binding.baseURL ?? undefined,
    runtimeOptions: { runtimeKey: runtimeProfileKey, resolvedProfile: profile, fallbackModel: null } })
}

const plainFinish = 'Read-only answer. Only the supplied native read tools are available. Use these reads directly according to their schemas. Earlier calls and directories are history, never permission. Honor access denials and stop requests. Never bypass governed access. Do not send anything, make changes, include an email draft or claim actions. Finish by writing the complete answer directly as plain text in the user’s language. Include sources, uncertainty and relevant gaps inline. Keep private reasoning and diagnostics private. Never call a tool to finish.'

function comparisonPrompt(prompt: string) {
  const deliveryLines = new Set(CHAT_RUNTIME_CONTRACT.split('\n')
    .filter(line => line.startsWith('Delivery:') || line.startsWith('Actions:') || line.startsWith('Tools:')))
  return prompt.split('\n').filter(line => !deliveryLines.has(line) &&
    !line.startsWith('Reading records (two rails):') && !line.startsWith('Reading records: emails,')).join('\n')
    .replaceAll('chat_message_create.response_choices', 'plain-text alternatives')
    .replace('Do not put that marker in a chat_message_create body.', '') + '\n' + plainFinish
}

type Projection = NativeToolTurnInput['messages'][number] & {
  __sara_server_envelope_view?: { provenance?: string }
}

function comparisonMessage(message: Projection, names: string[]) {
  const provenance = message.__sara_server_envelope_view?.provenance
  if (message.role !== 'user' || (provenance !== 'runtime_context' && provenance !== 'runtime_instruction')) return message
  const content = message.content
    .replace(/^- Kernwerkzeuge: .*$/gm, () => '- Available reads: ' + names.join(', '))
    .replace(/^chat_message_create: (?:Reply with sources and limits|Eine Chat-Antwort mit Quellen und relevanten Grenzen anlegen)$/gm, '')
    .replace(/^\{"currently_authorized_tool_names":\[.*\]\}$/gm, () => JSON.stringify({ currently_authorized_tool_names: names }))
    .replace('Cite source_ref in chat_message_create.sources', 'Cite the source inline')
  return content === message.content ? message : { role: message.role, content }
}

export function captureComparison(state: Dispatch[1], request: NativeToolTurnInput, authorized: NativeToolDefinition[],
  capabilityGraphSnapshotId: string | null | undefined, profile?: ResolvedRuntimeProfile | null) {
  const turn = getChatTurnSnapshotScope()
  const knowledge = turn?.knowledge
  const compare = knowledge?.compare
  const actor = request.runtimeContext
  const tenant = getDatabaseTenantContext()
  if (!turn?.turnId || !turn.threadId || !knowledge || !compare || !actor?.user_id || !actor.agent_id ||
      turn.tenantId !== actor.tenant_id || turn.threadId !== actor.thread_id || turn.turnId !== state.context.chat_turn_id ||
      tenant?.tenantId !== turn.tenantId || (tenant.userId && tenant.userId !== actor.user_id)) return
  delete knowledge.compare
  const started = new Date()
  const memory = state.messages.flatMap(message => {
    const meta = state.messageCompactionMetadata.get(message)
    return meta?.provenance === 'runtime_context' && meta.source_identity?.startsWith('memory_context:')
      ? [{ message: { role: message.role, content: message.content }, meta: { ...meta } }] : []
  })
  // No visible run lease, stop callback, stream, broker session or mutable transcript crosses this boundary.
  return { snapshotAt: started.toISOString(), ...structuredClone({
    memory, test: turn.comparisonTest,
    sources: captureComparisonSources({ tenantId: turn.tenantId, turnId: turn.turnId, threadId: turn.threadId,
      sessionId: state.session.id, userId: actor.user_id }, memory, compare.selected, turn.subjectDeliveries,
      state.messages.flatMap(message => {
        const meta = state.messageCompactionMetadata.get(message)
        return meta?.source_origin === 'persisted_chat_message' && meta.source_identity &&
          (meta.provenance === 'user_authored' || meta.provenance === 'assistant_output')
          ? [{ ref: meta.source_identity, role: message.role, content: message.content }] : []
      }), compare.comparisonReceiver),
    turn: { tenantId: turn.tenantId, threadId: turn.threadId, turnId: turn.turnId, sessionId: state.session.id },
    parent: { id: state.run.id, session_id: state.run.session_id, agent_loop_version: state.run.agent_loop_version,
      decision_state_before: state.run.decision_state_before, policy_id: state.run.policy_id },
    sourceMessageId: state.context.chat_source_message_id, version: knowledge.params.context_package_version,
    actor: { ...actor, user_id: actor.user_id, agent_id: actor.agent_id }, compare, profile, messages: request.messages, systemPrompt: request.systemPrompt,
    tools: comparisonReads(authorized).map(({ name, description, inputSchema, metadata }) =>
      ({ name, description, inputSchema, metadata })),
    capabilityGraphSnapshotId,
  }) }
}

type Comparison = NonNullable<ReturnType<typeof captureComparison>>

export function captureChatComparison(...args: Parameters<typeof captureComparison>): void {
  try {
    const input = captureComparison(...args)
    const scope = getChatTurnSnapshotScope()
    if (input && scope) {
      if (input.test) {
        if (input.test.mode === 'disabled') return
        if (input.test.mode === 'immediate') {
          // Start alongside the visible dispatch. Neither waits for the other.
          void withoutDatabaseConnectionScope(() => runImmediateComparison(input)).catch(() =>
            console.warn('chat_comparison_test_rejected', { turn_id: input.turn.turnId }))
          return
        }
      }
      scope.enqueueComparison = async runId => {
        if (input.parent.id !== runId) throw new Error('COMPARE_RUN_MISMATCH')
        await enqueueComparison(input)
      }
    } else console.warn('chat_context_compare_scope_mismatch', { source_run_id: args[0].run.id })
  } catch {
    console.warn('chat_context_compare_snapshot_failed', { source_run_id: args[0].run.id })
  }
}

const comparisonArms = ['legacy', 'package_top10'] as const

async function assertTestArm(input: Comparison, mode: 'immediate' | 'deferred', first = false) {
  const { test, turn, actor } = input
  if (!test || test.mode !== mode || input.version !== CHAT_QUESTION_PACKAGE_VERSION)
    throw new Error('COMPARE_TEST_BINDING_CHANGED')
  const current = await readComparisonTestBinding(getDatabase(), { ...turn, userId: actor.user_id }, input.version)
  if (!current || (mode === 'deferred' && !current.delivered) || (first && current.delivered) ||
      Object.keys(test).some(key => current.test[key as keyof typeof test] !== test[key as keyof typeof test]))
    throw new Error('COMPARE_TEST_BINDING_CHANGED')
}

async function runImmediateComparison(input: Comparison) {
  for (const arm of comparisonArms) {
    await assertTestArm(input, 'immediate', arm === 'legacy')
    await authorizeComparisonInput(getDatabase(), input.sources, input.sourceMessageId, false)
    const snapshot = structuredClone(input)
    await runWithChatTurnSnapshot(snapshot.turn, () => runComparison(snapshot, arm))
  }
}

const prefix = 'chat_context_compare_'
function binding(tenantId: string, turnId: string, userId: string) {
  return { tenantId, workspaceKey: userId, recordType: 'chat_turn', recordId: turnId,
    field: 'snapshot', payloadSchemaVersion: 'chat-context-compare.v1', purpose: 'chat.context.compare' }
}

async function enqueueComparison(input: Comparison) {
  const { getAiEmployeeRunQueue } = await import('../../../queues')
  const queue = getAiEmployeeRunQueue('chat')
  const { turn, actor, version } = input
  const jobId = prefix + hash(JSON.stringify([turn.tenantId, turn.turnId, version]))
  const text = JSON.stringify(input)
  const sealed = new AuthenticatedJsonPayloadCipher().encrypt(JSON.parse(text),
    binding(turn.tenantId, turn.turnId, actor.user_id), Buffer.byteLength(text))
  await queue.add('chat-context-compare', {
    tenant_id: turn.tenantId, session_type: 'chat', source_type: 'chat', source_entity_type: 'chat_thread',
    source_entity_id: turn.threadId, chat_thread_id: turn.threadId, agent_id: actor.agent_id,
    version_id: 'canonical', source: 'system', requested_by_user_id: actor.user_id, trigger_id: null,
    reason: 'chat_context_compare', override_version_id: null, queue_job_id: jobId,
    chat_context_compare: { turnId: turn.turnId, ciphertext: sealed.ciphertext.toString('base64'),
      tag: sealed.tag.toString('base64'), nonce: sealed.nonce.toString('base64'), keyVersion: sealed.keyVersion },
  }, { jobId, priority: PRIORITY_LIMIT, attempts: 1, removeOnComplete: true, removeOnFail: true })
  console.info('chat_context_compare_queued', { job_id: jobId, source_run_id: input.parent.id })
}

export async function processComparison(job: Job<AiEmployeeRunJobData>, token?: string) {
  return withoutDatabaseConnectionScope(() => runQueuedComparison(job, token))
}

async function runQueuedComparison(job: Job<AiEmployeeRunJobData>, token?: string) {
  const { getAiEmployeeRunQueues } = await import('../../../queues')
  const queue = getAiEmployeeRunQueues().find(q => q.name === job.queueName)
  const data = job.data, envelope = data.chat_context_compare, tenant = getDatabaseTenantContext()
  if (!queue || job.name !== 'chat-context-compare' || !envelope || !data.requested_by_user_id ||
      data.chat_turn_id || data.queue_job_id !== job.id || tenant?.tenantId !== data.tenant_id ||
      tenant.userId !== data.requested_by_user_id) throw new Error('COMPARE_SCOPE_MISMATCH')
  let input: Comparison | undefined
  const db = getDatabase()
  const redis = await queue.client
  // Drain already sealed 1.116 jobs without adding variants to new submissions.
  const arms = [...comparisonArms, 'no_focus', 'no_working_state'] as const
  for (const [position, arm] of arms.entries()) {
    if (typeof job.progress === 'number' && job.progress > position) continue
    // BullMQ leases active jobs newest first. Only the oldest comparison may start.
    // Yield the worker slot itself while visible work is active or waiting.
    const [active, waiting, backlog, prioritized] = await Promise.all([redis.lrange(queue.toKey('active'), 0, -1),
      redis.llen(queue.toKey('wait')), redis.zcard(queue.toKey('prioritized')),
      redis.zrange(queue.toKey('prioritized'), 0, 0)])
    const pressure = !databaseHasFreeCapacity(db)
    if (pressure || waiting || prioritized.some(id => !id.startsWith(prefix)) ||
        active.some(id => !id.startsWith(prefix)) || active.at(-1) !== job.id) {
      if (!job.delay) console.info('chat_context_compare_deferred', { job_id: job.id, arm, pressure, waiting, backlog })
      await job.moveToDelayed(Date.now() + 1000, token)
      throw new DelayedError()
    }
    if (!input) {
      const ciphertext = Buffer.from(envelope.ciphertext, 'base64')
      input = new AuthenticatedJsonPayloadCipher().decrypt({ ciphertext, keyVersion: envelope.keyVersion,
        tag: Buffer.from(envelope.tag, 'base64'), nonce: Buffer.from(envelope.nonce, 'base64') },
        binding(data.tenant_id, envelope.turnId, data.requested_by_user_id), ciphertext.length) as unknown as Comparison
      const { turn, actor } = input
      if (turn.tenantId !== tenant.tenantId || turn.turnId !== envelope.turnId || turn.threadId !== data.chat_thread_id ||
          actor.user_id !== tenant.userId || actor.agent_id !== data.agent_id ||
          job.id !== prefix + hash(JSON.stringify([turn.tenantId, turn.turnId, input.version])))
        throw new Error('COMPARE_INPUT_MISMATCH')
    }
    if (input.test) {
      if (position >= comparisonArms.length) break
      await assertTestArm(input, 'deferred')
    }
    if ((arm === 'no_focus' || arm === 'no_working_state') && !input.compare[arm]) continue
    try {
      await authorizeComparisonInput(db, input.sources, input.sourceMessageId, true)
    } catch (error) {
      if (!(error instanceof Error) || error.message !== 'COMPARE_ACCESS_REVOKED') throw error
      console.warn('chat_context_compare_excluded', { job_id: job.id, arm, reason: 'access_revoked' })
      await job.updateProgress(position + 1)
      continue
    }
    console.info('chat_context_compare_start', { job_id: job.id, arm, backlog, age_ms: Date.now() - job.timestamp })
    const snapshot = structuredClone(input)
    try {
      await runWithChatTurnSnapshot(snapshot.turn, () => runComparison(snapshot, arm))
    } catch {
      console.warn('chat_context_compare_persistence_failed', { source_run_id: input.parent.id, arm })
    }
    await job.updateProgress(position + 1)
    if (position + 1 === comparisonArms.length &&
        (input.test || (!input.compare.no_focus && !input.compare.no_working_state))) break
  }
}

// Rebuild the alternate arm only on its consumer. The encrypted job holds
// version pointers and Jev scores, never a page reader or a second assessment.
async function comparisonMemory(input: Comparison, arm: 'legacy' | 'package_top10') {
  const { compare, turn, actor, memory, sourceMessageId } = input
  const db = getDatabase()
  const scope = input.sources.scope
  const receiver = compare.comparisonReceiver
  const identity = 'memory_context:' + turn.turnId + ':' + sourceMessageId
  const current = memory.find(item => item.meta.source_identity === identity)
  if (!current || !receiver || !sourceMessageId) throw new Error('COMPARE_MEMORY_NOT_PROJECTED')
  const stored = current.message.content
  const split = stored.indexOf('\n')
  const carrier = JSON.parse(stored.slice(0, split))
  const { renderChatMemoryForModel, carriedMemoryHandles } = await import('../sources/chat/chatMemoryModelView')
  let text: string
  let usage: Record<string, unknown>
  if (arm === 'legacy') {
    const { loadChatMemoryContextData, buildChatMemoryContextBlock } = await import('../sources/chat/chatMemoryContextBlock')
    const { carriedChatMemory } = await import('../sources/chat/ChatMemoryRuleContext')
    const loaded = await loadChatMemoryContextData(db, scope, { message: compare.legacyMemory?.message })
    if (!loaded.targetReadable || loaded.receiver !== receiver || loaded.rules.status !== 'fulfilled' ||
        !compare.legacyMemory?.revision || loaded.rules.value.memoryRevision !== compare.legacyMemory.revision)
      throw new Error('COMPARE_SOURCES_CHANGED')
    const prior = memory.filter(item => item !== current).map(({ message, meta }) => ({
      content: message.content, provenance: 'runtime_context', source_identity: meta.source_identity ?? undefined }))
    const source = carrier.source
    const block = buildChatMemoryContextBlock(loaded, { source, carried: carriedChatMemory(prior, source),
      handles: carriedMemoryHandles(prior, source), receipt: carrier.memory_receipt })
    // Keep the original turn's live sections. Later attempts do not belong in the historical prompt.
    const restored = { ...block.compactMemory, tool_attempts: carrier.tool_attempts, topics: carrier.topics,
      coverage: { ...block.compactMemory.coverage, tool_attempts: carrier.coverage.tool_attempts, topics: carrier.coverage.topics } }
    text = JSON.stringify(restored) + block.text.slice(block.text.indexOf('\n'))
    usage = {}
  } else {
    const plan = compare.questionComparison
    const request = compare.deferredQuestion
    if (request && (request.tenantId !== turn.tenantId || request.userId !== actor.user_id ||
        request.threadId !== turn.threadId || request.turnId !== turn.turnId || request.receiver !== receiver))
      throw new Error('COMPARE_SOURCES_CHANGED')
    const block = plan ? await renderComparisonQuestion(db, scope, receiver, plan)
      : request ? (await buildChatQuestionContextPackage(db, request)).top10 : undefined
    if (!block) throw new Error('COMPARE_INPUT_MISSING')
    const { context_usage: _usage, ...base } = carrier
    text = JSON.stringify({ ...base, question_package: block }) + stored.slice(split)
    usage = { ...knowledgeContextUsage(block.markdown), selected: block.selected, shown: block.shown }
    const order = plan?.order
    if (order) {
      const { TenantAccessService } = await import('../../../services/TenantAccessService')
      const { readQuestionExpectations } = await import('../../../db/repositories/knowledgeCandidateRead')
      const access = await new TenantAccessService({ db }).resolveTenantContextFresh({
        requestedTenantId: turn.tenantId, userId: actor.user_id })
      const tenantRole = access.memberships.find(m => m.tenant_id === turn.tenantId)?.role
      if (!tenantRole || access.tenantId !== turn.tenantId) throw new Error('COMPARE_ACCESS_REVOKED')
      const expected = await runWithDatabaseTenantContext({ tenantId: turn.tenantId, userId: actor.user_id, tenantRole },
        () => withIndependentDatabaseConnectionScope(() => db.transaction().setIsolationLevel('repeatable read')
          .execute(trx => readQuestionExpectations(trx, order))))
      Object.assign(usage, { expected_count: expected.length, expected_checksum: hash(JSON.stringify(expected)) })
    }
  }
  const sources = captureComparisonSources(scope, [{ message: { content: text }, meta: current.meta }],
    [], [], [], receiver)
  await authorizeComparisonInput(db, sources, sourceMessageId, input.test?.mode !== 'immediate')
  const existing = new Set(input.sources.grants.map(grant => grant.ref))
  input.sources.grants.push(...sources.grants.filter(grant => !existing.has(grant.ref)))
  const content = renderChatMemoryForModel(text, { handles: true })
  return { content, usage: arm === 'legacy' ? knowledgeContextUsage(content) : usage }
}

export async function runComparison(input: Comparison, arm: 'legacy' | 'package_top10' | 'no_focus' | 'no_working_state') {
  const { turn, compare, actor, parent, sourceMessageId } = input
  const tools = input.tools.map(tool => ({ ...tool }))
  const db = getDatabase()
  const systemPrompt = comparisonPrompt(input.systemPrompt)
  for (const tool of tools) tool.description = tool.description.replaceAll('chat_message_create.response_choices', 'plain-text alternatives')
    .replaceAll('chat_message_create', 'the plain-text answer')
  const visible = neutralizeServerEnvelopes(compare.visible).text
  const index = input.messages.findLastIndex(message => message.role === 'user' && message.content === visible &&
    (message as Projection).__sara_server_envelope_view?.provenance === 'runtime_context')
  const names = tools.map(tool => tool.name)
  const transcript = input.messages.map(message => comparisonMessage(message, names))
  const scope = agentSessionScope(turn.tenantId, db)
  await withKnowledgeReadReuse(async () => {
    const started = new Date()
    const id = runtimeEventDedupId('chat_context_compare', turn.tenantId, turn.turnId, arm, input.version)
    const snapshot = {
      ...(input.test ? { comparison_test: { run_id: input.test.runId, case_id: input.test.caseId,
        mode: input.test.mode, permissions: input.test.permissions } } : {}),
      started: true, kind: 'chat_context_compare:' + arm, actual_tool_names: names, tools: names, context_mode: arm,
      context_package_version: input.version, snapshot_at: input.snapshotAt, comparison_key: id, source_run_id: parent.id,
      source_turn_id: turn.turnId, source_message_id: sourceMessageId, capability_graph_snapshot_id: input.capabilityGraphSnapshotId,
      ...knowledgeContextUsage(arm === 'legacy' ? compare.legacy : arm === 'package_top10' ? compare.top10Markdown : compare[arm] ?? ''),
      ...(arm === 'no_working_state' ? { working_subjects: compare.workingSubjects } : {}),
      ...(arm === 'package_top10' ? { selected: compare.selected, shown: compare.shown } : {}),
    }
    // Turn lifecycle selects its latest run by chat_turn_id. Pair by source_turn_id instead.
    await loopLifecycleInsertRun(scope, {
      id, session_id: parent.session_id, run_type: 'chat_context_compare', execution_mode: 'shadow',
      agent_loop_version: parent.agent_loop_version, decision_state_before: parent.decision_state_before,
      decision_state_after: null, stop_reason: null, prompt_hash: hash(systemPrompt),
      policy_id: parent.policy_id, model_id: null, tool_scope_hash: hash(JSON.stringify(names)),
      tool_scope_snapshot_json: snapshot, action_log_id: null, cumulative_prompt_tokens: 0,
      cumulative_completion_tokens: 0, executed_action_count: 0, error_json: null, chat_turn_id: null,
      ingress_environment: null, ingress_release_sha: null, last_worker_environment: null,
      last_worker_release_sha: null, started_at: started, finished_at: null, created_at: started, updated_at: started,
    })
    let prompt = 0, completion = 0, reads = 0, unavailableReads = 0
    let failure: string | null = null
    try {
      if (arm === 'package_top10' && compare.failure) throw new Error('COMPARE_PACKAGE_FAILED')
      if (index < 0) throw new Error('COMPARE_MEMORY_NOT_PROJECTED')
      let content = compare[arm]
      if ((arm === 'legacy' && compare.legacyMemory) ||
          (arm === 'package_top10' && (compare.questionComparison || compare.deferredQuestion))) {
        const rebuilt = await comparisonMemory(input, arm)
        content = rebuilt.content
        Object.assign(snapshot, rebuilt.usage)
      }
      if (!content) throw new Error('COMPARE_INPUT_MISSING')
      if (arm === 'no_working_state' && (!compare.comparisonBindings || !compare.comparisonReceiver ||
          !await revalidateQuestionUnits(db, { tenantId: turn.tenantId, userId: actor.user_id, threadId: turn.threadId },
            compare.comparisonReceiver, [compare.comparisonBindings]))) throw new Error('COMPARE_SOURCES_CHANGED')
      if (arm === 'no_focus') {
        if (!compare.search) throw new Error('COMPARE_SEARCH_UNAVAILABLE')
        const block = await selectNoFocusPackage(db, compare.search)
        const { renderChatMemoryForModel } = await import('../sources/chat/chatMemoryModelView')
        const split = content.indexOf('\n')
        const memory = JSON.parse(content.slice(0, split))
        content = renderChatMemoryForModel(JSON.stringify({ ...memory, question_package: block }) +
          content.slice(split), { handles: true })
        Object.assign(snapshot, knowledgeContextUsage(block.markdown), { selected: block.selected, shown: block.shown })
      }
      const ai = await comparisonService(turn.tenantId, actor.user_id, input.profile)
      const messages = transcript.slice()
      messages[index] = { role: 'user', content: content.replace(
        'In chat, use chat_message_create with the question in content and response_choices for real options.',
        'Write the clarification question and any choices directly in the answer.') }
      const shadow = {
        sourceType: 'chat', session: { tenant_id: turn.tenantId, id: parent.session_id },
        context: { chat_turn_id: turn.turnId }, run: { id },
        messages: input.memory.map(item => item.message),
        messageCompactionMetadata: new WeakMap(input.memory.map(item => [item.message, item.meta])),
        referenceStore: createCanonicalAgentToolReferenceStore(),
      } as Dispatch[1]
      for (;;) {
        const response = await dispatchNeutralizedServerEnvelopes(ai, shadow, db, {
          messages, tools, systemPrompt,
          runtimeContext: { ...actor, run_id: id, trace_id: id, metadata: { ...actor.metadata, ...snapshot } },
        })
        prompt += response.usage?.prompt_tokens ?? 0
        completion += response.usage?.completion_tokens ?? 0
        if (response.outputLimitReached) throw new Error('COMPARE_OUTPUT_LIMIT')
        if (!response.toolCalls.length) {
          if (!response.content.trim()) throw new Error('COMPARE_EMPTY_ANSWER')
          break
        }
        if (response.toolCalls.some(call => call.validationError || !names.includes(call.name)))
          throw new Error('COMPARE_UNOFFERED_CALL')
        const results = []
        for (const call of response.toolCalls) {
          const entry = { tool_use_id: call.id, tool: call.name, payload: call.arguments }
          try {
            const records = await readComparisonSnapshot(db, { ...turn, userId: actor.user_id }, input.sources, names, call)
            results.push({ ...entry, status: 'success' as const,
              result: JSON.stringify({ status: 'ok', snapshot_at: input.snapshotAt, results: records }) })
            reads++
          } catch (error) {
            if (!(error instanceof Error) || error.message !== HISTORICAL_READ_UNAVAILABLE) throw error
            unavailableReads++
            results.push({ ...entry, status: 'error' as const,
              result: JSON.stringify({ status: 'unavailable', code: HISTORICAL_READ_UNAVAILABLE,
                reason: 'not in the frozen comparison snapshot' }) })
          }
        }
        messages.push(makeToolCallBatchMessage(response.toolCalls.map(call => ({ ...call, payload: call.arguments })),
          response.content, response.protocolState), makeToolResultBatchMessage(results))
      }
    } catch (error) {
      failure = error instanceof Error && /^COMPARE_[A-Z_]+$/u.test(error.message) ? error.message :
        error instanceof Error && /timeout|deadline/i.test(error.name + error.message) ? 'COMPARE_TIMEOUT' : 'COMPARE_FAILED'
    } finally {
      const now = new Date()
      await finishRunForSessionService(scope, parent.session_id, id, {
        tool_scope_snapshot_json: { ...snapshot, completed: !failure, failed: !!failure,
          blind_evaluable: !failure && isProviderPayloadCaptureEnabled(),
          historical_reads: reads,
          historical_reads_unavailable: unavailableReads,
          read_consistency: unavailableReads ? 'historical_read_partial' :
            failure === 'COMPARE_ACCESS_REVOKED' ? 'access_revoked' :
              reads ? 'historical_read' : 'initial_snapshot' },
        finished_at: now, updated_at: now, stop_reason: failure ?? 'comparison_completed',
        error_json: failure ? { code: failure } : null, cumulative_prompt_tokens: prompt,
        cumulative_completion_tokens: completion, executed_action_count: reads,
      })
    }
  })
}
