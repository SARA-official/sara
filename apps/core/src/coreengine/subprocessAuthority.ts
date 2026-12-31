import { createHash, randomUUID } from 'node:crypto'

import { z } from 'zod'

import {
  SUBPROCESS_CONTRACT_VERSION,
  SUBPROCESS_CANCEL_ACTION,
  SUBPROCESS_CANCEL_INTENT,
  EVIDENCE_RESEARCH_CHILD_CAPABILITY_GRAPH_REF_TYPE,
  EVIDENCE_RESEARCH_CHILD_SELECTOR_REF,
  EVIDENCE_RESEARCH_CHILD_SOURCE_TURN_REF_TYPE,
  SUBPROCESS_HARD_DENIED_TOOLS,
  SUBPROCESS_SPAWN_ACTION,
  SUBPROCESS_SPAWN_INTENT,
  decideSubprocessCancelVsComplete,
  narrowSubprocessBudget,
  spawnSubprocessRequestSchema,
  subprocessDelegationEnvelopeSchema,
  validateCancelIntentActionCorrelation,
  validateSubprocessCancellationPrecondition,
  validateSpawnIntentActionCorrelation,
  validateSubprocessPolicy,
  type CancelSubprocessActionInput,
  type SpawnSubprocessActionInput,
  type SpawnSubprocessRequest,
  type SpawnSubprocessResult,
  type SubprocessAuthority,
  type SubprocessBudget,
  type SubprocessCancelRaceSnapshot,
  type SubprocessCommandRejected,
  type SubprocessDelegationEnvelope,
  type SubprocessExplicitRef,
  type SubprocessPermittedAuthority,
  type SubprocessPolicyViolation,
} from '../ai-employees/canonical/subprocess'
import type { AgentRuntimeSchemaReadiness } from '../ai-employees/canonical/runtime/schemaReadiness'

/**
 * Fixed log token emitted whenever a subprocess durable path is refused because the relations and
 * columns it writes are not present. It appears nowhere else in the codebase, so
 * `grep COREENGINE_SUBPROCESS_SCHEMA_REFUSED` over a process log finds every such refusal without
 * the reader having to already suspect that a schema dependency exists.
 *
 * This is not decoration. The agent-runtime outage recorded in `TD-034` ran for three days without
 * producing a single searchable line, and that silence is most of why it survived; a refusal that
 * leaves no trace is indistinguishable from no refusal at all. `AGENT_RUNTIME_DURABILITY_REFUSED`
 * is the sibling token for the paths fenced by `assertAgentRuntimeDurabilityAvailable`. This one is
 * separate rather than shared so a subprocess refusal can be isolated from the rest.
 */
export const COREENGINE_SUBPROCESS_SCHEMA_REFUSED_TOKEN =
  'COREENGINE_SUBPROCESS_SCHEMA_REFUSED' as const

/** Stable identifier for the refusing durable path, so an operator can tell spawn from cancel. */
export type CoreEngineSubprocessDurablePath =
  | 'coreengine.subprocess.spawn'
  | 'coreengine.subprocess.cancel'
  | 'coreengine.subprocess.human_cancel'

/**
 * Typed refusal for a subprocess durable path whose schema is not present, deliberately mirroring
 * `AgentRuntimeSchemaUnavailableError`: a fixed `code`, the full `AgentRuntimeSchemaReadiness` that
 * produced it, and the `path` that was blocked.
 *
 * It is constructed and returned as the carrier of a `status: 'rejected'` result rather than thrown.
 * `execute`/`executeCancel` fail closed by RESOLVING — `subprocessSpawnGuardOrdering.test.ts` case 2
 * asserts exactly that for the activation guard, and the model-facing adapter
 * (`ai-employees/canonical/tools/executor/subprocessTools.ts:59`) turns a rejected result into a
 * policy-denied tool error but has no handler for a thrown one. Callers distinguish this refusal
 * from every other rejection by its own `SUBPROCESS_SCHEMA_UNAVAILABLE` code; they never have to
 * match on message text.
 */
export class CoreEngineSubprocessSchemaUnavailableError extends Error {
  readonly code = 'SUBPROCESS_SCHEMA_UNAVAILABLE' as const

  readonly path: CoreEngineSubprocessDurablePath

  constructor(
    readonly readiness: AgentRuntimeSchemaReadiness,
    path: CoreEngineSubprocessDurablePath
  ) {
    super(
      `CoreEngine subprocess durability is unavailable: ${readiness.reason} ` +
        `(blocked durable path: ${path})`
    )
    this.name = 'CoreEngineSubprocessSchemaUnavailableError'
    this.path = path
  }
}

/**
 * Read-only schema census exposed by a transaction port, consulted BEFORE the port is ever entered.
 *
 * It is declared on the port rather than as a free-standing authority option on purpose. Only a port
 * knows which database it would write to, so only a port can answer whether that database carries
 * the relations and columns the write needs. Making it optional keeps every in-memory double in the
 * existing suites valid, while the DB-backed ports in `subprocessPersistencePorts.ts` — the only
 * ports that can reach a real database at all — implement it unconditionally. A DB-backed subprocess
 * authority therefore cannot exist without the fence, whatever the activation flags say.
 *
 * Implementations must RESOLVE, including when the census itself fails; the authority treats a
 * rejected probe as "not ready" rather than letting it escape.
 */
export interface CoreEngineSubprocessSchemaReadinessProbe {
  resolveSchemaReadiness(): Promise<AgentRuntimeSchemaReadiness>
}

/**
 * Evaluates the schema fence for one durable path and, when it does not pass, emits the greppable
 * refusal line and returns the typed error. Returns `null` when the path may proceed.
 *
 * Callers MUST invoke this before opening a transaction. Moving the call inside the transaction
 * callback would still produce a typed refusal and still log the token, so no assertion on the
 * refusal itself can detect the relocation — `subprocessSchemaGate.test.ts` therefore discriminates
 * on transaction-entry counts, the same structural discriminator
 * `subprocessSpawnGuardOrdering.test.ts` uses for the activation guard.
 */
type SubprocessSchemaRefusalInput = {
  port: Partial<CoreEngineSubprocessSchemaReadinessProbe>
  tenantId: string
  idempotencyKey: string
  correlationId: string
} & (
  | {
      path: 'coreengine.subprocess.spawn' | 'coreengine.subprocess.cancel'
      ownerEmployeeId: string
      sessionId: string
      runId: string
      stepId: string
      subprocessId?: string
    }
  | {
      path: 'coreengine.subprocess.human_cancel'
      subprocessId: string
    }
)

async function refuseWhenSubprocessSchemaUnavailable(
  input: SubprocessSchemaRefusalInput
): Promise<CoreEngineSubprocessSchemaUnavailableError | null> {
  const probe = input.port.resolveSchemaReadiness
  if (!probe) return null

  let readiness: AgentRuntimeSchemaReadiness
  try {
    readiness = await probe.call(input.port)
  } catch {
    // A census that cannot be taken is not evidence of a healthy schema. Fail closed.
    readiness = {
      activationEnabled: false,
      schemaReady: false,
      ready: false,
      reason: 'schema_inspection_failed',
      missingRequirements: [],
    }
  }
  if (readiness.ready) return null

  const error = new CoreEngineSubprocessSchemaUnavailableError(readiness, input.path)
  console.error(`[CoreEngine subprocess] ${COREENGINE_SUBPROCESS_SCHEMA_REFUSED_TOKEN}`, {
    event: COREENGINE_SUBPROCESS_SCHEMA_REFUSED_TOKEN,
    code: error.code,
    durable_path: error.path,
    reason: readiness.reason,
    activation_enabled: readiness.activationEnabled,
    schema_ready: readiness.schemaReady,
    tenant_id: input.tenantId,
    ...(input.path === 'coreengine.subprocess.human_cancel'
      ? {}
      : {
          owner_employee_id: input.ownerEmployeeId,
          session_id: input.sessionId,
          run_id: input.runId,
          step_id: input.stepId,
        }),
    ...(input.subprocessId ? { subprocess_id: input.subprocessId } : {}),
    idempotency_key: input.idempotencyKey,
    correlation_id: input.correlationId,
    missing_requirements: readiness.missingRequirements.slice(0, 20),
  })
  return error
}

export interface CoreEngineSubprocessSpawnCommand {
  tenantId: string
  ownerEmployeeId: string
  sessionId: string
  expectedSessionVersion: number
  runId: string
  runLeaseOwner: string
  runLeaseGeneration: number
  stepId: string
  toolCallId: string
  request: SpawnSubprocessRequest
}

export interface CoreEngineSubprocessSpawnIntent {
  type: typeof SUBPROCESS_SPAWN_INTENT
  command: CoreEngineSubprocessSpawnCommand
}

export interface CoreEngineSubprocessCancelCommand {
  tenantId: string
  ownerEmployeeId: string
  sessionId: string
  expectedSessionVersion: number
  runId: string
  runLeaseOwner: string
  runLeaseGeneration: number
  stepId: string
  toolCallId: string
  subprocessId: string
  reasonCode: string
  expectedCancellationVersion: number
}

/** Model-selected cancellation has exactly one typed durable authority: CoreEngine. */
export interface CoreEngineSubprocessCancelIntent {
  type: typeof SUBPROCESS_CANCEL_INTENT
  command: CoreEngineSubprocessCancelCommand
}

export const COREENGINE_SUBPROCESS_HUMAN_CANCEL_INTENT =
  'coreengine.subprocess.human_cancel' as const

export interface CoreEngineSubprocessHumanCancelCommand {
  tenantId: string
  actorUserId: string
  subprocessId: string
  /** Exact, bounded human reason; the HTTP boundary supplies `human_requested` when omitted. */
  reason: string
}

