import { NotFoundError } from '../utils/errors'
import crypto from 'crypto'
import { getDatabase, type Database } from '../config/database'
import { sql, type Kysely } from 'kysely'
import {
  coreEngine,
  type CoreEngineCommand,
  type CoreEngineRequestContext,
  type CoreEngineResult,
} from '../coreengine'
import { autonomyRuntimeService } from './AutonomyRuntimeService'
import { preparedFeedService } from './PreparedFeedService'
import { agenticEngineService } from './AgenticEngineService'
import { agentRunDiagnostics, agentRunDuration } from './agentRunDiagnostics'
import { proposalGovernanceService } from './ProposalGovernanceService'
import {
  preparedEmailIntelligenceService,
  type PreparedEmailIntelligenceResult,
} from './prepared-metadata/PreparedEmailIntelligenceService'

type FeedRow = {
  source_type: string
  source_id: string
  title: string
  summary: string
  rank_score: number
  urgency_score: number
  importance_score: number
  trust_score: number
  reasons: unknown
  suggested_actions: unknown
  prepared_at: Date
}

type ApprovalDecision = 'none' | 'required'

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item)).join(',')}]`
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
    a.localeCompare(b)
  )
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(',')}}`
}

function hash(value: unknown): string {
  return crypto.createHash('sha256').update(stableStringify(value)).digest('hex')
}

function jsonb(value: unknown) {
  return sql`CAST(${JSON.stringify(value)} AS jsonb)`
}

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? (value as Record<string, unknown>) : {}
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}

function asActions(value: unknown): Array<Record<string, unknown>> {
  return asArray(value).filter((item) => item && typeof item === 'object') as Array<
    Record<string, unknown>
  >
}

