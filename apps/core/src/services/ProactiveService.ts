import { toStoredThought } from './ProactiveThoughtAge'
import { normalizeLegacyToolName } from '@sara/contracts'
import { withChatSender } from './chat/ChatSenderParams'
import * as agentSessionRepository from '../db/repositories/agentSession'
import { claimWakeEnqueueCheck, findLatestProactiveWake, findPendingProactiveWake, findLastTwoWakeSlotOutcomes, findProactiveWakeRetry, listExhaustedProactiveWakePage, reconcileProactiveWake } from '../db/repositories/agentSessionEvents'
import {
  loadCanonicalPromptPreferences,
  resolveCanonicalPromptTemporalContext,
  resolveServerTimeZone,
} from '../ai-employees/canonical/promptContext'
import { resetTerminalChatSessionForNextRun } from './chat/ChatSessionRecoveryService'
import { canonicalAgentToolRegistryEntries } from '../ai-employees/canonical/tools/registry'
import { getCanonicalAgentChatToolSurface } from '../ai-employees/canonical/tools/surfaces/chat'
import { loadChatCapabilities } from '../ai-employees/canonical/sources/chat/capabilities'
import { listTenantCatalogModels } from './ApiKeyService'
import { AgentRuntimeService } from './AgentRuntimeService'
import { captureProactiveDelta, captureProactiveSourceInformation, snapshotProactiveSourceDisclosure } from './ProactiveDelta'
import { captureProactiveOwnerMessages } from './ProactiveOwnerMessages'
import { formatProactiveWakeText, PROACTIVE_WAKE_FORMAT_VERSION, type ProactiveSearchFailure } from './ProactiveWakeText'
import { canonicalJcs } from '../artifacts/canonicalization'
import { stripToolBrokerPagingForModel } from '../toolbroker/ToolBrokerPageView'
import { parseCanonicalAgentToolError } from '../ai-employees/canonical/tools/contracts/errors'
import { buildProactiveNotebookReference } from './ProactiveNotebookReference'
import { prepareProactiveWakeDetail, readProactiveWakeDetail } from './ProactiveWakeDetail'
import { archiveProactiveWakeDetails } from './ProactiveWakeDetailArchive'
import { readFactCheckExamples } from './BResultStatementVerifier'
import { evaluateProactiveDailyLimit, notifyProactiveDailyLimit, readDailyLimitProvenance } from './ProactiveDailyLimit'
import { readBackgroundActions, readBackgroundObjects, readBackgroundDeliveredDocuments, readBackgroundThoughts, retainBackgroundThoughtSourceDisclosure } from './read-adapters/BackgroundWorkReadAdapter'
import { randomUUID } from 'node:crypto'
import { sql, type Kysely } from 'kysely'
import { z } from 'zod'
import {
  lockProactive,
  readProactiveBinding,
  proactivePatchSchema,
  changeProactiveTopicStop,
  PROACTIVE_KEY,
  type ProactiveSettings,
  type ProactivePatch,
} from './ProactivePolicy'
export {
  proactivePatchSchema,
  type ProactiveSettings,
  type ProactivePatch,
} from './ProactivePolicy'
import { getDatabase, type Database } from '../config/database'
import { getDefaultNewChatAgentLoopVersionId } from '../ai-employees/registry'
import { withSessionWakeCause } from '../ai-employees/canonical/runtime/SessionWakeInbox'
import { AgentService } from './AgentService'
import { ChatService } from './ChatService'
import { createChatSession } from './chat/createChatSession'
import { ChatTurnLifecycleService } from './chat/ChatTurnLifecycleService'
import { OperationError } from '../utils/errors'
import { normalizeProactiveIntervalMinutes } from './ProactiveInterval'
import { latestProactiveSlot, proactiveCadenceKey, proactiveConfirmationMs, PROACTIVE_WAKE_MAX_ATTEMPTS, PROACTIVE_WAKE_RETRY_MS, PROACTIVE_WAKE_CHECK_MS, type ProactiveWakeSlot } from './ProactiveWakeReliability'
import { writeSettingsMutationAudit } from '../settings/SettingsAuditService'
import type { AiEmployeeRunJobData } from '../queues'
import { auditLogService } from './logging/AuditLogService'
import { getDatabaseTenantContext, runWithDatabaseTenantContext } from './DatabaseTenantContext'
import { CANONICAL_ACTION_CLASSES } from '../ai-employees/canonical/tools/metadata'
import { PROACTIVE_AUTONOMY_DEFAULTS, readProactiveAutonomyPolicy, resolveProactiveAutonomyClass } from './ProactiveAutonomy'

type ProactiveCaptureConflicts = Partial<Record<
  'PROACTIVE_CAPTURE_STALE' | 'PROACTIVE_SOURCE_CHANGED_DURING_CAPTURE',
  { occurrences: number; retries: number }
>>

type ProactiveWakeReceipt = { status: 'disabled' | 'not_due' | 'queued' | 'already_running' | 'failed' | 'daily_limit' | 'daily_cost_unavailable'; wake_id: string | null }

const viennaReviewClock = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/Vienna', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', hourCycle: 'h23',
})

/** The local Monday date identifies the review even when the week crosses a UTC year boundary. */
function proactiveSelfReviewWeek(now: Date): string | undefined {
  const { year, month, day, hour } = Object.fromEntries(
    viennaReviewClock.formatToParts(now).map(part => [part.type, Number(part.value)]),
  )
  const localDay = new Date(Date.UTC(year!, month! - 1, day!))
  const weekday = localDay.getUTCDay()
  if (weekday === 0 || weekday === 6 || hour! < 7 || hour! >= 20) return
  localDay.setUTCDate(localDay.getUTCDate() - weekday + 1)
  return localDay.toISOString().slice(0, 10)
}

/** Wake-failure bell text: a readable date (Vienna) and a plain reason, never an ISO stamp or a code. */
function readableWakeTime(value: unknown): string {
  const date = new Date(String(value))
  if (Number.isNaN(date.getTime())) return 'unbekannt'
  return new Intl.DateTimeFormat('de-AT', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: 'Europe/Vienna' }).format(date)
}
function plainWakeFailureReason(code: unknown): string {
  if (code === 'worker_failed') return 'Der Hintergrunddienst ist ausgefallen'
  if (code === 'wake_start_unconfirmed') return 'Der Hintergrunddienst hat nicht rechtzeitig gestartet'
  return 'Der Grund wird in den Details festgehalten'
}

function searchRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value === 'string') {
    try { value = JSON.parse(value) } catch { return null }
  }
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : null
}

type SearchStep = Awaited<ReturnType<typeof agentSessionRepository.listSettledCanonicalSearchStepsPage>>['rows'][number]

function settledSearchOutcome(step: SearchStep): ProactiveSearchFailure['reason'] | 'success' | null {
  const stored = searchRecord(step.result_json)
  const raw = stored?.tool_result ?? stored
  const envelope = searchRecord(raw)
  const result = searchRecord(envelope?.result) ?? envelope
  if (envelope?.status === 'not_executed' || envelope?.executed === false ||
      result?.status === 'not_executed' || result?.executed === false ||
      envelope?.error_code === 'REPEATED_UNSUCCESSFUL_SEARCH') return null

  const meta = searchRecord(result?.read_adapter_meta)
  const readOutcome = searchRecord(meta?.read_outcome ?? result?.read_outcome ?? envelope?.read_outcome)
  if ([envelope?.status, result?.status, readOutcome?.status].some(status => status === 'deadline' || status === 'timed_out') ||
      searchRecord(meta?.answerability)?.reason_code === 'read_deadline_exceeded')
    return 'deadline'
  if (readOutcome?.status === 'index_lag') return 'index_lag'

  const errorOptions = { includeStatusErrorObject: true }
  const failure = parseCanonicalAgentToolError(typeof raw === 'string' ? raw : JSON.stringify(raw), errorOptions) ??
    (result && result !== envelope ? parseCanonicalAgentToolError(JSON.stringify(result), errorOptions) : null)
  if (step.result_status === 'error' || failure) {
    const broker = searchRecord(failure?.detected?.tool_broker_error)
    const kind = broker?.error_class
    const code = failure?.error_code
    if (kind === '23514' || kind === 'READ_INTERNAL_DEFECT') return 'internal'
    if (kind === 'READ_TIME_BUDGET_EXCEEDED') return 'deadline'
    if (['READ_NOT_PERMITTED', 'AUTHORIZATION_DENIED', 'PROVIDER_AUTH_REJECTED', 'AUTH_EXPIRED'].includes(String(kind)) ||
        code === 'PERMISSION_DENIED' || code === 'POLICY_DENIED')
      return 'access'
    if (code === 'SCHEMA_VALIDATION_FAILED') return 'rejected'
    return code === 'UPSTREAM_TIMEOUT' ? 'deadline' : code === 'UPSTREAM_UNAVAILABLE' ? 'unavailable' : 'failed'
  }

  if (['unknown', 'unavailable', 'failed', 'error'].includes(String(result?.status)))
    return 'incomplete'
  if (step.result_status !== 'success') return null
  // An ordinary page (including a complete empty result) can supersede an earlier failure.
  if (result?.status === 'partial' && (!Array.isArray(result.records) || result.records.length === 0)) return null
  return result ? 'success' : null
}

async function readProactiveSearchFailures(
  scope: Parameters<typeof agentSessionRepository.listSettledCanonicalSearchStepsPage>[0],
  userId: string, settings: ProactiveSettings, since: Date | null, before: Date,
): Promise<ProactiveSearchFailure[]> {
  const seen = new Set<string>()
  const failures: ProactiveSearchFailure[] = []
  let after: string | null = null
  do {
    const page = await agentSessionRepository.listSettledCanonicalSearchStepsPage(scope, {
      sessionId: settings.session_id, userId, after,
      proactiveHistory: { threadId: settings.thread_id, agentId: settings.agent_id, since, before },
    })
    for (const step of page.rows) {
      const request = searchRecord(step.normalized_input_json ?? step.input_json)
      if (!request || !step.completed_at) continue
      const { status_message: _presentation, ...selector } = request
      const identity = canonicalJcs([step.tool_key, selector])
      if (seen.has(identity)) continue
      const outcome = settledSearchOutcome(step)
      if (!outcome) continue
      seen.add(identity)
      if (outcome !== 'success') failures.push({
        reason: outcome, tool: step.tool_key, at: step.completed_at.toISOString(),
        selector: stripToolBrokerPagingForModel(selector) as Record<string, unknown>,
      })
    }
    after = page.next
  } while (after)
  return failures
}