export interface CoreEngineSubprocessHumanCancelIntent {
  type: typeof COREENGINE_SUBPROCESS_HUMAN_CANCEL_INTENT
  command: CoreEngineSubprocessHumanCancelCommand
}

/**
 * Server-owned cancellation snapshot loaded under the same transaction that commits the terminal
 * winner. The dispatch proves target ownership; the remaining fields fence the model-selected
 * parent execution that requested cancellation.
 */
export interface CoreEngineSubprocessCancellationSnapshot {
  dispatch: SubprocessDelegationEnvelope
  tenantId: string
  ownerEmployeeId: string
  parentSessionId: string
  parentSessionVersion: number
  parentRunId: string
  parentRunLeaseOwner: string
  parentRunLeaseGeneration: number
  parentRunLeaseExpiresAt: string
  parentRunFinishedAt: string | null
  parentStepId: string
  parentToolCallId: string
  parentAgentLoopVersion: 'canonical'
  /** Immutable tenant-validated Hat copied from the original spawn journal, when present. */
  ownerHatId?: string | null
  terminal: SubprocessCancelRaceSnapshot
}

export interface CoreEngineSubprocessHumanCancellationSnapshot {
  tenantId: string
  subprocessId: string
  parentSessionId: string
  childSessionId: string
  taskId: string
  ownerEmployeeId: string
  /** Immutable tenant-validated Hat copied from the original spawn journal, when present. */
  ownerHatId?: string | null
  actorAuthorizedAs: 'task_owner' | 'tenant_admin' | null
  terminal: SubprocessCancelRaceSnapshot
}

export interface CoreEngineSubprocessHumanCancelAction {
  type: typeof COREENGINE_SUBPROCESS_HUMAN_CANCEL_INTENT
  actionLogId: string
  idempotencyKey: string
  correlationId: string
  actor: { userId: string }
  target: {
    tenantId: string
    subprocessId: string
    parentSessionId: string
    childSessionId: string
    taskId: string
    ownerEmployeeId: string
    expectedCancellationVersion: number
    nextCancellationVersion: number
  }
  cancellationState: {
    resultId: string
    terminalStatus: 'cancelled'
    outboxState: 'pending'
    reason: string
    actionLogRef: string
  }
  policyEvidence: {
    decision: 'allow'
    policy_key: 'core.agent_coordination.subprocess.human_cancel.v1'
    authority: 'coreengine'
    authorization: 'task_owner' | 'tenant_admin'
    target_scope: 'parent_task_assigned_employee_subprocess_only'
  }
}

export interface PersistedCoreEngineSubprocessHumanCancellation {
  actionLogId: string
  action: unknown
}

export interface CoreEngineSubprocessCancellationPolicyEvidence {
  decision: 'allow'
  policy_key: 'core.agent_coordination.subprocess.cancel.v1'
  authority: 'coreengine'
  owner_employee_id: string
  parent_run_id: string
  target_scope: 'same_employee_subprocess_only'
  requester_run_employee_delegation_cascade: 'forbidden'
}

export interface CoreEngineSubprocessCancelAction {
  type: typeof SUBPROCESS_CANCEL_ACTION
  actionLogId: string
  idempotencyKey: string
  correlationId: string
  commandFingerprint: string
  executionFence: {
    tenantId: string
    ownerEmployeeId: string
    sessionId: string
    sessionVersion: number
    runId: string
    runLeaseOwner: string
    runLeaseGeneration: number
    stepId: string
    toolCallId: string
  }
  target: {
    subprocessId: string
    expectedCancellationVersion: number
    nextCancellationVersion: number
  }
  cancellationState: {
    resultId: string
    terminalStatus: 'cancelled'
    outboxState: 'pending'
    reasonCode: string
    actionLogRef: string
  }
  contractAction: CancelSubprocessActionInput
  policyEvidence: CoreEngineSubprocessCancellationPolicyEvidence
  /** Productive abort mechanics are deliberately deferred; this action is durable first. */
  runtimeAbort: 'post_commit_deferred'
}

export interface PersistedCoreEngineSubprocessCancellation {
  actionLogId: string
  /** Persistence is an untrusted boundary; exact replay strict-parses this value before use. */
  action: unknown
}

export interface CoreEngineSubprocessCancellationFinalFence {
  tenantId: string
  ownerEmployeeId: string
  sessionId: string
  sessionVersion: number
  runId: string
  runLeaseOwner: string
  runLeaseGeneration: number
  stepId: string
  toolCallId: string
  subprocessId: string
  expectedTerminalCommit: 'none'
  expectedCancellationVersion: number
  runMustBeUnfinishedAtCommit: true
  /** Adapter must compare lease expiry with database/current commit time, never caller time. */
  leaseMustBeUnexpiredAtCommit: true
}

export type CoreEngineSubprocessCancellationCommitOutcome =
  | { outcome: 'committed' }
  | { outcome: 'runtime_fence_lost' }
  | { outcome: 'terminal_race_lost'; terminal: SubprocessCancelRaceSnapshot }

export type CoreEngineSubprocessHumanCancellationCommitOutcome =
  | { outcome: 'committed' }
  | { outcome: 'authorization_lost' }
  | { outcome: 'terminal_race_lost'; terminal: SubprocessCancelRaceSnapshot }

/**
 * The adapter must serialize the exact owner/idempotency namespace. Its final persistence method is
 * one atomic write over the immutable cancelled result, cancellation intent/state, and action log.
 * It MUST recheck the unfinished parent run, unexpired exact owner/generation lease, session/run/
 * step/tool-call fence, and terminal-winner OCC expressed by `finalFence` in that same write. A
 * preceding snapshot read is not authorization.
 */
export interface CoreEngineSubprocessCancellationTransaction {
  findPersistedCancellation(input: {
    tenantId: string
    ownerEmployeeId: string
    idempotencyKey: string
  }): Promise<PersistedCoreEngineSubprocessCancellation | null>
  loadCancellationSnapshot(
    command: CoreEngineSubprocessCancelCommand
  ): Promise<CoreEngineSubprocessCancellationSnapshot | null>
  persistCancellationIfStillAuthorized(input: {
    intent: CoreEngineSubprocessCancelIntent
    action: CoreEngineSubprocessCancelAction
    snapshot: CoreEngineSubprocessCancellationSnapshot
    finalFence: CoreEngineSubprocessCancellationFinalFence
  }): Promise<CoreEngineSubprocessCancellationCommitOutcome>
}

export interface CoreEngineSubprocessCancellationTransactionPort extends Partial<CoreEngineSubprocessSchemaReadinessProbe> {
  transaction<T>(
    operation: (trx: CoreEngineSubprocessCancellationTransaction) => Promise<T>
  ): Promise<T>
}

export interface CoreEngineSubprocessHumanCancellationTransaction {
  findPersistedHumanCancellation(input: {
    tenantId: string
    actorUserId: string
    idempotencyKey: string
  }): Promise<PersistedCoreEngineSubprocessHumanCancellation | null>
  loadHumanCancellationSnapshot(
    command: CoreEngineSubprocessHumanCancelCommand
  ): Promise<CoreEngineSubprocessHumanCancellationSnapshot | null>
  persistHumanCancellation(input: {
    command: CoreEngineSubprocessHumanCancelCommand
    snapshot: CoreEngineSubprocessHumanCancellationSnapshot
    action: CoreEngineSubprocessHumanCancelAction
  }): Promise<CoreEngineSubprocessHumanCancellationCommitOutcome>
}

export interface CoreEngineSubprocessHumanCancellationTransactionPort extends Partial<CoreEngineSubprocessSchemaReadinessProbe> {
  transaction<T>(
    operation: (trx: CoreEngineSubprocessHumanCancellationTransaction) => Promise<T>
  ): Promise<T>
}

export type CoreEngineSubprocessCancelResult =
  | {
      status: 'cancelled' | 'duplicate'
      actionLogId: string
      cancellationResultId: string
      subprocessId: string
      cancellationVersion: number
      idempotencyKey: string
      correlationId: string
      runtimeAbort: 'deferred'
    }
  | {
      status: 'already_terminal'
      resultId: string
      subprocessId: string
      cancellationVersion: number
      idempotencyKey: string
      correlationId: string
      runtimeAbort: 'not_requested'
    }
  | SubprocessCommandRejected

export type CoreEngineSubprocessHumanCancelRejectCode =
  | 'SUBPROCESS_CONTRACT_INVALID'
  | 'SUBPROCESS_STATE_CONFLICT'
  | 'SUBPROCESS_IDEMPOTENCY_MISMATCH'
  | 'SUBPROCESS_SCHEMA_UNAVAILABLE'
  | 'SUBPROCESS_FORBIDDEN'

export type CoreEngineSubprocessHumanCancelResult =
  | {
      status: 'cancelled' | 'duplicate'
      actionLogId: string
      cancellationResultId: string
      subprocessId: string
      taskId: string
      ownerEmployeeId: string
      reason: string
      cancellationVersion: number
      idempotencyKey: string
      correlationId: string
    }
  | {
      status: 'already_terminal'
      resultId: string
      subprocessId: string
      idempotencyKey: string
      correlationId: string
    }
  | {
      status: 'rejected'
      code: CoreEngineSubprocessHumanCancelRejectCode
      message: string
      idempotencyKey: string
      correlationId: string
    }

/**
 * Authoritative parent state loaded under the same transaction and locks used to persist spawn.
 * The eventual Kysely implementation must derive every value from server-owned session, run,
 * policy, visible-ref, and budget state; none may come from model payload fields.
 */
