import { bridgeProbeElapsedMs, logBridgeBootstrapStage } from '../../../../config/bridge-bootstrap-probe'
import { taskOpenToAi } from '../../../../db/repositories/objectRef'
import { agentSessionScope, listTaskContextRunsPage } from '../../../../db/repositories/agentSession'
import { loadAgentRow } from '../shared/agentRow'
import { loadLatestSessionRow } from '../shared/sessionRow'
import { loadCanonicalPromptContext, type CanonicalPromptContext } from '../../promptContext'
import type { RunOwnerPrompt } from '../../sharedVoice'
import { describeResearchProbe } from '../../tools/contracts/availability'
import { sql, type Kysely } from 'kysely'
import { getDatabase, type Database } from '../../../../config/database'
import { searchService } from '../../../../services/SearchService'
import type { AgentLoopVersionId } from '../../../types'
import type { CanonicalAgentToolSurfaceCapabilities } from '../../tools'
import type { CanonicalAgentVerifiedFact } from '../../../../toolbroker/harness/CanonicalAgentContextBuilder'
import { getMemoryFirewallReadiness } from '../../../../toolbroker/runtime'
import { createAtomicUnitProductionRollout } from '../../../../services/atomic-units/AtomicUnitProductionRollout'
import { loadCanonicalAgentAtomicContextReadGates } from '../../tools'
import { resolveAgentRuntimeSchemaReadiness } from '../../runtime/schemaReadiness'
import {
  resolveCanonicalAgentLoopPrincipal,
  resolveCanonicalAgentRunPrincipal,
  resolveTaskRunTriggerActor,
  type CanonicalAgentRunPrincipal,
} from '../runPrincipal'
import {
  PRINCIPAL_MAIL_REFUSAL_FOREIGN_CONTENT,
  PRINCIPAL_MAIL_REFUSAL_NO_PRINCIPAL,
  PRINCIPAL_MAIL_REFUSAL_NOT_TASK_OWNER,
} from '../../tools/executor/principalMailExposure'
import {
  foreignTaskHumanAuthors,
  loadTaskHumanAuthors,
  type TaskHumanAuthor,
} from '../taskHumanAuthors'
import {
  attachArtifactRefViewsToResults,
  type TaskArtifactRefPresentation,
} from '../../../../services/taskArtifactBridge'
import { getEffectivePolicyForPrincipal } from '../../../../coreengine/registry/teamRegistry'
import {
  loadCoreEngineDelegationContextProjection,
  type CoreEngineDelegationContextProjection,
} from '../../../../coreengine/workGatesPersistencePorts'

import { loadTaskAttachments, type CanonicalAgentTaskAttachments } from './attachments'

export interface CanonicalAgentContextLoadInput {
  tenantId: string
  taskId: string
  /** Trusted own-run continuation pins the already fenced session, never model input. */
  sessionId?: string
  agentId?: string | null
  versionId?: AgentLoopVersionId | null
  requestedByUserId?: string | null
  /**
   * Auth id of the human the server recorded as starting this run (heartbeat dispatcher). `null`
   * means it recorded that no single human did; `undefined` means nothing was recorded.
   */
  triggerActorUserId?: string | null
}

export interface CanonicalAgentCurrentInteractionRow {
  /** `user_profiles.id` — a profile id, never an acting user. */
  id: string
  /**
   * `user_profiles.user_id` — the auth id the run acts as. Optional only because older fixtures
   * build this row by hand; every loader selects it. See `../runPrincipal.ts`.
   */
  user_id?: string | null
  display_name: string | null
  full_name: string | null
  email: string | null
}

export interface CanonicalAgentAgentRow {
  id: string
  tenant_id: string
  name: string
  agent_key: string
  display_name: string
  role: string | null
  role_name: string | null
  department: string | null
  prompt_fragment: string | null
  personality_profile_id?: string | null
  policy_id: string | null
  /** Active hat used by the canonical registry policy-assignment resolver when present. */
  hat_id?: string | null
  status: string
  avatar_url: string | null
  created_at: Date
  updated_at: Date
}

export interface CanonicalAgentAvailableAgentRow {
  id: string
  tenant_id: string
  name: string
  agent_key: string
  display_name: string
  role: string | null
  role_name: string | null
  department: string | null
  status: string
  avatar_url: string | null
  updated_at: Date
}

export interface CanonicalAgentTaskslabPolicyRow {
  id: string
  tenant_id: string
  agent_id: string
  name: string
  enabled: boolean
  role_mode: string
  autonomy_level: string
  readiness_rules_json: unknown
  followup_rules_json: unknown
  collaboration_rules_json: unknown
  action_rules_json: unknown
  prompt_overlay: string | null
  created_at: Date
  updated_at: Date
}

export interface CanonicalAgentActorFields {
  profile_display_name: string | null
  profile_full_name: string | null
  profile_email: string | null
  profile_avatar_url: string | null
  agent_name: string | null
  agent_display_name: string | null
  agent_role: string | null
  agent_role_name: string | null
  agent_avatar_url: string | null
  override_avatar_url: string | null
}

export interface CanonicalAgentTaskRow {
  id: string
  parent_task_id: string | null
  contact_id: string | null
  company_id: string | null
  board_id: string | null
  goal_id: string | null
  project_id: string | null
  initiative_id: string | null
  hat_id: string
  agent_loop_version: string
  assignee_user_profile_id: string | null
  assigned_agent_id: string | null
  created_by_user_profile_id: string | null
  created_by_agent_id: string | null
  origin_proposal_id: string | null
  title: string
  description: string | null
  status: string
  control_state: string
  due_date: Date | null
  priority: string
  completed_at: Date | null
  tenant_id: string
  created_at: Date
  updated_at: Date
  /** Exact DB timestamp for TaskService OCC and WorkGate version pins. */
  updated_at_exact?: string
  deleted_at: Date | null
  created_by_profile_display_name: string | null
  created_by_profile_full_name: string | null
  created_by_profile_email: string | null
  created_by_profile_avatar_url: string | null
  created_by_agent_name: string | null
  created_by_agent_display_name: string | null
  created_by_agent_role: string | null
  created_by_agent_role_name: string | null
  created_by_agent_avatar_url: string | null
  created_by_override_avatar_url: string | null
  assignee_profile_display_name: string | null
  assignee_profile_full_name: string | null
  assignee_profile_email: string | null
  assignee_profile_avatar_url: string | null
  assignee_agent_name: string | null
  assignee_agent_display_name: string | null
  assignee_agent_role: string | null
  assignee_agent_role_name: string | null
  assignee_agent_avatar_url: string | null
  assignee_override_avatar_url: string | null
}