function asText(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

function summarizeJson(value: unknown, max = 900): string {
  const text = typeof value === 'string' ? value : JSON.stringify(value ?? {}, null, 2)
  return text.length > max ? `${text.slice(0, max)}...` : text
}

function toIntentTodoDescription(input: {
  intent: string
  payload: Record<string, unknown>
  sourceType: string
  sourceId: string
}): string {
  return JSON.stringify({
    intent: input.intent,
    payload: input.payload,
    source_ref: {
      source_type: input.sourceType,
      source_id: input.sourceId,
    },
  })
}

function computeApprovalDecision(params: {
  approvalRules: Record<string, unknown>
  tool: string
  rankScore: number
}): ApprovalDecision {
  const overrides = Array.isArray(params.approvalRules.overrides)
    ? (params.approvalRules.overrides as Array<Record<string, unknown>>)
    : []
  const match = overrides.find((item) => String(item.tool ?? '') === params.tool)
  const defaultRule = String(params.approvalRules.default ?? '').toLowerCase()

  if (match) {
    const approval = String(match.approval ?? 'required').toLowerCase()
    if (approval === 'required') return 'required'
    if (approval === 'auto_if_score_gte') {
      const threshold = Number(match.threshold ?? 0.85)
      return params.rankScore >= threshold * 100 ? 'none' : 'required'
    }
    return 'none'
  }

  return defaultRule === 'required' ? 'required' : 'none'
}

interface EmailFollowupGovernanceInput {
  tenantId: string
  userId: string
  agentId: string
  proposalType: 'next_action'
  sourceFeature: string
  sourceRoute: string
  sourceEntityType: string
  sourceEntityId: string
}

interface EmailFollowupCoreEnginePort {
  execute(
    command: CoreEngineCommand,
    requestContext?: CoreEngineRequestContext
  ): Promise<CoreEngineResult>
}

interface EmailFollowupGovernancePort {
  assertCanCreate(input: EmailFollowupGovernanceInput): Promise<void>
}

interface EmailFollowupReplyStatePort {
  lookupMessage(input: {
    tenantId: string
    messageId: string
    mailboxOwnerUserId: string
  }): Promise<PreparedEmailIntelligenceResult | null>
}

export interface AutonomyEmailFollowupProposalInput {
  tenantId: string
  userId: string
  hatId: string
  agentId: string
  interactionId: string
  sourceId: string
  sourceTitle: string
  sourceSummary: string
  sourceSuggestedActions: unknown
  sourcePreparedAt: Date
  title: string
  summary: string
  actions: Array<Record<string, unknown>>
  plan: Record<string, unknown>
}

/**
 * Creates only a reviewed proposal for a current inbound email follow-up. Keeping CoreEngine
 * proposal creation outside tick preserves tick's producer-only orchestration boundary; this
 * adapter never executes a proposed action or creates an execution run/task.
 */
export class AutonomyEmailFollowupProposalAdapter {
  constructor(
    private readonly db: Kysely<Database> = getDatabase(),
    private readonly engine: EmailFollowupCoreEnginePort = coreEngine,
    private readonly governance: EmailFollowupGovernancePort = proposalGovernanceService,
    private readonly replyState: EmailFollowupReplyStatePort = preparedEmailIntelligenceService
  ) {}

  async create(input: AutonomyEmailFollowupProposalInput): Promise<string | null> {
    const currentSource = await this.db
      .selectFrom('prepared_feed_item as f')
      .innerJoin('email_message as m', (join) =>
        join
          .onRef('m.tenant_id', '=', 'f.tenant_id')
          .onRef('m.user_id', '=', 'f.user_id')
          .onRef('m.id', '=', 'f.source_id')
      )
      .select(['m.id', 'f.title', 'f.summary', 'f.suggested_actions', 'f.prepared_at'])
      .where('f.tenant_id', '=', input.tenantId)
      .where('f.user_id', '=', input.userId)
      .where('f.hat_id', '=', input.hatId)
      .where('f.source_type', '=', 'email_message')
      .where('f.source_id', '=', input.sourceId)
      .where('f.state', '=', 'ready')
      .where('m.tenant_id', '=', input.tenantId)
      .where('m.user_id', '=', input.userId)
      .where('m.id', '=', input.sourceId)
      .where('m.direction', '=', 'inbound')
      .where('m.deleted_at', 'is', null)
      .executeTakeFirst()

    if (
      !currentSource ||
      currentSource.title !== input.sourceTitle ||
      currentSource.summary !== input.sourceSummary ||
      stableStringify(currentSource.suggested_actions) !==
        stableStringify(input.sourceSuggestedActions) ||
      currentSource.prepared_at.getTime() !== input.sourcePreparedAt.getTime()
    ) {
      return null
    }

    const intelligence = await this.replyState.lookupMessage({
      tenantId: input.tenantId,
      messageId: input.sourceId,
      mailboxOwnerUserId: input.userId,
    })
    if (
      intelligence?.message_id === input.sourceId &&
      intelligence.policy.status === 'allowed' &&
      intelligence.signals.some(
        (signal) =>
          signal.signal_key === 'email.reply_state' &&
          signal.status === 'active' &&
          signal.confidence_kind === 'deterministic' &&
          signal.value.state === 'replied_after_confirmed' &&
          signal.source_refs.includes(`email_message:${input.sourceId}`)
      )
    ) {
      return null
    }

    await this.governance.assertCanCreate({
      tenantId: input.tenantId,
      userId: input.userId,
      agentId: input.agentId,
      proposalType: 'next_action',
      sourceFeature: 'mails',
      sourceRoute: '/feed',
      sourceEntityType: 'email_message',
      sourceEntityId: input.sourceId,
    })

    const idempotencyKey = `autonomy-email-followup-v1:${hash({
      tenantId: input.tenantId,
      userId: input.userId,
      hatId: input.hatId,
      sourceType: 'email_message',
      sourceId: input.sourceId,
    })}`
    const result = await this.engine.execute(
      {
        source: 'ui',
        lane: 'execution',
        tenant_id: input.tenantId,
        active_hat_id: input.hatId,
        actor: { type: 'user', id: input.userId },
        idempotency_key: idempotencyKey,
        raw_intent: {
          intent: 'proposals.create',
          payload: {
            interaction_id: input.interactionId,
            agent_id: input.agentId,
            type: 'next_action',
            title: input.title,
            summary: input.summary,
            original_text: `Reviewed email follow-up for ${input.sourceId}: ${input.title}\n\n${input.summary}`,
            actions: input.actions.map((action) => ({
              ...action,
              requires_approval: true,
            })),
            plan: {
              ...input.plan,
              source: {
                source_feature: 'mails',
                source_route: '/feed',
                source_entity_type: 'email_message',
                source_entity_id: input.sourceId,
                source_type: 'email_message',
                source_id: input.sourceId,
                tenant_id: input.tenantId,
                user_id: input.userId,
                hat_id: input.hatId,
              },
              review: { status: 'proposed', auto_execute: false },
            },
            source_feature: 'mails',
            source_route: '/feed',
            source_entity_type: 'email_message',
            source_entity_id: input.sourceId,
          },
        },
      },
      { authenticatedTenantId: input.tenantId }
    )

    if (result.status !== 'success' || result.execution.status === 'error') {
      throw new Error(
        result.errors[0]?.message || 'CoreEngine did not create the email follow-up proposal'
      )
    }

    const resultJson = asObject(result.result_json)
    const resultData = asArray(result.data)
      .map(asObject)
      .find((entry) => entry.type === 'proposal.create.result')
    const proposal = asObject(resultData?.proposal)
    const proposalId =
      result.proposal_id ??
      (typeof resultJson.proposal_id === 'string' ? resultJson.proposal_id : null) ??
      (typeof proposal.id === 'string' ? proposal.id : null)
    if (!proposalId) {
      throw new Error('CoreEngine created an email proposal without returning its id')
    }
    return proposalId
  }
}

export class AutonomyLoopService {
  private readonly emailFollowupProposalAdapter: AutonomyEmailFollowupProposalAdapter

  constructor(private readonly db: Kysely<Database> = getDatabase()) {
    this.emailFollowupProposalAdapter = new AutonomyEmailFollowupProposalAdapter(db)
  }

  private async writeRunEvent(input: {
    runId: string
    type:
      | 'tick_started'
      | 'observe'
      | 'decide'
      | 'proposal_created'
      | 'action_pending_approval'
      | 'action_executed'
      | 'verify'
      | 'checkpoint'
      | 'tick_completed'
      | 'tick_failed'
      | 'delegate'
    payload: Record<string, unknown>
  }) {
    try {
      await this.db
        .insertInto('agent_events')
        .values({
          id: crypto.randomUUID(),
          run_id: input.runId,
          type: input.type as any,
          payload: jsonb(input.payload) as any,
          status: 'processed',
          created_at: new Date(),
        })
        .execute()
    } catch {
      // Fallback for environments where enum values are not migrated yet.
      await this.db
        .insertInto('agent_events')
        .values({
          id: crypto.randomUUID(),
          run_id: input.runId,
          type: 'user_update_plan',
          payload: jsonb({
            phase_type: input.type,
            ...input.payload,
          }) as any,
          status: 'processed',
          created_at: new Date(),
        })
        .execute()
    }
  }

  private async ensureSystemInteraction(input: {
    tenantId: string
    hatId: string
    userId: string
    goal: string
  }): Promise<string> {
    const id = crypto.randomUUID()
    const now = new Date()
    try {
      // Primary insert for current interaction schema (subject/timestamp_start/status).
      const result = await sql<{ id: string }>`
          INSERT INTO interaction (
            id, tenant_id, hat_id, contact_id, project_id, channel, direction,
            subject, timestamp_start, status, metadata, created_at, updated_at
          ) VALUES (
            ${id}, ${input.tenantId}, ${input.hatId}, NULL, NULL, ${'chat'}, ${'outbound'},
            ${input.goal}, ${now}, ${'active'}, ${jsonb({ source: 'autonomy_tick' })}, ${now}, ${now}
          )
          RETURNING id
        `.execute(this.db)
      const row = result.rows[0]
      if (row?.id) return row.id
    } catch (error) {
      const message = String((error as Error)?.message ?? '')
      const supportsLegacyContentShape =
        message.includes('column "subject" of relation "interaction" does not exist') ||
        message.includes('column "timestamp_start" of relation "interaction" does not exist') ||
        message.includes('column "status" of relation "interaction" does not exist')

      // Fall through to legacy interaction schema only when the newer shape is missing.
      if (!supportsLegacyContentShape) {
        throw error
      }
    }

    const fallback = await sql<{ id: string }>`
        INSERT INTO interaction (
          id, tenant_id, hat_id, contact_id, project_id, channel, direction,
          content, metadata, timestamp, created_at, updated_at
        ) VALUES (
          ${id}, ${input.tenantId}, ${input.hatId}, NULL, NULL, ${'chat'}, ${'outbound'},
          ${input.goal}, ${jsonb({ source: 'autonomy_tick' })}, ${now}, ${now}, ${now}
        )
        RETURNING id
      `.execute(this.db)
    const row = fallback.rows[0]
    if (!row?.id) throw new Error('Failed to create system interaction')
    return row.id
  }

  private async hasActiveAutonomyProposal(input: {
    tenantId: string
    hatId: string
    sourceType: string
    sourceId: string
  }): Promise<boolean> {
    let query = this.db
      .selectFrom('ai_proposal')
      .select(['id'])
      .where('tenant_id', '=', input.tenantId)
      .where('hat_id', '=', input.hatId).where(sql<boolean>`
        (
          (
            performance_metrics->>'source_feature' = 'autonomy'
            AND performance_metrics->>'source_entity_type' = ${input.sourceType}
            AND performance_metrics->>'source_entity_id' = ${input.sourceId}
          ) OR (
            ${input.sourceType === 'email_message'}
            AND performance_metrics->>'source_feature' = 'mails'
            AND performance_metrics->>'source_route' = '/feed'
            AND performance_metrics->>'source_entity_type' = 'email_message'
            AND performance_metrics->>'source_entity_id' = ${input.sourceId}
          )
        )
      `)

    // CoreEngine idempotency replays the original proposal after any later status transition.
    // For email, any historical proposal for this exact source is therefore already handled.
    // Generic autonomy keeps its prior active-only behavior.
    if (input.sourceType !== 'email_message') {
      query = query.where('status', 'in', ['proposed', 'accepted'])
    }

    const row = await query.orderBy('created_at', 'desc').limit(1).executeTakeFirst()
    return Boolean(row)
  }

  private async createLearningCandidate(input: {
    tenantId: string
    hatId: string
    createdBy: string
    runId: string
    configHash: string
    outputsSummary: Record<string, unknown>
    notes: Array<Record<string, unknown>>
  }): Promise<string | null> {
    const title = 'Autonomy learning candidate'
    const summary = [
      `Run ${input.runId} produced ${Number(input.outputsSummary.proposals_created ?? 0)} proposals.`,
      `Executed actions: ${Number(input.outputsSummary.actions_executed ?? 0)}.`,
      `Pending approvals: ${Number(input.outputsSummary.actions_pending_approval ?? 0)}.`,
    ].join(' ')
    const proposalJson = {
      source: 'autonomy_loop',
      run_id: input.runId,
      config_hash: input.configHash,
      summary,
      recommendations: input.notes.slice(0, 3),
      apply_to: 'hat_injection_cache',
      injection: {
        type: 'autonomy_learning',
        title,
        compact_summary: summary,
        notes: input.notes.slice(0, 3),
      },
    }

    const row = await this.db
      .insertInto('hat_enrichment_proposal')
      .values({
        id: crypto.randomUUID(),
        tenant_id: input.tenantId,
        hat_id: input.hatId,
        fields: ['prompt_fragment'] as any,
        proposal_json: jsonb(proposalJson) as any,
        status: 'proposed',
        created_by: input.createdBy,
        created_at: new Date(),
        applied_at: null,
      })
      .returning(['id'])
      .executeTakeFirst()

    return row?.id ?? null
  }

  async tick(input: {
    tenantId: string
    userId: string
    hatId: string
    dryRun?: boolean
  }): Promise<Record<string, unknown>> {
    const dryRun = Boolean(input.dryRun)
    const { effective_config, config_hash } = await autonomyRuntimeService.recomputeEffectiveConfig(
      {
        tenantId: input.tenantId,
        userId: input.userId,
        hatId: input.hatId,
      }
    )

    if (!dryRun && effective_config.autonomy.mode === 'off') {
      return {
        status: 'skipped',
        reason: 'autonomy_mode_off',
        hat_id: input.hatId,
        config_hash,
      }
    }

    await preparedFeedService.compile({
      tenantId: input.tenantId,
      userId: input.userId,
      hatId: input.hatId,
      // Use a wider compile window so autonomy can progress through larger inboxes
      // instead of repeatedly cycling only the top slice.
      limit: Math.max(effective_config.autonomy.max_items_per_tick * 3, 500),
    })

    const feed = (await preparedFeedService.list({
      tenantId: input.tenantId,
      userId: input.userId,
      hatId: input.hatId,
      limit: effective_config.autonomy.max_items_per_tick,
    })) as FeedRow[]

    const candidateSnapshot = feed.map((item) => ({
      source_type: item.source_type,
      source_id: item.source_id,
      rank_score: item.rank_score,
    }))
    const run = await this.db
      .insertInto('agent_runs')
      .values({
        id: crypto.randomUUID(),
        tenant_id: input.tenantId,
        created_by: input.userId,
        goal: `autonomy_tick:${input.hatId}`,
        status: 'running',
        hat_id: input.hatId,
        acting_agent_id: effective_config.agent.agent_id,
        current_step: 0,
        max_steps: Math.max(1, effective_config.autonomy.max_items_per_tick),
        memory_context: jsonb({
          mode: effective_config.autonomy.mode,
          dry_run: dryRun,
        }) as any,
        total_cost_microcents: 0,
        budget_limit_microcents: 0,
        lease_owner: null,
        lease_expires_at: null,
        config_hash,
        input_hash: hash(candidateSnapshot),
        replay_of_run_id: null,
        inputs_snapshot: jsonb({
          candidate_snapshot: candidateSnapshot,
        }) as any,
        outputs_summary: jsonb({}) as any,
        created_at: new Date(),
        updated_at: new Date(),
      })
      .returning(['id'])
      .executeTakeFirstOrThrow()

    await this.writeRunEvent({
      runId: run.id,
      type: 'tick_started',
      payload: {
        hat_id: input.hatId,
        mode: effective_config.autonomy.mode,
        config_hash,
        dry_run: dryRun,
      },
    })

    if (!effective_config.agent.agent_id) {
      await this.writeRunEvent({
        runId: run.id,
        type: 'tick_failed',
        payload: {
          reason: 'missing_agent',
        },
      })
      await this.db
        .updateTable('agent_runs')
        .set({
          status: 'failed',
          outputs_summary: jsonb({
            error: 'missing_agent',
          }) as any,
          updated_at: new Date(),
        })
        .where('id', '=', run.id)
        .execute()
      return {
        run_id: run.id,
        status: 'failed',
        reason: 'missing_agent',
      }
    }

    const interactionId = await this.ensureSystemInteraction({
      tenantId: input.tenantId,
      hatId: input.hatId,
      userId: input.userId,
      goal: `Autonomy tick for hat ${input.hatId}`,
    })

    let proposalsCreated = 0
    let actionsPendingApproval = 0
    let actionsExecuted = 0
    let actionsFailed = 0
    let runRequestsCreated = 0
    let runRequestsFailed = 0
    let todosQueued = 0
    const producedRunIds: string[] = []
    const learningNotes: Array<Record<string, unknown>> = []

    for (const item of feed) {
      const hasActiveProposal = await this.hasActiveAutonomyProposal({
        tenantId: input.tenantId,
        hatId: input.hatId,
        sourceType: item.source_type,
        sourceId: item.source_id,
      })

      if (hasActiveProposal) {
        await this.writeRunEvent({
          runId: run.id,
          type: 'decide',
          payload: {
            source_type: item.source_type,
            source_id: item.source_id,
            skipped: true,
            reason: 'active_proposal_exists',
          },
        })
        await preparedFeedService.setUserState({
          tenantId: input.tenantId,
          userId: input.userId,
          hatId: input.hatId,
          sourceType: item.source_type as any,
          sourceId: item.source_id,
          state: 'done',
        })
        continue
      }

      await this.writeRunEvent({
        runId: run.id,
        type: 'observe',
        payload: {
          source_type: item.source_type,
          source_id: item.source_id,
          rank_score: item.rank_score,
        },
      })

      const plannedActions = asActions(item.suggested_actions).map((action) => {
        const tool = String(action.tool ?? action.intent ?? '')
        const payloadPreview = asObject(action.payload_preview)
        const intent =
          typeof action.intent === 'string'
            ? action.intent
            : tool === 'task.create'
              ? 'tasks.create'
              : null
        const requiresApproval =
          computeApprovalDecision({
            approvalRules: effective_config.policy.approval_rules,
            tool,
            rankScore: Number(item.rank_score ?? 0),
          }) === 'required'
        return {
          tool,
          intent,
          payload_preview: payloadPreview,
          requires_approval: requiresApproval,
          user_editable: Boolean(action.user_editable ?? true),
        }
      })

      if (plannedActions.length === 0) {
        await this.writeRunEvent({
          runId: run.id,
          type: 'decide',
          payload: {
            source_type: item.source_type,
            source_id: item.source_id,
            skipped: true,
            reason: 'no_suggested_actions',
          },
        })
        await preparedFeedService.setUserState({
          tenantId: input.tenantId,
          userId: input.userId,
          hatId: input.hatId,
          sourceType: item.source_type as any,
          sourceId: item.source_id,
          state: item.source_type === 'email_message' ? 'seen' : 'done',
        })
        continue
      }

      if (item.source_type === 'email_message') {
        const followupActions = plannedActions
          .filter((action) => action.intent === 'tasks.create')
          .map((action) => ({ ...action, requires_approval: true }))

        if (followupActions.length === 0) {
          await this.writeRunEvent({
            runId: run.id,
            type: 'decide',
            payload: {
              source_type: item.source_type,
              source_id: item.source_id,
              skipped: true,
              reason: 'email_followup_action_not_supported',
            },
          })
          await preparedFeedService.setUserState({
            tenantId: input.tenantId,
            userId: input.userId,
            hatId: input.hatId,
            sourceType: item.source_type as any,
            sourceId: item.source_id,
            state: 'seen',
          })
          continue
        }

        if (dryRun) {
          await this.writeRunEvent({
            runId: run.id,
            type: 'decide',
            payload: {
              source_type: item.source_type,
              source_id: item.source_id,
              skipped: true,
              reason: 'dry_run',
            },
          })
          continue
        }

        try {
          const proposalId = await this.emailFollowupProposalAdapter.create({
            tenantId: input.tenantId,
            userId: input.userId,
            hatId: input.hatId,
            agentId: effective_config.agent.agent_id,
            interactionId,
            sourceId: item.source_id,
            sourceTitle: item.title,
            sourceSummary: item.summary,
            sourceSuggestedActions: item.suggested_actions,
            sourcePreparedAt: item.prepared_at,
            title: `Follow up: ${item.title}`.slice(0, 140),
            summary: item.summary || '',
            actions: followupActions,
            plan: {
              source: {
                source_type: item.source_type,
                source_id: item.source_id,
              },
              rank_score: item.rank_score,
              urgency_score: item.urgency_score,
              importance_score: item.importance_score,
              trust_score: item.trust_score,
              reasons: item.reasons,
              config_hash,
            },
          })

          if (!proposalId) {
            await this.writeRunEvent({
              runId: run.id,
              type: 'decide',
              payload: {
                source_type: item.source_type,
                source_id: item.source_id,
                skipped: true,
                reason: 'source_no_longer_current',
              },
            })
            continue
          }

          proposalsCreated += 1
          actionsPendingApproval += followupActions.length
          await preparedFeedService.setUserState({
            tenantId: input.tenantId,
            userId: input.userId,
            hatId: input.hatId,
            sourceType: item.source_type as any,
            sourceId: item.source_id,
            state: 'seen',
          })
          await this.writeRunEvent({
            runId: run.id,
            type: 'proposal_created',
            payload: {
              proposal_id: proposalId,
              source_type: item.source_type,
              source_id: item.source_id,
              actions: followupActions.length,
              human_review_required: true,
              auto_execute: false,
            },
          })
          await this.writeRunEvent({
            runId: run.id,
            type: 'action_pending_approval',
            payload: {
              proposal_id: proposalId,
              source_type: item.source_type,
              source_id: item.source_id,
              pending_actions: followupActions.length,
              mode: effective_config.autonomy.mode,
            },
          })
          await this.writeRunEvent({
            runId: run.id,
            type: 'verify',
            payload: {
              proposal_id: proposalId,
              source_type: item.source_type,
              source_id: item.source_id,
              proposal_status: 'proposed',
            },
          })
        } catch (error) {
          actionsFailed += 1
          await preparedFeedService.setUserState({
            tenantId: input.tenantId,
            userId: input.userId,
            hatId: input.hatId,
            sourceType: item.source_type as any,
            sourceId: item.source_id,
            state: 'seen',
          })
          await this.writeRunEvent({
            runId: run.id,
            type: 'tick_failed',
            payload: {
              source_type: item.source_type,
              source_id: item.source_id,
              error: summarizeJson(error),
            },
          })
        }
        continue
      }

      const proposal = await this.db
        .insertInto('ai_proposal')
        .values({
          id: crypto.randomUUID(),
          interaction_id: interactionId,
          agent_id: effective_config.agent.agent_id,
          contact_id: null,
          project_id: null,
          hat_id: input.hatId,
          type: 'next_action',
          status: 'proposed',
          title: `Autonomy: ${item.title}`.slice(0, 140),
          summary: item.summary || null,
          original_text:
            `Prepared item ${item.source_type}/${item.source_id}: ${item.title}\n\n` +
            (item.summary || ''),
          final_text: null,
          actions: jsonb(plannedActions) as any,
          plan: jsonb({
            source: {
              source_type: item.source_type,
              source_id: item.source_id,
            },
            rank_score: item.rank_score,
            urgency_score: item.urgency_score,
            importance_score: item.importance_score,
            trust_score: item.trust_score,
            reasons: item.reasons,
          }) as any,
          source_automation_run_id: null,
          auto_execute: effective_config.autonomy.mode === 'auto',
          was_edited: false,
          feedback_notes: null,
          cost_tokens: 0,
          performance_metrics: jsonb({
            source_feature: 'autonomy',
            source_user_id: input.userId,
            source_route: '/feed',
            source_entity_type: item.source_type,
            source_entity_id: item.source_id,
            config_hash,
          }) as any,
          accepted_at: null,
          executed_at: null,
          tenant_id: input.tenantId,
          created_at: new Date(),
          updated_at: new Date(),
        })
        .returning(['id'])
        .executeTakeFirstOrThrow()
      proposalsCreated += 1

      await this.writeRunEvent({
        runId: run.id,
        type: 'proposal_created',
        payload: {
          proposal_id: proposal.id,
          source_type: item.source_type,
          source_id: item.source_id,
          actions: plannedActions.length,
        },
      })

      const executableActions = plannedActions.filter((action) => Boolean(action.intent))
      let proposalActionsPending = 0
      let producedRunId: string | null = null
      let producedTodoCount = 0
      let runCreationFailed = false

      const shouldProduceExecutionRun =
        !dryRun && effective_config.autonomy.mode === 'auto' && executableActions.length > 0

      if (shouldProduceExecutionRun) {
        try {
          const initialTodos = executableActions.map((action) => ({
            description: toIntentTodoDescription({
              intent: String(action.intent),
              payload: asObject(action.payload_preview),
              sourceType: item.source_type,
              sourceId: item.source_id,
            }),
            assigned_agent_id: effective_config.agent.agent_id || null,
            dependency_ids: [],
          }))
          producedTodoCount = initialTodos.length

          const createdRun = await agenticEngineService.createRun({
            tenantId: input.tenantId,
            createdBy: input.userId,
            goal: `autonomy_proposal:${proposal.id}:${item.title}`.slice(0, 220),
            source: 'routine',
            hatId: input.hatId,
            mode: 'execute',
            maxSteps: Math.max(8, initialTodos.length * 4),
            initialTodos,
          })
          producedRunId = createdRun.run.id

          // Ensure producer-generated runs are picked up immediately.
          await agenticEngineService.enqueueRun({
            tenantId: input.tenantId,
            runId: createdRun.run.id,
            trigger: 'process_queue',
          })

          actionsExecuted += producedTodoCount
          runRequestsCreated += 1
          todosQueued += producedTodoCount
          producedRunIds.push(createdRun.run.id)
          await preparedFeedService.setUserState({
            tenantId: input.tenantId,
            userId: input.userId,
            hatId: input.hatId,
            sourceType: item.source_type as any,
            sourceId: item.source_id,
            state: 'done',
          })
        } catch (error) {
          runCreationFailed = true
          actionsFailed += 1
          runRequestsFailed += 1
          await preparedFeedService.setUserState({
            tenantId: input.tenantId,
            userId: input.userId,
            hatId: input.hatId,
            sourceType: item.source_type as any,
            sourceId: item.source_id,
            state: 'seen',
          })

          await this.writeRunEvent({
            runId: run.id,
            type: 'tick_failed',
            payload: {
              proposal_id: proposal.id,
              source_type: item.source_type,
              source_id: item.source_id,
              error: summarizeJson(error),
            },
          })
        }
      } else {
        proposalActionsPending = executableActions.length
        actionsPendingApproval += proposalActionsPending
        await preparedFeedService.setUserState({
          tenantId: input.tenantId,
          userId: input.userId,
          hatId: input.hatId,
          sourceType: item.source_type as any,
          sourceId: item.source_id,
          state: 'seen',
        })
      }

      const nextProposalStatus = runCreationFailed
        ? 'failed'
        : producedRunId
          ? 'accepted'
          : 'proposed'

      await this.db
        .updateTable('ai_proposal')
        .set({
          status: nextProposalStatus,
          plan: jsonb({
            source: {
              source_type: item.source_type,
              source_id: item.source_id,
            },
            rank_score: item.rank_score,
            urgency_score: item.urgency_score,
            importance_score: item.importance_score,
            trust_score: item.trust_score,
            reasons: item.reasons,
            produced_run_id: producedRunId,
            produced_todo_count: producedTodoCount,
          }) as any,
          executed_at: null,
          updated_at: new Date(),
        })
        .where('id', '=', proposal.id)
        .execute()

      if (proposalActionsPending > 0) {
        await this.writeRunEvent({
          runId: run.id,
          type: 'action_pending_approval',
          payload: {
            proposal_id: proposal.id,
            source_type: item.source_type,
            source_id: item.source_id,
            pending_actions: proposalActionsPending,
            mode: effective_config.autonomy.mode,
          },
        })
      }

      if (producedRunId) {
        await this.writeRunEvent({
          runId: run.id,
          type: 'action_executed',
          payload: {
            proposal_id: proposal.id,
            source_type: item.source_type,
            source_id: item.source_id,
            produced_run_id: producedRunId,
            produced_todo_count: producedTodoCount,
            status: 'queued_in_agentic',
          },
        })
      }

      learningNotes.push({
        kind: 'proposal',
        proposal_id: proposal.id,
        source_type: item.source_type,
        source_id: item.source_id,
        status: nextProposalStatus,
        actions: plannedActions.length,
        produced_run_id: producedRunId,
        produced_todo_count: producedTodoCount,
      })

      await this.writeRunEvent({
        runId: run.id,
        type: 'verify',
        payload: {
          proposal_id: proposal.id,
          source_type: item.source_type,
          source_id: item.source_id,
          proposal_status: nextProposalStatus,
        },
      })
    }

    const outputsSummary = {
      candidates: feed.length,
      proposals_created: proposalsCreated,
      actions_pending_approval: actionsPendingApproval,
      actions_executed: actionsExecuted,
      actions_failed: actionsFailed,
      run_requests_created: runRequestsCreated,
      run_requests_failed: runRequestsFailed,
      todos_queued: todosQueued,
      produced_run_ids: producedRunIds.slice(0, 20),
      mode: effective_config.autonomy.mode,
      dry_run: dryRun,
    }

    let learningProposalId: string | null = null
    if (!dryRun && proposalsCreated > 0 && learningNotes.length > 0) {
      learningProposalId = await this.createLearningCandidate({
        tenantId: input.tenantId,
        hatId: input.hatId,
        createdBy: input.userId,
        runId: run.id,
        configHash: config_hash,
        outputsSummary,
        notes: learningNotes,
      })
      if (learningProposalId) {
        await this.writeRunEvent({
          runId: run.id,
          type: 'checkpoint',
          payload: {
            learning_proposal_id: learningProposalId,
          },
        })
      }
    }

    const outputsSummaryWithLearning = {
      ...outputsSummary,
      learning_proposal_id: learningProposalId,
    }

    await this.writeRunEvent({
      runId: run.id,
      type: 'checkpoint',
      payload: outputsSummaryWithLearning,
    })
    await this.writeRunEvent({
      runId: run.id,
      type: 'tick_completed',
      payload: outputsSummaryWithLearning,
    })

    await this.db
      .updateTable('agent_runs')
      .set({
        status: actionsFailed > 0 ? 'failed' : 'completed',
        outputs_summary: jsonb(outputsSummaryWithLearning) as any,
        current_step: feed.length,
        updated_at: new Date(),
      })
      .where('id', '=', run.id)
      .execute()

    return {
      run_id: run.id,
      status: actionsFailed > 0 ? 'failed' : 'completed',
      config_hash,
      ...outputsSummaryWithLearning,
    }
  }

  async listRuns(input: {
    tenantId: string
    userId: string
    canReadDiagnostics?: boolean
    hatId?: string
    limit?: number
  }): Promise<Array<Record<string, unknown>>> {
    const limit = Math.max(1, Math.min(200, Number(input.limit ?? 50)))
    let query = this.db
      .selectFrom('agent_runs')
      .selectAll()
      .where('tenant_id', '=', input.tenantId)
      .$if(!input.canReadDiagnostics, q => q.where('created_by', '=', input.userId))
      .where((eb) =>
        eb.or([eb('goal', 'like', 'autonomy_tick:%'), eb('goal', 'like', 'autonomy_proposal:%')])
      )
      .orderBy('created_at', 'desc')
      .limit(limit)
    if (input.hatId) {
      query = query.where('hat_id', '=', input.hatId)
    }
    const runs = await query.execute()
    return runs.map(run => run.created_by === input.userId
      ? { ...run, duration_ms: agentRunDuration(run) }
      : agentRunDiagnostics(run))
  }

  async getRunEvents(input: {
    tenantId: string
    userId: string
    canReadDiagnostics?: boolean
    runId: string
    limit?: number
  }): Promise<Array<Record<string, unknown>>> {
    const limit = Math.max(1, Math.min(500, Number(input.limit ?? 200)))
    const events = await this.db
      .selectFrom('agent_events')
      .innerJoin('agent_runs', 'agent_runs.id', 'agent_events.run_id')
      .select([
        'agent_runs.created_by',
        'agent_events.id',
        'agent_events.run_id',
        'agent_events.type',
        'agent_events.payload',
        'agent_events.status',
        'agent_events.created_at',
      ])
      .where('agent_runs.tenant_id', '=', input.tenantId)
      .$if(!input.canReadDiagnostics, q => q.where('agent_runs.created_by', '=', input.userId))
      .where('agent_events.run_id', '=', input.runId)
      .orderBy('agent_events.created_at', 'asc')
      .limit(limit)
      .execute()
    return events.map(({ created_by, payload, ...event }) => created_by === input.userId
      ? { ...event, payload }
      : { ...event, content_restricted: true })
  }

  async listLearnings(input: {
    tenantId: string
    hatId?: string
    status?: 'proposed' | 'applied' | 'discarded'
    limit?: number
  }): Promise<Array<Record<string, unknown>>> {
    const limit = Math.max(1, Math.min(200, Number(input.limit ?? 100)))
    let query = this.db
      .selectFrom('hat_enrichment_proposal')
      .selectAll()
      .where('tenant_id', '=', input.tenantId)
      .orderBy('created_at', 'desc')
      .limit(limit)

    if (input.hatId) {
      query = query.where('hat_id', '=', input.hatId)
    }
    if (input.status) {
      query = query.where('status', '=', input.status)
    }

    return query.execute()
  }

  async approveLearning(input: {
    tenantId: string
    userId: string
    proposalId: string
    publishToForum?: boolean
  }): Promise<Record<string, unknown>> {
    const row = await this.db
      .selectFrom('hat_enrichment_proposal')
      .selectAll()
      .where('tenant_id', '=', input.tenantId)
      .where('id', '=', input.proposalId)
      .executeTakeFirst()
    if (!row) {
      throw new Error('Learning proposal not found')
    }

    const payload = asObject(row.proposal_json)
    const injection = asObject(payload.injection)
    const compactSummary = asText(injection.compact_summary) || 'Autonomy learning update'

    await this.db
      .insertInto('hat_injection_cache')
      .values({
        id: crypto.randomUUID(),
        tenant_id: input.tenantId,
        hat_id: row.hat_id,
        injection_hash: hash({
          hat_id: row.hat_id,
          proposal_id: row.id,
          injection,
        }),
        injection_json: jsonb({
          source: 'autonomy_learning',
          proposal_id: row.id,
          meta: {
            summary: compactSummary,
            approved_by: input.userId,
          },
          context_pack: {
            compact_summary: compactSummary,
            notes: asArray(injection.notes),
          },
          injection,
        }) as any,
        created_at: new Date(),
      })
      .execute()

    await this.db
      .updateTable('hat_enrichment_proposal')
      .set({
        status: 'applied',
        applied_at: new Date(),
      })
      .where('tenant_id', '=', input.tenantId)
      .where('id', '=', row.id)
      .execute()

    let threadId: string | null = null
    if (input.publishToForum) {
      const createdThread = await this.db
        .insertInto('forum_thread')
        .values({
          id: crypto.randomUUID(),
          tenant_id: input.tenantId,
          scope_type: 'global',
          scope_id: null,
          category_id: null,
          author_id: input.userId,
          author_type: 'agent',
          title: `Learning Applied: ${compactSummary}`.slice(0, 180),
          content: summarizeJson(payload),
          tags: ['autonomy', 'learning'] as any,
          view_count: 0,
          reply_count: 0,
          like_count: 0,
          is_pinned: false,
          is_locked: false,
          status: 'active',
          metadata: {
            source: 'autonomy_learning',
            proposal_id: row.id,
            hat_id: row.hat_id,
          } as any,
          created_at: new Date(),
          updated_at: new Date(),
          last_activity_at: new Date(),
        })
        .returning(['id'])
        .executeTakeFirst()
      threadId = createdThread?.id ?? null
    }

    return {
      success: true,
      proposal_id: row.id,
      thread_id: threadId,
      status: 'applied',
    }
  }

  async rejectLearning(input: { tenantId: string; proposalId: string }): Promise<void> {
    const updated = await this.db
      .updateTable('hat_enrichment_proposal')
      .set({
        status: 'discarded',
      })
      .where('tenant_id', '=', input.tenantId)
      .where('id', '=', input.proposalId)
      .executeTakeFirst()
    if (!updated.numUpdatedRows || Number(updated.numUpdatedRows) < 1) {
      throw new Error('Learning proposal not found')
    }
  }

  async replayRun(input: {
    tenantId: string
    userId: string
    runId: string
  }): Promise<Record<string, unknown>> {
    const run = await this.db
      .selectFrom('agent_runs')
      .selectAll()
      .where('tenant_id', '=', input.tenantId)
      .where('id', '=', input.runId)
      .where('created_by', '=', input.userId)
      .executeTakeFirst()
    if (!run) {
      throw new NotFoundError('Run')
    }
    const snapshot = asObject(run.inputs_snapshot)
    const candidateSnapshot = asArray(snapshot.candidate_snapshot)
    const replayInputHash = hash(candidateSnapshot)
    const replayRunId = crypto.randomUUID()

    await this.db
      .insertInto('agent_runs')
      .values({
        id: replayRunId,
        tenant_id: run.tenant_id,
        created_by: input.userId,
        goal: `${run.goal} [replay]`,
        status: 'completed',
        hat_id: run.hat_id,
        acting_agent_id: run.acting_agent_id,
        current_step: 0,
        max_steps: run.max_steps,
        memory_context: run.memory_context,
        total_cost_microcents: 0,
        budget_limit_microcents: run.budget_limit_microcents,
        lease_owner: null,
        lease_expires_at: null,
        config_hash: run.config_hash,
        input_hash: replayInputHash,
        replay_of_run_id: run.id,
        inputs_snapshot: jsonb(run.inputs_snapshot) as any,
        outputs_summary: jsonb({
          replay_only: true,
          replay_of_run_id: run.id,
          matches_input_hash: run.input_hash === replayInputHash,
        }) as any,
        created_at: new Date(),
        updated_at: new Date(),
      })
      .execute()

    const originalOutputHash = hash(run.outputs_summary ?? {})
    const replayOutputHash = hash({
      replay_only: true,
      replay_of_run_id: run.id,
      matches_input_hash: run.input_hash === replayInputHash,
    })

    return {
      run_id: replayRunId,
      replay_of_run_id: run.id,
      config_hash: run.config_hash,
      input_hash_original: run.input_hash,
      input_hash_replay: replayInputHash,
      input_hash_matches: run.input_hash === replayInputHash,
      output_hash_original: originalOutputHash,
      output_hash_replay: replayOutputHash,
      output_hash_matches: originalOutputHash === replayOutputHash,
    }
  }
}

export const autonomyLoopService = new AutonomyLoopService()