export interface CoreEngineSubprocessParentSnapshot {
  tenantId: string
  ownerEmployeeId: string
  rootSessionId: string
  parentSessionId: string
  parentSessionVersion: number
  parentRunId: string
  parentRunLeaseOwner: string
  parentRunLeaseGeneration: number
  parentRunLeaseExpiresAt: string
  parentRunFinishedAt: string | null
  parentStepId: string
  parentToolCallId: string
  parentSubprocessId: string | null
  ownerHatId: string
  parentAgentLoopVersion: string
  parentPolicyId: string | null
  parentModelId: string | null
  parentAuthority: SubprocessAuthority
  parentContextRefs: readonly SubprocessExplicitRef[]
  parentEvidenceRefs: readonly SubprocessExplicitRef[]
  /** Exact authenticated Chat-parent identity used only when the model selected the child capability. */
  evidenceResearchParentBinding?: {
    sourceChatTurnId: string
    requestedByUserId: string
    capabilityGraphSnapshotId: string
  } | null
  parentPreReservationRemainingBudget: SubprocessBudget
  activeSiblingReservedBudget: SubprocessBudget
  activeSiblingCount: number
  maxActiveSiblings: number
  policyBudgetCeiling: SubprocessBudget
  policySnapshotRef: string
}

export interface PersistedCoreEngineSubprocessSpawn {
  actionLogId: string
  idempotencyKey: string
  envelope: SubprocessDelegationEnvelope
}

export interface CoreEngineSubprocessSpawnTransaction {
  /** Exact journal-backed replay lookup, scoped by tenant and the canonical idempotency key. */
  findPersistedSpawn(
    tenantId: string,
    idempotencyKey: string
  ): Promise<PersistedCoreEngineSubprocessSpawn | null>
  /** Load and fence parent/session/run/step/policy/budget state with the required row locks. */
  loadParentSnapshot(
    command: CoreEngineSubprocessSpawnCommand
  ): Promise<CoreEngineSubprocessParentSnapshot | null>
  /**
   * One atomic write: isolated child canonical session, immutable dispatch, CoreEngine action_log,
   * and exact parent step journal correlation. This port is intentionally unimplemented until the
   * canonical child-session factory and authoritative parent budget snapshot are integrated.
   */
  persistSpawn(input: {
    actionLogId: string
    intent: CoreEngineSubprocessSpawnIntent
    action: SpawnSubprocessActionInput
    snapshot: CoreEngineSubprocessParentSnapshot
    policyEvidence: CoreEngineSubprocessSpawnPolicyEvidence
  }): Promise<void>
}

export interface CoreEngineSubprocessSpawnTransactionPort extends Partial<CoreEngineSubprocessSchemaReadinessProbe> {
  transaction<T>(operation: (trx: CoreEngineSubprocessSpawnTransaction) => Promise<T>): Promise<T>
}

export interface CoreEngineSubprocessSpawnPolicyEvidence {
  decision: 'allow'
  policy_key: 'core.agent_coordination.subprocess.spawn.v1'
  authority: 'coreengine'
  owner_employee_id: string
  parent_run_id: string
  effective_budget: SubprocessBudget
}

export interface CoreEngineSubprocessDispatchRecord {
  id: string
  tenant_id: string
  owner_employee_id: string
  root_session_id: string
  parent_session_id: string
  parent_run_id: string
  parent_step_id: string
  parent_tool_call_id: string
  child_session_id: string
  objective: string
  expected_output_schema_json: Record<string, unknown>
  context_refs_json: SubprocessExplicitRef[]
  evidence_refs_json: SubprocessExplicitRef[]
  allowed_tools_json: string[]
  denied_tools_json: string[]
  write_scope_json: { data_scopes: string[]; write_scopes: string[] }
  budget_reserved_json: SubprocessBudget
  policy_snapshot_ref: string
  idempotency_key: string
  deadline_at: Date
}

export interface CoreEngineSubprocessAuthorityOptions {
  /** Must remain false until P11/P12 delivery, cancellation, and recovery gates are verified. */
  creationReady: boolean
  transactionPort?: CoreEngineSubprocessSpawnTransactionPort
  /** Technical integration gate; independent from creation so existing work remains cancellable. */
  cancellationReady?: boolean
  cancellationTransactionPort?: CoreEngineSubprocessCancellationTransactionPort
  humanCancellationTransactionPort?: CoreEngineSubprocessHumanCancellationTransactionPort
  now?: () => Date
  idFactory?: () => string
}

function canonicalJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => canonicalJsonValue(item))
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value as Record<string, unknown>)
        .sort()
        .filter((key) => (value as Record<string, unknown>)[key] !== undefined)
        .map((key) => [key, canonicalJsonValue((value as Record<string, unknown>)[key])])
    )
  }
  return value
}

/** Object keys are sorted recursively; JSON array order remains semantically significant. */
export function canonicalSubprocessJson(value: unknown): string {
  const encoded = JSON.stringify(canonicalJsonValue(value))
  if (encoded === undefined) throw new Error('SUBPROCESS_CONTRACT_INVALID: value is not JSON')
  return encoded
}

function rejected(
  command: CoreEngineSubprocessSpawnCommand,
  code: Extract<SpawnSubprocessResult, { status: 'rejected' }>['code'],
  message: string,
  idempotencyKey = coreEngineSubprocessSpawnIdempotencyKey(command),
  correlationId = coreEngineSubprocessSpawnCorrelationId(command),
  permittedAuthority?: SubprocessPermittedAuthority
): SpawnSubprocessResult {
  return {
    status: 'rejected',
    code,
    message,
    idempotencyKey,
    correlationId,
    ...(permittedAuthority ? { permittedAuthority } : {}),
  }
}

export const INVALID_SUBPROCESS_CANCEL_IDEMPOTENCY_KEY = createHash('sha256')
  .update('coreengine.agent_coordination.subprocess.cancel.invalid-contract.v1')
  .digest('hex')
export const INVALID_SUBPROCESS_CANCEL_CORRELATION_ID = 'invalid-subprocess-cancel-command'

const uuidSchema = z.string().uuid()
function exactStringSchema(maxLength: number) {
  return z
    .string()
    .min(1)
    .max(maxLength)
    .refine((value) => value === value.trim(), {
      message: 'authoritative identifiers must not contain surrounding whitespace',
    })
}
const exactRuntimeIdentifierSchema = exactStringSchema(256)
const cancellationReasonCodeSchema = z
  .string()
  .min(1)
  .max(160)
  .regex(/^[a-z][a-z0-9_.-]*$/, 'cancellation reason code must be a stable lowercase code')
  .superRefine((value, context) => {
    if (value !== value.trim()) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'cancellation reason code must not contain surrounding whitespace',
      })
    }
  })
const coreEngineSubprocessCancelCommandSchema = z
  .object({
    tenantId: uuidSchema,
    ownerEmployeeId: uuidSchema,
    sessionId: uuidSchema,
    expectedSessionVersion: z.number().int().nonnegative(),
    runId: uuidSchema,
    runLeaseOwner: exactRuntimeIdentifierSchema,
    runLeaseGeneration: z.number().int().positive(),
    stepId: uuidSchema,
    toolCallId: exactRuntimeIdentifierSchema,
    subprocessId: uuidSchema,
    reasonCode: cancellationReasonCodeSchema,
    expectedCancellationVersion: z.number().int().nonnegative(),
  })
  .strict()

const coreEngineSubprocessHumanCancelCommandSchema = z
  .object({
    tenantId: uuidSchema,
    actorUserId: uuidSchema,
    subprocessId: uuidSchema,
    reason: z
      .string()
      .min(1)
      .max(512)
      .refine((value) => value.trim().length > 0),
  })
  .strict()

const hashSchema = z.string().regex(/^[a-f0-9]{64}$/)
const cancelContractActionSchema = z
  .object({
    type: z.literal(SUBPROCESS_CANCEL_ACTION),
    tenantId: uuidSchema,
    ownerEmployeeId: uuidSchema,
    subprocessId: uuidSchema,
    reasonCode: cancellationReasonCodeSchema,
    expectedCancellationVersion: z.number().int().nonnegative(),
    idempotencyKey: hashSchema,
    correlationId: exactStringSchema(1_024),
  })
  .strict()
const coreEngineSubprocessCancelActionSchema = z
  .object({
    type: z.literal(SUBPROCESS_CANCEL_ACTION),
    actionLogId: uuidSchema,
    idempotencyKey: hashSchema,
    correlationId: exactStringSchema(1_024),
    commandFingerprint: hashSchema,
    executionFence: z
      .object({
        tenantId: uuidSchema,
        ownerEmployeeId: uuidSchema,
        sessionId: uuidSchema,
        sessionVersion: z.number().int().nonnegative(),
        runId: uuidSchema,
        runLeaseOwner: exactRuntimeIdentifierSchema,
        runLeaseGeneration: z.number().int().positive(),
        stepId: uuidSchema,
        toolCallId: exactRuntimeIdentifierSchema,
      })
      .strict(),
    target: z
      .object({
        subprocessId: uuidSchema,
        expectedCancellationVersion: z.number().int().nonnegative(),
        nextCancellationVersion: z.number().int().positive(),
      })
      .strict(),
    cancellationState: z
      .object({
        resultId: uuidSchema,
        terminalStatus: z.literal('cancelled'),
        outboxState: z.literal('pending'),
        reasonCode: cancellationReasonCodeSchema,
        actionLogRef: z.string().regex(/^action_log:[0-9a-f-]{36}$/),
      })
      .strict(),
    contractAction: cancelContractActionSchema,
    policyEvidence: z
      .object({
        decision: z.literal('allow'),
        policy_key: z.literal('core.agent_coordination.subprocess.cancel.v1'),
        authority: z.literal('coreengine'),
        owner_employee_id: uuidSchema,
        parent_run_id: uuidSchema,
        target_scope: z.literal('same_employee_subprocess_only'),
        requester_run_employee_delegation_cascade: z.literal('forbidden'),
      })
      .strict(),
    runtimeAbort: z.literal('post_commit_deferred'),
  })
  .strict()
