import { proposalSourceAccess } from './ProposalAccess'
/**
 * Proposal Service
 *
 * Canonical AI proposal lifecycle:
 * draft -> proposed -> accepted -> executed
 * proposed -> rejected
 * proposed|accepted|rejected -> cancelled
 */

import {
  sql,
  type ExpressionBuilder,
  type Kysely,
  type RawBuilder,
  type Transaction,
  type Updateable,
} from 'kysely'
import { getDatabase, type Database } from '../config/database'
import type { AIProposalTable } from '../config/database'
import { OperationError } from '../utils/errors'
import type { RequestActorContext } from './logging/types'
import { noteService } from './NoteService'
import { hashRepresentativeEvidence } from './atomic-units/promotion/RepresentativeEvidenceContracts'
import {
  DecisionObservationService,
  KyselyDecisionObservationStore,
} from './DecisionObservationService'
import {
  assertHatBelongsToTenant,
  getOrCreateUnassignedHatId,
  getProjectHatId,
} from './hat-context'
import { activityEventService } from './ActivityEventService'
import {
  PreparedObjectRegistrationService,
  type PreparedObjectRegistrationFailure,
  type PreparedObjectRegistrationResult,
} from './prepared-metadata'
import { companyService } from './CompanyService'

type ProposalStatus = 'draft' | 'proposed' | 'accepted' | 'rejected' | 'executed' | 'cancelled'
type UpdateAIProposal = Updateable<AIProposalTable>

type ProposalRow = AIProposalTable

export type CompanyProposalLinkSource = 'direct' | 'project' | 'contact'

export interface CompanyProposalRow extends ProposalRow {
  company_link_sources: CompanyProposalLinkSource[]
  decided_by_name: string | null
}

export interface CompanyProposalPage {
  items: CompanyProposalRow[]
  page_info: {
    page: number
    page_size: number
    total: number
    total_pages: number
    has_next_page: boolean
    has_previous_page: boolean
  }
  scope: {
    kind: 'direct_project_contact_relationships'
    company_id: string
    sources: CompanyProposalLinkSource[]
    direct_company_supported: true
  }
}

export const PROPOSAL_REVIEW_SNAPSHOT_SCHEMA = 'sara.proposal-review-snapshot.v1' as const
export const PROPOSAL_REVIEW_PREDICTION_OPTIONS = ['accepted', 'rejected', 'corrected'] as const
export const PROPOSAL_REVIEW_PREDICTION_MAX_INPUT_BYTES = 64 * 1024
type ProposalReviewChoice = (typeof PROPOSAL_REVIEW_PREDICTION_OPTIONS)[number]

export interface ProposalReviewPredictionCapture {
  tenantId: string
  userId: string
  proposalId: string
  expectedRevision: string
  expectedSourceHash: string
  idempotencyKey: string
  decisionContextHash: string
  situation: Record<string, unknown>
  options: readonly (typeof PROPOSAL_REVIEW_PREDICTION_OPTIONS)[number][]
  sourceRefs: readonly string[]
  objectRefs: readonly string[]
}

export interface ProposalReviewSnapshot {
  proposal: ProposalRow
  revisionToken: string
}

type ProposalSnapshotDb = Kysely<Database> | Transaction<Database>

const ALLOWED_TRANSITIONS: Record<ProposalStatus, ProposalStatus[]> = {
  draft: ['proposed', 'cancelled'],
  proposed: ['accepted', 'rejected', 'cancelled'],
  accepted: ['executed', 'cancelled'],
  rejected: ['cancelled'],
  executed: [],
  cancelled: [],
}

const PROPOSAL_REVIEW_CONTENT_FIELDS = [
  'interaction_id',
  'agent_id',
  'person_id',
  'project_id',
  'company_id',
  'hat_id',
  'type',
  'title',
  'summary',
  'original_text',
  'final_text',
  'actions',
  'plan',
  'source_automation_run_id',
  'auto_execute',
] as const
const PROPOSAL_REVIEW_CAPTURE_SAVEPOINT = sql.raw('proposal_review_decision_capture')

function hasProposalReviewContentPatch(updates: UpdateAIProposal): boolean {
  return PROPOSAL_REVIEW_CONTENT_FIELDS.some(
    (field) => (updates as Record<string, unknown>)[field] !== undefined
  )
}

function jsonb<T>(value: T): RawBuilder<T> {
  return sql<T>`CAST(${JSON.stringify(value)} AS jsonb)`
}

function proposalContactId(proposal: ProposalRow): string | null {
  return (proposal as any).contact_id ?? proposal.person_id ?? null
}

function proposalReviewTimestamp(value: Date): string {
  if (!(value instanceof Date) || Number.isNaN(value.getTime())) {
    throw new Error('Proposal review snapshot requires a valid database timestamp.')
  }
  return value.toISOString()
}

function buildProposalReviewSituation(
  proposal: ProposalRow,
  revisionToken: string
): Record<string, unknown> {
  return {
    schema: PROPOSAL_REVIEW_SNAPSHOT_SCHEMA,
    channel: 'ai_proposal',
    proposal_revision: revisionToken,
    proposal: {
      id: proposal.id.trim().toLowerCase(),
      interaction_id: proposal.interaction_id,
      agent_id: proposal.agent_id,
      contact_id: proposalContactId(proposal),
      project_id: proposal.project_id,
      company_id: proposal.company_id ?? null,
      hat_id: proposal.hat_id,
      type: proposal.type,
      status: proposal.status,
      title: proposal.title,
      summary: proposal.summary,
      original_text: proposal.original_text,
      final_text: proposal.final_text,
      actions: proposal.actions ?? [],
      plan: proposal.plan ?? {},
      source_automation_run_id: proposal.source_automation_run_id,
      auto_execute: proposal.auto_execute,
      created_at: proposalReviewTimestamp(proposal.created_at),
      updated_at_revision: revisionToken,
    },
  }
}

