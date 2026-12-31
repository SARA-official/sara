import { loadChatBehavior } from '../ai-employees/canonical/chatBehavior'
import { CHAT_RUNTIME_CONTRACT, SHARED_SARA_VOICE_BLOCK } from '../ai-employees/canonical/sharedVoice'
import { sql } from 'kysely'
import { getDatabase } from '../config/database'
import { RuntimeProfileResolver } from '../ai-runtime/profiles'
import { buildAIWorkloadSettingsProjection } from '../ai-runtime/workloads/settingsProjection'
import { getTenantTeamRegistry } from '../coreengine/registry/teamRegistry'
import {
  DEFAULT_MODEL_ENTRY_ID, DEFAULT_MODEL_WORKLOAD, inReadingOrder, MODEL_WORK_DEFINITIONS, modelSettingHref,
} from '../processes/modelWork'
import { getCapabilityByModel, parseChatModelSelection } from '../ai-runtime/capabilities/modelRegistry'
import { configuredProviderRoute } from '../ai-runtime/usage/providerRoute'
import type { ProviderRoute } from '../ai-runtime/usage/providerAttempt'
import { getHeartbeatLaneContracts } from '../heartbeat/laneContracts'
import { createHeartbeatHealthStore } from '../heartbeat/healthStore'
import { automationService } from './AutomationService'
import { emailTriageService } from './EmailTriageService'
import { PROPOSAL_FEATURE_KEYS, proposalGovernanceService } from './ProposalGovernanceService'
import { companySetupSettingsService } from './CompanySetupSettingsService'
import { companySetupService, type CompanySetupRunState } from './CompanySetupService'
import { audioPresentationSettingsService } from './AudioPresentationSettingsService'
import {
  audioPresentationLastRun,
  type AudioPresentationLastRunResult,
} from './processCatalogAudioLastRun'
import {
  calendarSyncFacts,
  calendarSyncState,
  type CalendarSyncFacts,
  type CalendarSyncRow,
} from './processCatalogCalendarSync'
import {
  AUDIO_PRESENTATION_PROCESS_DEFINITION,
  AUDIO_PRESENTATION_PROCESS_ID,
  audioPresentationCatalogOverlay,
  type AudioPresentationCatalogConfiguration,
} from './audio-presentation/audioPresentationCatalog'
import { YouTubeSettingsService } from '../youtube/host/SettingsService'
import {
  MAIL_ROUTINE_EDITOR_LOCATION,
  MAIL_ROUTINE_SETTING_KEY,
  normalizeMailRoutineSettings,
} from '../routes/settings-mail-routine'
import { loadMailComposeSettings } from '../ai-employees/canonical/sources/mail-compose/settings'
import { MAIL_COMPOSER_FUNCTION_PROMPT } from '../ai-employees/canonical/sources/mail-compose/composerPrompt'

/**
 * Read-only catalogue of the built-in processes SARA runs: what each one is, whether it is on,
 * what triggers it, who runs it, with which model and instruction, and where each of those can be
 * changed today.
 *
 * This is a composition, not a registry. Every dynamic value is read at request time from the
 * owner that already holds it (proposal settings, workload catalogue, team routing, heartbeat tick
 * health, automation records). The static part below only names the processes and states the
 * facts that are compiled into Core. A value nobody owns yet is reported as unknown (`null`) and a
 * field without a setting is reported as `adjust.mode = 'code'`; nothing here invents a control.
 */

export type ProcessCatalogGroup =
  | 'guardrails'
  | 'proposals'
  | 'functions'
  | 'background'
  | 'automations'
export type ProcessCatalogState = 'on' | 'off' | null
export type ProcessCatalogTriggerKind = 'manual' | 'event' | 'schedule' | 'heartbeat' | null
export type ProcessCatalogExecutorKind = 'ai_employee' | 'worker' | 'request' | 'caller' | null
export type ProcessCatalogWrites =
  | 'direct'
  | 'proposes'
  | 'direct_and_proposes'
  | 'per_policy'
  | 'none'
  | null
export type ProcessCatalogInstructionSource =
  | 'code'
  | 'task_prompt'
  | 'stored_setting'
  | 'graph'
  | 'caller'
  | 'none'
  | null

/**
 * How a field can be changed today.
 * - `control`: an existing owner endpoint accepts the change; `write` names it.
 * - `link`: an existing owner page holds the setting.
 * - `code`: compiled into Core, not adjustable without a deploy.
 * - `platform`: a platform runtime setting an operator holds; not a workspace setting.
 * - `none`: the field does not apply to this process.
 */
export type ProcessCatalogAdjust =
  | {
      mode: 'control'
      write:
        | {
            method: 'PATCH'
            path: '/api/users/settings/proposals'
            document: 'proposal_automation'
            feature: string
          }
        | { method: 'PUT'; path: string; document: string }
        // Changes only the fields it names; `expected_revision` guards the write.
        | { method: 'PATCH'; path: string; document: string }
    }
  | { mode: 'link'; href: string }
  | { mode: 'code' }
  | { mode: 'platform' }
  | { mode: 'none' }