export class ProactiveService {
  constructor(private db = getDatabase()) {}
  private async mutate<T>(
    tenantId: string,
    userId: string,
    fn: (db: Kysely<Database>, settings: ProactiveSettings) => Promise<T>,
    initialize = true
  ) {
    const write = async (db: Kysely<Database>) => {
      await lockProactive(db, tenantId, userId)
      const membership = await db
        .selectFrom('user_roles')
        .select('user_id')
        .where('tenant_id', '=', tenantId)
        .where('user_id', '=', userId)
        .where('role', 'in', ['admin', 'user'])
        .executeTakeFirst()
      if (!membership) throw new OperationError('Forbidden', 'FORBIDDEN', 403)
      const row = await db
        .selectFrom('user_settings')
        .select('value')
        .where('tenant_id', '=', tenantId)
        .where('user_id', '=', userId)
        .where('key', '=', PROACTIVE_KEY)
        .executeTakeFirst()
      let settings = row?.value as ProactiveSettings | undefined
      // Old stored cadences (5..14 min, 45 min, ...) are read as the nearest offered option.
      if (settings) settings = { ...settings, interval_minutes: normalizeProactiveIntervalMinutes(settings.interval_minutes) }
      if (!settings) {
        if (!initialize) throw new OperationError('Proactive is not initialized.', 'PROACTIVE_NOT_INITIALIZED', 404)
        const agent = await new AgentService(db).create({
          tenant_id: tenantId,
          name: 'SARA Proactive',
          role: 'communicator',
          capabilities: [],
          active_projects: [],
          status: 'active',
          created_by: 'user',
          default_role_id: null,
          policy_id: null,
          personality_profile_id: null,
          llm_profile_id: null,
          hat_id: null,
          avatar_storage_bucket: null,
          avatar_storage_path: null,
          avatar_content_type: null,
          avatar_uploaded_at: null,
        })
        const version = getDefaultNewChatAgentLoopVersionId()
        const thread = await new ChatService(db).createThread({
          tenant_id: tenantId,
          owner_user_id: userId,
          visibility: 'private',
          assigned_agent_id: agent.id,
          agent_loop_version: version,
          title: 'Proactive',
          context_type: 'none',
          context_id: null,
          detected_entities: [],
          hat_id: null,
          current_mode: 'standard',
          is_archived: false,
        })
        const session = await createChatSession(db, tenantId, thread.id, agent.id, version)
        if (!session) throw new Error('PROACTIVE_SESSION_CREATE_FAILED')
        settings = {
          schema: 'sara.proactive.settings.v1',
          enabled: false,
          prepare_mail_drafts: true,
          fact_check: true,
          interval_minutes: 15,
          system_prompt: '',
          wake_prompt: '',
          model: null,
          tool_denylist: [],
          delta_sources: { mail: true, tasks: true, knowledge: true, activity: true },
          agent_id: agent.id,
          thread_id: thread.id,
          session_id: session.id,
          config_revision: 0,
          last_successful_wake_at: null,
          last_wake_id: null,
          delta_started_at: new Date().toISOString(),
          activated_at: null,
        }
        await db
          .insertInto('user_settings')
          .values({
            id: randomUUID(),
            tenant_id: tenantId,
            user_id: userId,
            key: PROACTIVE_KEY,
            value: settings,
            created_at: new Date(),
            updated_at: new Date(),
          })
          .execute()
      }
      const result = await fn(db, settings)
      const after = await db.selectFrom('user_settings').select('value')
        .where('tenant_id', '=', tenantId).where('user_id', '=', userId)
        .where('key', '=', PROACTIVE_KEY).executeTakeFirst()
      if (JSON.stringify(row?.value ?? null) !== JSON.stringify(after?.value ?? null)) {
        const actor = getDatabaseTenantContext()
        await writeSettingsMutationAudit(db, { tenantId, scope: 'user',
          actorUserId: actor?.tenantId === tenantId ? actor.userId : null,
          actorKind: actor?.tenantId === tenantId && actor.userId && actor.tenantRole !== 'worker' && !actor.canonicalAgentOperation ? 'user' : 'service',
          capability: 'proactive.settings', settingKey: PROACTIVE_KEY,
          operation: row ? 'update' : 'create', beforeValue: row?.value, afterValue: after?.value,
          reason: actor?.canonicalAgentOperation ? 'proactive.agent_mutation' : actor?.tenantRole === 'worker' ? 'proactive.scheduler_mutation' : 'proactive.settings_mutation',
          correlationId: actor?.canonicalAgentOperation?.runId,
          revision: (after?.value as ProactiveSettings | undefined)?.config_revision })
      }
      return result
    }
    return this.db.isTransaction ? write(this.db) : this.db.transaction().execute(write)
  }
  async getOrInitialize(tenantId: string, userId: string) {
    return this.envelope(this.db, tenantId, userId, await this.getOrInitializeSettings(tenantId, userId))
  }
  async getOrInitializeSettings(tenantId: string, userId: string) {
    // Existing bindings are reads; only the first initialization needs the writer lock.
    const existing = await this.readSettings(tenantId, userId)
    return existing ?? await this.mutate(tenantId, userId, async (_db, value) => value)
  }
  private async readSettings(tenantId: string, userId: string) {
    const member = await this.db.selectFrom('user_roles').select('user_id')
      .where('tenant_id', '=', tenantId).where('user_id', '=', userId)
      .where('role', 'in', ['admin', 'user']).executeTakeFirst()
    if (!member) throw new OperationError('Forbidden', 'FORBIDDEN', 403)
    const row = await this.db.selectFrom('user_settings').select('value')
      .where('tenant_id', '=', tenantId).where('user_id', '=', userId)
      .where('key', '=', PROACTIVE_KEY).executeTakeFirst()
    if (!row) return null
    const value = row.value as ProactiveSettings
    return { ...value, interval_minutes: normalizeProactiveIntervalMinutes(value.interval_minutes) }
  }
  private async pendingWake(db: Kysely<Database>, tenantId: string, settings: ProactiveSettings, excludeId?: string) {
    const pending = await agentSessionRepository.proactivePendingUnstartedWake(agentSessionRepository.agentSessionScope(tenantId, db), settings.session_id, excludeId)
    const active = await agentSessionRepository.proactiveActiveSessionRun(agentSessionRepository.agentSessionScope(tenantId, db), settings.session_id)
    if (!pending) return null
    return { status: active ? 'already_running' as const : 'queued' as const, wake_id: pending?.id ?? null }
  }
  /** The UI owns Pause/Stop/drain. Rotation itself never cancels or deletes work. */
  async resetSession(tenantId: string, userId: string, expectedRevision: number) {
    return this.mutate(tenantId, userId, async (db, settings) => {
      if (settings.config_revision !== expectedRevision)
        throw new OperationError('Settings changed; reload before resetting.', 'PROACTIVE_STALE_REVISION', 409)
      if (settings.enabled)
        throw new OperationError('Pause automation before resetting.', 'PROACTIVE_RESET_REQUIRES_PAUSE', 409)
      await readProactiveBinding(db, tenantId, settings.thread_id, userId)
      const { lockProactiveThoughts, PROACTIVE_THOUGHT_EVENT } = await import('./ProactiveThoughtService')
      await lockProactiveThoughts(db, { tenantId, userId })
      const session = await agentSessionRepository.proactiveLockResetSession(agentSessionRepository.agentSessionScope(tenantId, db), settings.session_id)
        .catch((error) => {
          if ((error as { code?: string }).code === '55P03')
            throw new OperationError('The current conversation is settling.', 'PROACTIVE_RESET_BUSY', 409)
          throw error
        })
      const pending = await db.selectFrom('chat_turn').select('id')
        .where('tenant_id', '=', tenantId).where('thread_id', '=', settings.thread_id)
        .where('status', 'in', ['queued', 'dispatching', 'running', 'background']).executeTakeFirst()
      const unfinishedRun = await agentSessionRepository.proactiveUnfinishedSessionRun(agentSessionRepository.agentSessionScope(tenantId, db), settings.session_id)
      // A source message can commit before its asynchronous turn preparation. The shared
      // source-commit lock prevents a new message appearing after this final admission check.
      const unadmitted = await db.selectFrom('chat_messages as message').select('message.id')
        .where('message.thread_id', '=', settings.thread_id).where('message.role', '=', 'user')
        .where('message.deleted_at', 'is', null)
        .where(sql<boolean>`NOT EXISTS (SELECT 1 FROM chat_turn turn WHERE turn.tenant_id=${tenantId}::uuid
          AND turn.thread_id=message.thread_id AND turn.user_message_id=message.id
          AND turn.status IN ('completed','cancelled','failed'))`).executeTakeFirst()
      const admission = await db.selectFrom('agent_session_pending_event').select('id')
        .where('tenant_id', '=', tenantId).where('session_id', '=', settings.session_id)
        .where('event_type', '=', 'proactive.wakeup').where('processed_at', 'is', null)
        .where(sql<boolean>`event_payload->>'admission_state'='pending'`).executeTakeFirst()
      if (session.active_run_id || session.lock_status === 'processing' || pending || unfinishedRun || unadmitted || admission)
        throw new OperationError('Wait for the current conversation work to finish.', 'PROACTIVE_RESET_BUSY', 409)
      const now = new Date(), version = getDefaultNewChatAgentLoopVersionId()
      const thread = await new ChatService(db).createThread({
        tenant_id: tenantId, owner_user_id: userId, visibility: 'private',
        assigned_agent_id: settings.agent_id, agent_loop_version: version, title: 'Proactive',
        context_type: 'none', context_id: null, detected_entities: [], hat_id: null,
        current_mode: 'standard', is_archived: false,
      })
      const freshSession = await createChatSession(db, tenantId, thread.id, settings.agent_id, version)
      if (!freshSession) throw new Error('PROACTIVE_SESSION_CREATE_FAILED')
      await db.updateTable('agent_session_pending_event').set({ session_id: freshSession.id })
        .where('tenant_id', '=', tenantId).where('session_id', '=', settings.session_id)
        .where('event_type', '=', PROACTIVE_THOUGHT_EVENT).execute()
      const next: ProactiveSettings = { ...settings, enabled: false,
        thread_id: thread.id, session_id: freshSession.id, config_revision: settings.config_revision + 1,
        last_wake_id: null, last_successful_wake_at: null, activated_at: null, delta_started_at: now.toISOString() }
      await db.updateTable('user_settings').set({ value: next, updated_at: now })
        .where('tenant_id', '=', tenantId).where('user_id', '=', userId).where('key', '=', PROACTIVE_KEY).execute()
      await db.updateTable('chat_threads').set({ is_archived: true, updated_at: now })
        .where('tenant_id', '=', tenantId).where('id', '=', settings.thread_id).execute()
      await agentSessionRepository.proactiveRetireSessionSchedule(agentSessionRepository.agentSessionScope(tenantId, db), settings.session_id, now)
      const bindingReceipt = (value: ProactiveSettings) => ({ agent_id: value.agent_id,
        thread_id: value.thread_id, session_id: value.session_id, config_revision: value.config_revision, enabled: value.enabled })
      const settingsRow = await db.selectFrom('user_settings').select('id')
        .where('tenant_id', '=', tenantId).where('user_id', '=', userId).where('key', '=', PROACTIVE_KEY).executeTakeFirstOrThrow()
      await auditLogService.logMutation(db, { tenantId, actorType: 'user', actorId: userId,
        traceId: randomUUID(), source: 'proactive:session_reset' }, {
        action: 'update', entityType: 'chat_thread', entityId: settings.thread_id,
        revisions: [
          { tableName: 'chat_threads', recordPk: settings.thread_id, op: 'U',
            before: { is_archived: false }, after: { is_archived: true } },
          { tableName: 'user_settings', recordPk: settingsRow.id, op: 'U',
            before: { value: bindingReceipt(settings) }, after: { value: bindingReceipt(next) } },
        ],
      })
      return this.envelope(db, tenantId, userId, next)
    }, false)
  }
  private async envelope(
    db: Kysely<Database>,
    tenantId: string,
    userId: string,
    settings: ProactiveSettings
  ) {
    await readProactiveBinding(db, tenantId, settings.thread_id, userId)
    const session = await agentSessionRepository.requireAgentSessionDetail(agentSessionRepository.agentSessionScope(tenantId, db), settings.session_id)
    const [models, capabilities, model, factCheckExamples] = await Promise.all([
      listTenantCatalogModels({ tenantId, db }),
      loadChatCapabilities(db, tenantId),
      new AgentRuntimeService(db)
        .resolveAgentModelRuntimeForUser(tenantId, settings.agent_id, userId, settings.model)
        .then((runtime) => ({ model: runtime.model, status: 'available' as const, error: null }))
        .catch((error) => ({
          model: null,
          status: 'unavailable' as const,
          error: error instanceof OperationError ? error.code : 'AI_RUNTIME_MODEL_NOT_CONFIGURED',
        })),
      readFactCheckExamples(db, { tenantId, userId }),
    ])
    const surface = getCanonicalAgentChatToolSurface(capabilities, tenantId)
    const allowed = new Set(surface.tools.map((tool) => tool.name))
    const lastWake = await db
      .selectFrom('agent_session_pending_event')
      .select(['id', 'created_at', 'processed_at'])
      .where('tenant_id', '=', tenantId)
      .where('session_id', '=', settings.session_id)
      .where('event_type', '=', 'proactive.wakeup')
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      // executeTakeFirst adds no LIMIT: without it every wake row streams to Core.
      .limit(1)
      .executeTakeFirst()
    const lastSuccess = await db
      .selectFrom('agent_session_pending_event')
      .modifyFront(sql`/* proactive_wake_last_completed_v2 */`)
      .select('event_payload')
      .where('tenant_id', '=', tenantId)
      .where('session_id', '=', settings.session_id)
      .where('event_type', '=', 'proactive.wakeup')
      .where('processed_at', 'is not', null)
      .where('outcome', '=', 'completed')
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .limit(1)
      .executeTakeFirst()
    const toolDenylist = [...new Set(settings.tool_denylist.map(normalizeLegacyToolName))]
    const lifecycleSettings = {
      ...settings,
      tool_denylist: toolDenylist,
      autonomy: { ...PROACTIVE_AUTONOMY_DEFAULTS, ...settings.autonomy },
      autonomy_saved_at: settings.autonomy_saved_at ?? null,
      send_delay_minutes: settings.send_delay_minutes ?? 10,
      prepare_mail_drafts: settings.prepare_mail_drafts !== false,
      fact_check: settings.fact_check !== false,
      idle_reading: settings.idle_reading ?? { enabled: true, max_items: 3 },
      last_successful_wake_at: lastSuccess?.event_payload?.completed_at ?? null,
    }
    const autonomyPolicy = await readProactiveAutonomyPolicy(db,
      { tenantId, userId, toolKey: 'proactive_settings_preview', action_class: 'H1' }, settings)
    return {
      settings: lifecycleSettings,
      fact_check_examples: factCheckExamples,
      effective_autonomy: CANONICAL_ACTION_CLASSES.map(action_class => {
        const resolution = resolveProactiveAutonomyClass({ ...autonomyPolicy, action_class })
        return { ...resolution, saved: settings.autonomy?.[action_class] ?? null,
          effective: resolution.decision === 'allow' ? 'self' as const
            : resolution.decision === 'deny' ? 'never' as const : 'ask' as const }
      }),
      config_revision: settings.config_revision,
      session,
      needs_setup: !settings.system_prompt.trim() && settings.include_sara_persona !== true,
      effective_model: model,
      models: models.filter((candidate) => candidate.chat_available && candidate.selection_model),
      effective_tools: canonicalAgentToolRegistryEntries
        .filter((entry) => entry.scopes.includes('chat'))
        .map((entry) => {
          const gate = surface.gatedTools.find(item => item.tool === entry.name)
          return {
            name: entry.name,
            available: allowed.has(entry.name),
            blocked_by_user: toolDenylist.includes(entry.name),
            blocked_by_platform: !allowed.has(entry.name),
            reason_code: toolDenylist.includes(entry.name) ? 'proactive_user_denied'
              : !allowed.has(entry.name) ? gate?.reason ?? 'not_offered' : null,
            authorization_code: 'existing_rights_rechecked',
          }
        }),
      last_wake: lastWake ?? null,
    }
  }
  async changeTopicStop(tenantId: string, userId: string, input: {
    action: 'stop' | 'resume'; description: string; source_refs: string[]
  }) {
    return this.mutate(tenantId, userId, async (db, settings) => {
      await readProactiveBinding(db, tenantId, settings.thread_id, userId)
      const result = changeProactiveTopicStop(settings.topic_stops ?? [], input)
      if (result.changed) await db.updateTable('user_settings').set({
        value: { ...settings, topic_stops: result.stops, config_revision: settings.config_revision + 1 },
        updated_at: new Date(),
      }).where('tenant_id', '=', tenantId).where('user_id', '=', userId).where('key', '=', PROACTIVE_KEY).execute()
      return { changed: result.changed, stop: result.stop, topic_stop_count: result.stops.length }
    })
  }
  async updateSettings(
    tenantId: string,
    userId: string,
    expectedRevision: number,
    patch: ProactivePatch
  ) {
    return this.mutate(tenantId, userId, async (db, settings) => {
      if (expectedRevision !== settings.config_revision)
        throw new OperationError(
          'Settings changed; reload before saving.',
          'PROACTIVE_STALE_REVISION',
          409
        )
      const validated = proactivePatchSchema.parse(patch)
      const knownTools = new Set(
        canonicalAgentToolRegistryEntries.map((tool) => tool.name as string)
      )
      if (validated.tool_denylist?.some((name) => !knownTools.has(name)))
        throw new OperationError('Unknown tool name.', 'PROACTIVE_TOOL_UNKNOWN', 400)
      if (validated.model) {
        const models = await listTenantCatalogModels({ tenantId, db })
        if (
          !models.some((model) => model.selection_model === validated.model && model.chat_available)
        )
          throw new OperationError(
            'Model is not available for this workspace.',
            'MODEL_NOT_APPROVED',
            400
          )
      }
      const next: ProactiveSettings = {
        ...settings,
        ...validated,
        ...(validated.autonomy !== undefined ? {
          autonomy: { ...PROACTIVE_AUTONOMY_DEFAULTS, ...settings.autonomy, ...validated.autonomy },
          autonomy_saved_at: settings.autonomy_saved_at ?? new Date().toISOString(),
        } : {}),
        schedule: validated.schedule === null ? undefined : validated.schedule ?? settings.schedule,
        config_revision: settings.config_revision + 1,
        activated_at:
          ((validated.enabled === true && !settings.enabled) ||
            ('interval_minutes' in validated && validated.interval_minutes !== settings.interval_minutes) || 'schedule' in validated)
            ? new Date().toISOString()
            : settings.activated_at,
      }
      if (['schedule', 'daily_limit_usd', 'notify', 'idle_reading', 'autonomy', 'send_delay_minutes'].some(key => key in validated)) next.schema = 'sara.proactive.settings.v2'
      if (validated.schedule === null) delete next.schedule
      if ('daily_limit_usd' in validated) delete next.paused_until
      if (validated.schedule) await this.nextScheduledWake(tenantId, userId, next, new Date())
      if (next.enabled && !next.system_prompt.trim() && next.include_sara_persona !== true)
        throw new OperationError('Save a system prompt first.', 'PROACTIVE_NEEDS_SETUP', 400)
      await readProactiveBinding(db, tenantId, settings.thread_id, userId)
      await db
        .updateTable('user_settings')
        .set({ value: next, updated_at: new Date() })
        .where('tenant_id', '=', tenantId)
        .where('user_id', '=', userId)
        .where('key', '=', PROACTIVE_KEY)
        .execute()
      if (!next.enabled) {
        await db.updateTable('agent_session_pending_event').set({ processed_at: new Date(), disposition: 'superseded',
          event_payload: sql`event_payload || jsonb_build_object('outcome','cancelled',
            'admission_state','superseded','failure_code','proactive_paused', 'completed_at', ${new Date().toISOString()}::text)`,
        }).where('tenant_id', '=', tenantId).where('session_id', '=', settings.session_id)
          .where('event_type', '=', 'proactive.wakeup').where('processed_at', 'is', null)
          .where(sql<boolean>`event_payload->>'admission_state'='pending'`).execute()
        const cancelled = await db
          .updateTable('chat_turn')
          .set({
            status: 'cancelled',
            terminal_reason: 'proactive_paused',
            cancel_requested_at: new Date(),
            completed_at: new Date(),
            updated_at: new Date(),
          })
          .where('tenant_id', '=', tenantId)
          .where('agent_session_id', '=', settings.session_id)
          .where('status', 'in', ['queued', 'dispatching'])
          .where('active_run_id', 'is', null)
          .where(
            sql<boolean>`EXISTS (SELECT 1 FROM agent_session_pending_event wake WHERE wake.tenant_id=chat_turn.tenant_id
            AND wake.session_id=chat_turn.agent_session_id AND wake.event_type='proactive.wakeup'
            AND wake.event_payload->>'chat_turn_id'=chat_turn.id::text)`
          )
          .returning('id')
          .execute()
        if (cancelled.length)
          await db
            .updateTable('agent_session_pending_event')
            .set({
              processed_at: new Date(),
              disposition: 'session_ended',
              event_payload: sql`event_payload || '{"outcome":"cancelled","reason":"proactive_paused"}'::jsonb`,
            })
            .where('tenant_id', '=', tenantId)
            .where('session_id', '=', settings.session_id)
            .where('event_type', '=', 'proactive.wakeup')
            .where(
              sql<boolean>`event_payload->>'chat_turn_id' IN (${sql.join(cancelled.map((turn) => turn.id))})`
            )
            .execute()
      }
      if (next.enabled !== settings.enabled || next.interval_minutes !== settings.interval_minutes ||
          'schedule' in validated || ('daily_limit_usd' in validated && settings.paused_until)) {
        const target = next.enabled ? next.schedule
          ? await this.nextScheduledWake(tenantId, userId, next, new Date())
          : next.interval_minutes ? new Date(Date.now() + next.interval_minutes * 60000) : null : null
        await agentSessionRepository.proactiveUpdateSchedule(agentSessionRepository.agentSessionScope(tenantId, db), settings.session_id, target, settings.enabled)
      }
      return this.envelope(db, tenantId, userId, next)
    })
  }
  /** The existing locked settings writer owns the optional daily pause. Unset never reads usage. */
  async enforceDailyLimit(tenantId: string, userId: string) {
    const initial = await this.readSettings(tenantId, userId)
    if (!initial || !initial.enabled || initial.daily_limit_usd == null) return null
    const result = await this.mutate(tenantId, userId, async (db, settings) => {
      if (!settings.enabled) return null
      await readProactiveBinding(db, tenantId, settings.thread_id, userId)
      const evaluation = await evaluateProactiveDailyLimit(db, { tenantId, userId, settings })
      if (!evaluation.limit_set) return { evaluation, settings }
      if (evaluation.reached) {
        if (settings.paused_until !== evaluation.next_midnight) await db.updateTable('user_settings').set({
          value: { ...settings, paused_until: evaluation.next_midnight }, updated_at: new Date(),
        }).where('tenant_id', '=', tenantId).where('user_id', '=', userId).where('key', '=', PROACTIVE_KEY).execute()
        await agentSessionRepository.proactiveSetSessionSchedule(agentSessionRepository.agentSessionScope(tenantId, db), settings.session_id, new Date(evaluation.next_midnight!))
      } else if (evaluation.can_wake && settings.paused_until) {
        const next = { ...settings }
        delete next.paused_until
        await db.updateTable('user_settings').set({ value: next, updated_at: new Date() })
          .where('tenant_id', '=', tenantId).where('user_id', '=', userId).where('key', '=', PROACTIVE_KEY).execute()
      }
      return { evaluation, settings }
    }, false)
    if (!result) return null
    if (result.evaluation.reached) {
      // A real producing B run is required by Info's existing admission. Never invent one for
      // an explicitly zero limit on a B which has never run; the durable pause still applies.
      const provenance = await readDailyLimitProvenance(this.db, { tenantId, userId,
        sessionId: result.settings.session_id })
      if (provenance) await notifyProactiveDailyLimit(this.db, { tenantId, userId,
        evaluation: result.evaluation, notify: result.settings.notify, provenance })
      return { status: 'daily_limit' as const, wake_id: null }
    }
    return result.evaluation.can_wake ? null : { status: 'daily_cost_unavailable' as const, wake_id: null }
  }
  private async nextScheduledWake(tenantId: string, userId: string, settings: ProactiveSettings, after: Date, enforceWorkingTime = false) {
    const { nextProactiveWake, proactiveScheduleAllowsNow } = await import('./ProactiveSchedule')
    // Legacy elapsed intervals do not depend on routine-profile data.
    if (!settings.schedule) return nextProactiveWake(settings, after)
    const { AutomationService } = await import('./AutomationService')
    const profile = await new AutomationService().routineProfile(tenantId, userId)
    const now = new Date()
    return nextProactiveWake(settings, enforceWorkingTime && !proactiveScheduleAllowsNow(settings, now, profile) ? now : after, profile)
  }
  /** Persist a manual wake before handing its source preparation to the existing worker. */
  async admitManualWake(tenantId: string, userId: string, requestKey: string): Promise<ProactiveWakeReceipt> {
    const limit = await this.enforceDailyLimit(tenantId, userId)
    if (limit) return limit
    const admission = await this.mutate(tenantId, userId, async (db, settings) => {
      if (!settings.enabled) return { receipt: { status: 'disabled' as const, wake_id: null }, settings }
      await readProactiveBinding(db, tenantId, settings.thread_id, userId)
      const pending = await this.pendingWake(db, tenantId, settings)
      if (pending) return { receipt: pending, settings }
      const dedupeKey = `proactive:${settings.session_id}:${requestKey}`
      const prior = await db.selectFrom('agent_session_pending_event').select('id')
        .where('tenant_id', '=', tenantId).where('session_id', '=', settings.session_id)
        .where('dedupe_key', '=', dedupeKey).executeTakeFirst()
      if (prior) return { receipt: { status: 'queued' as const, wake_id: prior.id }, settings }
      const id = randomUUID()
      await db.insertInto('agent_session_pending_event').values({ id, tenant_id: tenantId,
        session_id: settings.session_id, event_type: 'proactive.wakeup', dedupe_key: dedupeKey,
        merge_key: null, created_at: new Date(), processed_at: null,
        event_payload: { trigger: 'manual', request_key: requestKey, execution_principal: userId,
          config_revision: settings.config_revision, admission_state: 'pending' },
      }).execute()
      return { receipt: { status: 'queued' as const, wake_id: id }, settings, created: true }
    })
    if (admission.created && admission.receipt.wake_id) {
      // On enqueue failure the durable pending wake is recovered by the existing heartbeat.
      try {
        if (!await this.enqueueAdmission(tenantId, userId, admission.settings, admission.receipt.wake_id))
          return { status: 'failed', wake_id: admission.receipt.wake_id }
      } catch (error) { console.error('[Proactive admission enqueue failed]', { wake_id: admission.receipt.wake_id, error }) }
    }
    return admission.receipt
  }
  async requestWake(
    tenantId: string,
    userId: string,
    requestKey: string,
    trigger: 'manual' | 'heartbeat' = 'manual',
    slot?: ProactiveWakeSlot,
    admissionId?: string,
    admissionStart?: { serviceEntryUnixMs: number; serviceEntryMonotonicMs: number; captureConflicts: ProactiveCaptureConflicts }
  ) {
    const preparationStarted = admissionStart?.serviceEntryMonotonicMs ?? performance.now()
    const preparationTimings: Record<string, number> = {
      service_entry_unix_ms: admissionStart?.serviceEntryUnixMs ?? Date.now(),
      request_wake_entry_unix_ms: Date.now(),
    }
    const limitReceipt = await this.enforceDailyLimit(tenantId, userId)
    if (limitReceipt) return limitReceipt
    // Gateways own their read transactions. Stage outside mutate, then recheck the immutable
    // config/binding under the same existing settings lock before committing this wake.
    const staged = await this.mutate(tenantId, userId, async (db, settings) => {
      if (!settings.enabled) return null
      if (slot && slot.cadence_key !== proactiveCadenceKey(settings))
        return { settings, receipt: { status: 'not_due' as const, wake_id: null }, batch: null }
      const binding = await readProactiveBinding(db, tenantId, settings.thread_id, userId)
      const receipt = await this.pendingWake(db, tenantId, settings, admissionId)
      if (receipt) return { settings, receipt, batch: null }
      // A run/manual wake can leave a due session timestamp. It is not a cadence.
      // Keep dispatching an already admitted wake above, but never create an automatic
      // one when the user chose no interval and no schedule.
      if (trigger === 'heartbeat' && !settings.schedule && settings.interval_minutes === null)
        return { settings, receipt: { status: 'not_due' as const, wake_id: null }, batch: null }
      const existing = await db.selectFrom('agent_session_pending_event').select(['id', 'event_payload', 'processed_at'])
        .where('tenant_id', '=', tenantId).where('session_id', '=', settings.session_id)
        .where('dedupe_key', '=', `proactive:${settings.session_id}:${requestKey}`).limit(1).executeTakeFirst()
      if (admissionId && (existing?.id !== admissionId || existing.processed_at ||
          existing.event_payload.admission_state !== 'pending' || existing.event_payload.config_revision !== settings.config_revision))
        return { settings, receipt: { status: 'not_due' as const, wake_id: null }, batch: null }
      const deltaStarted = performance.now()
      const batch = existing && existing.id !== admissionId ? null : await captureProactiveDelta(db, tenantId, userId, settings)
      if (batch) preparationTimings.delta_ms = performance.now() - deltaStarted
      const thoughts = batch && binding ? await readBackgroundThoughts(db, { tenantId, binding, activeOnly: true }) : []
      return { settings, existing, batch, thoughts }
    })
    if (staged && 'receipt' in staged && staged.receipt) return staged.receipt
    const sourceInformationStarted = performance.now()
    const thoughts = staged?.thoughts?.length ? await runWithDatabaseTenantContext(
      { ...getDatabaseTenantContext(), tenantId, userId },
      () => retainBackgroundThoughtSourceDisclosure(this.db, { tenantId, userId }, staged.thoughts),
    ) : []
    const captured = staged?.batch
      ? await runWithDatabaseTenantContext({ ...getDatabaseTenantContext(), tenantId, userId },
          () => captureProactiveSourceInformation(this.db, tenantId, userId, staged.settings, staged.batch!,
            {
              spendIdleTimeOnThoughts: thoughts.length > 0,
              onKnowledgeConflict: retry => {
                if (!admissionStart) return
                const conflict = admissionStart.captureConflicts.PROACTIVE_SOURCE_CHANGED_DURING_CAPTURE ??=
                  { occurrences: 0, retries: 0 }
                conflict.occurrences++
                if (retry) conflict.retries++
              },
            }))
      : null
    if (captured) preparationTimings.source_information_ms = performance.now() - sourceInformationStarted
    const recentActions = captured ? await runWithDatabaseTenantContext(
      { ...getDatabaseTenantContext(), tenantId, userId },
      async () => {
        const page = await readBackgroundActions(this.db, { tenantId, userId, count: 10, wakeReceiptDetails: true })
        const refs = [...new Set(page.records.flatMap(action => action.object ? [action.object.ref] : []))]
        const current = await snapshotProactiveSourceDisclosure(this.db, { tenantId, userId,
          threadId: staged!.settings.thread_id, sessionId: staged!.settings.session_id }, refs)
        return { ...page, records: page.records.map(action => action.object && !current.get(action.object.ref)
          ? { ...action, object: null, source_detail_state: 'withheld' as const } : action),
          source_proofs: refs.flatMap(ref => current.get(ref) ? [{ ref, snapshot: current.get(ref)! }] : []),
          limitations: [...page.limitations, ...(refs.some(ref => !current.get(ref))
            ? ['Some recent action details are not currently admitted; the action history remains available through workspace_read.'] : [])] }
      }
    ) : null
    const handledObjects = captured ? await runWithDatabaseTenantContext(
      { ...getDatabaseTenantContext(), tenantId, userId }, async () => {
        const page = await readBackgroundObjects(this.db, { tenantId, userId, count: 15,
          dateRange: { from: new Date(Date.now() - 48 * 3600000).toISOString() } })
        const refs = page.source_refs.filter(ref => !ref.startsWith('chat_thread:'))
        const current = await snapshotProactiveSourceDisclosure(this.db, { tenantId, userId,
          threadId: staged!.settings.thread_id, sessionId: staged!.settings.session_id }, refs)
        return { ...page, records: page.records.filter(row => current.get(row.ref)).map(row =>
          row.conclusion_ref && !current.get(row.conclusion_ref) ? { ...row, headline: null, conclusion_ref: null } : row),
          source_proofs: refs.flatMap(ref => current.get(ref) ? [{ ref, snapshot: current.get(ref)! }] : []),
          limitations: [...page.limitations, ...(refs.some(ref => !current.get(ref)) ? ['Some handled source details are currently unavailable and withheld.'] : [])] }
      }) : null
    const deliveredDocuments = captured ? await runWithDatabaseTenantContext(
      { ...getDatabaseTenantContext(), tenantId, userId },
      () => readBackgroundDeliveredDocuments(this.db, { tenantId, userId })
        .catch(() => ({ status: 'unavailable' as const, records: [] }))
    ) : null
    const chatNotebook = captured ? await runWithDatabaseTenantContext(
      { ...getDatabaseTenantContext(), tenantId, userId }, async () => {
        const { ChatNoteService } = await import('./atomic-units/ChatNoteService')
        return new ChatNoteService(this.db).readCurrent({ tenantId, userId, threadId: staged!.settings.thread_id })
          .catch(() => ({ status: 'unavailable', complete: false, notes: [], limitations: ['CHAT_NOTE_READER_UNAVAILABLE'] }))
      }) : null

    const ownerBindings = captured ? await runWithDatabaseTenantContext(
      { ...getDatabaseTenantContext(), tenantId, userId, isPlatformAdmin: false }, async () => {
        const { readProactiveOwnerBindings } = await import('./ProactiveOwnerBindings')
        return readProactiveOwnerBindings(this.db, { tenantId, userId, threadId: staged!.settings.thread_id,
          sessionId: staged!.settings.session_id })
      }) : undefined

    const ownerMessages = captured ? await runWithDatabaseTenantContext(
      { ...getDatabaseTenantContext(), tenantId, userId }, () => captureProactiveOwnerMessages(this.db,
        { tenantId, userId, threadId: staged!.settings.thread_id, sessionId: staged!.settings.session_id },
        new Date())) : null

    const freshLimitReceipt = await this.enforceDailyLimit(tenantId, userId)
    if (freshLimitReceipt) return freshLimitReceipt
    return this.mutate(tenantId, userId, async (db, settings) => {
      if (!settings.enabled) return { status: 'disabled' as const, wake_id: null }
      if (!staged || staged.settings.config_revision !== settings.config_revision ||
          staged.settings.session_id !== settings.session_id)
        throw new OperationError('Settings changed during source capture.', 'PROACTIVE_STALE_REVISION', 409)
      await readProactiveBinding(db, tenantId, settings.thread_id, userId)
      const boundSession = await agentSessionRepository.requireAgentSessionDetail(agentSessionRepository.agentSessionScope(tenantId, db), settings.session_id)
      if (
        trigger === 'heartbeat' && !slot &&
        boundSession.next_recheck_at &&
        boundSession.next_recheck_at.getTime() > Date.now()
      )
        return { status: 'not_due' as const, wake_id: null }
      await resetTerminalChatSessionForNextRun({ db, tenantId, session: boundSession })
      if (boundSession.agent_loop_version !== getDefaultNewChatAgentLoopVersionId())
        throw new OperationError(
          'Proactive is paused until its loop version is reviewed.',
          'PROACTIVE_LOOP_UPGRADE_REQUIRED',
          409
        )
      const pending = await this.pendingWake(db, tenantId, settings, admissionId)
      if (pending) return pending
      const dedupeKey = `proactive:${settings.session_id}:${requestKey}`
      const prior = await db
        .selectFrom('agent_session_pending_event')
        .select('id')
        .where('tenant_id', '=', tenantId)
        .where('session_id', '=', settings.session_id)
        .where('dedupe_key', '=', dedupeKey)
        .executeTakeFirst()
      if (prior && prior.id !== admissionId) return { status: 'queued' as const, wake_id: prior.id }
      if (admissionId) {
        const admission = await db.selectFrom('agent_session_pending_event').select('id')
          .where('tenant_id', '=', tenantId).where('session_id', '=', settings.session_id)
          .where('id', '=', admissionId).where('processed_at', 'is', null)
          .where(sql<boolean>`event_payload->>'admission_state'='pending'`).executeTakeFirst()
        if (!admission) return { status: 'not_due' as const, wake_id: null }
      }
      const wakeId = admissionId ?? randomUUID(),
        now = new Date(),
        messageId = randomUUID()
      if (!captured) throw new Error('PROACTIVE_CAPTURE_REQUIRED')
      const deltaBatch = captured
      const latestCompleted = await db.selectFrom('agent_session_pending_event')
        .modifyFront(sql`/* proactive_wake_last_completed_v2 */`).select(['id', 'processed_at'])
        .where('tenant_id', '=', tenantId).where('session_id', '=', settings.session_id)
        .where('event_type', '=', 'proactive.wakeup').where('processed_at', 'is not', null)
        .where('outcome', '=', 'completed')
        .orderBy('created_at', 'desc').orderBy('id', 'desc').limit(1).executeTakeFirst()
      if ((latestCompleted?.id ?? null) !== captured.capture_anchor)
        throw new OperationError('Source cursor changed during capture.', 'PROACTIVE_CAPTURE_STALE', 409)
      const preferences = await loadCanonicalPromptPreferences(db, tenantId, userId)
      const temporal = resolveCanonicalPromptTemporalContext({
        settingsTimeZone: preferences.settings_time_zone,
        browserTimeZone: null,
        serverTimeZone: resolveServerTimeZone(),
      })
      const previousSearchFailures = await readProactiveSearchFailures(
        agentSessionRepository.agentSessionScope(tenantId, db), userId, settings, latestCompleted?.processed_at ?? null, now,
      )
      const reviewWeek = proactiveSelfReviewWeek(now)
      // The settings lock serializes selection across requests. A pending/consumed wake can
      // still finish, so only a failed or cancelled review releases the week to the next wake.
      // Scope to the execution principal so resetting the Proactive session preserves the week.
      const existingReview = reviewWeek ? await db.selectFrom('proactive_wake_detail as detail')
        .modifyFront(sql`/* proactive_self_review_week */`)
        .innerJoin('agent_session_pending_event as wake', join => join
          .onRef('wake.id', '=', 'detail.wake_id').onRef('wake.tenant_id', '=', 'detail.tenant_id'))
        .select('wake.id')
        .where('detail.tenant_id', '=', tenantId)
        .where('detail.created_at', '>=', sql<Date>`${reviewWeek}::date::timestamp AT TIME ZONE 'Europe/Vienna'`)
        .where(sql<boolean>`detail.detail->>'self_review_week' = ${reviewWeek}`)
        .where('wake.event_type', '=', 'proactive.wakeup')
        .where(sql<boolean>`wake.event_payload->>'execution_principal' = ${userId}`)
        .where(eb => eb.or([
          eb('wake.outcome', '=', 'completed'),
          eb.and([eb('wake.outcome', 'is', null),
            eb.or([eb('wake.processed_at', 'is', null), eb('wake.disposition', '=', 'consumed')])]),
        ]))
        .limit(1).executeTakeFirst() : undefined
      const details = {
        handled_objects: handledObjects?.records ?? [],
        handled_object_source_proofs: handledObjects?.source_proofs ?? [],
        handled_object_limitations: handledObjects?.limitations ?? [],
        chat_notebook: chatNotebook,
        owner_bindings: ownerBindings,
        delivered_documents: deliveredDocuments,
        owner_messages: ownerMessages,
        recent_actions: recentActions?.records ?? [],
        recent_action_source_proofs: recentActions?.source_proofs ?? [],
        recent_action_limitations: recentActions?.limitations ?? [],
        topic_stops: (settings as ProactiveSettings & { topic_stops?: unknown[] }).topic_stops ?? [],
        topics: thoughts.map(toStoredThought),
        ...(slot ?? {}),
        origin: 'proactive_wakeup',
        trigger,
        actor_type: 'system',
        execution_principal: userId,
        local_time: new Intl.DateTimeFormat('en-GB', {
          timeZone: temporal.time_zone,
          dateStyle: 'full',
          timeStyle: 'medium',
        }).format(now),
        time_zone: temporal.time_zone,
        time_zone_source: temporal.source,
        instant_utc: now.toISOString(),
        preferred_language: preferences.user_language.primary_language,
        wake_prompt: settings.wake_prompt,
        source_window_start: (deltaBatch.deltas.find(delta => delta.source === 'activity')?.observed_after as { at?: string } | undefined)?.at ?? settings.delta_started_at,
        ...deltaBatch,
        previous_search_failures: previousSearchFailures,
        ...(reviewWeek && !existingReview ? { self_review_week: reviewWeek } : {}),
      }
      const formatterStarted = performance.now()
      const wakeText = formatProactiveWakeText(details)
      preparationTimings.formatter_ms = performance.now() - formatterStarted
      // The FK carrier is explicitly SYSTEM-authored. It is never a human message or public ingress.
      await db
        .insertInto('chat_messages')
        .values({
          id: messageId,
          thread_id: settings.thread_id,
          role: 'system',
          semantic_type: 'system_notice',
          message_key: 'chat.runtime.proactiveWake',
          content: wakeText,
          reasoning_content: null,
          used_snippets: [],
          sources: [],
          agent_session_id: settings.session_id,
          agent_session_run_id: null,
          created_at: now,
          message_params: withChatSender({ proactive_wake_id: wakeId }, { class: 'machine' }),
        })
        .execute()
      preparationTimings.service_entry_to_receipt_ms = performance.now() - preparationStarted
      // Render from the full capture, then store source details and the exact pin once per wake.
      // The queue envelope retains only the scheduling/binding fields and durable references.
      const { chat_notebook: _capturedNotebook, ...storedDetails } = details
      const storedWake = prepareProactiveWakeDetail(withSessionWakeCause(
            { ...storedDetails, chat_notebook_ref: buildProactiveNotebookReference(chatNotebook),
              ...(admissionStart && Object.keys(admissionStart.captureConflicts).length
                ? { capture_conflicts: admissionStart.captureConflicts } : {}),
              preparation_timings: preparationTimings, message_id: messageId,
              proactive_format_version: PROACTIVE_WAKE_FORMAT_VERSION, proactive_instruction_text: wakeText },
            {
              causeId: wakeId,
              tenantId,
              sessionId: settings.session_id,
              sourceRunId: null,
              reason: trigger === 'heartbeat' ? 'proactive.interval' : 'proactive.manual',
              availableAt: now,
            }
          ))
      const wakePayload = storedWake.payload
      if (admissionId) {
        await db.updateTable('agent_session_pending_event').set({
          event_payload: sql`event_payload || ${JSON.stringify({ ...wakePayload, admission_state: 'admitted' })}::jsonb`,
        }).where('tenant_id', '=', tenantId).where('session_id', '=', settings.session_id)
          .where('id', '=', admissionId).execute()
      } else {
        await db.insertInto('agent_session_pending_event').values({ id: wakeId,
          session_id: settings.session_id, tenant_id: tenantId, event_type: 'proactive.wakeup',
          dedupe_key: dedupeKey, merge_key: null, processed_at: null, created_at: now,
          event_payload: wakePayload }).execute()
      }
      await db.insertInto('proactive_wake_detail').values({
        wake_id: wakeId, tenant_id: tenantId, detail: storedWake.detail,
        calendar: storedWake.calendarJson,
        wake_text: storedWake.wakeText, detail_sha256: storedWake.sha256, created_at: now,
      }).execute()
      const turn = await new ChatTurnLifecycleService(db).createOrGet(
        {
          tenantId,
          threadId: settings.thread_id,
          userMessageId: messageId,
          requestedByUserId: userId,
          agentId: settings.agent_id,
          agentLoopVersion: getDefaultNewChatAgentLoopVersionId(),
          agentSessionId: settings.session_id,
        },
        db
      )
      await db
        .updateTable('agent_session_pending_event')
        .set({
          event_payload: sql`event_payload || ${JSON.stringify({})}::jsonb || jsonb_build_object('chat_turn_id', ${turn.id}::text)`,
        })
        .where('tenant_id', '=', tenantId)
        .where('id', '=', wakeId)
        .execute()
      if (trigger === 'heartbeat') await agentSessionRepository.proactiveSetSessionSchedule(agentSessionRepository.agentSessionScope(tenantId, db), settings.session_id, slot?.next_due_at ? new Date(slot.next_due_at) : now)
      await db
        .updateTable('user_settings')
        .set({ value: { ...settings, last_wake_id: wakeId }, updated_at: now })
        .where('tenant_id', '=', tenantId)
        .where('user_id', '=', userId)
        .where('key', '=', PROACTIVE_KEY)
        .execute()
      const active = boundSession.active_run_id
        ? await agentSessionRepository.proactiveReadActiveRun(agentSessionRepository.agentSessionScope(tenantId, db), boundSession.active_run_id)
        : null
      return {
        status: active ? ('already_running' as const) : ('queued' as const),
        wake_id: wakeId,
      }
    })
  }
  /** Admission failures retain the same slot and use the same bounded retry as failed turns. */
  async recordWakeFailure(tenantId: string, userId: string, dueAt: Date | null, error: unknown, slot?: ProactiveWakeSlot) {
    return this.mutate(tenantId, userId, async (db, settings) => {
      if ((slot && slot.cadence_key !== proactiveCadenceKey(settings)) ||
          !settings.enabled || (!settings.schedule && !settings.interval_minutes) ||
          (settings.paused_until && Date.parse(settings.paused_until) > Date.now())) return
      const now = new Date(), code = error instanceof OperationError ? error.code : 'PROACTIVE_WAKE_FAILED'
      const due = slot?.scheduled_due_at ?? dueAt?.toISOString() ?? now.toISOString()
      const retry = new Date(now.getTime() + PROACTIVE_WAKE_RETRY_MS)
      await db.insertInto('agent_session_pending_event').values({
        id: randomUUID(), tenant_id: tenantId, session_id: settings.session_id,
        event_type: 'proactive.wakeup', dedupe_key: `proactive:failure:${settings.session_id}:${due}:${slot?.attempt ?? 1}`,
        merge_key: null, created_at: now, processed_at: now, disposition: 'record_only',
        event_payload: { ...slot, execution_principal: userId, trigger: 'heartbeat', outcome: 'failed', failure_code: code,
          completed_at: now.toISOString(), retry_at: retry.toISOString() },
      }).onConflict(oc => oc.doNothing()).execute()
      await agentSessionRepository.proactiveSetSessionSchedule(agentSessionRepository.agentSessionScope(tenantId, db), settings.session_id, (slot?.attempt ?? 1) < PROACTIVE_WAKE_MAX_ATTEMPTS ? retry : slot?.next_due_at ? new Date(slot.next_due_at) : null)
    }, false)
  }

