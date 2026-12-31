import { companySetupSessionStatusSql as SETUP_SESSION_STATUS_SQL } from '../db/repositories/agentSession'
import * as agentSessionRepository from '../db/repositories/agentSession'
import { createHash } from 'node:crypto'
import type { Kysely, Transaction } from 'kysely'
import { sql } from 'kysely'
import type { Database } from '../config/database'
import { env } from '../config/env'
import { getDatabase } from '../config/database'
import { CompanyService, companyService } from './CompanyService'
import { assetService, type AssetService } from './AssetService'
import {
  companyProfileService,
  processCompanyLogoImage,
  type CompanyProfileFinding,
  type CompanyProfileService,
} from './CompanyProfileService'
import { noteService, type NoteService } from './NoteService'
import { ContactCommunicationReadService } from './contacts/communication/ContactCommunicationReadService'
import { workerScopeRequest } from './contacts/attention/WaitingAssessorService'
import {
  PRIVATE_MAIL_ATTACHMENT_VISIBILITY,
  resolvePreparedObjectMailboxAccess,
} from './prepared-metadata/PreparedObjectReadService'
import { EmailRetrievalGatewayService } from './retrieval/EmailRetrievalGatewayService'
import { TaskService, type TaskResult } from './TaskService'
import {
  webPageReadService,
  WEB_BINARY_IMAGE_MAX_BYTES,
  type WebPageReadService,
} from './WebPageReadService'
import { auditLogService } from './logging/AuditLogService'
import { resolveMutationContext, type RequestActorContext } from './logging/types'
import { OperationError } from '../utils/errors'
import {
  companySetupSettingsService,
  type CompanySetupEffectiveSettings,
  type CompanySetupSettingsService,
} from './CompanySetupSettingsService'

const SETUP_SCHEMA = 'company_setup_run.v1'
const FIELD_SUGGESTION_SCHEMA = 'company_field_suggestion.v1'
const ROUTING_KEY = 'research'
const APPLY_FINDINGS_TOOL = 'company_setup_apply_findings'
const SCALAR_SETUP_FIELDS = ['name', 'website', 'industry', 'size'] as const
const STRUCTURED_SETUP_FIELDS = ['address', 'phone', 'logo'] as const
const SETUP_FIELDS = [...SCALAR_SETUP_FIELDS, ...STRUCTURED_SETUP_FIELDS] as const

function communicationCursorSecret(): Buffer {
  const material =
    process.env.CONTACTS_CURSOR_SECRET ||
    env.JWT_SECRET ||
    env.SUPABASE_JWT_SECRET ||
    env.SUPABASE_SERVICE_ROLE_KEY
  if (!material) throw new Error('Communication cursor signing secret is required')
  return createHash('sha256').update(material).digest()
}

export type CompanySetupField = (typeof SETUP_FIELDS)[number]
type ScalarCompanySetupField = (typeof SCALAR_SETUP_FIELDS)[number]
type StructuredCompanySetupField = (typeof STRUCTURED_SETUP_FIELDS)[number]
export type CompanySetupLookback = '3_months' | '6_months' | '12_months' | 'all' | 'custom'
export type CompanySetupRunState = 'queued' | 'running' | 'completed' | 'failed'
export type CompanySetupSource = 'web' | 'email' | 'asset' | 'note'
export type CompanySetupCoverageQuality = 'complete' | 'partial' | 'unknown'
export type CompanySetupFailureCode =
  | 'COMPANY_SETUP_CANCELLED'
  | 'COMPANY_SETUP_AGENT_FAILED'
  | 'COMPANY_SETUP_NO_FINAL_SUBMISSION'
  | 'COMPANY_SETUP_STALLED'
  | 'COMPANY_SETUP_FAILED'

/** German sentence per failure code, for the notification to the person who started the run. */
const FAILURE_SENTENCE_DE: Record<CompanySetupFailureCode, string> = {
  COMPANY_SETUP_CANCELLED: 'Das Einlesen wurde abgebrochen.',
  COMPANY_SETUP_AGENT_FAILED: 'Das Einlesen ist fehlgeschlagen.',
  COMPANY_SETUP_NO_FINAL_SUBMISSION: 'Das Einlesen wurde beendet, ohne ein Ergebnis abzugeben.',
  COMPANY_SETUP_STALLED:
    'Das Einlesen wurde beendet, ohne dass die KI ein Ergebnis abgegeben hat. Bitte erneut starten.',
  COMPANY_SETUP_FAILED: 'Das Einlesen ist fehlgeschlagen.',
}

/**
 * One field Setup wrote directly into an empty Company field. Setup never overwrites directly, so
 * the previous value is always "empty" and undo means emptying the field again. `value` is what
 * was written (scalar fields: the exact stored text, which undo compares against); address, phone
 * and logo carry the created entity and the fingerprint of the state Setup left.
 */
interface SetupFilledField {
  field: CompanySetupField
  value: string
  source: CompanySetupSourceRef
  entity_id: string | null
  current_fingerprint: string | null
  applied_at: string
  undone_at: string | null
}

export interface CompanySetupTrustedPageReceipt {
  source: CompanySetupSource
  input_cursor: string | null
  page_item_count: number
  known_total: number | null
  next_cursor: string | null
  has_more: boolean
  coverage_quality: CompanySetupCoverageQuality
  reason_codes: string[]
  observed_source_refs?: Array<{ id?: string | null; url?: string | null }>
  email_contact_id?: string | null
}

export interface CompanySetupTrustedSourcePosition {
  source: CompanySetupSource
  company_id: string
  creator_user_id: string
  lookback_start: string | null
  input_cursor: string | null
  email_contact_id: string | null
}

export interface CompanySetupSourceRef {
  kind: 'web' | 'email' | 'asset' | 'note'
  id?: string | null
  url?: string | null
  label?: string | null
}

export type CompanySetupFinding =
  | {
      field: ScalarCompanySetupField
      proposedValue: string
      observedCurrentValue: string | null
      confidenceScore: number
      source: CompanySetupSourceRef
    }
  | {
      field: 'address'
      proposedValue: Extract<CompanyProfileFinding, { field: 'address' }>['proposed_value']
      observedCurrentFingerprint: string | null
      confidenceScore: number
      source: CompanySetupSourceRef
    }
  | {
      field: 'phone'
      proposedValue: Extract<CompanyProfileFinding, { field: 'phone' }>['proposed_value']
      observedCurrentFingerprint: string | null
      confidenceScore: number
      source: CompanySetupSourceRef
    }
  | {
      field: 'logo'
      proposedValue: { sourceUrl: string }
      observedCurrentAssetId: string | null
      confidenceScore: number
      source: CompanySetupSourceRef
    }

interface SetupMetadata {
  schema: typeof SETUP_SCHEMA
  company_id: string
  started_by_user_id: string
  lookback: { kind: CompanySetupLookback; start_date: string | null }
  selected_sources: CompanySetupSource[]
  settings_revision: number
  instruction: string
  sources: CompanySetupEffectiveSettings['sources']
  writes: CompanySetupEffectiveSettings['writes']
}

interface SetupContent {
  state: CompanySetupRunState
  filled_field_keys: CompanySetupField[]
  filled_fields: SetupFilledField[]
  applied_profile_findings: Array<{
    field: StructuredCompanySetupField
    source: CompanySetupSourceRef
    entity_id: string | null
    current_fingerprint: string | null
    applied_at: string
  }>
  source_progress: Record<CompanySetupSource, SetupSourceProgress>
  failure_reason: string | null
  /** Set by the cancel endpoint before the Task is stopped, so the canceller is not notified. */
  cancelled_by_user_id: string | null
  /**
   * Set when a derived failure was made durable (a stalled run that was stopped by the server).
   * The Task is cancelled then, and without this the run would read as "cancelled by a person".
   */
  settled_failure_code: CompanySetupFailureCode | null
  updated_at: string
}

interface SetupEmailContactProgress {
  contact_id: string
  processed: number
  total: number | null
  cursor: string | null
  complete: boolean
  terminal: boolean
  coverage_quality: CompanySetupCoverageQuality
  reason_codes: string[]
}

interface SetupSourceProgress {
  trusted_observation_count: number
  processed: number
  total: number | null
  cursor: string | null
  complete: boolean
  terminal: boolean
  coverage_quality: CompanySetupCoverageQuality
  reason_codes: string[]
  observed_source_refs: Array<{ id: string | null; url: string | null }>
  contact_index?: number
  contacts?: SetupEmailContactProgress[]
}

interface SetupRunRow {
  task_id: string
  task_status: string
  company_id: string | null
  assigned_agent_id: string | null
  created_by_user_profile_id: string | null
  creator_user_id: string | null
  result_id: string
  result_status: string
  metadata_json: unknown
  content_json: unknown
  result_updated_at: Date
  task_created_at: Date
  agent_session_status?: string | null
  result_run_id?: string | null
  task_control_state?: string | null
}

interface SuggestionPayloadBase {
  schema: typeof FIELD_SUGGESTION_SCHEMA
  source: CompanySetupSourceRef
  lookback_start: string | null
  setup_task_id: string
  decision_user_id?: string
}

type SuggestionPayload = SuggestionPayloadBase &
  (
    | {
        field: ScalarCompanySetupField
        current_value: string | null
        proposed_value: string
      }
    | {
        field: 'address'
        current_fingerprint: string | null
        current_display: string | null
        proposed_value: Extract<CompanyProfileFinding, { field: 'address' }>['proposed_value']
      }
    | {
        field: 'phone'
        current_fingerprint: string | null
        current_display: string | null
        proposed_value: Extract<CompanyProfileFinding, { field: 'phone' }>['proposed_value']
      }
    | {
        field: 'logo'
        current_asset_id: string | null
        current_display: string | null
        proposed_value: { source_url: string }
      }
  )

/**
 * Status of the Task session that carries a Setup run, as the run reads it.
 *
 * A Setup run stays `running` until the agent sends its final submission. When the agent ends its
 * turn without one, the Task close gate refuses to finish the Task and the session yields with no
 * recheck, no run in progress, no open question and no queued event: nothing will call it again. Measured on
 * Demo 2026-10-08, such a run showed "running" indefinitely. That session state is reported here as
 * `stalled`, which the run shows as failed with a reason and which no longer blocks a new start.
 * If the session is woken after all and submits, the stored `completed` state wins again.
 */
const SETUP_SESSION_STALLED = 'stalled'
/**
 * How long a parked session must have been untouched before the run counts as stalled.
 * Measured on Demo 2026-10-08, twice: the heartbeat dispatches one more run 2:40 and 3:51 minutes
 * after a first run that changed the Task's result, and the second of those completed the run.
 * Without this wait the run was declared failed (and the starter notified) four minutes before it
 * finished successfully.
 */
export { companySetupSessionStatusSql as SETUP_SESSION_STATUS_SQL } from '../db/repositories/agentSession'

export class CompanySetupService {
  private communicationReader: Pick<ContactCommunicationReadService, 'read'> | null

  constructor(
    private readonly db: Kysely<Database> = getDatabase(),
    private readonly tasks = new TaskService(db),
    private readonly companies: CompanyService = companyService,
    private readonly assets: Pick<
      AssetService,
      'getById' | 'getAuthorizedMailAttachmentOccurrence' | 'initUpload' | 'finalizeUpload'
    > = assetService,
    private readonly notes: Pick<NoteService, 'getById'> = noteService,
    communications: Pick<ContactCommunicationReadService, 'read'> | null = null,
    private readonly emailGateway: Pick<
      EmailRetrievalGatewayService,
      'readMessageEvidenceBacking'
    > = new EmailRetrievalGatewayService(db),
    private readonly profiles: Pick<
      CompanyProfileService,
      'get' | 'applySetupFindingWithinTransaction' | 'bindLogoWithinTransaction'
    > = companyProfileService,
    private readonly webReader: Pick<WebPageReadService, 'readBinaryImage'> = webPageReadService,
    private readonly uploadFetch: typeof fetch = fetch,
    private readonly setupSettings: Pick<
      CompanySetupSettingsService,
      'getEffective'
    > = companySetupSettingsService
  ) {
    this.communicationReader = communications
  }

  async start(
    tenantId: string,
    companyId: string,
    userId: string,
    lookback: { kind: CompanySetupLookback; startDate?: string | null },
    actorContext: RequestActorContext
  ) {
    if (actorContext.actorType !== 'user' || actorContext.actorId !== userId) {
      throw new OperationError('Company Setup requires the authenticated user', 'FORBIDDEN', 403)
    }
    const normalizedLookback = this.normalizeLookback(lookback)
    const effectiveSettings = await this.setupSettings.getEffective(tenantId)
    // Slice 1 executes website research only. The complete source configuration is snapshotted
    // for the settings contract, but email, attachments/files and notes remain future consumers.
    const selectedSources: CompanySetupSource[] = effectiveSettings.sources.website ? ['web'] : []
    if (selectedSources.length === 0) {
      throw new OperationError(
        'Company Setup requires at least one enabled source',
        'VALIDATION_ERROR',
        400
      )
    }
    const created = await this.db.transaction().execute(async (trx) => {
      const company = await trx
        .selectFrom('company')
        .select(['id', 'name'])
        .where('tenant_id', '=', tenantId)
        .where('id', '=', companyId)
        .where('deleted_at', 'is', null)
        .forUpdate()
        .executeTakeFirst()
      if (!company) throw new OperationError('Company not found', 'NOT_FOUND', 404)

      const creator = await trx
        .selectFrom('user_profiles')
        .select('id')
        .where('tenant_id', '=', tenantId)
        .where('user_id', '=', userId)
        .executeTakeFirst()
      if (!creator) {
        throw new OperationError('User profile not found for tenant', 'FORBIDDEN', 403)
      }

      const researchAgentId = await this.assertResearchConsumer(trx, tenantId)
      const active = await this.findActiveRun(trx, tenantId, companyId, true)
      if (active) {
        throw new OperationError('Company Setup is already running', 'COMPANY_SETUP_RUNNING', 409, {
          task_id: active.task_id,
        })
      }

      const task = await this.tasks.createWithinTransaction(
        trx,
        {
          tenantId,
          companyId,
          title: `Set up ${company.name}`,
          description: effectiveSettings.instruction.effective_text,
          status: 'todo',
          priority: 'medium',
          // A team-queue Task is pull-only: it runs when an employee that is already running
          // elsewhere happens to discover and claim it. A Setup run was just started by a person
          // who is watching the dialog, so it goes straight to the employee the active `research`
          // route names, with its Task session due now.
          assignedAgentId: researchAgentId,
          aiAssignmentMode: 'explicit',
        },
        actorContext
      )
      const { AgentSessionService } = await import('./AgentSessionService')
      await new AgentSessionService().ensureTaskSessionInTransaction(trx, {
        tenantId,
        taskId: task.id,
        agentId: researchAgentId,
        reason: 'company_setup_start',
        payload: { agent_loop_version: 'canonical' },
      })
      const now = new Date().toISOString()
      const result = await this.tasks.createResultWithinTransaction(
        trx,
        {
          taskId: task.id,
          tenantId,
          resultType: 'json',
          title: `Company Setup: ${company.name}`,
          status: 'draft',
          metadataJson: {
            schema: SETUP_SCHEMA,
            company_id: companyId,
            started_by_user_id: userId,
            lookback: normalizedLookback,
            selected_sources: selectedSources,
            settings_revision: effectiveSettings.revision,
            instruction: effectiveSettings.instruction.effective_text,
            sources: effectiveSettings.sources,
            writes: effectiveSettings.writes,
          } satisfies SetupMetadata,
          contentJson: this.emptyContent(now),
        },
        actorContext
      )
      return { task, result }
    })

    if (created.task.created) await this.tasks.afterTaskCreateCommitted(created.task.id, tenantId)
    this.tasks.publishResultEventAfterCommit(created.result, 'created')
    try {
      // Same hand-over the heartbeat re-entry lane performs every minute; doing it here starts the
      // run now. If it fails the session is still due and the next tick picks it up.
      const { processAiEmployeeRuntimeReentry } = await import('../ai-employees/agentTrigger')
      await processAiEmployeeRuntimeReentry({ tenantId })
    } catch {
      // Deliberately ignored, see above.
    }
    return this.get(tenantId, companyId)
  }