export interface ProcessCatalogEntry {
  id: string
  group: ProcessCatalogGroup
  label: string
  purpose: string
  /** `not_released`: named by the product but not part of this runtime yet. */
  availability: 'live' | 'not_released'
  defined_in: string
  state: { value: ProcessCatalogState; source: string | null; adjust: ProcessCatalogAdjust }
  trigger: { kind: ProcessCatalogTriggerKind; detail: string | null; adjust: ProcessCatalogAdjust }
  executor: {
    kind: ProcessCatalogExecutorKind
    route_key: string | null
    agents: Array<{ id: string; name: string }>
    queue: string | null
    adjust: ProcessCatalogAdjust
  }
  model: {
    workload: string | null
    provider: string | null
    /** The provider's own model name. */
    model: string | null
    /** Which account pays: the Token Plan or a directly billed provider key. */
    route?: ProviderRoute | null
    adjust: ProcessCatalogAdjust
  }
  instruction: {
    source: ProcessCatalogInstructionSource
    adjust: ProcessCatalogAdjust
    effective_text?: string
    is_default?: boolean
    editor_location?: string
  }
  /** Both editable composer prompts share the mail_compose setting owner's revision. */
  instruction_fields?: {
    revision: number
    adjust: ProcessCatalogAdjust
    fields: Array<{ key: 'composer.function_prompt' | 'composer.adaptation_prompt'; label: string;
      effective_text: string; default_text: string; is_default: boolean; reset_value: null | '' }>
  }
  /** Fixed canonical voice policy, displayed read-only; never owner-authored settings text. */
  shared_voice?: string
  configuration?: {
    revision: number
    sources: Record<string, boolean>
    writes: Record<string, boolean>
  }
  /** Effective settings of "Audio → Präsentation" (only on that entry). */
  audio_presentation?: AudioPresentationCatalogConfiguration
  sources: string[] | null
  writes: ProcessCatalogWrites
  writes_adjust: ProcessCatalogAdjust
  limits: {
    daily_limit: number
    global_daily_limit: number
    adjust: ProcessCatalogAdjust
  } | null
  counts: { total: number; enabled: number } | null
  last_run_at: string | null
  last_run_result?: CompanySetupRunState | AudioPresentationLastRunResult | null
  /** Last successful calendar sync run of one account (only on the `calendar.sync.*` rows). */
  calendar_sync?: CalendarSyncFacts
}

export interface ProcessCatalogResponse {
  generated_at: string
  entries: ProcessCatalogEntry[]
  /** Sources that could not be read; their fields are reported as unknown. */
  warnings: Array<{ source: string }>
}

const CODE: ProcessCatalogAdjust = { mode: 'code' }
const PLATFORM: ProcessCatalogAdjust = { mode: 'platform' }
const NONE: ProcessCatalogAdjust = { mode: 'none' }
const link = (href: string): ProcessCatalogAdjust => ({ mode: 'link', href })

const PROACTIVE_PAGE = '/settings/sara/proactive'
const PROACTIVE_SETTING_KEY = 'sara.proactive'
const PROMPT_PAGE = '/settings/ai/prompts'
const EMPLOYEES_PAGE = '/ai-employees'
const POLICIES_PAGE = '/policies'
const COMPANY_SETUP_TOOL_KEY = 'company_setup_apply_findings'
const HEARTBEAT_FRESH_MS = 10 * 60 * 1000

export interface FunctionDefinition {
  id: string
  label: string
  purpose: string
  defined_in: string
  trigger: { kind: ProcessCatalogTriggerKind; detail: string | null }
  executor: { kind: ProcessCatalogExecutorKind; route_key?: string; queue?: string }
  workload: string | null
  model_adjust: ProcessCatalogAdjust
  instruction: { source: ProcessCatalogInstructionSource; adjust: ProcessCatalogAdjust }
  sources: string[] | null
  writes: ProcessCatalogWrites
}