  /** The existing heartbeat is the only wake retry owner. Every decision has a durable tick row. */
  async tickWake(tenantId: string, userId: string): Promise<ProactiveWakeReceipt> {
    const settings = await this.readSettings(tenantId, userId)
    if (!settings) return { status: 'disabled', wake_id: null }
    await readProactiveBinding(this.db, tenantId, settings.thread_id, userId)
    let wakeDetailArchive: Awaited<ReturnType<typeof archiveProactiveWakeDetails>> | { error: string }
    try {
      wakeDetailArchive = await archiveProactiveWakeDetails(this.db, tenantId)
    } catch (error) {
      if (!(error instanceof Error) || error.message !== 'PROACTIVE_WAKE_ARCHIVE_ORIGINAL_UNAVAILABLE') throw error
      // The archive transaction rolled back; keep the old wakes intact and make the failure visible.
      wakeDetailArchive = { error: error.message }
      console.error('[Proactive wake detail archive failed]', { tenant_id: tenantId, error: error.message })
    }
    console.info('[Proactive wake detail archive]', { tenant_id: tenantId, ...wakeDetailArchive })
    try {
      const { BResultService } = await import('./BResultService')
      await runWithDatabaseTenantContext({ ...getDatabaseTenantContext(), tenantId, userId },
        () => new BResultService(this.db).recheckBResultStatements({ tenantId, userId }))
    } catch {
      console.error('[B result recheck failed]', { tenant_id: tenantId })
    }
    let now = new Date()
    const log = async (decision: string, details: Record<string, unknown> = {}) => {
      const decidedAt = new Date()
      const payload = { decision, at: decidedAt.toISOString(), wake_detail_archive: wakeDetailArchive, ...details }
      await this.db.insertInto('agent_session_pending_event').values({
        id: randomUUID(), tenant_id: tenantId, session_id: settings.session_id,
        event_type: 'proactive.tick', dedupe_key: null, merge_key: null,
        event_payload: payload, created_at: decidedAt, processed_at: decidedAt, disposition: 'record_only',
      }).execute()
      console.info('[Proactive tick]', { tenant_id: tenantId, session_id: settings.session_id, ...payload })
    }
    await this.deliverWakeAlarms(tenantId, userId, settings)
    if (!settings.enabled) {
      await log('disabled')
      return { status: 'not_due', wake_id: null }
    }
    if (settings.paused_until && Date.parse(settings.paused_until) > now.getTime()) {
      await log('not_due', { reason: 'paused', until: settings.paused_until })
      return { status: 'not_due', wake_id: null }
    }
    const limit = await this.enforceDailyLimit(tenantId, userId)
    if (limit) { await log('not_due', { reason: limit.status }); return limit }
    const session = await agentSessionRepository.proactiveReadNextRecheck(agentSessionRepository.agentSessionScope(tenantId, this.db), settings.session_id)
    // A queue publish can fail before lifecycle terminalization. Reconcile from the actual turn,
    // never from decision_state; a recovered reply can legitimately complete a failed provider run.
    await reconcileProactiveWake(agentSessionRepository.agentSessionScope(tenantId, this.db), { sessionId: settings.session_id,
      threadId: settings.thread_id, userId })
    const pending = await findPendingProactiveWake(agentSessionRepository.agentSessionScope(tenantId, this.db), settings.session_id)
    if (pending) {
      const payload = pending.event_payload
      if (payload.admission_state === 'pending' &&
          ((payload.trigger !== 'manual' && payload.cadence_key !== proactiveCadenceKey(settings)) || payload.config_revision !== settings.config_revision)) {
        await this.supersedeAdmission(tenantId, userId, pending.id)
        return this.tickWake(tenantId, userId)
      }
      const turn = payload.chat_turn_id ? await this.db.selectFrom('chat_turn').select(['id', 'status'])
        .where('tenant_id', '=', tenantId).where('agent_session_id', '=', settings.session_id)
        .where('id', '=', payload.chat_turn_id).executeTakeFirst() : null
      const started = turn ? await agentSessionRepository.proactiveReadTurnRun(agentSessionRepository.agentSessionScope(tenantId, this.db), settings.session_id, turn.id) : null
      if (started) {
        await log('confirmed', { wake_id: pending.id, turn_id: turn!.id, run_id: started.id,
          scheduled_due_at: payload.scheduled_due_at, started_at: started.started_at.toISOString() })
      } else {
        const deadline = payload.confirmation_deadline_at ?? new Date(pending.created_at.getTime() + proactiveConfirmationMs(settings)).toISOString()
        if (payload.trigger === 'heartbeat' && now.getTime() >= Date.parse(deadline)) await this.queueWakeAlarm(tenantId, userId, settings, pending.id, 'wake_start_unconfirmed')
        // One enqueue check per minute, also across overlapping heartbeat jobs/processes.
        const checkBucketStart = new Date(Math.floor(now.getTime() / PROACTIVE_WAKE_CHECK_MS) * PROACTIVE_WAKE_CHECK_MS)
        const checked = await claimWakeEnqueueCheck(agentSessionRepository.agentSessionScope(tenantId, this.db), {
          wakeId: pending.id, now, checkBucketStart,
        })
        if (!checked) { await log('not_due', { wake_id: pending.id, reason: 'confirmation_check_already_claimed' }); return { status: 'not_due', wake_id: pending.id } }
        await log('due', { wake_id: pending.id, reason: 'unconfirmed', confirmation_deadline_at: deadline })
        try {
          const dispatch = payload.admission_state === 'pending'
            ? await this.enqueueAdmission(tenantId, userId, settings, pending.id)
            : await new ChatTurnLifecycleService(this.db).dispatchNext({ tenantId,
                threadId: settings.thread_id, sessionId: settings.session_id })
          if (!dispatch && payload.admission_state === 'pending') {
            await log('failed', { wake_id: pending.id, reason: 'preparation_worker_failed' })
            return { status: 'failed', wake_id: pending.id }
          }
          await log(dispatch ? 'enqueued' : 'waiting_for_current_turn', { wake_id: pending.id, turn_id: turn?.id })
          return { status: dispatch ? 'queued' : 'already_running', wake_id: pending.id }
        } catch (error) { await log('error', { wake_id: pending.id, reason: error instanceof Error ? error.message : String(error) }); throw error }
      }
    }
    if (!settings.schedule && settings.interval_minutes === null) {
      await log('not_due', { reason: 'no_automatic_schedule' }); return { status: 'not_due', wake_id: null }
    }
    const cadenceKey = proactiveCadenceKey(settings)
    const latest = await findLatestProactiveWake(agentSessionRepository.agentSessionScope(tenantId, this.db), {
      sessionId: settings.session_id, cadenceKey,
    })
    let exhaustedAfter: string | null = null
    do {
      const exhausted = await listExhaustedProactiveWakePage(agentSessionRepository.agentSessionScope(tenantId, this.db), {
        sessionId: settings.session_id, cadenceKey, maxAttempts: PROACTIVE_WAKE_MAX_ATTEMPTS, after: exhaustedAfter,
      })
      for (const failure of exhausted.rows)
        await this.queueWakeAlarm(tenantId, userId, settings, failure.id, failure.reason ?? 'wake_turn_failed')
      exhaustedAfter = exhausted.next
    } while (exhaustedAfter)
    // Pick the latest attempt per slot and filter using small columns before reading payloads.
    // completed_at still orders the surviving failures so retry priority stays unchanged.
    const retryCandidate = await findProactiveWakeRetry(agentSessionRepository.agentSessionScope(tenantId, this.db), {
      sessionId: settings.session_id, cadenceKey, maxAttempts: PROACTIVE_WAKE_MAX_ATTEMPTS,
    })
    const previous = retryCandidate?.event_payload ?? latest?.event_payload
    const failed = previous?.outcome === 'failed'
    const failedSlots = failed ? await findLastTwoWakeSlotOutcomes(agentSessionRepository.agentSessionScope(tenantId, this.db), {
      sessionId: settings.session_id, cadenceKey,
    }) : null
    const consecutiveFailedSlots = failedSlots?.rows.length === 2 && failedSlots.rows.every(row => row.outcome === 'failed')
    if (consecutiveFailedSlots && latest?.event_payload.outcome === 'failed')
      await this.queueWakeAlarm(tenantId, userId, settings, latest.id, latest.event_payload.failure_code ?? 'wake_turn_failed')
    // Slow history reads can cross the due instant after tick entry.
    now = new Date()
    let due = latest?.event_payload.next_due_at ? new Date(latest.event_payload.next_due_at) : session.next_recheck_at
    let slot: ProactiveWakeSlot
    if (failed && previous.attempt < PROACTIVE_WAKE_MAX_ATTEMPTS) {
      due = new Date(Date.parse(previous.completed_at) + PROACTIVE_WAKE_RETRY_MS)
      slot = { scheduled_due_at: previous.scheduled_due_at, next_due_at: previous.next_due_at,
        cadence_key: cadenceKey, attempt: previous.attempt + 1, catch_up_slots: previous.catch_up_slots ?? 0,
        confirmation_deadline_at: new Date(due.getTime() + proactiveConfirmationMs(settings)).toISOString() }
    } else {
      if (!due) due = await this.nextScheduledWake(tenantId, userId, settings, settings.activated_at ? new Date(settings.activated_at) : now)
      if (!due || due > now) { await log('not_due', { next_due_at: due?.toISOString() ?? null }); return { status: 'not_due', wake_id: null } }
      const catchup = await latestProactiveSlot(due, now, after => this.nextScheduledWake(tenantId, userId, settings, after))
      slot = { scheduled_due_at: catchup.due.toISOString(), next_due_at: catchup.next?.toISOString() ?? null,
        cadence_key: cadenceKey, attempt: 1, catch_up_slots: catchup.skipped,
        confirmation_deadline_at: new Date(catchup.due.getTime() + proactiveConfirmationMs(settings)).toISOString() }
    }
    if (due && due > now) { await log('not_due', { reason: 'retry_wait', retry_at: due.toISOString() }); return { status: 'not_due', wake_id: null } }
    // Reuse the scheduling owner's calendar and profile gate, including holidays and morning pass.
    if (settings.schedule) {
      const { AutomationService } = await import('./AutomationService')
      const { proactiveScheduleAllowsNow } = await import('./ProactiveSchedule')
      const profile = await new AutomationService(this.db).routineProfile(tenantId, userId)
      if (!proactiveScheduleAllowsNow(settings, now, profile)) {
        await log('not_due', { reason: 'outside_working_time' }); return { status: 'not_due', wake_id: null }
      }
    }
    await log('due', { ...slot })
    const wake = await this.mutate(tenantId, userId, async (db, current) => {
      if (!current.enabled || proactiveCadenceKey(current) !== slot.cadence_key) return null
      await readProactiveBinding(db, tenantId, current.thread_id, userId)
      const id = randomUUID(), key = `proactive:${current.session_id}:interval:${slot.scheduled_due_at}:attempt:${slot.attempt}:revision:${current.config_revision}`
      const pending = await this.pendingWake(db, tenantId, current)
      if (pending) return pending.wake_id
      const row = await db.insertInto('agent_session_pending_event').values({ id,
        tenant_id: tenantId, session_id: current.session_id, event_type: 'proactive.wakeup',
        dedupe_key: key, merge_key: null, created_at: new Date(), processed_at: null,
        event_payload: { ...slot, trigger: 'heartbeat', execution_principal: userId,
          config_revision: current.config_revision, admission_state: 'pending' },
      }).onConflict(oc => oc.doNothing()).returning('id').executeTakeFirst()
      return row?.id ?? null
    }, false)
    if (!wake) { await log('not_due', { reason: 'admission_changed_or_already_reserved' }); return { status: 'not_due', wake_id: null } }
    // Commit the durable obligation before enqueue, and leave the minute dispatcher free.
    try {
      const queued = await this.enqueueAdmission(tenantId, userId, settings, wake)
      if (!queued) { await log('failed', { wake_id: wake, reason: 'preparation_worker_failed' }); return { status: 'failed', wake_id: wake } }
      await log('enqueued', { wake_id: wake, ...slot, phase: 'source_preparation' })
    } catch (error) {
      await log('error', { wake_id: wake, ...slot, phase: 'admission_enqueue', reason: error instanceof Error ? error.message : String(error) })
      // Keep the pending wake: the existing minute confirmation path retries the enqueue.
    }
    return { status: 'queued' as const, wake_id: wake }

  }