export interface CanonicalAgentChildTaskRow {
  id: string
  parent_task_id: string | null
  title: string
  description: string | null
  status: string
  control_state: string
  priority: string
  board_id: string | null
  goal_id: string | null
  project_id: string | null
  initiative_id: string | null
  hat_id: string
  agent_loop_version: string
  assignee_user_profile_id: string | null
  assigned_agent_id: string | null
  due_date: Date | null
  completed_at: Date | null
  created_at: Date
  updated_at: Date
  updated_at_exact?: string
  assignee_profile_display_name: string | null
  assignee_profile_full_name: string | null
  assignee_profile_email: string | null
  assignee_agent_name: string | null
  assignee_agent_display_name: string | null
  assignee_agent_role: string | null
  assignee_agent_role_name: string | null
}

export interface CanonicalAgentSubtaskRow {
  id: string
  task_id: string
  tenant_id: string
  title: string
  completed: boolean
  status: string
  control_state: string
  blocked_reason: string | null
  sort_order: number
  assignee_user_profile_id: string | null
  due_date: Date | null
  started_at: Date | null
  completed_at: Date | null
  created_at: Date
  updated_at: Date
  assignee_profile_display_name: string | null
  assignee_profile_full_name: string | null
  assignee_profile_email: string | null
  assignee_profile_avatar_url: string | null
}

export interface CanonicalAgentCommentMentionRow {
  id: string
  task_comment_id: string
  mentioned_user_profile_id: string | null
  mentioned_agent_id: string | null
  profile_display_name: string | null
  profile_full_name: string | null
  profile_email: string | null
  profile_avatar_url: string | null
  agent_name: string | null
  agent_display_name: string | null
  agent_role: string | null
  agent_role_name: string | null
  agent_avatar_url: string | null
  override_avatar_url: string | null
  created_at: Date
}

export interface CanonicalAgentCommentRow {
  id: string
  task_id: string
  tenant_id: string
  parent_comment_id: string | null
  body: string
  author_user_profile_id: string | null
  author_agent_id: string | null
  created_at: Date
  updated_at: Date
  profile_display_name: string | null
  profile_full_name: string | null
  profile_email: string | null
  profile_avatar_url: string | null
  agent_name: string | null
  agent_display_name: string | null
  agent_role: string | null
  agent_role_name: string | null
  agent_avatar_url: string | null
  override_avatar_url: string | null
  mentions: CanonicalAgentCommentMentionRow[]
}

export interface CanonicalAgentHistoryRow {
  id: string
  activity_id: string
  table_name: string
  record_pk: string
  op: 'I' | 'U' | 'D'
  patch: Record<string, unknown>
  before: Record<string, unknown> | null
  after: Record<string, unknown> | null
  changed_fields: string[]
  action: string
  actor_type: string
  created_at: Date
  profile_display_name: string | null
  profile_full_name: string | null
  profile_email: string | null
  profile_avatar_url: string | null
  agent_name: string | null
  agent_display_name: string | null
  agent_role: string | null
  agent_role_name: string | null
  agent_avatar_url: string | null
  override_avatar_url: string | null
  subtask_title: string | null
}

export interface CanonicalAgentResultRow {
  id: string
  task_id: string
  subtask_id: string | null
  tenant_id: string
  result_type: string
  title: string
  content: string | null
  content_json: unknown | null
  metadata_json: unknown
  status: 'draft' | 'final' | 'superseded'
  created_by_user_profile_id: string | null
  created_by_agent_id: string | null
  agent_session_id: string | null
  agent_session_run_id: string | null
  agent_session_step_id: string | null
  created_at: Date
  updated_at: Date
  deleted_at: Date | null
  created_by_profile_display_name: string | null
  created_by_profile_full_name: string | null
  created_by_profile_email: string | null
  created_by_profile_avatar_url: string | null
  created_by_agent_name: string | null
  created_by_agent_display_name: string | null
  created_by_agent_role: string | null
  created_by_agent_role_name: string | null
  created_by_agent_avatar_url: string | null
  created_by_override_avatar_url: string | null
  /** PPW-301 human-readable projection for `result_type: 'artifact_ref'` rows: the resolver's
      title + revision, lifted at load time so the prompt never shows a bare uuid payload.
      Absent for every other result_type; `availability: 'unavailable'` marks a reference that
      could not be read with this run's owner authority — neutral, without an existence leak. */
  artifact_ref_view?: TaskArtifactRefPresentation
}

export interface CanonicalAgentAgentSessionRow {
  id: string
  tenant_id: string
  session_type: string
  source_entity_type: string
  source_entity_id: string
  agent_id: string
  agent_loop_version: string
  policy_id: string | null
  model_id: string | null
  status: string
  decision_state: string | null
  awaiting_input: boolean
  last_prompt_hash: string | null
  last_action_log_id: string | null
  next_recheck_at: Date | null
  lock_status: 'idle' | 'processing' | 'yielding'
  session_version: number
  active_run_id: string | null
  lock_acquired_at: Date | null
  lock_expires_at: Date | null
  last_task_snapshot_hash: string | null
  last_task_snapshot_at: Date | null
  cumulative_prompt_tokens: number
  cumulative_completion_tokens: number
  compaction_generation: number
  last_compacted_at: Date | null
  failure_fingerprint: string | null
  consecutive_failures: number
  last_forced_yield_reason: string | null
  active_tool_scope_hash: string | null
  focus_subtask_id: string | null
  focus_subtask_title: string | null
  created_at: Date
  updated_at: Date
  agent_name: string | null
  agent_display_name: string | null
  agent_role: string | null
  agent_role_name: string | null
  agent_avatar_url: string | null
}

export interface CanonicalAgentAgentSessionRunRow {
  id: string
  session_id: string
  tenant_id: string
  run_type: string
  execution_mode: string
  agent_loop_version: string
  decision_state_before: string | null
  decision_state_after: string | null
  stop_reason: string | null
  prompt_hash: string | null
  policy_id: string | null
  model_id: string | null
  tool_scope_hash: string | null
  action_log_id: string | null
  cumulative_prompt_tokens: number
  cumulative_completion_tokens: number
  executed_action_count: number
  error_json: unknown
  started_at: Date
  finished_at: Date | null
  created_at: Date
  updated_at: Date
}

export interface CanonicalAgentAgentSessionAskRow {
  id: string
  session_id: string
  tenant_id: string
  tool_call_id: string
  resume_token: string
  resume_payload: unknown
  surface_type: string
  surface_ref: unknown
  status: string
  created_at: Date
  resolved_at: Date | null
}

