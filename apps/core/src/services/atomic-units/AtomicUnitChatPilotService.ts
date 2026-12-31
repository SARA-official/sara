import { createHash } from 'node:crypto'

import type { ChatAtomicUnitSemanticProposalV1 } from '../chat/ChatAtomicUnitShadowHookService'
import type {
  AtomicUnitCandidateRecordFactory,
  AtomicUnitCandidateRecordFactoryInput,
  ResolvedAtomicUnitSourceContext,
} from './AtomicUnitCandidateRecordFactory'
import {
  validateAtomicUnitCandidate,
  type AtomicUnitCandidateValidationContext,
  type AtomicUnitCandidateValidationResult,
} from './AtomicUnitCandidateValidator'
import type { AtomicUnitRolloutService } from './AtomicUnitRolloutService'
import type { AtomicObjectRef, AtomicUnitCandidateRecord, AtomicUnitStore } from './AtomicUnitStore'
import type { AtomicEvidenceRefV1, AtomicUnitCandidateV1, ObjectRef } from './AtomicUnitTypes'

export const ATOMIC_UNIT_CHAT_PILOT_CAPABILITY_ID = 'atomic-units.chat-explicit-shadow'
export const ATOMIC_UNIT_CHAT_PILOT_CAPABILITY_VERSION = '1.0.0'
export const ATOMIC_UNIT_CHAT_EXPLICIT_PROFILE_ID = 'chat.explicit-user-statement.v1'
export const ATOMIC_UNIT_CHAT_TERMINAL_PROFILE_ID = 'chat.terminal-artifact.v1'

export interface AtomicUnitChatPilotInput {
  readonly tenant_id: string
  readonly thread_id: string
  readonly terminal_fence: Readonly<AtomicUnitChatTerminalArtifactFence>
  readonly proposal: Readonly<ChatAtomicUnitSemanticProposalV1>
  readonly signal?: AbortSignal
}

export interface AtomicUnitChatContextInclusionState {
  readonly enabled: boolean
  readonly toggled_at: string | null
  readonly toggled_by: string | null
}

export interface AtomicUnitChatUserMessageFence {
  readonly tenant_id: string
  readonly thread_id: string
  readonly message_id: string
  readonly role: 'user' | 'assistant' | 'system' | 'tool'
  readonly persisted: boolean
  readonly current: boolean
  readonly deleted: boolean
  readonly invalidated: boolean
  readonly context_inclusion: AtomicUnitChatContextInclusionState
}

export type AtomicUnitChatTerminalState =
  | 'completed'
  | 'eligible_partial'
  | 'cancelled'
  | 'timed_out'
  | 'failed'
  | 'stale'
  | 'non_terminal'

export interface AtomicUnitChatTerminalArtifactFence {
  readonly tenant_id: string
  readonly thread_id: string
  readonly message_id: string | null
  readonly turn_id: string
  readonly run_id: string
  readonly terminal_artifact_id: string
  readonly state: AtomicUnitChatTerminalState
  readonly exactly_once: boolean
  readonly current: boolean
  readonly superseded: boolean
  readonly invalidated: boolean
  readonly terminal_sequence: number
  readonly cancellation_version: number
  readonly ownership_epoch: number
  readonly context_inclusion: AtomicUnitChatContextInclusionState
}

export interface AtomicUnitChatPilotSourceReader {
  getUserMessageFence(input: {
    tenant_id: string
    thread_id: string
    message_id: string
  }): Promise<Readonly<AtomicUnitChatUserMessageFence> | null>
  getTerminalArtifactFence(input: {
    tenant_id: string
    thread_id: string
    message_id: string | null
    turn_id: string
    run_id: string
    terminal_artifact_id: string
  }): Promise<Readonly<AtomicUnitChatTerminalArtifactFence> | null>
  getCandidateValidationContext(input: {
    tenant_id: string
    candidate: Readonly<AtomicUnitCandidateV1>
  }): Promise<
    Omit<
      AtomicUnitCandidateValidationContext,
      'expected_tenant_id' | 'mode' | 'origin_terminal_state'
    >
  >
  resolveObjectRef(ref: ObjectRef): Promise<AtomicObjectRef | undefined>
  resolveSourceContext(
    ref: AtomicEvidenceRefV1,
    kind: 'source' | 'evidence'
  ): Promise<ResolvedAtomicUnitSourceContext | undefined>
}