  async get(tenantId: string, companyId: string) {
    await this.requireActiveCompany(tenantId, companyId)
    const row = await this.findLatestRun(this.db, tenantId, companyId)
    if (!row) return { state: 'none' as const, run: null, summary: this.emptySummary() }
    const metadata = this.parseMetadata(row.metadata_json)
    this.assertRunAuthority(row, metadata, companyId)
    const content = this.parseContent(row.content_json)
    const terminal = this.effectiveTerminalState(row, content)
    if (terminal.failureCode === 'COMPANY_SETUP_STALLED' && !content.settled_failure_code) {
      // Nothing else is guaranteed to notice a stall once it becomes one; the notification is
      // deduplicated per run, so raising it from a read is safe.
      void this.notifyIfTerminalAfterAgentRun(tenantId, row.task_id, {
        recheckAfterGrace: false,
      }).catch(() => undefined)
    }
    const [suggestionCounts, proposalCount, pagesRead] = await Promise.all([
      this.suggestionCounts(tenantId, companyId, row.task_id),
      this.proposalCount(tenantId, companyId, row.task_id),
      metadata.selected_sources.includes('web')
        ? this.pagesRead(tenantId, row.task_id)
        : Promise.resolve(null),
    ])
    return {
      state: terminal.state,
      run: {
        task_id: row.task_id,
        result_id: row.result_id,
        task_status: row.task_status,
        started_by_user_id: row.creator_user_id!,
        lookback: metadata.lookback,
        selected_sources: metadata.selected_sources,
        source_progress: content.source_progress,
        applied_profile_findings: content.applied_profile_findings,
        filled_fields: this.filledFieldsView(content),
        started_at: new Date(row.task_created_at).toISOString(),
        // Pages the agent actually read. `urls_observed` is every URL the run saw (search hits,
        // links, logo candidates) and must not be presented as pages.
        pages_read: pagesRead,
        urls_observed: content.source_progress.web.processed,
        failure_code: terminal.failureCode,
        failure_reason: terminal.failureReason,
        updated_at: row.result_updated_at.toISOString(),
      },
      summary: {
        fields_filled: new Set(content.filled_field_keys).size,
        rows_to_review: suggestionCounts.pending,
        proposals: proposalCount,
        suggestions_total: suggestionCounts.total,
      },
    }
  }

  async getLatestTenantRunSummary(tenantId: string): Promise<{
    state: CompanySetupRunState
    last_run_at: string
  } | null> {
    const result = await sql<SetupRunRow>`
      select task.id as task_id,
             task.status as task_status,
             task.company_id,
             task.assigned_agent_id,
             task.created_by_user_profile_id,
             creator.user_id as creator_user_id,
             result.id as result_id,
             result.status as result_status,
             result.metadata_json,
             result.content_json,
             result.updated_at as result_updated_at,
             task.created_at as task_created_at,
             ${SETUP_SESSION_STATUS_SQL} as agent_session_status
        from task_result as result
        join task on task.id = result.task_id and task.tenant_id = result.tenant_id
        left join user_profiles as creator
          on creator.id = task.created_by_user_profile_id and creator.tenant_id = task.tenant_id
       where result.tenant_id = ${tenantId}::uuid
         and result.deleted_at is null
         and task.deleted_at is null
         and result.metadata_json ->> 'schema' = ${SETUP_SCHEMA}
       order by result.created_at desc, result.id desc
       limit 1
    `.execute(this.db)
    const row = result.rows[0]
    if (!row || !row.company_id) return null
    const metadata = this.parseMetadata(row.metadata_json)
    this.assertRunAuthority(row, metadata, row.company_id)
    const terminal = this.effectiveTerminalState(row, this.parseContent(row.content_json))
    return {
      state: terminal.state,
      last_run_at: new Date(row.result_updated_at).toISOString(),
    }
  }

  /**
   * Called after every agent run on a Task. When that Task is a Setup run and the run is now
   * terminal (final submission received, or the session failed, was cancelled or stalled), the
   * person who started it gets one in-app notification with the outcome and a link to the Company.
   * Nobody is watching a dialog any more, so this is the run's only feedback.
   */
  async notifyIfTerminalAfterAgentRun(
    tenantId: string,
    taskId: string,
    options: { recheckAfterGrace: boolean; sourceRunId?: string | null } = { recheckAfterGrace: true }
  ): Promise<void> {
    const result = await sql<SetupRunRow & { company_name: string | null }>`
      select task.id as task_id,
             task.status as task_status,
             task.company_id,
             task.assigned_agent_id,
             task.created_by_user_profile_id,
             creator.user_id as creator_user_id,
             result.id as result_id,
             result.agent_session_run_id as result_run_id,
             result.status as result_status,
             result.metadata_json,
             result.content_json,
             result.updated_at as result_updated_at,
             task.created_at as task_created_at,
             company.name as company_name,
             ${SETUP_SESSION_STATUS_SQL} as agent_session_status
        from task_result as result
        join task on task.id = result.task_id and task.tenant_id = result.tenant_id
        left join user_profiles as creator
          on creator.id = task.created_by_user_profile_id and creator.tenant_id = task.tenant_id
        left join company
          on company.id = task.company_id and company.tenant_id = task.tenant_id
       where result.tenant_id = ${tenantId}::uuid
         and task.id = ${taskId}::uuid
         and result.deleted_at is null
         and task.deleted_at is null
         and result.metadata_json ->> 'schema' = ${SETUP_SCHEMA}
       order by result.created_at desc, result.id desc
       limit 1
    `.execute(this.db)
    const row = result.rows[0]
    if (!row || !row.company_id || !row.creator_user_id) return
    const content = this.parseContent(row.content_json)
    const terminal = this.effectiveTerminalState(row, content)
    if (terminal.state !== 'completed' && terminal.state !== 'failed') {
      // Parked without a result: it counts as stalled only after the grace period, and no agent
      // run will come by then to trigger this check. Look once more when the period is over.
      // (A Core restart loses this timer; reading the run then raises the notification.)
      if (options.recheckAfterGrace && row.agent_session_status === 'yielding') {
        setTimeout(
          () => {
            void this.notifyIfTerminalAfterAgentRun(tenantId, taskId, {
              recheckAfterGrace: false,
              sourceRunId: options.sourceRunId,
            }).catch(() => undefined)
          },
          (SETUP_STALL_GRACE_MINUTES * 60 + 30) * 1000
        ).unref()
      }
      return
    }
    if (terminal.failureCode === 'COMPANY_SETUP_STALLED' && !content.settled_failure_code) {
      try {
        await this.settleStalledRun(tenantId, row.company_id, row.task_id)
      } catch (error) {
        console.warn('[company-setup] settling a stalled run failed', {
          task_id: row.task_id,
          message: error instanceof Error ? error.message : String(error),
        })
      }
    }
    // The person who cancelled the run knows; a cancel by someone else still reaches the starter.
    if (
      terminal.failureCode === 'COMPANY_SETUP_CANCELLED' &&
      content.cancelled_by_user_id === row.creator_user_id
    ) {
      return
    }

    const companyId = row.company_id
    const companyName = row.company_name?.trim() || null
    const fieldsFilled = new Set(content.filled_field_keys).size
    const toReview =
      terminal.state === 'completed'
        ? (await this.suggestionCounts(tenantId, companyId, row.task_id)).pending
        : 0
    const failureReason = terminal.failureReason
    const failureCode = terminal.failureCode
    const { notificationService } = await import('./NotificationService')
    await notificationService.notifyCompanySetupFinished({
      tenantId,
      sourceRunId: options.sourceRunId ?? row.result_run_id,
      userId: row.creator_user_id,
      taskId: row.task_id,
      companyId,
      outcome: terminal.state,
      metadata: {
        task_id: row.task_id,
        company_id: companyId,
        state: terminal.state,
        fields_filled: fieldsFilled,
        rows_to_review: toReview,
        failure_reason: failureReason,
        failure_code: failureCode,
      },
      text: ({ language }) => {
        const german = language === 'de'
        if (terminal.state === 'failed') {
          return {
            title: german
              ? `Einlesen fehlgeschlagen${companyName ? `: ${companyName}` : ''}`
              : `Company Setup failed${companyName ? `: ${companyName}` : ''}`,
            body: german && failureCode ? FAILURE_SENTENCE_DE[failureCode] : failureReason,
          }
        }
        const parts: string[] = []
        if (fieldsFilled > 0) {
          parts.push(
            german
              ? `${fieldsFilled} ${fieldsFilled === 1 ? 'Feld' : 'Felder'} befüllt`
              : `${fieldsFilled} ${fieldsFilled === 1 ? 'field' : 'fields'} filled`
          )
        }
        if (toReview > 0) {
          parts.push(german ? `${toReview} zu prüfen` : `${toReview} to review`)
        }
        const outcome =
          parts.length > 0
            ? parts.join(', ')
            : german
              ? 'nichts Neues gefunden'
              : 'nothing new found'
        return {
          title: german ? `Einlesen fertig: ${outcome}` : `Company Setup finished: ${outcome}`,
          body: companyName,
        }
      },
    })
  }

  /**
   * Internal runner seam. The model may ask to continue, but only this server-owned position is
   * passed to a canonical reader. Email contact scope is snapshotted from the complete company
   * relationship read so one contact's last page can never complete the company source.
   */
  async getTrustedSourcePosition(
    tenantId: string,
    taskId: string,
    source: CompanySetupSource,
    actorContext: RequestActorContext
  ): Promise<CompanySetupTrustedSourcePosition> {
    this.assertTrustedRunnerActor(actorContext)
    let resultForEvent: TaskResult | null = null
    const position = await this.db.transaction().execute(async (trx) => {
      const run = await this.requireAgentRun(trx, tenantId, taskId, actorContext.actorId!)
      const metadata = this.parseMetadata(run.metadata_json)
      this.assertRunAuthority(run, metadata, run.company_id!)
      const content = this.parseContent(run.content_json)
      this.assertSelectedSource(metadata, source)
      let progress = content.source_progress[source]

      if (source === 'email' && !progress.contacts) {
        const contacts = await this.companies.getPeople(run.company_id!, tenantId)
        const contactIds = [
          ...new Set(
            contacts
              .map((contact) => (typeof contact?.id === 'string' ? contact.id : null))
              .filter((id): id is string => Boolean(id))
          ),
        ].sort()
        progress = {
          ...progress,
          contact_index: 0,
          contacts: contactIds.map((contactId) => this.emptyEmailContactProgress(contactId)),
          complete: contactIds.length === 0,
          terminal: contactIds.length === 0,
          coverage_quality: contactIds.length === 0 ? 'complete' : 'unknown',
          reason_codes: contactIds.length === 0 ? [] : ['not_started'],
        }
        const nextContent: SetupContent = {
          ...content,
          state: content.state === 'queued' ? 'running' : content.state,
          source_progress: { ...content.source_progress, email: progress },
          updated_at: new Date().toISOString(),
        }
        resultForEvent = await this.tasks.updateResultWithinTransaction(
          trx,
          run.result_id,
          tenantId,
          { contentJson: nextContent, expectedUpdatedAt: run.result_updated_at },
          actorContext
        )
      }

      return this.trustedSourcePosition(run, metadata, source, progress)
    })
    if (resultForEvent) this.tasks.publishResultEventAfterCommit(resultForEvent, 'updated')
    return position
  }

  /**
   * Internal runner seam. Its receipt must be constructed from the canonical reader response;
   * this method is intentionally absent from the model-visible tool schema.
   */
  async recordTrustedSourcePage(
    tenantId: string,
    taskId: string,
    receipt: CompanySetupTrustedPageReceipt,
    actorContext: RequestActorContext
  ): Promise<CompanySetupTrustedSourcePosition> {
    this.assertTrustedRunnerActor(actorContext)
    this.validateTrustedReceipt(receipt)
    let resultForEvent: TaskResult | null = null
    const position = await this.db.transaction().execute(async (trx) => {
      const run = await this.requireAgentRun(trx, tenantId, taskId, actorContext.actorId!)
      const metadata = this.parseMetadata(run.metadata_json)
      this.assertRunAuthority(run, metadata, run.company_id!)
      this.assertSelectedSource(metadata, receipt.source)
      const content = this.parseContent(run.content_json)
      if (content.state === 'completed') {
        throw new OperationError(
          'Company Setup source observations are frozen',
          'COMPANY_SETUP_SOURCE_POSITION_STALE',
          409
        )
      }
      const current = content.source_progress[receipt.source]
      if (receipt.source === 'email' && !current.contacts) {
        throw new OperationError(
          'Company Setup email scope must be initialized before recording a page',
          'COMPANY_SETUP_SOURCE_POSITION_REQUIRED',
          409
        )
      }
      const nextProgress = this.advanceTrustedProgress(current, receipt)
      const nextContent: SetupContent = {
        ...content,
        state: content.state === 'queued' ? 'running' : content.state,
        source_progress: { ...content.source_progress, [receipt.source]: nextProgress },
        failure_reason: null,
        updated_at: new Date().toISOString(),
      }
      resultForEvent = await this.tasks.updateResultWithinTransaction(
        trx,
        run.result_id,
        tenantId,
        { contentJson: nextContent, expectedUpdatedAt: run.result_updated_at },
        actorContext
      )
      return this.trustedSourcePosition(run, metadata, receipt.source, nextProgress)
    })
    if (resultForEvent) this.tasks.publishResultEventAfterCommit(resultForEvent, 'updated')
    return position
  }

