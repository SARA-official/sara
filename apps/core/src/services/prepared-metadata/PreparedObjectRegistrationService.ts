import { CalendarPreparedSemanticsService } from '../CalendarPreparedSemanticsService'
import { createHash } from 'crypto'
import { Kysely, sql } from 'kysely'
import { getDatabase, type Database } from '../../config/database'
import { PreparedObjectMetadataService } from './PreparedObjectMetadataService'
import { MemoryFirewallService } from '../memory/MemoryFirewallService'
import {
  emailMessageAiUsablePredicate,
  mailboxOwnerPredicate,
  resolveMailboxOwnerScope,
} from '../MailIdentityService'
import { connectorContactAiVisibilityPredicate } from '../../connectors/ConnectorSourceAuthorization'
import type { PreparedObjectType, RegisterObjectRefInput } from './types'
import { mailboxReadAccountPredicate } from '../MailboxReadAccess'

const DETERMINISTIC_RECIPE_KEY = 'deterministic.object_ref_v1'
const AGENTIC_RECIPE_KEY = 'agentic.deep_object_review_v1'

export const PREPARED_OBJECT_REGISTRATION_RESULT_SCHEMA =
  'sara.prepared-object-registration-result.v1' as const

export type PreparedObjectRegistrationStage =
  | 'registration_contract'
  | 'source_lookup'
  | 'object_ref_registration'
  | 'stale_candidate_invalidation'
  | 'deterministic_enrichment_enqueue'
  | 'agentic_enrichment_enqueue'

export interface PreparedObjectRegistrationFailure {
  code: 'PREPARED_OBJECT_SOURCE_NOT_FOUND' | 'PREPARED_OBJECT_REGISTRATION_FAILED'
  tenantId: string
  objectType: PreparedObjectType
  objectId: string
  stage: PreparedObjectRegistrationStage
  objectRefId: string | null
  retryable: boolean
  message: string
}

export type PreparedObjectRegistrationResult =
  | {
      schema: typeof PREPARED_OBJECT_REGISTRATION_RESULT_SCHEMA
      status: 'registered'
      tenantId: string
      objectType: PreparedObjectType
      objectId: string
      objectRefId: string
    }
  | {
      schema: typeof PREPARED_OBJECT_REGISTRATION_RESULT_SCHEMA
      status: 'failed'
      failure: PreparedObjectRegistrationFailure
    }

export type PreparedEmailRegistrationMode =
  | 'none'
  | 'deterministic_only'
  | 'full_enrichment_eligible'

export interface CalendarRealEventInput {
  sourceProvider: string | null
  title?: string | null
  description?: string | null
  location?: string | null
  conference?: unknown
  attendeeCount?: number
  organizerPresent?: boolean
  calendarName?: string | null
  calendarSourceContainerId?: string | null
  raw?: unknown
  linkedContactId?: string | null
  linkedCompanyId?: string | null
  linkedProjectId?: string | null
  linkedHatId?: string | null
  linkedEntityTypes?: string[]
}

export interface EmailDerivedAssetInput {
  filename?: string | null
  mime?: string | null
  sizeBytes?: number | null
  contentId?: string | null
  isInline?: boolean | null
  disposition?: string | null
  assetStatus?: string | null
  damIngestStatus?: string | null
  noAiUsage?: boolean | null
  assetDeleted?: boolean | null
  attachmentDeleted?: boolean | null
}

interface EmailGateRegistrationInput {
  tenantId: string
  messageId: string
  laneADecision: string | null
  laneD?: Record<string, unknown> | null
  ownerUserId?: string
}

interface ProducerRegistrationOptions {
  sourceKind?: RegisterObjectRefInput['sourceKind']
  fullEnrichmentEligible?: boolean
  /** Only the object reference: no preparation job, so no model reads the object. */
  referenceOnly?: boolean
}

function asRecord(value: unknown): Record<string, any> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, any>)
    : {}
}

function normalizeText(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function compactStrings(values: Array<string | null | undefined>): string {
  return values
    .map((value) => normalizeText(value))
    .filter(Boolean)
    .join(' ')
    .toLowerCase()
}

function hasMeaningfulText(value: unknown): boolean {
  return Boolean(normalizeText(value))
}

function sortJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortJson)
  if (value && typeof value === 'object') {
    return Object.keys(value as Record<string, unknown>)
      .sort()
      .reduce<Record<string, unknown>>((acc, key) => {
        acc[key] = sortJson((value as Record<string, unknown>)[key])
        return acc
      }, {})
  }
  return value
}

function stableDigest(value: unknown): string {
  return createHash('sha256')
    .update(JSON.stringify(sortJson(value ?? null)))
    .digest('hex')
}

function isDocumentLikeMime(mime: string | null | undefined): boolean {
  const normalized = String(mime || '').toLowerCase()
  return Boolean(
    normalized === 'application/pdf' ||
    normalized.startsWith('text/') ||
    normalized.includes('wordprocessingml') ||
    normalized.includes('msword') ||
    normalized.includes('spreadsheet') ||
    normalized.includes('presentation')
  )
}

function isHolidayOrWeekNumberCalendar(input: CalendarRealEventInput): boolean {
  const haystack = compactStrings([
    input.calendarName,
    input.calendarSourceContainerId,
    normalizeText(asRecord(input.raw).calendarSummary),
    normalizeText(asRecord(input.raw).calendar_name),
  ])

  if (!haystack) return false

  return (
    /holiday|holidays|public holiday|public holidays|feiertag|feiertage/.test(haystack) ||
    /weeknum|week number|week numbers|calendar week|kalenderwoche|kalenderwochen/.test(haystack)
  )
}

function hasProviderOrganizer(raw: unknown): boolean {
  const record = asRecord(raw)
  const organizer = asRecord(record.organizer)
  const emailAddress = asRecord(organizer.emailAddress)
  return Boolean(
    normalizeText(organizer.email) ||
    normalizeText(organizer.displayName) ||
    normalizeText(emailAddress.address) ||
    normalizeText(emailAddress.name)
  )
}

