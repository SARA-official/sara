import { z } from 'zod'

import {
  ATOMIC_UNIT_CHAT_EXPLICIT_PROFILE_ID,
  ATOMIC_UNIT_CHAT_PILOT_CAPABILITY_ID,
  ATOMIC_UNIT_CHAT_PILOT_CAPABILITY_VERSION,
  ATOMIC_UNIT_CHAT_TERMINAL_PROFILE_ID,
  type AtomicUnitChatPilotInput,
  type AtomicUnitChatPilotResult,
  type AtomicUnitChatTerminalArtifactFence,
} from '../atomic-units/AtomicUnitChatPilotService'
import {
  BoundedConditionExpressionSchema,
  ConfidenceValueSchema,
  LabelRefSchema,
  LimitationSchema,
  SupportStateSchema,
  TypedQualifierSetSchema,
  TypedValueSchema,
  UnitTypeSchema,
} from '../atomic-units/AtomicUnitTypes'
import type { AtomicUnitRolloutService } from '../atomic-units/AtomicUnitRolloutService'

export const CHAT_ATOMIC_UNIT_SEMANTIC_PROPOSAL_BATCH_SCHEMA =
  'sara.chat.atomic-unit-semantic-proposal-batch.v1' as const

const semanticCategorySchema = z.enum([
  'goal',
  'decision',
  'correction',
  'rejected_option',
  'constraint',
  'open_question',
  'user_asked',
  'commitment',
  'active_object',
  'pending_action',
  'terminology',
  'source_fact',
  // Person knowledge (extractor v3): who somebody is, as opposed to what the user is working on.
  'person_relation',
  'person_attribute',
  'person_biography_event',
  'person_style_note',
])

const producerSchema = z
  .object({
    kind: z.enum(['model', 'chat_semantic_layer', 'upstream_semantic_producer']),
    key: z.string().trim().min(1).max(256),
    version: z.string().trim().min(1).max(128),
    model_provider: z.string().trim().min(1).max(128).optional(),
    model_name: z.string().trim().min(1).max(128).optional(),
    prompt_version: z.string().trim().min(1).max(128).optional(),
  })
  .strict()
  .superRefine((producer, context) => {
    if (
      producer.kind === 'model' &&
      (!producer.model_provider || !producer.model_name || !producer.prompt_version)
    ) {
      context.addIssue({
        code: 'custom',
        message: 'Model producers require provider, model, and prompt versions.',
      })
    }
  })

export const ChatAtomicUnitSemanticMeaningV1Schema = z
  .object({
    label: LabelRefSchema,
    unit_type: UnitTypeSchema,
    value: TypedValueSchema,
    qualifiers: TypedQualifierSetSchema,
    condition: BoundedConditionExpressionSchema.optional(),
  })
  .strict()

const proposalSchema = z
  .object({
    profile_id: z.enum([
      ATOMIC_UNIT_CHAT_EXPLICIT_PROFILE_ID,
      ATOMIC_UNIT_CHAT_TERMINAL_PROFILE_ID,
    ]),
    category: semanticCategorySchema,
    producer: producerSchema,
    source: z.discriminatedUnion('kind', [
      z
        .object({ kind: z.literal('explicit_user_message'), message_id: z.string().uuid() })
        .strict(),
      z.object({ kind: z.literal('assistant_terminal_artifact') }).strict(),
      z.object({ kind: z.literal('tool_terminal_artifact') }).strict(),
    ]),
    meaning: ChatAtomicUnitSemanticMeaningV1Schema,
    proposed_support: SupportStateSchema,
    confidence: ConfidenceValueSchema,
    limitations: z.array(LimitationSchema).max(32).default([]),
  })
  .strict()

export const ChatAtomicUnitSemanticProposalBatchV1Schema = z
  .object({
    schema: z.literal(CHAT_ATOMIC_UNIT_SEMANTIC_PROPOSAL_BATCH_SCHEMA),
    proposals: z.array(proposalSchema).min(1).max(32),
  })
  .strict()

export type ChatAtomicUnitSemanticProposalBatchV1 = z.infer<
  typeof ChatAtomicUnitSemanticProposalBatchV1Schema
>
export type ChatAtomicUnitSemanticProposalV1 = z.infer<typeof proposalSchema>

export interface ChatAtomicUnitShadowDelivery {
  readonly kind: 'terminal_artifact_committed'
  readonly fence: Readonly<AtomicUnitChatTerminalArtifactFence>
  readonly eligible_user_message_ids: readonly string[]
}

export interface ChatAtomicUnitPilotPort {
  propose(input: Readonly<AtomicUnitChatPilotInput>): Promise<AtomicUnitChatPilotResult>
}

export type ChatAtomicUnitShadowHookResult =
  | {
      readonly status: 'disabled' | 'cancelled' | 'invalid_payload' | 'ineligible_delivery'
      readonly processed: 0
      readonly issues: readonly string[]
    }
  | {
      readonly status: 'completed' | 'completed_with_rejections' | 'isolated_failure'
      readonly processed: number
      readonly accepted: number
      readonly rejected: number
      readonly issues: readonly string[]
    }

/** Fail-closed bridge from subject-free model semantics to the AU2 server compiler. */
export class ChatAtomicUnitShadowHookService {
  constructor(
    private readonly rollout: Pick<AtomicUnitRolloutService, 'isExecutionAllowed'>,
    private readonly pilot: ChatAtomicUnitPilotPort
  ) {}

