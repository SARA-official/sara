import { Kysely, sql } from 'kysely'
import { getDatabase, type Database } from '../../config/database'
import {
  isRealCalendarEventForPreparedObjects,
  isReliableEmailDerivedAssetForPreparedObjects,
} from './PreparedObjectRegistrationService'
import { PreparedObjectMetadataService } from './PreparedObjectMetadataService'
import type {
  PreparedObjectBackfillInput,
  PreparedObjectBackfillObjectTypeSummary,
  PreparedObjectBackfillResult,
  RegisterObjectRefInput,
} from './types'

const DETERMINISTIC_RECIPE_KEY = 'deterministic.object_ref_v1'
const DEFAULT_LIMIT = 500
const MAX_LIMIT = 50000
const OBJECT_TYPE_ORDER = [
  'task',
  'note',
  'contact',
  'company',
  'initiative',
  'initiative_goal',
  'initiative_deliverable',
  'ai_proposal',
  'agent_todo',
  'calendar_event',
  'email_message',
  'email_thread',
  'asset',
] as const

type BackfillObjectType = (typeof OBJECT_TYPE_ORDER)[number]

interface BackfillCandidate {
  tenantId: string
  objectType: BackfillObjectType
  objectId: string
  sourcePayload: Record<string, unknown>
  sourceKind?: RegisterObjectRefInput['sourceKind']
  sourceProvider?: string | null
  sourceExternalId?: string | null
  sourceAccountId?: string | null
  ownerUserId?: string | null
  creatorUserId?: string | null
  activeHatId?: string | null
  noAiUsage?: boolean
}

function normalizeLimit(value: number | null | undefined): number {
  const numberValue = Number(value ?? DEFAULT_LIMIT)
  if (!Number.isFinite(numberValue)) return DEFAULT_LIMIT
  return Math.max(1, Math.min(Math.trunc(numberValue), MAX_LIMIT))
}