export type AtomicUnitChatPilotRejectionCode =
  | 'cancelled'
  | 'rollout_disabled'
  | 'profile_not_allowed'
  | 'profile_source_mismatch'
  | 'category_label_mismatch'
  | 'candidate_invalid'
  | 'candidate_policy_blocked'
  | 'explicit_user_message_required'
  | 'context_excluded'
  | 'source_invalidated'
  | 'terminal_artifact_missing'
  | 'terminal_artifact_ineligible'
  | 'source_context_missing'
  | 'stale_source_fence'

export type AtomicUnitChatPilotResult =
  | {
      readonly ok: true
      readonly disposition: 'shadow_candidate'
      readonly candidate: AtomicUnitCandidateRecord
    }
  | {
      readonly ok: false
      readonly disposition: 'rejected'
      readonly code: AtomicUnitChatPilotRejectionCode
      readonly issues: readonly string[]
    }

const SEMANTIC_CATEGORY_LABELS = Object.freeze({
  goal: ['chat.current_goal'],
  decision: ['chat.confirmed_decision'],
  correction: ['chat.user_correction'],
  rejected_option: ['chat.rejected_option'],
  constraint: ['chat.stable_constraint'],
  open_question: ['chat.open_question'],
  user_asked: [] as readonly string[],
  commitment: ['chat.commitment'],
  active_object: ['chat.active_object'],
  pending_action: ['chat.pending_action'],
  terminology: ['chat.terminology'],
  // The generic literal is admitted only by the canonical chat materializer, not this shadow pilot.
  source_fact: [] as readonly string[],
  person_relation: ['person.relation'],
  person_attribute: ['person.attribute'],
  person_biography_event: ['person.biography_event'],
  person_style_note: ['person.style_note'],
} satisfies Record<ChatAtomicUnitSemanticProposalV1['category'], readonly string[]>)

export class AtomicUnitChatPilotService {
  constructor(
    private readonly rollout: AtomicUnitRolloutService,
    private readonly sourceReader: AtomicUnitChatPilotSourceReader,
    private readonly candidateFactory: Pick<AtomicUnitCandidateRecordFactory, 'create'>,
    private readonly store: Pick<AtomicUnitStore, 'intakeCandidate'>,
    private readonly capabilityId = ATOMIC_UNIT_CHAT_PILOT_CAPABILITY_ID,
    private readonly capabilityVersion = ATOMIC_UNIT_CHAT_PILOT_CAPABILITY_VERSION
  ) {}