  /** The existing proactive input owns slow source preparation; the heartbeat only admits/checks. */
  private async enqueueAdmission(tenantId: string, userId: string, settings: ProactiveSettings, wakeId: string) {
    const { getAiEmployeeRunQueue } = await import('../queues')
    const { withIngressRuntimeProvenance } = await import('../queues/runtimeQueueNames')
    const { getCapturedRuntimeEnvironment } = await import('../config/runtimeEnvironment')
    const { getRuntimeBuildMetadata } = await import('./RuntimeInstanceHeartbeatService')
    const queue = getAiEmployeeRunQueue('chat', 'proactive')
    const jobId = `proactive_admission_${wakeId}`
    const existing = await queue.getJob(jobId)
    if (existing) {
      const state = await existing.getState()
      if (state !== 'failed' && state !== 'completed') return existing
      if (state === 'failed') {
        await this.failAdmission(tenantId, userId, wakeId, 'PROACTIVE_PREPARATION_WORKER_FAILED',
          existing.finishedOn ? new Date(existing.finishedOn) : new Date())
        await existing.remove()
        return null
      }
      await existing.remove()
    }
    const data = withIngressRuntimeProvenance<AiEmployeeRunJobData>({ tenant_id: tenantId,
      session_type: 'chat', source_type: 'chat', source_entity_type: 'chat_thread',
      source_entity_id: settings.thread_id, chat_thread_id: settings.thread_id,
      agent_session_id: settings.session_id, agent_id: settings.agent_id,
      version_id: getDefaultNewChatAgentLoopVersionId(), source: 'heartbeat',
      requested_by_user_id: userId, trigger_id: null, reason: 'proactive_admission',
      override_version_id: null, queue_job_id: jobId, proactive_admission_id: wakeId,
    }, { runtimeEnvironment: getCapturedRuntimeEnvironment(), ingressReleaseSha: getRuntimeBuildMetadata().build_commit })
    return queue.add('prepare-proactive-wake', data, { jobId, attempts: 1,
      removeOnComplete: true, removeOnFail: { count: 1000 } })
  }