function isProviderReminderOnly(input: CalendarRealEventInput): boolean {
  if (input.sourceProvider === 'sara') return false

  const raw = asRecord(input.raw)
  const title = normalizeText(input.title)?.toLowerCase() || ''
  const eventType = normalizeText(raw.eventType)?.toLowerCase()
  const hasLinks = Boolean(
    input.linkedContactId ||
    input.linkedCompanyId ||
    input.linkedProjectId ||
    input.linkedHatId ||
    input.linkedEntityTypes?.length
  )

  if (
    hasLinks ||
    input.attendeeCount ||
    input.organizerPresent ||
    hasProviderOrganizer(input.raw)
  ) {
    return false
  }

  if (hasMeaningfulText(input.description) || hasMeaningfulText(input.location)) {
    return false
  }

  return eventType === 'reminder' || /^reminder:?$/.test(title)
}

function isDecorativeEmailAsset(input: EmailDerivedAssetInput): boolean {
  const filename = String(input.filename || '').toLowerCase()
  const contentId = String(input.contentId || '').toLowerCase()
  const mime = String(input.mime || '').toLowerCase()
  const isImage = mime.startsWith('image/')
  const haystack = `${filename} ${contentId}`

  if (!isImage) return false

  if (
    /\b(pixel|tracking|spacer|beacon|signature|sig|logo|icon|facebook|twitter|linkedin|instagram)\b/.test(
      haystack
    )
  ) {
    return true
  }

  return typeof input.sizeBytes === 'number' && input.sizeBytes > 0 && input.sizeBytes <= 8192
}

export function isRealCalendarEventForPreparedObjects(input: CalendarRealEventInput): boolean {
  if (isHolidayOrWeekNumberCalendar(input)) return false
  if (isProviderReminderOnly(input)) return false

  const linkedEntityTypes = new Set(input.linkedEntityTypes || [])
  const hasObjectLink = Boolean(
    input.linkedContactId ||
    input.linkedCompanyId ||
    input.linkedProjectId ||
    input.linkedHatId ||
    linkedEntityTypes.has('person') ||
    linkedEntityTypes.has('contact') ||
    linkedEntityTypes.has('company') ||
    linkedEntityTypes.has('project') ||
    linkedEntityTypes.has('hat')
  )

  return Boolean(
    input.sourceProvider === 'sara' ||
    (input.attendeeCount ?? 0) > 0 ||
    input.organizerPresent ||
    hasProviderOrganizer(input.raw) ||
    hasMeaningfulText(input.description) ||
    hasMeaningfulText(input.location) ||
    input.conference ||
    hasObjectLink
  )
}

export function getEmailRegistrationModeFromGate(input: {
  laneADecision: string | null
  importanceBand?: unknown
  urgencyBand?: unknown
}): PreparedEmailRegistrationMode {
  const decision = String(input.laneADecision || '')
  if (decision === 'drop' || decision === 'quarantine') return 'none'
  if (decision === 'keep_high' || decision === 'keep_normal') return 'full_enrichment_eligible'
  if (decision === 'keep_low') {
    return input.importanceBand === 'high' || input.urgencyBand === 'high'
      ? 'full_enrichment_eligible'
      : 'deterministic_only'
  }
  return 'none'
}

export function isReliableEmailDerivedAssetForPreparedObjects(
  input: EmailDerivedAssetInput
): boolean {
  if (input.noAiUsage || input.assetDeleted || input.attachmentDeleted) return false
  if (input.isInline || input.disposition === 'inline') return false
  if (input.assetStatus === 'failed' || input.assetStatus === 'deleted') return false
  if (input.damIngestStatus === 'failed' || input.damIngestStatus === 'skipped') return false
  return !isDecorativeEmailAsset(input)
}

export function isEmailDerivedAssetFullEnrichmentEligible(input: EmailDerivedAssetInput): boolean {
  return (
    isReliableEmailDerivedAssetForPreparedObjects(input) &&
    input.assetStatus === 'ready' &&
    input.damIngestStatus === 'ready'
  )
}

export class PreparedObjectRegistrationService {
  private readonly metadataService: PreparedObjectMetadataService

  constructor(private db: Kysely<Database> = getDatabase()) {
    this.metadataService = new PreparedObjectMetadataService(db)
  }

  /**
   * Materializes only cited email messages that are still readable by the persisted
   * requester of this Evidence Research run. This is a source-reference registration,
   * not an EmailGate decision: it deliberately creates no enrichment jobs and never
   * mutates an existing object_ref.
   */
  async registerEvidenceResearchFinalPackEmailRefs(input: {
    tenantId: string
    requesterUserId: string | null
    refs: string[]
  }): Promise<string | null> {
    const emailMessageIds = [
      ...new Set(
        input.refs.flatMap((ref) => {
          const prefix = 'email_message:'
          if (!ref.startsWith(prefix)) return []
          const id = ref.slice(prefix.length)
          return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)
            ? [id]
            : []
        })
      ),
    ]
    if (emailMessageIds.length === 0) return null
    // This identity comes from the server-persisted run owner, never from model refs
    // or a client payload. A headless run has no email registration authority.
    if (typeof input.requesterUserId !== 'string' || !input.requesterUserId.trim()) return null

    const scope = await resolveMailboxOwnerScope(this.db, {
      tenantId: input.tenantId,
      userId: input.requesterUserId,
    })
    if (!scope.readable) return scope.userId