  async dispatch(input: {
    readonly delivery: ChatAtomicUnitShadowDelivery
    readonly payload: unknown
    readonly signal?: AbortSignal
  }): Promise<ChatAtomicUnitShadowHookResult> {
    if (input.signal?.aborted) return cancelled('Cancelled before shadow dispatch.')

    const fence = input.delivery.fence
    try {
      const enabled = await this.rollout.isExecutionAllowed(
        {
          tenant_id: fence.tenant_id,
          capability_id: ATOMIC_UNIT_CHAT_PILOT_CAPABILITY_ID,
          capability_version: ATOMIC_UNIT_CHAT_PILOT_CAPABILITY_VERSION,
        },
        'shadow'
      )
      if (!enabled) {
        return {
          status: 'disabled',
          processed: 0,
          issues: ['The exact tenant and chat pilot version are not allowlisted for shadow use.'],
        }
      }
    } catch (error) {
      return isolated(error, 'Rollout lookup failed closed.')
    }
    if (input.signal?.aborted) return cancelled('Cancelled after rollout validation.')

    const deliveryIssue = validateDelivery(input.delivery)
    if (deliveryIssue) {
      return { status: 'ineligible_delivery', processed: 0, issues: [deliveryIssue] }
    }

    const parsed = ChatAtomicUnitSemanticProposalBatchV1Schema.safeParse(input.payload)
    if (!parsed.success) {
      return {
        status: 'invalid_payload',
        processed: 0,
        issues: parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`),
      }
    }

    const proposals = deduplicateProposals(parsed.data.proposals)
    const results: AtomicUnitChatPilotResult[] = []
    const issues: string[] = []
    for (const proposal of proposals) {
      if (input.signal?.aborted) return cancelled('Cancelled before candidate compilation.')
      const sourceIssue = validateProposalSource(input.delivery, proposal)
      if (sourceIssue) {
        return { status: 'ineligible_delivery', processed: 0, issues: [sourceIssue] }
      }
      try {
        const result = await this.pilot.propose({
          tenant_id: fence.tenant_id,
          thread_id: fence.thread_id,
          terminal_fence: fence,
          proposal,
          signal: input.signal,
        })
        results.push(result)
        if (!result.ok) issues.push(...result.issues)
      } catch (error) {
        issues.push(errorMessage(error))
      }
    }

    const accepted = results.filter((result) => result.ok).length
    const rejected = results.length - accepted + (proposals.length - results.length)
    return {
      status:
        results.length < proposals.length
          ? 'isolated_failure'
          : rejected > 0
            ? 'completed_with_rejections'
            : 'completed',
      processed: results.length,
      accepted,
      rejected,
      issues,
    }
  }
}

function validateDelivery(delivery: ChatAtomicUnitShadowDelivery): string | null {
  const fence = delivery.fence
  if (
    fence.state !== 'completed' ||
    !fence.exactly_once ||
    !fence.current ||
    fence.superseded ||
    fence.invalidated ||
    fence.message_id === null ||
    !Number.isSafeInteger(fence.terminal_sequence) ||
    fence.terminal_sequence < 1 ||
    !Number.isSafeInteger(fence.cancellation_version) ||
    fence.cancellation_version !== 0 ||
    !Number.isSafeInteger(fence.ownership_epoch) ||
    fence.ownership_epoch < 0
  ) {
    return 'Only the current, uncancelled, exactly-once successful terminal run is eligible.'
  }
  return null
}

function validateProposalSource(
  delivery: ChatAtomicUnitShadowDelivery,
  proposal: ChatAtomicUnitSemanticProposalV1
): string | null {
  const explicit = proposal.source.kind === 'explicit_user_message'
  if (
    (explicit && proposal.profile_id !== ATOMIC_UNIT_CHAT_EXPLICIT_PROFILE_ID) ||
    (!explicit && proposal.profile_id !== ATOMIC_UNIT_CHAT_TERMINAL_PROFILE_ID)
  ) {
    return 'The semantic proposal profile does not match its source class.'
  }
  if (
    proposal.source.kind === 'explicit_user_message' &&
    !delivery.eligible_user_message_ids.includes(proposal.source.message_id)
  ) {
    return 'An explicit-user proposal must reference an exact user message authorized by this terminal run.'
  }
  return null
}

function deduplicateProposals(
  proposals: readonly ChatAtomicUnitSemanticProposalV1[]
): readonly ChatAtomicUnitSemanticProposalV1[] {
  return [...new Map(proposals.map((proposal) => [JSON.stringify(proposal), proposal])).values()]
}

function cancelled(issue: string): ChatAtomicUnitShadowHookResult {
  return { status: 'cancelled', processed: 0, issues: [issue] }
}

function isolated(error: unknown, prefix: string): ChatAtomicUnitShadowHookResult {
  return {
    status: 'isolated_failure',
    processed: 0,
    accepted: 0,
    rejected: 0,
    issues: [`${prefix} ${errorMessage(error)}`],
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message.slice(0, 500) : String(error).slice(0, 500)
}

export const chatAtomicUnitShadowHookInternals = {
  validateDelivery,
  validateProposalSource,
  deduplicateProposals,
}
