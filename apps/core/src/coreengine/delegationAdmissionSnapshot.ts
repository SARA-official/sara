import { readDelegationInstructions, delegationReceipt, type DelegationReceipt } from '../coordination/delegation/handover'
import { agentSessionScope, getDelegationCurrentAgentRunLease, lockDelegationAdmissionRun, lockDelegationAdmissionSession, lockDelegationAdmissionStep } from '../db/repositories/agentSession'
import { sql, type Kysely, type Transaction } from 'kysely'

import type {
  DelegationAuthority,
  DelegationTeamEligibilitySnapshot,
} from '../coordination/delegation'
import type { Database } from '../config/database'
import { DEFAULT_MAX_DELEGATION_DEPTH } from '../coordination/delegation'
import { normalizeLegacyToolName } from '../ai-employees/canonical/tools/legacy-tool-names'
import { getCanonicalAgentToolNamesForSource } from '../ai-employees/canonical/tools/registry'
import type {
  CoreEngineDelegateWorkCommand,
  CoreEngineDelegationAuthoritySnapshot,
} from './delegationAuthority'

const DELEGATION_RELATION = 'public.agent_work_delegation'
const SUBPROCESS_BUDGET_POLICY_RELATION = 'public.agent_subprocess_budget_policy'
const TASK_ANCESTRY_LIMIT = 128

type DelegationDatabase = Database & { agent_work_delegation: DelegationLineageTable }

interface DelegationLineageTable {
  id: string
  tenant_id: string
  parent_work_type: string
  parent_work_id: string
  delegated_work_type: string
  delegated_work_id: string
  responsible_employee_id: string
  root_delegation_id: string
  parent_delegation_id: string | null
  delegation_depth: number
  deadline_at: Date
}

interface PolicyRow {
  id: string
  allowed_tools: unknown
  data_scope: unknown
}

interface AdmissionSnapshotOptions {
  /** Test seam for an unapplied/ready schema; production always probes PostgreSQL. */
  authorityRelationsReady?: (trx: Transaction<Database>) => Promise<boolean>
  /** Acquires the existing tenant/target capacity lock and throws at the existing limit. */
  assertCapacityAvailable: () => Promise<void>
  /** Test seam; production validates the exact lease against PostgreSQL statement time. */
  runLeaseIsCurrent?: (
    trx: Transaction<Database>,
    command: CoreEngineDelegateWorkCommand
  ) => Promise<boolean>
}

const ZERO_BUDGET: DelegationAuthority['budget'] = {
  inputTokens: 0,
  outputTokens: 0,
  toolCalls: 0,
  costMicros: 0,
}

async function hasAdmissionRelations(trx: Transaction<Database>): Promise<boolean> {
  const result = await sql<{
    delegation_relation: string | null
    budget_policy_relation: string | null
  }>`
    SELECT
      to_regclass(${DELEGATION_RELATION})::text AS delegation_relation,
      to_regclass(${SUBPROCESS_BUDGET_POLICY_RELATION})::text AS budget_policy_relation
  `.execute(trx)
  const row = result.rows[0]
  return Boolean(row?.delegation_relation && row.budget_policy_relation)
}

async function hasCurrentRunLeaseInTransaction(
  trx: Transaction<Database>,
  command: CoreEngineDelegateWorkCommand
): Promise<boolean> {
  const result = await getDelegationCurrentAgentRunLease(agentSessionScope(command.tenantId, trx), { sessionId: command.sessionId, runId: command.runId, leaseOwner: command.runLeaseOwner, leaseGeneration: command.runLeaseGeneration })
  return result.rows[0]?.alive === true
}

function validIso(value: Date | string | null | undefined): string | null {
  if (value === null || value === undefined) return null
  const milliseconds = value instanceof Date ? value.getTime() : Date.parse(value)
  return Number.isFinite(milliseconds) ? new Date(milliseconds).toISOString() : null
}