    const messages = await (this.db as any)
      .selectFrom('email_message')
      .select([
        'id',
        'source_provider',
        'source_account_id',
        'source_object_id',
        'body_hash',
        'updated_at',
      ])
      .where('tenant_id', '=', input.tenantId)
      .where('id', 'in', emailMessageIds)
      .where('deleted_at', 'is', null)
      .where(mailboxOwnerPredicate(scope, 'email_message'))
      .where(emailMessageAiUsablePredicate('email_message'))
      // Recheck readable ownership in the same statement that selects registration data;
      // the scope lookup above alone can become stale if a mailbox is removed meanwhile.
      .where(
        sql<boolean>`EXISTS (
        SELECT 1
        FROM public.integration_account active_mailbox
        WHERE active_mailbox.tenant_id = email_message.tenant_id
          AND active_mailbox.id = email_message.source_account_id
          AND ${mailboxReadAccountPredicate('active_mailbox', scope.userId, false)}
      )`
      )
      .execute()

    for (const message of messages) {
      await this.metadataService.createObjectRefIfMissing({
        tenantId: input.tenantId,
        objectType: 'email_message',
        objectId: message.id,
        sourceKind: 'provider_synced',
        sourceProvider: message.source_provider,
        sourceExternalId: message.source_object_id,
        sourceAccountId: message.source_account_id,
        ownerUserId: scope.userId,
        sourcePayload: {
          source_provider: message.source_provider,
          source_account_id: message.source_account_id,
          source_object_id: message.source_object_id,
          body_hash: message.body_hash,
          updated_at: message.updated_at?.toISOString?.() ?? message.updated_at ?? null,
        },
        noAiUsage: false,
      })
    }

