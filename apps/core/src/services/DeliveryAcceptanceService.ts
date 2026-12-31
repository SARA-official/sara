import { actingGuest } from './DatabaseTenantContext'
import { auditLogService } from './logging/AuditLogService'
import { sql, type Kysely, type Transaction } from 'kysely'
import { getDatabase, type Database, type OrderVerdict } from '../config/database'
import type { RequestActorContext } from './logging/types'
import { companyService } from './CompanyService'
import { assetService } from './AssetService'
import { noteService } from './NoteService'
import { EmailRetrievalGatewayService } from './retrieval/EmailRetrievalGatewayService'
import { resolvePreparedObjectMailboxAccess } from './prepared-metadata/PreparedObjectReadService'
import { OperationError } from '../utils/errors'

type SubjectType = 'task' | 'deliverable'
type DecisionKind = 'accepted' | 'rejected' | 'revoked'
type EvidenceType = 'text' | 'email' | 'asset' | 'note'

export interface DeliveryAcceptanceSubject {
  subject_type: SubjectType
  subject_id: string
  title: string
  workflow_status: string
  due_at: string | null
  initiative_id: string | null
  acceptance_eligible: boolean
  latest_decision: DeliveryAcceptanceDecision | null
  decision_history: DeliveryAcceptanceDecision[]
}

export interface DeliveryAcceptanceEvidence {
  id: string
  evidence_type: EvidenceType
  source_available: boolean
  text_value: string | null
  source_id: string | null
  created_at: string
  revoked_at: string | null
  revoke_reason: string | null
  created_by: { type: 'user' | 'agent'; id: string; name: string | null }
}

export interface DeliveryAcceptanceDecision {
  id: string
  decision: DecisionKind
  reason: string | null
  actor: { type: 'user' | 'agent'; id: string; name: string | null }
  accepted_contact_id: string | null
  supersedes_decision_id: string | null
  decided_at: string
  evidence: DeliveryAcceptanceEvidence[]
}

interface ActorColumns {
  userProfileId: string | null
  agentId: string | null
  principalUserId: string | null
}

interface SubjectRecord {
  subject_type: SubjectType
  subject_id: string
  title: string
  workflow_status: string
  due_at: Date | string | null
  initiative_id: string | null
}

const iso = (value: Date | string | null | undefined): string | null =>
  value ? new Date(value).toISOString() : null

/** A guest who may decide for the user is named as the one who did. */
function decidedBy(actor: ActorColumns) {
  const guest = actor.userProfileId ? actingGuest(actor.principalUserId) : null
  if (!guest) return { decided_by_user_profile_id: actor.userProfileId, decided_by_agent_id: actor.agentId }
  return { decided_by_user_profile_id: guest.agentId ? null : guest.accountId, decided_by_agent_id: guest.agentId }
}

export class DeliveryAcceptanceService {
  constructor(private readonly db: Kysely<Database> = getDatabase()) {}

  private async requireCompany(companyId: string, tenantId: string): Promise<void> {
    if (!(await companyService.getByIdForTenant(companyId, tenantId))) {
      throw new OperationError('Company not found', 'NOT_FOUND', 404)
    }
  }

  private async resolveActor(tenantId: string, actor: RequestActorContext): Promise<ActorColumns> {
    if (actor.tenantId !== tenantId) {
      throw new OperationError('Actor tenant does not match request tenant', 'FORBIDDEN', 403)
    }
    if (actor.actorType === 'user') {
      const profile = await (this.db as any)
        .selectFrom('user_profiles')
        .select(['id'])
        .where('tenant_id', '=', tenantId)
        .where('user_id', '=', actor.actorId)
        .executeTakeFirst()
      if (!profile) throw new OperationError('User profile not found', 'FORBIDDEN', 403)
      return { userProfileId: profile.id, agentId: null, principalUserId: actor.actorId }
    }
    if (actor.actorType === 'ai_employee') {
      const agent = await this.db
        .selectFrom('agent')
        .select('id')
        .where('tenant_id', '=', tenantId)
        .where('id', '=', actor.actorId)
        .where('status', '=', 'active')
        .executeTakeFirst()
      if (!agent) throw new OperationError('Agent not found', 'FORBIDDEN', 403)
      return {
        userProfileId: null,
        agentId: agent.id,
        principalUserId: actor.principalUserId ?? null,
      }
    }
    throw new OperationError('A user or agent actor is required', 'FORBIDDEN', 403)
  }

  private async companyProjects(companyId: string, tenantId: string) {
    return companyService.getProjects(companyId, tenantId)
  }

  private async companyInitiativeIds(companyId: string, tenantId: string): Promise<Set<string>> {
    const projects = await this.companyProjects(companyId, tenantId)
    const plan = await companyService.getCanonicalPlan(companyId, tenantId, projects)
    return new Set<string>(plan.initiatives.map((initiative: { id: string }) => initiative.id))
  }