function minIso(values: readonly (Date | string | null | undefined)[]): string | null | undefined {
  const dates: string[] = []
  for (const value of values) {
    if (value === null || value === undefined) continue
    const parsed = validIso(value)
    if (parsed === null) return undefined
    dates.push(parsed)
  }
  return dates.length ? dates.sort((left, right) => Date.parse(left) - Date.parse(right))[0]! : null
}

function nonNegativeSafeInteger(value: unknown): number | null {
  const parsed = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null
}

function toEffectiveAuthority(
  input: {
    allowed_tools: readonly string[]
    denied_tools: readonly string[]
    data_scopes: readonly string[]
    write_scopes: readonly string[]
  },
  budget: DelegationAuthority['budget']
): DelegationAuthority {
  return {
    // No applied source grants mandate or write scopes to a delegated task. Empty is deliberate:
    // non-empty model requests are rejected by the canonical delegation narrowing validator.
    mandateScopes: [],
    allowedTools: input.allowed_tools,
    deniedTools: input.denied_tools,
    dataScopes: input.data_scopes,
    writeScopes: [],
    budget,
  }
}

function policyToolsForCanonicalScope(value: unknown): unknown {
  if (!Array.isArray(value)) return []
  return value
    .map((item) => normalizeLegacyToolName(String(item).trim()))
    .filter((item) => item.length > 0)
}

function deriveTaskPolicyAuthority(input: {
  policyAllowedTools: unknown
  policyDataScope: unknown
}): { allowed_tools: string[]; denied_tools: string[]; data_scopes: string[]; write_scopes: [] } {
  // The canonical task tool registry is the outer ceiling; ai_policy.allowed_tools only narrows it.
  const scopedTools = getCanonicalAgentToolNamesForSource('task').map(String)
  const policyAllowList = Array.isArray(input.policyAllowedTools)
    ? input.policyAllowedTools.map(String)
    : []
  const narrowed =
    policyAllowList.length === 0 || policyAllowList.includes('*')
      ? scopedTools
      : scopedTools.filter((tool) => policyAllowList.includes(tool))
  const allowed = new Set(narrowed)
  const rawDataScope = input.policyDataScope
  const dataScope =
    rawDataScope && typeof rawDataScope === 'object' && !Array.isArray(rawDataScope)
      ? (rawDataScope as Record<string, unknown>)
      : {}
  return {
    allowed_tools: [...allowed],
    denied_tools: scopedTools.filter((tool) => !allowed.has(tool)),
    data_scopes: Object.keys(dataScope)
      .filter((family) => Array.isArray(dataScope[family]) && dataScope[family].length > 0)
      .sort(),
    // No applied table carries a server-owned write-scope grant.
    write_scopes: [],
  }
}

function statusValue(value: string): 'active' | 'disabled' | 'archived' | null {
  return value === 'active' || value === 'disabled' || value === 'archived' ? value : null
}

async function loadPolicyById(
  trx: Transaction<Database>,
  tenantId: string,
  policyId: string | null
): Promise<PolicyRow | null> {
  if (!policyId) return null
  const row = await trx
    .selectFrom('ai_policy')
    .select(['id', 'allowed_tools', 'data_scope'])
    .where('tenant_id', '=', tenantId)
    .where('id', '=', policyId)
    .forUpdate()
    .executeTakeFirst()
  return row ?? null
}