  async listSuggestions(
    tenantId: string,
    companyId: string,
    reviewerUserId: string,
    page: number,
    pageSize: number
  ) {
    await this.requireActiveCompany(tenantId, companyId)
    const offset = (page - 1) * pageSize
    const predicate = (query: any) =>
      query
        .where('tenant_id', '=', tenantId)
        .where('suggestion_type', '=', 'company_field')
        .where('target_entity_type', '=', 'company')
        .where('target_entity_id', '=', companyId)
    const [totalRow, rows] = await Promise.all([
      predicate(
        this.db.selectFrom('ai_suggestion').select((eb) => eb.fn.countAll().as('total'))
      ).executeTakeFirst(),
      predicate(
        this.db
          .selectFrom('ai_suggestion')
          .select([
            'id',
            'payload',
            'confidence_score',
            'status',
            'decided_by',
            'decided_at',
            'created_at',
          ])
      )
        .orderBy('created_at', 'desc')
        .orderBy('id', 'desc')
        .limit(pageSize)
        .offset(offset)
        .execute(),
    ])
    const total = Number(totalRow?.total ?? 0)
    return {
      items: await Promise.all(
        rows.map(async (row) => {
          const payload = this.parseSuggestionPayload(row.payload)
          const source = await this.reviewableSource(
            tenantId,
            companyId,
            reviewerUserId,
            payload.source,
            payload.lookback_start
          )
          return {
            id: row.id,
            field: payload.field,
            current_value: source.available ? this.suggestionCurrentDisplay(payload) : null,
            proposed_value: source.available ? this.suggestionProposedDisplay(payload) : null,
            review_available: source.available,
            confidence_score: row.confidence_score,
            status: row.status,
            source,
            decided_by: row.decided_by,
            decided_at: row.decided_at?.toISOString() ?? null,
            created_at: row.created_at.toISOString(),
          }
        })
      ),
      page_info: {
        page,
        page_size: pageSize,
        total,
        total_pages: Math.max(1, Math.ceil(total / pageSize)),
        has_next: offset + rows.length < total,
      },
    }
  }

  async decideSuggestion(
    tenantId: string,
    companyId: string,
    suggestionId: string,
    decision: 'accept' | 'reject',
    userId: string,
    actorContext: RequestActorContext
  ) {
    if (actorContext.actorType !== 'user' || actorContext.actorId !== userId) {
      throw new OperationError(
        'Company Setup review requires the authenticated user',
        'FORBIDDEN',
        403
      )
    }
    const preparedLogoAssetId =
      decision === 'accept'
        ? await this.prepareReviewedLogo(tenantId, companyId, suggestionId, userId)
        : null
    let companyChanged = false
    const result = await this.db.transaction().execute(async (trx) => {
      const suggestion = await trx
        .selectFrom('ai_suggestion')
        .selectAll()
        .where('tenant_id', '=', tenantId)
        .where('id', '=', suggestionId)
        .where('suggestion_type', '=', 'company_field')
        .where('target_entity_type', '=', 'company')
        .where('target_entity_id', '=', companyId)
        .forUpdate()
        .executeTakeFirst()
      if (!suggestion)
        throw new OperationError('Company Setup suggestion not found', 'NOT_FOUND', 404)
      if (suggestion.status !== 'pending') {
        throw new OperationError(
          'Company Setup suggestion was already decided',
          'COMPANY_SETUP_SUGGESTION_DECIDED',
          409
        )
      }
      const payload = this.parseSuggestionPayload(suggestion.payload)
      const source = await this.reviewableSource(
        tenantId,
        companyId,
        userId,
        payload.source,
        payload.lookback_start
      )
      if (!source.available) {
        throw new OperationError(
          'This Company Setup source is not available to the reviewer',
          'COMPANY_SETUP_SOURCE_UNAVAILABLE',
          409,
          { source_kind: payload.source.kind }
        )
      }
      if (decision === 'accept') {
        if (this.isScalarSuggestion(payload)) {
          const applied = await this.companies.applySetupFieldWithinTransaction(
            trx,
            {
              companyId,
              tenantId,
              field: payload.field,
              proposedValue: payload.proposed_value,
              expectedCurrentValue: payload.current_value,
              emptyOnly: false,
            },
            actorContext
          )
          if (!applied.applied) {
            throw new OperationError(
              'Company field changed after this suggestion was prepared',
              'COMPANY_SETUP_SUGGESTION_STALE',
              409,
              { current_value: applied.currentValue }
            )
          }
          companyChanged = true
        } else if (payload.field === 'address' || payload.field === 'phone') {
          await this.applyReviewedStructuredProfile(
            trx,
            tenantId,
            companyId,
            payload,
            Number(suggestion.confidence_score)
          )
          companyChanged = true
        } else if (preparedLogoAssetId) {
          await this.profiles.bindLogoWithinTransaction(
            trx,
            tenantId,
            companyId,
            payload.current_asset_id,
            preparedLogoAssetId
          )
          companyChanged = true
        } else {
          throw new OperationError(
            'Company logo could not be prepared',
            'COMPANY_LOGO_UPLOAD_FAILED',
            502
          )
        }
      }
      const nextPayload: SuggestionPayload = { ...payload, decision_user_id: userId }
      const updated = await trx
        .updateTable('ai_suggestion')
        .set({
          status: decision === 'accept' ? 'accepted' : 'rejected',
          decided_by: 'user',
          decided_at: new Date(),
          payload: nextPayload,
        })
        .where('tenant_id', '=', tenantId)
        .where('id', '=', suggestionId)
        .where('status', '=', 'pending')
        .returning(['id', 'status', 'decided_at'])
        .executeTakeFirst()
      if (!updated) {
        throw new OperationError(
          'Company Setup suggestion was already decided',
          'COMPANY_SETUP_SUGGESTION_DECIDED',
          409
        )
      }
      await auditLogService.logMutation(trx, resolveMutationContext(tenantId, actorContext), {
        action: 'update',
        entityType: 'ai_suggestion',
        entityId: updated.id,
        revisions: [
          {
            tableName: 'ai_suggestion',
            recordPk: updated.id,
            op: 'U',
            before: suggestion as Record<string, unknown>,
            after: { ...suggestion, ...updated, payload: nextPayload } as Record<string, unknown>,
          },
        ],
      })
      return updated
    })
    if (companyChanged) this.companies.afterSetupFieldsCommitted(tenantId, companyId)
    return {
      id: result.id,
      status: result.status,
      decided_at: result.decided_at?.toISOString() ?? null,
    }
  }

  /**
   * "Abbrechen" on a running Setup. Stops the run's Task through the canonical Task stop path,
   * which also cancels its agent session: the running agent turn ends at its next stop check and
   * the session is never dispatched again. The run then reads as failed with
   * COMPANY_SETUP_CANCELLED and no longer blocks a new start. Fields already filled stay (undo
   * exists). A run that is already terminal is left as it is.
   */
  async cancel(
    tenantId: string,
    companyId: string,
    taskId: string,
    userId: string,
    tenantAdmin: boolean,
    actorContext: RequestActorContext
  ) {
    if (actorContext.actorType !== 'user' || actorContext.actorId !== userId) {
      throw new OperationError(
        'Company Setup cancel requires the authenticated user',
        'FORBIDDEN',
        403
      )
    }
    await this.requireActiveCompany(tenantId, companyId)
    const view = (row: SetupRunRow, cancelled: boolean) => {
      const terminal = this.effectiveTerminalState(row, this.parseContent(row.content_json))
      return {
        task_id: row.task_id,
        state: terminal.state,
        failure_code: terminal.failureCode,
        failure_reason: terminal.failureReason,
        cancelled,
      }
    }
    let resultForEvent: TaskResult | null = null
    const before = await this.db.transaction().execute(async (trx) => {
      const run = await this.requireRunForCompany(trx, tenantId, companyId, taskId)
      const content = this.parseContent(run.content_json)
      // Only a STORED end makes cancel a no-op: the run completed, or its Task is already done or
      // cancelled. A failure that is merely derived on read (stalled, agent failed) leaves the
      // Task open for the dispatcher, so it is stopped like a running one.
      if (
        content.state === 'completed' ||
        run.task_status === 'done' ||
        run.task_status === 'cancelled'
      ) {
        return { run, proceed: false }
      }
      if (run.creator_user_id !== userId && !tenantAdmin) {
        throw new OperationError(
          'Only the person who started this Company Setup or a tenant administrator may cancel it',
          'FORBIDDEN',
          403
        )
      }
      resultForEvent = await this.tasks.updateResultWithinTransaction(
        trx,
        run.result_id,
        tenantId,
        {
          contentJson: {
            ...content,
            cancelled_by_user_id: userId,
            updated_at: new Date().toISOString(),
          } satisfies SetupContent,
          expectedUpdatedAt: run.result_updated_at,
        },
        actorContext
      )
      return { run, proceed: true }
    })
    if (!before.proceed) return view(before.run, false)
    if (resultForEvent) this.tasks.publishResultEventAfterCommit(resultForEvent, 'updated')

    await this.stopRunTask(tenantId, taskId, actorContext, {
      authorization: { actorUserId: userId, tenantAdmin },
    })
    const after = await this.db
      .transaction()
      .execute((trx) => this.requireRunForCompany(trx, tenantId, companyId, taskId))
    return view(after, true)
  }

  /**
   * Ends the run's Task for good: the Task stop path (control state `stopped`, agent session
   * `cancelled`, so a running turn ends at its next stop check and nothing dispatches it again),
   * then Task status `cancelled`, so it is no longer listed as queued work.
   */
  private async stopRunTask(
    tenantId: string,
    taskId: string,
    actorContext: RequestActorContext | undefined,
    options?: { authorization?: { actorUserId: string; tenantAdmin: boolean } }
  ): Promise<void> {
    await this.tasks.stopTaskTree(taskId, tenantId, actorContext, options)
    try {
      await this.tasks.update(taskId, { status: 'cancelled' }, actorContext, tenantId)
    } catch (error) {
      // The run is already stopped; only the list status could not be set.
      console.warn('[company-setup] stopped Setup Task could not be marked cancelled', {
        task_id: taskId,
        message: error instanceof Error ? error.message : String(error),
      })
    }
  }

  /**
   * Makes a stalled run durable: stores the failure in the run content and stops its Task, so
   * it neither lingers as queued work nor gets dispatched again later. Called once the stall wait
   * is over (re-check timer, or the first read after it).
   */
  private async settleStalledRun(tenantId: string, companyId: string, taskId: string) {
    let resultForEvent: TaskResult | null = null
    const settled = await this.db.transaction().execute(async (trx) => {
      const run = await this.requireRunForCompany(trx, tenantId, companyId, taskId)
      const content = this.parseContent(run.content_json)
      const terminal = this.effectiveTerminalState(run, content)
      if (terminal.failureCode !== 'COMPANY_SETUP_STALLED' || content.settled_failure_code) {
        return false
      }
      resultForEvent = await this.tasks.updateResultWithinTransaction(
        trx,
        run.result_id,
        tenantId,
        {
          contentJson: {
            ...content,
            state: 'failed',
            failure_reason: terminal.failureReason,
            settled_failure_code: 'COMPANY_SETUP_STALLED',
            updated_at: new Date().toISOString(),
          } satisfies SetupContent,
          expectedUpdatedAt: run.result_updated_at,
        },
        undefined
      )
      return true
    })
    if (!settled) return
    if (resultForEvent) this.tasks.publishResultEventAfterCommit(resultForEvent, 'updated')
    await this.stopRunTask(tenantId, taskId, undefined)
  }

  /**
   * Undo of what one Setup run wrote directly into empty Company fields. `field` = one field
   * (a field that changed since is refused with a typed 409); `null` = every field of the run
   * (a field that changed since is left alone and reported in `skipped`).
   */
  async undoFilledFields(
    tenantId: string,
    companyId: string,
    taskId: string,
    field: CompanySetupField | null,
    userId: string,
    actorContext: RequestActorContext
  ) {
    if (actorContext.actorType !== 'user' || actorContext.actorId !== userId) {
      throw new OperationError(
        'Company Setup undo requires the authenticated user',
        'FORBIDDEN',
        403
      )
    }
    await this.requireActiveCompany(tenantId, companyId)
    let resultForEvent: TaskResult | null = null
    const outcome = await this.db.transaction().execute(async (trx) => {
      const run = await this.requireRunForCompany(trx, tenantId, companyId, taskId)
      const content = this.parseContent(run.content_json)
      const targets = content.filled_fields.filter((entry) =>
        field ? entry.field === field : !entry.undone_at
      )
      if (field && targets.length === 0) {
        throw new OperationError('This Company Setup run did not fill that field', 'NOT_FOUND', 404)
      }
      if (field && targets[0]!.undone_at) {
        throw new OperationError(
          'This Company Setup field was already undone',
          'COMPANY_SETUP_UNDO_ALREADY_DONE',
          409,
          { field }
        )
      }
      const undone: CompanySetupField[] = []
      const skipped: Array<{ field: CompanySetupField; code: 'COMPANY_SETUP_UNDO_STALE' }> = []
      const now = new Date().toISOString()
      for (const entry of targets) {
        let done = false
        let currentValue: string | null | undefined
        if (entry.field === 'address' || entry.field === 'phone' || entry.field === 'logo') {
          if (entry.entity_id && entry.current_fingerprint) {
            done = (
              await this.profiles.undoSetupFillWithinTransaction(trx, tenantId, companyId, {
                field: entry.field,
                entityId: entry.entity_id,
                expectedFingerprint: entry.current_fingerprint,
              })
            ).undone
          }
        } else if (entry.field !== 'name') {
          const cleared = await this.companies.clearSetupFieldWithinTransaction(
            trx,
            { companyId, tenantId, field: entry.field, expectedCurrentValue: entry.value },
            actorContext
          )
          done = cleared.cleared
          currentValue = cleared.currentValue
        }
        if (done) {
          entry.undone_at = now
          undone.push(entry.field)
          continue
        }
        if (field) {
          throw new OperationError(
            'The Company field no longer holds the value Company Setup wrote',
            'COMPANY_SETUP_UNDO_STALE',
            409,
            {
              field: entry.field,
              ...(currentValue !== undefined ? { current_value: currentValue } : {}),
            }
          )
        }
        skipped.push({ field: entry.field, code: 'COMPANY_SETUP_UNDO_STALE' })
      }
      if (undone.length > 0) {
        const nextContent: SetupContent = {
          ...content,
          filled_field_keys: content.filled_field_keys.filter((key) => !undone.includes(key)),
          updated_at: now,
        }
        resultForEvent = await this.tasks.updateResultWithinTransaction(
          trx,
          run.result_id,
          tenantId,
          { contentJson: nextContent, expectedUpdatedAt: run.result_updated_at },
          actorContext
        )
      }
      return { undone, skipped, filled_fields: this.filledFieldsView(content) }
    })
    if (resultForEvent) this.tasks.publishResultEventAfterCommit(resultForEvent, 'updated')
    if (outcome.undone.length > 0) this.companies.afterSetupFieldsCommitted(tenantId, companyId)
    return outcome
  }

