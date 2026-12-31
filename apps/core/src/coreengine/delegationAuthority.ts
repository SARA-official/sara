import { createHash, randomUUID } from 'node:crypto'

import { z } from 'zod'

import {
  EMPLOYEE_DELEGATION_ACTION,
  EMPLOYEE_DELEGATION_CONTRACT_VERSION,
  EMPLOYEE_DELEGATION_INTENT,
  EmployeeDelegationError,
  delegateWorkRequestSchema,
  narrowDelegationBudget,
  prepareEmployeeDelegation,
  strictCanonicalDelegationJson,
  type DelegateWorkRequest,
  type DelegatedObjectRef,
  type DelegationAuthority,
  type DelegationExplicitRef,
  type DelegationTeamEligibilitySnapshot,
  type EmployeeDelegationEnvelope,
} from '../coordination/delegation'
import { normalizeLegacyToolName } from '../ai-employees/canonical/legacy-tool-names'
import { DELEGATED_ROOT_REPORTING_READY } from '../coordination/delegation/reporting'
import { DELEGATED_TASK_RESULT_DELIVERY_READY } from '../coordination/delegation/resultDelivery'
import {
  COREENGINE_DELEGATION_PERSISTENCE_READY,
  coreEngineDelegationPersistencePort,
} from './delegationPersistencePorts'

export interface CoreEngineDelegateWorkCommand {
  tenantId: string
  actorEmployeeId: string
  activeHatId: string
  sessionId: string
  expectedSessionVersion: number
  runId: string
  runLeaseOwner: string
  runLeaseGeneration: number
  stepId: string
  toolCallId: string
  subprocessId: string | null
  request: DelegateWorkRequest
}

export interface CoreEngineDelegateWorkIntent {
  type: typeof EMPLOYEE_DELEGATION_INTENT
  command: CoreEngineDelegateWorkCommand
}

/**
 * Every field is loaded and locked by the future canonical transaction implementation. Model
 * payloads never supply routing, lineage, policy snapshots, or work-object identity.
 */
export interface CoreEngineDelegationAuthoritySnapshot {
  tenantId: string
  requesterEmployeeId: string
  activeHatId: string
  sessionId: string
  sessionVersion: number
  runId: string
  runLeaseOwner: string
  runLeaseGeneration: number
  runLeaseExpiresAt: string
  runFinishedAt: string | null
  stepId: string
  toolCallId: string
  subprocessId: string | null
  agentLoopVersion: 'canonical'
  rootWorkRef: DelegatedObjectRef
  parentWorkRef: DelegatedObjectRef
  rootDelegationId: string | null
  parentDelegationId: string | null
  nextDelegationDepth: number
  ancestorResponsibleEmployeeIds: readonly string[]
  requesterEligibility: DelegationTeamEligibilitySnapshot
  responsibleEligibility: DelegationTeamEligibilitySnapshot
  reviewerEmployeeId: string | null
  reviewerEligibility: DelegationTeamEligibilitySnapshot | null
  responseOwnerEmployeeId: string
  responseOwnerEligibility: DelegationTeamEligibilitySnapshot
  backgroundChoreAllowed: boolean
  maxDelegationDepth: number
  latestDeadlineAt: string | null
}

export type CoreEngineDelegatedWorkMutation =
  | {
      canonicalOwner: 'task'
      operation: 'create_child_task'
      taskId: string
      tenantId: string
      parentTaskId: string
      assignedEmployeeId: string
      hatId: string
      agentLoopVersion: 'canonical'
      title: string
      objective: string
      definitionOfDone: readonly string[]
      deadlineAt: string
    }
  | {
      canonicalOwner: 'ai_chore'
      operation: 'create_background_chore'
      choreId: string
      tenantId: string
      assignedEmployeeId: string
      agentLoopVersion: 'canonical'
      originWorkRef: DelegatedObjectRef
      originSessionId: string
      originRunId: string
      title: string
      objective: string
      definitionOfDone: readonly string[]
      deadlineAt: string
    }

export interface CoreEngineDelegationPolicyEvidence {
  decision: 'allow'
  policy_key: 'core.agent_coordination.work.delegate.v1'
  authority: 'coreengine'
  requester_employee_id: string
  responsible_employee_id: string
  reviewer_employee_id: string | null
  response_owner_employee_id: string
  team_registry_snapshots: readonly {
    role: 'requester' | 'responsible' | 'reviewer' | 'response_owner'
    employee_id: string
    team_config_id: string
    team_config_version: number
    team_config_hash: string
  }[]
  effective_authority: DelegationAuthority
}