export interface CanonicalAgentAgentSessionContextBlockRow {
  id: string
  session_id: string
  tenant_id: string
  block_type: string
  generation: number
  content: string
  metadata: unknown
  created_at: Date
}

export interface CanonicalAgentAgentSessionStepRow {
  id: string
  session_id: string
  run_id: string
  tenant_id: string
  step_index: number
  tool_call_id: string
  tool_key: string
  handler_kind: string
  input_json: unknown
  normalized_input_json: unknown
  result_json: unknown
  result_status: string
  latency_ms: number | null
  action_log_id: string | null
  error_json: unknown
  created_at: Date
  token_usage_input: number | null
  token_usage_output: number | null
}

export interface CanonicalAgentContextBundle {
  /** Prepared before rendering, then bound to this Task run by admission. */
  run_owner_prompt?: RunOwnerPrompt
  memory_context?: Record<string, unknown>
  prompt_context?: CanonicalPromptContext
  agent: CanonicalAgentAgentRow | null
  availableAgents: CanonicalAgentAvailableAgentRow[]
  policy: CanonicalAgentTaskslabPolicyRow | null
  /** Canonical ai_policy authority for session/run fencing; distinct from the Taskslab policy above. */
  effectiveAiPolicy?: { id: string; source: 'assignment' | 'agent' | 'default' } | null
  task: CanonicalAgentTaskRow
  /** Authorized canonical delegation DOD and current review projection, when applicable. */
  delegationWorkGateContext?: CoreEngineDelegationContextProjection
  currentInteraction: CanonicalAgentCurrentInteractionRow | null
  /**
   * Identified requester or creator. Only resolveCanonicalAgentLoopPrincipal grants acting authority.
   * Declared only by a loader that owns a principal
   * rule; absent means "the requester, if any". `currentInteraction` is display, not authority.
   */
  principal?: CanonicalAgentRunPrincipal | null
  /** Why this run cannot act as the identified person. */
  principalRefusal?: string | null
  /**
   * Why mail readers are refused although there may be a principal: no principal, or another
   * human wrote content into the task. Re-checked by the loop before every mail read.
   */
  mailAccessRefusal?: string | null
  /** True when the bounded author scan omitted older audit history. */
  historyAuthorshipBounded?: boolean
  childTasks: CanonicalAgentChildTaskRow[]
  subtasks: CanonicalAgentSubtaskRow[]
  comments: CanonicalAgentCommentRow[]
  history: CanonicalAgentHistoryRow[]
  results: CanonicalAgentResultRow[]
  /** The Task's files as the run's acting person may see them (`./attachments.ts`). */
  attachments?: CanonicalAgentTaskAttachments
  latestSession: CanonicalAgentAgentSessionRow | null
  sessionRuns: CanonicalAgentAgentSessionRunRow[]
  sessionAsks: CanonicalAgentAgentSessionAskRow[]
  sessionContextBlocks: CanonicalAgentAgentSessionContextBlockRow[]
  loadedAt: Date
  tenantId: string
  taskId: string
  agentId: string | null
  versionId: AgentLoopVersionId | null
  thread?: unknown
  messages?: unknown
  transcript_messages?: Array<{ role: 'user' | 'assistant' | 'system'; content: string }>
  transcript_compaction_sources?: Array<{
    message_index: number
    source_identity: string
    origin:
      | 'persisted_chat_message'
      | 'persisted_tool_call'
      | 'persisted_tool_result'
      | 'persisted_compaction_summary'
      | 'persisted_runtime_context'
      | 'runtime_transcript'
  }>
  verified_facts_bundle?: CanonicalAgentVerifiedFact[]
  pending_user_message_ids?: string[]
  chat_capabilities?: {
    chore_create_ready: boolean
  }
  tool_capabilities?: CanonicalAgentToolSurfaceCapabilities
  chore?: unknown
}


async function loadTaskRow(
  db: Kysely<Database>,
  tenantId: string,
  taskId: string
): Promise<CanonicalAgentTaskRow> {
  const row = await db
    .selectFrom('task as task')
    .leftJoin(
      'user_profiles as created_profile',
      'created_profile.id',
      'task.created_by_user_profile_id'
    )
    .leftJoin('agent as created_agent', 'created_agent.id', 'task.created_by_agent_id')
    .leftJoin('agent_user_override as created_override', (join: any) =>
      join
        .onRef('created_override.agent_id', '=', 'created_agent.id')
        .onRef('created_override.tenant_id', '=', 'task.tenant_id')
    )
    .leftJoin(
      'user_profiles as assignee_profile',
      'assignee_profile.id',
      'task.assignee_user_profile_id'
    )
    .leftJoin('agent as assignee_agent', 'assignee_agent.id', 'task.assigned_agent_id')
    .leftJoin('agent_user_override as assignee_override', (join: any) =>
      join
        .onRef('assignee_override.agent_id', '=', 'assignee_agent.id')
        .onRef('assignee_override.tenant_id', '=', 'task.tenant_id')
    )
    .select([
      'task.id',
      'task.parent_task_id',
      'task.person_id as contact_id',
      'task.company_id',
      'task.board_id',
      'task.goal_id',
      'task.project_id',
      'task.initiative_id',
      'task.hat_id',
      'task.agent_loop_version',
      'task.assignee_user_profile_id',
      'task.assigned_agent_id',
      'task.created_by_user_profile_id',
      'task.created_by_agent_id',
      'task.origin_proposal_id',
      'task.title',
      'task.description',
      'task.status',
      'task.control_state',
      'task.due_date',
      'task.priority',
      'task.completed_at',
      'task.tenant_id',
      'task.created_at',
      'task.updated_at',
      sql<string>`to_char(task.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`.as(
        'updated_at_exact'
      ),
      'task.deleted_at',
      'created_profile.display_name as created_by_profile_display_name',
      'created_profile.full_name as created_by_profile_full_name',
      'created_profile.email as created_by_profile_email',
      'created_profile.avatar_url as created_by_profile_avatar_url',
      'created_agent.name as created_by_agent_name',
      'created_agent.display_name as created_by_agent_display_name',
      'created_agent.role as created_by_agent_role',
      'created_agent.role_name as created_by_agent_role_name',
      'created_agent.avatar_url as created_by_agent_avatar_url',
      'created_override.avatar_override as created_by_override_avatar_url',
      'assignee_profile.display_name as assignee_profile_display_name',
      'assignee_profile.full_name as assignee_profile_full_name',
      'assignee_profile.email as assignee_profile_email',
      'assignee_profile.avatar_url as assignee_profile_avatar_url',
      'assignee_agent.name as assignee_agent_name',
      'assignee_agent.display_name as assignee_agent_display_name',
      'assignee_agent.role as assignee_agent_role',
      'assignee_agent.role_name as assignee_agent_role_name',
      'assignee_agent.avatar_url as assignee_agent_avatar_url',
      'assignee_override.avatar_override as assignee_override_avatar_url',
    ])
    .where('task.id', '=', taskId)
    .where('task.tenant_id', '=', tenantId)
    .executeTakeFirst()

  if (!row) {
    throw new Error(`Task not found: ${taskId}`)
  }

  return row as CanonicalAgentTaskRow
}