async function resolveTargetPolicyIdInTransaction(
  trx: Transaction<Database>,
  input: {
    tenantId: string
    employeeId: string
    activeHatId: string
    agentPolicyId: string | null
  }
): Promise<string | null> {
  const scoped = await trx
    .selectFrom('policy_assignment')
    .select(['policy_id'])
    .where('tenant_id', '=', input.tenantId)
    .where('principal_type', '=', 'agent')
    .where('principal_id', '=', input.employeeId)
    .where('scope_hat_id', '=', input.activeHatId)
    .orderBy('created_at', 'desc')
    .forUpdate()
    .executeTakeFirst()
  if (scoped) return scoped.policy_id

  const unscoped = await trx
    .selectFrom('policy_assignment')
    .select(['policy_id'])
    .where('tenant_id', '=', input.tenantId)
    .where('principal_type', '=', 'agent')
    .where('principal_id', '=', input.employeeId)
    .where('scope_hat_id', 'is', null)
    .orderBy('created_at', 'desc')
    .forUpdate()
    .executeTakeFirst()
  if (unscoped) return unscoped.policy_id
  if (input.agentPolicyId) return input.agentPolicyId

  // TeamRegistry selects the tenant default. Multiple defaults are ambiguous authority, so this
  // transactional admission path refuses rather than relying on an unstable row order.
  const defaults = await trx
    .selectFrom('ai_policy')
    .select(['id'])
    .where('tenant_id', '=', input.tenantId)
    .where('is_default', '=', true)
    .forUpdate()
    .execute()
  return defaults.length === 1 ? defaults[0]!.id : null
}

async function loadTaskChainInTransaction(
  trx: Transaction<Database>,
  command: CoreEngineDelegateWorkCommand,
  sourceTaskId: string
): Promise<
  | {
      tasks: Array<{
        id: string
        parent_task_id: string | null
        hat_id: string
        assigned_agent_id: string | null
        due_date: Date | null
      }>
    }
  | null
> {
  const tasks: Array<{
    id: string
    parent_task_id: string | null
    hat_id: string
    assigned_agent_id: string | null
    due_date: Date | null
  }> = []
  const seen = new Set<string>()
  let nextId: string | null = sourceTaskId

  while (nextId !== null && tasks.length < TASK_ANCESTRY_LIMIT) {
    if (seen.has(nextId)) return null
    seen.add(nextId)
    const row = await trx
      .selectFrom('task')
      .select(['id', 'parent_task_id', 'hat_id', 'assigned_agent_id', 'due_date', 'deleted_at'])
      .where('tenant_id', '=', command.tenantId)
      .where('id', '=', nextId)
      .forUpdate()
      .executeTakeFirst()
    if (!row || row.deleted_at !== null) return null
    tasks.push(row)
    nextId = row.parent_task_id
  }

  if (nextId !== null || tasks.length === 0) return null
  const parent = tasks[0]!
  if (parent.assigned_agent_id !== command.actorEmployeeId || parent.hat_id !== command.activeHatId) {
    return null
  }
  return { tasks }
}

async function loadDelegationLineageInTransaction(
  trx: Transaction<DelegationDatabase>,
  command: CoreEngineDelegateWorkCommand,
  tasks: ReadonlyArray<{ id: string; parent_task_id: string | null; due_date: Date | null }>
): Promise<
  | {
      rootWorkRef: CoreEngineDelegationAuthoritySnapshot['rootWorkRef']
      rootDelegationId: string | null
      parentDelegationId: string | null
      nextDelegationDepth: number
      ancestorResponsibleEmployeeIds: readonly string[]
      latestDeadlineAt: string | null
    }
  | null