  /** Retire only the old unstarted preparation; immediately retain its owed slot on the new cadence. */
  private async supersedeAdmission(tenantId: string, userId: string, wakeId: string,
    reason = 'settings_changed_during_admission', captureConflicts?: ProactiveCaptureConflicts) {
    return this.mutate(tenantId, userId, async (db, settings) => {
      await readProactiveBinding(db, tenantId, settings.thread_id, userId)
      const wake = await db.selectFrom('agent_session_pending_event').selectAll()
        .where('tenant_id', '=', tenantId).where('session_id', '=', settings.session_id)
        .where('id', '=', wakeId).where('event_type', '=', 'proactive.wakeup').where('processed_at', 'is', null)
        .where(sql<boolean>`event_payload->>'admission_state'='pending'
          AND event_payload->>'execution_principal'=${userId}`).limit(1).executeTakeFirst()
      if (!wake) return false
      const now = new Date()
      await db.updateTable('agent_session_pending_event').set({ processed_at: now, disposition: 'superseded',
        event_payload: sql`event_payload || ${JSON.stringify({ admission_state: 'superseded',
          outcome: 'cancelled', completed_at: now.toISOString(), failure_code: reason === 'settings_changed_during_admission' ? 'PROACTIVE_STALE_REVISION' : reason,
          ...(captureConflicts && Object.keys(captureConflicts).length ? { capture_conflicts: captureConflicts } : {}),
          superseded_by_revision: settings.config_revision })}::jsonb`,
      }).where('tenant_id', '=', tenantId).where('id', '=', wakeId).execute()
      const automatic = wake.event_payload.trigger !== 'manual' && settings.enabled && (settings.schedule || settings.interval_minutes !== null)
      if (automatic) await agentSessionRepository.proactiveSetSessionSchedule(agentSessionRepository.agentSessionScope(tenantId, db), settings.session_id, new Date(wake.event_payload.scheduled_due_at))
      await db.insertInto('agent_session_pending_event').values({ id: randomUUID(), tenant_id: tenantId,
        session_id: settings.session_id, event_type: 'proactive.tick', dedupe_key: null, merge_key: null,
        created_at: now, processed_at: now, disposition: 'record_only', event_payload: { decision: 'replanned', at: now.toISOString(),
          wake_id: wakeId, reason,
          old_cadence_key: wake.event_payload.cadence_key, cadence_key: proactiveCadenceKey(settings),
          config_revision: settings.config_revision, automatic: Boolean(automatic),
          scheduled_due_at: wake.event_payload.scheduled_due_at } }).execute()
      return Boolean(automatic)
    }, false)
  }