export const coreEngineSubprocessHumanCancelActionSchema = z
  .object({
    type: z.literal(COREENGINE_SUBPROCESS_HUMAN_CANCEL_INTENT),
    actionLogId: uuidSchema,
    idempotencyKey: hashSchema,
    correlationId: exactStringSchema(1_024),
    actor: z.object({ userId: uuidSchema }).strict(),
    target: z
      .object({
        tenantId: uuidSchema,
        subprocessId: uuidSchema,
        parentSessionId: uuidSchema,
        childSessionId: uuidSchema,
        taskId: uuidSchema,
        ownerEmployeeId: uuidSchema,
        expectedCancellationVersion: z.number().int().nonnegative(),
        nextCancellationVersion: z.number().int().positive(),
      })
      .strict(),
    cancellationState: z
      .object({
        resultId: uuidSchema,
        terminalStatus: z.literal('cancelled'),
        outboxState: z.literal('pending'),
        reason: z
          .string()
          .min(1)
          .max(512)
          .refine((value) => value.trim().length > 0),
        actionLogRef: z.string().regex(/^action_log:[0-9a-f-]{36}$/),
      })
      .strict(),
    policyEvidence: z
      .object({
        decision: z.literal('allow'),
        policy_key: z.literal('core.agent_coordination.subprocess.human_cancel.v1'),
        authority: z.literal('coreengine'),
        authorization: z.enum(['task_owner', 'tenant_admin']),
        target_scope: z.literal('parent_task_assigned_employee_subprocess_only'),
      })
      .strict(),
  })
  .strict()

export function coreEngineSubprocessCancelIdempotencyKey(
  command: CoreEngineSubprocessCancelCommand
): string {
  return createHash('sha256')
    .update(
      canonicalSubprocessJson({
        authority: 'coreengine.agent_coordination.subprocess.cancel.v1',
        tenant_id: command.tenantId,
        owner_employee_id: command.ownerEmployeeId,
        session_id: command.sessionId,
        session_version: command.expectedSessionVersion,
        run_id: command.runId,
        run_lease_owner: command.runLeaseOwner,
        run_lease_generation: command.runLeaseGeneration,
        step_id: command.stepId,
        tool_call_id: command.toolCallId,
        subprocess_id: command.subprocessId,
        reason_code: command.reasonCode,
        expected_cancellation_version: command.expectedCancellationVersion,
      })
    )
    .digest('hex')
}

export function coreEngineSubprocessHumanCancelIdempotencyKey(
  command: CoreEngineSubprocessHumanCancelCommand
): string {
  return createHash('sha256')
    .update(
      canonicalSubprocessJson({
        authority: 'coreengine.agent_coordination.subprocess.human_cancel.v1',
        tenant_id: command.tenantId,
        actor_user_id: command.actorUserId,
        subprocess_id: command.subprocessId,
        reason: command.reason,
      })
    )
    .digest('hex')
}

export function coreEngineSubprocessHumanCancelCorrelationId(
  command: CoreEngineSubprocessHumanCancelCommand
): string {
  return `${command.subprocessId}:subprocess.human_cancel:${command.actorUserId}`
}

export function coreEngineSubprocessCancelCorrelationId(
  command: CoreEngineSubprocessCancelCommand
): string {
  return [
    command.runId,
    command.stepId,
    command.toolCallId,
    'subprocess.cancel',
    command.subprocessId,
  ].join(':')
}

export function coreEngineSubprocessSpawnIdempotencyKey(
  command: CoreEngineSubprocessSpawnCommand
): string {
  return createHash('sha256')
    .update(
      canonicalSubprocessJson({
        authority: 'coreengine.agent_coordination.subprocess.spawn.v1',
        tenant_id: command.tenantId,
        owner_employee_id: command.ownerEmployeeId,
        session_id: command.sessionId,
        session_version: command.expectedSessionVersion,
        run_id: command.runId,
        run_lease_generation: command.runLeaseGeneration,
        step_id: command.stepId,
        tool_call_id: command.toolCallId,
        request: command.request,
      })
    )
    .digest('hex')
}

export function coreEngineSubprocessSpawnCorrelationId(
  command: CoreEngineSubprocessSpawnCommand
): string {
  return `${command.runId}:${command.stepId}:${command.toolCallId}`
}

function validateParentFence(
  command: CoreEngineSubprocessSpawnCommand,
  snapshot: CoreEngineSubprocessParentSnapshot,
  now: Date
): string | null {
  if (
    snapshot.tenantId !== command.tenantId ||
    snapshot.ownerEmployeeId !== command.ownerEmployeeId
  ) {
    return 'tenant and owning employee must match server-owned parent state'
  }
  if (
    snapshot.parentSessionId !== command.sessionId ||
    snapshot.parentSessionVersion !== command.expectedSessionVersion ||
    snapshot.parentRunId !== command.runId ||
    snapshot.parentRunLeaseOwner !== command.runLeaseOwner ||
    snapshot.parentRunLeaseGeneration !== command.runLeaseGeneration ||
    snapshot.parentStepId !== command.stepId ||
    snapshot.parentToolCallId !== command.toolCallId
  ) {
    return 'parent session, run lease, step, and tool-call fence must match exactly'
  }
  if (snapshot.parentAgentLoopVersion !== 'canonical') {
    return 'parent agent loop version must be canonical'
  }
  const leaseExpiresAt = Date.parse(snapshot.parentRunLeaseExpiresAt)
  if (
    snapshot.parentRunFinishedAt !== null ||
    !Number.isFinite(leaseExpiresAt) ||
    leaseExpiresAt <= now.getTime()
  ) {
    return 'parent run must be unfinished and its exact generation lease must be unexpired'
  }
  const deadlineAt = Date.parse(command.request.deadline_at)
  if (!Number.isFinite(deadlineAt) || deadlineAt <= now.getTime()) {
    return 'subprocess deadline must be in the future when the spawn is authorized'
  }
  return null
}

function effectiveDeniedTools(request: SpawnSubprocessRequest): string[] {
  return [...new Set([...request.denied_tools, ...SUBPROCESS_HARD_DENIED_TOOLS])]
}

function buildEnvelope(input: {
  command: CoreEngineSubprocessSpawnCommand
  snapshot: CoreEngineSubprocessParentSnapshot
  idempotencyKey: string
  correlationId: string
}): SubprocessDelegationEnvelope {
  const dispatchId = randomUUID()
  const childSessionId = randomUUID()
  const effectiveBudget = narrowSubprocessBudget({
    requested: input.command.request.budget_requested,
    policyCeiling: input.snapshot.policyBudgetCeiling,
    parentUnreservedRemaining: Object.fromEntries(
      Object.entries(input.snapshot.parentPreReservationRemainingBudget).map(([key, value]) => [
        key,
        Math.max(
          0,
          value - input.snapshot.activeSiblingReservedBudget[key as keyof SubprocessBudget]
        ),
      ])
    ) as unknown as SubprocessBudget,
  })
  const selectedEvidenceResearchChild = input.command.request.context_refs.some(
    (ref) =>
      ref.ref_type === EVIDENCE_RESEARCH_CHILD_SELECTOR_REF.ref_type &&
      ref.ref_id === EVIDENCE_RESEARCH_CHILD_SELECTOR_REF.ref_id &&
      ref.version_ref === EVIDENCE_RESEARCH_CHILD_SELECTOR_REF.version_ref
  )
  const serverBoundChildRefs =
    selectedEvidenceResearchChild && input.snapshot.evidenceResearchParentBinding
      ? [
          {
            ref_type: EVIDENCE_RESEARCH_CHILD_SOURCE_TURN_REF_TYPE,
            ref_id: input.snapshot.evidenceResearchParentBinding.sourceChatTurnId,
          },
          {
            ref_type: EVIDENCE_RESEARCH_CHILD_CAPABILITY_GRAPH_REF_TYPE,
            ref_id: input.snapshot.evidenceResearchParentBinding.capabilityGraphSnapshotId,
          },
        ]
      : []

  return subprocessDelegationEnvelopeSchema.parse({
    schema_version: SUBPROCESS_CONTRACT_VERSION,
    tenant_id: input.command.tenantId,
    owner_employee_id: input.command.ownerEmployeeId,
    principal: { principal_type: 'agent', principal_id: input.command.ownerEmployeeId },
    reporting_target: {
      target_type: 'owner_parent_session',
      session_id: input.command.sessionId,
    },
    lineage: {
      root_session_id: input.snapshot.rootSessionId,
      parent_session_id: input.command.sessionId,
      parent_run_id: input.command.runId,
      parent_step_id: input.command.stepId,
      parent_tool_call_id: input.command.toolCallId,
      dispatch_id: dispatchId,
      subprocess_id: dispatchId,
      child_session_id: childSessionId,
    },
    objective: input.command.request.objective,
    expected_output_schema_json: input.command.request.expected_output_schema_json,
    context_refs: [...input.command.request.context_refs, ...serverBoundChildRefs],
    evidence_refs: input.command.request.evidence_refs,
    authority: {
      allowed_tools: input.command.request.allowed_tools,
      denied_tools: effectiveDeniedTools(input.command.request),
      data_scopes: input.command.request.data_scopes,
      write_scopes: input.command.request.write_scopes,
    },
    budget_reserved: effectiveBudget,
    policy_snapshot_ref: input.snapshot.policySnapshotRef,
    idempotency_key: input.idempotencyKey,
    correlation_id: input.correlationId,
    deadline_at: input.command.request.deadline_at,
  })
}