async function loadCurrentInteractionRow(
  db: Kysely<Database>,
  tenantId: string,
  requestedByUserId?: string | null,
  /** Which spelling the id is: a requester is an auth id, a task's human columns are profile ids. */
  prefer: 'user_id' | 'id' = 'user_id'
): Promise<CanonicalAgentCurrentInteractionRow | null> {
  if (!requestedByUserId) return null

  const row = await db
    .selectFrom('user_profiles')
    .select(['id', 'user_id', 'display_name', 'full_name', 'email'])
    .where('tenant_id', '=', tenantId)
    .where((eb) => eb.or([eb('id', '=', requestedByUserId), eb('user_id', '=', requestedByUserId)]))
    // Two rows can match the two spellings; the one whose column matches the id's kind wins.
    .orderBy(
      prefer === 'user_id'
        ? sql`(user_id = ${requestedByUserId})`
        : sql`(id = ${requestedByUserId})`,
      'desc'
    )
    .executeTakeFirst()

  if (!row) return null

  return row as CanonicalAgentCurrentInteractionRow
}

async function loadParentTaskRequesterUserProfileId(
  db: Kysely<Database>,
  tenantId: string,
  parentTaskId: string | null
): Promise<string | null> {
  if (!parentTaskId) return null

  const row = await db
    .selectFrom('task as parent_task')
    .select(['parent_task.created_by_user_profile_id'])
    .where('parent_task.id', '=', parentTaskId)
    .where('parent_task.tenant_id', '=', tenantId)
    .where('parent_task.deleted_at', 'is', null)
    .executeTakeFirst()

  return row?.created_by_user_profile_id ?? null
}

async function loadTaskToolCapabilities(
  db: Kysely<Database>,
  tenantId: string,
  activeUserId?: string | null
): Promise<CanonicalAgentToolSurfaceCapabilities> {
  const [publicWebReadiness, memoryFirewall, atomicContextReadGates, subprocessRuntimeReadiness] =
    await Promise.all([
      searchService.getProviderReadiness({ tenantId, userId: activeUserId ?? undefined }),
      getMemoryFirewallReadiness(db).catch(() => ({
        ready: false,
        probe_status: 'undetermined' as const,
      })),
      loadCanonicalAgentAtomicContextReadGates({
        tenantId,
        consumer: 'task',
        rollout: createAtomicUnitProductionRollout(db),
      }),
      // Gate 3: `helper_run_start` must stay withheld from the model surface until the same
      // durable schema its own dispatch, cancellation, result-delivery, and recovery mechanics
      // depend on (`assertAgentRuntimeDurabilityAvailable`'s P06-P11 census) is actually applied
      // and activated. `resolveAgentRuntimeSchemaReadiness` already fails closed on any inspection
      // error, so no local try/catch is needed here.
      resolveAgentRuntimeSchemaReadiness({ db }),
    ])

  return {
    webSearchAvailable:
      publicWebReadiness.probe_status === 'undetermined' || publicWebReadiness.providers.length > 0,
    publicWebSearchReadiness: {
      capability: publicWebReadiness.probe_id,
      label: publicWebReadiness.label,
      probe_status: publicWebReadiness.probe_status,
      decision:
        publicWebReadiness.probe_status === 'undetermined'
          ? 'available_unverified'
          : publicWebReadiness.providers.length > 0
            ? 'available'
            : 'withheld',
    },
    memoryFirewallReady: memoryFirewall.ready,
    memoryFirewallReadiness: describeResearchProbe('memory_firewall', memoryFirewall),
    atomicContextReadGates,
    subprocessCreationReady: subprocessRuntimeReadiness.ready,
  }
}

async function loadAvailableAgentRows(
  db: Kysely<Database>,
  tenantId: string
): Promise<CanonicalAgentAvailableAgentRow[]> {
  const rows = await db
    .selectFrom('agent')
    .select([
      'id',
      'tenant_id',
      'name',
      'agent_key',
      'display_name',
      'role',
      'role_name',
      'department',
      'status',
      'avatar_url',
      'updated_at',
    ])
    .where('tenant_id', '=', tenantId)
    .where('status', '=', 'active')
    .orderBy('display_name', 'asc')
    .execute()

  return rows as CanonicalAgentAvailableAgentRow[]
}

async function loadTaskslabPolicyRow(
  db: Kysely<Database>,
  tenantId: string,
  agentId: string
): Promise<CanonicalAgentTaskslabPolicyRow | null> {
  const row = await db
    .selectFrom('taskslab_policy')
    .selectAll()
    .where('tenant_id', '=', tenantId)
    .where('agent_id', '=', agentId)
    .where('enabled', '=', true)
    .orderBy('updated_at', 'desc')
    .executeTakeFirst()

  return (row as CanonicalAgentTaskslabPolicyRow | undefined) ?? null
}

async function loadSubtaskRows(
  db: Kysely<Database>,
  tenantId: string,
  taskId: string
): Promise<CanonicalAgentSubtaskRow[]> {
  const rows = (await (db as any)
    .selectFrom('task_subtask as subtask')
    .leftJoin(
      'user_profiles as assignee_profile',
      'assignee_profile.id',
      'subtask.assignee_user_profile_id'
    )
    .select([
      'subtask.id',
      'subtask.task_id',
      'subtask.tenant_id',
      'subtask.title',
      'subtask.completed',
      'subtask.status',
      'subtask.control_state',
      'subtask.blocked_reason',
      'subtask.sort_order',
      'subtask.assignee_user_profile_id',
      'subtask.due_date',
      'subtask.started_at',
      'subtask.completed_at',
      'subtask.created_at',
      'subtask.updated_at',
      'assignee_profile.display_name as assignee_profile_display_name',
      'assignee_profile.full_name as assignee_profile_full_name',
      'assignee_profile.email as assignee_profile_email',
      'assignee_profile.avatar_url as assignee_profile_avatar_url',
    ])
    .where('subtask.task_id', '=', taskId)
    .where('subtask.tenant_id', '=', tenantId)
    .orderBy('subtask.sort_order', 'asc')
    .orderBy('subtask.created_at', 'asc')
    .execute()) as CanonicalAgentSubtaskRow[]

  return rows
}

