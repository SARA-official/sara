import { z } from 'zod'
import { EmailRetrievalGatewayService, requireEmailMailboxOwner } from '../services/retrieval/EmailRetrievalGatewayService'
import type {
  WorkPlannerDynamicChildNodePlan,
  WorkPlannerNodeContinuation,
  WorkPlannerNodeExecutionResult,
  WorkPlannerNodeType,
  WorkPlannerProgressDisposition,
  WorkPlannerProgressSliceState,
} from './types'

const emailRetrievalNodeInputSchema = z
  .object({
    query_terms: z.array(z.string().min(1)).min(1).max(12),
    direction: z.enum(['inbound', 'outbound', 'all']).optional(),
    source_account_ids: z.array(z.string().uuid()).max(20).optional(),
    date_range: z
      .object({ from: z.string().datetime().optional(), to: z.string().datetime().optional() })
      .strict()
      .optional(),
    mailbox_roles: z
      .array(z.enum(['business', 'private', 'billing', 'shared_alias', 'unclassified']))
      .max(5)
      .optional(),
    noise_policy: z.enum(['default', 'opportunity_research', 'forensic_research']).optional(),
    exclude_auto_generated: z.boolean().optional(),
    reply_states: z
      .array(
        z.enum([
          'replied_after_confirmed',
          'no_reply_detected',
          'no_reply_detected_high_coverage',
          'unknown_insufficient_coverage',
          'partial_cross_account_coverage',
          'ambiguous_thread',
          'provider_threading_unreliable',
          'reply_outside_thread_possible',
          'not_applicable',
        ])
      )
      .max(9)
      .optional(),
    order_by: z.enum(['relevance', 'newest_first', 'oldest_first']).optional(),
    candidate_limit: z.number().int().min(1).max(100).optional(),
    result_limit: z.number().int().min(1).max(25).optional(),
    budget_profile: z
      .enum(['fast', 'balanced', 'deep', 'forensic', 'background_exhaustive'])
      .optional(),
  })
  .strict()

export interface WorkPlannerNodeExecutionContext {
  tenantId: string
  requestedBy?: string | null
  runId: string
  /** Persisted run creation time, shared by all nodes and resumptions. */
  runStartedAt?: Date
  nodeId: string
  leaseOwner?: string
  leaseGeneration?: string | number | bigint
  nodeKey: string
  nodeType: WorkPlannerNodeType
  attempt?: number
  input: Record<string, unknown>
  dependencyOutputs: Readonly<Record<string, Readonly<Record<string, unknown>>>>
  continuation: WorkPlannerNodeContinuation | null
  checkpoint?: Readonly<Record<string, unknown>>
  sliceDeadlineAt?: Date
  operationDeadlineAt?: Date | null
  /** Measures real node work; successful completion renews inactivity, never worker maintenance. */
  measureStage?: <T>(stage: string, operation: () => Promise<T>) => Promise<T>
  signal: AbortSignal
  isCancellationRequested: () => Promise<boolean>
  /**
   * Lease-fenced v2 graph expansion. Executors never write planner graph rows
   * directly; the WorkPlanner service remains the sole scheduling owner.
   */
  /**
   * `refused_node_keys` names children the run's fan-out budget declined to
   * create. A caller that waits on its children must exclude them: a node that
   * was never inserted can never become terminal, so counting it as pending is
   * how a budgeted run would hang instead of delivering.
   */
  expandChildren?: (
    children: WorkPlannerDynamicChildNodePlan[]
  ) => Promise<{ inserted_node_count: number; refused_node_keys?: string[] }>
  /**
   * Lease-fenced semantic checkpoint. This is intentionally distinct from a
   * heartbeat so a yielded slice can resume from durable progress.
   */
  checkpointProgress?: (input: {
    checkpoint: Record<string, unknown>
    progressFingerprint: string | null
    disposition: WorkPlannerProgressDisposition
  }) => Promise<WorkPlannerProgressSliceState>
}

export interface WorkPlannerNodeExecutor {
  supports(nodeType: WorkPlannerNodeType, input: Readonly<Record<string, unknown>>): boolean
  execute(context: WorkPlannerNodeExecutionContext): Promise<WorkPlannerNodeExecutionResult>
  resume?(
    context: WorkPlannerNodeExecutionContext,
    continuation: WorkPlannerNodeContinuation
  ): Promise<WorkPlannerNodeExecutionResult>
}

/**
 * Asks the one mail search in the name of the user who started the run, with that user's rights. The planner ledger keeps
 * only opaque references, coverage and limitations. The mails themselves are opened through the normal exact reads.
 */
export class EmailRetrievalWorkPlannerNodeExecutor implements WorkPlannerNodeExecutor {
  constructor(private readonly mail: Pick<EmailRetrievalGatewayService, 'questionRanking'> = new EmailRetrievalGatewayService()) {}

  supports(nodeType: WorkPlannerNodeType, input: Readonly<Record<string, unknown>>): boolean {
    return (
      nodeType === 'email_retrieval' &&
      (input.operation === undefined || input.operation === 'email_retrieval_search')
    )
  }

  async execute(context: WorkPlannerNodeExecutionContext): Promise<WorkPlannerNodeExecutionResult> {
    const input = emailRetrievalNodeInputSchema.parse(context.input)
    // Without the user nobody's mail is read. The refusal is final, a retry would meet the same run.
    const userId = requireEmailMailboxOwner(context.requestedBy)
    context.signal.throwIfAborted()
    if (await context.isCancellationRequested()) {
      throw new DOMException('WorkPlanner cancellation requested.', 'AbortError')
    }

    const found = await this.mail.questionRanking({
      tenantId: context.tenantId,
      userId,
      question: input.query_terms.join(' '),
      queryTerms: input.query_terms,
      direction: input.direction,
      sourceAccountIds: input.source_account_ids,
      dateRange: input.date_range,
      noisePolicy: input.noise_policy,
      excludeAutoGenerated: input.exclude_auto_generated,
      replyStates: input.reply_states,
      orderBy: input.order_by === 'relevance' ? undefined : input.order_by,
      page: { offset: 0, size: input.result_limit ?? 10 },
      signal: context.signal,
    })
    context.signal.throwIfAborted()
    const refs = found.records.map((record) => String(record.ref))
    const matched = found.text_search?.matched_count ?? null
    const limitations = [
      ...found.limitations,
      ...(matched !== null && matched > refs.length
        ? [`${matched - refs.length} further matching mails are not in this result. A higher result_limit or narrower terms show them.`]
        : []),
      ...(input.mailbox_roles?.length ? ['The requested mailbox roles were not applied: the mail search does not order by mailbox role.'] : []),
    ]
    const coverage = {
      readable: found.readable,
      matched_count: matched,
      returned_count: refs.length,
      complete_for_request: found.readable && matched === refs.length,
      gaps: [...(found.readable ? [] : [{ branch: 'email', code: 'no_readable_mailbox' }]), ...(matched !== null && matched > refs.length ? [{ branch: 'email', code: 'more_mails_match' }] : [])],
    }
    return {
      status: 'completed',
      output: {
        schema: 'sara.workplanner.email-retrieval-node.v3',
        candidate_refs: refs,
        candidate_count: refs.length,
        coverage,
        limitations,
        recommended_next_actions: ['Expand only selected exact message or evidence refs.'],
      },
      coverage,
      safe_detail: {
        candidate_count: refs.length,
        readable: found.readable,
        raw_bodies_included: false,
        file_bytes_accessed: false,
      },
    }
  }
}
