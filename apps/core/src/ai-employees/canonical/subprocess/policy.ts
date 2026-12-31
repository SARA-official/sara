import type {
  SubprocessAuthority,
  SubprocessBudget,
  SubprocessDelegationEnvelope,
  SubprocessExplicitRef,
  SubprocessPermittedAuthority,
  SubprocessRejectionCode,
} from './contracts'
import { normalizeLegacyToolName } from '../tools/legacy-tool-names'

export const DEFAULT_MAX_ACTIVE_SUBPROCESS_SIBLINGS = 4

export const SUBPROCESS_HARD_DENIED_TOOLS = Object.freeze([
  'helper_run_start',
  'helper_run_cancel',
  'team_message_send',
  'team_message_reply',
  'team_message_close',
  'delegate_work',
  'work_dependency_add',
  'work_dependency_remove',
  'team_work_discover',
  'team_work_claim',
  'team_work_release',
  'review_request',
  'review_accept',
  'review_reject',
  'review_request_revision',
  'work_complete',
  'work_reopen',
  'person_question_ask',
  'approval_request_create',
  'item_find_by_name',
  'relationship_propose',
  'knowledge_entry_propose',
  'pending_proposals_read',
  'permanent_relation_promote',
  'permanent_memory_promote',
  'chat_message_create',
] as const)

const hardDeniedTools = new Set<string>(SUBPROCESS_HARD_DENIED_TOOLS)
const budgetKeys = ['input_tokens', 'output_tokens', 'tool_calls', 'cost_micros'] as const

export interface SubprocessPolicyViolation {
  code: SubprocessRejectionCode
  path: string
  message: string
  permittedAuthority?: SubprocessPermittedAuthority
}

export interface ValidateSubprocessPolicyInput {
  envelope: SubprocessDelegationEnvelope
  parentTenantId: string
  parentOwnerEmployeeId: string
  parentSessionId: string
  parentAuthority: SubprocessAuthority
  parentContextRefs: readonly SubprocessExplicitRef[]
  parentEvidenceRefs: readonly SubprocessExplicitRef[]
  /** Total parent budget remaining before any active subprocess reservations are deducted. */
  parentPreReservationRemainingBudget: SubprocessBudget
  activeSiblingReservedBudget: SubprocessBudget
  activeSiblingCount: number
  maxActiveSiblings?: number
  parentSubprocessId?: string | null
}

function unique(values: readonly string[]): boolean {
  return new Set(values).size === values.length
}

function missingFrom(values: readonly string[], available: ReadonlySet<string>): string[] {
  return values.filter((value) => !available.has(value))
}

function uniqueIntersection(
  requested: readonly string[],
  parentValues: ReadonlySet<string>
): string[] {
  const seen = new Set<string>()
  return requested.filter((value) => {
    if (!parentValues.has(value) || seen.has(value)) return false
    seen.add(value)
    return true
  })
}

function permittedAuthorityFor(
  envelope: SubprocessDelegationEnvelope,
  parentAuthority: SubprocessAuthority
): SubprocessPermittedAuthority {
  const excludedTools = new Set(
    [
      ...SUBPROCESS_HARD_DENIED_TOOLS,
      ...parentAuthority.denied_tools,
      ...envelope.authority.denied_tools,
    ].map((tool) => normalizeLegacyToolName(String(tool)))
  )

  return {
    allowed_tools: uniqueIntersection(
      envelope.authority.allowed_tools.map(normalizeLegacyToolName),
      new Set(parentAuthority.allowed_tools.map(normalizeLegacyToolName))
    ).filter((tool) => !excludedTools.has(normalizeLegacyToolName(String(tool)))),
    data_scopes: uniqueIntersection(
      envelope.authority.data_scopes,
      new Set(parentAuthority.data_scopes)
    ),
    write_scopes: uniqueIntersection(
      envelope.authority.write_scopes,
      new Set(parentAuthority.write_scopes)
    ),
  }
}

function refKey(ref: SubprocessExplicitRef): string {
  return `${ref.ref_type}\u0000${ref.ref_id}\u0000${ref.version_ref ?? ''}`
}

export function narrowSubprocessBudget(input: {
  requested: SubprocessBudget
  policyCeiling: SubprocessBudget
  parentUnreservedRemaining: SubprocessBudget
}): SubprocessBudget {
  return Object.fromEntries(
    budgetKeys.map((key) => [
      key,
      Math.min(
        input.requested[key],
        input.policyCeiling[key],
        input.parentUnreservedRemaining[key]
      ),
    ])
  ) as unknown as SubprocessBudget
}