  /** Called only after runtime provenance and worker tenant context have been verified. */
  async prepareAdmission(tenantId: string, userId: string, wakeId: string): Promise<ProactiveWakeReceipt> {
    const captureConflicts: ProactiveCaptureConflicts = {}
    const admissionStart = { serviceEntryUnixMs: Date.now(), serviceEntryMonotonicMs: performance.now(), captureConflicts }
    const settings = await this.readSettings(tenantId, userId)
    if (!settings) return { status: 'not_due', wake_id: null }
    await readProactiveBinding(this.db, tenantId, settings.thread_id, userId)
    const wake = await this.db.selectFrom('agent_session_pending_event').selectAll()
      .where('tenant_id', '=', tenantId).where('session_id', '=', settings.session_id)
      .where('id', '=', wakeId).where('event_type', '=', 'proactive.wakeup')
      .where('processed_at', 'is', null)
      .where(sql<boolean>`event_payload->>'admission_state'='pending'
        AND event_payload->>'execution_principal'=${userId}`).limit(1).executeTakeFirst()
    if (!wake) return { status: 'not_due', wake_id: null }
    const payload = wake.event_payload
    if (!settings.enabled || (payload.trigger !== 'manual' && payload.cadence_key !== proactiveCadenceKey(settings)) || payload.config_revision !== settings.config_revision) {
      if (await this.supersedeAdmission(tenantId, userId, wakeId)) return this.tickWake(tenantId, userId)
      return { status: 'not_due', wake_id: null }
    }
    const slot: ProactiveWakeSlot = { scheduled_due_at: payload.scheduled_due_at,
      next_due_at: payload.next_due_at, cadence_key: payload.cadence_key, attempt: payload.attempt,
      catch_up_slots: payload.catch_up_slots, confirmation_deadline_at: payload.confirmation_deadline_at }
    try {
      const manual = payload.trigger === 'manual'
      const requestKey = manual ? String(payload.request_key) :
        `interval:${slot.scheduled_due_at}:attempt:${slot.attempt}:revision:${payload.config_revision}`
      let receipt: ProactiveWakeReceipt
      // requestWake revalidates the admission and stages a fresh capture before writing the carrier.
      for (let attempt = 1; ; attempt++) {
        try {
          receipt = await this.requestWake(tenantId, userId, requestKey,
            manual ? 'manual' : 'heartbeat', manual ? undefined : slot, wakeId, admissionStart)
          break
        } catch (error) {
          if (!(error instanceof OperationError) || error.code !== 'PROACTIVE_CAPTURE_STALE') throw error
          const retry = attempt < PROACTIVE_WAKE_MAX_ATTEMPTS
          captureConflicts.PROACTIVE_CAPTURE_STALE = { occurrences: attempt, retries: retry ? attempt : attempt - 1 }
          if (!retry) throw error
        }
      }
      if (!receipt.wake_id) {
        const reason = receipt.status === 'not_due' || receipt.status === 'disabled'
          ? 'settings_changed_during_admission' : receipt.status
        if (await this.supersedeAdmission(tenantId, userId, wakeId, reason, captureConflicts)) return this.tickWake(tenantId, userId)
        return receipt
      }
      await new ChatTurnLifecycleService(this.db).dispatchNext({ tenantId,
        threadId: settings.thread_id, sessionId: settings.session_id })
      return receipt
    } catch (error) {
      // Never turn a changed-settings rejection into a silent dropped slot.
      if (error instanceof OperationError && error.code === 'PROACTIVE_STALE_REVISION') {
        if (await this.supersedeAdmission(tenantId, userId, wakeId, undefined, captureConflicts)) return this.tickWake(tenantId, userId)
        return { status: 'not_due', wake_id: null }
      }
      await this.failAdmission(tenantId, userId, wakeId,
        error instanceof OperationError ? error.code : 'PROACTIVE_PREPARATION_FAILED', new Date(), captureConflicts)
      console.error('[Proactive preparation failed]', { tenant_id: tenantId, session_id: settings.session_id,
        wake_id: wakeId, reason: error instanceof Error ? error.message : String(error) })
      return { status: 'failed', wake_id: wakeId }
    }
  }