  async propose(input: Readonly<AtomicUnitChatPilotInput>): Promise<AtomicUnitChatPilotResult> {
    if (input.signal?.aborted) return rejected('cancelled', 'Cancelled before shadow intake.')
    if (
      !(await this.rollout.isExecutionAllowed(
        {
          tenant_id: input.tenant_id,
          capability_id: this.capabilityId,
          capability_version: this.capabilityVersion,
        },
        'shadow'
      ))
    ) {
      return rejected('rollout_disabled', 'The exact tenant and pilot version are not enabled.')
    }

    const profileIssue = validateProfile(input.proposal)
    if (profileIssue) return profileIssue
    if (
      !SEMANTIC_CATEGORY_LABELS[input.proposal.category].includes(input.proposal.meaning.label.key)
    ) {
      return rejected(
        'category_label_mismatch',
        `Label ${input.proposal.meaning.label.key} is not registered for category ${input.proposal.category}.`
      )
    }

    const terminal = await this.readEligibleTerminal(input)
    if (!terminal.ok) return terminal.result
    const explicit = await this.readExplicitSource(input)
    if (!explicit.ok) return explicit.result
    if (input.signal?.aborted)
      return rejected('cancelled', 'Cancelled before candidate compilation.')

    const compiled = await this.compileCandidate(input, terminal.fence, explicit.fence)
    if (!compiled.ok) return compiled.result
    const candidate = compiled.candidate
    const shape = validateAtomicUnitCandidate(candidate, {
      expected_tenant_id: input.tenant_id,
      mode: 'shape',
    })
    if (!shape.ok) return rejectedCandidate(shape)

    const validationContext = await this.sourceReader.getCandidateValidationContext({
      tenant_id: input.tenant_id,
      candidate: shape.candidate,
    })
    const activation = validateAtomicUnitCandidate(shape.candidate, {
      ...validationContext,
      expected_tenant_id: input.tenant_id,
      mode: 'activation',
      origin_terminal_state: 'successful',
    })
    if (!activation.ok) return rejectedPolicyCandidate(activation)
    if (input.signal?.aborted) return rejected('cancelled', 'Cancelled before shadow intake.')

    const terminalArtifactRef = activation.candidate.terminal_artifact
      ? await this.sourceReader.resolveObjectRef(activation.candidate.terminal_artifact)
      : undefined
    if (!terminalArtifactRef || terminalArtifactRef.objectType !== 'chat_turn') {
      return rejected(
        'source_context_missing',
        'The physical terminal artifact reference is unavailable.'
      )
    }

    const createdAt = new Date(terminal.fence.ownership_epoch)
    const factoryInput: AtomicUnitCandidateRecordFactoryInput = {
      candidate: activation.candidate,
      tenantId: input.tenant_id,
      workspaceKey: '00000000-0000-0000-0000-000000000000',
      createdAt,
      expiresAt: new Date(createdAt.getTime() + 7 * 24 * 60 * 60 * 1000),
      inheritedPolicy: pilotSnapshot(input, terminal.fence, explicit.fence, compiled.sourceContext),
      originFence: {
        originRunId: terminal.fence.run_id,
        terminalArtifactId: terminalArtifactRef.objectRefId,
        terminalSequence: terminal.fence.terminal_sequence,
        cancellationVersion: terminal.fence.cancellation_version,
        ownershipEpoch: terminal.fence.ownership_epoch,
      },
      validationContext: { ...validationContext, origin_terminal_state: 'successful' },
      resolveObjectRef: (ref) => this.sourceReader.resolveObjectRef(ref),
      resolveSourceContext: (ref, kind) => this.sourceReader.resolveSourceContext(ref, kind),
    }
    const record = await this.candidateFactory.create(factoryInput)
    if (input.signal?.aborted) return rejected('cancelled', 'Cancelled before shadow intake.')
    if (!(await this.fencesRemainCurrent(input, terminal.fence, explicit.fence))) {
      return rejected(
        'stale_source_fence',
        'The source or authorizing terminal fence became stale.'
      )
    }
    if (input.signal?.aborted) return rejected('cancelled', 'Cancelled before shadow intake.')
    return {
      ok: true,
      disposition: 'shadow_candidate',
      candidate: await this.store.intakeCandidate(record),
    }
  }

  private async readEligibleTerminal(
    input: Readonly<AtomicUnitChatPilotInput>
  ): Promise<
    | { ok: true; fence: Readonly<AtomicUnitChatTerminalArtifactFence> }
    | { ok: false; result: Extract<AtomicUnitChatPilotResult, { ok: false }> }
  > {
    const supplied = input.terminal_fence
    const fence = await this.sourceReader.getTerminalArtifactFence({
      tenant_id: input.tenant_id,
      thread_id: input.thread_id,
      message_id: supplied.message_id,
      turn_id: supplied.turn_id,
      run_id: supplied.run_id,
      terminal_artifact_id: supplied.terminal_artifact_id,
    })
    if (!fence)
      return failed('terminal_artifact_missing', 'No authoritative terminal artifact exists.')
    if (!sameTerminalFence(supplied, fence) || !isEligibleTerminalFence(fence)) {
      return failed(
        'terminal_artifact_ineligible',
        'The proposal requires the current, uncancelled, exactly-once successful terminal run.'
      )
    }
    if (!fence.context_inclusion.enabled) {
      return failed('context_excluded', 'The terminal output is excluded from context.')
    }
    return { ok: true, fence }
  }