export interface CoreEngineDelegateWorkAction {
  type: typeof EMPLOYEE_DELEGATION_ACTION
  actionLogId: string
  idempotencyKey: string
  requestFingerprint: string
  correlationId: string
  originFence: {
    tenantId: string
    actorEmployeeId: string
    activeHatId: string
    sessionId: string
    sessionVersion: number
    runId: string
    runLeaseOwner: string
    runLeaseGeneration: number
    stepId: string
    toolCallId: string
  }
  workMutation: CoreEngineDelegatedWorkMutation
  delegation: EmployeeDelegationEnvelope
  policyEvidence: CoreEngineDelegationPolicyEvidence
}

export interface PersistedCoreEngineDelegation {
  actionLogId: string
  action: CoreEngineDelegateWorkAction
}

/**
 * The implementation must serialize the exact tenant/requester/idempotency namespace and keep all
 * writes in one database transaction. Supported work is created through its canonical writer;
 * unsupported work-owner kinds fail closed. The immutable delegation contract and action_log are
 * inserted atomically with that work object and its policy evidence.
 */
export interface CoreEngineDelegationTransaction {
  findPersistedDelegation(input: {
    tenantId: string
    requesterEmployeeId: string
    idempotencyKey: string
  }): Promise<PersistedCoreEngineDelegation | null>
  loadAuthoritativeSnapshot(
    command: CoreEngineDelegateWorkCommand
  ): Promise<CoreEngineDelegationAuthoritySnapshot | null>
  persistDelegation(input: {
    intent: CoreEngineDelegateWorkIntent
    action: CoreEngineDelegateWorkAction
    snapshot: CoreEngineDelegationAuthoritySnapshot
  }): Promise<void>
}

export interface CoreEngineDelegationTransactionPort {
  transaction<T>(operation: (trx: CoreEngineDelegationTransaction) => Promise<T>): Promise<T>
}

export type CoreEngineDelegationRejectionCode =
  | 'DELEGATION_CONTRACT_INVALID'
  | 'DELEGATION_FEATURE_DISABLED'
  | 'DELEGATION_IDEMPOTENCY_MISMATCH'
  | 'DELEGATION_LINEAGE_INVALID'
  | 'DELEGATION_POLICY_DENIED'
  | 'DELEGATION_PRINCIPAL_FORBIDDEN'
  | 'DELEGATION_RUNTIME_FENCE_MISMATCH'

export interface CoreEnginePermittedAuthorityIntersection {
  mandate_scopes: string[]
  allowed_tools: string[]
  data_scopes: string[]
  write_scopes: string[]
}

export type CoreEngineDelegateWorkResult =
  | {
      status: 'accepted' | 'duplicate'
      actionLogId: string
      delegationId: string
      delegatedWorkRef: DelegatedObjectRef
      idempotencyKey: string
      correlationId: string
    }
  | {
      status: 'rejected'
      code: CoreEngineDelegationRejectionCode
      message: string
      idempotencyKey: string
      correlationId: string
      permittedAuthorityIntersection?: CoreEnginePermittedAuthorityIntersection
    }

export interface CoreEngineDelegationAuthorityOptions {
  /** Remains false until P11/P16 and an authoritative runtime, team, budget, and capacity snapshot land. */
  creationReady: boolean
  transactionPort?: CoreEngineDelegationTransactionPort
  now?: () => Date
  idFactory?: () => string
}

export interface ComposeCoreEngineDelegationAuthorityInput {
  /** True only when the canonical P11 result-delivery owner is integrated. */
  resultDeliveryReady?: boolean
  /** True only when the canonical P16 reporting owner is integrated. */
  reportingReady?: boolean
  /** True only when P17 persistence and its authoritative admission snapshot are integrated. */
  delegationPersistenceReady?: boolean
  transactionPort?: CoreEngineDelegationTransactionPort
  now?: () => Date
  idFactory?: () => string
}

export const COREENGINE_DELEGATION_INVALID_CONTRACT_IDEMPOTENCY_KEY = createHash('sha256')
  .update('coreengine.agent_coordination.work.delegate.v1:invalid-contract')
  .digest('hex')

export const COREENGINE_DELEGATION_CAPACITY_LIMIT_REACHED =
  'COREENGINE_DELEGATION_CAPACITY_LIMIT_REACHED'

const uuid = z.string().uuid()
const runtimeIdentitySchema = z
  .object({
    tenantId: uuid,
    actorEmployeeId: uuid,
    activeHatId: uuid,
    sessionId: uuid,
    expectedSessionVersion: z.number().int().nonnegative(),
    runId: uuid,
    runLeaseOwner: z.string().trim().min(1).max(256),
    runLeaseGeneration: z.number().int().positive(),
    stepId: uuid,
    toolCallId: z.string().trim().min(1).max(256),
    subprocessId: uuid.nullable(),
  })
  .strict()