async function loadChildTaskRows(
  db: Kysely<Database>,
  tenantId: string,
  parentTaskId: string
): Promise<CanonicalAgentChildTaskRow[]> {
  const rows = (await (db as any)
    .selectFrom('task as task')
    .leftJoin(
      'user_profiles as assignee_profile',
      'assignee_profile.id',
      'task.assignee_user_profile_id'
    )
    .leftJoin('agent as assignee_agent', 'assignee_agent.id', 'task.assigned_agent_id')
    .select([
      'task.id',
      'task.parent_task_id',
      'task.title',
      'task.description',
      'task.status',
      'task.control_state',
      'task.priority',
      'task.board_id',
      'task.goal_id',
      'task.project_id',
      'task.initiative_id',
      'task.hat_id',
      'task.agent_loop_version',
      'task.assignee_user_profile_id',
      'task.assigned_agent_id',
      'task.due_date',
      'task.completed_at',
      'task.created_at',
      'task.updated_at',
      sql<string>`to_char(task.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`.as(
        'updated_at_exact'
      ),
      'assignee_profile.display_name as assignee_profile_display_name',
      'assignee_profile.full_name as assignee_profile_full_name',
      'assignee_profile.email as assignee_profile_email',
      'assignee_agent.name as assignee_agent_name',
      'assignee_agent.display_name as assignee_agent_display_name',
      'assignee_agent.role as assignee_agent_role',
      'assignee_agent.role_name as assignee_agent_role_name',
    ])
    .where('task.tenant_id', '=', tenantId)
    .where('task.parent_task_id', '=', parentTaskId)
    .where('task.deleted_at', 'is', null)
    .where(taskOpenToAi('task'))
    .orderBy('task.created_at', 'asc')
    .execute()) as CanonicalAgentChildTaskRow[]

  return rows
}

async function loadCommentMentions(
  db: Kysely<Database>,
  commentIds: string[]
): Promise<Map<string, CanonicalAgentCommentMentionRow[]>> {
  if (!commentIds.length) return new Map()

  const rows = (await (db as any)
    .selectFrom('task_comment_mention as mention')
    .leftJoin('user_profiles as profile', 'profile.id', 'mention.mentioned_user_profile_id')
    .leftJoin('agent as agent', 'agent.id', 'mention.mentioned_agent_id')
    .leftJoin('agent_user_override as override', (join: any) =>
      join
        .onRef('override.agent_id', '=', 'agent.id')
        .onRef('override.tenant_id', '=', 'mention.tenant_id')
    )
    .select([
      'mention.id',
      'mention.task_comment_id',
      'mention.mentioned_user_profile_id',
      'mention.mentioned_agent_id',
      'profile.display_name as profile_display_name',
      'profile.full_name as profile_full_name',
      'profile.email as profile_email',
      'profile.avatar_url as profile_avatar_url',
      'agent.name as agent_name',
      'agent.display_name as agent_display_name',
      'agent.role as agent_role',
      'agent.role_name as agent_role_name',
      'agent.avatar_url as agent_avatar_url',
      'override.avatar_override as override_avatar_url',
      'mention.created_at',
    ])
    .where('mention.task_comment_id', 'in', commentIds)
    .execute()) as any[]

  const grouped = new Map<string, CanonicalAgentCommentMentionRow[]>()
  for (const row of rows as CanonicalAgentCommentMentionRow[]) {
    const existing = grouped.get(row.task_comment_id) ?? []
    existing.push(row)
    grouped.set(row.task_comment_id, existing)
  }

  return grouped
}

async function loadCommentRows(
  db: Kysely<Database>,
  tenantId: string,
  taskId: string
): Promise<CanonicalAgentCommentRow[]> {
  const rows = (await (db as any)
    .selectFrom('task_comment as comment')
    .leftJoin('user_profiles as profile', 'profile.id', 'comment.author_user_profile_id')
    .leftJoin('agent as agent', 'agent.id', 'comment.author_agent_id')
    .leftJoin('agent_user_override as override', (join: any) =>
      join
        .onRef('override.agent_id', '=', 'agent.id')
        .onRef('override.tenant_id', '=', 'comment.tenant_id')
    )
    .select([
      'comment.id',
      'comment.task_id',
      'comment.tenant_id',
      'comment.parent_comment_id',
      'comment.body',
      'comment.author_user_profile_id',
      'comment.author_agent_id',
      'comment.created_at',
      'comment.updated_at',
      'profile.display_name as profile_display_name',
      'profile.full_name as profile_full_name',
      'profile.email as profile_email',
      'profile.avatar_url as profile_avatar_url',
      'agent.name as agent_name',
      'agent.display_name as agent_display_name',
      'agent.role as agent_role',
      'agent.role_name as agent_role_name',
      'agent.avatar_url as agent_avatar_url',
      'override.avatar_override as override_avatar_url',
    ])
    .where('comment.task_id', '=', taskId)
    .where('comment.tenant_id', '=', tenantId)
    .where('comment.deleted_at', 'is', null)
    .orderBy('comment.created_at', 'asc')
    .execute()) as Array<Omit<CanonicalAgentCommentRow, 'mentions'>>

  const mentionsByCommentId = await loadCommentMentions(
    db,
    rows.map((row) => row.id)
  )

  return rows.map((row) => ({
    ...(row as Omit<CanonicalAgentCommentRow, 'mentions'>),
    mentions: mentionsByCommentId.get(row.id) ?? [],
  }))
}