  private async listEligibleSubjects(
    companyId: string,
    tenantId: string
  ): Promise<SubjectRecord[]> {
    const tasks = await sql<SubjectRecord>`
      WITH eligible_task AS (
        SELECT task.id,
               task.title,
               task.status,
               task.due_date,
               task.initiative_id
        FROM public.task
        WHERE task.tenant_id = ${tenantId}::uuid
          AND task.company_id = ${companyId}::uuid
          AND task.deleted_at IS NULL
          AND task.status = 'done'
          AND NOT EXISTS (
            SELECT 1
            FROM public.task_result setup_result
            WHERE setup_result.tenant_id = task.tenant_id
              AND setup_result.task_id = task.id
              AND setup_result.deleted_at IS NULL
              AND setup_result.result_type = 'json'
              AND setup_result.metadata_json->>'schema' = 'company_setup_run.v1'
          )

        UNION

        SELECT task.id,
               task.title,
               task.status,
               task.due_date,
               task.initiative_id
        FROM public.project company_project
        JOIN public.task
          ON task.tenant_id = company_project.tenant_id
         AND task.project_id = company_project.id
        WHERE company_project.tenant_id = ${tenantId}::uuid
          AND company_project.company_id = ${companyId}::uuid
          AND task.deleted_at IS NULL
          AND task.status = 'done'
          AND NOT EXISTS (
            SELECT 1
            FROM public.task_result setup_result
            WHERE setup_result.tenant_id = task.tenant_id
              AND setup_result.task_id = task.id
              AND setup_result.deleted_at IS NULL
              AND setup_result.result_type = 'json'
              AND setup_result.metadata_json->>'schema' = 'company_setup_run.v1'
          )
      )
      SELECT 'task'::text AS subject_type,
             eligible_task.id AS subject_id,
             eligible_task.title,
             eligible_task.status AS workflow_status,
             eligible_task.due_date AS due_at,
             eligible_task.initiative_id
      FROM eligible_task
    `.execute(this.db)

    const initiativeIds = [...(await this.companyInitiativeIds(companyId, tenantId))]
    const deliverables = initiativeIds.length
      ? await this.db
          .selectFrom('initiative_deliverable')
          .select([
            sql<SubjectType>`'deliverable'`.as('subject_type'),
            'id as subject_id',
            'title',
            'status as workflow_status',
            'due_date as due_at',
            'initiative_id',
          ])
          .where('tenant_id', '=', tenantId)
          .where('initiative_id', 'in', initiativeIds)
          .where('status', '=', 'done')
          .execute()
      : []

    return [...tasks.rows, ...deliverables].sort((left, right) => {
      const leftDue = iso(left.due_at)
      const rightDue = iso(right.due_at)
      if (leftDue !== rightDue) return (rightDue ?? '').localeCompare(leftDue ?? '')
      if (left.subject_type !== right.subject_type) {
        return left.subject_type.localeCompare(right.subject_type)
      }
      return left.subject_id.localeCompare(right.subject_id)
    })
  }

  private async listHistoricalSubjects(
    companyId: string,
    tenantId: string
  ): Promise<SubjectRecord[]> {
    const history = await sql<SubjectRecord>`
      SELECT 'task'::text AS subject_type,
             task.id AS subject_id,
             task.title,
             task.status AS workflow_status,
             task.due_date AS due_at,
             task.initiative_id
      FROM public.task
      WHERE task.tenant_id = ${tenantId}::uuid
        AND EXISTS (
          SELECT 1
          FROM public.delivery_acceptance_decision decision
          WHERE decision.tenant_id = task.tenant_id
            AND decision.company_id = ${companyId}::uuid
            AND decision.task_id = task.id
        )

      UNION

      SELECT 'deliverable'::text AS subject_type,
             deliverable.id AS subject_id,
             deliverable.title,
             deliverable.status AS workflow_status,
             deliverable.due_date AS due_at,
             deliverable.initiative_id
      FROM public.initiative_deliverable deliverable
      WHERE deliverable.tenant_id = ${tenantId}::uuid
        AND EXISTS (
          SELECT 1
          FROM public.delivery_acceptance_decision decision
          WHERE decision.tenant_id = deliverable.tenant_id
            AND decision.company_id = ${companyId}::uuid
            AND decision.initiative_deliverable_id = deliverable.id
        )
    `.execute(this.db)
    return history.rows
  }