function replayMatchesCommand(
  persisted: PersistedCoreEngineSubprocessSpawn,
  command: CoreEngineSubprocessSpawnCommand,
  idempotencyKey: string
): boolean {
  const envelope = subprocessDelegationEnvelopeSchema.safeParse(persisted.envelope)
  if (!envelope.success) return false
  const value = envelope.data
  const serverBoundChildRefs = value.context_refs.filter(
    (ref) =>
      ref.ref_type === EVIDENCE_RESEARCH_CHILD_SOURCE_TURN_REF_TYPE ||
      ref.ref_type === EVIDENCE_RESEARCH_CHILD_CAPABILITY_GRAPH_REF_TYPE
  )
  const modelVisibleContextRefs = value.context_refs.filter(
    (ref) =>
      ref.ref_type !== EVIDENCE_RESEARCH_CHILD_SOURCE_TURN_REF_TYPE &&
      ref.ref_type !== EVIDENCE_RESEARCH_CHILD_CAPABILITY_GRAPH_REF_TYPE
  )
  const selectedEvidenceResearchChild = command.request.context_refs.some(
    (ref) =>
      ref.ref_type === EVIDENCE_RESEARCH_CHILD_SELECTOR_REF.ref_type &&
      ref.ref_id === EVIDENCE_RESEARCH_CHILD_SELECTOR_REF.ref_id &&
      ref.version_ref === EVIDENCE_RESEARCH_CHILD_SELECTOR_REF.version_ref
  )
  const serverBoundChildRefsMatch = selectedEvidenceResearchChild
    ? serverBoundChildRefs.length === 2 &&
      serverBoundChildRefs.some(
        (ref) =>
          ref.ref_type === EVIDENCE_RESEARCH_CHILD_SOURCE_TURN_REF_TYPE &&
          z.string().uuid().safeParse(ref.ref_id).success
      ) &&
      serverBoundChildRefs.some(
        (ref) =>
          ref.ref_type === EVIDENCE_RESEARCH_CHILD_CAPABILITY_GRAPH_REF_TYPE &&
          z.string().uuid().safeParse(ref.ref_id).success
      )
    : serverBoundChildRefs.length === 0
  return (
    persisted.idempotencyKey === idempotencyKey &&
    value.idempotency_key === idempotencyKey &&
    value.tenant_id === command.tenantId &&
    value.owner_employee_id === command.ownerEmployeeId &&
    value.lineage.parent_session_id === command.sessionId &&
    value.lineage.parent_run_id === command.runId &&
    value.lineage.parent_step_id === command.stepId &&
    value.lineage.parent_tool_call_id === command.toolCallId &&
    value.objective === command.request.objective &&
    canonicalSubprocessJson(value.expected_output_schema_json) ===
      canonicalSubprocessJson(command.request.expected_output_schema_json) &&
    serverBoundChildRefsMatch &&
    canonicalSubprocessJson(modelVisibleContextRefs) ===
      canonicalSubprocessJson(command.request.context_refs) &&
    canonicalSubprocessJson(value.evidence_refs) ===
      canonicalSubprocessJson(command.request.evidence_refs) &&
    canonicalSubprocessJson(value.authority.allowed_tools) ===
      canonicalSubprocessJson(command.request.allowed_tools) &&
    canonicalSubprocessJson(value.authority.denied_tools) ===
      canonicalSubprocessJson(effectiveDeniedTools(command.request)) &&
    canonicalSubprocessJson(value.authority.data_scopes) ===
      canonicalSubprocessJson(command.request.data_scopes) &&
    canonicalSubprocessJson(value.authority.write_scopes) ===
      canonicalSubprocessJson(command.request.write_scopes) &&
    value.deadline_at === command.request.deadline_at
  )
}

/** Exact immutable envelope -> DRAFT dispatch row mapping used by the future transaction port. */
export function coreEngineSubprocessDispatchRecord(
  action: SpawnSubprocessActionInput
): CoreEngineSubprocessDispatchRecord {
  const envelope = subprocessDelegationEnvelopeSchema.parse(action.envelope)
  validateSpawnIntentActionCorrelation({
    intent: {
      intent: SUBPROCESS_SPAWN_INTENT,
      envelope,
      idempotencyKey: action.idempotencyKey,
      correlationId: action.correlationId,
    },
    action,
  })
  return {
    id: envelope.lineage.dispatch_id,
    tenant_id: envelope.tenant_id,
    owner_employee_id: envelope.owner_employee_id,
    root_session_id: envelope.lineage.root_session_id,
    parent_session_id: envelope.lineage.parent_session_id,
    parent_run_id: envelope.lineage.parent_run_id,
    parent_step_id: envelope.lineage.parent_step_id,
    parent_tool_call_id: envelope.lineage.parent_tool_call_id,
    child_session_id: envelope.lineage.child_session_id,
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
  }
}

function firstPolicyViolation(
  envelope: SubprocessDelegationEnvelope,
  snapshot: CoreEngineSubprocessParentSnapshot
): SubprocessPolicyViolation | null {
  return (
    validateSubprocessPolicy({
      envelope,
      parentTenantId: snapshot.tenantId,
      parentOwnerEmployeeId: snapshot.ownerEmployeeId,
      parentSessionId: snapshot.parentSessionId,
      parentAuthority: snapshot.parentAuthority,
      parentContextRefs: snapshot.parentContextRefs,
      parentEvidenceRefs: snapshot.parentEvidenceRefs,
      parentPreReservationRemainingBudget: snapshot.parentPreReservationRemainingBudget,
      activeSiblingReservedBudget: snapshot.activeSiblingReservedBudget,
      activeSiblingCount: snapshot.activeSiblingCount,
      maxActiveSiblings: snapshot.maxActiveSiblings,
      parentSubprocessId: snapshot.parentSubprocessId,
    })[0] ?? null
  )
}

function invalidCancellationResult(): SubprocessCommandRejected {
  return {
    status: 'rejected',
    code: 'SUBPROCESS_CONTRACT_INVALID',
    message: 'invalid subprocess cancellation command',
    idempotencyKey: INVALID_SUBPROCESS_CANCEL_IDEMPOTENCY_KEY,
    correlationId: INVALID_SUBPROCESS_CANCEL_CORRELATION_ID,
  }
}

function rejectedCancellation(
  code: SubprocessCommandRejected['code'],
  message: string,
  idempotencyKey: string,
  correlationId: string
): SubprocessCommandRejected {
  return { status: 'rejected', code, message, idempotencyKey, correlationId }
}

function rejectedHumanCancellation(
  code: CoreEngineSubprocessHumanCancelRejectCode,
  message: string,
  idempotencyKey: string,
  correlationId: string
): CoreEngineSubprocessHumanCancelResult {
  return { status: 'rejected', code, message, idempotencyKey, correlationId }
}

function exactHumanCancellationReplay(input: {
  persisted: PersistedCoreEngineSubprocessHumanCancellation
  command: CoreEngineSubprocessHumanCancelCommand
  idempotencyKey: string
  correlationId: string
}): CoreEngineSubprocessHumanCancelAction | null {
  const parsed = coreEngineSubprocessHumanCancelActionSchema.safeParse(input.persisted.action)
  if (!parsed.success) return null
  const action = parsed.data
  if (
    input.persisted.actionLogId !== action.actionLogId ||
    action.idempotencyKey !== input.idempotencyKey ||
    action.correlationId !== input.correlationId ||
    action.actor.userId !== input.command.actorUserId ||
    action.target.tenantId !== input.command.tenantId ||
    action.target.subprocessId !== input.command.subprocessId ||
    action.cancellationState.reason !== input.command.reason ||
    action.cancellationState.actionLogRef !== `action_log:${action.actionLogId}`
  ) {
    return null
  }
  return action
}

function humanTerminalRaceResult(input: {
  terminal: SubprocessCancelRaceSnapshot
  command: CoreEngineSubprocessHumanCancelCommand
  idempotencyKey: string
  correlationId: string
}): CoreEngineSubprocessHumanCancelResult {
  if (input.terminal.terminalCommit === 'result') {
    return {
      status: 'already_terminal',
      resultId: input.terminal.resultId,
      subprocessId: input.command.subprocessId,
      idempotencyKey: input.idempotencyKey,
      correlationId: input.correlationId,
    }
  }
  return rejectedHumanCancellation(
    'SUBPROCESS_STATE_CONFLICT',
    input.terminal.terminalCommit === 'cancellation'
      ? 'another cancellation already won the subprocess terminal race'
      : 'subprocess terminal state changed before human cancellation could commit',
    input.idempotencyKey,
    input.correlationId
  )
}

function cancelContractAction(input: {
  command: CoreEngineSubprocessCancelCommand
  idempotencyKey: string
  correlationId: string
}): CancelSubprocessActionInput {
  return {
    type: SUBPROCESS_CANCEL_ACTION,
    tenantId: input.command.tenantId,
    ownerEmployeeId: input.command.ownerEmployeeId,
    subprocessId: input.command.subprocessId,
    reasonCode: input.command.reasonCode,
    expectedCancellationVersion: input.command.expectedCancellationVersion,
    idempotencyKey: input.idempotencyKey,
    correlationId: input.correlationId,
  }
}