> {
  let nearest: DelegationLineageTable | null = null
  let nearestTaskIndex = -1
  // `agent_work_delegation` is immutable to sara_app (SELECT/INSERT only). The complete parent
  // Task ancestry was locked above in this transaction, so lineage reads need no row lock.
  for (let index = 0; index < tasks.length; index += 1) {
    const task = tasks[index]!
    const rows = await trx
      .selectFrom('agent_work_delegation')
      .select([
        'id',
        'tenant_id',
        'parent_work_type',
        'parent_work_id',
        'delegated_work_type',
        'delegated_work_id',
        'responsible_employee_id',
        'root_delegation_id',
        'parent_delegation_id',
        'delegation_depth',
        'deadline_at',
      ])
      .where('tenant_id', '=', command.tenantId)
      .where('delegated_work_type', '=', 'task')
      .where('delegated_work_id', '=', task.id)
      .execute()
    if (rows.length > 1) return null
    if (rows.length === 1) {
      nearest = rows[0] as DelegationLineageTable
      nearestTaskIndex = index
      break
    }
  }

  const taskIds = new Set(tasks.map((task) => task.id))
  const taskDeadlines = tasks.map((task) => task.due_date)
  if (!nearest) {
    const latestDeadlineAt = minIso(taskDeadlines)
    if (latestDeadlineAt === undefined) return null
    return {
      rootWorkRef: { type: 'task', id: tasks[tasks.length - 1]!.id },
      rootDelegationId: null,
      parentDelegationId: null,
      nextDelegationDepth: 1,
      ancestorResponsibleEmployeeIds: [command.actorEmployeeId],
      latestDeadlineAt,
    }
  }

  if (
    nearest.delegated_work_id !== tasks[nearestTaskIndex]!.id ||
    nearest.parent_work_type !== 'task' ||
    nearest.parent_work_id !== tasks[nearestTaskIndex]!.parent_task_id ||
    !Number.isInteger(nearest.delegation_depth) ||
    nearest.delegation_depth < 1 ||
    nearest.delegation_depth > DEFAULT_MAX_DELEGATION_DEPTH
  ) {
    return null
  }

  const lineageRows: DelegationLineageTable[] = [nearest]
  const seen = new Set<string>([nearest.id])
  let parentId = nearest.parent_delegation_id
  while (parentId !== null && lineageRows.length <= DEFAULT_MAX_DELEGATION_DEPTH) {
    if (seen.has(parentId)) return null
    seen.add(parentId)
    const parent = await trx
      .selectFrom('agent_work_delegation')
      .select([
        'id',
        'tenant_id',
        'parent_work_type',
        'parent_work_id',
        'delegated_work_type',
        'delegated_work_id',
        'responsible_employee_id',
        'root_delegation_id',
        'parent_delegation_id',
        'delegation_depth',
        'deadline_at',
      ])
      .where('tenant_id', '=', command.tenantId)
      .where('id', '=', parentId)
      .executeTakeFirst()
    if (!parent) return null
    lineageRows.push(parent as DelegationLineageTable)
    parentId = parent.parent_delegation_id
  }
  if (parentId !== null) return null

  const root = lineageRows[lineageRows.length - 1]!
  if (
    root.id !== nearest.root_delegation_id ||
    root.parent_delegation_id !== null ||
    root.delegation_depth !== 1 ||
    root.root_delegation_id !== root.id ||
    root.parent_work_type !== 'task' ||
    !taskIds.has(root.parent_work_id)
  ) {
    return null
  }
  for (let index = 0; index < lineageRows.length; index += 1) {
    const row = lineageRows[index]!
    const expectedDepth = nearest.delegation_depth - index
    if (
      row.delegated_work_type !== 'task' ||
      row.parent_work_type !== 'task' ||
      !taskIds.has(row.parent_work_id) ||
      row.root_delegation_id !== root.id ||
      row.delegation_depth !== expectedDepth ||
      (index < lineageRows.length - 1 && row.parent_delegation_id !== lineageRows[index + 1]!.id)
    ) {
      return null
    }
  }
  const responsibleIds = [...lineageRows]
    .reverse()
    .map((row) => row.responsible_employee_id)
  if (!responsibleIds.includes(command.actorEmployeeId)) return null

  const latestDeadlineAt = minIso([...taskDeadlines, ...lineageRows.map((row) => row.deadline_at)])
  if (latestDeadlineAt === undefined) return null
  return {
    rootWorkRef: { type: 'task', id: root.parent_work_id },
    rootDelegationId: root.id,
    parentDelegationId: nearest.id,
    nextDelegationDepth: nearest.delegation_depth + 1,
    ancestorResponsibleEmployeeIds: [...new Set(responsibleIds)],
    latestDeadlineAt,
  }
}

/**
 * Loads one transaction-bound accountable-task admission snapshot. Every missing, stale, ambiguous,
 * or out-of-tenant authority source returns null; no model-supplied identity or budget is promoted
 * into an authoritative value.
 */