  private async lockStoredDecisionSubject(
    trx: Transaction<Database>,
    input: { tenantId: string; companyId: string },
    decision: any
  ): Promise<void> {
    if (decision.company_id !== input.companyId) {
      throw new OperationError('Acceptance decision not found', 'NOT_FOUND', 404)
    }
    if (decision.task_id) {
      const task = await trx
        .selectFrom('task')
        .select('id')
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', decision.task_id)
        .forUpdate()
        .executeTakeFirst()
      if (!task) throw new OperationError('Acceptance subject not found', 'NOT_FOUND', 404)
      return
    }
    const deliverable = await trx
      .selectFrom('initiative_deliverable')
      .select('id')
      .where('tenant_id', '=', input.tenantId)
      .where('id', '=', decision.initiative_deliverable_id)
      .forUpdate()
      .executeTakeFirst()
    if (!deliverable) throw new OperationError('Acceptance subject not found', 'NOT_FOUND', 404)
  }

  private async requireLatestDecision(trx: Transaction<Database>, decision: any): Promise<void> {
    const latest = await trx
      .selectFrom('delivery_acceptance_decision')
      .select('id')
      .where('tenant_id', '=', decision.tenant_id)
      .where('company_id', '=', decision.company_id)
      .where(
        decision.task_id ? 'task_id' : 'initiative_deliverable_id',
        '=',
        decision.task_id ?? decision.initiative_deliverable_id
      )
      .orderBy('decided_at', 'desc')
      .orderBy('id', 'desc')
      .executeTakeFirst()
    if (!latest || latest.id !== decision.id) {
      throw new OperationError(
        'Acceptance decision is no longer current',
        'ACCEPTANCE_DECISION_STALE',
        409
      )
    }
  }

  private async lockDecisionMutation(
    trx: Transaction<Database>,
    tenantId: string,
    decisionId: string
  ): Promise<void> {
    await sql`SELECT pg_advisory_xact_lock(
      hashtextextended(${`delivery-acceptance-decision:${tenantId}:${decisionId}`}, 0)
    )`.execute(trx)
  }

  private async requireSubject(
    trx: Transaction<Database>,
    input: { tenantId: string; companyId: string; subjectType: SubjectType; subjectId: string }
  ): Promise<void> {
    if (input.subjectType === 'task') {
      const task = await sql<{ id: string }>`
        SELECT task.id
        FROM public.task
        WHERE task.tenant_id = ${input.tenantId}::uuid
          AND task.id = ${input.subjectId}::uuid
          AND task.deleted_at IS NULL
          AND task.status = 'done'
          AND NOT EXISTS (
            SELECT 1
            FROM public.task_result setup_result
            WHERE setup_result.tenant_id = task.tenant_id
              AND setup_result.task_id = task.id
              AND setup_result.deleted_at IS NULL
              AND setup_result.result_type = 'json'
              AND setup_result.metadata_json->>'schema' = 'company_setup_run.v1'
          )
          AND (
            task.company_id = ${input.companyId}::uuid
            OR EXISTS (
              SELECT 1 FROM public.project company_project
              WHERE company_project.tenant_id = task.tenant_id
                AND company_project.id = task.project_id
                AND company_project.company_id = ${input.companyId}::uuid
            )
          )
        FOR UPDATE OF task
      `.execute(trx)
      if (task.rows.length === 0) {
        throw new OperationError('Completed company task not found', 'NOT_FOUND', 404)
      }
      return
    }

    const initiativeIds = [...(await this.companyInitiativeIds(input.companyId, input.tenantId))]
    if (initiativeIds.length === 0) {
      throw new OperationError('Completed company deliverable not found', 'NOT_FOUND', 404)
    }
    const deliverable = await trx
      .selectFrom('initiative_deliverable')
      .select('id')
      .where('tenant_id', '=', input.tenantId)
      .where('id', '=', input.subjectId)
      .where('initiative_id', 'in', initiativeIds)
      .where('status', '=', 'done')
      .forUpdate()
      .executeTakeFirst()
    if (!deliverable) {
      throw new OperationError('Completed company deliverable not found', 'NOT_FOUND', 404)
    }
  }

  private async assertAgentMayAccept(
    trx: Transaction<Database>,
    subjectType: SubjectType,
    subjectId: string,
    tenantId: string
  ): Promise<void> {
    if (subjectType === 'deliverable') {
      throw new OperationError(
        'Agent acceptance is unavailable because deliverable producer provenance is unknown',
        'ACCEPTANCE_PRODUCER_UNKNOWN',
        409
      )
    }
    const results = await trx
      .selectFrom('task_result')
      .select(['created_by_user_profile_id', 'created_by_agent_id'])
      .where('tenant_id', '=', tenantId)
      .where('task_id', '=', subjectId)
      .where('deleted_at', 'is', null)
      .where('status', '=', 'final')
      .execute()
    if (
      results.length === 0 ||
      results.some((row) => !row.created_by_user_profile_id && !row.created_by_agent_id)
    ) {
      throw new OperationError(
        'Agent acceptance is unavailable because task producer provenance is unknown',
        'ACCEPTANCE_PRODUCER_UNKNOWN',
        409
      )
    }
  }