/** Facts compiled into Core. Each line cites the file that defines the behaviour. */
export const FUNCTION_DEFINITIONS: readonly FunctionDefinition[] = inReadingOrder([
  ...MODEL_WORK_DEFINITIONS,
  ...(['lagebild.hint_judgment','lagebild.hint_semantics'] as const).map((id):FunctionDefinition=>({
    id,label:id==='lagebild.hint_judgment'?'Heute: Kalendereinträge und Mailbezug prüfen':'Heute: Hinweise zusammenstellen',
    purpose:id==='lagebild.hint_judgment'?'Erkennt echte Termine und prüft, welche Mails dazugehören. Verwendet Kontakte, Beziehungen und gespeicherte Threads.':'Verbindet zusammengehörige belegte Hinweise und formuliert den gespeicherten Stand für Heute.',
    defined_in:id==='lagebild.hint_judgment'?'apps/core/src/services/lagebild/HintJudgmentService.ts':'apps/core/src/services/lagebild/HintCompositionService.ts',
    trigger:{kind:'heartbeat',detail:null},executor:{kind:'worker'},workload:id,
    model_adjust:link(`/automations?process=${id}`),instruction:{source:'stored_setting',adjust:link(`/automations?process=${id}`)},sources:['calendar','email','contact'],writes:'none',
  })),
  { id: 'chat', label: 'Chat', purpose: 'Chat replies and visible understanding, partial results and additions share this behavior instruction.',
    defined_in: 'apps/core/src/ai-employees/canonical/chatBehavior.ts',
    trigger: { kind: 'manual', detail: 'chat_message' }, executor: { kind: 'ai_employee', route_key: 'chat' },
    workload: 'chat.primary', model_adjust: link(modelSettingHref('chat')), instruction: { source: 'code', adjust: CODE },
    sources: ['authorized_chat_context'], writes: 'per_policy' },
  {
    id: 'company.setup',
    label: 'Company setup',
    purpose:
      'Currently researches a company from its website and fills in its details. Saved email, attachment, file and note source settings are not active yet.',
    defined_in: 'apps/core/src/services/CompanySetupService.ts',
    trigger: { kind: 'manual', detail: 'company_details_button' },
    executor: { kind: 'ai_employee', route_key: 'research' },
    // Runs as a task, and tasks run on the workspace default model.
    workload: DEFAULT_MODEL_WORKLOAD,
    model_adjust: link(modelSettingHref(DEFAULT_MODEL_ENTRY_ID)),
    instruction: { source: 'code', adjust: CODE },
    sources: ['web', 'email', 'asset', 'note'],
    writes: 'direct_and_proposes',
  },
  {
    ...AUDIO_PRESENTATION_PROCESS_DEFINITION,
    model_adjust: link(modelSettingHref(AUDIO_PRESENTATION_PROCESS_ID)),
    // Overlaid by the stored setting below; this is what shows if the setting cannot be read.
    instruction: { source: 'code', adjust: CODE },
  },
  {
    id: 'youtube.analysis',
    label: 'YouTube intelligence',
    purpose: 'Imports YouTube captions and creates a source-grounded analysis. Runtime access also depends on the module and capability rollout.',
    defined_in: 'apps/core/src/youtube/host/BrokerService.ts',
    trigger: { kind: 'event', detail: 'youtube_analysis' },
    executor: { kind: 'worker' },
    workload: 'youtube.analysis',
    model_adjust: link(modelSettingHref('youtube.analysis')),
    instruction: { source: 'code', adjust: CODE },
    sources: ['youtube_video'],
    writes: 'direct',
  },
  {
    id: 'agent.task_work',
    label: 'AI employee task work',
    purpose: 'An AI employee works on a task assigned to it or to its team queue.',
    defined_in: 'apps/core/src/ai-employees/canonical/runtime/loop.ts',
    trigger: { kind: 'event', detail: 'task_assigned' },
    executor: { kind: 'ai_employee' },
    // Runs as a task, and tasks run on the workspace default model.
    workload: DEFAULT_MODEL_WORKLOAD,
    model_adjust: link(modelSettingHref(DEFAULT_MODEL_ENTRY_ID)),
    instruction: { source: 'task_prompt', adjust: link(PROMPT_PAGE) },
    sources: null,
    writes: 'per_policy',
  },
  {
    id: 'work.capture_triage',
    label: 'Work capture triage',
    purpose: 'Classifies a private capture and proposes a first step.',
    defined_in: 'apps/core/src/services/WorkCaptureService.ts',
    trigger: { kind: 'manual', detail: 'capture_analyze' },
    executor: { kind: 'request' },
    workload: 'work.capture_triage',
    model_adjust: link(modelSettingHref('work.capture_triage')),
    instruction: { source: 'code', adjust: CODE },
    sources: ['capture'],
    writes: 'proposes',
  },
  {
    id: 'email.triage_ai_step',
    label: 'Email triage',
    purpose: 'Classifies incoming mail with a model after the rule-based steps.',
    defined_in: 'apps/core/src/services/EmailTriageService.ts',
    trigger: { kind: 'heartbeat', detail: 'email_enrich' },
    executor: { kind: 'worker', queue: 'email.enrich' },
    workload: 'email.triage',
    model_adjust: link(modelSettingHref('email.triage_ai_step')),
    instruction: { source: 'stored_setting', adjust: link('/settings/inbound-email') },
    sources: ['email', 'asset', 'contact'],
    writes: 'direct',
  },
  {
    id: 'review_center.prediction',
    label: 'Review Center prediction',
    purpose: 'Records what SARA expects you to decide before you decide; it never decides itself.',
    defined_in: 'apps/core/src/services/review-center/ReviewCenterPredictionService.ts',
    trigger: { kind: 'event', detail: 'review_item_opened' },
    executor: { kind: 'worker', queue: 'review_center_prediction' },
    workload: 'chat.utility',
    model_adjust: link(modelSettingHref('chat.utility')),
    instruction: { source: 'code', adjust: CODE },
    sources: ['review_item'],
    writes: 'none',
  },
  {
    id: 'voice_input.transcription',
    label: 'Voice input transcription',
    purpose: 'Turns a recording into text.',
    defined_in: 'apps/core/src/services/voice-input/VoiceInputTranscriptionService.ts',
    trigger: { kind: 'manual', detail: 'microphone' },
    executor: { kind: 'request' },
    workload: null,
    model_adjust: link(modelSettingHref('voice_input.transcription')),
    instruction: { source: 'code', adjust: CODE },
    sources: ['recording'],
    writes: 'none',
  },
  {
    id: 'knowledge.generation',
    label: 'Knowledge generation',
    purpose: 'Writes knowledge records about contacts, companies, tasks and other objects.',
    defined_in: 'apps/core/src/services/KnowledgeGenerationService.ts',
    trigger: { kind: 'event', detail: 'object_changed' },
    executor: { kind: 'worker', queue: 'learner' },
    workload: 'knowledge.generation',
    model_adjust: link(modelSettingHref('knowledge.generation')),
    instruction: { source: 'code', adjust: CODE },
    sources: ['contact', 'company', 'task', 'note', 'calendar', 'asset'],
    writes: 'direct',
  },
  {
    id: 'evidence_research',
    label: 'Evidence research',
    purpose: 'Answers a question from your data in several planned steps and cites its evidence.',
    defined_in: 'apps/core/src/services/EvidenceResearchRunService.ts',
    trigger: { kind: 'event', detail: 'chat_or_tool' },
    executor: { kind: 'worker', queue: 'evidence_research' },
    workload: 'evidence_research.synthesis',
    model_adjust: link(modelSettingHref('evidence_research')),
    instruction: { source: 'code', adjust: CODE },
    sources: null,
    writes: 'none',
  },
  {
    id: 'agent.research_subprocess',
    label: 'Detached research',
    purpose: 'A research run an AI employee starts on the side and collects later.',
    defined_in: 'apps/core/src/ai-employees/canonical/sources/research/prompt.ts',
    trigger: { kind: 'event', detail: 'agent_dispatch' },
    executor: { kind: 'ai_employee' },
    workload: 'agent.relationship_research',
    model_adjust: link(modelSettingHref('agent.research_subprocess')),
    instruction: { source: 'code', adjust: CODE },
    sources: null,
    writes: 'none',
  },
  {
    id: 'mail.composer',
    label: 'Im Composer mit SARA',
    purpose: 'Schreibt oder überarbeitet auf deine Bitte einen ungesendeten Entwurf im Ton des Empfängers.',
    defined_in: 'apps/core/src/ai-employees/canonical/sources/mail-compose/compose.ts',
    trigger: { kind: 'manual', detail: 'composer_ask' },
    executor: { kind: 'request', route_key: 'outbound/drafts/:id/revise' },
    workload: 'mail.composer',
    model_adjust: link('/automations?process=mail.composer'),
    instruction: { source: 'stored_setting', adjust: { mode: 'control', write: {
      method: 'PUT', path: '/api/mail-compose/composer/settings', document: 'mail_compose',
    } } },
    sources: ['email', 'contact'],
    writes: 'direct',
  },
  {
    id: 'mail.compose',
    label: 'Mails schreiben',
    purpose: 'Schreibt E-Mails im persönlichen Ton für den jeweiligen Empfänger.',
    defined_in: 'apps/core/src/ai-employees/canonical/sources/mail-compose/compose.ts',
    trigger: { kind: 'manual', detail: 'mail_compose' },
    executor: { kind: 'request', route_key: 'mail-compose' },
    workload: 'mail.compose',
    model_adjust: link('/automations?process=mail.compose'),
    instruction: { source: 'stored_setting', adjust: link('/settings/mail-voice') },
    sources: ['email', 'contact'],
    writes: 'none',
  },
  {
    id: 'document.page_read',
    label: 'Dokumentfotos lesen',
    purpose:
      'Liest Dokumentfotos je Seite mit Tesseract und dem gewählten Bildmodell und macht Abweichungen sichtbar.',
    defined_in: 'apps/core/src/services/document-ocr/imagePageRead.ts',
    trigger: { kind: 'event', detail: 'asset_text_extraction' },
    executor: { kind: 'worker', queue: 'asset_extract' },
    workload: 'document.page_read',
    model_adjust: link('/automations?process=document.page_read'),
    instruction: { source: 'code', adjust: CODE },
    sources: ['asset'],
    writes: 'none',
  },
  {
    id: 'proactive',
    label: 'SARA in the background',
    purpose: 'Wakes up by itself, looks at what changed and reports. Its model is set on its own page.',
    defined_in: 'apps/core/src/services/ProactiveService.ts',
    trigger: { kind: 'heartbeat', detail: null },
    executor: { kind: 'worker' },
    workload: null,
    model_adjust: link(PROACTIVE_PAGE),
    instruction: { source: 'stored_setting', adjust: link(PROACTIVE_PAGE) },
    sources: null,
    writes: 'per_policy',
  },
])