export function canonicalDelegationJson(value: unknown): string {
  return strictCanonicalDelegationJson(value)
}

export function coreEngineDelegationIdempotencyKey(command: CoreEngineDelegateWorkCommand): string {
  return createHash('sha256')
    .update(
      canonicalDelegationJson({
        authority: 'coreengine.agent_coordination.work.delegate.v1',
        tenant_id: command.tenantId,
        actor_employee_id: command.actorEmployeeId,
        active_hat_id: command.activeHatId,
        session_id: command.sessionId,
        session_version: command.expectedSessionVersion,
        run_id: command.runId,
        run_lease_owner: command.runLeaseOwner,
        run_lease_generation: command.runLeaseGeneration,
        step_id: command.stepId,
        tool_call_id: command.toolCallId,
        request: command.request,
      })
    )
    .digest('hex')
}

export function coreEngineDelegationRequestFingerprint(request: DelegateWorkRequest): string {
  return createHash('sha256').update(canonicalDelegationJson(request)).digest('hex')
}

export function coreEngineDelegationCorrelationId(command: CoreEngineDelegateWorkCommand): string {
  return `${command.runId}:${command.stepId}:${command.toolCallId}`
}

function rejected(
  command: CoreEngineDelegateWorkCommand,
  code: CoreEngineDelegationRejectionCode,
  message: string,
  idempotencyKey: string,
  correlationId: string,
  permittedAuthorityIntersection?: CoreEnginePermittedAuthorityIntersection
): CoreEngineDelegateWorkResult {
  return {
    status: 'rejected',
    code,
    message,
    idempotencyKey,
    correlationId,
    ...(permittedAuthorityIntersection ? { permittedAuthorityIntersection } : {}),
  }
}

function permittedAuthorityIntersection(
  snapshot: CoreEngineDelegationAuthoritySnapshot
): CoreEnginePermittedAuthorityIntersection {
  const requester = snapshot.requesterEligibility.effectiveAuthority
  const responsible = snapshot.responsibleEligibility.effectiveAuthority
  const intersection = (left: readonly string[], right: readonly string[]) => {
    const rightSet = new Set(right)
    return [...new Set(left.filter((value) => rightSet.has(value)))].sort()
  }
  const deniedTools = new Set(
    [...requester.deniedTools, ...responsible.deniedTools].map((tool) =>
      normalizeLegacyToolName(String(tool))
    )
  )
  const allowedTools = intersection(
    requester.allowedTools.map((tool) => normalizeLegacyToolName(String(tool))),
    responsible.allowedTools.map((tool) => normalizeLegacyToolName(String(tool)))
  ).filter((tool) => !deniedTools.has(tool))

  return {
    mandate_scopes: intersection(requester.mandateScopes, responsible.mandateScopes),
    allowed_tools: allowedTools,
    data_scopes: intersection(requester.dataScopes, responsible.dataScopes),
    write_scopes: intersection(requester.writeScopes, responsible.writeScopes),
  }
}

function foundationRejectionCode(
  error: EmployeeDelegationError
): CoreEngineDelegationRejectionCode {
  switch (error.code) {
    case 'DELEGATION_SUBPROCESS_PROHIBITED':
    case 'DELEGATION_PRINCIPAL_MISMATCH':
      return 'DELEGATION_PRINCIPAL_FORBIDDEN'
    case 'DELEGATION_CYCLE_DETECTED':
    case 'DELEGATION_DEPTH_EXCEEDED':
      return 'DELEGATION_LINEAGE_INVALID'
    case 'DELEGATION_IDEMPOTENCY_CONFLICT':
    case 'DELEGATION_CORRELATION_MISMATCH':
      return 'DELEGATION_IDEMPOTENCY_MISMATCH'
    case 'DELEGATION_EMPLOYEE_INELIGIBLE':
    case 'DELEGATION_SCOPE_WIDENING':
    case 'DELEGATION_BUDGET_EXCEEDED':
      return 'DELEGATION_POLICY_DENIED'
    default:
      return 'DELEGATION_CONTRACT_INVALID'
  }
}