  async list(input: {
    tenantId: string
    companyId: string
    page: number
    pageSize: number
    actor: RequestActorContext
  }) {
    await this.requireCompany(input.companyId, input.tenantId)
    const eligibleSubjects = await this.listEligibleSubjects(input.companyId, input.tenantId)
    const eligibleKeys = new Set(
      eligibleSubjects.map((subject) => `${subject.subject_type}:${subject.subject_id}`)
    )
    const historicalSubjects = await this.listHistoricalSubjects(input.companyId, input.tenantId)
    const subjects = [
      ...eligibleSubjects,
      ...historicalSubjects.filter(
        (subject) => !eligibleKeys.has(`${subject.subject_type}:${subject.subject_id}`)
      ),
    ].sort((left, right) => {
      const leftDue = iso(left.due_at)
      const rightDue = iso(right.due_at)
      if (leftDue !== rightDue) return (rightDue ?? '').localeCompare(leftDue ?? '')
      if (left.subject_type !== right.subject_type) {
        return left.subject_type.localeCompare(right.subject_type)
      }
      return left.subject_id.localeCompare(right.subject_id)
    })
    const total = subjects.length
    const pageSubjects = subjects.slice(
      (input.page - 1) * input.pageSize,
      input.page * input.pageSize
    )
    const taskIds = pageSubjects
      .filter((item) => item.subject_type === 'task')
      .map((item) => item.subject_id)
    const deliverableIds = pageSubjects
      .filter((item) => item.subject_type === 'deliverable')
      .map((item) => item.subject_id)
    const decisions =
      taskIds.length || deliverableIds.length
        ? await this.db
            .selectFrom('delivery_acceptance_decision')
            .selectAll()
            .where('tenant_id', '=', input.tenantId)
            .where('company_id', '=', input.companyId)
            .where((eb) =>
              eb.or([
                ...(taskIds.length ? [eb('task_id', 'in', taskIds)] : []),
                ...(deliverableIds.length
                  ? [eb('initiative_deliverable_id', 'in', deliverableIds)]
                  : []),
              ])
            )
            .orderBy('decided_at', 'desc')
            .orderBy('id', 'desc')
            .execute()
        : []
    const history = new Map<string, DeliveryAcceptanceDecision[]>()
    const actorCache = new Map<
      string,
      Promise<{ type: 'user' | 'agent'; id: string; name: string | null }>
    >()
    for (const row of decisions) {
      const key = row.task_id
        ? `task:${row.task_id}`
        : `deliverable:${row.initiative_deliverable_id}`
      const mapped = await this.mapDecision(row, input.actor, actorCache)
      history.set(key, [...(history.get(key) ?? []), mapped])
    }
    const eligibleDeliverableIds = eligibleSubjects
      .filter((subject) => subject.subject_type === 'deliverable')
      .map((subject) => subject.subject_id)
    const deliverableDecisionRows = eligibleDeliverableIds.length
      ? await this.db
          .selectFrom('delivery_acceptance_decision')
          .select(['initiative_deliverable_id', 'decision'])
          .where('tenant_id', '=', input.tenantId)
          .where('company_id', '=', input.companyId)
          .where('initiative_deliverable_id', 'in', eligibleDeliverableIds)
          .orderBy('decided_at', 'desc')
          .orderBy('id', 'desc')
          .execute()
      : []
    const latestDeliverableDecision = new Map<string, DecisionKind>()
    for (const row of deliverableDecisionRows) {
      if (
        row.initiative_deliverable_id &&
        !latestDeliverableDecision.has(row.initiative_deliverable_id)
      ) {
        latestDeliverableDecision.set(row.initiative_deliverable_id, row.decision)
      }
    }
    return {
      items: pageSubjects.map((subject) => ({
        ...subject,
        due_at: iso(subject.due_at),
        acceptance_eligible: eligibleKeys.has(`${subject.subject_type}:${subject.subject_id}`),
        latest_decision: history.get(`${subject.subject_type}:${subject.subject_id}`)?.[0] ?? null,
        decision_history: history.get(`${subject.subject_type}:${subject.subject_id}`) ?? [],
      })),
      summary: {
        deliverables_total: eligibleDeliverableIds.length,
        deliverables_accepted: eligibleDeliverableIds.filter(
          (id) => latestDeliverableDecision.get(id) === 'accepted'
        ).length,
      },
      page_info: {
        page: input.page,
        page_size: input.pageSize,
        total,
        total_pages: Math.ceil(total / input.pageSize),
        has_next_page: input.page * input.pageSize < total,
        has_previous_page: input.page > 1,
      },
    }
  }