/** One-line purposes for the heartbeat lanes; the lane list itself comes from the lane contracts. */
const HEARTBEAT_PURPOSES: Record<string, string> = {
  'connector.fetch': 'Fetches mail, calendar and contacts from connected accounts.',
  'email.spam_scan': 'Scores incoming mail for spam.',
  'email.gate': 'Decides which incoming mail is let through.',
  'email.enrich': 'Enriches mail and runs the triage model step.',
  'feed.materialize': 'Builds the prepared mail feed.',
  'asset.extract': 'Extracts text from documents and images.',
  'activity.aggregate': 'Aggregates activity events.',
  'object.enrich': 'Prepares metadata for objects.',
  'prepared.advance': 'Chunks, embeds and indexes prepared content.',
  'memory.firewall': 'Promotes reviewed memories into knowledge.',
  'artifact.render': 'Renders queued artifact revisions.',
  'automation.schedule_dispatch': 'Starts saved automations whose schedule is due.',
  'task_tool.mutation_repair': 'Repairs interrupted task changes made by tools.',
  'ai_employee.runtime_reentry': 'Wakes AI employees whose waiting work can continue.',
  'ai_budget.reservation_expiry': 'Releases expired AI budget reservations.',
  'tool_broker.result_retention': 'Removes expired tool results.',
  'integration.sync_run_reaper': 'Closes abandoned sync runs.',
  'contacts.purge': 'Removes contacts whose retention period has ended.',
  'outbound.send_drain': 'Sends queued outbound mail.',
  'contacts.waiting_assessor': 'Works out who is waiting for whom in a conversation.',
}

function toIso(value: unknown): string | null {
  if (!value) return null
  const date = value instanceof Date ? value : new Date(String(value))
  return Number.isNaN(date.getTime()) ? null : date.toISOString()
}