function validateOriginFence(
  command: CoreEngineDelegateWorkCommand,
  snapshot: CoreEngineDelegationAuthoritySnapshot,
  now: Date
): string | null {
  if (
    snapshot.tenantId !== command.tenantId ||
    snapshot.requesterEmployeeId !== command.actorEmployeeId ||
    snapshot.activeHatId !== command.activeHatId ||
    snapshot.sessionId !== command.sessionId ||
    snapshot.sessionVersion !== command.expectedSessionVersion ||
    snapshot.runId !== command.runId ||
    snapshot.runLeaseOwner !== command.runLeaseOwner ||
    snapshot.runLeaseGeneration !== command.runLeaseGeneration ||
    snapshot.stepId !== command.stepId ||
    snapshot.toolCallId !== command.toolCallId ||
    snapshot.subprocessId !== command.subprocessId
  ) {
    return 'tenant, employee, hat, session, run, lease owner/generation, step, and tool-call fence must match exactly'
  }
  if (snapshot.agentLoopVersion !== 'canonical' || snapshot.subprocessId !== null) {
    return 'employee delegation requires the canonical employee loop and forbids subprocess execution'
  }
  const leaseExpiresAt = Date.parse(snapshot.runLeaseExpiresAt)
  if (
    snapshot.runFinishedAt !== null ||
    !Number.isFinite(leaseExpiresAt) ||
    leaseExpiresAt <= now.getTime()
  ) {
    return 'requester run must be unfinished and its exact generation lease must be unexpired'
  }
  if (snapshot.responsibleEligibility.employeeId !== command.request.target_employee_id) {
    return 'target employee must match the server-resolved responsible employee'
  }
  if (
    snapshot.nextDelegationDepth < 1 ||
    !Number.isInteger(snapshot.nextDelegationDepth) ||
    !Number.isInteger(snapshot.maxDelegationDepth) ||
    snapshot.maxDelegationDepth < 1
  ) {
    return 'delegation lineage must contain a valid positive depth and policy maximum'
  }
  const rootShapeValid =
    snapshot.nextDelegationDepth === 1
      ? snapshot.rootDelegationId === null && snapshot.parentDelegationId === null
      : snapshot.rootDelegationId !== null && snapshot.parentDelegationId !== null
  if (!rootShapeValid) {
    return 'root and parent delegation identities must match the authoritative lineage depth'
  }
  if (
    snapshot.ancestorResponsibleEmployeeIds.length === 0 ||
    !snapshot.ancestorResponsibleEmployeeIds.includes(command.actorEmployeeId)
  ) {
    return 'authoritative lineage must include the requester employee ancestry'
  }
  if (command.request.work_kind === 'accountable_task' && snapshot.parentWorkRef.type !== 'task') {
    return 'accountable child tasks require a canonical parent task'
  }
  if (command.request.work_kind === 'background_chore' && !snapshot.backgroundChoreAllowed) {
    return 'background chores are not authorized for this delegation policy'
  }
  const deadlineAt = Date.parse(command.request.deadline_at)
  if (!Number.isFinite(deadlineAt) || deadlineAt <= now.getTime()) {
    return 'delegated work deadline must be in the future'
  }
  if (snapshot.latestDeadlineAt !== null) {
    const latestDeadlineAt = Date.parse(snapshot.latestDeadlineAt)
    if (!Number.isFinite(latestDeadlineAt) || deadlineAt > latestDeadlineAt) {
      return 'delegated work deadline must not exceed the authoritative parent deadline'
    }
  }
  return null
}

function explicitRefs(
  refs: DelegateWorkRequest['context_refs'] | DelegateWorkRequest['evidence_refs']
): DelegationExplicitRef[] {
  return refs.map((ref) => ({
    refType: ref.ref_type,
    refId: ref.ref_id,
    versionRef: ref.version_ref,
  }))
}

function effectiveAuthority(
  request: DelegateWorkRequest,
  snapshot: CoreEngineDelegationAuthoritySnapshot
): DelegationAuthority {
  const deniedTools = [
    ...new Set([
      ...request.denied_tools,
      ...snapshot.requesterEligibility.effectiveAuthority.deniedTools,
      ...snapshot.responsibleEligibility.effectiveAuthority.deniedTools,
    ]),
  ].sort()
  const requestDeniedTools = new Set(
    request.denied_tools.map((tool) => normalizeLegacyToolName(String(tool)))
  )
  const allowedTools =
    request.allowed_tools ??
    permittedAuthorityIntersection(snapshot).allowed_tools.filter(
      (tool) => !requestDeniedTools.has(tool)
    )
  return {
    mandateScopes: request.mandate_scopes,
    allowedTools,
    deniedTools,
    dataScopes: request.data_scopes,
    writeScopes: request.write_scopes,
    budget: narrowDelegationBudget({
      requested: {
        inputTokens: request.budget_requested.input_tokens,
        outputTokens: request.budget_requested.output_tokens,
        toolCalls: request.budget_requested.tool_calls,
        costMicros: request.budget_requested.cost_micros,
      },
      requesterCeiling: snapshot.requesterEligibility.effectiveAuthority.budget,
      responsibleCeiling: snapshot.responsibleEligibility.effectiveAuthority.budget,
    }),
  }
}