  /** Existing minute confirmation also observes a failed preparation job after worker loss. */
  private async failAdmission(tenantId: string, userId: string, wakeId: string, reason: string,
    completedAt = new Date(), captureConflicts: ProactiveCaptureConflicts = {}): Promise<void> {
    const replan = await this.mutate(tenantId, userId, async (db, current) => {
      const wake = await db.selectFrom('agent_session_pending_event').selectAll()
        .where('tenant_id', '=', tenantId).where('session_id', '=', current.session_id)
        .where('id', '=', wakeId).where('event_type', '=', 'proactive.wakeup').where('processed_at', 'is', null)
        .where(sql<boolean>`event_payload->>'admission_state'='pending'
          AND event_payload->>'execution_principal'=${userId}`).limit(1).executeTakeFirst()
      if (!wake) return false
      if ((wake.event_payload.trigger !== 'manual' && wake.event_payload.cadence_key !== proactiveCadenceKey(current)) ||
          wake.event_payload.config_revision !== current.config_revision) return true
      await db.updateTable('agent_session_pending_event').set({ processed_at: completedAt, disposition: 'record_only',
        event_payload: sql`event_payload || ${JSON.stringify({ admission_state: 'failed', outcome: 'failed',
          completed_at: completedAt.toISOString(), failure_code: reason,
          ...(Object.keys(captureConflicts).length ? { capture_conflicts: captureConflicts } : {}),
          retry_at: new Date(completedAt.getTime() + PROACTIVE_WAKE_RETRY_MS).toISOString() })}::jsonb`,
      }).where('tenant_id', '=', tenantId).where('session_id', '=', current.session_id)
        .where('id', '=', wakeId).execute()
      if (wake.event_payload.cadence_key === proactiveCadenceKey(current))
        await agentSessionRepository.proactiveSetSessionSchedule(agentSessionRepository.agentSessionScope(tenantId, db), current.session_id, wake.event_payload.attempt < PROACTIVE_WAKE_MAX_ATTEMPTS ? new Date(completedAt.getTime() + PROACTIVE_WAKE_RETRY_MS) : wake.event_payload.next_due_at ? new Date(wake.event_payload.next_due_at) : null)
    }, false)
    if (replan && await this.supersedeAdmission(tenantId, userId, wakeId, undefined, captureConflicts)) await this.tickWake(tenantId, userId)
  }

