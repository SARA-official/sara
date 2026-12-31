import crypto from 'crypto'
import { sql, type Selectable } from 'kysely'
import { getDatabase, type Database } from '../../config/database'
import { getDatabaseTenantContext, runWithDatabaseTenantContext } from '../DatabaseTenantContext'
import { guestOfAccount } from '../GuestAccessService'
import { OperationError } from '../../utils/errors'
import { coreEngine } from '../../coreengine'
import type { CoreEngineResult } from '../../coreengine'
import { getWorkflowRunQueue } from '../../queues'
import { automationService, type AutomationPreflightResult } from '../AutomationService'
import { proposalService } from '../ProposalService'
import { NotificationService } from '../NotificationService'
import { workflowRuntimeNodeSupport } from './graphCompiler'
import { failedJobRetention } from '../../queues/failedRetention'
import { stripProactiveUnavailableSourceNotice } from '../ProactiveWakeText'

type TraversalStatus = 'success' | 'failed' | 'blocked' | 'waiting'

const ROUTINE_NODE_RUN_REASON = 'routine_node_run'
const AGENT_RUN_STARTED_EVENT = 'agent_run_started'
const AGENT_RUN_STALL_MS = 30 * 60_000
const ROUTINE_CANNOT_DO_MARKER = 'ROUTINE_CANNOT_DO:'

export type CompiledNode = {
  type?: string
  config?: Record<string, unknown>
  next?: string
  true?: string
  false?: string
  cases?: Record<string, string>
}

export const SCHEDULED_SLOT_NOT_CURRENT = 'SCHEDULED_SLOT_NOT_CURRENT'

type CompiledIr = {
  entry?: string
  default_hat_id?: string | null
  nodes?: Record<string, CompiledNode>
}

export type NodeRunState = {
  vars: Record<string, unknown>
  last_result: CoreEngineResult | null
}

type AutoApprovalContext = {
  enabled: boolean
  reason?: string | null
}

function readFlagFromCoreData(data: unknown[] | undefined, flag: string): boolean | null {
  if (!Array.isArray(data) || !flag) return null
  for (const item of data) {
    if (!item || typeof item !== 'object') continue
    const row = item as Record<string, unknown>
    if (typeof row[flag] === 'boolean') return row[flag] as boolean
    const content = row.content
    if (
      content &&
      typeof content === 'object' &&
      typeof (content as Record<string, unknown>)[flag] === 'boolean'
    ) {
      return (content as Record<string, unknown>)[flag] as boolean
    }
  }
  return null
}

function asObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  return value as Record<string, unknown>
}

function asCompiledNode(value: unknown): CompiledNode {
  const obj = asObject(value)
  return {
    type: typeof obj.type === 'string' ? obj.type : undefined,
    config: asObject(obj.config),
    next: typeof obj.next === 'string' ? obj.next : undefined,
    true: typeof obj.true === 'string' ? obj.true : undefined,
    false: typeof obj.false === 'string' ? obj.false : undefined,
    cases: asObject(obj.cases) as Record<string, string>,
  }
}

export function evaluateIf(config: Record<string, unknown>, state: NodeRunState): boolean {
  const expr = config.expr
  if (typeof expr === 'boolean') return expr
  if (typeof expr === 'number') return expr !== 0
  if (typeof expr === 'string') {
    const value = expr.trim()
    if (/^(true|1|yes)$/i.test(value)) return true
    if (/^(false|0|no)$/i.test(value)) return false
    if (value.startsWith('last.data.flag:')) {
      const flag = value.slice('last.data.flag:'.length).trim()
      const fromData = readFlagFromCoreData(state.last_result?.data, flag)
      if (typeof fromData === 'boolean') return fromData
    }
    if (value === 'last.status.success') return state.last_result?.status === 'success'
    if (value === 'last.status.failed') return state.last_result?.status === 'failed'
    if (Object.prototype.hasOwnProperty.call(state.vars, value)) return Boolean(state.vars[value])
  }
  return true
}

export function evaluateSwitchKey(config: Record<string, unknown>, state: NodeRunState): string {
  const expr = config.expr
  if (typeof expr === 'string') {
    const value = expr.trim()
    if (value === 'last.status' && state.last_result?.status) return state.last_result.status
    if (Object.prototype.hasOwnProperty.call(state.vars, value)) return String(state.vars[value])
    if (value.length > 0) return value
  }
  return 'default'
}

export function resolveNextNode(node: CompiledNode, state: NodeRunState): string | null {
  if (node.type === 'if_else') {
    return evaluateIf(node.config || {}, state) ? node.true || null : node.false || null
  }
  if (node.type === 'switch') {
    const cases = node.cases || {}
    const key = evaluateSwitchKey(node.config || {}, state)
    return cases[key] || cases.default || Object.values(cases)[0] || null
  }
  return node.next || null
}

export type NonExecutedNodeOutcome =
  | { status: 'skipped'; note: string; error: null }
  | {
      status: 'failed'
      note: string
      error: { code: 'WORKFLOW_NODE_UNSUPPORTED'; message: string; node_id: string }
    }

/**
 * AR18: the run-item outcome for a node this runtime has no executor branch for. Traversal nodes
 * pass through as `skipped`; any other type -- e.g. an `agent.delegate` action compiled before
 * validation rejected it -- fails the run visibly instead of reading as a successful skip.
 */
export function nonExecutedNodeOutcome(nodeType: string, nodeId: string): NonExecutedNodeOutcome {
  if (workflowRuntimeNodeSupport(nodeType) === 'pass_through') {
    return { status: 'skipped', note: 'non-executable traversal node', error: null }
  }
  return {
    status: 'failed',
    note: 'unsupported workflow node',
    error: {
      code: 'WORKFLOW_NODE_UNSUPPORTED',
      message: `Node "${nodeId}" of type "${nodeType}" has no workflow runtime executor; the run was stopped instead of skipping it.`,
      node_id: nodeId,
    },
  }
}

/**
 * AR18: every node of a compiled IR the runtime cannot execute or traverse, whether or not the
 * current path would reach it. Checked before the first node runs, so a run never executes the
 * tool before an unsupported action and only then stops -- a partial side effect.
 */
export function findUnsupportedCompiledNodes(
  compiledNodes: Record<string, unknown>
): Array<{ node_id: string; node_type: string }> {
  const unsupported: Array<{ node_id: string; node_type: string }> = []
  for (const [nodeId, raw] of Object.entries(compiledNodes)) {
    const node = asCompiledNode(raw)
    if (!node.type) continue
    if (workflowRuntimeNodeSupport(node.type) === 'unsupported') {
      unsupported.push({ node_id: nodeId, node_type: node.type })
    }
  }
  return unsupported
}

function extractToolIntent(
  config: Record<string, unknown>
): { intent: string; payload: unknown } | null {
  const toolKey = typeof config.tool_key === 'string' ? config.tool_key.trim() : ''
  if (!toolKey) return null
  const rawPayload = config.payload && typeof config.payload === 'object' ? config.payload : null
  const mappedIntentByToolKey: Record<string, string> = {
    timeline_query: 'timeline.query',
    tasks_search: 'tasks.search',
    tasks_create: 'tasks.create',
    tasks_move_status: 'tasks.move_status',
    workspace_latest_brief: 'workspace.latest_brief',
    'workspace.latest_prepared_brief': 'workspace.latest_brief',
    web_search: 'web.search',
    hat_get_context_pack: 'hat.get_context_pack',
    web_page_extract: 'web.page_extract',
    linkedin_profile_extract_public: 'linkedin.profile_extract_public',
    research_seed_queries_generate: 'research.seed_queries_generate',
    research_evidence_normalize: 'research.evidence_normalize',
    ai_research_summarize: 'research.summarize',
    ai_research_agentic_expand: 'research.agentic_expand',
    research_merge_deterministic_agentic: 'research.merge',
    research_report_persist: 'research.report_persist',
    hat_onboarding_research_run: 'hat.onboarding_research_run',
    hat_onboarding_stage_run: 'hat.onboarding_research_stage',
    hat_onboarding_persist_report: 'hat.onboarding_research_persist',
  }
  if (toolKey === 'coreengine_execute_intent' && rawPayload) {
    const payloadObj = asObject(rawPayload)
    const nestedIntent = typeof payloadObj.intent === 'string' ? payloadObj.intent.trim() : ''
    const nestedPayload = asObject(payloadObj.payload)
    if (nestedIntent) {
      return { intent: nestedIntent, payload: nestedPayload }
    }
  }
  const mappedIntent = mappedIntentByToolKey[toolKey] || toolKey
  if (rawPayload) {
    return { intent: mappedIntent, payload: rawPayload }
  }
  const payload = { ...config }
  delete (payload as Record<string, unknown>).tool_key
  return { intent: mappedIntent, payload }
}