function validateCancellationFence(input: {
  command: CoreEngineSubprocessCancelCommand
  snapshot: CoreEngineSubprocessCancellationSnapshot
  now: Date
}): { code: SubprocessCommandRejected['code']; message: string } | null {
  const { command, snapshot, now } = input
  const dispatch = subprocessDelegationEnvelopeSchema.safeParse(snapshot.dispatch)
  if (!dispatch.success) {
    return {
      code: 'SUBPROCESS_STATE_CONFLICT',
      message: 'authoritative subprocess dispatch is invalid',
    }
  }
  if (
    snapshot.tenantId !== command.tenantId ||
    snapshot.ownerEmployeeId !== command.ownerEmployeeId ||
    dispatch.data.tenant_id !== command.tenantId ||
    dispatch.data.owner_employee_id !== command.ownerEmployeeId ||
    dispatch.data.lineage.subprocess_id !== command.subprocessId
  ) {
    return {
      code: 'SUBPROCESS_PRINCIPAL_MISMATCH',
      message: 'tenant, owning employee, and subprocess must match server-owned dispatch state',
    }
  }
  if (
    snapshot.parentSessionId !== command.sessionId ||
    snapshot.parentSessionVersion !== command.expectedSessionVersion ||
    snapshot.parentRunId !== command.runId ||
    snapshot.parentRunLeaseOwner !== command.runLeaseOwner ||
    snapshot.parentRunLeaseGeneration !== command.runLeaseGeneration ||
    snapshot.parentStepId !== command.stepId ||
    snapshot.parentToolCallId !== command.toolCallId ||
    dispatch.data.lineage.parent_session_id !== command.sessionId ||
    dispatch.data.lineage.parent_run_id !== command.runId ||
    dispatch.data.lineage.parent_step_id !== command.stepId ||
    dispatch.data.lineage.parent_tool_call_id !== command.toolCallId
  ) {
    return {
      code: 'SUBPROCESS_STATE_CONFLICT',
      message:
        'parent session, run, lease owner/generation, step, and tool-call fence must match exactly',
    }
  }
  if (snapshot.parentAgentLoopVersion !== 'canonical') {
    return {
      code: 'SUBPROCESS_STATE_CONFLICT',
      message: 'parent agent loop version must be canonical',
    }
  }
  const leaseExpiresAt = Date.parse(snapshot.parentRunLeaseExpiresAt)
  if (
    snapshot.parentRunFinishedAt !== null ||
    !Number.isFinite(leaseExpiresAt) ||
    leaseExpiresAt <= now.getTime()
  ) {
    return {
      code: 'SUBPROCESS_STATE_CONFLICT',
      message: 'parent run must be unfinished and its exact generation lease must be unexpired',
    }
  }
  return null
}

function exactCancellationReplay(input: {
  persisted: PersistedCoreEngineSubprocessCancellation
  command: CoreEngineSubprocessCancelCommand
  idempotencyKey: string
  correlationId: string
}): boolean {
  const { persisted, command, idempotencyKey, correlationId } = input
  const parsedAction = coreEngineSubprocessCancelActionSchema.safeParse(persisted.action)
  if (!parsedAction.success) return false
  const action = parsedAction.data
  const expectedContractAction = cancelContractAction({ command, idempotencyKey, correlationId })
  return (
    persisted.actionLogId === action.actionLogId &&
    action.type === SUBPROCESS_CANCEL_ACTION &&
    action.idempotencyKey === idempotencyKey &&
    action.correlationId === correlationId &&
    action.commandFingerprint === idempotencyKey &&
    action.executionFence.tenantId === command.tenantId &&
    action.executionFence.ownerEmployeeId === command.ownerEmployeeId &&
    action.executionFence.sessionId === command.sessionId &&
    action.executionFence.sessionVersion === command.expectedSessionVersion &&
    action.executionFence.runId === command.runId &&
    action.executionFence.runLeaseOwner === command.runLeaseOwner &&
    action.executionFence.runLeaseGeneration === command.runLeaseGeneration &&
    action.executionFence.stepId === command.stepId &&
    action.executionFence.toolCallId === command.toolCallId &&
    action.target.subprocessId === command.subprocessId &&
    action.target.expectedCancellationVersion === command.expectedCancellationVersion &&
    action.target.nextCancellationVersion === command.expectedCancellationVersion + 1 &&
    action.cancellationState.terminalStatus === 'cancelled' &&
    action.cancellationState.outboxState === 'pending' &&
    action.cancellationState.reasonCode === command.reasonCode &&
    action.cancellationState.actionLogRef === `action_log:${action.actionLogId}` &&
    uuidSchema.safeParse(action.cancellationState.resultId).success &&
    canonicalSubprocessJson(action.contractAction) ===
      canonicalSubprocessJson(expectedContractAction) &&
    action.policyEvidence.decision === 'allow' &&
    action.policyEvidence.policy_key === 'core.agent_coordination.subprocess.cancel.v1' &&
    action.policyEvidence.authority === 'coreengine' &&
    action.policyEvidence.owner_employee_id === command.ownerEmployeeId &&
    action.policyEvidence.parent_run_id === command.runId &&
    action.policyEvidence.target_scope === 'same_employee_subprocess_only' &&
    action.policyEvidence.requester_run_employee_delegation_cascade === 'forbidden' &&
    action.runtimeAbort === 'post_commit_deferred'
  )
}

function terminalRaceResult(input: {
  terminal: SubprocessCancelRaceSnapshot
  command: CoreEngineSubprocessCancelCommand
  idempotencyKey: string
  correlationId: string
}): CoreEngineSubprocessCancelResult {
  const precondition = {
    tenantId: input.command.tenantId,
    ownerEmployeeId: input.command.ownerEmployeeId,
    subprocessId: input.command.subprocessId,
    expectedVersion: input.command.expectedCancellationVersion,
    reasonCode: input.command.reasonCode,
    idempotencyKey: input.idempotencyKey,
    correlationId: input.correlationId,
  }
  const decision = decideSubprocessCancelVsComplete({
    precondition,
    snapshot: input.terminal,
  })
  if (decision.kind === 'already_completed') {
    return {
      status: 'already_terminal',
      resultId: decision.resultId,
      subprocessId: input.command.subprocessId,
      cancellationVersion: decision.cancellationVersion,
      idempotencyKey: input.idempotencyKey,
      correlationId: input.correlationId,
      runtimeAbort: 'not_requested',
    }
  }
  const message =
    decision.kind === 'duplicate_cancellation'
      ? 'cancelled terminal state exists without exact CoreEngine action-log replay evidence'
      : decision.kind === 'state_conflict'
        ? `subprocess cancellation state conflict: ${decision.reason}`
        : 'terminal winner changed before cancellation could commit'
  return rejectedCancellation(
    'SUBPROCESS_STATE_CONFLICT',
    message,
    input.idempotencyKey,
    input.correlationId
  )
}

/**
 * Typed CoreEngine intent -> policy -> action boundary for model-selected subprocess creation.
 * `creationReady`/`cancellationReady` and the transaction ports only ever come from the caller's
 * `options` — this class makes no production-readiness decision of its own. The production
 * singleton (real Kysely-backed transaction ports, real schema-readiness census) is composed in
 * `subprocessPersistencePorts.ts` via `composeSubprocessAuthority`/`coreEngineSubprocessAuthority`,
 * not constructed here: the ports live in that file, and constructing the production instance there
 * avoids a circular import back into this module. P11 result delivery remains a separate, still-open
 * gate — closing it does not require changes to this class.
 */
export class CoreEngineSubprocessAuthority {
  constructor(private readonly options: CoreEngineSubprocessAuthorityOptions) {}

  async execute(intent: CoreEngineSubprocessSpawnIntent): Promise<SpawnSubprocessResult> {
    if (intent.type !== SUBPROCESS_SPAWN_INTENT) {
      throw new Error('COREENGINE_SUBPROCESS_INTENT_UNSUPPORTED')
    }
    const parsedRequest = spawnSubprocessRequestSchema.safeParse(intent.command.request)
    if (!parsedRequest.success) {
      return rejected(
        intent.command,
        'SUBPROCESS_CONTRACT_INVALID',
        parsedRequest.error.issues[0]?.message ?? 'invalid subprocess spawn request'
      )
    }
    const command = { ...intent.command, request: parsedRequest.data }
    const idempotencyKey = coreEngineSubprocessSpawnIdempotencyKey(command)
    const correlationId = coreEngineSubprocessSpawnCorrelationId(command)
    if (!this.options.creationReady || !this.options.transactionPort) {
      return rejected(
        command,
        'SUBPROCESS_STATE_CONFLICT',
        'subprocess creation is disabled until canonical child-session, delivery, cancellation, and recovery gates are ready',
        idempotencyKey,
        correlationId
      )
    }

    // Schema fence. Deliberately here, in the same position as the activation guard above and
    // BEFORE `transactionPort.transaction(...)` below, so no statement is ever issued against a
    // database that lacks the relations and columns this path writes. The guard above is an
    // ACTIVATION gate — it inspects a boolean and an object reference and can say nothing about the
    // schema — so flipping `creationReady` without this would surface a raw Postgres `42P01`
    // (`agent_subprocess_dispatch` absent) or `42703` (`agent_session_run.lease_*`,
    // `agent_session_step.core_engine_idempotency_key` absent from live tables) mid-transaction.
    const schemaRefusal = await refuseWhenSubprocessSchemaUnavailable({
      port: this.options.transactionPort,
      path: 'coreengine.subprocess.spawn',
      tenantId: command.tenantId,
      ownerEmployeeId: command.ownerEmployeeId,
      sessionId: command.sessionId,
      runId: command.runId,
      stepId: command.stepId,
      idempotencyKey,
      correlationId,
    })
    if (schemaRefusal) {
      return rejected(
        command,
        schemaRefusal.code,
        schemaRefusal.message,
        idempotencyKey,
        correlationId
      )
    }

    return this.options.transactionPort.transaction(async (trx) => {
      const existing = await trx.findPersistedSpawn(command.tenantId, idempotencyKey)
      if (existing) {
        if (!replayMatchesCommand(existing, command, idempotencyKey)) {
          return rejected(
            command,
            'SUBPROCESS_IDEMPOTENCY_MISMATCH',
            'persisted spawn does not match the exact canonical request identity',
            idempotencyKey,
            correlationId
          )
        }
        return {
          status: 'duplicate',
          actionLogId: existing.actionLogId,
          dispatchId: existing.envelope.lineage.dispatch_id,
          subprocessId: existing.envelope.lineage.subprocess_id,
          childSessionId: existing.envelope.lineage.child_session_id,
          idempotencyKey,
          correlationId,
        }
      }

      const snapshot = await trx.loadParentSnapshot(command)
      if (!snapshot) {
        return rejected(
          command,
          'SUBPROCESS_STATE_CONFLICT',
          'authoritative parent session state is unavailable',
          idempotencyKey,
          correlationId
        )
      }
      const fenceError = validateParentFence(command, snapshot, new Date())
      if (fenceError) {
        return rejected(
          command,
          'SUBPROCESS_STATE_CONFLICT',
          fenceError,
          idempotencyKey,
          correlationId
        )
      }

      const envelope = buildEnvelope({ command, snapshot, idempotencyKey, correlationId })
      const violation = firstPolicyViolation(envelope, snapshot)
      if (violation) {
        return rejected(
          command,
          violation.code,
          violation.message,
          idempotencyKey,
          correlationId,
          violation.path === 'authority' && violation.code === 'SUBPROCESS_SCOPE_WIDENING'
            ? violation.permittedAuthority
            : undefined
        )
      }
      const action: SpawnSubprocessActionInput = {
        type: SUBPROCESS_SPAWN_ACTION,
        envelope,
        idempotencyKey,
        correlationId,
      }
      validateSpawnIntentActionCorrelation({
        intent: { intent: SUBPROCESS_SPAWN_INTENT, envelope, idempotencyKey, correlationId },
        action,
      })
      const actionLogId = randomUUID()
      const policyEvidence: CoreEngineSubprocessSpawnPolicyEvidence = {
        decision: 'allow',
        policy_key: 'core.agent_coordination.subprocess.spawn.v1',
        authority: 'coreengine',
        owner_employee_id: command.ownerEmployeeId,
        parent_run_id: command.runId,
        effective_budget: envelope.budget_reserved,
      }
      await trx.persistSpawn({
        actionLogId,
        intent: { type: SUBPROCESS_SPAWN_INTENT, command },
        action,
        snapshot,
        policyEvidence,
      })
      return {
        status: 'accepted',
        actionLogId,
        dispatchId: envelope.lineage.dispatch_id,
        subprocessId: envelope.lineage.subprocess_id,
        childSessionId: envelope.lineage.child_session_id,
        idempotencyKey,
        correlationId,
      }
    })
  }