  /** Canonical mutation seam consumed by the task-scoped Company Setup agent tool. */
  async applyFindings(
    tenantId: string,
    taskId: string,
    findings: readonly CompanySetupFinding[],
    actorContext: RequestActorContext,
    options?: { finalSubmission?: boolean }
  ) {
    if (actorContext.actorType !== 'ai_employee' || !actorContext.actorId) {
      throw new OperationError('Company Setup findings require an AI employee', 'FORBIDDEN', 403)
    }
    this.assertUniqueFindingFields(findings)
    const preparedLogoAssets = await this.prepareEmptyLogoFindings(
      tenantId,
      taskId,
      findings,
      actorContext
    )
    let companyId = ''
    let resultForEvent: TaskResult | null = null
    let companyChanged = false
    const outcome = await this.db.transaction().execute(async (trx) => {
      const run = await this.requireAgentRun(trx, tenantId, taskId, actorContext.actorId!)
      companyId = run.company_id!
      const metadata = this.parseMetadata(run.metadata_json)
      this.assertRunAuthority(run, metadata, companyId)
      const lookbackStart = this.lookbackStart(metadata.lookback, run.task_created_at)
      const existingContent = this.parseContent(run.content_json)
      const finalSubmission = options?.finalSubmission === true
      if (!findings.length && !finalSubmission) {
        throw new OperationError(
          'An empty Company Setup submission must be final',
          'COMPANY_SETUP_FINAL_SUBMISSION_REQUIRED',
          400
        )
      }
      if (finalSubmission)
        this.assertFinalSubmissionReady(existingContent, metadata.selected_sources)
      const filled = new Set(existingContent.filled_field_keys)
      const appliedProfileFindings = [...existingContent.applied_profile_findings]
      let filledFields = [...existingContent.filled_fields]
      const recordFill = (
        fill: Pick<SetupFilledField, 'field' | 'value' | 'source'> &
          Partial<Pick<SetupFilledField, 'entity_id' | 'current_fingerprint'>>
      ) => {
        filledFields = filledFields.filter((entry) => entry.field !== fill.field)
        filledFields.push({
          field: fill.field,
          value: fill.value,
          source: fill.source,
          entity_id: fill.entity_id ?? null,
          current_fingerprint: fill.current_fingerprint ?? null,
          applied_at: new Date().toISOString(),
          undone_at: null,
        })
      }
      let createdSuggestions = 0

      for (const finding of findings) {
        this.validateFinding(finding)
        this.assertSelectedSource(metadata, finding.source.kind)
        const authorizedSource = await this.authorizeFindingSource(
          tenantId,
          companyId,
          run.creator_user_id!,
          finding.source,
          lookbackStart,
          existingContent.source_progress[finding.source.kind].observed_source_refs,
          finding.field === 'logo' && preparedLogoAssets.has(finding)
        )
        if (this.isStructuredFinding(finding)) {
          const profileFinding = this.toProfileFinding(finding, authorizedSource)
          const preparedLogoAssetId = preparedLogoAssets.get(finding)
          if (finding.field === 'logo' && preparedLogoAssetId) {
            const applied = await this.profiles.bindLogoWithinTransaction(
              trx,
              tenantId,
              companyId,
              finding.observedCurrentAssetId,
              preparedLogoAssetId
            )
            filled.add(finding.field)
            appliedProfileFindings.push({
              field: finding.field,
              source: authorizedSource,
              entity_id: applied.entityId,
              current_fingerprint: applied.currentFingerprint,
              applied_at: new Date().toISOString(),
            })
            recordFill({
              field: finding.field,
              value: this.structuredFindingDisplay(finding),
              source: authorizedSource,
              entity_id: applied.entityId,
              current_fingerprint: applied.currentFingerprint,
            })
            companyChanged = true
            continue
          }
          if (metadata.writes.fill_empty_directly) {
            try {
              const applied = await this.profiles.applySetupFindingWithinTransaction(
                trx,
                tenantId,
                companyId,
                profileFinding
              )
              filled.add(finding.field)
              appliedProfileFindings.push({
                field: finding.field,
                source: authorizedSource,
                entity_id: applied.entityId,
                current_fingerprint: applied.currentFingerprint,
                applied_at: new Date().toISOString(),
              })
              recordFill({
                field: finding.field,
                value: this.structuredFindingDisplay(finding),
                source: authorizedSource,
                entity_id: applied.entityId,
                current_fingerprint: applied.currentFingerprint,
              })
              companyChanged = true
              continue
            } catch (error) {
              if (!this.requiresProfileReview(error)) throw error
            }
          }

          if (!metadata.writes.propose_changes) continue
          if (
            await this.hasPendingSuggestion(trx, tenantId, companyId, run.result_id, finding.field)
          )
            continue
          const payload = this.structuredSuggestionPayload(
            finding,
            authorizedSource,
            lookbackStart,
            taskId,
            await this.structuredCurrentDisplay(tenantId, companyId, finding.field)
          )
          await this.insertSuggestion(
            trx,
            tenantId,
            companyId,
            run.result_id,
            payload,
            finding.confidenceScore,
            actorContext
          )
          createdSuggestions += 1
          continue
        }

        const proposedValue = this.normalizeFindingValue(finding.field, finding.proposedValue)
        const company = await trx
          .selectFrom('company')
          .select(finding.field)
          .where('tenant_id', '=', tenantId)
          .where('id', '=', companyId)
          .where('deleted_at', 'is', null)
          .executeTakeFirst()
        if (!company) throw new OperationError('Company not found', 'NOT_FOUND', 404)
        const current = company[finding.field]
        const currentText = typeof current === 'string' ? current : null
        if (
          metadata.writes.fill_empty_directly &&
          (currentText == null || currentText.trim() === '') &&
          proposedValue
        ) {
          const applied = await this.companies.applySetupFieldWithinTransaction(
            trx,
            {
              companyId,
              tenantId,
              field: finding.field,
              proposedValue,
              expectedCurrentValue: null,
              emptyOnly: true,
            },
            actorContext
          )
          if (applied.applied) {
            filled.add(finding.field)
            recordFill({
              field: finding.field,
              value: applied.currentValue ?? proposedValue,
              source: authorizedSource,
            })
            companyChanged = true
          }
          continue
        }
        if (currentText === proposedValue) continue
        if (!metadata.writes.propose_changes) continue

        if (await this.hasPendingSuggestion(trx, tenantId, companyId, run.result_id, finding.field))
          continue
        await this.insertSuggestion(
          trx,
          tenantId,
          companyId,
          run.result_id,
          {
            schema: FIELD_SUGGESTION_SCHEMA,
            field: finding.field,
            current_value: currentText,
            proposed_value: proposedValue,
            source: authorizedSource,
            lookback_start: lookbackStart,
            setup_task_id: taskId,
          },
          finding.confidenceScore,
          actorContext
        )
        createdSuggestions += 1
      }

      const nextContent: SetupContent = {
        ...existingContent,
        // The canonical reader records a terminal page before this mutation. Completing here
        // keeps the dialog polling until the final page's writes are committed.
        state: finalSubmission ? 'completed' : 'running',
        filled_field_keys: [...filled],
        filled_fields: filledFields,
        applied_profile_findings: appliedProfileFindings,
        // Coverage belongs to the trusted reader/runner. Agent findings cannot advance source
        // cursors, totals or completion because those values are not evidence of paginated reads.
        source_progress: finalSubmission
          ? this.freezeObservationSources(
              existingContent.source_progress,
              metadata.selected_sources
            )
          : existingContent.source_progress,
        failure_reason: null,
        updated_at: new Date().toISOString(),
      }
      resultForEvent = await this.tasks.updateResultWithinTransaction(
        trx,
        run.result_id,
        tenantId,
        {
          contentJson: nextContent,
          // The Setup result is this Task's result. Left as a draft, the Task close gate keeps
          // answering "Result exists but is not final yet" (CLOSE_READINESS_FAILED) and parks the
          // session on a work gate even after a successful run (measured on Demo, task 95d59860).
          ...(finalSubmission ? { status: 'final' as const } : {}),
          expectedUpdatedAt: run.result_updated_at,
        },
        actorContext
      )
      return { fields_filled: filled.size, suggestions_created: createdSuggestions }
    })
    if (resultForEvent) this.tasks.publishResultEventAfterCommit(resultForEvent, 'updated')
    if (companyChanged) this.companies.afterSetupFieldsCommitted(tenantId, companyId)
    return outcome
  }

  private async requireActiveCompany(tenantId: string, companyId: string) {
    const company = await this.companies.getByIdForTenant(companyId, tenantId)
    if (!company) throw new OperationError('Company not found', 'NOT_FOUND', 404)
    return company
  }

  private async assertResearchConsumer(
    trx: Transaction<Database>,
    tenantId: string
  ): Promise<string> {
    const [row, tool] = await Promise.all([
      trx
        .selectFrom('team_config as team')
        .innerJoin('team_routing as route', 'route.team_config_id', 'team.id')
        .innerJoin('agent_team_membership as membership', (join) =>
          join
            .onRef('membership.team_config_id', '=', 'team.id')
            .onRef('membership.agent_id', '=', 'route.agent_id')
        )
        .innerJoin('agent', 'agent.id', 'route.agent_id')
        .select('agent.id')
        .where('team.tenant_id', '=', tenantId)
        .where('team.status', '=', 'active')
        .where('route.route_key', '=', ROUTING_KEY)
        .where('membership.is_enabled', '=', true)
        .where('agent.tenant_id', '=', tenantId)
        .where('agent.status', '=', 'active')
        .executeTakeFirst(),
      trx
        .selectFrom('tool_catalog')
        .select('tool_key')
        .where('tool_key', '=', APPLY_FINDINGS_TOOL)
        .where('status', '=', 'active')
        .where('catalog_source', '=', 'code')
        .executeTakeFirst(),
    ])
    if (!row || !tool) {
      throw new OperationError(
        'No active research team consumer is configured',
        'TEAM_QUEUE_UNAVAILABLE',
        409
      )
    }
    return row.id
  }

  private async findActiveRun(
    db: Kysely<Database> | Transaction<Database>,
    tenantId: string,
    companyId: string,
    lock: boolean
  ) {
    let query = db
      .selectFrom('task as task')
      .innerJoin('task_result as result', (join) =>
        join
          .onRef('result.task_id', '=', 'task.id')
          .onRef('result.tenant_id', '=', 'task.tenant_id')
      )
      .leftJoin('user_profiles as creator', (join) =>
        join
          .onRef('creator.id', '=', 'task.created_by_user_profile_id')
          .onRef('creator.tenant_id', '=', 'task.tenant_id')
      )
      .select([
        'task.id as task_id',
        'task.status as task_status',
        'task.company_id',
        'task.assigned_agent_id',
        'task.created_by_user_profile_id',
        'creator.user_id as creator_user_id',
        'result.id as result_id',
        'result.status as result_status',
        'result.metadata_json',
        'result.content_json',
        'result.updated_at as result_updated_at',
        'task.created_at as task_created_at',
        SETUP_SESSION_STATUS_SQL.as('agent_session_status'),
      ])
      .where('task.tenant_id', '=', tenantId)
      .where('task.company_id', '=', companyId)
      .where('task.deleted_at', 'is', null)
      .where('task.status', 'not in', ['done', 'cancelled'])
      .where('result.deleted_at', 'is', null)
      .where(sql<boolean>`result.metadata_json ->> 'schema' = ${SETUP_SCHEMA}`)
      .where(
        sql<boolean>`coalesce(result.content_json ->> 'state', 'queued') in ('queued', 'running')`
      )
      .where(
        sql<boolean>`coalesce(${SETUP_SESSION_STATUS_SQL}, 'queued') not in ('failed', 'cancelled', ${sql.lit(SETUP_SESSION_STALLED)})`
      )
      .orderBy('result.created_at', 'desc')
      .limit(1)
    if (lock) query = query.forUpdate('task')
    return (await query.executeTakeFirst()) as SetupRunRow | undefined
  }

  private async findLatestRun(
    db: Kysely<Database> | Transaction<Database>,
    tenantId: string,
    companyId: string
  ) {
    let query = db
      .selectFrom('task as task')
      .innerJoin('task_result as result', (join) =>
        join
          .onRef('result.task_id', '=', 'task.id')
          .onRef('result.tenant_id', '=', 'task.tenant_id')
      )
      .leftJoin('user_profiles as creator', (join) =>
        join
          .onRef('creator.id', '=', 'task.created_by_user_profile_id')
          .onRef('creator.tenant_id', '=', 'task.tenant_id')
      )
      .select([
        'task.id as task_id',
        'task.status as task_status',
        'task.company_id',
        'task.assigned_agent_id',
        'task.created_by_user_profile_id',
        'creator.user_id as creator_user_id',
        'result.id as result_id',
        'result.status as result_status',
        'result.metadata_json',
        'result.content_json',
        'result.updated_at as result_updated_at',
        'task.created_at as task_created_at',
        SETUP_SESSION_STATUS_SQL.as('agent_session_status'),
      ])
      .where('task.tenant_id', '=', tenantId)
      .where('task.company_id', '=', companyId)
      .where('task.deleted_at', 'is', null)
      .where('result.deleted_at', 'is', null)
      .where(sql<boolean>`result.metadata_json ->> 'schema' = ${SETUP_SCHEMA}`)
      .orderBy('result.created_at', 'desc')
      .limit(1)
    return (await query.executeTakeFirst()) as SetupRunRow | undefined
  }