  /** Retain the bell obligation even if another slot is admitted before delivery succeeds. */
  private async queueWakeAlarm(tenantId: string, userId: string, settings: ProactiveSettings, wakeId: string, reason: string) {
    await this.db.updateTable('agent_session_pending_event').set({
      event_payload: sql`event_payload || jsonb_build_object('alarm_due_at',
        COALESCE(event_payload->>'alarm_due_at', ${new Date().toISOString()}::text), 'alarm_reason', ${reason}::text)`,
    }).where('tenant_id', '=', tenantId).where('session_id', '=', settings.session_id)
      .where('event_type', '=', 'proactive.wakeup').where('id', '=', wakeId).execute()
    console.error('[Proactive wake alarm due]', { tenant_id: tenantId, user_id: userId,
      session_id: settings.session_id, wake_id: wakeId, reason })
    await this.deliverWakeAlarms(tenantId, userId, settings)
  }
  /** Existing Sara Info dedupe owns delivery; the oldest attempt identifies one whole slot. */
  private async deliverWakeAlarms(tenantId: string, userId: string, settings: ProactiveSettings) {
    const alarms = await sql<{ id: string; root_id: string; event_payload: Record<string, any> }>`
      /* proactive_wake_alarms_v2 */
      SELECT alarm.id, root.id AS root_id, alarm.event_payload
      FROM agent_session_pending_event alarm
      JOIN LATERAL (
        SELECT candidate.id FROM agent_session_pending_event candidate
        WHERE candidate.tenant_id=alarm.tenant_id AND candidate.session_id=alarm.session_id
          AND candidate.event_type='proactive.wakeup'
          AND (candidate.id=alarm.id OR (alarm.scheduled_due_at IS NOT NULL
            AND candidate.scheduled_due_at=alarm.scheduled_due_at))
        ORDER BY candidate.created_at,candidate.id LIMIT 1
      ) root ON true
      WHERE alarm.tenant_id=${tenantId}::uuid AND alarm.session_id=${settings.session_id}::uuid
        AND alarm.event_type='proactive.wakeup' AND alarm.alarm_due_at IS NOT NULL
        AND alarm.alarm_notified_at IS NULL
      ORDER BY alarm.created_at,alarm.id`.execute(this.db)
    if (!alarms.rows.length) return
    const { NotificationService } = await import('./NotificationService')
    for (const alarm of alarms.rows) {
      try {
        const result = await new NotificationService(this.db).notifySaraInfo({ tenantId, userId,
          title: 'B konnte nicht geweckt werden',
          message: `Ich konnte meine Hintergrundarbeit zum geplanten Termin ${readableWakeTime(alarm.event_payload.scheduled_due_at ?? alarm.event_payload.alarm_due_at)} nicht zuverlässig starten. Grund: ${plainWakeFailureReason(alarm.event_payload.alarm_reason)}. Ich habe den Fehler festgehalten; mein nächster geplanter Termin bleibt bestehen.`,
          sourceKey: `proactive.wakeup:${alarm.root_id}`, sourceLabel: 'Mein Weckruf im Hintergrund',
          entityType: 'proactive_wake_failure', entityId: alarm.root_id,
          href: '/settings/sara/proactive', urgency: 'time_critical', needsDecision: false,
          provenance: { actor: 'proactive_scheduler', requested_by_user_id: userId,
            session_id: settings.session_id, wake_id: alarm.root_id } })
        if (!result.id) throw new Error('PROACTIVE_ALARM_DELIVERY_UNCONFIRMED')
        await this.db.updateTable('agent_session_pending_event').set({
          event_payload: sql`event_payload || jsonb_build_object('alarm_notified_at', ${new Date().toISOString()}::text,
            'alarm_notification_id', ${result.id}::text)`,
        }).where('tenant_id', '=', tenantId).where('session_id', '=', settings.session_id)
          .where('id', '=', alarm.id).execute()
      } catch (error) {
        // Notification failure cannot delay the next wake. The existing event retains the
        // unacknowledged obligation, and notifySaraInfo dedupes retry after a partial commit.
        await this.db.updateTable('agent_session_pending_event').set({
          event_payload: sql`event_payload || jsonb_build_object('alarm_delivery_failed_at', ${new Date().toISOString()}::text)`,
        }).where('tenant_id', '=', tenantId).where('session_id', '=', settings.session_id)
          .where('id', '=', alarm.id).execute()
        console.error('[Proactive bell delivery failed]', { tenant_id: tenantId, session_id: settings.session_id,
          wake_id: alarm.id, error: error instanceof Error ? error.message : String(error) })
      }
    }
  }
  async getHistory(tenantId: string, userId: string, cursor?: string, limit = 20) {
    const settings = await this.readSettings(tenantId, userId)
    if (!settings) throw new OperationError('Proactive is not initialized.', 'PROACTIVE_NOT_INITIALIZED', 404)
    await readProactiveBinding(this.db, tenantId, settings.thread_id, userId)
    limit = Math.max(1, Math.min(20, limit))
    const position = cursor
      ? (() => {
          try {
            return z
              .object({
                at: z.string().datetime(),
                id: z.string().uuid(),
                kind: z.enum(['run', 'wake', 'context']),
              })
              .strict()
              .parse(JSON.parse(Buffer.from(cursor, 'base64url').toString()))
          } catch {
            throw new OperationError('Invalid history cursor.', 'PROACTIVE_CURSOR_INVALID', 400)
          }
        })()
      : null
    const scope = agentSessionRepository.agentSessionScope(tenantId, this.db)
    const result = await agentSessionRepository.listProactiveHistoryPage(scope, settings.session_id, position, limit)
    const entries = result.rows,
      last = entries.at(-1)
    for (const entry of entries) {
      if (entry.kind !== 'wake' || !Object.hasOwn(entry.value, 'wake_detail_ref')) continue
      const payload = await readProactiveWakeDetail(this.db, tenantId, { id: entry.id, event_payload: entry.value })
      const { wake_detail_ref: _detailRef, ...value } = entry.value
      entry.value = { ...value, deltas: (Array.isArray(payload.deltas) ? payload.deltas : []).map(delta =>
        Object.fromEntries(['source', 'status', 'count', 'total', 'has_more'].map(key => [key, delta[key] ?? null]))) }
    }
    const runs = entries.filter((entry) => entry.kind === 'run')
    if (runs.length > 0) {
      const { agentSessionService } = await import('./AgentSessionService')
      const usage = await agentSessionService.getRunUsage(scope, settings.session_id, runs.map((run) => run.id))
      const safeNumber = (value: string | null) => {
        if (value === null) return null
        const number = Number(value)
        return Number.isSafeInteger(number) ? number : null
      }
      for (const entry of runs) {
        const measured = usage.get(entry.id)
        const usd =
          measured?.cost.amounts.length === 1 && measured.cost.amounts[0]?.currency === 'USD'
            ? measured.cost.amounts[0]
            : null
        const usdMicros = usd ? safeNumber(usd.amount_micros) : null
        entry.value = {
          ...entry.value,
          attempt_count: measured?.usage.attempt_count ?? null,
          cumulative_prompt_tokens:
            measured && measured.usage.attempt_count > 0 && measured.usage.input_tokens.status === 'known'
              ? safeNumber(measured.usage.input_tokens.value)
              : null,
          cumulative_completion_tokens:
            measured && measured.usage.attempt_count > 0 && measured.usage.output_tokens.status === 'known'
              ? safeNumber(measured.usage.output_tokens.value)
              : null,
          cost_usd:
            measured?.cost.status === 'known' && usdMicros !== null ? usdMicros / 1000000 : null,
        }
      }
    }
    return {
      entries,
      has_more: result.next !== null,
      next_cursor:
        result.next !== null && last
          ? Buffer.from(JSON.stringify({ at: last.at, id: last.id, kind: last.kind })).toString(
              'base64url'
            )
          : null,
    }
  }
}