function teamRegistryEvidence(
  snapshot: CoreEngineDelegationAuthoritySnapshot
): CoreEngineDelegationPolicyEvidence['team_registry_snapshots'] {
  const values: Array<
    readonly [
      'requester' | 'responsible' | 'reviewer' | 'response_owner',
      DelegationTeamEligibilitySnapshot | null,
    ]
  > = [
    ['requester', snapshot.requesterEligibility],
    ['responsible', snapshot.responsibleEligibility],
    ['reviewer', snapshot.reviewerEligibility],
    ['response_owner', snapshot.responseOwnerEligibility],
  ]
  return values.flatMap(([role, eligibility]) =>
    eligibility
      ? [
          {
            role,
            employee_id: eligibility.employeeId,
            team_config_id: eligibility.teamConfigId,
            team_config_version: eligibility.teamConfigVersion,
            team_config_hash: eligibility.teamConfigHash,
          },
        ]
      : []
  )
}

function buildWorkMutation(input: {
  command: CoreEngineDelegateWorkCommand
  snapshot: CoreEngineDelegationAuthoritySnapshot
  delegatedWorkId: string
}): CoreEngineDelegatedWorkMutation {
  const common = {
    tenantId: input.command.tenantId,
    assignedEmployeeId: input.command.request.target_employee_id,
    agentLoopVersion: 'canonical' as const,
    title: input.command.request.title,
    objective: input.command.request.objective,
    definitionOfDone: input.command.request.definition_of_done,
    deadlineAt: input.command.request.deadline_at,
  }
  if (input.command.request.work_kind === 'accountable_task') {
    return {
      ...common,
      canonicalOwner: 'task',
      operation: 'create_child_task',
      taskId: input.delegatedWorkId,
      parentTaskId: input.snapshot.parentWorkRef.id,
      hatId: input.command.activeHatId,
    }
  }
  return {
    ...common,
    canonicalOwner: 'ai_chore',
    operation: 'create_background_chore',
    choreId: input.delegatedWorkId,
    originWorkRef: input.snapshot.parentWorkRef,
    originSessionId: input.command.sessionId,
    originRunId: input.command.runId,
  }
}

function buildEnvelope(input: {
  command: CoreEngineDelegateWorkCommand
  snapshot: CoreEngineDelegationAuthoritySnapshot
  delegationId: string
  delegatedWorkId: string
  idempotencyKey: string
  correlationId: string
  createdAt: string
}): EmployeeDelegationEnvelope {
  const delegatedWorkType =
    input.command.request.work_kind === 'accountable_task' ? 'task' : 'ai_chore'
  return {
    schemaVersion: EMPLOYEE_DELEGATION_CONTRACT_VERSION,
    delegationId: input.delegationId,
    tenantId: input.command.tenantId,
    workKind: input.command.request.work_kind,
    identities: {
      requesterEmployeeId: input.command.actorEmployeeId,
      responsibleEmployeeId: input.command.request.target_employee_id,
      reviewerEmployeeId: input.snapshot.reviewerEmployeeId,
      responseOwnerEmployeeId: input.snapshot.responseOwnerEmployeeId,
    },
    lineage: {
      rootWorkRef: input.snapshot.rootWorkRef,
      parentWorkRef: input.snapshot.parentWorkRef,
      delegatedWorkRef: { type: delegatedWorkType, id: input.delegatedWorkId },
      rootDelegationId: input.snapshot.rootDelegationId ?? input.delegationId,
      parentDelegationId: input.snapshot.parentDelegationId,
      depth: input.snapshot.nextDelegationDepth,
      ancestorResponsibleEmployeeIds: input.snapshot.ancestorResponsibleEmployeeIds,
    },
    objective: input.command.request.objective,
    definitionOfDone: input.command.request.definition_of_done,
    expectedOutputSchema: input.command.request.expected_output_schema_json,
    contextRefs: explicitRefs(input.command.request.context_refs),
    evidenceRefs: explicitRefs(input.command.request.evidence_refs),
    authority: effectiveAuthority(input.command.request, input.snapshot),
    requesterEligibility: input.snapshot.requesterEligibility,
    responsibleEligibility: input.snapshot.responsibleEligibility,
    reviewerEligibility: input.snapshot.reviewerEligibility,
    responseOwnerEligibility: input.snapshot.responseOwnerEligibility,
    deadlineAt: input.command.request.deadline_at,
    idempotencyKey: input.idempotencyKey,
    correlationId: input.correlationId,
    createdAt: input.createdAt,
  }
}