export class ProcessCatalogService {
  async getCatalog(input: { tenantId: string; userId: string }): Promise<ProcessCatalogResponse> {
    const warnings: Array<{ source: string }> = []
    const safe = async <T>(source: string, read: () => Promise<T>): Promise<T | null> => {
      try {
        return await read()
      } catch {
        warnings.push({ source })
        return null
      }
    }
    const db = getDatabase()

    const [
      proposalSettings,
      proposalLastRuns,
      workloads,
      team,
      latestTick,
      automations,
      emailTriage,
      mailRoutineSettings,
      proactiveModel,
      mailComposeSettings,
      companySetupTool,
      companySetupSettings,
      companySetupLastRun,
      audioPresentationSettings,
      audioPresentationVoice,
      audioPresentationLastJob,
      youtubeSettings,
      chatBehavior,
      calendarSyncRows,
    ] = await Promise.all([
      safe('proposal_settings', () =>
        proposalGovernanceService.getSettings(input.userId, input.tenantId)
      ),
      safe('proposal_history', async () => {
        const result = await sql<{ feature: string | null; last_created_at: Date | null }>`
          SELECT performance_metrics->>'source_feature' AS feature, max(created_at) AS last_created_at
          FROM ai_proposal
          WHERE tenant_id = ${input.tenantId}
          GROUP BY 1
        `.execute(db)
        return new Map(result.rows.map((row) => [row.feature ?? '', toIso(row.last_created_at)]))
      }),
      safe('ai_workloads', async () => {
        const projection = await buildAIWorkloadSettingsProjection({
          tenantId: input.tenantId,
          userId: input.userId,
          resolver: new RuntimeProfileResolver(db),
        })
        return new Map([
          [DEFAULT_MODEL_WORKLOAD, projection.workspace_default],
          ...projection.workloads.map((row) => [String(row.workload), row] as const),
        ])
      }),
      safe('team_routing', () => getTenantTeamRegistry(input.tenantId)),
      safe('heartbeat', () => createHeartbeatHealthStore(db).getLatestTick()),
      safe('automations', () => automationService.list(input.tenantId)),
      safe('email_triage', () =>
        emailTriageService.getEffectiveSettings({ tenantId: input.tenantId, userId: input.userId })
      ),
      safe('mail_routine', async () => {
        const row = await db
          .selectFrom('user_settings')
          .select('value')
          .where('tenant_id', '=', input.tenantId)
          .where('user_id', '=', input.userId)
          .where('key', '=', MAIL_ROUTINE_SETTING_KEY)
          .executeTakeFirst()
        return normalizeMailRoutineSettings(row?.value)
      }),
      safe('proactive_model', async () => {
        const row = await db.selectFrom('user_settings').select('value')
          .where('tenant_id', '=', input.tenantId).where('user_id', '=', input.userId)
          .where('key', '=', PROACTIVE_SETTING_KEY).executeTakeFirst()
        const stored = (row?.value as { model?: unknown } | undefined)?.model
        // Null: this user picked none, so the wake runs on the workspace default model.
        if (typeof stored !== 'string' || !stored) return null
        const provider = parseChatModelSelection(stored)?.provider ?? getCapabilityByModel(stored)?.provider ?? null
        if (!provider) return { provider, model: stored, route: null }
        const { route } = await configuredProviderRoute({ tenantId: input.tenantId, provider, model: stored, db })
        return { provider, model: stored, route }
      }),
      safe('mail_compose_settings', () =>
        loadMailComposeSettings({ tenantId: input.tenantId, userId: input.userId }, db)
      ),
      safe('tool_catalog', () =>
        db
          .selectFrom('tool_catalog')
          .select('tool_key')
          .where('tool_key', '=', COMPANY_SETUP_TOOL_KEY)
          .where('status', '=', 'active')
          .executeTakeFirst()
      ),
      safe('company_setup_settings', () =>
        companySetupSettingsService.getEffective(input.tenantId)
      ),
      safe('company_setup_last_run', () =>
        companySetupService.getLatestTenantRunSummary(input.tenantId)
      ),
      safe('audio_presentation_settings', () =>
        audioPresentationSettingsService.getEffective(input.tenantId)
      ),
      // Which model turns a recording into text; read lazily, it is the only use here.
      safe('voice_input', async () => {
        const { voiceInputTranscriptionService } =
          await import('./voice-input/VoiceInputTranscriptionService')
        return voiceInputTranscriptionService.getStatus({ tenantId: input.tenantId })
      }),
      safe('audio_presentation_last_run', async () => {
        const result = await sql<{
          status: string | null
          finished_at: Date | null
          updated_at: Date | null
          created_at: Date | null
        }>`
          SELECT status::text AS status, finished_at, updated_at, created_at
          FROM ai_knowledge_job
          WHERE tenant_id = ${input.tenantId}::uuid
            AND job_type = 'audio_presentation'
          ORDER BY created_at DESC
          LIMIT 1
        `.execute(db)
        // `found: false` = read and there is none ("noch nie gelaufen"); a failed read is `null`.
        return {
          found: result.rows.length > 0,
          run: audioPresentationLastRun(result.rows[0] ?? null),
        }
      }),
      safe('youtube_settings', () => new YouTubeSettingsService().get(input.tenantId)),
      safe('chat_behavior', () => loadChatBehavior(input.tenantId, db)),
      // Last successful calendar run per account from the durable run ledger, plus the newest
      // failed or partial run after it. Read-only.
      safe('calendar_sync_runs', async () => {
        const result = await sql<CalendarSyncRow & { id: string }>`
          SELECT a.id::text AS id, a.provider::text AS provider, a.account_email, a.account_label,
                 a.status, a.heartbeat_sync_enabled,
                 ok.finished_at AS ok_finished_at, ok.started_at AS ok_started_at,
                 ok.counters AS ok_counters,
                 bad.finished_at AS bad_finished_at, bad.started_at AS bad_started_at,
                 bad.error AS bad_error
          FROM integration_account a
          LEFT JOIN LATERAL (
            SELECT r.started_at, r.finished_at, r.counters
            FROM sync_run r
            WHERE r.integration_account_id = a.id AND r.product = 'calendar' AND r.status = 'success'
            ORDER BY r.started_at DESC LIMIT 1
          ) ok ON true
          LEFT JOIN LATERAL (
            SELECT r.started_at, r.finished_at, r.error
            FROM sync_run r
            WHERE r.integration_account_id = a.id AND r.product = 'calendar'
              AND r.status IN ('error', 'partial')
              AND (ok.started_at IS NULL OR r.started_at > ok.started_at)
            ORDER BY r.started_at DESC LIMIT 1
          ) bad ON true
          WHERE a.tenant_id = ${input.tenantId}::uuid
            AND a.user_id = ${input.userId}::uuid
            AND a.provider IN ('google', 'microsoft')
            AND a.deleted_at IS NULL
            AND coalesce((a.enabled_products->>'calendar')::boolean, true)
          ORDER BY a.provider, a.created_at
        `.execute(db)
        return result.rows
      }),
    ])
    const audioPresentation = audioPresentationCatalogOverlay(
      audioPresentationSettings,
      audioPresentationVoice
    )

    // A named profile is what the outline runs on; without one it follows the default model.
    const outlineProfileKey = audioPresentationSettings?.outline_model_profile.value
    const outlineModel = outlineProfileKey ? await safe('audio_presentation_model', async () => {
      const { profile } = await new RuntimeProfileResolver(db)
        .resolveStoredProfile({ tenantId: input.tenantId, profileKey: outlineProfileKey })
      const { provider, model } = profile
      const { route } = await configuredProviderRoute({ tenantId: input.tenantId, provider, model, db })
      return { provider, model, route }
    }) : null

    const activeAgents = team
      ? [...team.agents_by_id.values()]
          .filter((agent) => agent.is_enabled && agent.status === 'active')
          .sort((left, right) => left.sort_order - right.sort_order)
          .map((agent) => ({ id: agent.id, name: agent.display_name || agent.name }))
      : []
    const activeAgentIds = new Set(activeAgents.map((agent) => agent.id))
    const agentsForRoute = (routeKey: string | undefined): Array<{ id: string; name: string }> => {
      if (!team) return []
      if (!routeKey) return activeAgents
      const route = team.routing_by_key.get(routeKey)
      const agent = route ? team.agents_by_id.get(route.agent_id) : undefined
      return agent ? [{ id: agent.id, name: agent.display_name || agent.name }] : []
    }
    const modelFor = (
      workload: string | null,
      adjust: ProcessCatalogAdjust,
      own?: { provider: string | null; model: string; route: ProviderRoute | null } | null
    ) => {
      const row = workload ? workloads?.get(workload) : undefined
      const provider = own ? own.provider : row?.effective.provider ?? null
      const model = own?.model ?? row?.effective.model ?? null
      return {
        workload,
        provider,
        model: model && (parseChatModelSelection(model)?.nativeModel ?? model.replace(`${provider}/`, '')),
        route: own ? own.route : row?.configured_route ?? null,
        adjust,
      }
    }

    const entries: ProcessCatalogEntry[] = []

    // The AI cost limit is named here so it has its place in the list. Its figures (limits, spend,
    // mode) are not copied into this catalogue: they belong to the usage accounting report at
    // `GET /api/usage/ai`, and the page reads them there, under that endpoint's own guard.
    entries.push({
      id: 'ai.cost_limit',
      group: 'guardrails',
      label: 'AI cost limit',
      purpose: 'Stops model requests once the workspace has used its daily or monthly AI budget.',
      availability: 'live',
      defined_in: 'apps/core/src/ai-runtime/usage/ProviderAttemptAccounting.ts',
      state: { value: null, source: 'usage_accounting', adjust: PLATFORM },
      trigger: { kind: 'event', detail: 'before_model_request', adjust: CODE },
      executor: { kind: 'request', route_key: null, agents: [], queue: null, adjust: CODE },
      model: { workload: null, provider: null, model: null, adjust: NONE },
      instruction: { source: 'none', adjust: NONE },
      sources: null,
      writes: 'none',
      writes_adjust: NONE,
      limits: null,
      counts: null,
      last_run_at: null,
    })

    for (const feature of PROPOSAL_FEATURE_KEYS) {
      const rule = proposalSettings?.features[feature]
      const control: ProcessCatalogAdjust = {
        mode: 'control',
        write: {
          method: 'PATCH',
          path: '/api/users/settings/proposals',
          document: 'proposal_automation',
          feature,
        },
      }
      entries.push({
        id: `proposals.${feature}`,
        group: 'proposals',
        label: `Proposals: ${feature}`,
        purpose: `SARA may create proposals in the ${feature} area; you decide on each one.`,
        availability: 'live',
        defined_in: 'apps/core/src/services/ProposalGovernanceService.ts',
        state: {
          value: rule ? (rule.enabled ? 'on' : 'off') : null,
          source: rule ? 'user_setting' : null,
          adjust: control,
        },
        // Only the mail follow-up has a built-in generator on this runtime, and it is started by
        // hand. For every other area a proposal appears when an agent or an automation creates one;
        // no trigger of its own is defined, so the kind stays unknown.
        trigger:
          feature === 'mails'
            ? { kind: 'manual', detail: 'autonomy_tick', adjust: CODE }
            : { kind: null, detail: null, adjust: CODE },
        executor: {
          kind: 'caller',
          route_key: null,
          agents: rule
            ? activeAgents.filter((agent) => rule.allowed_agent_ids.includes(agent.id))
            : [],
          queue: null,
          adjust: CODE,
        },
        model: { workload: null, provider: null, model: null, adjust: NONE },
        instruction: { source: 'caller', adjust: NONE },
        sources: null,
        writes: 'proposes',
        writes_adjust: CODE,
        limits:
          rule && proposalSettings
            ? {
                daily_limit: rule.daily_limit,
                global_daily_limit: proposalSettings.global_daily_limit,
                adjust: control,
              }
            : null,
        counts: null,
        last_run_at: proposalLastRuns?.get(feature) ?? null,
      })
    }

    for (const definition of FUNCTION_DEFINITIONS) {
      const isChat = definition.id === 'chat'
      const isCompanySetup = definition.id === 'company.setup'
      const isAudioPresentation = definition.id === AUDIO_PRESENTATION_PROCESS_ID
      const isYouTube = definition.id === 'youtube.analysis'
      const isMailCompose = definition.id === 'mail.compose'
      const isComposer = definition.id === 'mail.composer'
      const released = !isCompanySetup || Boolean(companySetupTool)
      const agents =
        definition.executor.kind === 'ai_employee'
          ? agentsForRoute(definition.executor.route_key)
          : []
      let state: ProcessCatalogEntry['state'] = { value: 'on', source: 'code', adjust: CODE }
      if (isCompanySetup) {
        state = {
          value: released && agents.some((agent) => activeAgentIds.has(agent.id)) ? 'on' : 'off',
          source: 'tool_catalog_and_team_routing',
          adjust: link(agents.length === 1 ? `/employees/${agents[0].id}` : EMPLOYEES_PAGE),
        }
      } else if (!released) {
        state = { value: null, source: null, adjust: CODE }
      } else if (definition.id === 'email.triage_ai_step') {
        state = {
          value: emailTriage ? (emailTriage.ai_step_enabled ? 'on' : 'off') : null,
          source: emailTriage ? 'user_setting_and_env' : null,
          adjust: link('/settings/inbound-email'),
        }
      } else if (definition.id === 'voice_input.transcription') {
        // On only when a voice model is chosen; that choice lives with the model settings and is
        // not read here.
        state = { value: null, source: null, adjust: link(modelSettingHref(definition.id)) }
      } else if (definition.id === 'knowledge.generation') {
        state = { value: null, source: null, adjust: link(modelSettingHref(definition.id)) }
      } else if (isYouTube) {
        state = {
          value: youtubeSettings ? (youtubeSettings.effective.enabled ? 'on' : 'off') : null,
          source: youtubeSettings ? 'youtube_intelligence_setting' : null,
          adjust: {
            mode: 'control',
            write: {
              method: 'PATCH',
              path: '/api/youtube/settings',
              document: 'youtube_intelligence',
            },
          },
        }
      }

      entries.push({
        id: definition.id,
        group: 'functions',
        label: definition.label,
        purpose: definition.purpose,
        availability: released ? 'live' : 'not_released',
        defined_in: definition.defined_in,
        state,
        trigger: { ...definition.trigger, adjust: CODE },
        executor: {
          kind: definition.executor.kind,
          route_key: definition.executor.route_key ?? null,
          agents,
          queue: definition.executor.queue ?? null,
          adjust:
            definition.executor.kind === 'ai_employee'
              ? link(agents.length === 1 ? `/employees/${agents[0].id}` : EMPLOYEES_PAGE)
              : CODE,
        },
        model: definition.id === 'voice_input.transcription'
          ? { workload: null, provider: audioPresentationVoice?.provider ?? null, model: audioPresentationVoice?.model ?? null,
              route: audioPresentationVoice?.provider ? 'direct' : null, adjust: definition.model_adjust }
          : definition.id === 'proactive'
            // A failed read stays "unknown" instead of naming the default model.
            ? { ...modelFor(warnings.some(({ source }) => source === 'proactive_model') ? null : DEFAULT_MODEL_WORKLOAD,
                definition.model_adjust, proactiveModel), workload: null }
          : definition.id === AUDIO_PRESENTATION_PROCESS_ID
            ? modelFor(outlineProfileKey && !outlineModel ? null : definition.workload, definition.model_adjust, outlineModel)
          : modelFor(definition.workload, definition.model_adjust),
        ...(isComposer && mailComposeSettings ? { instruction_fields: {
          revision: mailComposeSettings.revision, adjust: definition.instruction.adjust,
          fields: [
            { key: 'composer.function_prompt' as const, label: 'Funktions-Prompt',
              effective_text: mailComposeSettings.composer.function_prompt,
              default_text: MAIL_COMPOSER_FUNCTION_PROMPT,
              is_default: mailComposeSettings.composer.function_prompt_is_default, reset_value: null },
            { key: 'composer.adaptation_prompt' as const, label: 'Anpassungs-Prompt',
              effective_text: mailComposeSettings.composer.adaptation_prompt, default_text: '',
              is_default: mailComposeSettings.composer.adaptation_prompt === '', reset_value: '' as const },
          ],
        } } : {}),
        instruction:
          isComposer && mailComposeSettings
            ? { source: 'stored_setting', adjust: definition.instruction.adjust,
                effective_text: mailComposeSettings.composer.function_prompt,
                is_default: mailComposeSettings.composer.function_prompt_is_default,
                editor_location: '/automations?process=mail.composer' }
            : isMailCompose && mailComposeSettings
            ? {
                source: 'stored_setting',
                adjust: link('/settings/mail-voice'),
                effective_text: [
                  mailComposeSettings.instruction.effective_text,
                  'Regeln:',
                  ...mailComposeSettings.rules.map((rule) => `- ${rule}`),
                ].join('\n'),
                is_default: mailComposeSettings.instruction.is_default,
                editor_location: mailComposeSettings.instruction.editor_location,
              }
            : isChat && chatBehavior
            ? { source: 'stored_setting', adjust: { mode: 'control', write: { method: 'PUT', path: '/api/settings/chat-behavior', document: 'chat_behavior' } }, ...chatBehavior.instruction }
            : isChat
              ? { source: null, adjust: { mode: 'none' } }
              : isCompanySetup && companySetupSettings
            ? {
                source: 'stored_setting',
                adjust: {
                  mode: 'control',
                  write: {
                    method: 'PUT',
                    path: '/api/settings/company-setup',
                    document: 'company_setup',
                  },
                },
                effective_text: companySetupSettings.instruction.effective_text,
                is_default: companySetupSettings.instruction.is_default,
                editor_location: companySetupSettings.instruction.editor_location,
              }
            : isAudioPresentation && audioPresentation.instruction
              ? audioPresentation.instruction
              : definition.instruction,
        ...(isAudioPresentation && audioPresentation.audio_presentation
          ? { audio_presentation: audioPresentation.audio_presentation }
          : {}),
        ...(isChat ? { shared_voice: [SHARED_SARA_VOICE_BLOCK, CHAT_RUNTIME_CONTRACT].join('\n') } : {}),
        ...(isChat && chatBehavior ? { configuration: { revision: chatBehavior.revision, sources: {}, writes: {} } } : {}),
        ...(isCompanySetup && companySetupSettings
          ? {
              configuration: {
                revision: companySetupSettings.revision,
                sources: companySetupSettings.sources,
                writes: companySetupSettings.writes,
              },
            }
          : {}),
        sources:
          isCompanySetup && companySetupSettings
            ? companySetupSettings.sources.website
              ? ['website']
              : []
            : definition.sources,
        writes:
          isCompanySetup && companySetupSettings
            ? companySetupSettings.writes.fill_empty_directly &&
              companySetupSettings.writes.propose_changes
              ? 'direct_and_proposes'
              : companySetupSettings.writes.fill_empty_directly
                ? 'direct'
                : companySetupSettings.writes.propose_changes
                  ? 'proposes'
                  : 'none'
            : definition.writes,
        writes_adjust:
          isCompanySetup && companySetupSettings
            ? {
                mode: 'control',
                write: {
                  method: 'PUT',
                  path: '/api/settings/company-setup',
                  document: 'company_setup',
                },
              }
            : definition.writes === 'per_policy'
              ? link(POLICIES_PAGE)
              : CODE,
        limits: null,
        counts: null,
        last_run_at: isCompanySetup
          ? (companySetupLastRun?.last_run_at ?? null)
          : isAudioPresentation
            ? (audioPresentationLastJob?.run.last_run_at ?? null)
            : null,
        ...(isCompanySetup ? { last_run_result: companySetupLastRun?.state ?? null } : {}),
        // Present only when the ledger was read: the page then says "noch nie gelaufen" for no
        // job and "?" when the read failed.
        ...(isAudioPresentation && audioPresentationLastJob
          ? { last_run_result: audioPresentationLastJob.run.last_run_result }
          : {}),
      })
    }

    const tickAt = latestTick ? toIso(latestTick.finished_at ?? latestTick.created_at) : null
    const tickFresh = tickAt ? Date.now() - new Date(tickAt).getTime() < HEARTBEAT_FRESH_MS : false
    const tickLanes = new Set(
      (latestTick?.lanes ?? [])
        .filter((lane) => lane.status !== 'skipped' && lane.status !== 'failed')
        .map((lane) => String(lane.lane))
    )
    for (const contract of getHeartbeatLaneContracts()) {
      const ran = tickLanes.has(contract.id)
      entries.push({
        id: `heartbeat.${contract.id}`,
        group: 'background',
        label: contract.label,
        purpose: HEARTBEAT_PURPOSES[contract.id] ?? '',
        availability: 'live',
        defined_in: `apps/core/src/${contract.executorPath}`,
        // A lane that reported in a recent tick is on. A lane missing from the tick may be switched
        // off or simply not due, so its state stays unknown instead of being reported as off.
        state: {
          value: ran && tickFresh ? 'on' : null,
          source: ran && tickFresh ? 'heartbeat_tick' : null,
          adjust: PLATFORM,
        },
        trigger: { kind: 'heartbeat', detail: contract.executionMode, adjust: PLATFORM },
        executor: {
          kind: 'worker',
          route_key: null,
          agents: [],
          queue: contract.queue,
          adjust: CODE,
        },
        model: { workload: null, provider: null, model: null, adjust: NONE },
        instruction: { source: 'none', adjust: NONE },
        sources: null,
        writes: 'direct',
        writes_adjust: CODE,
        limits: null,
        counts: null,
        last_run_at: ran ? tickAt : null,
      })
    }

    for (const row of calendarSyncRows ?? []) {
      const facts = calendarSyncFacts(row)
      entries.push({
        id: `calendar.sync.${row.id}`,
        group: 'background',
        label: `Calendar sync (${facts.provider})`,
        // The subline of the row is the account the run belongs to.
        purpose: facts.account ?? '',
        availability: 'live',
        defined_in: 'apps/core/src/services/ExternalSyncService.ts',
        state: {
          value: calendarSyncState(row, facts.last_success_at),
          source: 'sync_run',
          adjust: PLATFORM,
        },
        trigger: { kind: 'heartbeat', detail: null, adjust: PLATFORM },
        executor: { kind: 'worker', route_key: null, agents: [], queue: null, adjust: CODE },
        model: { workload: null, provider: null, model: null, adjust: NONE },
        instruction: { source: 'none', adjust: NONE },
        sources: ['calendar'],
        writes: 'direct',
        writes_adjust: CODE,
        limits: null,
        counts: null,
        last_run_at: facts.last_success_at,
        last_run_result: facts.last_success_at ? 'completed' : null,
        calendar_sync: facts,
      })
    }

    const automationList = automations ?? null
    const lastAutomationRun = (automationList ?? [])
      .map((automation) => toIso(automation.last_run?.started_at))
      .filter((value): value is string => Boolean(value))
      .sort()
      .pop()
    const enabledAutomations = (automationList ?? []).filter((item) => item.is_enabled).length
    entries.push({
      id: 'automations.saved',
      group: 'automations',
      label: 'Saved automations',
      purpose:
        'Automations built by hand in the builder, with a manual, event or schedule trigger.',
      availability: 'live',
      defined_in: 'apps/core/src/services/AutomationService.ts',
      state: {
        value: automationList ? (enabledAutomations > 0 ? 'on' : 'off') : null,
        source: automationList ? 'automation_records' : null,
        adjust: link('#saved-automations'),
      },
      trigger: { kind: null, detail: 'per_record', adjust: link('#saved-automations') },
      executor: {
        kind: 'worker',
        route_key: null,
        agents: [],
        queue: 'workflow.run',
        adjust: link('#saved-automations'),
      },
      model: { workload: null, provider: null, model: null, adjust: NONE },
      instruction: { source: 'graph', adjust: link('#saved-automations') },
      sources: null,
      writes: null,
      writes_adjust: NONE,
      limits: null,
      counts: automationList ? { total: automationList.length, enabled: enabledAutomations } : null,
      last_run_at: lastAutomationRun ?? null,
    })

    entries.push({
      id: 'mail.routine',
      group: 'automations',
      label: 'Mail routine',
      purpose: 'Stores the mail routine instruction. Saving this setting does not process mail.',
      availability: 'live',
      defined_in: 'apps/core/src/routes/settings-mail-routine.ts',
      state: {
        value: mailRoutineSettings ? (mailRoutineSettings.enabled ? 'on' : 'off') : null,
        source: mailRoutineSettings ? 'user_setting' : null,
        adjust: link(MAIL_ROUTINE_EDITOR_LOCATION),
      },
      trigger: { kind: 'event', detail: 'incoming_mail', adjust: link(MAIL_ROUTINE_EDITOR_LOCATION) },
      executor: { kind: null, route_key: null, agents: [], queue: null, adjust: NONE },
      model: { workload: null, provider: null, model: null, adjust: NONE },
      instruction: {
        source: 'stored_setting',
        adjust: link(MAIL_ROUTINE_EDITOR_LOCATION),
        editor_location: MAIL_ROUTINE_EDITOR_LOCATION,
      },
      sources: null,
      writes: 'none',
      writes_adjust: NONE,
      limits: null,
      counts: null,
      last_run_at: null,
    })

    return { generated_at: new Date().toISOString(), entries, warnings }
  }
}

export const processCatalogService = new ProcessCatalogService()