async function loadHistoryRows(
  db: Kysely<Database>,
  tenantId: string,
  taskId: string
): Promise<CanonicalAgentHistoryRow[]> {
  const rows = (await (db as any)
    .selectFrom('audit_revisions as revision')
    .innerJoin('audit_activity as activity', 'activity.id', 'revision.activity_id')
    .leftJoin('task_subtask as subtask', (join: any) =>
      join.on(sql<boolean>`subtask.id::text = revision.record_pk::text`)
    )
    .leftJoin('user_profiles as profile', (join: any) =>
      join
        .on(sql<boolean>`profile.user_id::text = activity.actor_id::text`)
        .onRef('profile.tenant_id', '=', 'activity.tenant_id')
    )
    .leftJoin('agent as agent', (join: any) =>
      join.on(sql<boolean>`agent.id::text = activity.actor_id::text`)
    )
    .leftJoin('agent_user_override as override', (join: any) =>
      join
        .onRef('override.agent_id', '=', 'agent.id')
        .onRef('override.tenant_id', '=', 'activity.tenant_id')
    )
    .select([
      'revision.id',
      'revision.activity_id',
      'revision.table_name',
      'revision.record_pk',
      'revision.op',
      'revision.patch',
      'revision.before',
      'revision.after',
      'revision.changed_fields',
      'activity.action',
      'activity.actor_type',
      'activity.created_at',
      'profile.display_name as profile_display_name',
      'profile.full_name as profile_full_name',
      'profile.email as profile_email',
      'profile.avatar_url as profile_avatar_url',
      'agent.name as agent_name',
      'agent.display_name as agent_display_name',
      'agent.role as agent_role',
      'agent.role_name as agent_role_name',
      'agent.avatar_url as agent_avatar_url',
      'override.avatar_override as override_avatar_url',
      'subtask.title as subtask_title',
    ])
    .where('revision.tenant_id', '=', tenantId)
    .where((eb: any) =>
      eb.or([
        eb.and([eb('revision.table_name', '=', 'task'), eb('revision.record_pk', '=', taskId)]),
        eb.and([
          eb('revision.table_name', '=', 'task_subtask'),
          eb('subtask.task_id', '=', taskId),
        ]),
      ])
    )
    .orderBy('activity.created_at', 'desc')
    .orderBy('revision.created_at', 'desc')
    .execute()) as any[]

  return rows.map((row: any) => {
    const actorType =
      row.actor_type === 'ai_employee' ? 'agent' : row.actor_type === 'user' ? 'user' : 'system'
    return {
      id: row.id,
      activity_id: row.activity_id,
      table_name: row.table_name,
      record_pk: row.record_pk,
      op: row.op,
      patch: row.patch && typeof row.patch === 'object' ? row.patch : {},
      before: row.before && typeof row.before === 'object' ? row.before : null,
      after: row.after && typeof row.after === 'object' ? row.after : null,
      changed_fields: Array.isArray(row.changed_fields) ? row.changed_fields : [],
      action: row.action,
      actor_type: actorType,
      created_at: row.created_at,
      profile_display_name: row.profile_display_name ?? null,
      profile_full_name: row.profile_full_name ?? null,
      profile_email: row.profile_email ?? null,
      profile_avatar_url: row.profile_avatar_url ?? null,
      agent_name: row.agent_name ?? null,
      agent_display_name: row.agent_display_name ?? null,
      agent_role: row.agent_role ?? null,
      agent_role_name: row.agent_role_name ?? null,
      agent_avatar_url: row.agent_avatar_url ?? null,
      override_avatar_url: row.override_avatar_url ?? null,
      subtask_title: row.subtask_title ?? null,
    } satisfies CanonicalAgentHistoryRow
  })
}

async function loadResultRows(
  db: Kysely<Database>,
  tenantId: string,
  taskId: string
): Promise<CanonicalAgentResultRow[]> {
  const rows = (await (db as any)
    .selectFrom('task_result as result')
    .leftJoin('user_profiles as profile', 'profile.id', 'result.created_by_user_profile_id')
    .leftJoin('agent as agent', 'agent.id', 'result.created_by_agent_id')
    .leftJoin('agent_user_override as override', (join: any) =>
      join
        .onRef('override.agent_id', '=', 'agent.id')
        .onRef('override.tenant_id', '=', 'result.tenant_id')
    )
    .select([
      'result.id',
      'result.task_id',
      'result.subtask_id',
      'result.tenant_id',
      'result.result_type',
      'result.title',
      'result.content',
      'result.content_json',
      'result.metadata_json',
      'result.status',
      'result.created_by_user_profile_id',
      'result.created_by_agent_id',
      'result.agent_session_id',
      'result.agent_session_run_id',
      'result.agent_session_step_id',
      'result.created_at',
      'result.updated_at',
      'result.deleted_at',
      'profile.display_name as created_by_profile_display_name',
      'profile.full_name as created_by_profile_full_name',
      'profile.email as created_by_profile_email',
      'profile.avatar_url as created_by_profile_avatar_url',
      'agent.name as created_by_agent_name',
      'agent.display_name as created_by_agent_display_name',
      'agent.role as created_by_agent_role',
      'agent.role_name as created_by_agent_role_name',
      'agent.avatar_url as created_by_agent_avatar_url',
      'override.avatar_override as created_by_override_avatar_url',
    ])
    .where('result.task_id', '=', taskId)
    .where('result.tenant_id', '=', tenantId)
    .where('result.deleted_at', 'is', null)
    .orderBy('result.created_at', 'desc')
    .execute()) as CanonicalAgentResultRow[]

  return rows
}

async function loadSessionRuns(
  db: Kysely<Database>,
  tenantId: string,
  sessionId: string
): Promise<CanonicalAgentAgentSessionRunRow[]> {
  const rows = await (async () => {
    const rows: Awaited<ReturnType<typeof listTaskContextRunsPage>>['rows'] = []
    let after: string | null = null
    do {
      const page = await listTaskContextRunsPage(agentSessionScope(tenantId, db), { sessionId: sessionId }, { after })
      rows.push(...page.rows)
      after = page.next
    } while (after)
    return rows
  })()

  return rows as CanonicalAgentAgentSessionRunRow[]
}

async function loadSessionAsks(
  db: Kysely<Database>,
  tenantId: string,
  sessionId: string
): Promise<CanonicalAgentAgentSessionAskRow[]> {
  const rows = await db
    .selectFrom('agent_session_ask as ask')
    .selectAll('ask')
    .where('ask.session_id', '=', sessionId)
    .where('ask.tenant_id', '=', tenantId)
    .orderBy('ask.created_at', 'desc')
    .execute()

  return rows as CanonicalAgentAgentSessionAskRow[]
}

async function loadSessionContextBlocks(
  db: Kysely<Database>,
  tenantId: string,
  sessionId: string
): Promise<CanonicalAgentAgentSessionContextBlockRow[]> {
  const rows = await db
    .selectFrom('agent_session_context_block as block')
    .selectAll('block')
    .where('block.session_id', '=', sessionId)
    .where('block.tenant_id', '=', tenantId)
    .where('block.block_type', '!=', 'run_owner_prompt')
    .orderBy('block.generation', 'desc')
    .orderBy('block.created_at', 'desc')
    .execute()

  return rows as CanonicalAgentAgentSessionContextBlockRow[]
}