function exactPersistedReplay(
  persisted: PersistedCoreEngineDelegation,
  command: CoreEngineDelegateWorkCommand,
  idempotencyKey: string,
  requestFingerprint: string
): boolean {
  const action = persisted.action
  return (
    persisted.actionLogId === action.actionLogId &&
    action.type === EMPLOYEE_DELEGATION_ACTION &&
    action.idempotencyKey === idempotencyKey &&
    action.requestFingerprint === requestFingerprint &&
    action.correlationId === coreEngineDelegationCorrelationId(command) &&
    action.originFence.tenantId === command.tenantId &&
    action.originFence.actorEmployeeId === command.actorEmployeeId &&
    action.originFence.activeHatId === command.activeHatId &&
    action.originFence.sessionId === command.sessionId &&
    action.originFence.sessionVersion === command.expectedSessionVersion &&
    action.originFence.runId === command.runId &&
    action.originFence.runLeaseOwner === command.runLeaseOwner &&
    action.originFence.runLeaseGeneration === command.runLeaseGeneration &&
    action.originFence.stepId === command.stepId &&
    action.originFence.toolCallId === command.toolCallId &&
    action.delegation.tenantId === command.tenantId &&
    action.delegation.identities.requesterEmployeeId === command.actorEmployeeId &&
    action.delegation.identities.responsibleEmployeeId === command.request.target_employee_id
  )
}

export interface CoreEngineDelegationRecord {
  id: string
  tenant_id: string
  parent_work_type: string
  parent_work_id: string
  delegated_work_type: string
  delegated_work_id: string
  requester_employee_id: string
  responsible_employee_id: string
  response_owner_employee_id: string
  reviewer_employee_id: string | null
  objective: string
  definition_of_done_json: readonly string[]
  expected_output_schema_json: Readonly<Record<string, unknown>>
  context_refs_json: readonly CoreEngineDelegationRecordRef[]
  evidence_refs_json: readonly CoreEngineDelegationRecordRef[]
  mandate_scopes_json: readonly string[]
  allowed_tools_json: readonly string[]
  denied_tools_json: readonly string[]
  data_scopes_json: readonly string[]
  write_scopes_json: readonly string[]
  budget_json: DelegationAuthority['budget']
  deadline_at: Date
  root_delegation_id: string
  parent_delegation_id: string | null
  delegation_depth: number
  idempotency_key: string
  correlation_id: string
  action_log_id: string
  origin_hat_id: string
  origin_session_id: string
  origin_run_id: string
  origin_step_id: string
  origin_tool_call_id: string
  policy_evidence_json: CoreEngineDelegationPolicyEvidence
  created_at: Date
}

export interface CoreEngineDelegationRecordRef {
  ref_type: string
  ref_id: string
  version_ref: string | null
}

function delegationRecordRefs(
  refs: readonly DelegationExplicitRef[]
): CoreEngineDelegationRecordRef[] {
  return refs.map((ref) => ({
    ref_type: ref.refType,
    ref_id: ref.refId,
    version_ref: ref.versionRef,
  }))
}

/** Exact CoreEngine action -> inert P17 DRAFT row mapping for the future transaction port. */
export function coreEngineDelegationRecord(
  action: CoreEngineDelegateWorkAction
): CoreEngineDelegationRecord {
  const envelope = action.delegation
  return {
    id: envelope.delegationId,
    tenant_id: envelope.tenantId,
    parent_work_type: envelope.lineage.parentWorkRef.type,
    parent_work_id: envelope.lineage.parentWorkRef.id,
    delegated_work_type: envelope.lineage.delegatedWorkRef.type,
    delegated_work_id: envelope.lineage.delegatedWorkRef.id,
    requester_employee_id: envelope.identities.requesterEmployeeId,
    responsible_employee_id: envelope.identities.responsibleEmployeeId,
    response_owner_employee_id: envelope.identities.responseOwnerEmployeeId,
    reviewer_employee_id: envelope.identities.reviewerEmployeeId,
    objective: envelope.objective,
    definition_of_done_json: envelope.definitionOfDone,
    expected_output_schema_json: envelope.expectedOutputSchema,
    context_refs_json: delegationRecordRefs(envelope.contextRefs),
    evidence_refs_json: delegationRecordRefs(envelope.evidenceRefs),
    mandate_scopes_json: envelope.authority.mandateScopes,
    allowed_tools_json: envelope.authority.allowedTools,
    denied_tools_json: envelope.authority.deniedTools,
    data_scopes_json: envelope.authority.dataScopes,
    write_scopes_json: envelope.authority.writeScopes,
    budget_json: envelope.authority.budget,
    deadline_at: new Date(envelope.deadlineAt),
    root_delegation_id: envelope.lineage.rootDelegationId,
    parent_delegation_id: envelope.lineage.parentDelegationId,
    delegation_depth: envelope.lineage.depth,
    idempotency_key: action.idempotencyKey,
    correlation_id: action.correlationId,
    action_log_id: action.actionLogId,
    origin_hat_id: action.originFence.activeHatId,
    origin_session_id: action.originFence.sessionId,
    origin_run_id: action.originFence.runId,
    origin_step_id: action.originFence.stepId,
    origin_tool_call_id: action.originFence.toolCallId,
    policy_evidence_json: action.policyEvidence,
    created_at: new Date(envelope.createdAt),
  }
}