function normalizeText(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function toIso(value: unknown): string | null {
  if (!value) return null
  if (value instanceof Date) return value.toISOString()
  if (typeof value === 'string') return value
  return null
}

export class PreparedObjectBackfillService {
  private readonly metadataService: PreparedObjectMetadataService

  constructor(private db: Kysely<Database> = getDatabase()) {
    this.metadataService = new PreparedObjectMetadataService(db)
  }

  async backfill(input: PreparedObjectBackfillInput): Promise<PreparedObjectBackfillResult> {
    const dryRun = input.dryRun !== false
    const deterministicOnly = Boolean(input.deterministicOnly)
    const limit = normalizeLimit(input.limit)
    const tenantId = normalizeText(input.tenantId)
    const tenantScope = input.allowAllTenants && !tenantId ? 'all_tenants' : 'authenticated_tenant'
    const objectTypes = this.resolveObjectTypes(input.objectType)

    if (!input.allowAllTenants && !tenantId) {
      throw new Error('tenantId is required for API-scoped prepared object backfill')
    }

    const result: PreparedObjectBackfillResult = {
      status: 'ok',
      dry_run: dryRun,
      deterministic_only: deterministicOnly,
      tenant_scope: tenantScope,
      limit,
      scanned: 0,
      existing: 0,
      missing: 0,
      created_refs: 0,
      created_deterministic_jobs: 0,
      by_object_type: [],
    }

    for (const objectType of objectTypes) {
      const remaining = limit - result.scanned
      if (remaining <= 0) break

      const candidates = await this.fetchCandidates({
        objectType,
        tenantId,
        limit: remaining,
      })
      const summary = await this.processCandidates({
        objectType,
        candidates,
        dryRun,
        deterministicOnly,
      })

      result.by_object_type.push(summary)
      result.scanned += summary.scanned
      result.existing += summary.existing
      result.missing += summary.missing
      result.created_refs += summary.created_refs
      result.created_deterministic_jobs += summary.created_deterministic_jobs
    }

    return result
  }

  private resolveObjectTypes(objectType: string | null | undefined): BackfillObjectType[] {
    const normalized = normalizeText(objectType)
    if (!normalized) return [...OBJECT_TYPE_ORDER]
    if (!OBJECT_TYPE_ORDER.includes(normalized as BackfillObjectType)) {
      throw new Error(`Unsupported prepared object backfill objectType: ${normalized}`)
    }
    return [normalized as BackfillObjectType]
  }

  private async processCandidates(input: {
    objectType: BackfillObjectType
    candidates: BackfillCandidate[]
    dryRun: boolean
    deterministicOnly: boolean
  }): Promise<PreparedObjectBackfillObjectTypeSummary> {
    const summary: PreparedObjectBackfillObjectTypeSummary = {
      object_type: input.objectType,
      scanned: input.candidates.length,
      existing: 0,
      missing: 0,
      created_refs: 0,
      created_deterministic_jobs: 0,
    }

    for (const candidate of input.candidates) {
      const existing = await this.findObjectRef(candidate)
      if (existing) {
        summary.existing += 1
        if (!input.dryRun && input.deterministicOnly) {
          const jobId = await this.metadataService.enqueueObjectEnrichment({
            tenantId: candidate.tenantId,
            objectRefId: existing.id,
            recipeKey: DETERMINISTIC_RECIPE_KEY,
            jobKind: 'backfill',
            priority: 140,
          })
          if (jobId) summary.created_deterministic_jobs += 1
        }
        continue
      }

      summary.missing += 1

      if (input.dryRun) continue

      const created = await this.metadataService.createObjectRefIfMissing({
        tenantId: candidate.tenantId,
        objectType: candidate.objectType,
        objectId: candidate.objectId,
        sourceKind: candidate.sourceKind,
        sourceProvider: candidate.sourceProvider,
        sourceExternalId: candidate.sourceExternalId,
        sourceAccountId: candidate.sourceAccountId,
        ownerUserId: candidate.ownerUserId,
        creatorUserId: candidate.creatorUserId,
        activeHatId: candidate.activeHatId,
        sourcePayload: candidate.sourcePayload,
        noAiUsage: candidate.noAiUsage,
      })

      if (created.created) summary.created_refs += 1

      if (input.deterministicOnly) {
        const jobId = await this.metadataService.enqueueObjectEnrichment({
          tenantId: candidate.tenantId,
          objectRefId: created.objectRefId,
          recipeKey: DETERMINISTIC_RECIPE_KEY,
          jobKind: 'backfill',
          priority: 140,
        })
        if (jobId) summary.created_deterministic_jobs += 1
      }
    }

    return summary
  }

  private async findObjectRef(candidate: BackfillCandidate): Promise<{ id: string } | null> {
    const row = await this.db
      .selectFrom('object_ref')
      .select('id')
      .where('tenant_id', '=', candidate.tenantId)
      .where('object_type', '=', candidate.objectType)
      .where('object_id', '=', candidate.objectId)
      .executeTakeFirst()

    return row ?? null
  }

  private async fetchCandidates(input: {
    objectType: BackfillObjectType
    tenantId: string | null
    limit: number
  }): Promise<BackfillCandidate[]> {
    switch (input.objectType) {
      case 'task':
        return this.fetchTaskCandidates(input)
      case 'note':
        return this.fetchNoteCandidates(input)
      case 'contact':
        return this.fetchContactCandidates(input)
      case 'company':
        return this.fetchCompanyCandidates(input)
      case 'initiative':
        return this.fetchInitiativeCandidates(input)
      case 'initiative_goal':
        return this.fetchInitiativeGoalCandidates(input)
      case 'initiative_deliverable':
        return this.fetchInitiativeDeliverableCandidates(input)
      case 'ai_proposal':
        return this.fetchAIProposalCandidates(input)
      case 'agent_todo':
        return this.fetchAgentTodoCandidates(input)
      case 'calendar_event':
        return this.fetchCalendarEventCandidates(input)
      case 'email_message':
        return this.fetchEmailMessageCandidates(input)
      case 'email_thread':
        return this.fetchEmailThreadCandidates(input)
      case 'asset':
        return this.fetchEmailDerivedAssetCandidates(input)
      default:
        return []
    }
  }

  private async fetchTaskCandidates(input: {
    objectType: BackfillObjectType
    tenantId: string | null
    limit: number
  }): Promise<BackfillCandidate[]> {
    let query = this.db
      .selectFrom('task')
      .select([
        'id',
        'tenant_id',
        'title',
        'description',
        'status',
        'priority',
        'due_date',
        'person_id',
        'company_id',
        'board_id',
        'goal_id',
        'project_id',
        'initiative_id',
        'hat_id',
        'assignee_user_profile_id',
        'assigned_agent_id',
        'created_by_user_profile_id',
        'created_by_agent_id',
        'agent_loop_version',
        'updated_at',
      ])
      .where('deleted_at', 'is', null)

    if (input.tenantId) query = query.where('tenant_id', '=', input.tenantId)

    const rows = await query
      .orderBy('created_at', 'asc')
      .orderBy('id', 'asc')
      .limit(input.limit)
      .execute()

    return rows.map((task) => ({
      tenantId: task.tenant_id,
      objectType: 'task',
      objectId: task.id,
      sourceKind: task.created_by_agent_id ? 'agent_created' : 'user_created',
      ownerUserId: task.assignee_user_profile_id,
      creatorUserId: task.created_by_user_profile_id,
      activeHatId: task.hat_id,
      sourcePayload: {
        title: task.title,
        description: task.description,
        status: task.status,
        priority: task.priority,
        due_date: toIso(task.due_date),
        contact_id: task.person_id,
        company_id: task.company_id,
        board_id: task.board_id,
        goal_id: task.goal_id,
        project_id: task.project_id,
        initiative_id: task.initiative_id,
        hat_id: task.hat_id,
        assignee_user_profile_id: task.assignee_user_profile_id,
        assigned_agent_id: task.assigned_agent_id,
        agent_loop_version: task.agent_loop_version,
        updated_at: toIso(task.updated_at),
      },
    }))
  }

  private async fetchNoteCandidates(input: {
    objectType: BackfillObjectType
    tenantId: string | null
    limit: number
  }): Promise<BackfillCandidate[]> {
    let query = this.db.selectFrom('notes').selectAll().where('deleted_at', 'is', null)

    if (input.tenantId) query = query.where('tenant_id', '=', input.tenantId)

    const rows = await query
      .orderBy('created_at', 'asc')
      .orderBy('id', 'asc')
      .limit(input.limit)
      .execute()
    const candidates: BackfillCandidate[] = []

    for (const note of rows) {
      const links = await this.db
        .selectFrom('note_links')
        .select(['entity_type', 'entity_id', 'link_type', 'confidence_score'])
        .where('tenant_id', '=', note.tenant_id)
        .where('note_id', '=', note.id)
        .orderBy('entity_type', 'asc')
        .orderBy('entity_id', 'asc')
        .execute()

      candidates.push({
        tenantId: note.tenant_id,
        objectType: 'note',
        objectId: note.id,
        sourceKind: 'user_created',
        ownerUserId: note.owner_id,
        sourcePayload: {
          title: note.title,
          status: note.status,
          pinned: note.pinned,
          note_folder_id: note.note_folder_id,
          preview_text: note.preview_text,
          word_count: note.word_count,
          current_asset_id: note.current_asset_id,
          current_asset_version_id: note.current_asset_version_id,
          links,
          updated_at: toIso(note.updated_at),
        },
      })
    }

    return candidates
  }

  private async fetchContactCandidates(input: {
    objectType: BackfillObjectType
    tenantId: string | null
    limit: number
  }): Promise<BackfillCandidate[]> {
    let query = this.db.selectFrom('contact').selectAll()

    if (input.tenantId) query = query.where('tenant_id', '=', input.tenantId)

    const rows = await query
      .orderBy('created_at', 'asc')
      .orderBy('id', 'asc')
      .limit(input.limit)
      .execute()

    return rows.map((contact) => ({
      tenantId: contact.tenant_id,
      objectType: 'contact',
      objectId: contact.id,
      sourceKind: 'user_created',
      sourcePayload: {
        title_before: contact.title_before ?? null,
        first_name: contact.first_name,
        last_name: contact.last_name,
        title_after: contact.title_after ?? null,
        nickname: contact.nickname ?? null,
        formality: contact.formality,
        preferred_language: contact.preferred_language ?? 'unknown',
        gender: contact.gender ?? 'unknown',
        linkedin_url: contact.linkedin_url ?? null,
        contacts: contact.contacts ?? {},
        tags: contact.tags ?? {},
        notes: contact.notes ?? null,
        updated_at: toIso(contact.updated_at),
      },
    }))
  }

  private async fetchCompanyCandidates(input: {
    objectType: BackfillObjectType
    tenantId: string | null
    limit: number
  }): Promise<BackfillCandidate[]> {
    let query = this.db.selectFrom('company').selectAll()

    if (input.tenantId) query = query.where('tenant_id', '=', input.tenantId)

    const rows = await query
      .orderBy('created_at', 'asc')
      .orderBy('id', 'asc')
      .limit(input.limit)
      .execute()

    return rows.map((company) => ({
      tenantId: company.tenant_id,
      objectType: 'company',
      objectId: company.id,
      sourceKind: 'user_created',
      sourcePayload: {
        name: company.name,
        industry: company.industry,
        website: company.website,
        size: company.size,
        contacts: company.contacts ?? {},
        metadata: company.metadata ?? {},
        updated_at: toIso(company.updated_at),
      },
    }))
  }

  private async fetchInitiativeCandidates(input: {
    objectType: BackfillObjectType
    tenantId: string | null
    limit: number
  }): Promise<BackfillCandidate[]> {
    let query = this.db.selectFrom('initiative').selectAll().where('archived_at', 'is', null)

    if (input.tenantId) query = query.where('tenant_id', '=', input.tenantId)

    const rows = await query
      .orderBy('created_at', 'asc')
      .orderBy('id', 'asc')
      .limit(input.limit)
      .execute()

    return rows.map((initiative) => ({
      tenantId: initiative.tenant_id,
      objectType: 'initiative',
      objectId: initiative.id,
      sourceKind: 'user_created',
      activeHatId: initiative.hat_id,
      sourcePayload: {
        hat_id: initiative.hat_id,
        name: initiative.name,
        code: initiative.code,
        definition: initiative.definition,
        status: initiative.status,
        type: initiative.type,
        owner_person_id: initiative.owner_person_id,
        lead_agent_id: initiative.lead_agent_id,
        strategic_theme_id: initiative.strategic_theme_id,
        start_date: toIso(initiative.start_date),
        target_date: toIso((initiative as any).target_date),
        estimated_weeks: (initiative as any).estimated_weeks,
        notes: (initiative as any).notes,
        mission_title: (initiative as any).mission_title,
        mission_statement: (initiative as any).mission_statement,
        mission_success_criteria: (initiative as any).mission_success_criteria,
        mission_support_mode: (initiative as any).mission_support_mode,
        mission_energy_profile: (initiative as any).mission_energy_profile,
        budget_planned: (initiative as any).budget_planned,
        resource_alloc_pct: (initiative as any).resource_alloc_pct,
        risk_level: initiative.risk_level,
        priority: initiative.priority,
        updated_at: toIso(initiative.updated_at),
      },
    }))
  }

  private async fetchInitiativeGoalCandidates(input: {
    objectType: BackfillObjectType
    tenantId: string | null
    limit: number
  }): Promise<BackfillCandidate[]> {
    let query = this.db
      .selectFrom('initiative_goal as goal')
      .leftJoin('initiative_goal_current as current', 'current.goal_id', 'goal.id')
      .select([
        'goal.id',
        'goal.tenant_id',
        'goal.hat_id',
        'goal.initiative_id',
        'goal.title',
        'goal.status',
        'goal.priority',
        'goal.start_date',
        'goal.end_date',
        'goal.metric_id',
        'goal.target_value',
        'goal.notes',
        'goal.mission_title',
        'goal.mission_statement',
        'goal.mission_success_criteria',
        'goal.mission_next_move',
        'goal.mission_support_mode',
        'goal.mission_energy_profile',
        'goal.updated_at',
        'current.current_value',
      ])
      .where('goal.archived_at', 'is', null)

    if (input.tenantId) query = query.where('goal.tenant_id', '=', input.tenantId)

    const rows = await query
      .orderBy('goal.created_at', 'asc')
      .orderBy('goal.id', 'asc')
      .limit(input.limit)
      .execute()

    return rows.map((goal) => ({
      tenantId: goal.tenant_id,
      objectType: 'initiative_goal',
      objectId: goal.id,
      sourceKind: 'user_created',
      activeHatId: goal.hat_id,
      sourcePayload: {
        hat_id: goal.hat_id,
        initiative_id: goal.initiative_id,
        title: goal.title,
        status: goal.status,
        priority: goal.priority,
        start_date: toIso(goal.start_date),
        end_date: toIso(goal.end_date),
        metric_id: goal.metric_id,
        target_value: goal.target_value,
        current_value: goal.current_value ?? null,
        notes: goal.notes,
        mission_title: goal.mission_title,
        mission_statement: goal.mission_statement,
        mission_success_criteria: goal.mission_success_criteria,
        mission_next_move: goal.mission_next_move,
        mission_support_mode: goal.mission_support_mode,
        mission_energy_profile: goal.mission_energy_profile,
        updated_at: toIso(goal.updated_at),
      },
    }))
  }

  private async fetchInitiativeDeliverableCandidates(input: {
    objectType: BackfillObjectType
    tenantId: string | null
    limit: number
  }): Promise<BackfillCandidate[]> {
    let query = this.db
      .selectFrom('initiative_deliverable as deliverable')
      .innerJoin('initiative as initiative', 'initiative.id', 'deliverable.initiative_id')
      .select([
        'deliverable.id',
        'deliverable.tenant_id',
        'deliverable.initiative_id',
        'deliverable.title',
        'deliverable.description',
        'deliverable.status',
        'deliverable.due_date',
        'deliverable.owner_person_id',
        'deliverable.owner_agent_id',
        'deliverable.updated_at',
        'initiative.hat_id as hat_id',
      ])

    if (input.tenantId) query = query.where('deliverable.tenant_id', '=', input.tenantId)

    const rows = await query
      .orderBy('deliverable.created_at', 'asc')
      .orderBy('deliverable.id', 'asc')
      .limit(input.limit)
      .execute()

    return rows.map((deliverable) => ({
      tenantId: deliverable.tenant_id,
      objectType: 'initiative_deliverable',
      objectId: deliverable.id,
      sourceKind: 'user_created',
      activeHatId: deliverable.hat_id,
      sourcePayload: {
        initiative_id: deliverable.initiative_id,
        hat_id: deliverable.hat_id,
        title: deliverable.title,
        description: deliverable.description,
        status: deliverable.status,
        due_date: toIso(deliverable.due_date),
        owner_person_id: deliverable.owner_person_id,
        owner_agent_id: deliverable.owner_agent_id,
        updated_at: toIso(deliverable.updated_at),
      },
    }))
  }

  private async fetchAIProposalCandidates(input: {
    objectType: BackfillObjectType
    tenantId: string | null
    limit: number
  }): Promise<BackfillCandidate[]> {
    let query = this.db.selectFrom('ai_proposal').selectAll()

    if (input.tenantId) query = query.where('tenant_id', '=', input.tenantId)

    const rows = await query
      .orderBy('created_at', 'asc')
      .orderBy('id', 'asc')
      .limit(input.limit)
      .execute()

    return rows.map((proposal) => ({
      tenantId: proposal.tenant_id,
      objectType: 'ai_proposal',
      objectId: proposal.id,
      sourceKind: 'agent_created',
      activeHatId: proposal.hat_id,
      sourcePayload: {
        interaction_id: proposal.interaction_id,
        agent_id: proposal.agent_id,
        contact_id: (proposal as any).contact_id ?? (proposal as any).person_id ?? null,
        project_id: proposal.project_id,
        hat_id: proposal.hat_id,
        type: proposal.type,
        status: proposal.status,
        title: (proposal as any).title,
        summary: (proposal as any).summary,
        original_text_present: Boolean(normalizeText(proposal.original_text)),
        final_text_present: Boolean(normalizeText(proposal.final_text)),
        actions_present: proposal.actions != null,
        plan_present: proposal.plan != null,
        source_automation_run_id: (proposal as any).source_automation_run_id,
        auto_execute: (proposal as any).auto_execute,
        was_edited: proposal.was_edited,
        feedback_notes_present: Boolean(normalizeText(proposal.feedback_notes)),
        accepted_at: toIso((proposal as any).accepted_at),
        executed_at: toIso((proposal as any).executed_at),
        updated_at: toIso(proposal.updated_at),
      },
    }))
  }

  private async fetchAgentTodoCandidates(input: {
    objectType: BackfillObjectType
    tenantId: string | null
    limit: number
  }): Promise<BackfillCandidate[]> {
    let query = this.db
      .selectFrom('agent_todos as todo')
      .innerJoin('agent_runs as run', 'run.id', 'todo.run_id')
      .select([
        'todo.id',
        'todo.run_id',
        'todo.description',
        'todo.status',
        'todo.dependency_ids',
        'todo.assigned_agent_id',
        'todo.updated_at',
        'run.tenant_id',
        'run.created_by',
        'run.hat_id',
      ])

    if (input.tenantId) query = query.where('run.tenant_id', '=', input.tenantId)

    const rows = await query
      .orderBy('todo.created_at', 'asc')
      .orderBy('todo.id', 'asc')
      .limit(input.limit)
      .execute()

    return rows.map((todo) => ({
      tenantId: todo.tenant_id,
      objectType: 'agent_todo',
      objectId: todo.id,
      sourceKind: 'agent_created',
      ownerUserId: todo.created_by,
      activeHatId: todo.hat_id,
      sourcePayload: {
        run_id: todo.run_id,
        description: todo.description,
        status: todo.status,
        dependency_ids: todo.dependency_ids ?? [],
        assigned_agent_id: todo.assigned_agent_id,
        updated_at: toIso(todo.updated_at),
      },
    }))
  }

  private async fetchCalendarEventCandidates(input: {
    objectType: BackfillObjectType
    tenantId: string | null
    limit: number
  }): Promise<BackfillCandidate[]> {
    let query = this.db
      .selectFrom('calendar_event as ce')
      .leftJoin('external_container as ec', 'ec.id', 'ce.calendar_container_id')
      .select([
        'ce.id',
        'ce.tenant_id',
        'ce.user_id',
        'ce.source_provider',
        'ce.source_account_id',
        'ce.source_object_id',
        'ce.calendar_container_id',
        'ce.title',
        'ce.description',
        'ce.location',
        'ce.conference',
        'ce.status',
        'ce.start_time',
        'ce.end_time',
        'ce.start_date',
        'ce.end_date',
        'ce.is_all_day',
        'ce.visibility',
        'ce.recurrence_rule',
        'ce.series_master_source_object_id',
        'ce.recurrence_id',
        'ce.raw',
        'ec.name as calendar_name',
        'ec.source_container_id as calendar_source_container_id',
      ])
      .where('ce.deleted_at', 'is', null)

    if (input.tenantId) query = query.where('ce.tenant_id', '=', input.tenantId)

    const rows = await query
      .orderBy('ce.created_at', 'asc')
      .orderBy('ce.id', 'asc')
      .limit(Math.min(input.limit * 3, MAX_LIMIT))
      .execute()
    const candidates: BackfillCandidate[] = []

    for (const event of rows) {
      if (candidates.length >= input.limit) break

      const attendeeStats = await this.db
        .selectFrom('calendar_attendee')
        .select(({ fn }) => [
          fn.countAll<number>().as('attendee_count'),
          sql<number>`count(*) filter (where is_organizer = true)`.as('organizer_count'),
        ])
        .where('calendar_event_id', '=', event.id)
        .executeTakeFirst()

      const sourceLinks = await this.db
        .selectFrom('source_entity_link')
        .select(['entity_type'])
        .where('tenant_id', '=', event.tenant_id)
        .where('source_type', '=', 'calendar_event')
        .where('source_id', '=', event.id)
        .execute()

      const raw =
        event.raw && typeof event.raw === 'object' ? (event.raw as Record<string, any>) : {}
      const rawUi = raw.ui && typeof raw.ui === 'object' ? (raw.ui as Record<string, any>) : {}
      const attendeeCount = Number(attendeeStats?.attendee_count ?? 0)
      const organizerPresent = Number(attendeeStats?.organizer_count ?? 0) > 0
      const linkedEntityTypes = sourceLinks.map((link) => link.entity_type)
      const realEvent = isRealCalendarEventForPreparedObjects({
        sourceProvider: event.source_provider,
        title: event.title,
        description: event.description,
        location: event.location,
        conference: event.conference,
        attendeeCount,
        organizerPresent,
        calendarName: event.calendar_name,
        calendarSourceContainerId: event.calendar_source_container_id,
        raw: event.raw,
        linkedContactId: normalizeText(rawUi.contact_id),
        linkedCompanyId: normalizeText(rawUi.company_id),
        linkedProjectId: normalizeText(rawUi.project_id),
        linkedHatId: normalizeText(rawUi.hat_id),
        linkedEntityTypes,
      })

      if (!realEvent) continue

      candidates.push({
        tenantId: event.tenant_id,
        objectType: 'calendar_event',
        objectId: event.id,
        sourceKind: event.source_provider === 'sara' ? 'user_created' : 'provider_synced',
        sourceProvider: event.source_provider,
        sourceExternalId: event.source_object_id,
        sourceAccountId: event.source_account_id,
        ownerUserId: event.user_id,
        activeHatId: normalizeText(rawUi.hat_id),
        sourcePayload: {
          title: event.title,
          status: event.status,
          visibility: event.visibility,
          is_all_day: event.is_all_day,
          start_time: toIso(event.start_time),
          end_time: toIso(event.end_time),
          start_date: event.start_date,
          end_date: event.end_date,
          description_present: Boolean(normalizeText(event.description)),
          location_present: Boolean(normalizeText(event.location)),
          conference_present: Boolean(event.conference),
          attendee_count: attendeeCount,
          organizer_present: organizerPresent,
          recurrence_rule: event.recurrence_rule,
          series_master_source_object_id: event.series_master_source_object_id,
          recurrence_id: event.recurrence_id,
          calendar_container_id: event.calendar_container_id,
          calendar_name: event.calendar_name,
          linked_entity_types: linkedEntityTypes.sort(),
          linked_contact_id: normalizeText(rawUi.contact_id),
          linked_company_id: normalizeText(rawUi.company_id),
          linked_project_id: normalizeText(rawUi.project_id),
          linked_hat_id: normalizeText(rawUi.hat_id),
        },
      })
    }

    return candidates
  }

  private async fetchEmailMessageCandidates(input: {
    objectType: BackfillObjectType
    tenantId: string | null
    limit: number
  }): Promise<BackfillCandidate[]> {
    const tenantClause = input.tenantId ? sql`AND em.tenant_id = ${input.tenantId}::uuid` : sql``
    const result = await sql<any>`
      WITH latest_q AS (
        SELECT DISTINCT ON (tenant_id, email_id)
          tenant_id,
          email_id,
          gate_decision,
          processed_at,
          created_at
        FROM email_qualification
        ORDER BY tenant_id, email_id, processed_at DESC NULLS LAST, created_at DESC
      ),
      latest_d AS (
        SELECT DISTINCT ON (tenant_id, email_id)
          tenant_id,
          email_id,
          final_hat_id,
          importance_band,
          urgency_band,
          takeover_status,
          processed_at,
          created_at
        FROM email_lane_d_result
        ORDER BY tenant_id, email_id, processed_at DESC NULLS LAST, created_at DESC
      )
      SELECT
        em.id,
        em.tenant_id,
        em.user_id,
        em.thread_id,
        em.source_provider,
        em.source_account_id,
        em.source_object_id,
        em.subject,
        em.snippet,
        em.body_hash,
        em.from_email_norm,
        em.to_emails_norm,
        em.direction,
        em.received_at,
        em.sent_at,
        em.has_attachments,
        q.gate_decision,
        d.final_hat_id,
        d.importance_band,
        d.urgency_band,
        d.takeover_status
      FROM email_message em
      JOIN latest_q q ON q.tenant_id = em.tenant_id AND q.email_id = em.id
      LEFT JOIN latest_d d ON d.tenant_id = em.tenant_id AND d.email_id = em.id
      WHERE em.deleted_at IS NULL
        ${tenantClause}
        AND (
          q.gate_decision IN ('keep_high', 'keep_normal')
          OR (
            q.gate_decision = 'keep_low'
            AND (d.importance_band = 'high' OR d.urgency_band = 'high')
          )
        )
      ORDER BY COALESCE(em.received_at, em.sent_at, em.ingested_at) ASC, em.id ASC
      LIMIT ${input.limit}
    `.execute(this.db)

    return result.rows.map((message) => ({
      tenantId: message.tenant_id,
      objectType: 'email_message',
      objectId: message.id,
      sourceKind: 'provider_synced',
      sourceProvider: message.source_provider,
      sourceExternalId: message.source_object_id,
      sourceAccountId: message.source_account_id,
      ownerUserId: message.user_id,
      activeHatId: normalizeText(message.final_hat_id),
      sourcePayload: {
        thread_id: message.thread_id,
        subject: message.subject,
        snippet: message.snippet,
        body_hash: message.body_hash,
        from_email_norm: message.from_email_norm,
        to_emails_norm: message.to_emails_norm,
        direction: message.direction,
        received_at: toIso(message.received_at),
        sent_at: toIso(message.sent_at),
        has_attachments: message.has_attachments,
        lane_a_decision: message.gate_decision,
        lane_d_importance_band: message.importance_band,
        lane_d_urgency_band: message.urgency_band,
        lane_d_takeover_status: message.takeover_status,
      },
    }))
  }

  private async fetchEmailThreadCandidates(input: {
    objectType: BackfillObjectType
    tenantId: string | null
    limit: number
  }): Promise<BackfillCandidate[]> {
    const tenantClause = input.tenantId ? sql`AND em.tenant_id = ${input.tenantId}::uuid` : sql``
    const result = await sql<any>`
      WITH latest_q AS (
        SELECT DISTINCT ON (tenant_id, email_id)
          tenant_id,
          email_id,
          gate_decision,
          processed_at,
          created_at
        FROM email_qualification
        ORDER BY tenant_id, email_id, processed_at DESC NULLS LAST, created_at DESC
      ),
      latest_d AS (
        SELECT DISTINCT ON (tenant_id, email_id)
          tenant_id,
          email_id,
          final_hat_id,
          importance_band,
          urgency_band,
          processed_at,
          created_at
        FROM email_lane_d_result
        ORDER BY tenant_id, email_id, processed_at DESC NULLS LAST, created_at DESC
      ),
      qualified_messages AS (
        SELECT DISTINCT ON (em.thread_id)
          em.thread_id,
          em.tenant_id,
          q.gate_decision,
          d.final_hat_id,
          d.importance_band,
          d.urgency_band
        FROM email_message em
        JOIN latest_q q ON q.tenant_id = em.tenant_id AND q.email_id = em.id
        LEFT JOIN latest_d d ON d.tenant_id = em.tenant_id AND d.email_id = em.id
        WHERE em.deleted_at IS NULL
          AND em.thread_id IS NOT NULL
          ${tenantClause}
          AND (
            q.gate_decision IN ('keep_high', 'keep_normal')
            OR (
              q.gate_decision = 'keep_low'
              AND (d.importance_band = 'high' OR d.urgency_band = 'high')
            )
          )
        ORDER BY em.thread_id, COALESCE(em.received_at, em.sent_at, em.ingested_at) ASC
      )
      SELECT
        th.id,
        th.tenant_id,
        th.user_id,
        th.source_provider,
        th.source_account_id,
        th.source_object_id,
        th.subject_norm,
        th.subject_canonical,
        th.first_message_id,
        th.last_message_id,
        th.last_message_at,
        th.thread_kind,
        th.message_count,
        th.inbound_count,
        th.outbound_count,
        th.participant_count,
        th.primary_counterparty_domain,
        th.waiting_on,
        th.thread_state,
        qm.gate_decision,
        qm.final_hat_id,
        qm.importance_band,
        qm.urgency_band
      FROM qualified_messages qm
      JOIN email_thread th ON th.id = qm.thread_id AND th.tenant_id = qm.tenant_id
      WHERE th.deleted_at IS NULL
      ORDER BY th.last_message_at ASC, th.id ASC
      LIMIT ${input.limit}
    `.execute(this.db)

    return result.rows.map((thread) => ({
      tenantId: thread.tenant_id,
      objectType: 'email_thread',
      objectId: thread.id,
      sourceKind: 'provider_synced',
      sourceProvider: thread.source_provider,
      sourceExternalId: thread.source_object_id,
      sourceAccountId: thread.source_account_id,
      ownerUserId: thread.user_id,
      activeHatId: normalizeText(thread.final_hat_id),
      sourcePayload: {
        subject_norm: thread.subject_norm,
        subject_canonical: thread.subject_canonical,
        first_message_id: thread.first_message_id,
        last_message_id: thread.last_message_id,
        last_message_at: toIso(thread.last_message_at),
        thread_kind: thread.thread_kind,
        message_count: thread.message_count,
        inbound_count: thread.inbound_count,
        outbound_count: thread.outbound_count,
        participant_count: thread.participant_count,
        primary_counterparty_domain: thread.primary_counterparty_domain,
        waiting_on: thread.waiting_on,
        thread_state: thread.thread_state,
        lane_a_decision: thread.gate_decision,
        lane_d_importance_band: thread.importance_band,
        lane_d_urgency_band: thread.urgency_band,
      },
    }))
  }

  private async fetchEmailDerivedAssetCandidates(input: {
    objectType: BackfillObjectType
    tenantId: string | null
    limit: number
  }): Promise<BackfillCandidate[]> {
    const tenantClause = input.tenantId ? sql`AND a.tenant_id = ${input.tenantId}::uuid` : sql``
    const result = await sql<any>`
      SELECT
        a.id,
        a.tenant_id,
        a.owner_id,
        a.title,
        a.original_filename,
        a.mime,
        a.size_bytes,
        a.current_version,
        a.status,
        a.no_ai_usage,
        ea.id AS email_attachment_id,
        ea.email_message_id,
        ea.source_provider,
        ea.source_account_id,
        ea.source_object_id,
        ea.filename AS attachment_filename,
        ea.mime_type AS attachment_mime,
        ea.size_bytes AS attachment_size_bytes,
        ea.content_id,
        ea.disposition,
        ea.dam_ingest_status,
        em.thread_id,
        EXISTS (
          SELECT 1
          FROM asset_text at
          JOIN asset_versions av_text ON av_text.id = at.asset_version_id
          WHERE av_text.asset_id = a.id
            AND length(btrim(at.text_plain)) > 0
        ) AS has_extracted_text
      FROM assets a
      JOIN email_attachment ea ON ea.asset_id = a.id AND ea.tenant_id = a.tenant_id
      LEFT JOIN email_message em ON em.id = ea.email_message_id AND em.tenant_id = ea.tenant_id
      WHERE a.deleted_at IS NULL
        AND ea.deleted_at IS NULL
        AND COALESCE(ea.is_inline, false) = false
        AND (ea.disposition IS NULL OR ea.disposition <> 'inline')
        AND a.no_ai_usage = false
      AND a.work_capture_id IS NULL
        AND a.status NOT IN ('failed', 'deleted')
        AND ea.dam_ingest_status NOT IN ('failed', 'skipped')
        ${tenantClause}
      ORDER BY a.created_at ASC, a.id ASC
      LIMIT ${Math.min(input.limit * 3, MAX_LIMIT)}
    `.execute(this.db)

    const candidates: BackfillCandidate[] = []

    for (const asset of result.rows) {
      if (candidates.length >= input.limit) break

      if (
        !isReliableEmailDerivedAssetForPreparedObjects({
          filename: asset.attachment_filename || asset.original_filename,
          mime: asset.attachment_mime || asset.mime,
          sizeBytes: Number(asset.attachment_size_bytes ?? asset.size_bytes ?? 0),
          contentId: asset.content_id,
          isInline: false,
          disposition: asset.disposition,
          assetStatus: asset.status,
          damIngestStatus: asset.dam_ingest_status,
          noAiUsage: asset.no_ai_usage,
        })
      ) {
        continue
      }

      candidates.push({
        tenantId: asset.tenant_id,
        objectType: 'asset',
        objectId: asset.id,
        sourceKind: 'provider_synced',
        sourceProvider: asset.source_provider,
        sourceExternalId: asset.source_object_id,
        sourceAccountId: asset.source_account_id,
        ownerUserId: asset.owner_id,
        sourcePayload: {
          title: asset.title,
          original_filename: asset.original_filename,
          mime: asset.mime,
          size_bytes: Number(asset.size_bytes ?? asset.attachment_size_bytes ?? 0) || null,
          current_version: asset.current_version,
          asset_status: asset.status,
          email_attachment_id: asset.email_attachment_id,
          email_message_id: asset.email_message_id,
          email_thread_id: asset.thread_id,
          source_provider: asset.source_provider,
          source_account_id: asset.source_account_id,
          dam_ingest_status: asset.dam_ingest_status,
          has_extracted_text: Boolean(asset.has_extracted_text),
        },
      })
    }

    return candidates
  }
}

export const preparedObjectBackfillService = new PreparedObjectBackfillService()