function injectHatIdIntoIntentPayload(
  intent: string,
  payload: unknown,
  fallbackHatId: string | null
): unknown {
  if (!fallbackHatId || !payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return payload
  }
  const payloadObj = payload as Record<string, unknown>
  if (typeof payloadObj.hat_id === 'string' && payloadObj.hat_id.trim().length > 0) {
    return payload
  }

  const hatAwareIntents = new Set([
    'tasks.create',
    'tasks.search',
    'workspace.latest_brief',
    'workspace.latest_tasks_and_mails',
    'workspace.latest_emails_and_schedules',
    'hat.onboarding_research_run',
    'hat.onboarding_research_stage',
    'hat.onboarding_research_persist',
  ])
  if (!hatAwareIntents.has(intent)) {
    return payload
  }
  return {
    ...payloadObj,
    hat_id: fallbackHatId,
  }
}

function collectRunItemActionLogIds(items: Array<{ action_results?: unknown }>): string[] {
  const unique = new Set<string>()
  for (const item of items) {
    const actionResults = asObject(item.action_results)
    const actionLogId = actionResults.action_log_id
    if (typeof actionLogId === 'string' && actionLogId.trim().length > 0) {
      unique.add(actionLogId.trim())
    }
  }
  return [...unique]
}

export class WorkflowRuntimeService {
  private readonly db = getDatabase()
  private static readonly MAX_STEPS = 512
  private static readonly CORE_ENGINE_TIMEOUT_MS = 120_000

  private isRedisUnavailableError(error: unknown): boolean {
    const message = error instanceof Error ? error.message : String(error)
    const normalized = message.toLowerCase()
    return (
      normalized.includes('econnrefused') ||
      normalized.includes('connect eperm') ||
      (normalized.includes('redis') && normalized.includes('connect'))
    )
  }

  private async executeCoreEngineWithTimeout(
    command: Parameters<typeof coreEngine.execute>[0],
    context: Parameters<typeof coreEngine.execute>[1] | undefined,
    nodeId: string
  ): Promise<CoreEngineResult> {
    const timeoutMs = WorkflowRuntimeService.CORE_ENGINE_TIMEOUT_MS
    return (await Promise.race([
      coreEngine.execute(command, context),
      new Promise<CoreEngineResult>((_, reject) => {
        setTimeout(() => {
          reject(
            new Error(`CoreEngine tool execution timed out after ${timeoutMs}ms at node ${nodeId}`)
          )
        }, timeoutMs)
      }),
    ])) as CoreEngineResult
  }

  private async emitTrace(input: {
    tenantId: string
    runId: string
    traceId: string
    nodeId: string
    eventType: string
    payload: Record<string, unknown>
  }) {
    await this.db
      .insertInto('automation_trace_event')
      .values({
        id: crypto.randomUUID(),
        tenant_id: input.tenantId,
        automation_run_id: input.runId,
        trace_id: input.traceId,
        node_id: input.nodeId,
        event_type: input.eventType,
        payload: input.payload as any,
        created_at: new Date(),
      })
      .execute()
  }

  private async resolveAiDecideAgentId(input: {
    tenantId: string
    configuredAgentId: string | null
    hatId: string | null
  }): Promise<string | null> {
    if (input.configuredAgentId) {
      return input.configuredAgentId
    }
    if (input.hatId) {
      const hatAgent = await this.db
        .selectFrom('agent')
        .select(['id'])
        .where('tenant_id', '=', input.tenantId)
        .where('status', '=', 'active')
        .where('hat_id', '=', input.hatId)
        .orderBy('created_at', 'asc')
        .executeTakeFirst()
      if (hatAgent?.id) return hatAgent.id
    }
    const fallbackAgent = await this.db
      .selectFrom('agent')
      .select(['id'])
      .where('tenant_id', '=', input.tenantId)
      .where('status', '=', 'active')
      .orderBy('created_at', 'asc')
      .executeTakeFirst()
    return fallbackAgent?.id || null
  }

  private async resolveAiDecideInteractionId(input: {
    tenantId: string
    hatId: string | null
  }): Promise<string | null> {
    if (input.hatId) {
      const hatInteraction = await this.db
        .selectFrom('interaction')
        .select(['id'])
        .where('tenant_id', '=', input.tenantId)
        .where('hat_id', '=', input.hatId)
        .orderBy('created_at', 'desc')
        .executeTakeFirst()
      if (hatInteraction?.id) return hatInteraction.id
    }
    const fallbackInteraction = await this.db
      .selectFrom('interaction')
      .select(['id'])
      .where('tenant_id', '=', input.tenantId)
      .orderBy('created_at', 'desc')
      .executeTakeFirst()
    return fallbackInteraction?.id || null
  }

  private async executeAiDecideNode(input: {
    tenantId: string
    runId: string
    nodeId: string
    nodeConfig: Record<string, unknown>
    runtimeHatId: string | null
  }): Promise<{ proposalId: string }> {
    const configuredAgentId =
      typeof input.nodeConfig.agent_id === 'string' && input.nodeConfig.agent_id.trim().length > 0
        ? input.nodeConfig.agent_id.trim()
        : null
    const configuredHatId =
      typeof input.nodeConfig.hat_id === 'string' && input.nodeConfig.hat_id.trim().length > 0
        ? input.nodeConfig.hat_id.trim()
        : null
    const effectiveHatId = configuredHatId || input.runtimeHatId || null

    const agentId = await this.resolveAiDecideAgentId({
      tenantId: input.tenantId,
      configuredAgentId,
      hatId: effectiveHatId,
    })
    if (!agentId) {
      throw new OperationError(
        `ai.decide_to_proposal node "${input.nodeId}" failed: no active agent available.`,
        'WORKFLOW_AI_DECIDE_AGENT_MISSING',
        400
      )
    }

    const interactionId = await this.resolveAiDecideInteractionId({
      tenantId: input.tenantId,
      hatId: effectiveHatId,
    })
    if (!interactionId) {
      throw new OperationError(
        `ai.decide_to_proposal node "${input.nodeId}" failed: no interaction context available.`,
        'WORKFLOW_AI_DECIDE_INTERACTION_MISSING',
        400
      )
    }

    const promptFragment =
      typeof input.nodeConfig.prompt_fragment === 'string'
        ? input.nodeConfig.prompt_fragment.trim()
        : ''
    const summaryText =
      promptFragment.length > 0
        ? promptFragment
        : 'Generate an onboarding proposal from current hat context.'

    const proposal = await proposalService.create({
      tenant_id: input.tenantId,
      interaction_id: interactionId,
      agent_id: agentId,
      hat_id: effectiveHatId,
      type: 'next_action',
      status: 'proposed',
      title: `Workflow proposal: ${input.nodeId}`,
      summary: summaryText,
      original_text: summaryText,
      source_automation_run_id: input.runId,
      performance_metrics: {
        generated_by: 'workflow.ai_decide_to_proposal',
        workflow_node_id: input.nodeId,
        automation_run_id: input.runId,
      },
    })

    return { proposalId: proposal.id }
  }

  private parseCompiledIr(compiledIrRaw: unknown): {
    compiledIr: CompiledIr
    compiledNodes: Record<string, unknown>
    entryNodeId: string
  } {
    const compiledIr = asObject(compiledIrRaw) as CompiledIr
    const entryNodeId =
      typeof compiledIr.entry === 'string' && compiledIr.entry.length > 0 ? compiledIr.entry : null
    const compiledNodes = asObject(compiledIr.nodes)
    if (!entryNodeId || Object.keys(compiledNodes).length === 0) {
      throw new OperationError(
        'Compiled workflow IR is invalid (missing entry or nodes).',
        'WORKFLOW_COMPILED_IR_INVALID',
        400
      )
    }
    return { compiledIr, compiledNodes, entryNodeId }
  }

  private async getCompiledContext(input: { tenantId: string; automationId: string }) {
    const automation = await automationService.getById(input.tenantId, input.automationId)
    if (!automation) {
      throw new OperationError('Automation not found', 'NOT_FOUND', 404)
    }

    const [graphRow, compiledRow] = await Promise.all([
      this.db
        .selectFrom('automation_graph')
        .select(['graph_hash'])
        .where('automation_id', '=', input.automationId)
        .executeTakeFirst(),
      this.db
        .selectFrom('automation_compiled')
        .select(['compiled_hash', 'compiled_ir', 'compiler_meta'])
        .where('automation_id', '=', input.automationId)
        .executeTakeFirst(),
    ])

    if (!compiledRow?.compiled_ir) {
      throw new OperationError(
        'Compiled workflow IR not found. Compile workflow before running.',
        'WORKFLOW_COMPILED_IR_MISSING',
        400
      )
    }

    const { compiledIr, compiledNodes, entryNodeId } = this.parseCompiledIr(compiledRow.compiled_ir)
    const hatId =
      typeof compiledIr.default_hat_id === 'string' && compiledIr.default_hat_id.length > 0
        ? compiledIr.default_hat_id
        : null
    const effectiveConfigHash = hatId
      ? (
          await this.db
            .selectFrom('hat_runtime_cache')
            .select(['config_hash'])
            .where('tenant_id', '=', input.tenantId)
            .where('hat_id', '=', hatId)
            .executeTakeFirst()
        )?.config_hash || null
      : null

    return {
      graphHash: graphRow?.graph_hash ?? null,
      compiledHash: compiledRow.compiled_hash ?? null,
      compilerMeta: asObject(compiledRow.compiler_meta),
      compiledNodes,
      entryNodeId,
      hatId,
      effectiveConfigHash,
    }
  }