/** Typed CoreEngine authority for model-selected accountable employee delegation. */
export class CoreEngineDelegationAuthority {
  constructor(private readonly options: CoreEngineDelegationAuthorityOptions) {}

  async execute(intent: CoreEngineDelegateWorkIntent): Promise<CoreEngineDelegateWorkResult> {
    if (intent.type !== EMPLOYEE_DELEGATION_INTENT) {
      throw new Error('COREENGINE_DELEGATION_INTENT_UNSUPPORTED')
    }
    const parsedRequest = delegateWorkRequestSchema.safeParse(intent.command.request)
    const identity = runtimeIdentitySchema.safeParse({
      tenantId: intent.command.tenantId,
      actorEmployeeId: intent.command.actorEmployeeId,
      activeHatId: intent.command.activeHatId,
      sessionId: intent.command.sessionId,
      expectedSessionVersion: intent.command.expectedSessionVersion,
      runId: intent.command.runId,
      runLeaseOwner: intent.command.runLeaseOwner,
      runLeaseGeneration: intent.command.runLeaseGeneration,
      stepId: intent.command.stepId,
      toolCallId: intent.command.toolCallId,
      subprocessId: intent.command.subprocessId,
    })
    if (!parsedRequest.success || !identity.success) {
      const issue = !parsedRequest.success
        ? parsedRequest.error.issues[0]
        : !identity.success
          ? identity.error.issues[0]
          : undefined
      return rejected(
        intent.command,
        'DELEGATION_CONTRACT_INVALID',
        issue?.message ?? 'invalid employee delegation command',
        COREENGINE_DELEGATION_INVALID_CONTRACT_IDEMPOTENCY_KEY,
        identity.success
          ? coreEngineDelegationCorrelationId(intent.command)
          : 'invalid-runtime-fence'
      )
    }
    const command = { ...intent.command, request: parsedRequest.data }
    const idempotencyKey = coreEngineDelegationIdempotencyKey(command)
    const requestFingerprint = coreEngineDelegationRequestFingerprint(command.request)
    const correlationId = coreEngineDelegationCorrelationId(command)
    if (command.subprocessId !== null) {
      return rejected(
        command,
        'DELEGATION_PRINCIPAL_FORBIDDEN',
        'subprocess principals cannot delegate accountable employee work',
        idempotencyKey,
        correlationId
      )
    }
    const transactionPort = this.options.transactionPort
    if (!this.options.creationReady || !transactionPort) {
      return rejected(
        command,
        'DELEGATION_FEATURE_DISABLED',
        'employee delegation is disabled until P11 result delivery, P16 reporting, the P17 schema, and the canonical transaction port are integrated',
        idempotencyKey,
        correlationId
      )
    }

    const now = this.options.now?.() ?? new Date()
    const idFactory = this.options.idFactory ?? randomUUID
    // The port throws inside its transaction so capacity denial rolls back before it is mapped.
    const transactionResult = transactionPort.transaction<
      CoreEngineDelegateWorkResult
    >(async (trx) => {
      const existing = await trx.findPersistedDelegation({
        tenantId: command.tenantId,
        requesterEmployeeId: command.actorEmployeeId,
        idempotencyKey,
      })
      if (existing) {
        if (!exactPersistedReplay(existing, command, idempotencyKey, requestFingerprint)) {
          return rejected(
            command,
            'DELEGATION_IDEMPOTENCY_MISMATCH',
            'persisted delegation does not match the exact CoreEngine request identity',
            idempotencyKey,
            correlationId
          )
        }
        return {
          status: 'duplicate',
          actionLogId: existing.actionLogId,
          delegationId: existing.action.delegation.delegationId,
          delegatedWorkRef: existing.action.delegation.lineage.delegatedWorkRef,
          idempotencyKey,
          correlationId,
        }
      }

      const snapshot = await trx.loadAuthoritativeSnapshot(command)
      if (!snapshot) {
        return rejected(
          command,
          'DELEGATION_RUNTIME_FENCE_MISMATCH',
          'authoritative requester, Team Registry, and lineage state is unavailable',
          idempotencyKey,
          correlationId
        )
      }
      const fenceError = validateOriginFence(command, snapshot, now)
      if (fenceError) {
        return rejected(
          command,
          fenceError.includes('background chores')
            ? 'DELEGATION_POLICY_DENIED'
            : fenceError.includes('lineage') || fenceError.includes('root and parent')
              ? 'DELEGATION_LINEAGE_INVALID'
              : 'DELEGATION_RUNTIME_FENCE_MISMATCH',
          fenceError,
          idempotencyKey,
          correlationId
        )
      }

      const delegationId = idFactory()
      const delegatedWorkId = idFactory()
      const actionLogId = idFactory()
      const envelope = buildEnvelope({
        command,
        snapshot,
        delegationId,
        delegatedWorkId,
        idempotencyKey,
        correlationId,
        createdAt: now.toISOString(),
      })
      try {
        prepareEmployeeDelegation({
          context: {
            tenantId: command.tenantId,
            actorEmployeeId: command.actorEmployeeId,
            principalType: 'agent',
            subprocessId: command.subprocessId,
          },
          envelope,
          requesterAuthority: snapshot.requesterEligibility.effectiveAuthority,
          existingEnvelope: null,
          maxDepth: snapshot.maxDelegationDepth,
        })
      } catch (error) {
        if (error instanceof EmployeeDelegationError) {
          return rejected(
            command,
            foundationRejectionCode(error),
            error.message,
            idempotencyKey,
            correlationId,
            error.code === 'DELEGATION_SCOPE_WIDENING'
              ? permittedAuthorityIntersection(snapshot)
              : undefined
          )
        }
        throw error
      }

      const policyEvidence: CoreEngineDelegationPolicyEvidence = {
        decision: 'allow',
        policy_key: 'core.agent_coordination.work.delegate.v1',
        authority: 'coreengine',
        requester_employee_id: command.actorEmployeeId,
        responsible_employee_id: command.request.target_employee_id,
        reviewer_employee_id: snapshot.reviewerEmployeeId,
        response_owner_employee_id: snapshot.responseOwnerEmployeeId,
        team_registry_snapshots: teamRegistryEvidence(snapshot),
        effective_authority: envelope.authority,
      }
      const action: CoreEngineDelegateWorkAction = {
        type: EMPLOYEE_DELEGATION_ACTION,
        actionLogId,
        idempotencyKey,
        requestFingerprint,
        correlationId,
        originFence: {
          tenantId: command.tenantId,
          actorEmployeeId: command.actorEmployeeId,
          activeHatId: command.activeHatId,
          sessionId: command.sessionId,
          sessionVersion: command.expectedSessionVersion,
          runId: command.runId,
          runLeaseOwner: command.runLeaseOwner,
          runLeaseGeneration: command.runLeaseGeneration,
          stepId: command.stepId,
          toolCallId: command.toolCallId,
        },
        workMutation: buildWorkMutation({ command, snapshot, delegatedWorkId }),
        delegation: envelope,
        policyEvidence,
      }
      await trx.persistDelegation({
        intent: { type: EMPLOYEE_DELEGATION_INTENT, command },
        action,
        snapshot,
      })
      return {
        status: 'accepted',
        actionLogId,
        delegationId,
        delegatedWorkRef: envelope.lineage.delegatedWorkRef,
        idempotencyKey,
        correlationId,
      }
    })
    return transactionResult.catch((error: unknown): CoreEngineDelegateWorkResult => {
      if (
        error instanceof Error &&
        error.message === COREENGINE_DELEGATION_CAPACITY_LIMIT_REACHED
      ) {
        return rejected(
          command,
          'DELEGATION_POLICY_DENIED',
          'delegated-work capacity limit reached',
          idempotencyKey,
          correlationId
        )
      }
      throw error
    })
  }
}