  private async readExplicitSource(
    input: Readonly<AtomicUnitChatPilotInput>
  ): Promise<
    | { ok: true; fence: Readonly<AtomicUnitChatUserMessageFence> | null }
    | { ok: false; result: Extract<AtomicUnitChatPilotResult, { ok: false }> }
  > {
    if (input.proposal.source.kind !== 'explicit_user_message') return { ok: true, fence: null }
    const fence = await this.sourceReader.getUserMessageFence({
      tenant_id: input.tenant_id,
      thread_id: input.thread_id,
      message_id: input.proposal.source.message_id,
    })
    if (
      !fence ||
      !fence.persisted ||
      !fence.current ||
      fence.role !== 'user' ||
      fence.tenant_id !== input.tenant_id ||
      fence.thread_id !== input.thread_id ||
      fence.message_id !== input.proposal.source.message_id
    ) {
      return failed(
        'explicit_user_message_required',
        'The proposal is not backed by the exact current persisted user message.'
      )
    }
    if (fence.deleted || fence.invalidated) {
      return failed('source_invalidated', 'The explicit user message is invalidated.')
    }
    if (!fence.context_inclusion.enabled) {
      return failed('context_excluded', 'The explicit user message is excluded from context.')
    }
    return { ok: true, fence }
  }

  private async compileCandidate(
    input: Readonly<AtomicUnitChatPilotInput>,
    terminal: Readonly<AtomicUnitChatTerminalArtifactFence>,
    explicit: Readonly<AtomicUnitChatUserMessageFence> | null
  ): Promise<
    | {
        ok: true
        candidate: AtomicUnitCandidateV1
        sourceContext: ResolvedAtomicUnitSourceContext
      }
    | { ok: false; result: Extract<AtomicUnitChatPilotResult, { ok: false }> }
  > {
    const sourceObject: ObjectRef = explicit
      ? { tenant_id: input.tenant_id, object_type: 'chat_message', object_id: explicit.message_id }
      : terminal.message_id
        ? {
            tenant_id: input.tenant_id,
            object_type: 'chat_message',
            object_id: terminal.message_id,
          }
        : {
            tenant_id: input.tenant_id,
            object_type: 'chat_turn',
            object_id: terminal.terminal_artifact_id,
          }
    const provisional = provisionalEvidence(sourceObject)
    const context = await this.sourceReader.resolveSourceContext(provisional, 'source')
    if (!context || !context.exists || !context.visible || context.deleted || context.noAiUsage) {
      return failed(
        'source_context_missing',
        'The canonical source object is unavailable or blocked.'
      )
    }
    const source = evidenceFromContext(sourceObject, context)
    const proposal = input.proposal
    const subject = {
      tenant_id: input.tenant_id,
      object_type: 'chat_thread' as const,
      object_id: input.thread_id,
    }
    const retryIdentity = deterministicRetryIdentity(input, sourceObject, terminal)
    return {
      ok: true,
      sourceContext: context,
      candidate: {
        id: retryIdentity.candidateId,
        tenant_id: input.tenant_id,
        state: 'pending',
        meaning: { subject, ...proposal.meaning },
        scopes: { primary: { class: 'thread', ref: subject }, additional: [] },
        source_refs: [source],
        evidence_refs: [source],
        contradiction_refs: [],
        proposed_support: proposal.proposed_support,
        confidence: proposal.confidence,
        persistence_intent: 'thread_scoped',
        origin: producerIdentity(proposal),
        origin_run: {
          tenant_id: input.tenant_id,
          object_type: 'chat_run',
          object_id: terminal.run_id,
        },
        origin_turn: {
          tenant_id: input.tenant_id,
          object_type: 'chat_turn',
          object_id: terminal.turn_id,
        },
        terminal_artifact: {
          tenant_id: input.tenant_id,
          object_type: 'chat_turn',
          object_id: terminal.terminal_artifact_id,
        },
        semantic_fingerprint: '0'.repeat(64),
        idempotency_key: retryIdentity.idempotencyKey,
        reason_code: explicit ? 'explicit_source_statement' : 'model_extraction',
        limitations: proposal.limitations,
      },
    }
  }