  /**
   * Typed CoreEngine intent -> action authority for model-selected subprocess cancellation. The
   * only productive boundary is the injected atomic port; runtime abort and event emission remain
   * deliberately absent until their verified owners integrate them after commit.
   */
  async executeCancel(
    candidate: CoreEngineSubprocessCancelIntent
  ): Promise<CoreEngineSubprocessCancelResult> {
    if (
      !candidate ||
      typeof candidate !== 'object' ||
      candidate.type !== SUBPROCESS_CANCEL_INTENT
    ) {
      return invalidCancellationResult()
    }
    const parsedCommand = coreEngineSubprocessCancelCommandSchema.safeParse(candidate.command)
    if (!parsedCommand.success) return invalidCancellationResult()

    // Canonicalization and hashing happen only after strict parsing. Runtime identifiers are
    // reject-on-padding, never silently normalized before they enter the fence identity.
    const command: CoreEngineSubprocessCancelCommand = parsedCommand.data
    const idempotencyKey = coreEngineSubprocessCancelIdempotencyKey(command)
    const correlationId = coreEngineSubprocessCancelCorrelationId(command)
    if (!this.options.cancellationReady || !this.options.cancellationTransactionPort) {
      return rejectedCancellation(
        'SUBPROCESS_STATE_CONFLICT',
        'subprocess cancellation is disabled until its canonical atomic persistence port is integrated',
        idempotencyKey,
        correlationId
      )
    }

    // Same fence, same position, cancel side: before the transaction, after the activation gate.
    // Cancellation writes `agent_subprocess_result` and reads the dispatch, so it carries the same
    // 42P01 exposure as spawn plus the parent-run lease columns' 42703 one.
    const schemaRefusal = await refuseWhenSubprocessSchemaUnavailable({
      port: this.options.cancellationTransactionPort,
      path: 'coreengine.subprocess.cancel',
      tenantId: command.tenantId,
      ownerEmployeeId: command.ownerEmployeeId,
      sessionId: command.sessionId,
      runId: command.runId,
      stepId: command.stepId,
      subprocessId: command.subprocessId,
      idempotencyKey,
      correlationId,
    })
    if (schemaRefusal) {
      return rejectedCancellation(
        schemaRefusal.code,
        schemaRefusal.message,
        idempotencyKey,
        correlationId
      )
    }

    const now = this.options.now?.() ?? new Date()
    const idFactory = this.options.idFactory ?? randomUUID
    return this.options.cancellationTransactionPort.transaction(async (trx) => {
      const persisted = await trx.findPersistedCancellation({
        tenantId: command.tenantId,
        ownerEmployeeId: command.ownerEmployeeId,
        idempotencyKey,
      })
      if (persisted) {
        if (!exactCancellationReplay({ persisted, command, idempotencyKey, correlationId })) {
          return rejectedCancellation(
            'SUBPROCESS_IDEMPOTENCY_MISMATCH',
            'persisted cancellation does not match the exact command, execution fence, terminal state, and policy evidence',
            idempotencyKey,
            correlationId
          )
        }
        const action = coreEngineSubprocessCancelActionSchema.parse(persisted.action)
        return {
          status: 'duplicate',
          actionLogId: action.actionLogId,
          cancellationResultId: action.cancellationState.resultId,
          subprocessId: command.subprocessId,
          cancellationVersion: action.target.nextCancellationVersion,
          idempotencyKey,
          correlationId,
          runtimeAbort: 'deferred',
        }
      }

      const snapshot = await trx.loadCancellationSnapshot(command)
      if (!snapshot) {
        return rejectedCancellation(
          'SUBPROCESS_STATE_CONFLICT',
          'authoritative subprocess cancellation snapshot is unavailable',
          idempotencyKey,
          correlationId
        )
      }
      const fenceError = validateCancellationFence({ command, snapshot, now })
      if (fenceError) {
        return rejectedCancellation(
          fenceError.code,
          fenceError.message,
          idempotencyKey,
          correlationId
        )
      }

      const precondition = {
        tenantId: command.tenantId,
        ownerEmployeeId: command.ownerEmployeeId,
        subprocessId: command.subprocessId,
        expectedVersion: command.expectedCancellationVersion,
        reasonCode: command.reasonCode,
        idempotencyKey,
        correlationId,
      }
      try {
        validateSubprocessCancellationPrecondition({
          dispatch: snapshot.dispatch,
          precondition,
        })
      } catch (error) {
        return rejectedCancellation(
          error instanceof Error && error.message.startsWith('SUBPROCESS_PRINCIPAL_MISMATCH')
            ? 'SUBPROCESS_PRINCIPAL_MISMATCH'
            : 'SUBPROCESS_CONTRACT_INVALID',
          error instanceof Error ? error.message : 'invalid subprocess cancellation precondition',
          idempotencyKey,
          correlationId
        )
      }

      const decision = decideSubprocessCancelVsComplete({
        precondition,
        snapshot: snapshot.terminal,
      })
      if (decision.kind !== 'commit_cancellation') {
        return terminalRaceResult({
          terminal: snapshot.terminal,
          command,
          idempotencyKey,
          correlationId,
        })
      }

      const actionLogId = idFactory()
      const cancellationResultId = idFactory()
      const contractIntent = {
        intent: SUBPROCESS_CANCEL_INTENT,
        tenantId: command.tenantId,
        ownerEmployeeId: command.ownerEmployeeId,
        subprocessId: command.subprocessId,
        reasonCode: command.reasonCode,
        expectedCancellationVersion: command.expectedCancellationVersion,
        idempotencyKey,
        correlationId,
      } as const
      const contractAction = cancelContractAction({ command, idempotencyKey, correlationId })
      validateCancelIntentActionCorrelation({ intent: contractIntent, action: contractAction })
      const action: CoreEngineSubprocessCancelAction = {
        type: SUBPROCESS_CANCEL_ACTION,
        actionLogId,
        idempotencyKey,
        correlationId,
        commandFingerprint: idempotencyKey,
        executionFence: {
          tenantId: command.tenantId,
          ownerEmployeeId: command.ownerEmployeeId,
          sessionId: command.sessionId,
          sessionVersion: command.expectedSessionVersion,
          runId: command.runId,
          runLeaseOwner: command.runLeaseOwner,
          runLeaseGeneration: command.runLeaseGeneration,
          stepId: command.stepId,
          toolCallId: command.toolCallId,
        },
        target: {
          subprocessId: command.subprocessId,
          expectedCancellationVersion: command.expectedCancellationVersion,
          nextCancellationVersion: decision.nextCancellationVersion,
        },
        cancellationState: {
          resultId: cancellationResultId,
          terminalStatus: 'cancelled',
          outboxState: 'pending',
          reasonCode: command.reasonCode,
          actionLogRef: `action_log:${actionLogId}`,
        },
        contractAction,
        policyEvidence: {
          decision: 'allow',
          policy_key: 'core.agent_coordination.subprocess.cancel.v1',
          authority: 'coreengine',
          owner_employee_id: command.ownerEmployeeId,
          parent_run_id: command.runId,
          target_scope: 'same_employee_subprocess_only',
          requester_run_employee_delegation_cascade: 'forbidden',
        },
        runtimeAbort: 'post_commit_deferred',
      }
      const commit = await trx.persistCancellationIfStillAuthorized({
        intent: { type: SUBPROCESS_CANCEL_INTENT, command },
        action,
        snapshot,
        finalFence: {
          tenantId: command.tenantId,
          ownerEmployeeId: command.ownerEmployeeId,
          sessionId: command.sessionId,
          sessionVersion: command.expectedSessionVersion,
          runId: command.runId,
          runLeaseOwner: command.runLeaseOwner,
          runLeaseGeneration: command.runLeaseGeneration,
          stepId: command.stepId,
          toolCallId: command.toolCallId,
          subprocessId: command.subprocessId,
          expectedTerminalCommit: 'none',
          expectedCancellationVersion: command.expectedCancellationVersion,
          runMustBeUnfinishedAtCommit: true,
          leaseMustBeUnexpiredAtCommit: true,
        },
      })
      if (commit.outcome === 'runtime_fence_lost') {
        return rejectedCancellation(
          'SUBPROCESS_STATE_CONFLICT',
          'parent run or exact owner/generation lease fence changed before atomic cancellation commit',
          idempotencyKey,
          correlationId
        )
      }
      if (commit.outcome === 'terminal_race_lost') {
        return terminalRaceResult({
          terminal: commit.terminal,
          command,
          idempotencyKey,
          correlationId,
        })
      }
      return {
        status: 'cancelled',
        actionLogId,
        cancellationResultId,
        subprocessId: command.subprocessId,
        cancellationVersion: decision.nextCancellationVersion,
        idempotencyKey,
        correlationId,
        runtimeAbort: 'deferred',
      }
    })
  }