export async function loadCanonicalAgentContext(
  input: CanonicalAgentContextLoadInput,
  db: Kysely<Database> = getDatabase()
): Promise<CanonicalAgentContextBundle> {
  const contextStartedAt = Date.now()
  const task = await loadTaskRow(db, input.tenantId, input.taskId)
  const agent = input.agentId ? await loadAgentRow(db, input.tenantId, input.agentId) : null
  const policy = agent?.policy_id ? await loadTaskslabPolicyRow(db, input.tenantId, agent.id) : null
  const effectiveAiPolicy = agent
    ? await getEffectivePolicyForPrincipal({
        tenantId: input.tenantId,
        principalType: 'agent',
        principalId: agent.id,
        hatId: agent.hat_id ?? task.hat_id,
      })
    : null
  const inheritedRequesterUserProfileId = !task.created_by_user_profile_id
    ? await loadParentTaskRequesterUserProfileId(db, input.tenantId, task.parent_task_id)
    : null
  const taskActiveUserId =
    input.requestedByUserId ??
    task.created_by_user_profile_id ??
    inheritedRequesterUserProfileId ??
    task.assignee_user_profile_id ??
    null
  const currentInteraction = await loadCurrentInteractionRow(
    db,
    input.tenantId,
    taskActiveUserId,
    input.requestedByUserId ? 'user_id' : 'id'
  )
  const effectiveTask =
    inheritedRequesterUserProfileId && !task.created_by_user_profile_id
      ? ({
          ...task,
          created_by_user_profile_id: inheritedRequesterUserProfileId,
          created_by_profile_display_name: currentInteraction?.display_name ?? null,
          created_by_profile_full_name: currentInteraction?.full_name ?? null,
          created_by_profile_email: currentInteraction?.email ?? null,
          created_by_profile_avatar_url: null,
        } satisfies CanonicalAgentTaskRow)
      : task
  const identityLoadedAt = Date.now()
  const [availableAgents, childTasks, subtasks, comments, history, results, latestSession] =
    await Promise.all([
      loadAvailableAgentRows(db, input.tenantId),
      loadChildTaskRows(db, input.tenantId, input.taskId),
      loadSubtaskRows(db, input.tenantId, input.taskId),
      loadCommentRows(db, input.tenantId, input.taskId),
      loadHistoryRows(db, input.tenantId, input.taskId),
      loadResultRows(db, input.tenantId, input.taskId),
      loadLatestSessionRow(db, {
        tenantId: input.tenantId,
        sessionId: input.sessionId,
        agentId: input.agentId ?? null,
        sourceEntityType: 'task',
        sourceEntityId: input.taskId,
      }),
    ])

  const taskDataLoadedAt = Date.now()
  const sessionId = latestSession?.id ?? null
  const [[sessionRuns, sessionAsks, sessionContextBlocks], humanAuthors] = await Promise.all([
    sessionId
      ? Promise.all([
          loadSessionRuns(db, input.tenantId, sessionId),
          loadSessionAsks(db, input.tenantId, sessionId),
          loadSessionContextBlocks(db, input.tenantId, sessionId),
        ])
      : Promise.resolve([[], [], []] as [
          CanonicalAgentAgentSessionRunRow[],
          CanonicalAgentAgentSessionAskRow[],
          CanonicalAgentAgentSessionContextBlockRow[],
        ]),
    loadTaskHumanAuthors(db, input.tenantId, input.taskId),
  ])

  const authorsLoadedAt = Date.now()
  // `taskActiveUserId` above picks whose profile the prompt shows. The principal is narrower: the
  // requester, else this Task's own human creator acting through the auth id on that profile row.
  // A proven creator remains the principal when a technical wake has no single human trigger;
  // an explicit different human trigger, an assignee-only task, and a parent's inherited
  // requester do not establish that authority.
  const creatorProfile =
    !input.requestedByUserId &&
    task.created_by_user_profile_id &&
    currentInteraction?.id === task.created_by_user_profile_id
      ? currentInteraction
      : null
  const triggerActorUserId = resolveTaskRunTriggerActor({
    triggerActorUserId: input.triggerActorUserId,
    sessionRuns,
    sessionAsks,
    humanAuthors,
  })
  const principal = resolveCanonicalAgentRunPrincipal({
    requestedByUserId: input.requestedByUserId,
    requesterProfile: input.requestedByUserId ? currentInteraction : null,
    humanCreatorProfile:
      creatorProfile?.user_id &&
      (triggerActorUserId === creatorProfile.user_id || triggerActorUserId === null)
        ? creatorProfile
        : null,
  })
  const missingPrincipal = principal
    ? null
    : task.created_by_user_profile_id
      ? PRINCIPAL_MAIL_REFUSAL_NOT_TASK_OWNER
      : PRINCIPAL_MAIL_REFUSAL_NO_PRINCIPAL
  // Keep the existing authorship verdict (including unknown authorship) for every
  // personal read. A technical wake or a later owner reply cannot erase another author.
  const foreignContent = principal ? taskContentRefusal(humanAuthors, principal.authUserId) : null
  const mailAccessRefusal = missingPrincipal ?? foreignContent
  const principalRefusal = missingPrincipal ?? (foreignContent
    ? 'Another workspace member contributed to this task. Personal reads and private history are unavailable.'
    : null)
  const actingUserId = resolveCanonicalAgentLoopPrincipal({ context: { principal, principalRefusal } })?.authUserId ?? null
  // Compacted transcripts can contain prior private tool results. The task, comments,
  // replies, shared results and other session records stay available.
  const visibleBlocks = actingUserId ? sessionContextBlocks : sessionContextBlocks.filter(
    block => block.block_type !== 'transcript_summary' && block.block_type !== 'context_delivery_receipt'
  )
  const memoryStartedAt = Date.now()
  const [loadedContext, memoryResult] = await Promise.all([
    (async () => {
      const toolCapabilities = await loadTaskToolCapabilities(
        db,
        input.tenantId,
        actingUserId
      )
      const capabilitiesLoadedAt = Date.now()
      // Never restore the original requester or creator after authority was withdrawn.
      const resultsWithArtifactViews = await attachArtifactRefViewsToResults(results, {
        tenantId: input.tenantId,
        ownerUserId: actingUserId,
        agentId: input.agentId ?? null,
      })
      const artifactsLoadedAt = Date.now()
      // Same authority as the artifact views above: the run human, never the employee itself.
      const attachments = await loadTaskAttachments(db, {
        tenantId: input.tenantId,
        taskId: input.taskId,
        actingUserId,
      })
      const attachmentsLoadedAt = Date.now()
      const delegationWorkGateContext = await loadCoreEngineDelegationContextProjection(db, {
        tenantId: input.tenantId,
        taskId: task.id,
        parentTaskId: task.parent_task_id,
        assignedAgentId: task.assigned_agent_id,
        agentId: input.agentId ?? null,
        updatedAtExact: task.updated_at_exact ?? null,
      })

      const delegationLoadedAt = Date.now()
      const promptContext = await loadCanonicalPromptContext(db, { tenantId: input.tenantId, userId: actingUserId })

      const promptContextLoadedAt = Date.now()
      return { toolCapabilities, resultsWithArtifactViews, attachments, delegationWorkGateContext, promptContext, capabilitiesLoadedAt, artifactsLoadedAt, attachmentsLoadedAt, delegationLoadedAt, promptContextLoadedAt }
    })(),
    (async () => {
      // The already-proven task principal owns these read-only preferences and working hints.
      let memoryContext: Record<string, unknown> = { type: 'current_memory_context', instruction_authority: false,
        source: { tenant_id: input.tenantId, actor_user_id: actingUserId, task_id: task.id },
        preferences: { status: 'unavailable', reason: 'TASK_PRINCIPAL_UNAVAILABLE' },
        working_notes: { status: 'unavailable', reason: 'TASK_PRINCIPAL_UNAVAILABLE' },
        conventions: { status: 'unavailable', rows: [] } }
      if (actingUserId) {
        const [{ KnowledgePreferenceService }, { KnowledgeWorkingNoteService }, { projectUserConventions }] = await Promise.all([
          import('../../../../services/atomic-units/KnowledgePreferenceService'),
          import('../../../../services/atomic-units/KnowledgeWorkingNoteService'),
          import('../chat/ChatMemoryRuleContext'),
        ])
        const actor = { tenantId: input.tenantId, userId: actingUserId }
        const [preferences, workingNotes] = await Promise.allSettled([
          new KnowledgePreferenceService(db).readCurrent(actor), new KnowledgeWorkingNoteService(db).readCurrent(actor),
        ])
        memoryContext = { ...memoryContext,
          ...(preferences.status === 'fulfilled' ? { conventions: await projectUserConventions(db, actor, preferences.value) } : {}),
          preferences: preferences.status === 'fulfilled' ? { status: 'available', ...preferences.value }
            : { status: 'unavailable', reason: 'PREFERENCE_CONTEXT_UNAVAILABLE' },
          working_notes: workingNotes.status === 'fulfilled' ? { status: 'available', ...workingNotes.value }
            : { status: 'unavailable', reason: 'WORKING_NOTE_CONTEXT_UNAVAILABLE' } }
      }
      return { memoryContext, memoryLoadedAt: Date.now() }
    })(),
  ])
  const contextLoadedAt = Date.now()
  const { memoryContext, memoryLoadedAt } = memoryResult
  const { toolCapabilities, resultsWithArtifactViews, attachments, delegationWorkGateContext, promptContext, capabilitiesLoadedAt, artifactsLoadedAt, attachmentsLoadedAt, delegationLoadedAt, promptContextLoadedAt } = loadedContext
  logBridgeBootstrapStage('context', {
    source: 'task', task: input.taskId,
    identity_ms: bridgeProbeElapsedMs(contextStartedAt, identityLoadedAt),
    task_data_ms: bridgeProbeElapsedMs(identityLoadedAt, taskDataLoadedAt),
    authors_session_ms: bridgeProbeElapsedMs(taskDataLoadedAt, authorsLoadedAt),
    capabilities_ms: bridgeProbeElapsedMs(authorsLoadedAt, capabilitiesLoadedAt),
    artifacts_ms: bridgeProbeElapsedMs(capabilitiesLoadedAt, artifactsLoadedAt),
    attachments_ms: bridgeProbeElapsedMs(artifactsLoadedAt, attachmentsLoadedAt),
    delegation_ms: bridgeProbeElapsedMs(attachmentsLoadedAt, delegationLoadedAt),
    prompt_context_ms: bridgeProbeElapsedMs(delegationLoadedAt, promptContextLoadedAt),
    memory_ms: bridgeProbeElapsedMs(memoryStartedAt, memoryLoadedAt),
    total_ms: bridgeProbeElapsedMs(contextStartedAt, contextLoadedAt),
  })
  return {
    memory_context: memoryContext,
    prompt_context: promptContext,
    agent,
    availableAgents,
    policy,
    effectiveAiPolicy,
    task: effectiveTask,
    delegationWorkGateContext,
    currentInteraction,
    principal,
    principalRefusal,
    mailAccessRefusal,
    historyAuthorshipBounded: humanAuthors.some((author) => author.kind === 'history_limit'),
    childTasks,
    subtasks,
    comments,
    history,
    results: resultsWithArtifactViews,
    attachments,
    latestSession,
    sessionRuns,
    sessionAsks,
    sessionContextBlocks: visibleBlocks,
    loadedAt: new Date(),
    tenantId: input.tenantId,
    taskId: input.taskId,
    agentId: input.agentId ?? null,
    versionId: input.versionId ?? null,
    tool_capabilities: toolCapabilities,
  }
}