/** Hash the exact decision-visible proposal content independently of the viewing member. */
export function hashProposalReviewSnapshot(proposal: ProposalRow, revisionToken: string): string {
  return hashRepresentativeEvidence({
    schema: PROPOSAL_REVIEW_SNAPSHOT_SCHEMA,
    proposal_id: proposal.id.trim().toLowerCase(),
    revision: revisionToken,
    situation_json: buildProposalReviewSituation(proposal, revisionToken),
  })
}

/**
 * One tenant-scoped snapshot reader shared by the GET, queued producer, and post-model CAS.
 * Keep `updated_at::text`: converting it to a JS Date loses PostgreSQL sub-millisecond precision.
 */
export async function readProposalReviewSnapshot(
  db: ProposalSnapshotDb,
  id: string,
  tenantId: string,
  lockRow = false,
  viewerId?: string
): Promise<ProposalReviewSnapshot | null> {
  let query = db
    .selectFrom('ai_proposal')
    .selectAll()
    .select(sql<string>`updated_at::text`.as('review_revision_token'))
    .where('id', '=', id)
    .where('tenant_id', '=', tenantId)
  if (viewerId) query = query.where(proposalSourceAccess(viewerId))
  if (lockRow) query = query.forUpdate()
  const row = await query.executeTakeFirst()
  if (!row) return null
  const { review_revision_token: revisionToken, ...proposal } = row
  return { proposal: proposal as ProposalRow, revisionToken }
}

/**
 * Build the immutable, pre-choice context used by the proposal-review prediction queue.
 * Tenant and viewer identity bind the hash and idempotency key but are not sent as model evidence.
 */
export function buildProposalReviewPredictionCapture(input: {
  tenantId: string
  userId: string
  proposal: ProposalRow
  revisionToken: string
}): ProposalReviewPredictionCapture {
  const tenantId = input.tenantId.trim().toLowerCase()
  const userId = input.userId.trim().toLowerCase()
  const proposalId = input.proposal.id.trim().toLowerCase()
  const proposalTenantId = input.proposal.tenant_id.trim().toLowerCase()

  if (!tenantId || !userId || !proposalId || tenantId !== proposalTenantId) {
    throw new Error('Proposal review snapshot requires an authenticated tenant-bound viewer.')
  }
  if (input.proposal.status !== 'proposed') {
    throw new Error('Proposal review prediction requires a proposal that is still proposed.')
  }

  const expectedRevision = input.revisionToken
  if (!expectedRevision.trim()) {
    throw new Error('Proposal review snapshot requires an exact database revision token.')
  }
  const situation = buildProposalReviewSituation(input.proposal, expectedRevision)
  if (
    Buffer.byteLength(JSON.stringify(situation), 'utf8') >
    PROPOSAL_REVIEW_PREDICTION_MAX_INPUT_BYTES
  ) {
    throw new Error('Proposal review prediction input exceeds the complete-context bound.')
  }
  const options = [...PROPOSAL_REVIEW_PREDICTION_OPTIONS]
  const proposalSnapshotHash = hashProposalReviewSnapshot(input.proposal, expectedRevision)
  const sourceRefs = [
    `ai_proposal_revision:${proposalId}:${expectedRevision}:${proposalSnapshotHash}`,
  ]
  const objectRefs = [`ai_proposal:${proposalId}`]
  const decisionContextHash = hashRepresentativeEvidence({
    schema: PROPOSAL_REVIEW_SNAPSHOT_SCHEMA,
    tenant_id: tenantId,
    user_id: userId,
    proposal_id: proposalId,
    revision: expectedRevision,
    situation_json: situation,
    options_json: options,
    source_refs: sourceRefs,
    object_refs: objectRefs,
  })
  const idempotencyKey = [
    'proposal_review_prediction',
    tenantId,
    userId,
    proposalId,
    decisionContextHash,
  ].join(':')

  if (idempotencyKey.length > 300) {
    throw new Error('Proposal review prediction idempotency identity exceeds the stored bounds.')
  }

  return {
    tenantId,
    userId,
    proposalId,
    expectedRevision,
    expectedSourceHash: decisionContextHash,
    idempotencyKey,
    decisionContextHash,
    situation,
    options,
    sourceRefs,
    objectRefs,
  }
}

export interface CreateProposalInput {
  interaction_id?: string | null
  agent_id: string
  contact_id?: string | null
  project_id?: string | null
  company_id?: string | null
  hat_id?: string | null
  type: string
  status?: ProposalStatus
  title?: string | null
  summary?: string | null
  original_text: string
  actions?: unknown[]
  plan?: Record<string, unknown>
  source_automation_run_id?: string | null
  auto_execute?: boolean
  tenant_id: string
  performance_metrics?: Record<string, unknown>
}

export interface ProposalPreparedObjectRegistrar {
  registerAIProposalById(
    tenantId: string,
    proposalId: string
  ): Promise<PreparedObjectRegistrationResult>
}

export interface ProposalPreparedObjectRegistrationFailureEvent {
  code: 'PROPOSAL_PREPARED_OBJECT_REGISTRATION_FAILED'
  mutationCommitted: true
  mutation: 'create' | 'update' | 'transition'
  tenantId: string
  proposalId: string
  failure: PreparedObjectRegistrationFailure
}

export type ProposalPreparedObjectRegistrationFailureObserver = (
  event: ProposalPreparedObjectRegistrationFailureEvent
) => void

const logPreparedObjectRegistrationFailure: ProposalPreparedObjectRegistrationFailureObserver = (
  event
) => {
  console.error(
    '[ProposalService] Proposal mutation committed but prepared-object registration failed',
    event
  )
}

export class ProposalService {
  private readonly db: Kysely<Database>

  constructor(
    db: Kysely<Database> = getDatabase(),
    private readonly preparedObjectRegistrar: ProposalPreparedObjectRegistrar = new PreparedObjectRegistrationService(
      db
    ),
    private readonly observePreparedObjectRegistrationFailure: ProposalPreparedObjectRegistrationFailureObserver = logPreparedObjectRegistrationFailure
  ) {
    this.db = db
  }