  private async fencesRemainCurrent(
    input: Readonly<AtomicUnitChatPilotInput>,
    terminal: Readonly<AtomicUnitChatTerminalArtifactFence>,
    explicit: Readonly<AtomicUnitChatUserMessageFence> | null
  ): Promise<boolean> {
    const currentTerminal = await this.sourceReader.getTerminalArtifactFence({
      tenant_id: input.tenant_id,
      thread_id: input.thread_id,
      message_id: terminal.message_id,
      turn_id: terminal.turn_id,
      run_id: terminal.run_id,
      terminal_artifact_id: terminal.terminal_artifact_id,
    })
    if (!currentTerminal || !sameTerminalFence(terminal, currentTerminal)) return false
    if (!explicit) return true
    const currentUser = await this.sourceReader.getUserMessageFence({
      tenant_id: input.tenant_id,
      thread_id: input.thread_id,
      message_id: explicit.message_id,
    })
    return currentUser !== null && JSON.stringify(explicit) === JSON.stringify(currentUser)
  }
}

function validateProfile(
  proposal: Readonly<ChatAtomicUnitSemanticProposalV1>
): Extract<AtomicUnitChatPilotResult, { ok: false }> | null {
  const explicit = proposal.source.kind === 'explicit_user_message'
  const allowed = explicit
    ? proposal.profile_id === ATOMIC_UNIT_CHAT_EXPLICIT_PROFILE_ID
    : proposal.profile_id === ATOMIC_UNIT_CHAT_TERMINAL_PROFILE_ID
  return allowed
    ? null
    : rejected('profile_source_mismatch', 'The proposal profile does not match its source class.')
}

function isEligibleTerminalFence(fence: Readonly<AtomicUnitChatTerminalArtifactFence>): boolean {
  return (
    fence.state === 'completed' &&
    fence.exactly_once &&
    fence.current &&
    !fence.superseded &&
    !fence.invalidated &&
    fence.message_id !== null &&
    Number.isSafeInteger(fence.terminal_sequence) &&
    fence.terminal_sequence >= 1 &&
    Number.isSafeInteger(fence.cancellation_version) &&
    fence.cancellation_version === 0 &&
    Number.isSafeInteger(fence.ownership_epoch) &&
    fence.ownership_epoch >= 0
  )
}

function provisionalEvidence(object: ObjectRef): AtomicEvidenceRefV1 {
  return {
    object,
    locator:
      object.object_type === 'chat_message'
        ? { type: 'structured_field', field_path: ['content'] }
        : { type: 'whole_object' },
    role: 'supporting',
    visibility_scope: 'restricted',
    sensitivity: 'normal',
    trust_tier: 'untrusted',
    allowed_use: ['candidate_generation'],
  }
}

function evidenceFromContext(
  object: ObjectRef,
  context: ResolvedAtomicUnitSourceContext
): AtomicEvidenceRefV1 {
  return {
    object,
    source_version: context.sourceVersion,
    source_hash: context.sourceHash,
    locator:
      object.object_type === 'chat_message'
        ? { type: 'structured_field', field_path: ['content'] }
        : { type: 'whole_object' },
    role: 'supporting',
    observed_at: context.observedAt.toISOString(),
    visibility_scope: context.visibilityScope,
    sensitivity:
      context.sensitivity === 'sensitive' || context.sensitivity === 'restricted'
        ? context.sensitivity
        : 'normal',
    trust_tier: context.trustTier,
    allowed_use: [...context.allowedUse],
  }
}

function producerIdentity(proposal: Readonly<ChatAtomicUnitSemanticProposalV1>) {
  const producer = proposal.producer
  return {
    kind: producer.kind === 'model' ? ('model' as const) : ('extractor' as const),
    key: producer.key,
    version: producer.version,
    model_provider: producer.model_provider,
    model_name: producer.model_name,
    prompt_version: producer.prompt_version,
  }
}

function deterministicRetryIdentity(
  input: Readonly<AtomicUnitChatPilotInput>,
  source: ObjectRef,
  terminal: Readonly<AtomicUnitChatTerminalArtifactFence>
): { readonly candidateId: string; readonly idempotencyKey: string } {
  const digest = createHash('sha256')
    .update(
      stableJson({
        contract: 'sara.chat.atomic-unit-candidate-retry.v2',
        tenant_id: input.tenant_id,
        thread_id: input.thread_id,
        profile_id: input.proposal.profile_id,
        category: input.proposal.category,
        source_choice: input.proposal.source,
        source_object: source,
        meaning: input.proposal.meaning,
        proposed_support: input.proposal.proposed_support,
        confidence: input.proposal.confidence,
        limitations: input.proposal.limitations,
        producer: input.proposal.producer,
        terminal: {
          run_id: terminal.run_id,
          turn_id: terminal.turn_id,
          terminal_artifact_id: terminal.terminal_artifact_id,
          terminal_sequence: terminal.terminal_sequence,
          cancellation_version: terminal.cancellation_version,
          ownership_epoch: terminal.ownership_epoch,
        },
      })
    )
    .digest('hex')
  return {
    candidateId: digestToUuid(digest),
    idempotencyKey: `chat-au2-v2:${digest}`,
  }
}