  /**
   * Authenticated human stop for task-backed subprocesses. This path has no model run lease:
   * authority comes from the parent task/employee binding and the human's same-tenant role.
   */
  async executeHumanCancel(
    candidate: CoreEngineSubprocessHumanCancelIntent
  ): Promise<CoreEngineSubprocessHumanCancelResult> {
    if (!candidate || candidate.type !== COREENGINE_SUBPROCESS_HUMAN_CANCEL_INTENT) {
      return rejectedHumanCancellation(
        'SUBPROCESS_CONTRACT_INVALID',
        'invalid human subprocess cancellation command',
        INVALID_SUBPROCESS_CANCEL_IDEMPOTENCY_KEY,
        INVALID_SUBPROCESS_CANCEL_CORRELATION_ID
      )
    }
    const parsedCommand = coreEngineSubprocessHumanCancelCommandSchema.safeParse(candidate.command)
    if (!parsedCommand.success) {
      return rejectedHumanCancellation(
        'SUBPROCESS_CONTRACT_INVALID',
        parsedCommand.error.issues[0]?.message ?? 'invalid human subprocess cancellation command',
        INVALID_SUBPROCESS_CANCEL_IDEMPOTENCY_KEY,
        INVALID_SUBPROCESS_CANCEL_CORRELATION_ID
      )
    }

    const command = parsedCommand.data
    const idempotencyKey = coreEngineSubprocessHumanCancelIdempotencyKey(command)
    const correlationId = coreEngineSubprocessHumanCancelCorrelationId(command)
    const port = this.options.humanCancellationTransactionPort
    if (!port) {
      return rejectedHumanCancellation(
        'SUBPROCESS_STATE_CONFLICT',
        'human subprocess cancellation persistence is not integrated',
        idempotencyKey,
        correlationId
      )
    }

    const schemaRefusal = await refuseWhenSubprocessSchemaUnavailable({
      port,
      path: 'coreengine.subprocess.human_cancel',
      tenantId: command.tenantId,
      subprocessId: command.subprocessId,
      idempotencyKey,
      correlationId,
    })
    if (schemaRefusal) {
      return rejectedHumanCancellation(
        'SUBPROCESS_SCHEMA_UNAVAILABLE',
        schemaRefusal.message,
        idempotencyKey,
        correlationId
      )
    }

    const idFactory = this.options.idFactory ?? randomUUID
    return port.transaction(async (trx) => {
      const persisted = await trx.findPersistedHumanCancellation({
        tenantId: command.tenantId,
        actorUserId: command.actorUserId,
        idempotencyKey,
      })
      if (persisted) {
        const action = exactHumanCancellationReplay({
          persisted,
          command,
          idempotencyKey,
          correlationId,
        })
        if (!action) {
          return rejectedHumanCancellation(
            'SUBPROCESS_IDEMPOTENCY_MISMATCH',
            'persisted human cancellation does not match the exact actor, target, and reason',
            idempotencyKey,
            correlationId
          )
        }
        return {
          status: 'duplicate',
          actionLogId: action.actionLogId,
          cancellationResultId: action.cancellationState.resultId,
          subprocessId: action.target.subprocessId,
          taskId: action.target.taskId,
          ownerEmployeeId: action.target.ownerEmployeeId,
          reason: action.cancellationState.reason,
          cancellationVersion: action.target.nextCancellationVersion,
          idempotencyKey,
          correlationId,
        }
      }

      const snapshot = await trx.loadHumanCancellationSnapshot(command)
      if (!snapshot) {
        return rejectedHumanCancellation(
          'SUBPROCESS_STATE_CONFLICT',
          'task-backed subprocess cancellation lineage is unavailable',
          idempotencyKey,
          correlationId
        )
      }
      if (
        snapshot.tenantId !== command.tenantId ||
        snapshot.subprocessId !== command.subprocessId
      ) {
        return rejectedHumanCancellation(
          'SUBPROCESS_STATE_CONFLICT',
          'authoritative subprocess target does not match the requested tenant and dispatch',
          idempotencyKey,
          correlationId
        )
      }
      if (!snapshot.actorAuthorizedAs) {
        return rejectedHumanCancellation(
          'SUBPROCESS_FORBIDDEN',
          'only the parent task owner or a same-tenant administrator may cancel this subprocess',
          idempotencyKey,
          correlationId
        )
      }

      const decision = decideSubprocessCancelVsComplete({
        precondition: {
          tenantId: command.tenantId,
          ownerEmployeeId: snapshot.ownerEmployeeId,
          subprocessId: command.subprocessId,
          expectedVersion: snapshot.terminal.cancellationVersion,
          reasonCode: 'human_requested',
          idempotencyKey,
          correlationId,
        },
        snapshot: snapshot.terminal,
      })
      if (decision.kind === 'already_completed') {
        return {
          status: 'already_terminal',
          resultId: decision.resultId,
          subprocessId: command.subprocessId,
          idempotencyKey,
          correlationId,
        }
      }
      if (decision.kind !== 'commit_cancellation') {
        return humanTerminalRaceResult({
          terminal: snapshot.terminal,
          command,
          idempotencyKey,
          correlationId,
        })
      }

      const actionLogId = idFactory()
      const cancellationResultId = idFactory()
      const action: CoreEngineSubprocessHumanCancelAction = {
        type: COREENGINE_SUBPROCESS_HUMAN_CANCEL_INTENT,
        actionLogId,
        idempotencyKey,
        correlationId,
        actor: { userId: command.actorUserId },
        target: {
          tenantId: snapshot.tenantId,
          subprocessId: snapshot.subprocessId,
          parentSessionId: snapshot.parentSessionId,
          childSessionId: snapshot.childSessionId,
          taskId: snapshot.taskId,
          ownerEmployeeId: snapshot.ownerEmployeeId,
          expectedCancellationVersion: snapshot.terminal.cancellationVersion,
          nextCancellationVersion: decision.nextCancellationVersion,
        },
        cancellationState: {
          resultId: cancellationResultId,
          terminalStatus: 'cancelled',
          outboxState: 'pending',
          reason: command.reason,
          actionLogRef: `action_log:${actionLogId}`,
        },
        policyEvidence: {
          decision: 'allow',
          policy_key: 'core.agent_coordination.subprocess.human_cancel.v1',
          authority: 'coreengine',
          authorization: snapshot.actorAuthorizedAs,
          target_scope: 'parent_task_assigned_employee_subprocess_only',
        },
      }

      const committed = await trx.persistHumanCancellation({ command, snapshot, action })
      if (committed.outcome === 'authorization_lost') {
        return rejectedHumanCancellation(
          'SUBPROCESS_FORBIDDEN',
          'task ownership or same-tenant administrator authority changed before cancellation commit',
          idempotencyKey,
          correlationId
        )
      }
      if (committed.outcome === 'terminal_race_lost') {
        if (
          committed.terminal.terminalCommit === 'cancellation' &&
          committed.terminal.cancellationIdempotencyKey === idempotencyKey
        ) {
          const winner = await trx.findPersistedHumanCancellation({
            tenantId: command.tenantId,
            actorUserId: command.actorUserId,
            idempotencyKey,
          })
          const exactWinner = winner
            ? exactHumanCancellationReplay({
                persisted: winner,
                command,
                idempotencyKey,
                correlationId,
              })
            : null
          if (exactWinner) {
            return {
              status: 'duplicate',
              actionLogId: exactWinner.actionLogId,
              cancellationResultId: exactWinner.cancellationState.resultId,
              subprocessId: exactWinner.target.subprocessId,
              taskId: exactWinner.target.taskId,
              ownerEmployeeId: exactWinner.target.ownerEmployeeId,
              reason: exactWinner.cancellationState.reason,
              cancellationVersion: exactWinner.target.nextCancellationVersion,
              idempotencyKey,
              correlationId,
            }
          }
        }
        return humanTerminalRaceResult({
          terminal: committed.terminal,
          command,
          idempotencyKey,
          correlationId,
        })
      }
      return {
        status: 'cancelled',
        actionLogId,
        cancellationResultId,
        subprocessId: command.subprocessId,
        taskId: snapshot.taskId,
        ownerEmployeeId: snapshot.ownerEmployeeId,
        reason: command.reason,
        cancellationVersion: decision.nextCancellationVersion,
        idempotencyKey,
        correlationId,
      }
    })
  }
}