export async function loadCoreEngineDelegationAdmissionSnapshotInTransaction(
  trx: Transaction<Database>,
  command: CoreEngineDelegateWorkCommand,
  options: AdmissionSnapshotOptions
): Promise<CoreEngineDelegationAuthoritySnapshot | null> {
  if (
    command.subprocessId !== null ||
    command.request.work_kind !== 'accountable_task' ||
    command.actorEmployeeId === command.request.target_employee_id
  ) {
    return null
  }

  const relationsReady = options.authorityRelationsReady
    ? await options.authorityRelationsReady(trx)
    : await hasAdmissionRelations(trx)
  if (!relationsReady) return null

  const session = await lockDelegationAdmissionSession(agentSessionScope(command.tenantId, trx), { sessionId: command.sessionId })
  if (
    !session ||
    session.agent_id !== command.actorEmployeeId ||
    session.session_version !== command.expectedSessionVersion ||
    session.active_run_id !== command.runId ||
    session.source_entity_type !== 'task' ||
    session.session_type !== 'task' ||
    session.agent_loop_version !== 'canonical'
  ) {
    return null
  }

  const run = await lockDelegationAdmissionRun(agentSessionScope(command.tenantId, trx), { sessionId: command.sessionId, runId: command.runId })
  if (
    !run ||
    run.agent_loop_version !== 'canonical' ||
    run.finished_at !== null ||
    run.lease_owner !== command.runLeaseOwner ||
    Number(run.lease_generation) !== command.runLeaseGeneration ||
    !run.lease_expires_at ||
    session.policy_id !== run.policy_id
  ) {
    return null
  }

  const step = await lockDelegationAdmissionStep(agentSessionScope(command.tenantId, trx), { runId: command.runId, stepId: command.stepId })
  if (!step || step.tool_call_id !== command.toolCallId) return null

  const taskChain = await loadTaskChainInTransaction(trx, command, session.source_entity_id)
  if (!taskChain) return null
  const parentTask = taskChain.tasks[0]!
  // TaskService.createWithinTransaction currently rejects any parent that is itself a child.
  // Fail closed rather than attest nested delegation depth the canonical writer cannot persist.
  if (parentTask.parent_task_id !== null) return null

  const current = await currentDelegationPolicies(trx, command.tenantId, command.actorEmployeeId,
    command.request.target_employee_id, parentTask.hat_id, command.activeHatId)
  if (!current) return null
  const { team, requesterAgent, responsibleAgent, activeHatId, requesterPolicyId,
    requesterToolAuthority, responsibleToolAuthority } = current
  // The session/run policy_id FK names taskslab_policy, while the effective tool authority is
  // ai_policy. Only the server-written run snapshot can pin the latter across a provider call.
  const runToolScope = run.tool_scope_snapshot_json
  const pinnedAiPolicyId =
    runToolScope &&
    typeof runToolScope === 'object' &&
    !Array.isArray(runToolScope) &&
    runToolScope.schema === 'canonical_agent_tool_scope_snapshot.v1' &&
    runToolScope.source_type === 'task'
      ? runToolScope.effective_ai_policy_id
      : null
  // A changed assignment or a legacy run without this exact pin cannot delegate with stale grants.
  if (
    typeof pinnedAiPolicyId !== 'string' ||
    !requesterPolicyId ||
    requesterPolicyId !== pinnedAiPolicyId
  ) {
    return null
  }
  // The budget policy is a read-only ceiling snapshot for sara_app, not the admission mutex.
  // loadTaskChainInTransaction already locks this parent Task in the same transaction; target
  // capacity is separately serialized before the canonical Task write.
  const tenantBudget = await trx
    .selectFrom('agent_subprocess_budget_policy')
    .selectAll()
    .where('scope', '=', 'tenant')
    .where('tenant_id', '=', command.tenantId)
    .executeTakeFirst()
  let budgetPolicy = tenantBudget
  if (!budgetPolicy) {
    budgetPolicy = await trx
      .selectFrom('agent_subprocess_budget_policy')
      .selectAll()
      .where('scope', '=', 'platform')
      .executeTakeFirst()
  }
  // A tenant row is the specificity winner even when disabled; a disabled winner does not fall
  // through to the platform row. The platform row was queried only when no tenant row existed.
  if (!budgetPolicy?.enabled) return null
  const budgetValues = [
    budgetPolicy.per_subprocess_input_tokens,
    budgetPolicy.per_subprocess_output_tokens,
    budgetPolicy.per_subprocess_tool_calls,
    budgetPolicy.per_subprocess_cost_micros,
  ].map(nonNegativeSafeInteger)
  if (budgetValues.some((value) => value === null)) return null
  const [inputTokens, outputTokens, toolCalls, costMicros] = budgetValues as [
    number,
    number,
    number,
    number,
  ]
  const budget: DelegationAuthority['budget'] = { inputTokens, outputTokens, toolCalls, costMicros }

  const lineage = await loadDelegationLineageInTransaction(
    trx as unknown as Transaction<DelegationDatabase>,
    command,
    taskChain.tasks
  )
  if (!lineage) return null

  const requesterEligibility: DelegationTeamEligibilitySnapshot = {
    source: 'authoritative_team_registry',
    tenantId: command.tenantId,
    employeeId: command.actorEmployeeId,
    agentStatus: statusValue(requesterAgent.status) ?? 'disabled',
    membershipEnabled: true,
    canDelegateWork: true,
    canReceiveDelegatedWork: true,
    capacityAvailable: true,
    conflictFreeForReview: true,
    teamConfigId: team.id,
    teamConfigVersion: team.version,
    teamConfigHash: team.hash,
    effectiveAuthority: toEffectiveAuthority(requesterToolAuthority, budget),
  }
  const responsibleEligibility: DelegationTeamEligibilitySnapshot = {
    source: 'authoritative_team_registry',
    tenantId: command.tenantId,
    employeeId: command.request.target_employee_id,
    agentStatus: statusValue(responsibleAgent.status) ?? 'disabled',
    membershipEnabled: true,
    canDelegateWork: true,
    canReceiveDelegatedWork: true,
    capacityAvailable: true,
    conflictFreeForReview: true,
    teamConfigId: team.id,
    teamConfigVersion: team.version,
    teamConfigHash: team.hash,
    effectiveAuthority: toEffectiveAuthority(responsibleToolAuthority, budget),
  }

  // This callback acquires the same advisory target-capacity lock used again by persistence. It
  // runs before returning an eligibility claim and the lock remains held through the task write.
  await options.assertCapacityAvailable()
  // Authority captures its application timestamp before this transaction. Capacity lock
  // acquisition may wait past lease expiry, so validate the exact owner/generation against DB time
  // after that wait and before returning an admissible snapshot.
  const runLeaseIsCurrent = options.runLeaseIsCurrent
    ? await options.runLeaseIsCurrent(trx, command)
    : await hasCurrentRunLeaseInTransaction(trx, command)
  if (!runLeaseIsCurrent) return null

  return {
    tenantId: command.tenantId,
    requesterEmployeeId: command.actorEmployeeId,
    activeHatId,
    sessionId: session.id,
    sessionVersion: session.session_version,
    runId: run.id,
    runLeaseOwner: run.lease_owner ?? '',
    runLeaseGeneration: Number(run.lease_generation),
    runLeaseExpiresAt: validIso(run.lease_expires_at) ?? '',
    runFinishedAt: run.finished_at ? validIso(run.finished_at) : null,
    stepId: step.id,
    toolCallId: step.tool_call_id,
    subprocessId: null,
    agentLoopVersion: 'canonical',
    rootWorkRef: lineage.rootWorkRef,
    parentWorkRef: { type: 'task', id: parentTask.id },
    rootDelegationId: lineage.rootDelegationId,
    parentDelegationId: lineage.parentDelegationId,
    nextDelegationDepth: lineage.nextDelegationDepth,
    ancestorResponsibleEmployeeIds: lineage.ancestorResponsibleEmployeeIds,
    requesterEligibility,
    responsibleEligibility,
    reviewerEmployeeId: command.actorEmployeeId,
    reviewerEligibility: requesterEligibility,
    responseOwnerEmployeeId: command.actorEmployeeId,
    responseOwnerEligibility: requesterEligibility,
    backgroundChoreAllowed: false,
    maxDelegationDepth: DEFAULT_MAX_DELEGATION_DEPTH,
    latestDeadlineAt: lineage.latestDeadlineAt,
  }
}