  async decide(input: {
    tenantId: string
    companyId: string
    subjectType: SubjectType
    subjectId: string
    decision: Exclude<DecisionKind, 'revoked'>
    reason?: string | null
    acceptedContactId?: string | null
    actor: RequestActorContext
  }): Promise<DeliveryAcceptanceDecision> {
    await this.requireCompany(input.companyId, input.tenantId)
    const actor = await this.resolveActor(input.tenantId, input.actor)
    const row = await this.db.transaction().execute(async (trx) => {
      await this.requireSubject(trx, input)
      if (input.decision === 'accepted' && actor.agentId) {
        await this.assertAgentMayAccept(
          trx,
          input.subjectType,
          input.subjectId,
          input.tenantId
        )
      }
      if (input.acceptedContactId) {
        if (input.decision !== 'accepted') {
          throw new OperationError(
            'A client contact can only be recorded for acceptance',
            'INVALID_ACCEPTANCE_CONTACT',
            400
          )
        }
        const contact = await trx
          .selectFrom('contact_company')
          .select('contact_id')
          .where('tenant_id', '=', input.tenantId)
          .where('company_id', '=', input.companyId)
          .where('contact_id', '=', input.acceptedContactId)
          .where('is_current', '=', true)
          .executeTakeFirst()
        if (!contact) {
          throw new OperationError('Current company contact not found', 'NOT_FOUND', 404)
        }
      }
      const written = await trx
        .insertInto('delivery_acceptance_decision')
        .values({
          tenant_id: input.tenantId,
          company_id: input.companyId,
          task_id: input.subjectType === 'task' ? input.subjectId : null,
          initiative_deliverable_id: input.subjectType === 'deliverable' ? input.subjectId : null,
          decision: input.decision,
          reason: input.reason?.trim() || null,
          ...decidedBy(actor),
          accepted_contact_id: input.acceptedContactId ?? null,
          supersedes_decision_id: null,
        })
        .returningAll()
        .executeTakeFirstOrThrow()
      await auditLogService.logPrincipalMailProvenance(trx, {
        tenantId: input.tenantId, tableName: 'delivery_acceptance_decision', recordPk: written.id,
        parentEntityType: 'company', parentEntityId: input.companyId,
      })
      return written
    })
    return this.mapDecision(row, input.actor)
  }