  private async insertRun(input: {
    tenantId: string
    automationId: string
    userId: string
    traceId: string
    status: 'queued' | 'running'
    graphHash: string | null
    compiledHash: string | null
    hatId: string | null
    effectiveConfigHash: string | null
    source: string
    dryRunOverride?: boolean
    trigger?: 'manual' | 'schedule' | 'event' | 'resume'
    triggerContext?: Record<string, unknown>
  }, db = this.db): Promise<Selectable<Database['automation_run']>> {
    if (input.trigger === 'schedule' && !db.isTransaction) {
      return db.transaction().execute(trx => this.insertRun(input, trx))
    }
    const now = new Date()
    const triggerHatId =
      input.triggerContext && typeof input.triggerContext.hat_id === 'string'
        ? input.triggerContext.hat_id
        : null
    const resolvedHatId = input.hatId || triggerHatId || null
    const plannedAt = input.triggerContext?.planned_at
    const planned =
      input.trigger === 'schedule' && typeof plannedAt === 'string' ? new Date(plannedAt) : null
    if (planned && !Number.isFinite(planned.getTime()))
      throw new Error('Der geplante Zeitpunkt ist ungültig.')
    if (input.trigger === 'schedule') {
      // The automation row is the same lock used by the routine state writer.
      const current = await db.selectFrom('automation').select('is_enabled')
        .where('id', '=', input.automationId).where('tenant_id', '=', input.tenantId)
        .forNoKeyUpdate().executeTakeFirst()
      const slot = planned && current?.is_enabled
        ? await db.selectFrom('automation_trigger').select('id').where('automation_id', '=', input.automationId)
          .where('trigger_type', '=', 'schedule').where('next_run_at', '=', planned).executeTakeFirst()
        : null
      if (!current?.is_enabled || (planned && !slot))
        throw new OperationError('The scheduled routine or its slot is no longer active.', SCHEDULED_SLOT_NOT_CURRENT, 409)
    }
    const automation = await db
      .selectFrom('automation as a')
      .leftJoin('automation_graph as g', 'g.automation_id', 'a.id')
      .select([
        'a.origin',
        sql<string | null>`g.graph_json#>>'{metadata,routine_delete_request,state}'`.as('delete_request_state'),
        sql<string | null>`g.graph_json->'metadata'->>'test_actor'`.as('test_actor'),
      ])
      .where('a.tenant_id', '=', input.tenantId)
      .where('a.id', '=', input.automationId)
      .executeTakeFirstOrThrow()
    if (input.trigger === 'schedule' && automation.delete_request_state === 'pending')
      throw new OperationError('The scheduled routine is marked for deletion.', SCHEDULED_SLOT_NOT_CURRENT, 409)
    const runKind = input.triggerContext?.run_kind === 'vorbereitung' ? 'vorbereitung' : 'main'
    let insert = db.insertInto('automation_run').values({
      id: crypto.randomUUID(),
      tenant_id: input.tenantId,
      automation_id: input.automationId,
      trace_id: input.traceId,
      user_id: input.userId,
      hat_id: resolvedHatId,
      effective_config_hash: input.effectiveConfigHash,
      graph_hash: input.graphHash,
      compiled_hash: input.compiledHash,
      planned_at: planned,
      run_kind: runKind,
      inputs_snapshot: {
        origin: automation.origin,
        test_actor: automation.origin ? automation.test_actor : undefined,
        source: input.source,
        ...(getDatabaseTenantContext()?.sharedWorkflow ? { shared_workflow: true } : {}),
        trigger: input.trigger ?? null,
        trigger_context: input.triggerContext ?? null,
        dry_run_override: input.dryRunOverride ?? null,
      } as any,
      status: input.status,
      started_at: now,
      finished_at: input.status === 'queued' ? null : null,
      input_count: 0,
      output_count: 0,
      error: null,
      created_at: now,
    })
    if (planned)
      insert = insert.onConflict((oc) =>
        oc
          .columns(['automation_id', 'planned_at', 'run_kind'])
          .where('planned_at', 'is not', null)
          .doNothing()
      )
    const inserted = await insert.returningAll().executeTakeFirst()
    if (inserted) return inserted
    // The unique planned slot is the durable claim across workers and restarts.
    return db
      .selectFrom('automation_run')
      .selectAll()
      .where('automation_id', '=', input.automationId)
      .where('planned_at', '=', planned!)
      .where('run_kind', '=', runKind)
      .executeTakeFirstOrThrow()
  }

  private async finalizeRun(input: {
    runId: string
    status: 'success' | 'failed' | 'blocked'
    step: number
    outputCount: number
    error: Record<string, unknown> | null
  }) {
    return this.db.transaction().execute(async trx => {
      const run = await trx.updateTable('automation_run')
        .set({
          status: input.status,
          finished_at: new Date(),
          input_count: input.step,
          output_count: input.outputCount,
          error: input.error as any,
        })
        .where('id', '=', input.runId)
        .returningAll()
        .executeTakeFirstOrThrow()
      if (input.status === 'failed' || input.status === 'blocked') {
        await new NotificationService(trx).notifyRoutineRunFailed({ tenantId: run.tenant_id, runId: run.id })
      }
      return run
    })
  }

  /** Hands the routine text to the holder; null means the agent job is queued and owns the end. */
  private async startAgentRunNode(input: {
    tenantId: string
    runId: string
    traceId: string
    nodeId: string
    nodeConfig: Record<string, unknown>
  }): Promise<Record<string, unknown> | null> {
    const routine = await this.db
      .selectFrom('automation_run as run')
      .innerJoin('automation as a', 'a.id', 'run.automation_id')
      .select(['a.signoff_user_id', 'a.created_by', 'run.user_id', 'a.holder_agent_id'])
      .where('run.tenant_id', '=', input.tenantId)
      .where('run.id', '=', input.runId)
      .executeTakeFirstOrThrow()
    const text = typeof input.nodeConfig.text === 'string' ? input.nodeConfig.text.trim() : ''
    const holder = typeof input.nodeConfig.holder_agent_id === 'string'
      ? input.nodeConfig.holder_agent_id
      : routine.holder_agent_id
    // Signing grants access to the result. The stored run must belong to the creator.
    if (getDatabaseTenantContext()?.sharedWorkflow) {
      return { code: 'WORKFLOW_RUN_USER_REQUIRED', message: 'A shared workflow cannot start a personal agent run.', node_id: input.nodeId }
    }
    if (!routine.signoff_user_id || !routine.created_by || routine.created_by !== routine.user_id) {
      return { code: 'WORKFLOW_RUN_USER_REQUIRED', message: 'The routine has no matching creator.', node_id: input.nodeId }
    }
    if (!text || !holder) {
      return { code: 'WORKFLOW_NODE_INVALID', message: `agent.run node "${input.nodeId}" is missing text or holder.`, node_id: input.nodeId }
    }
    const [{ enqueueAiEmployeeRun }, { resolveRunnableAgentLoopVersionId }] = await Promise.all([
      import('../../ai-employees/agentTrigger'),
      import('../../ai-employees/registry'),
    ])
    await this.emitTrace({
      tenantId: input.tenantId,
      runId: input.runId,
      traceId: input.traceId,
      nodeId: input.nodeId,
      eventType: AGENT_RUN_STARTED_EVENT,
      payload: { agent_id: holder },
    })
    await enqueueAiEmployeeRun({
      tenantId: input.tenantId,
      sessionType: 'routine',
      sourceType: 'routine',
      sourceEntityType: 'automation_run',
      sourceEntityId: input.runId,
      agentId: holder,
      versionId: resolveRunnableAgentLoopVersionId(),
      triggerId: input.runId,
      reason: ROUTINE_NODE_RUN_REASON,
      queueJobId: `ai_employee_routine_node_${input.runId}`,
      routineText: text,
      source: 'system',
      requestedByUserId: routine.created_by,
      singleAttempt: true,
    })
    return null
  }