/** Exported for focused allow/deny tests without weakening the transaction-bound loader. */
export function delegationAdmissionPolicyAuthority(input: {
  policyAllowedTools: unknown
  policyDataScope: unknown
  budget: DelegationAuthority['budget']
}): DelegationAuthority {
  const authority = deriveTaskPolicyAuthority({
    policyAllowedTools: policyToolsForCanonicalScope(input.policyAllowedTools),
    policyDataScope: input.policyDataScope,
  })
  return toEffectiveAuthority(authority, input.budget ?? ZERO_BUDGET)
}

// Admission and execution use the same live team and policy resolution. The immutable
// delegation only narrows those rights. It cannot restore a revoked grant on resume.
async function currentDelegationPolicies(trx: Transaction<Database>, tenantId: string,
  requesterId: string, responsibleId: string, parentHatId: string, originHatId: string) {
  const activeTeams = await trx
    .selectFrom('team_config')
    .select(['id', 'version', 'hash'])
    .where('tenant_id', '=', tenantId)
    .where('status', '=', 'active')
    .forUpdate()
    .execute()
  if (activeTeams.length !== 1) return null
  const team = activeTeams[0]!
  if (
    !team.id ||
    !Number.isInteger(team.version) ||
    team.version <= 0 ||
    typeof team.hash !== 'string' ||
    team.hash.length === 0
  ) {
    return null
  }

  const memberIds = [requesterId, responsibleId]
  const memberships = await trx
    .selectFrom('agent_team_membership')
    .select(['agent_id', 'is_enabled'])
    .where('team_config_id', '=', team.id)
    .where('agent_id', 'in', memberIds)
    .forUpdate()
    .execute()
  if (
    memberships.length !== 2 ||
    new Set(memberships.map((membership) => membership.agent_id)).size !== 2 ||
    memberships.some((membership) => membership.is_enabled !== true)
  ) {
    return null
  }

  const agents = await trx
    .selectFrom('agent')
    .select(['id', 'tenant_id', 'status', 'policy_id', 'hat_id'])
    .where('tenant_id', '=', tenantId)
    .where('id', 'in', memberIds)
    .forUpdate()
    .execute()
  if (
    agents.length !== 2 ||
    new Set(agents.map((agent) => agent.id)).size !== 2 ||
    agents.some((agent) => agent.status !== 'active')
  ) {
    return null
  }
  const agentById = new Map(agents.map((agent) => [agent.id, agent]))
  const requesterAgent = agentById.get(requesterId)
  const responsibleAgent = agentById.get(responsibleId)
  if (!requesterAgent || !responsibleAgent) return null
  const activeHatId = requesterAgent.hat_id ?? parentHatId
  if (activeHatId !== originHatId) return null

  const requesterPolicyId = await resolveTargetPolicyIdInTransaction(trx, {
    tenantId,
    employeeId: requesterAgent.id,
    activeHatId,
    agentPolicyId: requesterAgent.policy_id,
  })
  const requesterPolicy = await loadPolicyById(trx, tenantId, requesterPolicyId)
  if (!requesterPolicy) return null
  const responsiblePolicyId = await resolveTargetPolicyIdInTransaction(trx, {
    tenantId,
    employeeId: responsibleAgent.id,
    activeHatId,
    agentPolicyId: responsibleAgent.policy_id,
  })
  const responsiblePolicy = await loadPolicyById(trx, tenantId, responsiblePolicyId)
  if (!responsiblePolicy) return null

  const requesterToolAuthority = deriveTaskPolicyAuthority({
    policyAllowedTools: policyToolsForCanonicalScope(requesterPolicy.allowed_tools),
    policyDataScope: requesterPolicy.data_scope,
  })
  const responsibleToolAuthority = deriveTaskPolicyAuthority({
    policyAllowedTools: policyToolsForCanonicalScope(responsiblePolicy.allowed_tools),
    policyDataScope: responsiblePolicy.data_scope,
  })

  return { team, requesterAgent, responsibleAgent, activeHatId, requesterPolicyId,
    requesterToolAuthority, responsibleToolAuthority }
}