/** The content rule's verdict for an author set: proven foreign content, or null. */
function taskContentRefusal(
  authors: readonly TaskHumanAuthor[],
  principalAuthUserId: string
): string | null {
  return foreignTaskHumanAuthors(authors, principalAuthUserId).length > 0
    ? PRINCIPAL_MAIL_REFUSAL_FOREIGN_CONTENT
    : null
}

/**
 * The same content rule for a running task: re-read before each mail read, so a comment or an
 * edit by another human that arrived during the run withdraws mail access from then on.
 */
export async function loadTaskMailAccessRefusal(
  db: Kysely<Database>,
  tenantId: string,
  taskId: string,
  principalAuthUserId: string
): Promise<string | null> {
  const authors = await loadTaskHumanAuthors(db, tenantId, taskId)
  return taskContentRefusal(authors, principalAuthUserId)
}

/**
 * A per-run checker of the content rule. The author set is only recomputed when a cheap one-query
 * fingerprint of the task (its version, and the newest comment, subtask, result and child change
 * with their counts) differs from the one it was computed for; an unreadable fingerprint always
 * recomputes. A refusal, once found, is kept by the caller for the rest of the run.
 */
export function createTaskMailAccessChecker(params: {
  fingerprint: () => Promise<string | null>
  compute: () => Promise<string | null>
}): () => Promise<string | null> {
  let cached: { fingerprint: string; refusal: string | null } | null = null
  return async () => {
    const fingerprint = await params.fingerprint().catch(() => null)
    if (fingerprint !== null && cached?.fingerprint === fingerprint) return cached.refusal
    const refusal = await params.compute()
    cached = fingerprint === null ? null : { fingerprint, refusal }
    return refusal
  }
}