  private async registerPreparedObject(
    proposal: ProposalRow,
    mutation: ProposalPreparedObjectRegistrationFailureEvent['mutation']
  ): Promise<void> {
    let result: PreparedObjectRegistrationResult
    try {
      result = await this.preparedObjectRegistrar.registerAIProposalById(
        proposal.tenant_id,
        proposal.id
      )
    } catch {
      this.emitPreparedObjectRegistrationFailure({
        code: 'PROPOSAL_PREPARED_OBJECT_REGISTRATION_FAILED',
        mutationCommitted: true,
        mutation,
        tenantId: proposal.tenant_id,
        proposalId: proposal.id,
        failure: {
          code: 'PREPARED_OBJECT_REGISTRATION_FAILED',
          tenantId: proposal.tenant_id,
          objectType: 'ai_proposal',
          objectId: proposal.id,
          stage: 'registration_contract',
          objectRefId: null,
          retryable: true,
          message: 'Prepared-object registration rejected outside its typed result contract.',
        },
      })
      return
    }
    if (result.status === 'registered') return

    this.emitPreparedObjectRegistrationFailure({
      code: 'PROPOSAL_PREPARED_OBJECT_REGISTRATION_FAILED',
      mutationCommitted: true,
      mutation,
      tenantId: proposal.tenant_id,
      proposalId: proposal.id,
      failure: result.failure,
    })
  }

  private emitPreparedObjectRegistrationFailure(
    event: ProposalPreparedObjectRegistrationFailureEvent
  ): void {
    try {
      this.observePreparedObjectRegistrationFailure(event)
    } catch (error) {
      console.error(
        '[ProposalService] Prepared-object registration failure observer failed',
        event,
        error
      )
    }
  }

  private statusToTimelineEvent(
    status: ProposalStatus
  ): 'proposal.proposed' | 'proposal.accepted' | 'proposal.executed' | null {
    switch (status) {
      case 'proposed':
        return 'proposal.proposed'
      case 'accepted':
        return 'proposal.accepted'
      case 'executed':
        return 'proposal.executed'
      default:
        return null
    }
  }

  private async recordProposalTimelineEvent(
    trx: ReturnType<typeof getDatabase>,
    proposal: ProposalRow,
    eventType: 'proposal.proposed' | 'proposal.accepted' | 'proposal.executed'
  ): Promise<void> {
    try {
      await trx
        .insertInto('timeline_event')
        .values({
          id: crypto.randomUUID(),
          tenant_id: proposal.tenant_id,
          hat_id: proposal.hat_id,
          occurred_at: new Date(),
          event_type: eventType,
          actor_contact_id: proposalContactId(proposal),
          contact_id: proposalContactId(proposal),
          company_id: proposal.company_id ?? null,
          project_id: proposal.project_id,
          task_id: null,
          interaction_id: proposal.interaction_id,
          calendar_event_id: null,
          payload: {
            proposal_id: proposal.id,
            proposal_type: proposal.type,
            proposal_status: proposal.status,
            agent_id: proposal.agent_id,
            source_automation_run_id: proposal.source_automation_run_id,
          },
          created_at: new Date(),
        })
        .execute()
    } catch (error) {
      console.warn('[ProposalService] Failed to insert timeline_event for proposal lifecycle', {
        proposalId: proposal.id,
        eventType,
        error,
      })
    }
  }

  private async recordProposalLearningEvent(
    trx: ReturnType<typeof getDatabase>,
    proposal: ProposalRow,
    eventType: string,
    label: Record<string, unknown> = {}
  ): Promise<void> {
    try {
      await trx
        .insertInto('learning_event')
        .values({
          tenant_id: proposal.tenant_id,
          hat_id: proposal.hat_id,
          event_family: 'proposal_outcome',
          event_type: eventType,
          target_type: 'proposal',
          target_id: proposal.id,
          label_json: label as any,
          features_json: {
            proposal_type: proposal.type,
            proposal_status: proposal.status,
            source_automation_run_id: proposal.source_automation_run_id,
            performance_metrics: proposal.performance_metrics || {},
          } as any,
          actor_user_id: null,
          created_at: new Date(),
        })
        .execute()
    } catch (error) {
      console.warn('[ProposalService] Failed to insert learning_event', {
        proposalId: proposal.id,
        eventType,
        error,
      })
    }
  }

  private async recordProposalEditedLearningEvent(
    trx: Transaction<Database>,
    proposal: ProposalRow,
    prior: { revision: string; hash: string },
    next: { revision: string; hash: string }
  ): Promise<void> {
    const timeResult = await sql<{ event_time: string }>`
      SELECT clock_timestamp()::text AS event_time
    `.execute(trx)
    const eventTime = timeResult.rows[0]?.event_time
    if (!eventTime) throw new Error('Proposal edit event requires a database event time.')

    // PreparedFeed may count this in source_event_count, but its unchanged preference classes
    // intentionally exclude proposal.edited from both positive and negative proposal signals.
    await trx
      .insertInto('learning_event')
      .values({
        tenant_id: proposal.tenant_id,
        hat_id: proposal.hat_id,
        event_family: 'proposal_outcome',
        event_type: 'proposal.edited',
        target_type: 'proposal',
        target_id: proposal.id,
        label_json: {
          proposal_id: proposal.id,
          event_type: 'proposal.edited',
          event_time: eventTime,
          prior_snapshot_revision: prior.revision,
          prior_snapshot_hash: prior.hash,
          new_snapshot_revision: next.revision,
          new_snapshot_hash: next.hash,
          outcome_class: null,
        } as any,
        features_json: {
          proposal_type: proposal.type,
          proposal_status: proposal.status,
          source_automation_run_id: proposal.source_automation_run_id,
        } as any,
        actor_user_id: null,
        created_at: sql<Date>`${eventTime}::timestamptz`,
      })
      .execute()
  }

