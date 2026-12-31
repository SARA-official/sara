import { createHash } from 'node:crypto'

import type {
  CompletionGateResult,
  CompletionPreconditionInput,
  ResponseOwnerGateInput,
  ResponseOwnerGateResult,
  WorkGateBlocker,
} from './contracts'

export function blockerFingerprint(
  blockers: readonly { readonly code: string; readonly ref: string }[]
): string {
  const canonical = sortWorkGateBlockers(blockers).map(({ code, ref }) => ({ code, ref }))
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex')
}

/** Locale-independent UTF-16 code-unit order for durable lists and fingerprints. */
export function sortWorkGateBlockers<T extends { readonly code: string; readonly ref: string }>(
  blockers: readonly T[]
): T[] {
  return [...blockers].sort((left, right) => {
    const leftKey = `${left.code}\u0000${left.ref}`
    const rightKey = `${right.code}\u0000${right.ref}`
    return leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : 0
  })
}

export function evaluateCompletionPreconditions(
  input: CompletionPreconditionInput
): CompletionGateResult {
  const blockers: WorkGateBlocker[] = []

  for (const child of input.children.filter(({ required }) => required)) {
    if (!child.terminal) {
      blockers.push({
        code: child.kind === 'subprocess' ? 'REQUIRED_SUBPROCESS_OPEN' : 'REQUIRED_DELEGATION_OPEN',
        ref: child.ref,
      })
      continue
    }
    if (!child.resultRequired) continue
    if (child.resultRef === null || !child.resultDelivered) {
      blockers.push({
        code:
          child.kind === 'subprocess'
            ? 'SUBPROCESS_RESULT_UNDELIVERED'
            : 'DELEGATION_RESULT_UNDELIVERED',
        ref: child.ref,
      })
    } else if (child.incorporationEvidenceRefs.length === 0) {
      blockers.push({
        code:
          child.kind === 'subprocess'
            ? 'SUBPROCESS_RESULT_NOT_INCORPORATED'
            : 'DELEGATION_RESULT_NOT_INCORPORATED',
        ref: child.resultRef,
      })
    }
  }
  for (const dependency of input.businessDependencies) {
    if (dependency.required && !dependency.resolved) {
      blockers.push({ code: 'BUSINESS_DEPENDENCY_OPEN', ref: dependency.ref })
    }
  }
  for (const humanInput of input.humanInputs) {
    if (humanInput.required && !humanInput.resolved) {
      blockers.push({ code: 'HUMAN_INPUT_OPEN', ref: humanInput.ref })
    }
  }
  if (input.finalResultRef === null) {
    blockers.push({ code: 'FINAL_RESULT_MISSING', ref: input.workRef })
  }
  for (const requirement of input.definitionOfDone) {
    if (requirement.required && requirement.persistedEvidenceRefs.length === 0) {
      blockers.push({ code: 'DEFINITION_OF_DONE_UNPROVEN', ref: requirement.ref })
    }
  }
  for (const slot of input.requiredOutputSlots) {
    if (slot.state === 'pending' || slot.state === 'failed') {
      blockers.push({ code: 'REQUIRED_OUTPUT_NOT_READY', ref: slot.slot_ref })
    }
  }
  if (!input.closeReadinessPassed) {
    blockers.push({ code: 'CLOSE_READINESS_FAILED', ref: input.workRef })
  }
  if (
    input.reviewerSeparationRequired &&
    (input.reviewerEmployeeId === null || input.reviewerEmployeeId === input.responsibleEmployeeId)
  ) {
    blockers.push({ code: 'REVIEWER_SEPARATION_REQUIRED', ref: input.workRef })
  }
  for (const failure of input.unresolvedFailureRefs) {
    blockers.push({
      code:
        failure.kind === 'side_effect_unknown'
          ? 'SIDE_EFFECT_UNKNOWN'
          : 'PERMANENT_FAILURE_UNRESOLVED',
      ref: failure.ref,
    })
  }
  if (!input.occAnchorsCurrent) {
    blockers.push({ code: 'OCC_ANCHOR_STALE', ref: input.workRef })
  }

  if (blockers.length === 0) {
    return {
      outcome: 'allowed',
      requestedTransition: input.requestedTransition,
      blockerFingerprint: null,
      blockers: [],
      recommendedTools: [],
    }
  }
  const sorted = sortWorkGateBlockers(blockers)
  return {
    outcome: 'blocked',
    code: 'COMPLETION_BLOCKED',
    requestedTransition: input.requestedTransition,
    blockerFingerprint: blockerFingerprint(sorted),
    blockers: sorted,
    recommendedTools: recommendedCompletionTools(sorted),
  }
}

function recommendedCompletionTools(blockers: readonly WorkGateBlocker[]): string[] {
  const recommendations = new Set<string>()
  for (const blocker of blockers) {
    if (blocker.code === 'FINAL_RESULT_MISSING') recommendations.add('task_result_create')
    if (blocker.code === 'REQUIRED_OUTPUT_NOT_READY') recommendations.add('artifact_create')
  }
  return [...recommendations].sort()
}

export function evaluateResponseOwnerGate(input: ResponseOwnerGateInput): ResponseOwnerGateResult {
  if (input.subprocessId !== null) {
    return {
      outcome: 'blocked',
      code: 'FINAL_OUTPUT_SUBPROCESS_PROHIBITED',
      ref: input.workRef,
    }
  }
  if (input.actorEmployeeId !== input.responseOwnerEmployeeId) {
    return {
      outcome: 'blocked',
      code: 'FINAL_OUTPUT_RESPONSE_OWNER_REQUIRED',
      ref: input.workRef,
    }
  }
  return { outcome: 'allowed' }
}