  private async requireAgentRun(
    trx: Transaction<Database>,
    tenantId: string,
    taskId: string,
    agentId: string
  ): Promise<SetupRunRow> {
    const row = (await trx
      .selectFrom('task as task')
      .innerJoin('task_result as result', (join) =>
        join
          .onRef('result.task_id', '=', 'task.id')
          .onRef('result.tenant_id', '=', 'task.tenant_id')
      )
      .leftJoin('user_profiles as creator', (join) =>
        join
          .onRef('creator.id', '=', 'task.created_by_user_profile_id')
          .onRef('creator.tenant_id', '=', 'task.tenant_id')
      )
      .select([
        'task.id as task_id',
        'task.status as task_status',
        'task.company_id',
        'task.assigned_agent_id',
        'task.created_by_user_profile_id',
        'creator.user_id as creator_user_id',
        'result.id as result_id',
        'result.status as result_status',
        'result.metadata_json',
        'result.content_json',
        'result.updated_at as result_updated_at',
        'task.created_at as task_created_at',
        'task.control_state as task_control_state',
        SETUP_SESSION_STATUS_SQL.as('agent_session_status'),
      ])
      .where('task.tenant_id', '=', tenantId)
      .where('task.id', '=', taskId)
      .where('task.deleted_at', 'is', null)
      .where('result.deleted_at', 'is', null)
      .where(sql<boolean>`result.metadata_json ->> 'schema' = ${SETUP_SCHEMA}`)
      .orderBy('result.created_at', 'desc')
      .forUpdate('task')
      .forUpdate('result')
      .executeTakeFirst()) as SetupRunRow | undefined
    if (!row) throw new OperationError('Company Setup run not found', 'NOT_FOUND', 404)
    if (row.assigned_agent_id !== agentId) {
      throw new OperationError('Company Setup run is not assigned to this agent', 'FORBIDDEN', 403)
    }
    // A cancelled or stopped run must not read or write any more. This check runs under the Task
    // row lock inside the caller's write transaction, so a cancel either commits before it (and
    // is seen here) or waits until this write has finished. The agent loop's own stop check looks
    // only at the session, and a Task that was cancelled through the generic Task update keeps
    // an active session (measured on Demo, task d8e1d7a2: five fields written 24 s after cancel).
    const content = this.parseContent(row.content_json)
    if (
      row.task_status === 'cancelled' ||
      (row.task_control_state ?? 'active') !== 'active' ||
      row.agent_session_status === 'cancelled' ||
      content.cancelled_by_user_id !== null ||
      content.settled_failure_code !== null
    ) {
      throw new OperationError(
        'This Company Setup run was cancelled or stopped; nothing was written',
        'COMPANY_SETUP_RUN_CANCELLED',
        409
      )
    }
    return row
  }

  private assertRunAuthority(row: SetupRunRow, metadata: SetupMetadata, companyId: string) {
    // Task.company_id and its immutable creator profile are the authority. TaskResult metadata is
    // only a redundant run snapshot and must agree before any result is trusted.
    if (
      row.company_id !== companyId ||
      metadata.company_id !== companyId ||
      !row.creator_user_id ||
      metadata.started_by_user_id !== row.creator_user_id
    ) {
      throw new OperationError(
        'Company Setup authority metadata does not match its Task',
        'COMPANY_SETUP_AUTHORITY_MISMATCH',
        409
      )
    }
  }

  private normalizeLookback(input: { kind: CompanySetupLookback; startDate?: string | null }) {
    if (input.kind === 'custom') {
      if (!input.startDate || !/^\d{4}-\d{2}-\d{2}$/.test(input.startDate)) {
        throw new OperationError(
          'Custom Company Setup lookback requires a start date',
          'VALIDATION_ERROR',
          400
        )
      }
      const date = new Date(`${input.startDate}T00:00:00.000Z`)
      if (Number.isNaN(date.getTime()) || date > new Date()) {
        throw new OperationError('Invalid Company Setup start date', 'VALIDATION_ERROR', 400)
      }
      return { kind: input.kind, start_date: input.startDate }
    }
    return { kind: input.kind, start_date: null }
  }