    return scope.userId
  }

  async registerTask(task: {
    id: string
    tenant_id: string
    title: string
    description: string | null
    status: string
    priority: string
    due_date: string | Date | null
    contact_id?: string | null
    person_id?: string | null
    company_id: string | null
    board_id?: string | null
    goal_id?: string | null
    project_id: string | null
    initiative_id: string | null
    hat_id: string | null
    assignee_user_profile_id: string | null
    assigned_agent_id: string | null
    created_by_agent_id?: string | null
    agent_loop_version?: string | null
    updated_at?: string | Date | null
    order_no?: string | null
    review_state?: string | null
    not_reviewed?: unknown
  }): Promise<void> {
    // A proposal in the inbox of a project is not work yet: it gets its object reference, but no
    // model reads it before a person has accepted it. Accepting it registers it again, dropping it
    // does not.
    const quiet = task.order_no != null &&
      (task.review_state === 'not_reviewed' || Boolean(task.not_reviewed) || task.status === 'cancelled')
    const register = quiet
      ? (input: RegisterObjectRefInput) => this.registerReferenceOnly(input)
      : (input: Parameters<typeof this.registerBestEffort>[0]) => this.registerBestEffort(input)
    await register({
      tenantId: task.tenant_id,
      objectType: 'task',
      objectId: task.id,
      sourceKind: task.created_by_agent_id ? 'agent_created' : 'user_created',
      activeHatId: task.hat_id,
      sourcePayload: {
        title: task.title,
        description: task.description,
        status: task.status,
        priority: task.priority,
        due_date: task.due_date ? new Date(task.due_date).toISOString() : null,
        contact_id: task.contact_id ?? task.person_id ?? null,
        company_id: task.company_id,
        board_id: task.board_id ?? null,
        goal_id: task.goal_id ?? null,
        project_id: task.project_id,
        initiative_id: task.initiative_id,
        hat_id: task.hat_id,
        assignee_user_profile_id: task.assignee_user_profile_id,
        assigned_agent_id: task.assigned_agent_id,
        agent_loop_version: task.agent_loop_version ?? null,
      },
      fullEnrichmentEligible: true,
      logContext: { source: 'task', objectId: task.id },
    })
  }

  /** The reference only: a Thema is a name in a tree, there is nothing to prepare in it. */
  async registerWorkTopic(topic: {
    id: string
    tenant_id: string
    name: string
    label: string | null
    description: string | null
    goal: string | null
  }): Promise<void> {
    await this.registerReferenceOnly({
      tenantId: topic.tenant_id,
      objectType: 'work_topic',
      objectId: topic.id,
      sourceKind: 'user_created',
      sourcePayload: {
        name: topic.name, label: topic.label, description: topic.description, goal: topic.goal,
      },
    })
  }

  /** The object reference without any preparation job: no model call and no queue entry. */
  private async registerReferenceOnly(input: RegisterObjectRefInput): Promise<void> {
    try {
      const { tenantId, objectType, objectId, sourceKind, activeHatId, sourcePayload } = input
      await this.metadataService.registerObjectRef({
        tenantId, objectType, objectId, sourceKind, activeHatId, sourcePayload,
      })
    } catch (error) {
      this.logRegistrationFailure({
        tenantId: input.tenantId, objectType: input.objectType, objectId: input.objectId,
        source: input.objectType, error,
      })
    }
  }

  async registerNoteById(tenantId: string, noteId: string): Promise<void> {
    const note = await this.db
      .selectFrom('notes')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('id', '=', noteId)
      .executeTakeFirst()

    if (!note || note.deleted_at) return

    const links = await this.db
      .selectFrom('note_links')
      .select(['entity_type', 'entity_id', 'link_type', 'confidence_score'])
      .where('tenant_id', '=', tenantId)
      .where('note_id', '=', noteId)
      .orderBy('entity_type', 'asc')
      .orderBy('entity_id', 'asc')
      .execute()

    await this.registerBestEffort({
      tenantId,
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
      },
      fullEnrichmentEligible: true,
      logContext: { source: 'note', objectId: note.id },
    })
  }

  async registerContactById(
    tenantId: string,
    contactId: string,
    options: ProducerRegistrationOptions = {}
  ): Promise<void> {
    try {
      const contact = await this.db
        .selectFrom('contact')
        .selectAll()
        .select(
          connectorContactAiVisibilityPredicate({
            tenantIdColumn: 'contact.tenant_id',
            contactIdColumn: 'contact.id',
          }).as('connector_source_ai_visible')
        )
        .where('tenant_id', '=', tenantId)
        .where('id', '=', contactId)
        .executeTakeFirst()

      if (!contact) return

      await this.registerBestEffort({
        tenantId,
        objectType: 'contact',
        objectId: contact.id,
        sourceKind: options.sourceKind ?? 'user_created',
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
        },
        // This affects prepared AI enrichment only. Keep object_ref.no_ai_usage
        // reserved for explicit object policy so source revocation does not leave a
        // permanent block after the linked source becomes usable again.
        fullEnrichmentEligible:
          (options.fullEnrichmentEligible ?? true) && contact.connector_source_ai_visible === true,
        logContext: { source: 'contact', objectId: contact.id },
      })
      const { AtomicUnitRelinkService } = await import('../atomic-units/AtomicUnitRelinkService')
      await new AtomicUnitRelinkService(this.db).enqueue(tenantId, { kind: 'contact', objectId: contactId })
    } catch (error) {
      this.logRegistrationFailure({
        tenantId,
        objectType: 'contact',
        objectId: contactId,
        source: 'contact',
        error,
      })
    }
  }

  async registerCompanyById(
    tenantId: string,
    companyId: string,
    options: ProducerRegistrationOptions = {}
  ): Promise<void> {
    try {
      const company = await this.db
        .selectFrom('company')
        .selectAll()
        .where('tenant_id', '=', tenantId)
        .where('id', '=', companyId)
        .executeTakeFirst()

      if (!company) return

      await this.registerBestEffort({
        tenantId,
        objectType: 'company',
        objectId: company.id,
        sourceKind: options.sourceKind ?? 'user_created',
        sourcePayload: {
          name: company.name,
          industry: company.industry,
          website: company.website,
          size: company.size,
          contacts: company.contacts ?? {},
          metadata: company.metadata ?? {},
        },
        fullEnrichmentEligible: options.fullEnrichmentEligible ?? true,
        logContext: { source: 'company', objectId: company.id },
      })
      const { AtomicUnitRelinkService } = await import('../atomic-units/AtomicUnitRelinkService')
      await new AtomicUnitRelinkService(this.db).enqueue(tenantId, { kind: 'company', objectId: companyId })
    } catch (error) {
      this.logRegistrationFailure({
        tenantId,
        objectType: 'company',
        objectId: companyId,
        source: 'company',
        error,
      })
    }
  }

  async registerInitiativeById(
    tenantId: string,
    initiativeId: string,
    options: ProducerRegistrationOptions = {}
  ): Promise<void> {
    try {
      const initiative = await this.db
        .selectFrom('initiative')
        .selectAll()
        .where('tenant_id', '=', tenantId)
        .where('id', '=', initiativeId)
        .executeTakeFirst()

      if (!initiative) return

      await this.registerBestEffort({
        tenantId,
        objectType: 'initiative',
        objectId: initiative.id,
        sourceKind: options.sourceKind ?? 'user_created',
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
          start_date: initiative.start_date,
          target_date: initiative.target_date,
          estimated_weeks: initiative.estimated_weeks,
          notes: initiative.notes,
          mission_title: initiative.mission_title,
          mission_statement: initiative.mission_statement,
          mission_success_criteria: initiative.mission_success_criteria,
          mission_support_mode: initiative.mission_support_mode,
          mission_energy_profile: initiative.mission_energy_profile,
          budget_planned: initiative.budget_planned,
          resource_alloc_pct: initiative.resource_alloc_pct,
          risk_level: initiative.risk_level,
          priority: initiative.priority,
        },
        fullEnrichmentEligible: options.fullEnrichmentEligible ?? true,
        logContext: { source: 'initiative', objectId: initiative.id },
      })
      const { AtomicUnitRelinkService } = await import('../atomic-units/AtomicUnitRelinkService')
      await new AtomicUnitRelinkService(this.db).enqueue(tenantId, { kind: 'initiative', objectId: initiativeId })
    } catch (error) {
      this.logRegistrationFailure({
        tenantId,
        objectType: 'initiative',
        objectId: initiativeId,
        source: 'initiative',
        error,
      })
    }
  }

  async registerInitiativeGoalById(
    tenantId: string,
    goalId: string,
    options: ProducerRegistrationOptions = {}
  ): Promise<void> {
    try {
      const goal = await this.db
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
          'current.current_value',
        ])
        .where('goal.tenant_id', '=', tenantId)
        .where('goal.id', '=', goalId)
        .executeTakeFirst()

      if (!goal) return

      await this.registerBestEffort({
        tenantId,
        objectType: 'initiative_goal',
        objectId: goal.id,
        sourceKind: options.sourceKind ?? 'user_created',
        activeHatId: goal.hat_id,
        sourcePayload: {
          hat_id: goal.hat_id,
          initiative_id: goal.initiative_id,
          title: goal.title,
          status: goal.status,
          priority: goal.priority,
          start_date: goal.start_date,
          end_date: goal.end_date,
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
        },
        fullEnrichmentEligible: options.fullEnrichmentEligible ?? true,
        logContext: { source: 'initiative_goal', objectId: goal.id },
      })
    } catch (error) {
      this.logRegistrationFailure({
        tenantId,
        objectType: 'initiative_goal',
        objectId: goalId,
        source: 'initiative_goal',
        error,
      })
    }
  }

  async registerInitiativeDeliverableById(
    tenantId: string,
    deliverableId: string,
    options: ProducerRegistrationOptions = {}
  ): Promise<void> {
    try {
      const deliverable = await this.db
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
          'initiative.hat_id as hat_id',
        ])
        .where('deliverable.tenant_id', '=', tenantId)
        .where('deliverable.id', '=', deliverableId)
        .executeTakeFirst()

      if (!deliverable) return

      const register = options.referenceOnly
        ? (input: RegisterObjectRefInput) => this.registerReferenceOnly(input)
        : (input: Parameters<typeof this.registerBestEffort>[0]) => this.registerBestEffort(input)
      await register({
        tenantId,
        objectType: 'initiative_deliverable',
        objectId: deliverable.id,
        sourceKind: options.sourceKind ?? 'user_created',
        activeHatId: deliverable.hat_id,
        sourcePayload: {
          initiative_id: deliverable.initiative_id,
          hat_id: deliverable.hat_id,
          title: deliverable.title,
          description: deliverable.description,
          status: deliverable.status,
          due_date: deliverable.due_date,
          owner_person_id: deliverable.owner_person_id,
          owner_agent_id: deliverable.owner_agent_id,
        },
        fullEnrichmentEligible: options.fullEnrichmentEligible ?? true,
        logContext: { source: 'initiative_deliverable', objectId: deliverable.id },
      })
    } catch (error) {
      this.logRegistrationFailure({
        tenantId,
        objectType: 'initiative_deliverable',
        objectId: deliverableId,
        source: 'initiative_deliverable',
        error,
      })
    }
  }

  async registerAIProposalById(
    tenantId: string,
    proposalId: string,
    options: ProducerRegistrationOptions = {}
  ): Promise<PreparedObjectRegistrationResult> {
    try {
      const proposal = await this.db
        .selectFrom('ai_proposal')
        .selectAll()
        .where('tenant_id', '=', tenantId)
        .where('id', '=', proposalId)
        .executeTakeFirst()

      if (!proposal) {
        return this.registrationFailure(
          {
            tenantId,
            objectType: 'ai_proposal',
            objectId: proposalId,
            stage: 'source_lookup',
            objectRefId: null,
            retryable: false,
            message: 'The proposal source row was not found for prepared-object registration.',
          },
          null
        )
      }

      return this.registerWithResult({
        tenantId,
        objectType: 'ai_proposal',
        objectId: proposal.id,
        sourceKind: options.sourceKind ?? 'agent_created',
        activeHatId: proposal.hat_id,
        sourcePayload: {
          interaction_id: proposal.interaction_id,
          agent_id: proposal.agent_id,
          contact_id: (proposal as any).contact_id ?? (proposal as any).person_id ?? null,
          project_id: proposal.project_id,
          hat_id: proposal.hat_id,
          type: proposal.type,
          status: proposal.status,
          title: proposal.title,
          summary: proposal.summary,
          final_text_present: hasMeaningfulText(proposal.final_text),
          actions_hash: stableDigest(proposal.actions ?? []),
          plan_hash: stableDigest(proposal.plan ?? {}),
          source_automation_run_id: proposal.source_automation_run_id,
          auto_execute: proposal.auto_execute,
          was_edited: proposal.was_edited,
          feedback_notes_present: hasMeaningfulText(proposal.feedback_notes),
        },
        fullEnrichmentEligible: options.fullEnrichmentEligible ?? true,
        logContext: { source: 'ai_proposal', objectId: proposal.id },
      })
    } catch (error) {
      return this.registrationFailure(
        {
          tenantId,
          objectType: 'ai_proposal',
          objectId: proposalId,
          stage: 'source_lookup',
          objectRefId: null,
          retryable: true,
          message: 'Prepared-object registration could not read the proposal source row.',
        },
        error
      )
    }
  }

  async registerAgentTodoById(
    tenantId: string,
    todoId: string,
    options: ProducerRegistrationOptions = {}
  ): Promise<void> {
    try {
      const todo = await this.db
        .selectFrom('agent_todos as todo')
        .innerJoin('agent_runs as run', 'run.id', 'todo.run_id')
        .select([
          'todo.id',
          'todo.run_id',
          'todo.description',
          'todo.status',
          'todo.dependency_ids',
          'todo.assigned_agent_id',
          'run.tenant_id',
          'run.created_by',
          'run.hat_id',
        ])
        .where('run.tenant_id', '=', tenantId)
        .where('todo.id', '=', todoId)
        .executeTakeFirst()

      if (!todo) return

      await this.registerBestEffort({
        tenantId,
        objectType: 'agent_todo',
        objectId: todo.id,
        sourceKind: options.sourceKind ?? 'agent_created',
        ownerUserId: todo.created_by,
        activeHatId: todo.hat_id,
        sourcePayload: {
          run_id: todo.run_id,
          description: todo.description,
          status: todo.status,
          dependency_ids: todo.dependency_ids ?? [],
          assigned_agent_id: todo.assigned_agent_id,
        },
        fullEnrichmentEligible: options.fullEnrichmentEligible ?? true,
        logContext: { source: 'agent_todo', objectId: todo.id },
      })
    } catch (error) {
      this.logRegistrationFailure({
        tenantId,
        objectType: 'agent_todo',
        objectId: todoId,
        source: 'agent_todo',
        error,
      })
    }
  }

  async registerCalendarEventById(tenantId: string, eventId: string): Promise<void> {
    const event = await this.db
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
        'ce.deleted_at',
        'ce.updated_at',
        'ec.name as calendar_name',
        'ec.source_container_id as calendar_source_container_id',
      ])
      .where('ce.tenant_id', '=', tenantId)
      .where('ce.id', '=', eventId)
      .executeTakeFirst()

    if (!event) return
    if (event.deleted_at) {
      await new CalendarPreparedSemanticsService(this.db).removePreparedBriefForEvent(
        tenantId,
        event.user_id,
        eventId
      )
      return
    }

    const attendeeStats = await this.db
      .selectFrom('calendar_attendee')
      .select(({ fn }) => [
        fn.countAll<number>().as('attendee_count'),
        sql<number>`count(*) filter (where is_organizer = true)`.as('organizer_count'),
      ])
      .where('calendar_event_id', '=', eventId)
      .executeTakeFirst()

    const sourceLinks = await this.db
      .selectFrom('source_entity_link')
      .select(['entity_type'])
      .where('tenant_id', '=', tenantId)
      .where('source_type', '=', 'calendar_event')
      .where('source_id', '=', eventId)
      .execute()

    const rawUi = asRecord(asRecord(event.raw).ui)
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

    const brief = await this.db
      .selectFrom('prepared_schedule_brief')
      .select('calendar_event_id')
      .where('tenant_id', '=', tenantId)
      .where('user_id', '=', event.user_id)
      .where('calendar_event_id', '=', eventId)
      .executeTakeFirst()

    await this.registerBestEffort({
      tenantId,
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
        start_time: event.start_time?.toISOString?.() ?? event.start_time ?? null,
        end_time: event.end_time?.toISOString?.() ?? event.end_time ?? null,
        start_date: event.start_date,
        end_date: event.end_date,
        description_present: hasMeaningfulText(event.description),
        location_present: hasMeaningfulText(event.location),
        conference_present: Boolean(event.conference),
        attendee_count: attendeeCount,
        organizer_present: organizerPresent || hasProviderOrganizer(event.raw),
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
      fullEnrichmentEligible: realEvent,
      deterministicRefreshKey:
        brief || (!event.start_time && !event.start_date)
          ? undefined
          : `calendar-brief:${event.updated_at.toISOString()}`,
      logContext: { source: 'calendar_event', objectId: event.id },
    })
  }

  async registerEmailGateObjectsFromDecision(input: EmailGateRegistrationInput): Promise<void> {
    const { findRegistrationMessage, readGateRegistrationVerdict } = await import('../../db/repositories/emailMessage')
    const message = await findRegistrationMessage(this.db, input.tenantId, input.messageId)

    if (!message || message.deleted_at || (input.ownerUserId && message.user_id !== input.ownerUserId)) return

    const laneD = input.laneD || {}
    const current = await readGateRegistrationVerdict({ tenantId: input.tenantId, trx: this.db }, {
      userId: message.user_id,
      messageId: message.id,
    })
    if (input.ownerUserId && !current) return
    const verdict = current?.verdict ?? null
    const effectiveImportanceBand = verdict?.importance_override ?? laneD.importance_band
    const mode = getEmailRegistrationModeFromGate({
      laneADecision: input.laneADecision,
      importanceBand: effectiveImportanceBand,
      urgencyBand: laneD.urgency_band,
    })

    if (mode === 'none') return

    const fullEnrichmentEligible = mode === 'full_enrichment_eligible'
    const activeHatId = normalizeText(laneD.final_hat_id)

    await this.registerBestEffort({
      tenantId: input.tenantId,
      workspaceId: null,
      objectType: 'email_message',
      objectId: message.id,
      sourceKind: 'provider_synced',
      sourceProvider: message.source_provider,
      sourceExternalId: message.source_object_id,
      sourceAccountId: message.source_account_id,
      ownerUserId: message.user_id,
      activeHatId,
      sourcePayload: {
        thread_id: message.thread_id,
        subject: message.subject,
        snippet: message.snippet,
        body_hash: message.body_hash,
        from_email_norm: message.from_email_norm,
        to_emails_norm: message.to_emails_norm,
        direction: message.direction,
        received_at: message.received_at?.toISOString?.() ?? message.received_at ?? null,
        sent_at: message.sent_at?.toISOString?.() ?? message.sent_at ?? null,
        has_attachments: message.has_attachments,
        lane_a_decision: input.laneADecision,
        ...(verdict?.kind || verdict?.is_inquiry != null ? { mail_verdict: {
          kind: verdict.kind,
          deal_direction: verdict.deal_direction,
          is_inquiry: verdict.is_inquiry,
          inquiry_confidence: verdict.inquiry_confidence,
        } } : {}),
        lane_d_importance_band: laneD.importance_band ?? null,
        lane_d_urgency_band: laneD.urgency_band ?? null,
        lane_d_takeover_status: laneD.takeover_status ?? null,
      },
      fullEnrichmentEligible,
      logContext: { source: 'email_message', objectId: message.id },
    })

    if (message.thread_id) {
      const identity = await this.readEmailThreadIdentity(input.tenantId, message.thread_id, input.laneADecision, laneD, activeHatId)
      if (identity) await this.registerBestEffort({ ...identity, fullEnrichmentEligible,
        logContext: { source: 'email_thread', objectId: message.thread_id } })
    }
  }

  /** Identity only; assessment preparation may include finalized refused mail, never thread extraction. */
  async ensureEmailThreadIdentityForMessage(
    tenantId: string, messageId: string, purpose: 'knowledge' | 'assessment' = 'knowledge'
  ): Promise<boolean> {
    if (!this.db.isTransaction) return this.db.transaction().setIsolationLevel('serializable').execute(
      tx => new PreparedObjectRegistrationService(tx).ensureEmailThreadIdentityForMessage(tenantId, messageId, purpose))
    const { findRegistrationThreadMessage } = await import('../../db/repositories/emailMessage')
    const message = await findRegistrationThreadMessage(this.db, tenantId, messageId)
    if (!message?.thread_id) return false
    const mailRef = await this.db.selectFrom('object_ref').select('id').where('tenant_id', '=', tenantId)
      .where('object_type', '=', 'email_message').where('object_id', '=', messageId)
      .where('deleted_at', 'is', null).where('no_ai_usage', '=', false).executeTakeFirst()
    if (!mailRef) return false
    const existing = await this.db.selectFrom('object_ref').select(['no_ai_usage', 'deleted_at'])
      .where('tenant_id', '=', tenantId).where('object_type', '=', 'email_thread')
      .where('object_id', '=', message.thread_id).forUpdate().executeTakeFirst()
    if (existing) return !existing.no_ai_usage && !existing.deleted_at
    const { KyselyEmailInboundGateVerdictReader } = await import('../atomic-units/EmailInboundGateVerdictReader')
    const verdict = await new KyselyEmailInboundGateVerdictReader(this.db).read({ tenantId, messageId })
    const assessmentFinal = purpose === 'assessment' &&
      (verdict === 'drop' || verdict === 'quarantine' || verdict === 'review_fallback' || verdict === 'bulk')
    if (verdict !== 'keep' && verdict !== 'not_applicable' && !assessmentFinal) return false
    const identity = await this.readEmailThreadIdentity(tenantId, message.thread_id, null, {}, null)
    if (!identity) return false
    await this.metadataService.registerObjectRef(identity)
    return true
  }

  private async readEmailThreadIdentity(tenantId: string, threadId: string,
    laneADecision: string | null, laneD: Record<string, unknown>, activeHatId: string | null
  ): Promise<RegisterObjectRefInput | null> {
    const thread = await this.db
      .selectFrom('email_thread')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('id', '=', threadId)
      .executeTakeFirst()

    if (!thread || thread.deleted_at) return null

    return {
      tenantId,
      workspaceId: null,
      objectType: 'email_thread',
      objectId: thread.id,
      sourceKind: 'provider_synced',
      sourceProvider: thread.source_provider,
      sourceExternalId: thread.source_object_id,
      sourceAccountId: thread.source_account_id,
      ownerUserId: thread.user_id,
      activeHatId,
      sourcePayload: {
        subject_norm: thread.subject_norm,
        subject_canonical: thread.subject_canonical,
        first_message_id: thread.first_message_id,
        last_message_id: thread.last_message_id,
        last_message_at: thread.last_message_at?.toISOString?.() ?? thread.last_message_at ?? null,
        thread_kind: thread.thread_kind,
        message_count: thread.message_count,
        inbound_count: thread.inbound_count,
        outbound_count: thread.outbound_count,
        participant_count: thread.participant_count,
        primary_counterparty_domain: thread.primary_counterparty_domain,
        waiting_on: thread.waiting_on,
        thread_state: thread.thread_state,
        lane_a_decision: laneADecision,
        lane_d_importance_band: laneD.importance_band ?? null,
        lane_d_urgency_band: laneD.urgency_band ?? null,
      },
    }
  }

  async registerEmailDerivedAssetById(tenantId: string, assetId: string): Promise<void> {
    const row = await this.db
      .selectFrom('assets as a')
      .where('a.work_capture_id', 'is', null)
      .innerJoin('email_attachment as ea', (join) =>
        join.onRef('ea.asset_id', '=', 'a.id').onRef('ea.tenant_id', '=', 'a.tenant_id')
      )
      .leftJoin('email_message as em', (join) =>
        join.onRef('em.id', '=', 'ea.email_message_id').onRef('em.tenant_id', '=', 'ea.tenant_id')
      )
      .select([
        'a.id',
        'a.tenant_id',
        'a.owner_id',
        'a.title',
        'a.original_filename',
        'a.mime',
        'a.size_bytes',
        'a.current_version',
        'a.status',
        'a.no_ai_usage',
        'a.deleted_at as asset_deleted_at',
        'ea.id as email_attachment_id',
        'ea.email_message_id',
        'ea.source_provider',
        'ea.source_account_id',
        'ea.source_object_id',
        'ea.filename as attachment_filename',
        'ea.mime_type as attachment_mime',
        'ea.size_bytes as attachment_size_bytes',
        'ea.is_inline',
        'ea.content_id',
        'ea.disposition',
        'ea.dam_ingest_status',
        'ea.deleted_at as attachment_deleted_at',
        'em.thread_id',
      ])
      .where('a.tenant_id', '=', tenantId)
      .where('a.id', '=', assetId)
      .orderBy('ea.updated_at', 'desc')
      .limit(1)
      .executeTakeFirst()

    if (!row) return

    const reliabilityInput: EmailDerivedAssetInput = {
      filename: row.attachment_filename || row.original_filename,
      mime: row.attachment_mime || row.mime,
      sizeBytes: Number(row.attachment_size_bytes ?? row.size_bytes ?? 0) || null,
      contentId: row.content_id,
      isInline: row.is_inline,
      disposition: row.disposition,
      assetStatus: row.status,
      damIngestStatus: row.dam_ingest_status,
      noAiUsage: row.no_ai_usage,
      assetDeleted: Boolean(row.asset_deleted_at),
      attachmentDeleted: Boolean(row.attachment_deleted_at),
    }

    if (!isReliableEmailDerivedAssetForPreparedObjects(reliabilityInput)) return

    await this.registerBestEffort({
      tenantId,
      objectType: 'asset',
      objectId: row.id,
      sourceKind: 'provider_synced',
      sourceProvider: row.source_provider,
      sourceExternalId: row.source_object_id,
      sourceAccountId: row.source_account_id,
      ownerUserId: row.owner_id,
      sourcePayload: {
        title: row.title,
        original_filename: row.original_filename,
        mime: row.mime,
        size_bytes: Number(row.size_bytes ?? row.attachment_size_bytes ?? 0) || null,
        current_version: row.current_version,
        email_attachment_id: row.email_attachment_id,
        email_message_id: row.email_message_id,
        email_thread_id: row.thread_id,
        source_provider: row.source_provider,
        source_account_id: row.source_account_id,
      },
      fullEnrichmentEligible: isEmailDerivedAssetFullEnrichmentEligible(reliabilityInput),
      logContext: { source: 'email_derived_asset', objectId: row.id },
    })
  }

  async registerAssetById(tenantId: string, assetId: string): Promise<void> {
    const emailAttachment = await this.db
      .selectFrom('email_attachment')
      .select('id')
      .where('tenant_id', '=', tenantId)
      .where('asset_id', '=', assetId)
      .where('deleted_at', 'is', null)
      .orderBy('updated_at', 'desc')
      .limit(1)
      .executeTakeFirst()

    if (emailAttachment) {
      await this.registerEmailDerivedAssetById(tenantId, assetId)
      return
    }

    const row = await this.db
      .selectFrom('assets as a')
      .where('a.work_capture_id', 'is', null)
      .leftJoin('asset_versions as av', (join) =>
        join
          .onRef('av.asset_id', '=', 'a.id')
          .onRef('av.version_number', '=', 'a.current_version')
          .on('av.deleted_at', 'is', null)
      )
      .leftJoin('asset_sources as source', 'source.asset_id', 'a.id')
      .select([
        'a.id',
        'a.tenant_id',
        'a.owner_id',
        'a.title',
        'a.original_filename',
        'a.mime',
        'a.size_bytes',
        'a.current_version',
        'a.status',
        'a.no_ai_usage',
        'a.deleted_at',
        'av.id as current_asset_version_id',
        'av.filename as current_filename',
        'av.mime as current_mime',
        'av.size_bytes as current_size_bytes',
        'av.checksum as current_checksum',
        'av.status as current_version_status',
        'source.source_provider',
        'source.source_account_id',
        'source.source_object_id',
        'source.source_parent_type',
        'source.source_parent_id',
      ])
      .where('a.tenant_id', '=', tenantId)
      .where('a.id', '=', assetId)
      .where('a.deleted_at', 'is', null)
      .orderBy('source.created_at', 'desc')
      .limit(1)
      .executeTakeFirst()

    if (!row) return

    const mime = normalizeText(row.current_mime) || row.mime
    const documentLike = isDocumentLikeMime(mime)
    const sourceProvider = normalizeText(row.source_provider)
    const sourceKind =
      sourceProvider && sourceProvider !== 'sara' ? 'provider_synced' : 'user_created'
    const readyEnough = ['uploaded', 'processing', 'ready'].includes(String(row.status || ''))

    await this.registerBestEffort({
      tenantId,
      objectType: 'asset',
      objectId: row.id,
      sourceKind,
      sourceProvider: sourceProvider,
      sourceExternalId: normalizeText(row.source_object_id),
      sourceAccountId: normalizeText(row.source_account_id),
      ownerUserId: row.owner_id,
      noAiUsage: row.no_ai_usage,
      sourcePayload: {
        title: row.title,
        original_filename: row.original_filename,
        filename: row.current_filename,
        mime,
        size_bytes: Number(row.current_size_bytes ?? row.size_bytes ?? 0) || null,
        current_version: row.current_version,
        current_asset_version_id: row.current_asset_version_id,
        current_checksum: row.current_checksum,
        source_provider: sourceProvider,
        source_account_id: row.source_account_id,
        source_object_id: row.source_object_id,
        source_parent_type: row.source_parent_type,
        source_parent_id: row.source_parent_id,
        document_like: documentLike,
      },
      fullEnrichmentEligible: documentLike && readyEnough && !row.no_ai_usage,
      logContext: { source: 'asset', objectId: row.id },
    })
  }

  private async registerBestEffort(
    input: RegisterObjectRefInput & {
      objectType: PreparedObjectType
      fullEnrichmentEligible: boolean
      logContext: Record<string, unknown>
      deterministicRefreshKey?: string
    }
  ): Promise<void> {
    await this.registerWithResult(input)
  }

  private async registerWithResult(
    input: RegisterObjectRefInput & {
      objectType: PreparedObjectType
      fullEnrichmentEligible: boolean
      logContext: Record<string, unknown>
      deterministicRefreshKey?: string
    }
  ): Promise<PreparedObjectRegistrationResult> {
    let stage: PreparedObjectRegistrationStage = 'object_ref_registration'
    let objectRefId: string | null = null
    try {
      const objectRef = await this.metadataService.registerObjectRef(input)
      objectRefId = objectRef.id

      stage = 'stale_candidate_invalidation'
      await new MemoryFirewallService(this.db).invalidateStaleCandidates(
        input.tenantId,
        objectRef.id
      )

      stage = 'deterministic_enrichment_enqueue'
      await this.metadataService.enqueueObjectEnrichment({
        tenantId: input.tenantId,
        objectRefId: objectRef.id,
        recipeKey: DETERMINISTIC_RECIPE_KEY,
        jobKind: 'incremental',
        priority: input.fullEnrichmentEligible ? 60 : 120,
        fullEnrichmentEligible: input.fullEnrichmentEligible,
        ...(input.deterministicRefreshKey
          ? {
              forceRefresh: true,
              refreshKey: input.deterministicRefreshKey,
            }
          : {}),
      })

      if (input.fullEnrichmentEligible) {
        stage = 'agentic_enrichment_enqueue'
        await this.metadataService.enqueueObjectEnrichment({
          tenantId: input.tenantId,
          objectRefId: objectRef.id,
          recipeKey: AGENTIC_RECIPE_KEY,
          jobKind: 'incremental',
          priority: 80,
        })
      }

      return {
        schema: PREPARED_OBJECT_REGISTRATION_RESULT_SCHEMA,
        status: 'registered',
        tenantId: input.tenantId,
        objectType: input.objectType,
        objectId: input.objectId,
        objectRefId: objectRef.id,
      }
    } catch (error) {
      return this.registrationFailure(
        {
          tenantId: input.tenantId,
          objectType: input.objectType,
          objectId: input.objectId,
          stage,
          objectRefId,
          retryable: true,
          message: 'Prepared-object registration or enrichment scheduling failed.',
        },
        error,
        input.logContext
      )
    }
  }

  private registrationFailure(
    failure: Omit<PreparedObjectRegistrationFailure, 'code'>,
    error: unknown,
    logContext: Record<string, unknown> = {}
  ): PreparedObjectRegistrationResult {
    const result: PreparedObjectRegistrationResult = {
      schema: PREPARED_OBJECT_REGISTRATION_RESULT_SCHEMA,
      status: 'failed',
      failure: {
        code:
          failure.stage === 'source_lookup' && !failure.retryable
            ? 'PREPARED_OBJECT_SOURCE_NOT_FOUND'
            : 'PREPARED_OBJECT_REGISTRATION_FAILED',
        ...failure,
      },
    }
    this.logRegistrationFailure({ ...logContext, ...result.failure, error })
    return result
  }

  private logRegistrationFailure(context: Record<string, unknown>): void {
    console.error('[PreparedObjectRegistrationService] Registration failed', context)
  }
}

export const preparedObjectRegistrationService = new PreparedObjectRegistrationService()