  /**
   * The verdict on an order (a task with an order number), written in the transaction that changes
   * the order. An order needs no company. Whether every check is met is decided by the caller;
   * an employee may also accept what he worked on himself (decided 2026-12-29).
   */
  async recordOrderDecision(
    trx: Transaction<Database>,
    input: {
      tenantId: string
      taskId: string
      verdict: OrderVerdict['result']
      reason: string | null
      actor: RequestActorContext
    }
  ): Promise<void> {
    const decision: DecisionKind = ({ accepted: 'accepted', released: 'accepted', returned: 'rejected', faulty: 'rejected', reopened: 'revoked' } as const)[input.verdict]
    const superseded = decision !== 'revoked' ? null : await trx.selectFrom('delivery_acceptance_decision').select('id')
      .where('tenant_id', '=', input.tenantId).where('task_id', '=', input.taskId).where('decision', '=', 'accepted')
      .orderBy('decided_at', 'desc').orderBy('id', 'desc').limit(1).executeTakeFirst()
    // Accepted without a recorded verdict: there is none to take back.
    if (superseded === undefined) return
    const actor = await this.resolveActor(input.tenantId, input.actor)
    const runs = await trx
      .selectFrom('agent_session_run as run')
      .innerJoin('agent_session as session', (join) => join
        .onRef('session.id', '=', 'run.session_id')
        .onRef('session.tenant_id', '=', 'run.tenant_id'))
      .select('run.id')
      .where('run.tenant_id', '=', input.tenantId)
      .where('session.source_entity_type', '=', 'task')
      .where('session.source_entity_id', '=', input.taskId)
      .where(sql<boolean>`run.run_purpose IS DISTINCT FROM 'acceptance'`)
      .orderBy('run.started_at', 'desc')
      .execute()
    if (decision === 'accepted' && actor.agentId) {
      await this.assertAgentMayAccept(trx, 'task', input.taskId, input.tenantId)
    }
    const checks = await trx.selectFrom('task_acceptance_criterion')
      .select(['text', 'met', 'unmet_state', 'verdict_note'])
      .where('tenant_id', '=', input.tenantId).where('task_id', '=', input.taskId)
      .orderBy('sort_order').orderBy('created_at').orderBy('id').execute()
    // The next run overwrites the checks, so the verdict keeps them as they stood.
    const verdict: OrderVerdict = {
      result: input.verdict,
      checks: checks.map((check) => ({ text: check.text, met: check.met, unmetState: check.unmet_state, note: check.verdict_note })),
    }
    const written = await trx
      .insertInto('delivery_acceptance_decision')
      .values({
        tenant_id: input.tenantId,
        company_id: null,
        task_id: input.taskId,
        initiative_deliverable_id: null,
        decision,
        order_verdict: sql`${JSON.stringify(verdict)}::jsonb`,
        // Not the start of the transaction: the order of the verdicts tells the runs apart.
        decided_at: sql`clock_timestamp()`,
        reason: input.reason?.trim() || null,
        ...decidedBy(actor),
        accepted_contact_id: null,
        supersedes_decision_id: superseded?.id ?? null,
        agent_session_run_id: runs[0]?.id ?? null,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    await auditLogService.logPrincipalMailProvenance(trx, {
      tenantId: input.tenantId, tableName: 'delivery_acceptance_decision', recordPk: written.id,
      parentEntityType: 'task', parentEntityId: input.taskId,
    })
  }

  async revoke(input: {
    tenantId: string
    companyId: string
    decisionId: string
    reason?: string | null
    actor: RequestActorContext
  }): Promise<DeliveryAcceptanceDecision> {
    await this.requireCompany(input.companyId, input.tenantId)
    const actor = await this.resolveActor(input.tenantId, input.actor)
    const row = await this.db.transaction().execute(async (trx) => {
      const candidate = await trx
        .selectFrom('delivery_acceptance_decision')
        .selectAll()
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', input.decisionId)
        .where('decision', '!=', 'revoked')
        .executeTakeFirst()
      if (!candidate) throw new OperationError('Acceptance decision not found', 'NOT_FOUND', 404)
      await this.lockStoredDecisionSubject(trx, input, candidate)
      await this.lockDecisionMutation(trx, input.tenantId, input.decisionId)
      const previous = await trx
        .selectFrom('delivery_acceptance_decision')
        .selectAll()
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', input.decisionId)
        .where('decision', '!=', 'revoked')
        .executeTakeFirst()
      if (!previous) throw new OperationError('Acceptance decision not found', 'NOT_FOUND', 404)
      await this.requireLatestDecision(trx, previous)
      const written = await trx
        .insertInto('delivery_acceptance_decision')
        .values({
          tenant_id: input.tenantId,
          company_id: input.companyId,
          task_id: previous.task_id,
          initiative_deliverable_id: previous.initiative_deliverable_id,
          decision: 'revoked',
          reason: input.reason?.trim() || null,
          ...decidedBy(actor),
          accepted_contact_id: null,
          supersedes_decision_id: previous.id,
        })
        .returningAll()
        .executeTakeFirstOrThrow()
      await auditLogService.logPrincipalMailProvenance(trx, {
        tenantId: input.tenantId, tableName: 'delivery_acceptance_decision', recordPk: written.id,
        parentEntityType: 'company', parentEntityId: input.companyId,
      })
      return written
    })
    return this.mapDecision(row, input.actor)
  }

  private async assertEvidenceReadable(input: {
    tenantId: string
    type: EvidenceType
    sourceId?: string | null
    actor: RequestActorContext
  }): Promise<boolean> {
    if (input.type === 'text') return true
    const principalUserId =
      input.actor.actorType === 'user'
        ? input.actor.actorId
        : input.actor.actorType === 'ai_employee'
          ? (input.actor.principalUserId ?? null)
          : null
    if (!input.sourceId) return false
    try {
      if (input.type === 'email') {
        if (!principalUserId) return false
        return Boolean(
          await new EmailRetrievalGatewayService(this.db).readMessageEvidenceBacking({
            tenantId: input.tenantId,
            userId: principalUserId,
            messageRef: `email_message:${input.sourceId}`,
          })
        )
      }
      if (input.type === 'asset') {
        const mailboxAccess = await resolvePreparedObjectMailboxAccess(this.db, { use: 'reading',
          tenantId: input.tenantId,
          userId: principalUserId,
          humanAssetRead: true,
        })
        await assetService.getById(input.tenantId, input.sourceId, {
          mailbox_access: mailboxAccess,
        })
        return true
      }
      await noteService.getById(input.tenantId, input.sourceId)
      return true
    } catch {
      return false
    }
  }

  async addEvidence(input: {
    tenantId: string
    companyId: string
    decisionId: string
    evidenceType: EvidenceType
    textValue?: string | null
    sourceId?: string | null
    actor: RequestActorContext
  }): Promise<DeliveryAcceptanceEvidence> {
    await this.requireCompany(input.companyId, input.tenantId)
    const actor = await this.resolveActor(input.tenantId, input.actor)
    const candidate = await this.db
      .selectFrom('delivery_acceptance_decision')
      .selectAll()
      .where('tenant_id', '=', input.tenantId)
      .where('id', '=', input.decisionId)
      .executeTakeFirst()
    if (!candidate) throw new OperationError('Acceptance decision not found', 'NOT_FOUND', 404)
    const textValue = input.textValue?.trim() || null
    const readable = await this.assertEvidenceReadable({
      tenantId: input.tenantId,
      type: input.evidenceType,
      sourceId: input.sourceId,
      actor: input.actor,
    })
    if (input.evidenceType === 'text' ? !textValue : !readable) {
      throw new OperationError('Evidence source is unavailable', 'EVIDENCE_UNAVAILABLE', 404)
    }
    const row = await this.db.transaction().execute(async (trx) => {
      await this.lockStoredDecisionSubject(trx, input, candidate)
      await this.lockDecisionMutation(trx, input.tenantId, input.decisionId)
      const decision = await trx
        .selectFrom('delivery_acceptance_decision')
        .selectAll()
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', input.decisionId)
        .executeTakeFirst()
      if (!decision || decision.decision === 'revoked') {
        throw new OperationError(
          'Evidence cannot be added to a revoked acceptance decision',
          'ACCEPTANCE_REVOKED',
          409
        )
      }
      await this.requireLatestDecision(trx, decision)
      if (input.evidenceType === 'asset') {
        const liveAsset = await trx
          .selectFrom('assets')
          .select('id')
          .where('tenant_id', '=', input.tenantId)
          .where('id', '=', input.sourceId!)
          .where('deleted_at', 'is', null)
          .where('status', '!=', 'deleted')
          .forUpdate()
          .executeTakeFirst()
        if (!liveAsset) {
          throw new OperationError('Evidence source is unavailable', 'EVIDENCE_UNAVAILABLE', 404)
        }
      }
      const written = await trx
        .insertInto('delivery_acceptance_evidence')
        .values({
          tenant_id: input.tenantId,
          decision_id: decision.id,
          evidence_type: input.evidenceType,
          text_value: input.evidenceType === 'text' ? textValue : null,
          email_message_id: input.evidenceType === 'email' ? input.sourceId! : null,
          asset_id: input.evidenceType === 'asset' ? input.sourceId! : null,
          note_id: input.evidenceType === 'note' ? input.sourceId! : null,
          created_by_user_profile_id: actor.userProfileId,
          created_by_agent_id: actor.agentId,
          revoked_at: null,
          revoked_by_user_profile_id: null,
          revoked_by_agent_id: null,
          revoke_reason: null,
        })
        .returningAll()
        .executeTakeFirstOrThrow()
      await auditLogService.logPrincipalMailProvenance(trx, {
        tenantId: input.tenantId, tableName: 'delivery_acceptance_evidence', recordPk: written.id,
        parentEntityType: 'company', parentEntityId: input.companyId,
      })
      return written
    })
    return this.mapEvidence(row, input.actor)
  }

  async revokeEvidence(input: {
    tenantId: string
    companyId: string
    evidenceId: string
    reason?: string | null
    actor: RequestActorContext
  }): Promise<DeliveryAcceptanceEvidence> {
    await this.requireCompany(input.companyId, input.tenantId)
    const actor = await this.resolveActor(input.tenantId, input.actor)
    const row = await this.db.transaction().execute(async (trx) => {
      const candidate = await trx
        .selectFrom('delivery_acceptance_evidence as evidence')
        .innerJoin(
          'delivery_acceptance_decision as decision',
          'decision.id',
          'evidence.decision_id'
        )
        .select([
          'evidence.id',
          'evidence.decision_id',
          'decision.company_id',
          'decision.task_id',
          'decision.initiative_deliverable_id',
        ])
        .where('evidence.tenant_id', '=', input.tenantId)
        .where('evidence.id', '=', input.evidenceId)
        .executeTakeFirst()
      if (!candidate) throw new OperationError('Acceptance evidence not found', 'NOT_FOUND', 404)
      await this.lockStoredDecisionSubject(trx, input, candidate)
      await this.lockDecisionMutation(trx, input.tenantId, candidate.decision_id)
      const evidence = await trx
        .selectFrom('delivery_acceptance_evidence')
        .select(['id', 'revoked_at'])
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', input.evidenceId)
        .where('decision_id', '=', candidate.decision_id)
        .forUpdate()
        .executeTakeFirst()
      if (!evidence) throw new OperationError('Acceptance evidence not found', 'NOT_FOUND', 404)
      if (evidence.revoked_at) {
        throw new OperationError('Acceptance evidence is already revoked', 'EVIDENCE_REVOKED', 409)
      }
      const written = await trx
        .updateTable('delivery_acceptance_evidence')
        .set({
          revoked_at: new Date(),
          revoked_by_user_profile_id: actor.userProfileId,
          revoked_by_agent_id: actor.agentId,
          revoke_reason: input.reason?.trim() || null,
        })
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', input.evidenceId)
        .returningAll()
        .executeTakeFirstOrThrow()
      await auditLogService.logPrincipalMailProvenance(trx, {
        tenantId: input.tenantId, tableName: 'delivery_acceptance_evidence', recordPk: written.id,
        parentEntityType: 'company', parentEntityId: input.companyId,
      })
      return written
    })
    return this.mapEvidence(row, input.actor)
  }

  private async mapStoredActor(
    tenantId: string,
    userProfileId: string | null,
    agentId: string | null,
    cache?: Map<string, Promise<{ type: 'user' | 'agent'; id: string; name: string | null }>>
  ): Promise<{ type: 'user' | 'agent'; id: string; name: string | null }> {
    const key = userProfileId ? `user:${userProfileId}` : `agent:${agentId}`
    const cached = cache?.get(key)
    if (cached) return cached
    const lookup = this.lookupStoredActor(tenantId, userProfileId, agentId)
    cache?.set(key, lookup)
    return lookup
  }

  private async lookupStoredActor(
    tenantId: string,
    userProfileId: string | null,
    agentId: string | null
  ): Promise<{ type: 'user' | 'agent'; id: string; name: string | null }> {
    if (userProfileId) {
      const result = await sql<{ name: string | null }>`
        SELECT COALESCE(
          NULLIF(btrim(profile.display_name), ''),
          NULLIF(btrim(profile.full_name), ''),
          NULLIF(btrim(profile.email), '')
        ) AS name
        FROM public.user_profiles profile
        WHERE profile.tenant_id = ${tenantId}::uuid
          AND profile.id = ${userProfileId}::uuid
      `.execute(this.db)
      return { type: 'user', id: userProfileId, name: result.rows[0]?.name ?? null }
    }
    const result = await sql<{ name: string | null }>`
      SELECT COALESCE(NULLIF(btrim(agent.display_name), ''), NULLIF(btrim(agent.name), '')) AS name
      FROM public.agent agent
      WHERE agent.tenant_id = ${tenantId}::uuid
        AND agent.id = ${agentId}::uuid
    `.execute(this.db)
    return { type: 'agent', id: agentId!, name: result.rows[0]?.name ?? null }
  }

  private async mapDecision(
    row: any,
    actor: RequestActorContext,
    actorCache?: Map<string, Promise<{ type: 'user' | 'agent'; id: string; name: string | null }>>
  ): Promise<DeliveryAcceptanceDecision> {
    const evidence = await this.db
      .selectFrom('delivery_acceptance_evidence')
      .selectAll()
      .where('tenant_id', '=', row.tenant_id)
      .where('decision_id', '=', row.id)
      .orderBy('created_at', 'asc')
      .orderBy('id', 'asc')
      .execute()
    return {
      id: row.id,
      decision: row.decision,
      reason: row.reason,
      actor: await this.mapStoredActor(
        row.tenant_id,
        row.decided_by_user_profile_id,
        row.decided_by_agent_id,
        actorCache
      ),
      accepted_contact_id: row.accepted_contact_id,
      supersedes_decision_id: row.supersedes_decision_id,
      decided_at: new Date(row.decided_at).toISOString(),
      evidence: await Promise.all(
        evidence.map((item) => this.mapEvidence(item, actor, actorCache))
      ),
    }
  }

  private async mapEvidence(
    row: any,
    actor: RequestActorContext,
    actorCache?: Map<string, Promise<{ type: 'user' | 'agent'; id: string; name: string | null }>>
  ): Promise<DeliveryAcceptanceEvidence> {
    const sourceId = row.email_message_id ?? row.asset_id ?? row.note_id
    const sourceAvailable = row.revoked_at
      ? false
      : await this.assertEvidenceReadable({
          tenantId: row.tenant_id,
          type: row.evidence_type,
          sourceId,
          actor,
        })
    return {
      id: row.id,
      evidence_type: row.evidence_type,
      source_available: sourceAvailable,
      text_value: row.evidence_type === 'text' && !row.revoked_at ? row.text_value : null,
      source_id: sourceAvailable && row.evidence_type !== 'text' ? sourceId : null,
      created_at: new Date(row.created_at).toISOString(),
      revoked_at: iso(row.revoked_at),
      revoke_reason: row.revoke_reason,
      created_by: await this.mapStoredActor(
        row.tenant_id,
        row.created_by_user_profile_id,
        row.created_by_agent_id,
        actorCache
      ),
    }
  }
}

export const deliveryAcceptanceService = new DeliveryAcceptanceService()