function digestToUuid(digest: string): string {
  const chars = digest.slice(0, 32).split('')
  chars[12] = '5'
  chars[16] = ['8', '9', 'a', 'b'][Number.parseInt(chars[16], 16) % 4]
  const hex = chars.join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

function stableJson(value: unknown): string {
  return JSON.stringify(sortJson(value))
}

function sortJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortJson)
  if (value && typeof value === 'object') {
    return Object.keys(value as Record<string, unknown>)
      .sort()
      .reduce<Record<string, unknown>>((result, key) => {
        result[key] = sortJson((value as Record<string, unknown>)[key])
        return result
      }, {})
  }
  return value
}

function pilotSnapshot(
  input: Readonly<AtomicUnitChatPilotInput>,
  terminal: Readonly<AtomicUnitChatTerminalArtifactFence>,
  explicit: Readonly<AtomicUnitChatUserMessageFence> | null,
  source: ResolvedAtomicUnitSourceContext
): Readonly<Record<string, unknown>> {
  return {
    source_policy: source.policySnapshot,
    atomic_unit_chat_pilot: {
      schema: 'sara.atomic-unit-chat-pilot-snapshot.v1',
      capability_id: ATOMIC_UNIT_CHAT_PILOT_CAPABILITY_ID,
      capability_version: ATOMIC_UNIT_CHAT_PILOT_CAPABILITY_VERSION,
      profile_id: input.proposal.profile_id,
      category: input.proposal.category,
      producer: input.proposal.producer,
      provenance: {
        source_kind: input.proposal.source.kind,
        thread_id: terminal.thread_id,
        message_id: explicit?.message_id ?? terminal.message_id,
        run_id: terminal.run_id,
        turn_id: terminal.turn_id,
        terminal_artifact_id: terminal.terminal_artifact_id,
        terminal_sequence: terminal.terminal_sequence,
        cancellation_version: terminal.cancellation_version,
        ownership_epoch: terminal.ownership_epoch,
        context_inclusion: terminal.context_inclusion,
      },
    },
  }
}

function sameTerminalFence(
  left: Readonly<AtomicUnitChatTerminalArtifactFence>,
  right: Readonly<AtomicUnitChatTerminalArtifactFence>
): boolean {
  return JSON.stringify(left) === JSON.stringify(right)
}

function rejectedCandidate(
  validation: Extract<AtomicUnitCandidateValidationResult, { ok: false }>
): Extract<AtomicUnitChatPilotResult, { ok: false }> {
  return {
    ok: false,
    disposition: 'rejected',
    code: 'candidate_invalid',
    issues: validation.issues,
  }
}

function rejectedPolicyCandidate(
  validation: Extract<AtomicUnitCandidateValidationResult, { ok: false }>
): Extract<AtomicUnitChatPilotResult, { ok: false }> {
  return {
    ok: false,
    disposition: 'rejected',
    code: 'candidate_policy_blocked',
    issues: validation.issues,
  }
}

function failed(code: AtomicUnitChatPilotRejectionCode, issue: string) {
  return { ok: false as const, result: rejected(code, issue) }
}

function rejected(
  code: AtomicUnitChatPilotRejectionCode,
  issue: string
): Extract<AtomicUnitChatPilotResult, { ok: false }> {
  return { ok: false, disposition: 'rejected', code, issues: [issue] }
}

export const atomicUnitChatPilotInternals = {
  semanticCategoryLabels: SEMANTIC_CATEGORY_LABELS,
  isEligibleTerminalFence,
  deterministicRetryIdentity,
}