export async function checkDelegatedAction(db: Kysely<Database>, tenantId: string, agentId: string,
  taskId: string, toolName: string, received: DelegationReceipt | undefined) {
  return db.transaction().execute(async trx => {
    const scoped = trx as unknown as Transaction<Database & { agent_work_delegation: DelegationLineageTable & {
      requester_employee_id: string; origin_hat_id: string; allowed_tools_json: string[]; denied_tools_json: string[]
    } }>
    const rows = await scoped.selectFrom('agent_work_delegation')
      .select(['id', 'parent_work_id', 'responsible_employee_id', 'requester_employee_id',
        'origin_hat_id', 'allowed_tools_json', 'denied_tools_json'])
      .where('tenant_id', '=', tenantId).where('delegated_work_type', '=', 'task')
      .where('delegated_work_id', '=', taskId).execute()
    if (!rows.length && !received) return 'not_delegated'
    const grant = rows[0]
    if (rows.length !== 1 || !grant || grant.responsible_employee_id !== agentId ||
        received?.delegation_id !== grant.id || received.delegated_task_id !== taskId) return 'unverified'
    const tool = normalizeLegacyToolName(toolName)
    if (!grant.allowed_tools_json.some(name => normalizeLegacyToolName(name) === tool) ||
        grant.denied_tools_json.some(name => normalizeLegacyToolName(name) === tool)) return 'denied'
    const tasks = await trx.selectFrom('task')
      .select(['id', 'parent_task_id', 'assigned_agent_id', 'hat_id', 'title', 'description', 'control_state'])
      .where('tenant_id', '=', tenantId).where('id', 'in', [taskId, grant.parent_work_id])
      .where('deleted_at', 'is', null).orderBy('id').forUpdate().execute()
    const worker = tasks.find(row => row.id === taskId)
    const parent = tasks.find(row => row.id === grant.parent_work_id)
    if (!worker || !parent || worker.parent_task_id !== parent.id || worker.assigned_agent_id !== agentId ||
        parent.assigned_agent_id !== grant.requester_employee_id || parent.hat_id !== grant.origin_hat_id ||
        worker.hat_id !== grant.origin_hat_id || worker.control_state !== 'active' ||
        parent.control_state !== 'active') return 'denied'
    const mandate = await trx.selectFrom('task_responsibility_mandate').select('responsible_employee_id')
      .where('tenant_id', '=', tenantId).where('task_id', '=', taskId).forUpdate().executeTakeFirst()
    if (mandate && mandate.responsible_employee_id !== agentId) return 'denied'
    const current = await currentDelegationPolicies(trx, tenantId, grant.requester_employee_id,
      agentId, parent.hat_id, grant.origin_hat_id)
    if (!current || !current.requesterToolAuthority.allowed_tools.includes(tool) ||
        !current.responsibleToolAuthority.allowed_tools.includes(tool)) return 'denied'
    const instructions = await readDelegationInstructions(trx, tenantId, taskId, grant.requester_employee_id)
    return delegationReceipt(grant.id, worker, instructions).task_version === received.task_version
      ? 'current' : 'changed'
  })
}