/**
 * Composes the delegation authority only when every cross-domain prerequisite has explicitly
 * attested readiness. A transaction port alone is insufficient: result delivery, reporting, and
 * the delegation persistence owner must all be integrated before a model-facing caller can use
 * this authority.
 */
export function composeCoreEngineDelegationAuthority(
  input: ComposeCoreEngineDelegationAuthorityInput = {}
): CoreEngineDelegationAuthority {
  const transactionPort = input.transactionPort
  return new CoreEngineDelegationAuthority({
    creationReady:
      input.resultDeliveryReady === true &&
      input.reportingReady === true &&
      input.delegationPersistenceReady === true &&
      transactionPort !== undefined,
    ...(transactionPort ? { transactionPort } : {}),
    ...(input.now ? { now: input.now } : {}),
    ...(input.idFactory ? { idFactory: input.idFactory } : {}),
  })
}

/** Productive composition site; the live admission snapshot still fails closed on missing relations or authority. */
export const coreEngineDelegationAuthority = composeCoreEngineDelegationAuthority({
  resultDeliveryReady: DELEGATED_TASK_RESULT_DELIVERY_READY,
  reportingReady: DELEGATED_ROOT_REPORTING_READY,
  delegationPersistenceReady: COREENGINE_DELEGATION_PERSISTENCE_READY,
  transactionPort: coreEngineDelegationPersistencePort,
})