  /** Resolve relative lookbacks once from the immutable Task creation time, never from caller time. */
  private lookbackStart(lookback: SetupMetadata['lookback'], taskCreatedAt: Date): string | null {
    if (lookback.kind === 'all') return null
    if (lookback.kind === 'custom') {
      if (!lookback.start_date) return this.invalidMetadata()
      return `${lookback.start_date}T00:00:00.000Z`
    }
    const months = { '3_months': 3, '6_months': 6, '12_months': 12 }[lookback.kind]
    const start = new Date(taskCreatedAt)
    if (Number.isNaN(start.getTime())) return this.invalidMetadata()
    const day = start.getUTCDate()
    start.setUTCDate(1)
    start.setUTCMonth(start.getUTCMonth() - months)
    const lastDay = new Date(
      Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 0)
    ).getUTCDate()
    start.setUTCDate(Math.min(day, lastDay))
    return start.toISOString()
  }

  private parseMetadata(value: unknown): SetupMetadata {
    if (!value || typeof value !== 'object') return this.invalidMetadata()
    const row = value as Record<string, unknown>
    const lookback = row.lookback
    if (
      row.schema !== SETUP_SCHEMA ||
      typeof row.company_id !== 'string' ||
      typeof row.started_by_user_id !== 'string' ||
      !lookback ||
      typeof lookback !== 'object'
    )
      return this.invalidMetadata()
    const kind = (lookback as Record<string, unknown>).kind
    const startDate = (lookback as Record<string, unknown>).start_date
    const selectedSources =
      row.selected_sources === undefined
        ? (['web', 'email', 'asset', 'note'] as CompanySetupSource[])
        : row.selected_sources
    if (
      !['3_months', '6_months', '12_months', 'all', 'custom'].includes(String(kind)) ||
      (startDate !== null && typeof startDate !== 'string') ||
      !Array.isArray(selectedSources) ||
      selectedSources.some(
        (source) => !['web', 'email', 'asset', 'note'].includes(String(source))
      ) ||
      (row.settings_revision !== undefined &&
        (!Number.isInteger(row.settings_revision) || Number(row.settings_revision) < 0)) ||
      (row.instruction !== undefined && typeof row.instruction !== 'string')
    )
      return this.invalidMetadata()
    return {
      schema: SETUP_SCHEMA,
      company_id: row.company_id,
      started_by_user_id: row.started_by_user_id,
      lookback: { kind: kind as CompanySetupLookback, start_date: startDate as string | null },
      selected_sources: [...new Set(selectedSources)] as CompanySetupSource[],
      settings_revision: row.settings_revision === undefined ? 0 : Number(row.settings_revision),
      instruction:
        typeof row.instruction === 'string'
          ? row.instruction
          : 'Research this company using the selected authorized sources.',
      sources: this.parseSourceFlags(row.sources),
      writes: this.parseWriteFlags(row.writes),
    }
  }

  private invalidMetadata(): never {
    throw new OperationError(
      'Company Setup metadata is invalid',
      'COMPANY_SETUP_AUTHORITY_MISMATCH',
      409
    )
  }

  private parseContent(value: unknown): SetupContent {
    const fallback = this.emptyContent(new Date(0).toISOString())
    if (!value || typeof value !== 'object') return fallback
    const row = value as Record<string, unknown>
    const state = ['queued', 'running', 'completed', 'failed'].includes(String(row.state))
      ? (row.state as CompanySetupRunState)
      : 'failed'
    const filled = Array.isArray(row.filled_field_keys)
      ? row.filled_field_keys.filter((field): field is CompanySetupField =>
          SETUP_FIELDS.includes(field as CompanySetupField)
        )
      : []
    return {
      ...fallback,
      state,
      filled_field_keys: filled,
      // Runs from before this list existed have none; they report no undoable fills.
      filled_fields: Array.isArray(row.filled_fields)
        ? row.filled_fields.filter((item): item is SetupFilledField =>
            Boolean(
              item &&
              typeof item === 'object' &&
              SETUP_FIELDS.includes((item as { field?: CompanySetupField }).field!) &&
              typeof (item as { value?: unknown }).value === 'string' &&
              typeof (item as { applied_at?: unknown }).applied_at === 'string'
            )
          )
        : [],
      applied_profile_findings: Array.isArray(row.applied_profile_findings)
        ? row.applied_profile_findings.filter(
            (item): item is SetupContent['applied_profile_findings'][number] =>
              Boolean(
                item &&
                typeof item === 'object' &&
                STRUCTURED_SETUP_FIELDS.includes(
                  (item as { field?: StructuredCompanySetupField })
                    .field as StructuredCompanySetupField
                ) &&
                typeof (item as { applied_at?: unknown }).applied_at === 'string'
              )
          )
        : [],
      source_progress: this.mergeProgress(
        fallback.source_progress,
        row.source_progress && typeof row.source_progress === 'object'
          ? (row.source_progress as Partial<SetupContent['source_progress']>)
          : {}
      ),
      failure_reason: typeof row.failure_reason === 'string' ? row.failure_reason : null,
      cancelled_by_user_id:
        typeof row.cancelled_by_user_id === 'string' ? row.cancelled_by_user_id : null,
      settled_failure_code:
        row.settled_failure_code === 'COMPANY_SETUP_STALLED' ? 'COMPANY_SETUP_STALLED' : null,
      updated_at: typeof row.updated_at === 'string' ? row.updated_at : fallback.updated_at,
    }
  }

  private emptyContent(now: string): SetupContent {
    const source = (): SetupSourceProgress => ({
      trusted_observation_count: 0,
      processed: 0,
      total: null,
      cursor: null,
      complete: false,
      terminal: false,
      coverage_quality: 'unknown',
      reason_codes: ['not_started'],
      observed_source_refs: [],
    })
    return {
      state: 'queued',
      filled_field_keys: [],
      filled_fields: [],
      applied_profile_findings: [],
      source_progress: { web: source(), email: source(), asset: source(), note: source() },
      failure_reason: null,
      cancelled_by_user_id: null,
      settled_failure_code: null,
      updated_at: now,
    }
  }

  private mergeProgress(
    current: SetupContent['source_progress'],
    patch: Partial<SetupContent['source_progress']>
  ) {
    const next = structuredClone(current)
    for (const kind of ['web', 'email', 'asset', 'note'] as const) {
      const value = patch[kind]
      if (!value) continue
      if (!Number.isInteger(value.processed) || value.processed < current[kind].processed) {
        throw new OperationError(
          'Company Setup source progress must be monotonic',
          'VALIDATION_ERROR',
          400
        )
      }
      const processed = value.processed
      const total = value.total == null ? null : Number(value.total)
      if (total !== null && (!Number.isInteger(total) || total < processed)) {
        throw new OperationError('Company Setup source total is invalid', 'VALIDATION_ERROR', 400)
      }
      next[kind] = {
        trusted_observation_count:
          Number.isInteger(value.trusted_observation_count) &&
          Number(value.trusted_observation_count) >= 0
            ? Number(value.trusted_observation_count)
            : 0,
        processed,
        total,
        cursor: typeof value.cursor === 'string' && value.cursor ? value.cursor : null,
        complete: current[kind].complete || value.complete === true,
        terminal: current[kind].terminal || value.terminal === true || value.complete === true,
        coverage_quality: this.parseCoverageQuality(value.coverage_quality),
        reason_codes: this.parseReasonCodes(value.reason_codes),
        observed_source_refs: this.parseObservedSourceRefs(value.observed_source_refs),
        ...(kind === 'email'
          ? {
              contact_index:
                Number.isInteger(value.contact_index) && Number(value.contact_index) >= 0
                  ? Number(value.contact_index)
                  : undefined,
              contacts: this.parseEmailContactProgress(value.contacts),
            }
          : {}),
      }
    }
    return next
  }

  private assertTrustedRunnerActor(actorContext: RequestActorContext): void {
    if (actorContext.actorType !== 'ai_employee' || !actorContext.actorId) {
      throw new OperationError(
        'Company Setup source progress requires the assigned AI employee',
        'FORBIDDEN',
        403
      )
    }
  }

  private trustedSourcePosition(
    run: SetupRunRow,
    metadata: SetupMetadata,
    source: CompanySetupSource,
    progress: SetupSourceProgress
  ): CompanySetupTrustedSourcePosition {
    const contact =
      source === 'email' && progress.contacts
        ? (progress.contacts[progress.contact_index ?? 0] ?? null)
        : null
    return {
      source,
      company_id: run.company_id!,
      creator_user_id: run.creator_user_id!,
      lookback_start: this.lookbackStart(metadata.lookback, run.task_created_at),
      input_cursor: contact?.cursor ?? (source === 'email' ? null : progress.cursor),
      email_contact_id: contact?.contact_id ?? null,
    }
  }

  private emptyEmailContactProgress(contactId: string): SetupEmailContactProgress {
    return {
      contact_id: contactId,
      processed: 0,
      total: null,
      cursor: null,
      complete: false,
      terminal: false,
      coverage_quality: 'unknown',
      reason_codes: ['not_started'],
    }
  }

  private validateTrustedReceipt(receipt: CompanySetupTrustedPageReceipt): void {
    if (!['web', 'email', 'asset', 'note'].includes(receipt.source)) {
      throw new OperationError('Unknown Company Setup source', 'VALIDATION_ERROR', 400)
    }
    if (!Number.isInteger(receipt.page_item_count) || receipt.page_item_count < 0) {
      throw new OperationError('Company Setup page count is invalid', 'VALIDATION_ERROR', 400)
    }
    if (
      receipt.known_total !== null &&
      (!Number.isInteger(receipt.known_total) || receipt.known_total < receipt.page_item_count)
    ) {
      throw new OperationError('Company Setup source total is invalid', 'VALIDATION_ERROR', 400)
    }
    if (receipt.has_more !== Boolean(receipt.next_cursor)) {
      throw new OperationError('Company Setup continuation is invalid', 'VALIDATION_ERROR', 400)
    }
    if (!['complete', 'partial', 'unknown'].includes(receipt.coverage_quality)) {
      throw new OperationError('Company Setup coverage is invalid', 'VALIDATION_ERROR', 400)
    }
    if (
      !Array.isArray(receipt.reason_codes) ||
      receipt.reason_codes.some((reason) => typeof reason !== 'string' || !reason.trim())
    ) {
      throw new OperationError(
        'Company Setup coverage reasons are invalid',
        'VALIDATION_ERROR',
        400
      )
    }
    if (receipt.observed_source_refs !== undefined) {
      if (!Array.isArray(receipt.observed_source_refs)) {
        throw new OperationError(
          'Company Setup source references are invalid',
          'VALIDATION_ERROR',
          400
        )
      }
      for (const reference of receipt.observed_source_refs) {
        if (!reference || typeof reference !== 'object') {
          throw new OperationError(
            'Company Setup source references are invalid',
            'VALIDATION_ERROR',
            400
          )
        }
        if (receipt.source === 'web') {
          if (!reference.url) {
            throw new OperationError(
              'Company Setup web reference is invalid',
              'VALIDATION_ERROR',
              400
            )
          }
          try {
            const parsed = new URL(reference.url)
            if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error()
          } catch {
            throw new OperationError(
              'Company Setup web reference is invalid',
              'VALIDATION_ERROR',
              400
            )
          }
        } else if (!reference.id) {
          throw new OperationError(
            'Company Setup source reference is invalid',
            'VALIDATION_ERROR',
            400
          )
        }
      }
    }
  }

  private advanceTrustedProgress(
    current: SetupSourceProgress,
    receipt: CompanySetupTrustedPageReceipt
  ): SetupSourceProgress {
    if (receipt.source === 'email') return this.advanceTrustedEmailProgress(current, receipt)
    const processed = current.processed + receipt.page_item_count
    const coverage = this.mergeTrustedCoverage(
      current.trusted_observation_count === 0 && current.reason_codes.includes('not_started')
        ? null
        : current,
      receipt
    )
    const webReasons =
      receipt.source === 'web'
        ? [...new Set([...coverage.reasonCodes, 'non_exhaustive_search'])]
        : coverage.reasonCodes
    return {
      trusted_observation_count: current.trusted_observation_count + 1,
      processed,
      total: null,
      cursor: null,
      complete: false,
      terminal: false,
      coverage_quality: receipt.source === 'web' ? 'partial' : coverage.quality,
      reason_codes: webReasons,
      observed_source_refs: this.mergeObservedSourceRefs(
        current.observed_source_refs,
        receipt.observed_source_refs
      ),
    }
  }

  private advanceTrustedEmailProgress(
    current: SetupSourceProgress,
    receipt: CompanySetupTrustedPageReceipt
  ): SetupSourceProgress {
    if (current.terminal) {
      throw new OperationError(
        'Company Setup source is already complete',
        'COMPANY_SETUP_SOURCE_POSITION_STALE',
        409
      )
    }
    const contacts = current.contacts?.map((contact) => ({ ...contact }))
    const contactIndex = current.contact_index ?? 0
    const contact = contacts?.[contactIndex]
    if (!contacts || !contact || receipt.email_contact_id !== contact.contact_id) {
      throw new OperationError(
        'Company Setup email contact position is stale',
        'COMPANY_SETUP_SOURCE_POSITION_STALE',
        409
      )
    }
    if (contact.cursor !== receipt.input_cursor) {
      throw new OperationError(
        'Company Setup source position is stale',
        'COMPANY_SETUP_SOURCE_POSITION_STALE',
        409
      )
    }
    const contactProcessed = contact.processed + receipt.page_item_count
    const contactTotal = this.resolveTrustedTotal(contact.total, receipt.known_total)
    if (contactTotal !== null && contactTotal < contactProcessed) {
      throw new OperationError('Company Setup source total is invalid', 'VALIDATION_ERROR', 400)
    }
    if (!receipt.has_more && contactTotal !== null && contactTotal !== contactProcessed) {
      throw new OperationError('Company Setup source total is incomplete', 'VALIDATION_ERROR', 400)
    }
    const contactCoverage = this.mergeTrustedCoverage(
      contact.processed === 0 && contact.reason_codes.includes('not_started') ? null : contact,
      receipt
    )
    const contactComplete = !receipt.has_more && contactCoverage.quality === 'complete'
    contacts[contactIndex] = {
      ...contact,
      processed: contactProcessed,
      total: contactTotal,
      cursor: receipt.next_cursor,
      complete: contact.complete || contactComplete,
      terminal: !receipt.has_more,
      coverage_quality: contactCoverage.quality,
      reason_codes: contactCoverage.reasonCodes,
    }
    const nextContactIndex = receipt.has_more
      ? contactIndex
      : Math.min(contactIndex + 1, contacts.length)
    const processed = contacts.reduce((sum, item) => sum + item.processed, 0)
    const allTotalsKnown = contacts.every((item) => item.total !== null)
    const complete = contacts.length === 0 || contacts.every((item) => item.complete)
    const terminal = contacts.length === 0 || contacts.every((item) => item.terminal)
    const reasonCodes = [...new Set(contacts.flatMap((item) => item.reason_codes))]
    return {
      trusted_observation_count: current.trusted_observation_count,
      processed,
      total: allTotalsKnown ? contacts.reduce((sum, item) => sum + (item.total ?? 0), 0) : null,
      cursor: contacts[nextContactIndex]?.cursor ?? null,
      complete,
      terminal,
      coverage_quality: complete
        ? 'complete'
        : contacts.some((item) => item.coverage_quality === 'partial')
          ? 'partial'
          : 'unknown',
      reason_codes: reasonCodes,
      observed_source_refs: this.mergeObservedSourceRefs(
        current.observed_source_refs,
        receipt.observed_source_refs
      ),
      contact_index: nextContactIndex,
      contacts,
    }
  }

  private allSourcesTerminal(
    progress: SetupContent['source_progress'],
    selectedSources: readonly CompanySetupSource[]
  ): boolean {
    return selectedSources.every((source) => progress[source].terminal)
  }

  private assertFinalSubmissionReady(
    content: SetupContent,
    selectedSources: readonly CompanySetupSource[]
  ): void {
    const web = content.source_progress.web
    if (!selectedSources.includes('web') || web.trusted_observation_count < 1) {
      throw new OperationError(
        'Company Setup requires a trusted website observation before final submission',
        'COMPANY_SETUP_SOURCE_OBSERVATION_REQUIRED',
        409
      )
    }
    if (selectedSources.includes('email') && !content.source_progress.email.terminal) {
      throw new OperationError(
        'Company Setup email source is not terminal',
        'COMPANY_SETUP_SOURCES_NOT_TERMINAL',
        409
      )
    }
  }

  private freezeObservationSources(
    progress: SetupContent['source_progress'],
    selectedSources: readonly CompanySetupSource[]
  ): SetupContent['source_progress'] {
    const next = { ...progress }
    for (const source of selectedSources) {
      if (source === 'email') continue
      next[source] = { ...next[source], terminal: true }
    }
    return next
  }

  private assertSelectedSource(metadata: SetupMetadata, source: CompanySetupSource): void {
    if (!metadata.selected_sources.includes(source)) {
      throw new OperationError(
        'Company Setup source is not selected for this run',
        'COMPANY_SETUP_SOURCE_NOT_SELECTED',
        409
      )
    }
  }

  private parseSourceFlags(value: unknown): CompanySetupEffectiveSettings['sources'] {
    const legacy = { website: true, email: true, attachments_files: true, notes: true }
    if (!value || typeof value !== 'object') return legacy
    const row = value as Record<string, unknown>
    return {
      website: typeof row.website === 'boolean' ? row.website : legacy.website,
      email: typeof row.email === 'boolean' ? row.email : legacy.email,
      attachments_files:
        typeof row.attachments_files === 'boolean'
          ? row.attachments_files
          : legacy.attachments_files,
      notes: typeof row.notes === 'boolean' ? row.notes : legacy.notes,
    }
  }

  private parseWriteFlags(value: unknown): CompanySetupEffectiveSettings['writes'] {
    if (!value || typeof value !== 'object') {
      return { fill_empty_directly: true, propose_changes: true }
    }
    const row = value as Record<string, unknown>
    return {
      fill_empty_directly:
        typeof row.fill_empty_directly === 'boolean' ? row.fill_empty_directly : true,
      propose_changes: typeof row.propose_changes === 'boolean' ? row.propose_changes : true,
    }
  }

  private effectiveTerminalState(
    run: Pick<SetupRunRow, 'task_status' | 'agent_session_status'>,
    content: Pick<SetupContent, 'state' | 'failure_reason'> &
      Partial<Pick<SetupContent, 'settled_failure_code'>>
  ): {
    state: CompanySetupRunState
    failureCode: CompanySetupFailureCode | null
    failureReason: string | null
  } {
    const failed = (failureCode: CompanySetupFailureCode, fallback: string) => ({
      state: 'failed' as const,
      failureCode,
      failureReason: content.failure_reason ?? fallback,
    })
    if (content.state !== 'completed' && content.settled_failure_code) {
      return failed(
        content.settled_failure_code,
        'Company Setup ended without a result from the AI employee.'
      )
    }
    if (run.task_status === 'cancelled' || run.agent_session_status === 'cancelled') {
      return failed('COMPANY_SETUP_CANCELLED', 'Company Setup was cancelled.')
    }
    if (run.task_status === 'failed' || run.agent_session_status === 'failed') {
      return failed('COMPANY_SETUP_AGENT_FAILED', 'Company Setup failed.')
    }
    if (content.state !== 'completed' && run.agent_session_status === SETUP_SESSION_STALLED) {
      return failed(
        'COMPANY_SETUP_STALLED',
        'Company Setup ended without a result from the AI employee.'
      )
    }
    if (
      content.state !== 'completed' &&
      (run.task_status === 'done' || run.agent_session_status === 'completed')
    ) {
      return failed(
        'COMPANY_SETUP_NO_FINAL_SUBMISSION',
        'Company Setup ended without a final submission.'
      )
    }
    if (content.state === 'failed') {
      return failed('COMPANY_SETUP_FAILED', 'Company Setup failed.')
    }
    return { state: content.state, failureCode: null, failureReason: content.failure_reason }
  }

  private filledFieldsView(content: Pick<SetupContent, 'filled_fields'>) {
    return content.filled_fields.map((entry) => ({
      field: entry.field,
      value: entry.value,
      previous_value: null,
      source_url: typeof entry.source?.url === 'string' ? entry.source.url : null,
      applied_at: entry.applied_at,
      undone_at: entry.undone_at ?? null,
      can_undo: !entry.undone_at,
    }))
  }

  private structuredFindingDisplay(
    finding: Extract<CompanySetupFinding, { field: StructuredCompanySetupField }>
  ): string {
    if (finding.field === 'logo') return finding.proposedValue.sourceUrl
    if (finding.field === 'phone') return finding.proposedValue.value
    const address = finding.proposedValue
    return [
      address.line_1,
      address.line_2,
      [address.postal_code, address.locality].filter(Boolean).join(' '),
      address.region,
      address.country_code,
    ]
      .filter(Boolean)
      .join(', ')
  }

  /**
   * Distinct URLs the agent of this run read successfully (`web_page_read`, or a `web_browse` that
   * returned a page). Counted from the run's own step log, so it is a real page count and not the
   * number of URLs the run merely saw.
   */
  private async pagesRead(tenantId: string, taskId: string): Promise<number> {
    const result = await agentSessionRepository.countCompanySetupReadPages(agentSessionRepository.agentSessionScope(tenantId, this.db), taskId)
    return Number(result.rows[0]?.pages ?? 0)
  }

  private async requireRunForCompany(
    trx: Transaction<Database>,
    tenantId: string,
    companyId: string,
    taskId: string
  ): Promise<SetupRunRow> {
    const row = (await trx
      .selectFrom('task as task')
      .innerJoin('task_result as result', (join) =>
        join
          .onRef('result.task_id', '=', 'task.id')
          .onRef('result.tenant_id', '=', 'task.tenant_id')
      )
      .leftJoin('user_profiles as creator', (join) =>
        join
          .onRef('creator.id', '=', 'task.created_by_user_profile_id')
          .onRef('creator.tenant_id', '=', 'task.tenant_id')
      )
      .select([
        'task.id as task_id',
        'task.status as task_status',
        'task.company_id',
        'task.assigned_agent_id',
        'task.created_by_user_profile_id',
        'creator.user_id as creator_user_id',
        'result.id as result_id',
        'result.status as result_status',
        'result.metadata_json',
        'result.content_json',
        'result.updated_at as result_updated_at',
        'task.created_at as task_created_at',
        SETUP_SESSION_STATUS_SQL.as('agent_session_status'),
      ])
      .where('task.tenant_id', '=', tenantId)
      .where('task.id', '=', taskId)
      .where('task.company_id', '=', companyId)
      .where('task.deleted_at', 'is', null)
      .where('result.deleted_at', 'is', null)
      .where(sql<boolean>`result.metadata_json ->> 'schema' = ${SETUP_SCHEMA}`)
      .orderBy('result.created_at', 'desc')
      .forUpdate('result')
      .executeTakeFirst()) as SetupRunRow | undefined
    if (!row) throw new OperationError('Company Setup run not found', 'NOT_FOUND', 404)
    this.assertRunAuthority(row, this.parseMetadata(row.metadata_json), companyId)
    return row
  }

  private resolveTrustedTotal(current: number | null, received: number | null): number | null {
    if (current !== null && received !== null && current !== received) {
      throw new OperationError('Company Setup source total changed', 'VALIDATION_ERROR', 400)
    }
    return received ?? current
  }

  private mergeTrustedCoverage(
    current: Pick<SetupSourceProgress, 'coverage_quality' | 'reason_codes'> | null,
    receipt: Pick<CompanySetupTrustedPageReceipt, 'coverage_quality' | 'reason_codes'>
  ): { quality: CompanySetupCoverageQuality; reasonCodes: string[] } {
    const reasonCodes = [
      ...new Set([...(current?.reason_codes ?? []), ...receipt.reason_codes]),
    ].filter((reason) => reason !== 'not_started')
    if (!current) return { quality: receipt.coverage_quality, reasonCodes }
    if (current.coverage_quality === 'partial' || receipt.coverage_quality === 'partial') {
      return { quality: 'partial', reasonCodes }
    }
    if (current.coverage_quality === 'unknown' || receipt.coverage_quality === 'unknown') {
      return { quality: 'unknown', reasonCodes }
    }
    return { quality: 'complete', reasonCodes }
  }

  private parseCoverageQuality(value: unknown): CompanySetupCoverageQuality {
    return value === 'complete' || value === 'partial' ? value : 'unknown'
  }

  private parseReasonCodes(value: unknown): string[] {
    return Array.isArray(value)
      ? [
          ...new Set(
            value.filter(
              (reason): reason is string => typeof reason === 'string' && Boolean(reason)
            )
          ),
        ]
      : []
  }

  private parseEmailContactProgress(value: unknown): SetupEmailContactProgress[] | undefined {
    if (!Array.isArray(value)) return undefined
    const contacts: SetupEmailContactProgress[] = []
    for (const row of value) {
      if (!row || typeof row !== 'object') continue
      const item = row as Record<string, unknown>
      if (
        typeof item.contact_id !== 'string' ||
        !Number.isInteger(item.processed) ||
        Number(item.processed) < 0
      )
        continue
      const total = item.total === null ? null : Number(item.total)
      if (total !== null && (!Number.isInteger(total) || total < Number(item.processed))) continue
      contacts.push({
        contact_id: item.contact_id,
        processed: Number(item.processed),
        total,
        cursor: typeof item.cursor === 'string' && item.cursor ? item.cursor : null,
        complete: item.complete === true,
        terminal: item.terminal === true || item.complete === true,
        coverage_quality: this.parseCoverageQuality(item.coverage_quality),
        reason_codes: this.parseReasonCodes(item.reason_codes),
      })
    }
    return contacts
  }

  private parseObservedSourceRefs(
    value: unknown
  ): Array<{ id: string | null; url: string | null }> {
    if (!Array.isArray(value)) return []
    return this.mergeObservedSourceRefs([], value)
  }

  private mergeObservedSourceRefs(
    current: Array<{ id: string | null; url: string | null }>,
    additions: unknown
  ): Array<{ id: string | null; url: string | null }> {
    const refs = new Map(current.map((ref) => [`${ref.id ?? ''}\u0000${ref.url ?? ''}`, ref]))
    if (!Array.isArray(additions)) return [...refs.values()]
    for (const value of additions) {
      if (!value || typeof value !== 'object') continue
      const item = value as { id?: unknown; url?: unknown }
      const id = typeof item.id === 'string' && item.id ? item.id : null
      let url: string | null = null
      if (typeof item.url === 'string' && item.url) {
        try {
          const parsed = new URL(item.url)
          if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') continue
          url = parsed.toString()
        } catch {
          continue
        }
      }
      if (!id && !url) continue
      refs.set(`${id ?? ''}\u0000${url ?? ''}`, { id, url })
    }
    return [...refs.values()]
  }

  private async prepareEmptyLogoFindings(
    tenantId: string,
    taskId: string,
    findings: readonly CompanySetupFinding[],
    actorContext: RequestActorContext
  ): Promise<Map<CompanySetupFinding, string>> {
    const logos = findings.filter(
      (finding): finding is Extract<CompanySetupFinding, { field: 'logo' }> =>
        finding.field === 'logo' && finding.observedCurrentAssetId === null
    )
    if (!logos.length) return new Map()

    const run = await this.db
      .transaction()
      .execute((trx) => this.requireAgentRun(trx, tenantId, taskId, actorContext.actorId!))
    const metadata = this.parseMetadata(run.metadata_json)
    this.assertRunAuthority(run, metadata, run.company_id!)
    if (!metadata.writes.fill_empty_directly) return new Map()
    const lookbackStart = this.lookbackStart(metadata.lookback, run.task_created_at)
    const prepared = new Map<CompanySetupFinding, string>()

    for (const finding of logos) {
      this.validateFinding(finding)
      this.assertSelectedSource(metadata, finding.source.kind)
      const authorizedSource = await this.authorizeFindingSource(
        tenantId,
        run.company_id!,
        run.creator_user_id!,
        finding.source,
        lookbackStart,
        [],
        true
      )
      const profileFinding = this.toProfileFinding(finding, authorizedSource)
      await this.db.transaction().execute(async (trx) => {
        try {
          await this.profiles.applySetupFindingWithinTransaction(
            trx,
            tenantId,
            run.company_id!,
            profileFinding
          )
        } catch (error) {
          if (error instanceof OperationError && error.code === 'COMPANY_PROFILE_LOGO_NOT_READY')
            return
          throw error
        }
      })
      prepared.set(
        finding,
        await this.uploadSetupLogo(
          tenantId,
          run.company_id!,
          run.creator_user_id!,
          finding.proposedValue.sourceUrl
        )
      )
    }
    return prepared
  }

  private async prepareReviewedLogo(
    tenantId: string,
    companyId: string,
    suggestionId: string,
    reviewerUserId: string
  ): Promise<string | null> {
    const suggestion = await this.db
      .selectFrom('ai_suggestion')
      .select(['payload', 'status'])
      .where('tenant_id', '=', tenantId)
      .where('id', '=', suggestionId)
      .where('suggestion_type', '=', 'company_field')
      .where('target_entity_type', '=', 'company')
      .where('target_entity_id', '=', companyId)
      .executeTakeFirst()
    if (!suggestion || suggestion.status !== 'pending') return null
    const payload = this.parseSuggestionPayload(suggestion.payload)
    if (payload.field !== 'logo') return null
    const source = await this.reviewableSource(
      tenantId,
      companyId,
      reviewerUserId,
      payload.source,
      payload.lookback_start
    )
    if (!source.available) {
      throw new OperationError(
        'This Company Setup source is not available to the reviewer',
        'COMPANY_SETUP_SOURCE_UNAVAILABLE',
        409,
        { source_kind: payload.source.kind }
      )
    }
    return this.uploadSetupLogo(
      tenantId,
      companyId,
      reviewerUserId,
      payload.proposed_value.source_url
    )
  }

  private async applyReviewedStructuredProfile(
    trx: Transaction<Database>,
    tenantId: string,
    companyId: string,
    payload: Extract<SuggestionPayload, { field: 'address' | 'phone' }>,
    confidenceScore: number
  ) {
    const finding: CompanyProfileFinding =
      payload.field === 'address'
        ? {
            field: payload.field,
            proposed_value: payload.proposed_value,
            observed_current_fingerprint: payload.current_fingerprint,
            confidence_score: confidenceScore,
            source: payload.source,
          }
        : {
            field: payload.field,
            proposed_value: payload.proposed_value,
            observed_current_fingerprint: payload.current_fingerprint,
            confidence_score: confidenceScore,
            source: payload.source,
          }
    return this.profiles.applySetupFindingWithinTransaction(trx, tenantId, companyId, finding, {
      allowReviewedReplacement: true,
    })
  }

  private assertUniqueFindingFields(findings: readonly CompanySetupFinding[]): void {
    const fields = new Set<CompanySetupField>()
    for (const finding of findings) {
      if (fields.has(finding.field)) {
        throw new OperationError(
          'Company Setup findings must contain at most one value per field',
          'VALIDATION_ERROR',
          400,
          { field: finding.field }
        )
      }
      fields.add(finding.field)
    }
  }

  private async uploadSetupLogo(
    tenantId: string,
    companyId: string,
    creatorUserId: string,
    sourceUrl: string
  ): Promise<string> {
    const downloaded = await this.webReader.readBinaryImage(
      { url: sourceUrl, max_bytes: WEB_BINARY_IMAGE_MAX_BYTES },
      { tenantId, userId: creatorUserId }
    )
    if (downloaded.status !== 'ok') {
      throw new OperationError(
        'The Company Setup logo source could not be read safely',
        'COMPANY_SETUP_SOURCE_UNAVAILABLE',
        409,
        { source_kind: 'web' }
      )
    }
    const processed = await processCompanyLogoImage(
      Buffer.from(downloaded.bytes),
      downloaded.content_type
    )
    const upload = await this.assets.initUpload({
      tenant_id: tenantId,
      owner_id: creatorUserId,
      filename: `company-${companyId}.webp`,
      mime: processed.mime,
      size: processed.bytes.length,
      title: 'Company logo',
      description: 'Processed Company Setup logo',
      entity_links: [{ entity_type: 'company', entity_id: companyId }],
    })
    const response = await this.uploadFetch(upload.signed_upload_url, {
      method: 'PUT',
      headers: { 'content-type': processed.mime },
      body: processed.bytes,
    })
    if (!response.ok) {
      throw new OperationError(
        'Company logo storage upload failed',
        'COMPANY_LOGO_UPLOAD_FAILED',
        502
      )
    }
    await this.assets.finalizeUpload({
      tenant_id: tenantId,
      actor_id: creatorUserId,
      asset_id: upload.asset_id,
      asset_version_id: upload.asset_version_id,
      actual_size: processed.bytes.length,
      detected_mime: processed.mime,
    })
    return upload.asset_id
  }

  private isStructuredFinding(
    finding: CompanySetupFinding
  ): finding is Exclude<CompanySetupFinding, { field: ScalarCompanySetupField }> {
    return STRUCTURED_SETUP_FIELDS.includes(finding.field as StructuredCompanySetupField)
  }

  private isScalarSuggestion(
    payload: SuggestionPayload
  ): payload is Extract<SuggestionPayload, { field: ScalarCompanySetupField }> {
    return SCALAR_SETUP_FIELDS.includes(payload.field as ScalarCompanySetupField)
  }

  private toProfileFinding(
    finding: Exclude<CompanySetupFinding, { field: ScalarCompanySetupField }>,
    source: CompanySetupSourceRef
  ): CompanyProfileFinding {
    if (finding.field === 'address') {
      return {
        field: finding.field,
        proposed_value: finding.proposedValue,
        observed_current_fingerprint: finding.observedCurrentFingerprint,
        confidence_score: finding.confidenceScore,
        source,
      }
    }
    if (finding.field === 'phone') {
      return {
        field: finding.field,
        proposed_value: finding.proposedValue,
        observed_current_fingerprint: finding.observedCurrentFingerprint,
        confidence_score: finding.confidenceScore,
        source,
      }
    }
    return {
      field: finding.field,
      proposed_value: { source_url: finding.proposedValue.sourceUrl },
      observed_current_asset_id: finding.observedCurrentAssetId,
      confidence_score: finding.confidenceScore,
      source,
    }
  }

  private structuredSuggestionPayload(
    finding: Exclude<CompanySetupFinding, { field: ScalarCompanySetupField }>,
    source: CompanySetupSourceRef,
    lookbackStart: string | null,
    taskId: string,
    currentDisplay: string | null
  ): SuggestionPayload {
    const common: SuggestionPayloadBase = {
      schema: FIELD_SUGGESTION_SCHEMA,
      source,
      lookback_start: lookbackStart,
      setup_task_id: taskId,
    }
    if (finding.field === 'address') {
      return {
        ...common,
        field: finding.field,
        current_fingerprint: finding.observedCurrentFingerprint,
        current_display: currentDisplay,
        proposed_value: finding.proposedValue,
      }
    }
    if (finding.field === 'phone') {
      return {
        ...common,
        field: finding.field,
        current_fingerprint: finding.observedCurrentFingerprint,
        current_display: currentDisplay,
        proposed_value: finding.proposedValue,
      }
    }
    return {
      ...common,
      field: finding.field,
      current_asset_id: finding.observedCurrentAssetId,
      current_display: currentDisplay,
      proposed_value: { source_url: source.url! },
    }
  }

  private requiresProfileReview(error: unknown): boolean {
    return (
      error instanceof OperationError &&
      ['COMPANY_PROFILE_NOT_EMPTY', 'COMPANY_PROFILE_LOGO_NOT_READY'].includes(error.code)
    )
  }

  private async structuredCurrentDisplay(
    tenantId: string,
    companyId: string,
    field: StructuredCompanySetupField
  ): Promise<string | null> {
    const profile = await this.profiles.get(companyId, tenantId)
    if (field === 'logo') {
      return profile.logo_asset?.original_filename ?? profile.logo_asset_id
    }
    if (field === 'phone') {
      const primary = profile.phones.find((row) => row.valid_to === null && row.primary)
      const first = profile.phones.find((row) => row.valid_to === null)
      return primary?.value_raw ?? first?.value_raw ?? null
    }
    const primary = profile.addresses.find((row) => row.valid_to === null && row.primary)
    const first = profile.addresses.find((row) => row.valid_to === null)
    const address = primary ?? first
    if (!address) return null
    return [
      address.line_1,
      address.line_2,
      [address.postal_code, address.locality].filter(Boolean).join(' '),
      address.region,
      address.country_code,
    ]
      .filter(Boolean)
      .join(', ')
  }

  private async hasPendingSuggestion(
    trx: Transaction<Database>,
    tenantId: string,
    companyId: string,
    resultId: string,
    field: CompanySetupField
  ): Promise<boolean> {
    const duplicate = await sql<{ id: string }>`select id from public.ai_suggestion
      where tenant_id = ${tenantId}::uuid and suggestion_type = 'company_field'
        and source_entity_type = 'task_result' and source_entity_id = ${resultId}::uuid
        and target_entity_type = 'company' and target_entity_id = ${companyId}::uuid
        and payload ->> 'field' = ${field} and status = 'pending'
      limit 1`.execute(trx)
    return Boolean(duplicate.rows[0])
  }

  private async insertSuggestion(
    trx: Transaction<Database>,
    tenantId: string,
    companyId: string,
    resultId: string,
    payload: SuggestionPayload,
    confidenceScore: number,
    actorContext: RequestActorContext
  ): Promise<void> {
    const createdSuggestion = await trx
      .insertInto('ai_suggestion')
      .values({
        id: crypto.randomUUID(),
        tenant_id: tenantId,
        suggestion_type: 'company_field',
        source_entity_type: 'task_result',
        source_entity_id: resultId,
        target_entity_type: 'company',
        target_entity_id: companyId,
        payload,
        confidence_score: confidenceScore,
        status: 'pending',
        decided_by: null,
        decided_at: null,
        created_at: new Date(),
      })
      .returningAll()
      .executeTakeFirstOrThrow()
    await auditLogService.logMutation(trx, resolveMutationContext(tenantId, actorContext), {
      action: 'create',
      entityType: 'ai_suggestion',
      entityId: createdSuggestion.id,
      revisions: [
        {
          tableName: 'ai_suggestion',
          recordPk: createdSuggestion.id,
          op: 'I',
          before: null,
          after: createdSuggestion as Record<string, unknown>,
        },
      ],
    })
  }

  private validateFinding(finding: CompanySetupFinding) {
    if (!SETUP_FIELDS.includes(finding.field)) {
      throw new OperationError('Unsupported Company Setup field', 'VALIDATION_ERROR', 400)
    }
    if (this.isStructuredFinding(finding)) {
      if (finding.field === 'address') {
        if (!finding.proposedValue.line_1?.trim() && !finding.proposedValue.locality?.trim()) {
          throw new OperationError('Invalid Company Setup address', 'VALIDATION_ERROR', 400)
        }
      } else if (finding.field === 'phone') {
        if (!finding.proposedValue.value?.trim() || finding.proposedValue.value.length > 100) {
          throw new OperationError('Invalid Company Setup phone', 'VALIDATION_ERROR', 400)
        }
      } else {
        try {
          const url = new URL(finding.proposedValue.sourceUrl)
          if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error('protocol')
          if (finding.source.kind !== 'web' || !finding.source.url) throw new Error('source')
          const sourceUrl = new URL(finding.source.url)
          if (sourceUrl.toString() !== url.toString()) throw new Error('source_mismatch')
        } catch {
          throw new OperationError('Invalid Company Setup logo URL', 'VALIDATION_ERROR', 400)
        }
      }
    } else if (!finding.proposedValue.trim() || finding.proposedValue.length > 500) {
      throw new OperationError('Invalid Company Setup value', 'VALIDATION_ERROR', 400)
    }
    if (finding.confidenceScore < 0 || finding.confidenceScore > 1) {
      throw new OperationError('Invalid Company Setup confidence', 'VALIDATION_ERROR', 400)
    }
    if (!['web', 'email', 'asset', 'note'].includes(finding.source.kind)) {
      throw new OperationError('Invalid Company Setup source', 'VALIDATION_ERROR', 400)
    }
  }

  private async authorizeFindingSource(
    tenantId: string,
    companyId: string,
    creatorUserId: string,
    source: CompanySetupSourceRef,
    lookbackStart: string | null,
    observedSourceRefs: ReadonlyArray<{ id: string | null; url: string | null }> = [],
    canonicalWebReadInThisOperation = false
  ): Promise<CompanySetupSourceRef> {
    try {
      if (source.kind === 'web') {
        if (!source.url) throw new Error('missing_url')
        const parsed = new URL(source.url)
        if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') throw new Error('protocol')
        if (
          !canonicalWebReadInThisOperation &&
          !observedSourceRefs.some((reference) => reference.url === parsed.toString())
        )
          throw new Error('web_source_not_observed')
        return { kind: 'web', id: null, url: parsed.toString(), label: source.label ?? null }
      }
      if (!source.id) throw new Error('missing_id')
      if (source.kind === 'email') {
        return await this.authorizeCompanyEmailSource(
          tenantId,
          companyId,
          creatorUserId,
          source.id,
          lookbackStart
        )
      }
      if (source.kind === 'asset') {
        const mailboxAccess = await resolvePreparedObjectMailboxAccess(this.db, { use: 'reading',
          tenantId,
          userId: creatorUserId,
        })
        const asset = await this.assets.getById(tenantId, source.id, {
          mailbox_access: mailboxAccess,
        })
        if (asset.visibility?.scope === PRIVATE_MAIL_ATTACHMENT_VISIBILITY.scope) {
          const occurrences = await this.assets.getAuthorizedMailAttachmentOccurrence(
            tenantId,
            source.id,
            mailboxAccess
          )
          this.assertAnyOccurrenceWithinLookback(occurrences, lookbackStart)
        } else {
          this.assertWithinLookback(asset.created_at, lookbackStart)
        }
        return {
          kind: 'asset',
          id: source.id,
          url: null,
          label: asset.title || asset.original_filename || null,
        }
      }
      if (source.kind === 'note') {
        const note = await this.notes.getById(tenantId, source.id)
        this.assertWithinLookback(note.updated_at, lookbackStart)
        return { kind: 'note', id: source.id, url: null, label: note.title || null }
      }
      throw new Error('unsupported_source')
    } catch {
      throw new OperationError(
        'This Company Setup source is not available to the authorized reader',
        'COMPANY_SETUP_SOURCE_UNAVAILABLE',
        409,
        { source_kind: source.kind }
      )
    }
  }

  private normalizeFindingValue(field: CompanySetupField, value: string) {
    const normalized = value.trim()
    return field === 'website' && normalized && !/^https?:\/\//i.test(normalized)
      ? `https://${normalized}`
      : normalized
  }

  private parseSuggestionPayload(value: unknown): SuggestionPayload {
    if (!value || typeof value !== 'object') {
      throw new OperationError('Company Setup suggestion payload is invalid', 'CONFLICT', 409)
    }
    const payload = value as Record<string, unknown>
    if (
      payload.schema !== FIELD_SUGGESTION_SCHEMA ||
      !SETUP_FIELDS.includes(payload.field as CompanySetupField) ||
      typeof payload.setup_task_id !== 'string' ||
      (payload.lookback_start !== null && typeof payload.lookback_start !== 'string') ||
      !payload.source ||
      typeof payload.source !== 'object'
    ) {
      throw new OperationError('Company Setup suggestion payload is invalid', 'CONFLICT', 409)
    }
    if (SCALAR_SETUP_FIELDS.includes(payload.field as ScalarCompanySetupField)) {
      if (
        typeof payload.proposed_value !== 'string' ||
        (payload.current_value !== null && typeof payload.current_value !== 'string')
      )
        throw new OperationError('Company Setup suggestion payload is invalid', 'CONFLICT', 409)
    } else if (payload.field === 'address') {
      if (
        !payload.proposed_value ||
        typeof payload.proposed_value !== 'object' ||
        (payload.current_fingerprint !== null && typeof payload.current_fingerprint !== 'string') ||
        (payload.current_display !== null && typeof payload.current_display !== 'string') ||
        typeof (payload.proposed_value as Record<string, unknown>).line_1 !== 'string'
      )
        throw new OperationError('Company Setup suggestion payload is invalid', 'CONFLICT', 409)
    } else if (payload.field === 'phone') {
      if (
        !payload.proposed_value ||
        typeof payload.proposed_value !== 'object' ||
        (payload.current_fingerprint !== null && typeof payload.current_fingerprint !== 'string') ||
        (payload.current_display !== null && typeof payload.current_display !== 'string') ||
        typeof (payload.proposed_value as Record<string, unknown>).value !== 'string'
      )
        throw new OperationError('Company Setup suggestion payload is invalid', 'CONFLICT', 409)
    } else if (
      payload.field !== 'logo' ||
      !payload.proposed_value ||
      typeof payload.proposed_value !== 'object' ||
      (payload.current_asset_id !== null && typeof payload.current_asset_id !== 'string') ||
      (payload.current_display !== null && typeof payload.current_display !== 'string') ||
      typeof (payload.proposed_value as Record<string, unknown>).source_url !== 'string' ||
      (payload.source as Record<string, unknown>).kind !== 'web' ||
      typeof (payload.source as Record<string, unknown>).url !== 'string' ||
      (payload.source as Record<string, unknown>).url !==
        (payload.proposed_value as Record<string, unknown>).source_url
    ) {
      throw new OperationError('Company Setup suggestion payload is invalid', 'CONFLICT', 409)
    }
    return payload as unknown as SuggestionPayload
  }

  private suggestionCurrentDisplay(payload: SuggestionPayload): string | null {
    if (this.isScalarSuggestion(payload)) return payload.current_value
    return payload.current_display
  }

  private suggestionProposedDisplay(payload: SuggestionPayload): string {
    if (this.isScalarSuggestion(payload)) return payload.proposed_value
    if (payload.field === 'logo') return payload.proposed_value.source_url
    if (payload.field === 'phone') return payload.proposed_value.value
    return [
      payload.proposed_value.line_1,
      payload.proposed_value.line_2,
      [payload.proposed_value.postal_code, payload.proposed_value.locality]
        .filter(Boolean)
        .join(' '),
      payload.proposed_value.region,
      payload.proposed_value.country_code,
    ]
      .filter(Boolean)
      .join(', ')
  }

  private async reviewableSource(
    tenantId: string,
    companyId: string,
    reviewerUserId: string,
    source: CompanySetupSourceRef,
    lookbackStart: string | null
  ): Promise<{
    kind: CompanySetupSourceRef['kind']
    available: boolean
    label: string | null
    url: string | null
  }> {
    if (source.kind === 'web') {
      let url: string | null = null
      if (source.url) {
        try {
          const parsed = new URL(source.url)
          if (parsed.protocol === 'https:' || parsed.protocol === 'http:') url = parsed.toString()
        } catch {
          url = null
        }
      }
      return {
        kind: source.kind,
        available: url !== null,
        label: url ? (source.label ?? null) : null,
        url,
      }
    }
    if (!source.id) return { kind: source.kind, available: false, label: null, url: null }
    try {
      if (source.kind === 'email') {
        const authorized = await this.authorizeCompanyEmailSource(
          tenantId,
          companyId,
          reviewerUserId,
          source.id,
          lookbackStart
        )
        return { kind: 'email', available: true, label: authorized.label ?? null, url: null }
      }
      if (source.kind === 'asset') {
        const mailboxAccess = await resolvePreparedObjectMailboxAccess(this.db, { use: 'reading',
          tenantId,
          userId: reviewerUserId,
        })
        const asset = await this.assets.getById(tenantId, source.id, {
          mailbox_access: mailboxAccess,
        })
        if (asset.visibility?.scope === PRIVATE_MAIL_ATTACHMENT_VISIBILITY.scope) {
          const occurrences = await this.assets.getAuthorizedMailAttachmentOccurrence(
            tenantId,
            source.id,
            mailboxAccess
          )
          this.assertAnyOccurrenceWithinLookback(occurrences, lookbackStart)
        } else {
          this.assertWithinLookback(asset.created_at, lookbackStart)
        }
        return {
          kind: source.kind,
          available: true,
          label: asset.title || asset.original_filename || null,
          url: null,
        }
      }
      if (source.kind === 'note') {
        const note = await this.notes.getById(tenantId, source.id)
        this.assertWithinLookback(note.updated_at, lookbackStart)
        return {
          kind: source.kind,
          available: true,
          label: note.title || null,
          url: null,
        }
      }
    } catch {
      return { kind: source.kind, available: false, label: null, url: null }
    }
    return { kind: source.kind, available: false, label: null, url: null }
  }

  private async authorizeCompanyEmailSource(
    tenantId: string,
    companyId: string,
    principalUserId: string,
    messageId: string,
    lookbackStart: string | null
  ): Promise<CompanySetupSourceRef> {
    // CompanyService owns the complete, active/current company-contact relation read. This is the
    // same uncapped method behind GET /api/companies/:id/contacts; do not substitute a list page.
    const contacts = await this.companies.getPeople(companyId, tenantId)
    const request = workerScopeRequest(tenantId, principalUserId)
    for (const contact of contacts) {
      let cursor: string | undefined
      const seenCursors = new Set<string>()
      while (true) {
        const result = await this.getCommunicationReader().read(request, contact.id, {
          section: 'messages',
          limit: 100,
          cursor,
          from: lookbackStart ?? undefined,
        })
        const match = result.data?.items.find(
          (item) => item.id === messageId || item.latest_message_id === messageId
        )
        if (match) {
          const backing = await this.emailGateway.readMessageEvidenceBacking({
            tenantId,
            userId: principalUserId,
            messageRef: `email_message:${messageId}`,
          })
          if (!backing) throw new Error('email_backing_unavailable')
          return {
            kind: 'email',
            id: messageId,
            url: null,
            label: match.subject || null,
          }
        }
        if (!result.data?.page_info.has_more) break
        const nextCursor = result.data.page_info.next_cursor
        if (!nextCursor || seenCursors.has(nextCursor)) throw new Error('invalid_continuation')
        seenCursors.add(nextCursor)
        cursor = nextCursor
      }
    }
    throw new Error('company_contact_email_not_found')
  }

  private assertWithinLookback(value: unknown, lookbackStart: string | null): void {
    if (!lookbackStart) return
    const occurredAt = value instanceof Date ? value : new Date(String(value))
    if (Number.isNaN(occurredAt.getTime()) || occurredAt < new Date(lookbackStart)) {
      throw new Error('source_outside_lookback')
    }
  }

  private assertAnyOccurrenceWithinLookback(
    occurrences: Array<{ occurred_at: Date | null }> | null,
    lookbackStart: string | null
  ): void {
    if (!occurrences?.length) throw new Error('mail_attachment_occurrence_unavailable')
    if (!lookbackStart) return

    const dated = occurrences.filter(
      (occurrence): occurrence is { occurred_at: Date } => occurrence.occurred_at instanceof Date
    )
    if (dated.some((occurrence) => occurrence.occurred_at.toISOString() >= lookbackStart)) return
    if (dated.length !== occurrences.length) {
      throw new Error('mail_attachment_occurrence_date_unknown')
    }
    throw new Error('source_outside_lookback')
  }

  private getCommunicationReader(): Pick<ContactCommunicationReadService, 'read'> {
    this.communicationReader ??= new ContactCommunicationReadService(
      this.db,
      communicationCursorSecret()
    )
    return this.communicationReader
  }

  private async suggestionCounts(tenantId: string, companyId: string, taskId: string) {
    const row = await sql<{ total: string; pending: string }>`select count(*)::text as total,
      count(*) filter (where status = 'pending')::text as pending
      from public.ai_suggestion where tenant_id = ${tenantId}::uuid
        and suggestion_type = 'company_field' and target_entity_type = 'company'
        and target_entity_id = ${companyId}::uuid and payload ->> 'setup_task_id' = ${taskId}`.execute(
      this.db
    )
    return { total: Number(row.rows[0]?.total ?? 0), pending: Number(row.rows[0]?.pending ?? 0) }
  }

  private async proposalCount(tenantId: string, companyId: string, taskId: string) {
    const row = await sql<{ total: string }>`select count(*)::text as total from public.ai_proposal
      where tenant_id = ${tenantId}::uuid and company_id = ${companyId}::uuid
        and performance_metrics ->> 'company_setup_task_id' = ${taskId}`.execute(this.db)
    return Number(row.rows[0]?.total ?? 0)
  }

  private emptySummary() {
    return { fields_filled: 0, rows_to_review: 0, proposals: 0, suggestions_total: 0 }
  }
}

export const companySetupService = new CompanySetupService()