  /** Ends a run that waits for its agent. Compare-and-set: only the first end counts. */
  private async settleAgentRun(input: {
    tenantId: string
    runId: string
    resultText: string | null
    error: Record<string, unknown> | null
  }): Promise<boolean> {
    const status = input.error ? 'failed' : 'success'
    const settled = await this.db.transaction().execute(async (trx) => {
      const run = await trx
        .updateTable('automation_run')
        .set((eb) => ({
          status,
          finished_at: new Date(),
          input_count: eb('input_count', '+', 1),
          output_count: status === 'success' ? eb('output_count', '+', 1) : eb.ref('output_count'),
          error: input.error as any,
        }))
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', input.runId)
        .where('status', '=', 'running')
        .returningAll()
        .executeTakeFirst()
      if (!run) return null
      await trx
        .insertInto('automation_run_item')
        .values({
          id: crypto.randomUUID(),
          automation_run_id: run.id,
          entity_type: 'workflow_node',
          entity_id: 'agent.run',
          approval_blocked_by_action_log_id: null,
          action_results: { node_type: 'agent.run' } as any,
          status,
          error: input.error as any,
          created_at: new Date(),
        })
        .execute()
      if (input.resultText) {
        await trx
          .insertInto('workflow_result_artifact')
          .values({
            tenant_id: run.tenant_id,
            automation_id: run.automation_id,
            automation_run_id: run.id,
            hat_id: run.hat_id,
            artifact_type: 'routine_result',
            summary_text: input.resultText,
          })
          .onConflict((oc) => oc.column('automation_run_id').doNothing())
          .execute()
      }
      if (input.error) {
        await new NotificationService(trx).notifyRoutineRunFailed({ tenantId: run.tenant_id, runId: run.id })
      }
      return run
    })
    if (!settled) return false
    await this.persistRunResultSnapshot({ tenantId: input.tenantId, runId: settled.id })
    let bResultId: string | undefined
    if (!input.error && input.resultText && settled.run_kind === 'main') {
      bResultId = await this.storeRoutineResult({ tenantId: input.tenantId, run: settled, resultText: input.resultText })
        .catch((error) => { console.error('[WorkflowRuntimeService] Routine result storage failed', error); return undefined })
    }
    if (input.resultText && settled.run_kind === 'main') {
      await this.notifyRoutineResult({ tenantId: input.tenantId, run: settled, resultText: input.resultText, bResultId })
    }
    return true
  }

  private async storeRoutineResult(input: {
    tenantId: string
    run: { id: string; automation_id: string }
    resultText: string
  }): Promise<string | undefined> {
    const automation = await this.db
      .selectFrom('automation')
      .select(['name', 'created_by'])
      .where('tenant_id', '=', input.tenantId)
      .where('id', '=', input.run.automation_id)
      .executeTakeFirst()
    if (!automation?.created_by) return
    const sourceRef = `automation_run:${input.run.id}`
    const statement = stripProactiveUnavailableSourceNotice(input.resultText).split(/\r?\n\s*\r?\n/, 1)[0]!.trim()
    const { BResultService } = await import('../BResultService')
    const receipt = await new BResultService(this.db).storeEnvelope({
      tenantId: input.tenantId,
      userId: automation.created_by,
      producerKind: 'routine',
      resultKind: 'routine_result',
      sourceRef,
      sourceLabel: automation.name,
      subjects: [],
      statements: [{ originalSentence: statement, evidence: [{ sourceRef, quote: statement }] }],
      lineage: {},
      title: automation.name,
      originalSentence: input.resultText,
      urgency: 'normal',
      needsDecision: false,
      provenance: { actor: 'routine', requested_by_user_id: automation.created_by },
    })
    return receipt.id
  }

  private async notifyRoutineResult(input: {
    bResultId?: string
    tenantId: string
    run: { id: string; automation_id: string }
    resultText: string
  }) {
    const automation = await this.db
      .selectFrom('automation')
      .select(['name', 'signoff_user_id', 'created_by', 'origin'])
      .where('tenant_id', '=', input.tenantId)
      .where('id', '=', input.run.automation_id)
      .executeTakeFirst()
    if (!automation?.signoff_user_id) return
    // The result stands; a failed bell entry must not turn a finished run into a failed job.
    await new NotificationService(this.db)
      .notifyResultReady({
        tenantId: input.tenantId,
        origin: automation.origin === 'acceptance' || automation.origin === 'lane_test' ? automation.origin : undefined,
        userId: automation.signoff_user_id,
        entityType: 'automation_run',
        entityId: input.run.id,
        title: automation.name,
        body: input.resultText,
        // The signer gets the result, while the creator's personal ledger stays private.
        ...(input.bResultId && automation.signoff_user_id === automation.created_by
          ? { metadata: { b_result_id: input.bResultId } } : {}),
        href: `/work?routine=${encodeURIComponent(input.run.automation_id)}`,
      })
      .catch((error) => console.error('[WorkflowRuntimeService] Routine result notification failed', error))
  }

  /** Called when the agent job started by an agent.run node ends. */
  async completeAgentRun(input: {
    tenantId: string
    runId: string
    agentStatus: string | null
    resultText?: string | null
  }): Promise<void> {
    const text = input.resultText?.trim() || null
    if (input.agentStatus !== 'completed' || !text) {
      await this.settleAgentRun({
        tenantId: input.tenantId,
        runId: input.runId,
        resultText: null,
        error: { code: 'WORKFLOW_AGENT_RUN_FAILED', message: `Agent run ended as ${input.agentStatus ?? 'error'}.` },
      })
      return
    }
    // Stopgap until B-57 gives a run a structured outcome: this matches the marker line our own
    // routine adapter tells the model to end with when the offered tools cannot do the text.
    const cannotYet = text.lastIndexOf(ROUTINE_CANNOT_DO_MARKER)
    await this.settleAgentRun({
      tenantId: input.tenantId,
      runId: input.runId,
      resultText: cannotYet >= 0 ? null : text,
      error: cannotYet >= 0 ? { code: 'WORKFLOW_AGENT_RUN_CANNOT_YET', message: text.slice(cannotYet + ROUTINE_CANNOT_DO_MARKER.length).trim() } : null,
    })
  }

  /** A worker can die with the agent job; such a run must fail visibly instead of staying running. */
  async failStalledAgentRuns(tenantIds: readonly string[] | null): Promise<number> {
    const stalled = await this.db
      .selectFrom('automation_trace_event as event')
      .innerJoin('automation_run as run', 'run.id', 'event.automation_run_id')
      .select(['run.id', 'run.tenant_id'])
      .where('event.event_type', '=', AGENT_RUN_STARTED_EVENT)
      .where('event.created_at', '<', new Date(Date.now() - AGENT_RUN_STALL_MS))
      .where('run.status', '=', 'running')
      // The existing worker stall window measures processing time. A live decision wait and
      // its queued reply are owned by the canonical runtime until execution resumes.
      .where(sql<boolean>`NOT EXISTS (
        SELECT 1 FROM agent_session session
        JOIN agent_session_run agent_run ON agent_run.tenant_id=session.tenant_id
          AND agent_run.session_id=session.id AND agent_run.id=session.active_run_id
        WHERE session.tenant_id=run.tenant_id AND session.session_type='routine'
          AND session.source_entity_type='automation_run' AND session.source_entity_id=run.id
          AND (agent_run.stop_reason='sara_decision_question'
            OR (agent_run.finished_at IS NULL AND agent_run.lease_expires_at>now() AND EXISTS (
              SELECT 1 FROM agent_session_wait answer_wait
              WHERE answer_wait.tenant_id=agent_run.tenant_id AND answer_wait.session_id=agent_run.session_id
                AND answer_wait.run_id=agent_run.id AND answer_wait.kind='human_question'
                AND answer_wait.status='resolved' AND answer_wait.payload_json ? 'notification_id')))
      )`)
      .$if(tenantIds !== null, (query) => query.where('run.tenant_id', 'in', [...tenantIds!]))
      .execute()
    let failed = 0
    for (const run of stalled) {
      const settled = await this.settleAgentRun({
        tenantId: run.tenant_id,
        runId: run.id,
        resultText: null,
        error: { code: 'WORKFLOW_AGENT_RUN_STALLED', message: 'The agent run did not end in time.' },
      })
      if (settled) failed += 1
    }
    return failed
  }