export function validateSubprocessPolicy(
  input: ValidateSubprocessPolicyInput
): SubprocessPolicyViolation[] {
  const violations: SubprocessPolicyViolation[] = []
  const { envelope } = input
  const maxActiveSiblings = Math.max(
    0,
    Math.min(
      DEFAULT_MAX_ACTIVE_SUBPROCESS_SIBLINGS,
      Math.trunc(input.maxActiveSiblings ?? DEFAULT_MAX_ACTIVE_SUBPROCESS_SIBLINGS)
    )
  )

  if (envelope.tenant_id !== input.parentTenantId) {
    violations.push({
      code: 'SUBPROCESS_PRINCIPAL_MISMATCH',
      path: 'tenant_id',
      message: 'subprocess tenant must equal the parent tenant',
    })
  }
  if (
    envelope.owner_employee_id !== input.parentOwnerEmployeeId ||
    envelope.principal.principal_id !== input.parentOwnerEmployeeId
  ) {
    violations.push({
      code: 'SUBPROCESS_PRINCIPAL_MISMATCH',
      path: 'owner_employee_id',
      message: 'subprocess owner and principal must equal the parent employee',
    })
  }
  if (
    envelope.lineage.parent_session_id !== input.parentSessionId ||
    envelope.reporting_target.session_id !== input.parentSessionId
  ) {
    violations.push({
      code: 'SUBPROCESS_REPORTING_TARGET_INVALID',
      path: 'reporting_target.session_id',
      message: 'subprocess reporting target is fixed to the owner parent session',
    })
  }
  if (input.parentSubprocessId) {
    violations.push({
      code: 'SUBPROCESS_NESTING_FORBIDDEN',
      path: 'lineage.parent_session_id',
      message: 'v1 subprocesses cannot spawn nested subprocesses',
    })
  }
  if (input.activeSiblingCount >= maxActiveSiblings) {
    violations.push({
      code: 'SUBPROCESS_SIBLING_LIMIT_REACHED',
      path: 'lineage.parent_run_id',
      message: `active sibling limit ${maxActiveSiblings} has been reached`,
    })
  }

  const parentAllowed = new Set(input.parentAuthority.allowed_tools)
  const parentDataScopes = new Set(input.parentAuthority.data_scopes)
  const parentWriteScopes = new Set(input.parentAuthority.write_scopes)
  const widenedTools = missingFrom(envelope.authority.allowed_tools, parentAllowed)
  const widenedDataScopes = missingFrom(envelope.authority.data_scopes, parentDataScopes)
  const widenedWriteScopes = missingFrom(envelope.authority.write_scopes, parentWriteScopes)
  if (widenedTools.length || widenedDataScopes.length || widenedWriteScopes.length) {
    violations.push({
      code: 'SUBPROCESS_SCOPE_WIDENING',
      path: 'authority',
      message: 'subprocess tool, data, and write authority must be a subset of parent authority',
      permittedAuthority: permittedAuthorityFor(envelope, input.parentAuthority),
    })
  }
  if (
    !unique(envelope.authority.allowed_tools) ||
    !unique(envelope.authority.denied_tools) ||
    !unique(envelope.authority.data_scopes) ||
    !unique(envelope.authority.write_scopes)
  ) {
    violations.push({
      code: 'SUBPROCESS_CONTRACT_INVALID',
      path: 'authority',
      message: 'subprocess authority lists must not contain duplicates',
    })
  }
  const forbiddenTools = envelope.authority.allowed_tools.filter((tool) =>
    hardDeniedTools.has(normalizeLegacyToolName(String(tool)))
  )
  if (forbiddenTools.length) {
    violations.push({
      code: 'SUBPROCESS_FORBIDDEN_TOOL',
      path: 'authority.allowed_tools',
      message: `v1 subprocess hard denylist contains: ${forbiddenTools.join(', ')}`,
    })
  }
  const explicitlyDenied = new Set(
    envelope.authority.denied_tools.map((tool) => normalizeLegacyToolName(String(tool)))
  )
  const allowedAndDenied = envelope.authority.allowed_tools.filter((tool) =>
    explicitlyDenied.has(normalizeLegacyToolName(String(tool)))
  )
  if (allowedAndDenied.length) {
    violations.push({
      code: 'SUBPROCESS_CONTRACT_INVALID',
      path: 'authority',
      message: `tools cannot be both allowed and denied: ${allowedAndDenied.join(', ')}`,
    })
  }

  const availableContextRefs = new Set(input.parentContextRefs.map(refKey))
  const availableEvidenceRefs = new Set(input.parentEvidenceRefs.map(refKey))
  if (
    envelope.context_refs.some((ref) => !availableContextRefs.has(refKey(ref))) ||
    envelope.evidence_refs.some((ref) => !availableEvidenceRefs.has(refKey(ref)))
  ) {
    violations.push({
      code: 'SUBPROCESS_SCOPE_WIDENING',
      path: 'context_refs',
      message: 'subprocess context and evidence must contain only explicit parent-visible refs',
    })
  }

  // `budget_reserved` on the envelope has already been narrowed (via `narrowSubprocessBudget`)
  // to fit whatever the parent has left, so once the parent's unreserved remaining budget for a
  // dimension has hit zero, the narrowed reservation is itself zero and the plain "reservation
  // exceeds remaining" comparison below can never be true — it silently accepts a zero-budget
  // child instead of rejecting the spawn. Check the parent's true unreserved remaining budget
  // directly so an exhausted dimension is always rejected, never narrowed away to nothing.
  const parentUnreservedRemaining = Object.fromEntries(
    budgetKeys.map((key) => [
      key,
      input.parentPreReservationRemainingBudget[key] - input.activeSiblingReservedBudget[key],
    ])
  ) as Record<(typeof budgetKeys)[number], number>

  if (budgetKeys.some((key) => parentUnreservedRemaining[key] <= 0)) {
    violations.push({
      code: 'SUBPROCESS_BUDGET_EXCEEDED',
      path: 'budget_reserved',
      message:
        'no unreserved parent budget remains for a new subprocess; an exhausted budget must reject the spawn rather than narrow the reservation to zero',
    })
  } else if (
    budgetKeys.some(
      (key) =>
        envelope.budget_reserved[key] + input.activeSiblingReservedBudget[key] >
        input.parentPreReservationRemainingBudget[key]
    )
  ) {
    violations.push({
      code: 'SUBPROCESS_BUDGET_EXCEEDED',
      path: 'budget_reserved',
      message:
        'active subprocess reservations exceed the total parent pre-reservation remaining budget',
    })
  }

  return violations
}