  /**
   * Persist an optional human choice from the exact source row already locked by the mutation.
   * The SAVEPOINT is required: catching a Postgres error alone leaves the surrounding transaction
   * aborted, which would otherwise turn best-effort observation failure into a failed proposal
   * choice. This path never resolves or calls a model.
   */
  private async captureProposalReviewChoiceBestEffort(
    trx: Transaction<Database>,
    source: ProposalReviewSnapshot,
    reviewerUserId: string | undefined,
    actualChoice: ProposalReviewChoice,
    explicitRationale?: string | null
  ): Promise<void> {
    const userId = reviewerUserId?.trim()
    if (!userId || source.proposal.status !== 'proposed') return

    let capture: ProposalReviewPredictionCapture
    try {
      capture = buildProposalReviewPredictionCapture({
        tenantId: source.proposal.tenant_id,
        userId,
        proposal: source.proposal,
        revisionToken: source.revisionToken,
      })
    } catch (error) {
      console.warn('proposal_review_decision_source_unavailable', {
        marker: 'proposal_review_decision_source_unavailable',
        proposalId: source.proposal.id,
        error: error instanceof Error ? error.message : String(error),
      })
      return
    }

    let savepointCreated = false
    let rolledBack = false
    let released = false
    const closeSavepoint = async (rollback: boolean): Promise<void> => {
      if (savepointCreated && rollback && !rolledBack) {
        // Mark before issuing SQL so an uncertain failure is never repeated against a closed savepoint.
        rolledBack = true
        await sql`ROLLBACK TO SAVEPOINT ${PROPOSAL_REVIEW_CAPTURE_SAVEPOINT}`.execute(trx)
      }
      if (savepointCreated && !released) {
        released = true
        await sql`RELEASE SAVEPOINT ${PROPOSAL_REVIEW_CAPTURE_SAVEPOINT}`.execute(trx)
      }
    }

    try {
      await sql`SAVEPOINT ${PROPOSAL_REVIEW_CAPTURE_SAVEPOINT}`.execute(trx)
      savepointCreated = true

      const observations = new DecisionObservationService(new KyselyDecisionObservationStore(trx))
      const occurredAt = await observations.captureCutoffToken()
      const result = await observations.captureProposalReviewDecisionBestEffort({
        tenantId: capture.tenantId,
        userId: capture.userId,
        occurredAt,
        situation: capture.situation,
        options: capture.options,
        actualChoice,
        explicitRationale,
        sourceRefs: capture.sourceRefs,
        objectRefs: capture.objectRefs,
        idempotencyKey: capture.idempotencyKey,
        decisionContextHash: capture.decisionContextHash,
      })

      await closeSavepoint(result === null)
    } catch (error) {
      try {
        await closeSavepoint(true)
      } catch (cleanupError) {
        console.error('proposal_review_decision_savepoint_recovery_failed', {
          marker: 'proposal_review_decision_savepoint_recovery_failed',
          proposalId: source.proposal.id,
          error: cleanupError instanceof Error ? cleanupError.message : String(cleanupError),
        })
      }
      console.error('proposal_review_decision_capture_degraded', {
        marker: 'proposal_review_decision_capture_degraded',
        proposalId: source.proposal.id,
        actualChoice,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  private async emitSuggestionActivity(
    trx: Kysely<Database> | Transaction<Database>,
    proposal: ProposalRow,
    input: {
      eventType:
        | 'sara.suggestion.generated'
        | 'sara.suggestion.accepted'
        | 'sara.suggestion.rejected'
        | 'sara.suggestion.edited'
        | 'sara.suggestion.ignored'
      action: 'generated' | 'accepted' | 'rejected' | 'edited' | 'ignored'
      result?: 'success' | 'accepted' | 'rejected' | 'ignored'
      metadata?: Record<string, unknown>
    }
  ): Promise<void> {
    await activityEventService.emitObjectLifecycleEventBestEffort(
      {
        eventType: input.eventType,
        tenantId: proposal.tenant_id,
        workspaceId: proposal.tenant_id,
        userId: null,
        hatId: proposal.hat_id,
        actorType: input.eventType === 'sara.suggestion.generated' ? 'sara_ai' : 'human_user',
        objectType: 'sara_suggestion',
        objectId: proposal.id,
        objectTitle: proposal.title,
        parentObjectType: proposal.project_id
          ? 'project'
          : proposalContactId(proposal)
            ? 'contact'
            : proposal.company_id
              ? 'company'
              : null,
        parentObjectId:
          proposal.project_id ?? proposalContactId(proposal) ?? proposal.company_id ?? null,
        action: input.action,
        result: input.result ?? 'success',
        metadata: {
          proposal_type: proposal.type,
          proposal_status: proposal.status,
          agent_id: proposal.agent_id,
          company_id: proposal.company_id ?? null,
          source_automation_run_id: proposal.source_automation_run_id,
          original_text_length: proposal.original_text?.length ?? null,
          final_text_length: proposal.final_text?.length ?? null,
          was_edited: proposal.was_edited,
          ...input.metadata,
        },
      },
      trx
    )
  }

  private async resolveCreateContext(
    trx: ReturnType<typeof getDatabase>,
    input: CreateProposalInput
  ): Promise<{ hatId: string; contactId: string | null; projectId: string | null }> {
    const interaction = input.interaction_id
      ? await trx
          .selectFrom('interaction')
          .select(['id', 'tenant_id', 'person_id', 'project_id', 'hat_id'])
          .where('id', '=', input.interaction_id)
          .where('tenant_id', '=', input.tenant_id)
          .executeTakeFirst()
      : null

    if (input.interaction_id && !interaction) {
      throw new OperationError('Interaction not found for tenant', 'NOT_FOUND', 404)
    }
    if (!input.interaction_id && !input.company_id) {
      throw new OperationError(
        'A proposal requires an interaction or direct company scope',
        'VALIDATION_ERROR',
        400
      )
    }

    const contactId = input.contact_id ?? interaction?.person_id ?? null
    if (input.contact_id) {
      const contact = await trx
        .selectFrom('contact')
        .select('id')
        .where('id', '=', input.contact_id)
        .where('tenant_id', '=', input.tenant_id)
        .executeTakeFirst()
      if (!contact) {
        throw new OperationError('Contact not found for tenant', 'NOT_FOUND', 404)
      }
    }

    const projectId = input.project_id ?? interaction?.project_id ?? null
    let explicitProjectHatId: string | null = null
    if (input.project_id) {
      const project = await trx
        .selectFrom('project')
        .select('hat_id')
        .where('id', '=', input.project_id)
        .where('tenant_id', '=', input.tenant_id)
        .executeTakeFirst()
      if (!project) {
        throw new OperationError('Project not found for tenant', 'NOT_FOUND', 404)
      }
      explicitProjectHatId = project.hat_id
    }

    let hatId: string
    if (input.hat_id) {
      await assertHatBelongsToTenant(trx, input.hat_id, input.tenant_id)
      hatId = input.hat_id
    } else if (explicitProjectHatId) {
      hatId = explicitProjectHatId
    } else if (projectId) {
      const projectHatId = await getProjectHatId(trx, projectId, input.tenant_id)
      hatId =
        projectHatId ??
        interaction?.hat_id ??
        (await getOrCreateUnassignedHatId(trx, input.tenant_id))
    } else if (interaction?.hat_id) {
      hatId = interaction.hat_id
    } else {
      hatId = await getOrCreateUnassignedHatId(trx, input.tenant_id)
    }

    return { hatId, contactId, projectId }
  }

  /**
   * Create a new proposal
   */
  async create(input: CreateProposalInput) {
    const id = crypto.randomUUID()

    if (input.company_id) {
      const company = await companyService.getByIdForTenant(input.company_id, input.tenant_id)
      if (!company) {
        throw new OperationError('Company not found for tenant', 'NOT_FOUND', 404)
      }
    }

    const created = await this.db.transaction().execute(async (trx) => {
      const context = await this.resolveCreateContext(trx, input)

      const created = await trx
        .insertInto('ai_proposal')
        .values({
          id,
          interaction_id: input.interaction_id ?? null,
          agent_id: input.agent_id,
          person_id: context.contactId,
          project_id: context.projectId,
          company_id: input.company_id ?? null,
          hat_id: context.hatId,
          type: input.type,
          status: input.status ?? 'proposed',
          title:
            input.title?.trim() ||
            input.original_text.trim().slice(0, 140) ||
            `${input.type.replace(/_/g, ' ')} proposal`,
          summary: input.summary?.trim() || null,
          original_text: input.original_text,
          final_text: null,
          actions: jsonb(input.actions ?? []),
          plan: jsonb(input.plan ?? {}),
          source_automation_run_id: input.source_automation_run_id ?? null,
          auto_execute: input.auto_execute ?? false,
          was_edited: false,
          feedback_notes: null,
          cost_tokens: 0,
          performance_metrics: jsonb(input.performance_metrics ?? {}),
          accepted_at: null,
          decided_by_user_profile_id: null,
          decided_at: null,
          executed_at: null,
          tenant_id: input.tenant_id,
          created_at: new Date(),
          updated_at: new Date(),
        })
        .returningAll()
        .executeTakeFirstOrThrow()

      const createEventType = this.statusToTimelineEvent(created.status as ProposalStatus)
      if (createEventType) {
        await this.recordProposalTimelineEvent(trx, created, createEventType)
      }
      await this.emitSuggestionActivity(trx, created, {
        eventType: 'sara.suggestion.generated',
        action: 'generated',
        metadata: {
          auto_execute: created.auto_execute,
          source_feature: created.performance_metrics?.source_feature ?? null,
          source_route: created.performance_metrics?.source_route ?? null,
        },
      })

      return created
    })
    await this.registerPreparedObject(created, 'create')
    return created
  }

  /**
   * Get proposal by ID
   */
  async getById(id: string) {
    return this.db.selectFrom('ai_proposal').where('id', '=', id).selectAll().executeTakeFirst()
  }

  /**
   * Get proposal by ID scoped to tenant
   */
  async getByIdForTenant(id: string, tenantId: string, userId: string | null | undefined) {
    return this.db
      .selectFrom('ai_proposal')
      .where('id', '=', id)
      .where('tenant_id', '=', tenantId)
      .where(proposalSourceAccess(userId))
      .selectAll()
      .executeTakeFirst()
  }

  /**
   * Read the complete tenant-bound source row and its unrounded database revision token.
   * PostgreSQL's JS Date conversion drops sub-millisecond precision, so prediction CAS/hash paths
   * must share this reader instead of reconstructing revision identity from the API timestamp.
   */
  async getReviewSnapshotForTenant(
    id: string,
    tenantId: string,
    userId?: string
  ): Promise<ProposalReviewSnapshot | null> {
    return readProposalReviewSnapshot(this.db, id, tenantId, false, userId)
  }

  /**
   * Get all proposals with optional filters
   */
  async list(filters: {
    tenantId: string
    userId?: string
    contactId?: string
    projectId?: string
    hatId?: string
    status?: ProposalStatus
    type?: string
    agentId?: string
    q?: string
    from?: Date
    to?: Date
    cursor?: string
  }) {
    let query = this.db.selectFrom('ai_proposal').where('tenant_id', '=', filters.tenantId)
      .where(proposalSourceAccess(filters.userId))

    if (filters.contactId) {
      query = query.where('person_id', '=', filters.contactId)
    }
    if (filters.projectId) {
      query = query.where('project_id', '=', filters.projectId)
    }
    if (filters.hatId) {
      query = query.where('hat_id', '=', filters.hatId)
    }
    if (filters.status) {
      query = query.where('status', '=', filters.status)
    }
    if (filters.type) {
      query = query.where('type', '=', filters.type)
    }
    if (filters.agentId) {
      query = query.where('agent_id', '=', filters.agentId)
    }
    if (filters.q) {
      query = query.where((eb: ExpressionBuilder<Database, 'ai_proposal'>) =>
        eb('title', 'ilike', `%${filters.q}%`)
          .or('summary', 'ilike', `%${filters.q}%`)
          .or('original_text', 'ilike', `%${filters.q}%`)
      )
    }
    if (filters.from) {
      query = query.where('created_at', '>=', filters.from)
    }
    if (filters.to) {
      query = query.where('created_at', '<=', filters.to)
    }

    if (filters.cursor) {
      const cursorDate = new Date(filters.cursor)
      if (!Number.isNaN(cursorDate.getTime())) {
        query = query.where('created_at', '<', cursorDate)
      }
    }

    return query.orderBy('created_at', 'desc').selectAll().execute()
  }

  /**
   * List proposals associated with one active tenant company through canonical project/contact
   * relationships. This is intentionally separate from list() so its legacy bare-array contract
   * remains unchanged for global proposal consumers.
   */
  async listCompanyPage(input: {
    tenantId: string
    userId?: string
    companyId: string
    page?: number
    pageSize?: number
  }): Promise<CompanyProposalPage> {
    const company = await companyService.getByIdForTenant(input.companyId, input.tenantId)
    if (!company) {
      throw new OperationError('Company not found', 'NOT_FOUND', 404)
    }

    const page = Math.max(1, Math.trunc(input.page || 1))
    const pageSize = Math.max(1, Math.min(Math.trunc(input.pageSize || 50), 100))
    const offset = (page - 1) * pageSize
    const linkedDirectly = sql<boolean>`ai_proposal.company_id = ${input.companyId}`
    const linkedViaProject = sql<boolean>`exists (
      select 1
      from project company_project
      where company_project.id = ai_proposal.project_id
        and company_project.tenant_id = ai_proposal.tenant_id
        and company_project.company_id = ${input.companyId}
    )`
    const linkedViaContact = sql<boolean>`exists (
      select 1
      from contact_company company_contact
      where company_contact.contact_id = ai_proposal.person_id
        and company_contact.tenant_id = ai_proposal.tenant_id
        and company_contact.company_id = ${input.companyId}
        and company_contact.is_current is true
    )`
    const companyScope = sql<boolean>`(
      ${linkedDirectly} or ${linkedViaProject} or ${linkedViaContact}
    )`

    const baseQuery = () =>
      this.db.selectFrom('ai_proposal').where('tenant_id', '=', input.tenantId).where(companyScope)
        .where(proposalSourceAccess(input.userId))

    const [totalRow, rows] = await Promise.all([
      baseQuery()
        .select((eb) => eb.fn.countAll<string>().as('count'))
        .executeTakeFirst(),
      baseQuery()
        .selectAll()
        .select([
          linkedDirectly.as('linked_directly'),
          linkedViaProject.as('linked_via_project'),
          linkedViaContact.as('linked_via_contact'),
          sql<string | null>`(
            select coalesce(
              nullif(decision_user.display_name, ''),
              nullif(decision_user.full_name, ''),
              decision_user.email
            )
            from user_profiles decision_user
            where decision_user.id = ai_proposal.decided_by_user_profile_id
              and decision_user.tenant_id = ai_proposal.tenant_id
          )`.as('decided_by_name'),
        ])
        .orderBy('created_at', 'desc')
        .orderBy('id', 'desc')
        .limit(pageSize)
        .offset(offset)
        .execute(),
    ])

    const total = Number(totalRow?.count ?? 0)
    const totalPages = total === 0 ? 0 : Math.ceil(total / pageSize)

    return {
      items: rows.map(
        ({
          linked_directly,
          linked_via_project,
          linked_via_contact,
          decided_by_name,
          ...proposal
        }) => ({
          ...proposal,
          decided_by_name,
          company_link_sources: [
            ...(linked_directly ? (['direct'] as const) : []),
            ...(linked_via_project ? (['project'] as const) : []),
            ...(linked_via_contact ? (['contact'] as const) : []),
          ],
        })
      ),
      page_info: {
        page,
        page_size: pageSize,
        total,
        total_pages: totalPages,
        has_next_page: page < totalPages,
        has_previous_page: page > 1 && total > 0,
      },
      scope: {
        kind: 'direct_project_contact_relationships',
        company_id: input.companyId,
        sources: ['direct', 'project', 'contact'],
        direct_company_supported: true,
      },
    }
  }

  private assertTransition(from: ProposalStatus, to: ProposalStatus): void {
    if (from === to) {
      return
    }

    if (!ALLOWED_TRANSITIONS[from].includes(to)) {
      throw new OperationError(
        `Invalid proposal transition from ${from} to ${to}`,
        'INVALID_STATE',
        409
      )
    }
  }

  private async transitionStatus(
    id: string,
    nextStatus: ProposalStatus,
    patch: UpdateAIProposal = {},
    reviewerUserId?: string,
    tenantId?: string
  ): Promise<ProposalRow | null> {
    const updated = await this.db
      .transaction()
      .execute((trx) =>
        this.transitionStatusWithinTransaction(trx, id, nextStatus, patch, tenantId, reviewerUserId)
      )
    if (updated) {
      await this.afterProposalTransitionCommitted(updated)
    }
    return updated
  }

  private async transitionStatusWithinTransaction(
    trx: Transaction<Database>,
    id: string,
    nextStatus: ProposalStatus,
    patch: UpdateAIProposal = {},
    tenantId?: string,
    reviewerUserId?: string
  ): Promise<ProposalRow | null> {
    let query = trx
      .selectFrom('ai_proposal')
      .selectAll()
      .select(sql<string>`updated_at::text`.as('review_revision_token'))
      .where('id', '=', id)
    if (tenantId) query = query.where('tenant_id', '=', tenantId)
    const lockedRow = await query.where(proposalSourceAccess(reviewerUserId, { write: true })).forUpdate().executeTakeFirst()

    if (!lockedRow) return null
    const { review_revision_token: revisionToken, ...existingColumns } = lockedRow
    const existing = existingColumns as ProposalRow
    const reviewSource = { proposal: existing, revisionToken }

    this.assertTransition(existing.status as ProposalStatus, nextStatus)

    const now = new Date()
    const isDecision = nextStatus === 'accepted' || nextStatus === 'rejected'
    let decidedByUserProfileId: string | null = null
    if (isDecision && reviewerUserId) {
      const reviewer = await sql<{ id: string }>`
        select id
        from user_profiles
        where tenant_id = ${existing.tenant_id}::uuid
          and user_id = ${reviewerUserId}::uuid
          and is_active is true
        limit 1
      `.execute(trx)
      decidedByUserProfileId = reviewer.rows[0]?.id ?? null
      if (!decidedByUserProfileId) {
        throw new OperationError(
          'Active reviewer profile not found for tenant',
          'REVIEWER_NOT_FOUND',
          403
        )
      }
    }
    const updated = await trx
      .updateTable('ai_proposal')
      .set({
        ...patch,
        status: nextStatus,
        accepted_at:
          nextStatus === 'accepted'
            ? (patch.accepted_at ?? existing.accepted_at ?? now)
            : patch.accepted_at,
        decided_by_user_profile_id: isDecision
          ? decidedByUserProfileId
          : patch.decided_by_user_profile_id,
        decided_at: isDecision ? now : patch.decided_at,
        executed_at:
          nextStatus === 'executed'
            ? (patch.executed_at ?? existing.executed_at ?? now)
            : patch.executed_at,
        updated_at: hasProposalReviewContentPatch(patch) ? sql<Date>`clock_timestamp()` : now,
      })
      .where('id', '=', id)
      .where('tenant_id', '=', existing.tenant_id)
      .returningAll()
      .executeTakeFirstOrThrow()

    const transitionEventType = this.statusToTimelineEvent(nextStatus)
    if (transitionEventType) {
      await this.recordProposalTimelineEvent(trx, updated, transitionEventType)
    }
    await this.recordProposalLearningEvent(trx, updated, `proposal.${nextStatus}`, {
      status: nextStatus,
    })

    if (nextStatus === 'accepted') {
      await this.emitSuggestionActivity(trx, updated, {
        eventType: 'sara.suggestion.accepted',
        action: 'accepted',
        result: 'accepted',
        metadata: {
          status_before: existing.status,
          status_after: nextStatus,
        },
      })
    } else if (nextStatus === 'rejected') {
      await this.emitSuggestionActivity(trx, updated, {
        eventType: 'sara.suggestion.rejected',
        action: 'rejected',
        result: 'rejected',
        metadata: {
          status_before: existing.status,
          status_after: nextStatus,
          rejection_reason: updated.feedback_notes ? 'provided' : 'unknown',
        },
      })
    } else if (nextStatus === 'cancelled') {
      await this.emitSuggestionActivity(trx, updated, {
        eventType: 'sara.suggestion.ignored',
        action: 'ignored',
        result: 'ignored',
        metadata: {
          status_before: existing.status,
          status_after: nextStatus,
        },
      })
    }

    const actualChoice =
      existing.status === 'proposed' && nextStatus === 'accepted'
        ? 'accepted'
        : existing.status === 'proposed' && nextStatus === 'rejected'
          ? 'rejected'
          : null
    if (actualChoice && reviewerUserId) {
      await this.captureProposalReviewChoiceBestEffort(
        trx,
        reviewSource,
        reviewerUserId,
        actualChoice,
        actualChoice === 'rejected' ? (patch.feedback_notes as string | null | undefined) : null
      )
    }

    return updated
  }

  /** The Florence Accept action composes this canonical lifecycle write with Task creation. */
  async acceptWithinTransaction(
    trx: Transaction<Database>,
    id: string,
    tenantId: string,
    reviewerUserId?: string
  ) {
    return this.transitionStatusWithinTransaction(
      trx,
      id,
      'accepted',
      { accepted_at: new Date() },
      tenantId,
      reviewerUserId
    )
  }

  async afterProposalTransitionCommitted(proposal: ProposalRow): Promise<void> {
    await this.registerPreparedObject(proposal, 'transition')
  }

  /**
   * Update proposal
   */
  async update(id: string, updates: UpdateAIProposal, reviewerUserId?: string, tenantId?: string) {
    const access = proposalSourceAccess(reviewerUserId, { write: true })
    let query = this.db
      .selectFrom('ai_proposal')
      .selectAll()
      .where('id', '=', id)
      .where(access)
    if (tenantId) query = query.where('tenant_id', '=', tenantId)
    const existing = await query.executeTakeFirst()

    if (!existing) {
      return null
    }

    // The source is provenance, not editable plan content. In particular older rows may
    // have only plan.source, without the second copy in performance_metrics.
    if (updates.plan !== undefined && existing.plan?.source &&
        (existing.plan.source.source_type || existing.plan.source.source_entity_type || existing.plan.source.source_route)) {
      updates = { ...updates, plan: { ...updates.plan, source: existing.plan.source } }
    }
    if (updates.hat_id) {
      await assertHatBelongsToTenant(this.db, updates.hat_id, existing.tenant_id)
    }

    if (updates.status && updates.status !== existing.status) {
      if (!hasProposalReviewContentPatch(updates)) {
        return this.transitionStatus(id, updates.status as ProposalStatus, updates, reviewerUserId, existing.tenant_id)
      }

      const updated = await this.db.transaction().execute(async (trx) => {
        const before = await readProposalReviewSnapshot(trx, id, existing.tenant_id, true)
        if (!before) return null

        const transitioned = await this.transitionStatusWithinTransaction(
          trx,
          id,
          updates.status as ProposalStatus,
          updates,
          existing.tenant_id,
          reviewerUserId
        )
        if (!transitioned) return null

        const after = await readProposalReviewSnapshot(trx, id, existing.tenant_id)
        if (!after) throw new Error('Proposal disappeared while recording its content revision.')
        await this.recordProposalEditedLearningEvent(
          trx,
          after.proposal,
          {
            revision: before.revisionToken,
            hash: hashProposalReviewSnapshot(before.proposal, before.revisionToken),
          },
          {
            revision: after.revisionToken,
            hash: hashProposalReviewSnapshot(after.proposal, after.revisionToken),
          }
        )
        return transitioned
      })

      if (updated) await this.afterProposalTransitionCommitted(updated)
      return updated
    }

    if (hasProposalReviewContentPatch(updates)) {
      const updated = await this.db.transaction().execute(async (trx) => {
        const before = await readProposalReviewSnapshot(trx, id, existing.tenant_id, true)
        if (!before) return null

        await trx
          .updateTable('ai_proposal')
          .set({
            ...updates,
            updated_at: sql<Date>`clock_timestamp()`,
          })
          .where('id', '=', id)
          .where('tenant_id', '=', existing.tenant_id)
          .where(access)
          .returningAll()
          .executeTakeFirstOrThrow()

        const after = await readProposalReviewSnapshot(trx, id, existing.tenant_id)
        if (!after) throw new Error('Proposal disappeared while recording its content revision.')
        await this.recordProposalEditedLearningEvent(
          trx,
          after.proposal,
          {
            revision: before.revisionToken,
            hash: hashProposalReviewSnapshot(before.proposal, before.revisionToken),
          },
          {
            revision: after.revisionToken,
            hash: hashProposalReviewSnapshot(after.proposal, after.revisionToken),
          }
        )
        if (before.proposal.status === 'proposed' && reviewerUserId) {
          const actualChoice: ProposalReviewChoice =
            updates.status === 'accepted'
              ? 'accepted'
              : updates.status === 'rejected'
                ? 'rejected'
                : 'corrected'
          await this.captureProposalReviewChoiceBestEffort(
            trx,
            before,
            reviewerUserId,
            actualChoice,
            actualChoice === 'rejected'
              ? (updates.feedback_notes as string | null | undefined)
              : null
          )
        }
        return after.proposal
      })

      if (updated) await this.registerPreparedObject(updated, 'update')
      return updated
    }

    const updated = await this.db
      .updateTable('ai_proposal')
      .set({
        ...updates,
        updated_at: new Date(),
      })
      .where('id', '=', id)
      .where('tenant_id', '=', existing.tenant_id)
      .where(access)
      .returningAll()
      .executeTakeFirstOrThrow()

    await this.registerPreparedObject(updated, 'update')
    return updated
  }

  /**
   * Accept proposal
   */
  async accept(id: string, reviewerUserId?: string, tenantId?: string, actorContext?: RequestActorContext) {
    const accepted = await this.transitionStatus(
      id,
      'accepted',
      { accepted_at: new Date() },
      reviewerUserId,
      tenantId
    )

    if (accepted?.auto_execute) {
      // CoreEngine supplies the same actor for the immediate execution.
      return this.execute(id, accepted.tenant_id, actorContext!)
    }

    return accepted
  }

  /**
   * Reject proposal
   */
  async reject(id: string, reason?: string, reviewerUserId?: string, tenantId?: string) {
    return this.transitionStatus(
      id,
      'rejected',
      {
        feedback_notes: reason || null,
      },
      reviewerUserId,
      tenantId
    )
  }

  /**
   * Cancel proposal
   */
  async cancel(id: string, reason?: string, userId?: string, tenantId?: string) {
    const patch: UpdateAIProposal = {}
    if (reason) {
      patch.feedback_notes = reason
    }
    return this.transitionStatus(id, 'cancelled', patch, userId, tenantId)
  }

  /**
   * Execute proposal
   */
  async execute(id: string, tenantId: string, actorContext: RequestActorContext) {
    const userId = actorContext.actorType === 'user' ? actorContext.actorId : actorContext.principalUserId
    const visible = await this.db.selectFrom('ai_proposal').select('id')
      .where('id', '=', id).where('tenant_id', '=', tenantId)
      .where(proposalSourceAccess(userId, { write: true })).executeTakeFirst()
    if (!visible) throw new OperationError('Proposal not found', 'NOT_FOUND', 404)
    await noteService.updateAcceptedCompanyMasterPlanProposal(tenantId, id, actorContext)
    return this.transitionStatus(id, 'executed', { executed_at: new Date() }, userId ?? undefined, tenantId)
  }

  /**
   * Edit proposal text
   */
  async editText(id: string, finalText: string) {
    const updated = await this.update(id, {
      final_text: finalText,
      was_edited: true,
      title: finalText.trim().slice(0, 140),
      summary: finalText.trim().slice(0, 280),
    })

    if (updated) {
      await this.emitSuggestionActivity(this.db, updated, {
        eventType: 'sara.suggestion.edited',
        action: 'edited',
        metadata: {
          final_text_length: finalText.length,
        },
      })
    }

    return updated
  }

  /**
   * Add feedback
   */
  async addFeedback(id: string, feedback: string, userId: string | undefined, tenantId: string) {
    const proposal = await this.getByIdForTenant(id, tenantId, userId)
    if (!proposal) {
      throw new OperationError('Proposal not found', 'NOT_FOUND', 404)
    }

    const existingFeedback = proposal.feedback_notes || ''
    const newFeedback = existingFeedback ? `${existingFeedback}\n\n${feedback}` : feedback

    const updated = await this.update(id, { feedback_notes: newFeedback }, userId, tenantId)
    if (updated) {
      await this.recordProposalLearningEvent(this.db, updated, 'proposals.feedback', {
        feedback,
      })
    }
    return updated
  }

  /**
   * Delete proposal
   */
  async delete(id: string, tenantId: string, userId: string | null | undefined) {
    const deleted = await this.db.deleteFrom('ai_proposal')
      .where('id', '=', id)
      .where('tenant_id', '=', tenantId)
      .where(proposalSourceAccess(userId, { write: true }))
      .returning('id')
      .executeTakeFirst()
    if (!deleted) throw new OperationError('Proposal not found', 'NOT_FOUND', 404)
  }
}

export const proposalService = new ProposalService()