  private async persistRunResultSnapshot(input: { tenantId: string; runId: string }) {
    const run = await this.db
      .selectFrom('automation_run')
      .selectAll()
      .where('tenant_id', '=', input.tenantId)
      .where('id', '=', input.runId)
      .executeTakeFirst()
    if (!run) return

    const [items, proposals, traceEvents] = await Promise.all([
      this.db
        .selectFrom('automation_run_item')
        .selectAll()
        .where('automation_run_id', '=', run.id)
        .orderBy('created_at', 'asc')
        .execute(),
      this.db
        .selectFrom('ai_proposal')
        .selectAll()
        .where('tenant_id', '=', input.tenantId)
        .where('source_automation_run_id', '=', run.id)
        .orderBy('created_at', 'desc')
        .execute(),
      this.db
        .selectFrom('automation_trace_event')
        .selectAll()
        .where('tenant_id', '=', input.tenantId)
        .where('automation_run_id', '=', run.id)
        .orderBy('created_at', 'asc')
        .execute(),
    ])
    const actionLogIds = collectRunItemActionLogIds(items)
    const [actionLogsByTrace, actionLogsById] = await Promise.all([
      this.db
        .selectFrom('action_log')
        .selectAll()
        .where('tenant_id', '=', input.tenantId)
        .where('trace_id', '=', run.trace_id)
        .orderBy('created_at', 'asc')
        .execute(),
      actionLogIds.length > 0
        ? this.db
            .selectFrom('action_log')
            .selectAll()
            .where('tenant_id', '=', input.tenantId)
            .where('id', 'in', actionLogIds)
            .orderBy('created_at', 'asc')
            .execute()
        : Promise.resolve([]),
    ])
    const actionLogById = new Map<string, (typeof actionLogsByTrace)[number]>()
    for (const actionLog of [...actionLogsByTrace, ...actionLogsById]) {
      actionLogById.set(actionLog.id, actionLog)
    }
    const actionLogs = [...actionLogById.values()].sort(
      (a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime()
    )

    const statusCounts = items.reduce<Record<string, number>>((acc, item) => {
      const key = String(item.status || 'unknown')
      acc[key] = (acc[key] || 0) + 1
      return acc
    }, {})

    const snapshot = {
      generated_at: new Date().toISOString(),
      run: {
        id: run.id,
        automation_id: run.automation_id,
        trace_id: run.trace_id,
        status: run.status,
        started_at: run.started_at,
        finished_at: run.finished_at,
        input_count: run.input_count,
        output_count: run.output_count,
        error: run.error,
      },
      summary: {
        total_items: items.length,
        item_status_counts: statusCounts,
        proposal_count: proposals.length,
        action_log_count: actionLogs.length,
        trace_event_count: traceEvents.length,
      },
      details: {
        items,
        proposals,
        action_logs: actionLogs,
        trace_events: traceEvents,
      },
    }

    await this.db
      .insertInto('automation_run_result_snapshot')
      .values({
        id: crypto.randomUUID(),
        tenant_id: input.tenantId,
        automation_run_id: run.id,
        automation_id: run.automation_id,
        trace_id: run.trace_id,
        status: run.status,
        result_json: snapshot as any,
        created_at: new Date(),
        updated_at: new Date(),
      })
      .onConflict((oc) =>
        oc.column('automation_run_id').doUpdateSet({
          status: run.status,
          result_json: snapshot as any,
          updated_at: new Date(),
        })
      )
      .execute()
  }

  private findUnsupportedNodesBeforeRun(compiledNodes: Record<string, unknown>) {
    return findUnsupportedCompiledNodes(compiledNodes)
  }

  /** An automation a guest changed last runs under his name, also when nobody is signed in any more. */
  private async continueTraversal(
    input: Parameters<WorkflowRuntimeService['traverse']>[0]
  ): ReturnType<WorkflowRuntimeService['traverse']> {
    const automation = await this.db.selectFrom('automation_run as run').innerJoin('automation as a', 'a.id', 'run.automation_id')
      .leftJoin('automation_trigger as t', 't.automation_id', 'a.id')
      .select(['a.updated_by', 'a.signoff_user_id', 'a.created_by', 'run.user_id', 'run.inputs_snapshot', 't.trigger_type'])
      .where('run.id', '=', input.runId).where('a.tenant_id', '=', input.tenantId).executeTakeFirst()
    if (automation?.signoff_user_id && (automation.created_by !== input.userId || automation.user_id !== input.userId)) {
      throw new OperationError('Routine run does not belong to its creator.', 'WORKFLOW_RUN_USER_REQUIRED', 403)
    }
    const snapshot = asObject(automation?.inputs_snapshot)
    const entry = input.entryNodeId ?? input.startNodeId ?? ''
    const event = automation?.trigger_type === 'event' || asCompiledNode(input.compiledNodes[entry]).type === 'trigger.event'
    const shared = input.compilerMeta?.shared_instructions
    const foreign = shared === true || (!automation?.signoff_user_id && event && (
      automation?.created_by !== input.userId ||
      (shared === undefined && automation.updated_by != null && automation.updated_by !== input.userId)
    ))
    const sentMail = asObject(snapshot.trigger_context).onboarding_sent_emails === true
    const standard = foreign && event && sentMail && (await import('../WorkflowBuilderService'))
      .isBuiltInMailWorkflow(input.compiledNodes, entry)
    const sharedWorkflow = snapshot.shared_workflow === true || (foreign && !standard)
    const guest = await guestOfAccount(this.db, input.tenantId, automation?.updated_by ?? null)
    return runWithDatabaseTenantContext(
      { ...getDatabaseTenantContext(), sharedWorkflow, login: { userId: input.userId, guest, ended: true } },
      () => this.traverse({ ...input, sentMail }))
  }

  /** Inspect the resolved intent, including tool aliases and coreengine_execute_intent. */
  private async sharedToolPayload(tenantId: string, intent: string, raw: unknown, sentMail: boolean) {
    const payload = asObject(raw)
    const privateRead = () => {
      throw new OperationError('This workflow contains another member’s instructions. Personal reads are unavailable.', 'FORBIDDEN', 403)
    }
    // A nested control command must not install or activate instructions in a personal routine.
    const target = intent === 'automations.import' ? payload.overwrite_automation_id : payload.automation_id
    if (intent.startsWith('automations.') && typeof target === 'string') {
      const personal = await this.db.selectFrom('automation as a')
        .leftJoin('automation_trigger as t', 't.automation_id', 'a.id').select('a.id')
        .where('a.tenant_id', '=', tenantId).where('a.id', '=', target)
        .where(eb => eb.or([eb('a.signoff_user_id', 'is not', null), eb('t.trigger_type', '=', 'schedule')]))
        .executeTakeFirst()
      if (personal) return privateRead()
    }
    if (intent === 'workspace.latest_brief') {
      const domains = payload.domains
      if (Array.isArray(domains) && !domains.includes('tasks')) return privateRead()
      if (Array.isArray(domains) && domains.every(domain => domain === 'tasks')) return raw
      return { ...payload, domains: ['tasks'] }
    }
    if (intent === 'workspace.latest_tasks_and_mails') {
      if (payload.focus === 'mails') return privateRead()
      if (payload.focus === 'tasks') return raw
      return { ...payload, focus: 'tasks' }
    }
    if (intent === 'workspace.latest_emails_and_schedules' || intent === 'calendar.entries_recent' ||
        intent.startsWith('email.thread_')) return privateRead()
    if (intent === 'hat.onboarding_research_stage' &&
        ((payload.stage === 'context' && sentMail) || payload.stage === 'sent_incoming_map' ||
          payload.stage === 'contact_candidate_generate')) return privateRead()
    if (intent.startsWith('proposals.') && typeof payload.proposal_id === 'string') {
      const { proposalSourceAccess } = await import('../ProposalAccess')
      const proposal = await this.db.selectFrom('ai_proposal').select('id')
        .where('tenant_id', '=', tenantId).where('id', '=', payload.proposal_id)
        .where(proposalSourceAccess(null)).executeTakeFirst()
      if (!proposal) return privateRead()
    }
    if (intent === 'chat.message.attach_run') {
      const message = await this.db.selectFrom('chat_messages as m')
        .innerJoin('chat_threads as t', 't.id', 'm.thread_id').select('m.id')
        .where('t.tenant_id', '=', tenantId).where('m.id', '=', String(payload.message_id))
        .where('t.visibility', '=', 'tenant').executeTakeFirst()
      if (!message) return privateRead()
    }
    if (intent === 'chat.message.create') {
      const thread = await this.db.selectFrom('chat_threads').select('id')
        .where('tenant_id', '=', tenantId).where('id', '=', String(payload.thread_id))
        .where('visibility', '=', 'tenant').executeTakeFirst()
      if (!thread || (Array.isArray(payload.upload_draft_ids) && payload.upload_draft_ids.length)) return privateRead()
    }
    const assets = intent === 'chat.message.create' && Array.isArray(payload.asset_ids)
      ? payload.asset_ids : intent === 'boards.records.assets.set' ? [payload.asset_id] : []
    if (assets.length) {
      const { chatFileThreads } = await import('../../db/repositories/asset')
      const { mailAttachmentAssetFlag } = await import('../prepared-metadata/PreparedObjectReadService')
      const ids = [...new Set(assets.map(String))]
      const rows = await this.db.selectFrom('assets as a').select('a.id')
        .where('a.tenant_id', '=', tenantId).where('a.id', 'in', ids).where('a.work_capture_id', 'is', null)
        .where(sql<boolean>`not ${mailAttachmentAssetFlag('a.id', tenantId)}
          and (select count(*) = 0 or bool_or(t.visibility = 'tenant')
            from (${chatFileThreads(sql.ref('a.id'), tenantId)}) source
            left join chat_threads t on t.id = source.thread_id and t.tenant_id = a.tenant_id)`).execute()
      if (rows.length !== ids.length) return privateRead()
    }
    return raw
  }

  private async traverse(input: {
    tenantId: string
    userId: string
    runId: string
    traceId: string
    hatId: string | null
    compiledNodes: Record<string, unknown>
    compilerMeta?: Record<string, unknown>
    entryNodeId?: string
    sentMail?: boolean
    startNodeId: string | null
    state: NodeRunState
    stepOffset: number
    outputCount: number
    autoApproval?: AutoApprovalContext
  }): Promise<{
    step: number
    outputCount: number
    terminalStatus: TraversalStatus
    terminalError: Record<string, unknown> | null
  }> {
    let currentNodeId = input.startNodeId
    let step = input.stepOffset
    let outputCount = input.outputCount
    let terminalStatus: TraversalStatus = 'success'
    let terminalError: Record<string, unknown> | null = null

    // AR18: refuse the whole run before any node executes when the compiled IR carries a node the
    // runtime cannot execute; the per-node branch below stays as defence in depth.
    const unsupportedNodes = this.findUnsupportedNodesBeforeRun(input.compiledNodes)
    if (unsupportedNodes.length > 0) {
      return {
        step,
        outputCount,
        terminalStatus: 'failed',
        terminalError: {
          code: 'WORKFLOW_NODE_UNSUPPORTED',
          message: `Compiled workflow contains node types with no workflow runtime executor (${unsupportedNodes
            .map((node) => `${node.node_id}: ${node.node_type}`)
            .join(', ')}); the run was refused before any node executed.`,
          unsupported_nodes: unsupportedNodes,
        },
      }
    }

    while (currentNodeId && step < WorkflowRuntimeService.MAX_STEPS) {
      step += 1
      const node = asCompiledNode(input.compiledNodes[currentNodeId])
      if (!node.type) {
        terminalStatus = 'failed'
        terminalError = {
          code: 'WORKFLOW_NODE_NOT_FOUND',
          message: `Node "${currentNodeId}" was not found in compiled IR.`,
        }
        break
      }

      await this.emitTrace({
        tenantId: input.tenantId,
        runId: input.runId,
        traceId: input.traceId,
        nodeId: currentNodeId,
        eventType: 'entered',
        payload: {
          step,
          node_type: node.type,
          node_config: node.config || {},
          state_snapshot: {
            vars: input.state.vars,
            last_status: input.state.last_result?.status ?? null,
          },
        },
      })

      let nodeStatus: 'success' | 'skipped' | 'failed' | 'blocked' = 'skipped'
      let actionLogId: string | null = null
      let nodeError: Record<string, unknown> | null = null

      if (node.type === 'tool.call') {
        const intent = extractToolIntent(node.config || {})
        if (!intent) {
          nodeStatus = 'failed'
          nodeError = {
            code: 'WORKFLOW_NODE_INVALID',
            message: `tool.call node "${currentNodeId}" is missing tool_key.`,
          }
          terminalStatus = 'failed'
          terminalError = nodeError
        } else {
          const payloadWithRuntimeContext = injectHatIdIntoIntentPayload(
            intent.intent,
            intent.payload,
            input.hatId
          )
          let coreResult: CoreEngineResult | null = null
          let personalReadsExcluded = false
          try {
            const payload = getDatabaseTenantContext()?.sharedWorkflow
              ? await this.sharedToolPayload(input.tenantId, intent.intent, payloadWithRuntimeContext, input.sentMail === true)
              : payloadWithRuntimeContext
            personalReadsExcluded = payload !== payloadWithRuntimeContext
            coreResult = await this.executeCoreEngineWithTimeout(
              {
                source: 'automation',
                lane: 'execution',
                tenant_id: input.tenantId,
                principal_type: 'human',
                principal_id: input.userId,
                active_hat_id: input.hatId,
                idempotency_key: `workflow:${input.runId}:${step}:${currentNodeId}`,
                raw_intent: {
                  intent: intent.intent,
                  payload,
                },
              },
              {
                traceId: input.traceId,
                authenticatedTenantId: input.tenantId,
              },
              currentNodeId
            )
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            nodeStatus = 'failed'
            nodeError = {
              code: 'WORKFLOW_TOOL_EXECUTION_EXCEPTION',
              message,
              node_id: currentNodeId,
            }
            terminalStatus = 'failed'
            terminalError = nodeError
          }

          if (coreResult) {
            input.state.last_result = coreResult
            actionLogId = coreResult.action_log_id

            if (coreResult.status === 'needs_input') {
              const noopNeedsInput =
                coreResult.execution?.status === 'noop' &&
                Number(coreResult.execution?.mutation_count || 0) === 0
              if (noopNeedsInput) {
                // No executable mutation was produced for this node; treat as a deterministic no-op.
                nodeStatus = 'success'
                outputCount += 1
              } else {
                const autoApproveEnabled = Boolean(input.autoApproval?.enabled && actionLogId)
                if (autoApproveEnabled) {
                  try {
                    const { actionApprovalService } = await import('../ActionApprovalService')
                    const autoApproval = await actionApprovalService.approveAction({
                      tenantId: input.tenantId,
                      userId: input.userId,
                      actionLogId: String(actionLogId),
                      comment:
                        input.autoApproval?.reason ||
                        'System-generated workflow run pre-approved in trigger context.',
                      executionMode: 'execute_now',
                    })
                    const approvedResult = autoApproval.result || null
                    input.state.last_result = approvedResult
                    if (
                      !approvedResult ||
                      approvedResult.status === 'failed' ||
                      approvedResult.status === 'denied'
                    ) {
                      nodeStatus = 'failed'
                      terminalStatus = 'failed'
                      terminalError = {
                        code: 'WORKFLOW_AUTO_APPROVAL_FAILED',
                        message:
                          approvedResult?.errors?.[0]?.message || 'Auto-approval execution failed.',
                        blocker_action_log_id: actionLogId,
                        node_id: currentNodeId,
                      }
                    } else {
                      nodeStatus = 'success'
                      outputCount += 1
                    }
                  } catch (error) {
                    const message = error instanceof Error ? error.message : String(error)
                    // Some no-op intents return needs_input with an action log that has no executable mutation.
                    // In that case auto-approval should not fail the workflow run.
                    if (message.toLowerCase().includes('no executable intent')) {
                      nodeStatus = 'success'
                      outputCount += 1
                    } else {
                      nodeStatus = 'failed'
                      terminalStatus = 'failed'
                      terminalError = {
                        code: 'WORKFLOW_AUTO_APPROVAL_EXCEPTION',
                        message,
                        blocker_action_log_id: actionLogId,
                        node_id: currentNodeId,
                      }
                    }
                  }
                } else {
                  nodeStatus = 'blocked'
                  terminalStatus = 'blocked'
                  terminalError = {
                    code: 'WORKFLOW_BLOCKED_NEEDS_INPUT',
                    message: 'Workflow paused and requires approval/input.',
                    blocker_action_log_id: actionLogId,
                    node_id: currentNodeId,
                  }
                }
              }
            } else if (coreResult.status === 'failed' || coreResult.status === 'denied') {
              nodeStatus = 'failed'
              terminalStatus = 'failed'
              terminalError = {
                code: 'WORKFLOW_TOOL_EXECUTION_FAILED',
                message: coreResult.errors[0]?.message || 'Workflow tool execution failed.',
                node_id: currentNodeId,
                action_log_id: actionLogId,
                core_status: coreResult.status,
              }
            } else {
              nodeStatus = 'success'
              outputCount += 1
            }
          }

          await this.db
            .insertInto('automation_run_item')
            .values({
              id: crypto.randomUUID(),
              automation_run_id: input.runId,
              entity_type: 'workflow_node',
              entity_id: currentNodeId,
              approval_blocked_by_action_log_id: nodeStatus === 'blocked' ? actionLogId : null,
              action_results: {
                node_type: node.type,
                core_result_status: coreResult?.status || 'failed',
                ...(personalReadsExcluded ? { personal_reads_excluded: true } : {}),
                action_log_id: actionLogId,
                core_execution: coreResult?.execution || { status: 'error', mutation_count: 0 },
                auto_approval:
                  coreResult?.status === 'needs_input' && input.autoApproval?.enabled
                    ? {
                        enabled: true,
                        reason:
                          input.autoApproval.reason ||
                          'System-generated workflow run pre-approved in trigger context.',
                      }
                    : null,
              } as any,
              status: nodeStatus,
              error: nodeError as any,
              created_at: new Date(),
            })
            .execute()
        }
      } else if (node.type === 'agent.run') {
        nodeError = await this.startAgentRunNode({
          tenantId: input.tenantId,
          runId: input.runId,
          traceId: input.traceId,
          nodeId: currentNodeId,
          nodeConfig: node.config || {},
        })
        if (nodeError) {
          nodeStatus = 'failed'
          terminalStatus = 'failed'
          terminalError = nodeError
        } else {
          nodeStatus = 'success'
          terminalStatus = 'waiting'
        }
      } else if (node.type === 'ai.decide_to_proposal') {
        try {
          const result = await this.executeAiDecideNode({
            tenantId: input.tenantId,
            runId: input.runId,
            nodeId: currentNodeId,
            nodeConfig: node.config || {},
            runtimeHatId: input.hatId,
          })
          nodeStatus = 'success'
          outputCount += 1
          await this.db
            .insertInto('automation_run_item')
            .values({
              id: crypto.randomUUID(),
              automation_run_id: input.runId,
              entity_type: 'workflow_node',
              entity_id: currentNodeId,
              approval_blocked_by_action_log_id: null,
              action_results: {
                node_type: node.type,
                proposal_id: result.proposalId,
              } as any,
              status: nodeStatus,
              error: null,
              created_at: new Date(),
            })
            .execute()
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          nodeStatus = 'failed'
          nodeError = {
            code: 'WORKFLOW_AI_DECIDE_FAILED',
            message,
            node_id: currentNodeId,
          }
          terminalStatus = 'failed'
          terminalError = nodeError
          await this.db
            .insertInto('automation_run_item')
            .values({
              id: crypto.randomUUID(),
              automation_run_id: input.runId,
              entity_type: 'workflow_node',
              entity_id: currentNodeId,
              approval_blocked_by_action_log_id: null,
              action_results: {
                node_type: node.type,
              } as any,
              status: nodeStatus,
              error: nodeError as any,
              created_at: new Date(),
            })
            .execute()
        }
      } else {
        const outcome = nonExecutedNodeOutcome(node.type, currentNodeId)
        if (outcome.status === 'failed') {
          nodeStatus = 'failed'
          nodeError = outcome.error
          terminalStatus = 'failed'
          terminalError = outcome.error
        }
        await this.db
          .insertInto('automation_run_item')
          .values({
            id: crypto.randomUUID(),
            automation_run_id: input.runId,
            entity_type: 'workflow_node',
            entity_id: currentNodeId,
            approval_blocked_by_action_log_id: null,
            action_results: {
              node_type: node.type,
              note: outcome.note,
            } as any,
            status: outcome.status,
            error: outcome.error as any,
            created_at: new Date(),
          })
          .execute()
      }

      await this.emitTrace({
        tenantId: input.tenantId,
        runId: input.runId,
        traceId: input.traceId,
        nodeId: currentNodeId,
        eventType: 'exited',
        payload: {
          step,
          node_type: node.type,
          status: nodeStatus,
          action_log_id: actionLogId,
          error: nodeError,
        },
      })

      if (terminalStatus !== 'success') {
        break
      }

      currentNodeId = resolveNextNode(node, input.state)
    }

    if (step >= WorkflowRuntimeService.MAX_STEPS && terminalStatus === 'success') {
      terminalStatus = 'failed'
      terminalError = {
        code: 'WORKFLOW_RUNTIME_GUARD',
        message: `Workflow exceeded max steps (${WorkflowRuntimeService.MAX_STEPS}).`,
      }
    }

    return {
      step,
      outputCount,
      terminalStatus,
      terminalError,
    }
  }

  async runWorkflow(input: {
    tenantId: string
    automationId: string
    userId: string
    dry_run_override?: boolean
  }) {
    const context = await this.getCompiledContext({
      tenantId: input.tenantId,
      automationId: input.automationId,
    })
    const traceId = crypto.randomUUID()
    const run = await this.insertRun({
      tenantId: input.tenantId,
      automationId: input.automationId,
      userId: input.userId,
      traceId,
      status: 'running',
      graphHash: context.graphHash,
      compiledHash: context.compiledHash,
      hatId: context.hatId,
      effectiveConfigHash: context.effectiveConfigHash,
      source: 'workflow_runtime',
      dryRunOverride: input.dry_run_override,
    })

    const state: NodeRunState = { vars: {}, last_result: null }
    const traversal = await this.continueTraversal({
      tenantId: input.tenantId,
      userId: input.userId,
      runId: run.id,
      traceId,
      hatId: context.hatId,
      compiledNodes: context.compiledNodes,
      compilerMeta: context.compilerMeta,
      startNodeId: context.entryNodeId,
      state,
      stepOffset: 0,
      outputCount: 0,
      autoApproval: { enabled: false, reason: null },
    })

    if (traversal.terminalStatus === 'waiting') {
      return { run, preflight: await automationService.getPreflight(input.tenantId, input.automationId) }
    }

    const finalRun = await this.finalizeRun({
      runId: run.id,
      status: traversal.terminalStatus,
      step: traversal.step,
      outputCount: traversal.outputCount,
      error: traversal.terminalError,
    })
    await this.persistRunResultSnapshot({ tenantId: input.tenantId, runId: finalRun.id })

    const preflight = await automationService.getPreflight(input.tenantId, input.automationId)
    return {
      run: finalRun,
      preflight,
    }
  }

  async enqueueWorkflowRun(input: {
    tenantId: string
    automationId: string
    userId: string
    dry_run_override?: boolean
    trigger?: 'manual' | 'schedule' | 'event' | 'resume'
    trigger_context?: Record<string, unknown>
  }): Promise<{
    run: any
    preflight: AutomationPreflightResult
    queued: boolean
    fallback?: 'inline_no_redis' | 'detached_no_redis'
  }> {
    const context = await this.getCompiledContext({
      tenantId: input.tenantId,
      automationId: input.automationId,
    })
    const traceId = crypto.randomUUID()
    const run = await this.insertRun({
      tenantId: input.tenantId,
      automationId: input.automationId,
      userId: input.userId,
      traceId,
      status: 'queued',
      graphHash: context.graphHash,
      compiledHash: context.compiledHash,
      hatId: context.hatId,
      effectiveConfigHash: context.effectiveConfigHash,
      source:
        input.trigger === 'event' && input.trigger_context?.trigger_type === 'page'
          ? 'workflow_page_trigger'
          : 'workflow_runtime_queue',
      dryRunOverride: input.dry_run_override,
      trigger: input.trigger || 'manual',
      triggerContext: input.trigger_context,
    })
    const preflight = await automationService.getPreflight(input.tenantId, input.automationId)
    if (run.status !== 'queued') return { run, preflight, queued: false }

    const queue = getWorkflowRunQueue()
    try {
      await queue.add(
        'workflow-run',
        {
          tenant_id: input.tenantId,
          run_id: run.id,
          automation_id: input.automationId,
          user_id: input.userId,
          trigger: input.trigger || 'manual',
        },
        {
          jobId: run.id,
          attempts: 3,
          removeOnComplete: 1000,
          removeOnFail: failedJobRetention(),
        }
      )
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (!message.toLowerCase().includes('job') || !message.toLowerCase().includes('exists')) {
        if (!this.isRedisUnavailableError(error)) {
          throw error
        }
        // Redis unavailable fallback: run asynchronously in-process so API can return immediately.
        // This preserves near-real-time polling UX in Builder even when Redis queue is down.
        setTimeout(() => {
          this.processQueuedRun({
            tenantId: input.tenantId,
            runId: run.id,
            userId: input.userId,
          }).catch((fallbackError) => {
            const fallbackMessage =
              fallbackError instanceof Error ? fallbackError.message : String(fallbackError)
            console.error(
              `[WorkflowRuntimeService] detached_no_redis run failed: run_id=${run.id} automation_id=${input.automationId} error=${fallbackMessage}`
            )
          })
        }, 0)
        return {
          run,
          preflight,
          queued: true,
          fallback: 'detached_no_redis',
        }
      }
    }

    return { run, preflight, queued: true }
  }

  async processQueuedRun(input: { tenantId: string; runId: string; userId?: string }) {
    const run = await this.db
      .selectFrom('automation_run')
      .selectAll()
      .where('tenant_id', '=', input.tenantId)
      .where('id', '=', input.runId)
      .executeTakeFirst()

    if (!run) {
      throw new OperationError('Workflow run not found', 'NOT_FOUND', 404)
    }

    const preflight = await automationService.getPreflight(input.tenantId, run.automation_id)
    if (run.status !== 'queued') {
      return {
        run,
        preflight,
        processed: false,
        reason: `run_status_${run.status}`,
      }
    }

    const context = await this.getCompiledContext({
      tenantId: input.tenantId,
      automationId: run.automation_id,
    })
    const resumed = await this.db
      .updateTable('automation_run')
      .set({
        status: 'running',
        error: null,
        finished_at: null,
      })
      .where('id', '=', run.id)
      .where('status', '=', 'queued')
      .returningAll()
      .executeTakeFirst()

    if (!resumed) {
      const latest = await this.db
        .selectFrom('automation_run')
        .selectAll()
        .where('id', '=', run.id)
        .executeTakeFirstOrThrow()
      return {
        run: latest,
        preflight,
        processed: false,
        reason: 'run_already_started',
      }
    }

    const userId = input.userId || resumed.user_id
    if (!userId) {
      const failedRun = await this.finalizeRun({
        runId: resumed.id,
        status: 'failed',
        step: resumed.input_count || 0,
        outputCount: resumed.output_count || 0,
        error: {
          code: 'WORKFLOW_RUN_USER_REQUIRED',
          message: 'Queued workflow run is missing user_id.',
        },
      })
      return {
        run: failedRun,
        preflight,
        processed: false,
        reason: 'missing_user_id',
      }
    }

    const runInputs = asObject(run.inputs_snapshot)
    const triggerContext = asObject(runInputs.trigger_context)
    const autoApprovalEnabled =
      triggerContext.system_generated === true && triggerContext.pre_approved === true
    const autoApprovalReason =
      typeof triggerContext.pre_approved_reason === 'string'
        ? triggerContext.pre_approved_reason
        : null

    try {
      const traversal = await this.continueTraversal({
        tenantId: input.tenantId,
        userId,
        runId: resumed.id,
        traceId: resumed.trace_id,
        hatId: resumed.hat_id ?? context.hatId,
        compiledNodes: context.compiledNodes,
        compilerMeta: context.compilerMeta,
        startNodeId: context.entryNodeId,
        state: { vars: {}, last_result: null },
        stepOffset: 0,
        outputCount: 0,
        autoApproval: { enabled: autoApprovalEnabled, reason: autoApprovalReason },
      })

      if (traversal.terminalStatus === 'waiting') {
        return { run: resumed, preflight, processed: true, reason: 'waiting_for_agent_run' }
      }

      const finalRun = await this.finalizeRun({
        runId: resumed.id,
        status: traversal.terminalStatus,
        step: traversal.step,
        outputCount: traversal.outputCount,
        error: traversal.terminalError,
      })
      await this.persistRunResultSnapshot({ tenantId: input.tenantId, runId: finalRun.id })
      return {
        run: finalRun,
        preflight,
        processed: true,
        reason: 'completed',
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const failedRun = await this.finalizeRun({
        runId: resumed.id,
        status: 'failed',
        step: resumed.input_count || 0,
        outputCount: resumed.output_count || 0,
        error: {
          code: 'WORKFLOW_RUN_EXCEPTION',
          message,
        },
      })
      await this.persistRunResultSnapshot({ tenantId: input.tenantId, runId: failedRun.id })
      return {
        run: failedRun,
        preflight,
        processed: true,
        reason: 'failed_exception',
      }
    }
  }

  async resumeBlockedRunFromApproval(input: {
    tenantId: string
    userId: string
    actionLogId: string
    approvalResult?: CoreEngineResult | null
  }): Promise<{ resumed: boolean; reason?: string; run_id?: string; run_status?: string }> {
    const blocked = await this.db
      .selectFrom('automation_run_item as item')
      .innerJoin('automation_run as run', 'run.id', 'item.automation_run_id')
      .select([
        'item.id as item_id',
        'item.entity_id as node_id',
        'item.action_results as action_results',
        'run.id as run_id',
        'run.status as run_status',
        'run.trace_id as trace_id',
        'run.hat_id as hat_id',
        'run.automation_id as automation_id',
      ])
      .where('run.tenant_id', '=', input.tenantId)
      .where('item.approval_blocked_by_action_log_id', '=', input.actionLogId)
      .orderBy('item.created_at', 'desc')
      .executeTakeFirst()

    if (!blocked) {
      return { resumed: false, reason: 'no_blocked_run_item' }
    }
    if (blocked.run_status !== 'blocked') {
      return { resumed: false, reason: 'run_not_blocked', run_id: blocked.run_id }
    }

    const compiledRow = await this.db
      .selectFrom('automation_compiled')
      .select(['compiled_ir', 'compiler_meta'])
      .where('automation_id', '=', blocked.automation_id)
      .executeTakeFirst()
    if (!compiledRow?.compiled_ir) {
      throw new OperationError(
        'Compiled workflow IR not found for blocked workflow resume.',
        'WORKFLOW_COMPILED_IR_MISSING',
        400
      )
    }

    const { compiledNodes, entryNodeId } = this.parseCompiledIr(compiledRow.compiled_ir)
    const blockedNode = asCompiledNode(compiledNodes[blocked.node_id])
    if (!blockedNode.type) {
      throw new OperationError(
        `Blocked node "${blocked.node_id}" was not found in compiled IR.`,
        'WORKFLOW_NODE_NOT_FOUND',
        400
      )
    }

    const resumedRun = await this.db
      .updateTable('automation_run')
      .set({
        status: 'running',
        finished_at: null,
        error: null,
      })
      .where('id', '=', blocked.run_id)
      .where('status', '=', 'blocked')
      .returning(['id', 'trace_id', 'hat_id'])
      .executeTakeFirst()

    if (!resumedRun) {
      return { resumed: false, reason: 'run_already_resumed', run_id: blocked.run_id }
    }

    const priorActionResults = asObject(blocked.action_results)
    await this.db
      .updateTable('automation_run_item')
      .set({
        status: 'success',
        error: null,
        action_results: {
          ...priorActionResults,
          approval_resumed: true,
          approval_action_log_id: input.actionLogId,
          approval_resumed_at: new Date().toISOString(),
        } as any,
      })
      .where('id', '=', blocked.item_id)
      .execute()

    await this.emitTrace({
      tenantId: input.tenantId,
      runId: blocked.run_id,
      traceId: blocked.trace_id,
      nodeId: blocked.node_id,
      eventType: 'resumed',
      payload: {
        action_log_id: input.actionLogId,
      },
    })

    const nextNodeId = resolveNextNode(blockedNode, {
      vars: {},
      last_result: input.approvalResult || null,
    })

    const metrics = await this.db
      .selectFrom('automation_run_item')
      .select((eb) => [
        eb.fn.countAll<string>().as('input_count'),
        eb.fn.count<string>('id').filterWhere('status', '=', 'success').as('output_count'),
      ])
      .where('automation_run_id', '=', blocked.run_id)
      .executeTakeFirstOrThrow()

    let finalStatus: 'success' | 'failed' | 'blocked' = 'success'
    let finalError: Record<string, unknown> | null = null
    let inputCount = Number(metrics.input_count ?? 0)
    let outputCount = Number(metrics.output_count ?? 0)

    if (nextNodeId) {
      const traversal = await this.continueTraversal({
        tenantId: input.tenantId,
        userId: input.userId,
        runId: blocked.run_id,
        traceId: blocked.trace_id,
        hatId: blocked.hat_id,
        compiledNodes,
        compilerMeta: asObject(compiledRow.compiler_meta),
        entryNodeId,
        startNodeId: nextNodeId,
        state: { vars: {}, last_result: input.approvalResult || null },
        stepOffset: inputCount,
        outputCount,
        autoApproval: { enabled: false, reason: null },
      })
      if (traversal.terminalStatus === 'waiting') {
        return { resumed: true, run_id: blocked.run_id, run_status: 'running' }
      }
      finalStatus = traversal.terminalStatus
      finalError = traversal.terminalError
      inputCount = traversal.step
      outputCount = traversal.outputCount
    }

    const finalRun = await this.db
      .updateTable('automation_run')
      .set({
        status: finalStatus,
        finished_at: new Date(),
        input_count: inputCount,
        output_count: outputCount,
        error: finalError as any,
      })
      .where('id', '=', blocked.run_id)
      .returning(['id', 'status'])
      .executeTakeFirstOrThrow()

    await this.persistRunResultSnapshot({ tenantId: input.tenantId, runId: finalRun.id })

    return {
      resumed: true,
      run_id: finalRun.id,
      run_status: finalRun.status,
    }
  }
}

export const workflowRuntimeService = new WorkflowRuntimeService()
