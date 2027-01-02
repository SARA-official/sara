import { isHotApi } from './config/demoHot'
import { registerDemoHotIngress } from './config/demoHotIngress'
import { initializeChatSenderCutoff } from './services/chat/ChatMessageSender'
import { getPlatformAdminRoleDatabase } from './config/database-runtime'
import { proactiveRoutes } from './routes/proactive'
import { companionRoutes } from './routes/companion'
import { chartExportRoutes } from './routes/chart-export'
import { settingsChartExportRoutes } from './routes/settings-chart-export'
/**
 * SARA Core - Fastify Server
 *
 * Main entry point for the SARA backend API.
 * Implements Fastify web framework with security, logging, and documentation.
 */

import Fastify, { FastifyInstance } from 'fastify'
import { registerDbRequestStatements } from './middleware/db-request-statements'
import { isLoopbackPeer } from './plugins/internal-service/guard'
import cors from '@fastify/cors'
import helmet from '@fastify/helmet'
import multipart, { type MultipartFile } from '@fastify/multipart'
import rateLimit from '@fastify/rate-limit'
import swagger from '@fastify/swagger'
import swaggerUI from '@fastify/swagger-ui'
import { databaseService, resolveCoreDatabaseReadiness } from './services/DatabaseService'
import { redisService } from './services/RedisService'
import { hasFreshAiEmployeeWorkerOwner } from './services/chat/ChatWorkerHealthRegistry'
import { env, isDevelopment, isProduction } from './config/env'
import { isDemoRequestChatExecutionEnabled } from './config/demoRequestChatExecution'
import { getCapturedRuntimeEnvironmentIfPresent } from './config/runtimeEnvironment'
import { tenantRoutes } from './routes/tenants'
import { tenantCurrentRoutes } from './routes/tenant-current'
import { contactRoutes } from './routes/contacts'
import { contactActiveStateRoutes } from './routes/contact-active-state'
import { contactLifecycleRoutes } from './routes/contact-lifecycle'
import { contactChannelRoutes } from './routes/contact-channels'
import { contactLabelRoutes } from './routes/contact-labels'
import { companyLabelRoutes } from './routes/company-labels'
import { contactGroupRoutes } from './routes/contact-groups'
import { contactPreferenceRoutes } from './routes/contact-preferences'
import { contactBulkRoutes } from './routes/contact-bulk'
import { contactWaitingRoutes } from './routes/contact-waiting'
import { contactOverviewListRoutes } from './routes/contacts-overview'
import { contactOverviewRoutes } from './routes/contact-overview'
import { contactRelationsReadRoutes } from './routes/contact-relations-read'
import { contactWorkReadRoutes } from './routes/contact-work-read'
import { contactHistoryRoutes } from './routes/contact-history'
import {
  companyCommunicationRoutes,
  contactCommunicationRoutes,
} from './routes/contact-communication'
import { contactActivityRoutes } from './routes/contact-activity'
import { ContactWaitingService } from './services/contacts/attention/ContactWaitingService'
import { contactImportRoutes } from './routes/contact-import'
import { contactDuplicateRoutes } from './routes/contact-duplicates'
import { contactMergeRoutes } from './routes/contact-merge'
import { enhancedContactRoutes } from './routes/contacts-enhanced'
import { projectRoutes } from './routes/projects'
import { workProjectsRoutes } from './routes/work-projects'
import { initiativeRoutes } from './routes/initiatives'
import { initiativeRegistryRoutes } from './routes/initiative-registry'
import { companyRoutes } from './routes/companies'
import { companySetupRoutes } from './routes/company-setup'
import { companyDomainSuggestionRoutes } from './routes/company-domain-suggestions'
import { ownIdentityRoutes } from './routes/own-identity'
import { companyAcceptanceRoutes } from './routes/company-acceptance'
import { interactionRoutes } from './routes/interactions'
import { authRoutes } from './routes/auth'
import { registerOnboardingStateRoutes } from './onboarding/onboardingStateRoutes'
import { registerOnboardingProviderProfilePhotoRoutes } from './onboarding/ProviderProfilePhotoRoutes'
import { registerFossWelcomeSetupRoutes } from './onboarding/foss/setupRoutes'
import { fossWelcomeSetupCapability } from './onboarding/foss/setupCapability'
import { meRoutes } from './routes/me'
import { hatRoutes } from './routes/hats'
import { userRoutes } from './routes/user'
import { notificationRoutes } from './routes/notifications'
import { promptsRoutes } from './routes/prompts'
import { threadRoutes } from './routes/chat/threads'
import { threadOrganizationRoutes } from './routes/chat/thread-organization'
import { messageRoutes } from './routes/chat/messages'
import { chatStreamRoutes } from './routes/chat/stream'
import { chatCommandRoutes } from './routes/chat/command'
import { chatRunDetailsRoutes } from './routes/chat/run-details'
import { mailComposeRoutes } from './routes/mail-compose'
import { forumRoutes } from './routes/forum'
import { agentRoutes } from './routes/agents'
import { policyRoutes } from './routes/policies'
import { policyAssignmentRoutes } from './routes/policy-assignments'
import { teamConfigRoutes } from './routes/team-config'
import { systemTeamRoutes } from './routes/system-team'
import { searchRoutes } from './routes/search'
import { searchSettingsRoutes } from './routes/settings-search'
import { proposalSettingsRoutes } from './routes/settings-proposals'
import { objectPromptBackfillSettingsRoutes } from './routes/settings-object-prompt-backfill'
import { modulesSettingsRoutes } from './routes/settings-modules'
import { startRoutes } from './routes/start'
import { todayRoutes } from './routes/today'
import { settingsLogsRoutes } from './routes/settings-logs'
import { settingsUploadLimitsRoutes } from './routes/settings-upload-limits'
import { settingsSemanticMemoryRoutes } from './routes/settings-semantic-memory'
import { settingsContactCreationRoutes } from './routes/settings-contact-creation'
import { aiUsageAccountingRoutes } from './routes/ai-usage-accounting'
import { aiUsageReconciliationRoutes } from './routes/ai-usage-reconciliation'
import { emailTriageSettingsRoutes } from './routes/settings-email-triage'
import { emailGateSettingsRoutes } from './routes/settings-email-gate'
import { inboundEmailSettingsRoutes } from './routes/settings-inbound-email'
import { debugEmailsRoutes } from './routes/debug-emails'
import { emailGateEmailsRoutes } from './routes/email-gate-emails'
import { integrationsSyncHealthRoutes } from './routes/integrations-sync-health'
import { communicationRoutes } from './routes/communication'
import { automationRoutes } from './routes/automations'
import { workflowBuilderRoutes } from './routes/workflow-builder'
import { taskPromptRoutes } from './routes/task-prompt'
import { semanticSearchRoutes } from './routes/search-semantic'
import { knowledgeRoutes } from './routes/knowledge'
import { knowledgeLabRoutes } from './routes/knowledge-lab'
import { googleIntegrationRoutes } from './routes/integrations-google'
import { microsoftIntegrationRoutes } from './routes/integrations-microsoft'
import { mailImportRoutes } from './routes/mail-imports'
import { imapIntegrationRoutes } from './routes/integrations-imap'
import { integrationRoutes } from './routes/integrations'
import { registerCalDavIntegrationRoutes } from './routes/integrations-caldav'
import { defaultIntegrationAccountRoutes } from './routes/default-integration-accounts'
import { telegramIntegrationRoutes } from './routes/integrations-telegram'
import { uconnectorRoutes } from './routes/uconnector'
import { connectorCatalogRoutes } from './routes/connectors'
import { connectionsRoutes } from './routes/connections'
import { boardRoutes } from './routes/boards'
import { objectsRoutes } from './routes/objects'
import { taskBoardRoutes } from './routes/taskBoards'
import { taskRoutes } from './routes/tasks'
import { workRoutes } from './routes/work'
import { workCaptureRoutes } from './routes/work-captures'
import { voiceInputRoutes } from './routes/voice-input'
import { registerProviderKeyIssueNotifier } from './services/ProviderKeyIssueNotifier'
import { workItemRoutes } from './routes/work-items'
import { proposalRoutes } from './routes/proposals'
import { calendarRoutes } from './routes/calendar'
import { assetRoutes } from './routes/assets'
import { artifactRoutes } from './routes/artifacts'
import { getPublicAppUrl, describePublicUrlEnvironment } from './utils/publicUrls'

import { avatarRoutes } from './routes/avatars'
import { outboundSendRoutes } from './routes/outbound-send'
import { dashboardMetricsRoutes } from './routes/dashboard-metrics'
import { noteRoutes } from './routes/notes'
import { timelineRoutes } from './routes/timeline'
import { toolDirectoryRoutes } from './routes/tools'
import { capabilityRoutes } from './routes/capabilities'
import { evidenceResearchRoutes } from './routes/evidence-research'
import { toolBrokerRoutes } from './routes/tool-broker'
import { toolBrokerWriteRoutes } from './routes/tool-broker-writes'
import { workPlannerRoutes } from './routes/workplanner'
import { youtubeRoutes } from './youtube/host/routes'
import { agenticRoutes } from './routes/agentic'
import { advisorRoutes } from './routes/advisor'
import { coreEngineMetricsRoutes } from './routes/coreengine-metrics'
import { heartbeatHealthRoutes } from './routes/heartbeat-health'
import { autonomyRuntimeRoutes } from './routes/autonomy-runtime'
import { agentRuntimeRoutes } from './routes/agent-runtime'
import { agentSessionEventsRoutes } from './routes/agent-session-events'
import { aiRuntimeProfileRoutes } from './routes/ai-runtime-profiles'
import { routingWorkbenchRoutes } from './routes/routing-workbench'
import { taskslabRoutes } from './routes/taskslab'
import { aiEmployeeRoutes } from './routes/ai-employees'
import { activityEventRoutes } from './routes/activity-events'
import { activityIntelligenceRoutes } from './routes/activity-intelligence'
import { preparedObjectsRoutes } from './routes/prepared-objects'
import { decideFeedbackRoutes } from './routes/decide-feedback'
import { atomicContextRoutes } from './routes/atomic-context'
import { atomicUnitGovernedActionRoutes } from './routes/atomic-unit-governed-actions'
import { memoryInspectionRoutes } from './routes/memory-inspection'
import { objectWikiItemActionRoutes, objectWikiRoutes } from './routes/object-wiki'
import { processRoutes } from './routes/processes'
import { processCatalogRoutes } from './routes/process-catalog'
import { settingsChatBehaviorRoutes } from './routes/settings-chat-behavior'
import { settingsOutboundGateRoutes } from './routes/settings-outbound-gate'
import { guestRoutes } from './routes/guests'
import { settingsTodayPreparationRoutes } from './routes/settings-today-preparation'
import { startConfigurationListener } from './ai-runtime/RuntimeConfigurationRevision'
import { settingsCompanySetupRoutes } from './routes/settings-company-setup'
import { mailRoutineSettingsRoutes } from './routes/settings-mail-routine'
import { settingsAudioPresentationRoutes } from './routes/settings-audio-presentation'
import { audioPresentationRoutes } from './routes/audio-presentations'
import { settingsPresentationTemplatesRoutes } from './routes/settings-presentation-templates'
import { pluginRoutes } from './routes/plugins'
import { pluginHostBridgeRoutes } from './routes/plugins-host-bridge'
import { pluginRunnerHostRoutes } from './routes/plugins-runner-host'
import { pluginAdminRoutes } from './routes/plugins-admin'
import { devControlItemsRoutes } from './routes/plugins-dev-control'
import { pluginGatewayInternalRoutes } from './routes/plugins-gateway-internal'
import { pluginUiSessionRoutes } from './routes/plugins-ui-sessions'
import { pluginUiSurfaceInvokeRoutes } from './routes/plugins-ui-surface-invoke'
import { pluginRunnerInternalRoutes } from './routes/plugins-runner-internal'
import { knowledgeDoorInternalRoutes } from './routes/knowledge-door-internal'
import { workDoorRoutes } from './routes/work-door'
import { workSessionsInternalRoutes } from './routes/work-sessions-internal'
import { delegateSessionInternalRoutes } from './routes/delegate-session-internal'
import { getRunnerServiceComposition } from './plugins/runner-service/composition'
import { adminOperationsRoutes } from './routes/admin-operations'
import { adminPlaygroundRoutes } from './routes/adminPlayground'
import { adminTenantSelectorRoutes } from './routes/admin-tenant-selector'
import { adminTenantRoutes } from './routes/admin-tenants'
import { adminRuntimeSettingsRoutes } from './routes/admin-runtime-settings'
import { providerEgressPolicyRoutes } from './routes/provider-egress-policy'
import { adminAIWorkloadRolloutRoutes } from './routes/admin-ai-workload-rollout'
import {
  employeeMailboxReadModelRoutes,
  subprocessReadModelRoutes,
  taskResponsibilityReadModelRoutes,
  taskSessionEvidenceReadModelRoutes,
} from './routes/agent-coordination-read-model'
import { TaskResponsibilityReadModelService, TeamReadModelService } from './coordination/read-model'
import { agentSessionService } from './services/AgentSessionService'
import {
  MailboxAdminOnlyAuthorizationPort,
  MailboxReadModelSourcePort,
} from './coreengine/mailboxReadModelAdapter'
import {
  SubprocessAdminOnlyAuthorizationPort,
  SubprocessReadModelSourcePort,
  UnreachableTeamCapabilityReadPort,
} from './coreengine/subprocessReadModelAdapter'
import {
  TaskResponsibilityAdminOnlyAuthorizationPort,
  TaskResponsibilityMandateReadAdapter,
} from './coordination/shared-work/responsibilityReadAdapter'
import { reviewCenterRoutes } from './routes/review-center'
import { reviewCenterAdvancedRoutes } from './routes/review-center-advanced'
import { decisionObservationRoutes } from './routes/decision-observations'
import { compatibilityRoutes } from './routes/compatibility'
import { damJobRunnerService } from './services/DamJobRunnerService'
import {
  applyWorkerRuntimeEffectiveEnv,
  loadCoreRuntimeSettingsBeforeReadiness,
  platformRuntimeSettingsService,
} from './services/PlatformRuntimeSettingsService'
import {
  createRuntimeInstanceHeartbeat,
  getRuntimeBuildMetadata,
} from './services/RuntimeInstanceHeartbeatService'
import {
  getPipelineHealth,
  PIPELINE_THRESHOLDS,
  startPipelineMonitoring,
} from './processes/pipelineMonitoring'
import { registerRequestContextHooks, resolveRequestId } from './middleware/request-context'
import { registerDatabaseTenantRouteScope } from './middleware/database-tenant-route-scope'
import { syncToolCatalog } from './services/toolSync'
import { runWithDatabaseTenantContext } from './services/DatabaseTenantContext'
import { CHAT_UPLOAD_HARD_MAX_FILE_BYTES } from '@sara/contracts'
import { requirePlatformAdmin, requireTenantAdmin } from './middleware/auth'
import {
  requireWorkspaceLimitsManage,
  requireWorkspaceLimitsRead,
  requireWorkspaceAiRuntimeManage,
  requireWorkspaceSettingsRead,
  workspaceCapabilityGranted,
} from './middleware/settingsCapabilities'
import { chatUploadLimitsService } from './settings/upload-limits'
import { semanticMemorySettingsService } from './settings/semantic-memory/SemanticMemorySettingsService'
import { getDatabase } from './config/database'
import { createSemanticSourceCoverageService } from './services/semantic-memory/admission/SemanticSourceCoverageService'
import { createSemanticSourceAdmissionControlPlaneService } from './services/semantic-memory/admission/SemanticSourceAdmissionControlPlaneService'
import { aiUsageAccountingService } from './ai-runtime/usage/accounting/AIUsageAccountingService'
import { aiUsageReconciliationImporter } from './ai-runtime/usage/reconciliation/AIUsageReconciliationImporter'

const BUILD_METADATA = getRuntimeBuildMetadata()
const SERVICE_VERSION = BUILD_METADATA.service_version
const BUILD_COMMIT = BUILD_METADATA.build_commit
const BUILD_TIME = BUILD_METADATA.build_time
const CORE_PROCESS_NAME =
  process.env.SARA_PROCESS_NAME || process.env.PM2_PROCESS_NAME || 'sara-core-dev'
const DIRECT_UPLOAD_MAX_BYTES = CHAT_UPLOAD_HARD_MAX_FILE_BYTES
const HEALTH_RESPONSE_SCHEMA = {
  type: 'object',
  properties: {
    status: { type: 'string' },
    chat_ready: { type: 'boolean' },
    timestamp: { type: 'string' },
    uptime: { type: 'number' },
    database: {
      type: 'object',
      properties: {
        status: { type: 'string' },
        latency: { type: 'number' },
        // Declared so the response serializer cannot drop the disclosure: a
        // property this schema omits is stripped from the payload silently.
        schema_v1: { type: 'string', enum: ['verified', 'pending'] },
        schema_epoch: { type: ['string', 'null'] },
        baseline_package_sha256: { type: ['string', 'null'] },
        flyway_history_sha256: { type: ['string', 'null'] },
        release_flyway_history_sha256: { type: ['string', 'null'] },
        release_flyway_history_row_count: { type: ['number', 'null'] },
        flyway_history_compatibility: {
          type: ['string', 'null'],
          enum: ['exact', 'forward-compatible', null],
        },
        error: { type: 'string' },
      },
    },
    redis: {
      type: 'object',
      properties: {
        status: { type: 'string' },
        latency: { type: 'number' },
        error: { type: 'string' },
      },
    },
    build: {
      type: 'object',
      properties: {
        service_version: { type: 'string' },
        build_commit: { type: 'string' },
        build_time: { type: ['string', 'null'] },
        build_dirty: { type: ['boolean', 'null'] },
        capability_registry_digest: { type: ['string', 'null'] },
        metadata_source: { type: 'string' },
      },
    },
  },
} as const

async function applyCoreRuntimeSettings(): Promise<void> {
  const settingsState = await loadCoreRuntimeSettingsBeforeReadiness({
    load: () =>
      runWithDatabaseTenantContext(
        {
          tenantId: null,
          userId: null,
          tenantRole: 'platform_worker',
          isPlatformAdmin: true,
        },
        () => platformRuntimeSettingsService.getWorkerRuntimeSettingsForBootstrap()
      ),
    onAttemptFailure: ({ attempt, maxAttempts, error }) => {
      console.error(
        `[RuntimeSettings] status=unresolved attempt=${attempt}/${maxAttempts}; API readiness withheld:`,
        error instanceof Error ? error.message : String(error)
      )
    },
  })
  applyWorkerRuntimeEffectiveEnv(settingsState)
  if (settingsState.updated_at) {
    console.log(`🎚️ Core runtime overrides updated_at=${settingsState.updated_at}`)
  }
}

/**
 * Only the immediate TCP peer is trusted as a reverse proxy, and only when it is loopback. Caddy
 * (and the Next web proxy) reach Core on loopback and set `X-Forwarded-For`; trusting just hop 0
 * lets `request.ip` and the rate-limit key follow the real client instead of collapsing every
 * proxied request into the shared loopback bucket. A non-loopback peer's forwarding header is
 * ignored, and an `X-Forwarded-For` entry that merely claims a loopback address is never trusted
 * as another proxy hop. The internal-service guard keeps reading the raw socket on purpose.
 */
const trustLoopbackProxyPeer = (address: string, hop: number): boolean =>
  hop === 0 && isLoopbackPeer(address)

/**
 * Create and configure the Fastify server instance
 */
export async function createServer(): Promise<FastifyInstance> {
  // Create Fastify instance with logger
  const server: FastifyInstance = Fastify({
    trustProxy: trustLoopbackProxyPeer,
    // Review Center references are authenticated opaque envelopes. Keep the
    // router bound explicit so those references reach their tenant-scoped
    // decoder instead of being rejected by Fastify's 100-character default.
    routerOptions: { maxParamLength: 4_000 },
    genReqId: (rawRequest) => resolveRequestId(rawRequest.headers['x-request-id']),
    logger: {
      level: env.LOG_LEVEL,
      transport: isDevelopment()
        ? {
            target: 'pino-pretty',
            options: {
              translateTime: 'HH:MM:ss Z',
              ignore: 'pid,hostname',
            },
          }
        : undefined,
    },
  })

  registerDemoHotIngress(server)
  registerDbRequestStatements(server)

  // Browsers and our own clients send `Content-Type: application/json` on body-less requests
  // (the shared auth-header helper always sets it, e.g. on every DELETE). Fastify's default parser
  // rejects those with FST_ERR_CTP_EMPTY_JSON_BODY; an empty JSON body means "no body".
  const defaultJsonParser = server.getDefaultJsonParser('error', 'error')
  server.removeContentTypeParser('application/json')
  server.addContentTypeParser('application/json', { parseAs: 'string' }, (request, body, done) => {
    const text = typeof body === 'string' ? body : body.toString('utf8')
    if (text.trim() === '') {
      done(null, undefined)
      return
    }
    defaultJsonParser(request, text, done)
  })

  // Register security plugins
  await server.register(helmet, {
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        baseUri: ["'self'"],
        frameAncestors: ["'none'"],
        objectSrc: ["'none'"],
        imgSrc: ["'self'", 'data:', 'https:'],
        fontSrc: ["'self'", 'https:', 'data:'],
        scriptSrc: ["'self'", "'unsafe-inline'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        connectSrc: ["'self'", 'https:'],
      },
    },
    frameguard: { action: 'deny' },
    noSniff: true,
    referrerPolicy: { policy: 'no-referrer' },
    hsts: env.HTTPS_ENFORCED
      ? {
          maxAge: 31536000,
          includeSubDomains: true,
          preload: true,
        }
      : false,
  })

  await server.register(rateLimit, {
    global: false,
    skipOnError: true,
    keyGenerator: (request) => request.ip,
  })

  if (env.HTTPS_ENFORCED && isProduction()) {
    server.addHook('onRequest', async (request, reply) => {
      const forwardedProto = request.headers['x-forwarded-proto']
      const rawProto = Array.isArray(forwardedProto) ? forwardedProto[0] : forwardedProto
      const proto = typeof rawProto === 'string' ? rawProto.split(',')[0].trim() : ''

      // Only enforce redirect when the upstream proxy explicitly reports protocol.
      // Internal service-to-service calls often omit x-forwarded-proto.
      if (!proto || proto === 'https') {
        return
      }

      const host = request.headers.host
      if (!host) {
        return
      }

      return reply.code(301).redirect(`https://${host}${request.url}`)
    })
  }

  // Register CORS for cross-origin requests
  const allowAnyOrigin = env.CORS_ORIGIN === '*'
  if (allowAnyOrigin && isProduction()) {
    throw new Error('CORS_ORIGIN cannot be "*" in production')
  }
  await server.register(cors, {
    origin: allowAnyOrigin
      ? (_origin, callback) => callback(null, true)
      : (origin, callback) => {
          // List of allowed origins
          const allowedOrigins = env.CORS_ORIGIN.split(',').map((o) => o.trim())
          const localDevOrigins = isProduction()
            ? []
            : ['http://localhost:3000', 'http://127.0.0.1:3000', 'http://[::1]:3000']

          // Allow requests with no origin (like mobile apps or curl requests)
          if (!origin) {
            return callback(null, true)
          }

          // Check if the origin is in our allowed list
          if (allowedOrigins.includes(origin) || localDevOrigins.includes(origin)) {
            callback(null, true)
          } else {
            callback(new Error('Not allowed by CORS'), false)
          }
        },
    // Wildcard origin cannot be safely combined with credentials.
    credentials: !allowAnyOrigin,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: [
      'Content-Type',
      'Authorization',
      'X-Trace-Id',
      'X-Request-Id',
      'X-Actor-Type',
      'X-Actor-Id',
      'X-Source',
      'X-Client-Route',
      'X-Ui-Intent',
      'X-Selected-Entity',
      'X-Last-System-Action-Type',
      'X-User-Locale',
      'X-User-Timezone',
    ],
    exposedHeaders: [
      'Content-Range',
      'X-Content-Range',
      'X-Trace-Id',
      'X-Request-Id',
      'X-Sara-Session',
      // Message paging of GET /api/chat/threads/:id/messages and notebook paging
      'X-Chat-Page-Limit',
      'X-Chat-Total-Count',
      'X-Chat-Returned-Count',
      'X-Chat-Older-Count',
      'X-Chat-Has-Older',
      'X-Chat-Older-Cursor',
      // File name of the chat transcript download
      'Content-Disposition',
    ],
  })

  server.addHook('onSend', async (_request, reply, payload) => {
    reply.header('X-Service-Version', SERVICE_VERSION)
    reply.header('X-Build-Commit', BUILD_COMMIT)
    if (BUILD_TIME) {
      reply.header('X-Build-Time', BUILD_TIME)
    }
    return payload
  })

  // Register multipart for file uploads
  await server.register(multipart, {
    limits: {
      fileSize: DIRECT_UPLOAD_MAX_BYTES,
    },
    async onFile(part: MultipartFile) {
      const allowedMimeTypes = new Set([
        'image/jpeg',
        'image/png',
        'image/gif',
        'image/webp',
        'application/pdf',
        'application/msword',
        'application/octet-stream',
        'application/rtf',
        'application/vnd.ms-excel',
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        'application/x-ndjson',
        'application/xml',
        'text/calendar',
        'application/ics',
        'text/csv',
        'text/vcard',
        'text/x-vcard',
        'text/directory',
        'text/markdown',
        'application/json',
        'text/plain',
        'text/rtf',
        'text/tab-separated-values',
        'text/xml',
      ])

      if (!allowedMimeTypes.has(part.mimetype)) {
        throw new Error(`Invalid file type: ${part.mimetype}`)
      }
    },
  })

  // Register Swagger documentation
  await server.register(swagger, {
    openapi: {
      info: {
        title: 'SARA Core API',
        description: 'Cognitive Executive Assistant System Backend',
        version: '1.0.0',
      },
      servers: [
        {
          url: 'http://localhost:3000',
          description: 'Development server',
        },
      ],
      tags: [
        { name: 'health', description: 'Health check endpoints' },
        { name: 'auth', description: 'Authentication endpoints' },
        { name: 'tenants', description: 'Tenant management' },
        { name: 'contacts', description: 'Contact management' },
        { name: 'companies', description: 'Company management' },
        { name: 'projects', description: 'Project management' },
        { name: 'initiatives', description: 'Initiative management' },
        { name: 'interactions', description: 'Interaction streams' },
        { name: 'hats', description: 'Hat/Role management' },
        { name: 'user', description: 'User settings and preferences' },
        { name: 'prompts', description: 'System prompts and AI modes' },
        { name: 'chat', description: 'Chat threads and messages' },
        { name: 'forum', description: 'Forum discussions' },
        { name: 'agents', description: 'AI Employee management' },
        { name: 'tasks', description: 'Task management' },
        { name: 'activity', description: 'Activity intelligence event ledger' },
        { name: 'work-items', description: 'AI Employee work item management' },
        { name: 'proposals', description: 'AI proposal management' },
        { name: 'timeline', description: 'Business timeline events' },
        { name: 'assets', description: 'Digital Asset Management' },
      ],
    },
  })

  // Restrict interactive API docs to non-production environments.
  if (!isDevelopment()) {
    server.log.info('Swagger UI disabled outside development')
  } else {
    await server.register(swaggerUI, {
      routePrefix: '/docs',
      uiConfig: {
        docExpansion: 'list',
        deepLinking: false,
      },
    })
  }

  // Health check endpoint
  server.get<{ Querystring: { chat?: string } }>(
    '/health',
    {
      schema: {
        tags: ['health'],
        description: 'Health check endpoint',
        response: {
          200: HEALTH_RESPONSE_SCHEMA,
          503: HEALTH_RESPONSE_SCHEMA,
        },
      },
    },
    async (request, reply) => {
      const dbHealth = await databaseService.healthCheck()
      const redisHealth = await redisService.healthCheck()
      const readiness = resolveCoreDatabaseReadiness(dbHealth)

      let chatReady: boolean | undefined
      if (request.method === 'GET' && request.query.chat === '1') {
        chatReady = readiness.status === 'ok' && redisHealth.status === 'healthy'
        if (chatReady && !isDemoRequestChatExecutionEnabled()) {
          try {
            chatReady = await hasFreshAiEmployeeWorkerOwner({ db: getDatabase() })
          } catch {
            chatReady = false
            reply.header('X-SARA-Chat-Probe-Status', 'undetermined')
          }
        }
      }

      return reply.status(readiness.httpStatus).send({
        status: readiness.status,
        ...(chatReady === undefined ? {} : { chat_ready: chatReady }),
        timestamp: new Date().toISOString(),
        uptime: process.uptime(),
        database: dbHealth,
        redis: redisHealth,
        build: BUILD_METADATA,
      })
    }
  )

  server.get('/health/pipelines', async (_request, reply) => {
    try {
      const health = await getPipelineHealth()
      return reply.status(health.status === 'ok' ? 200 : 503).send(health)
    } catch {
      return reply.status(503).send({
        status: 'unknown',
        checked_at: null,
        worker: 'unknown',
        stalled_count: 0,
        measurement_complete: false,
        thresholds: PIPELINE_THRESHOLDS,
        owner_text: {
          state: 'unmeasured',
          attempts_24h: 0,
          verified_traces_24h: 0,
          missing_traces_24h: 0,
        },
      })
    }
  })

  // Root endpoint
  server.get('/', async (_request, _reply) => {
    return {
      name: 'SARA Core API',
      version: SERVICE_VERSION,
      status: 'operational',
      build_commit: BUILD_COMMIT,
      build_time: BUILD_TIME,
    }
  })

  // Attach correlation context before request handlers run.
  registerRequestContextHooks(server)
  registerDatabaseTenantRouteScope(server)

  // Register API routes
  await server.register(authRoutes, { prefix: '/api/auth' })
  await server.register(registerOnboardingStateRoutes)
  await server.register(registerOnboardingProviderProfilePhotoRoutes)
  await server.register(async (instance) => registerFossWelcomeSetupRoutes(instance, fossWelcomeSetupCapability))
  await server.register(meRoutes, { prefix: '/api/me' })
  await server.register(tenantCurrentRoutes, { prefix: '/api/tenant' })
  await server.register(tenantRoutes, { prefix: '/api/tenants' })
  await server.register(contactActiveStateRoutes)
  await server.register(contactRoutes, { prefix: '/api/contacts' })
  await server.register(async (instance) => contactLifecycleRoutes(instance), {
    prefix: '/api/contacts',
  })
  await server.register(contactOverviewListRoutes, { prefix: '/api/contacts' })
  await server.register(contactOverviewRoutes, { prefix: '/api/contacts' })
  await server.register(contactRelationsReadRoutes, { prefix: '/api/contacts' })
  await server.register(contactWorkReadRoutes, { prefix: '/api/contacts' })
  await server.register(contactHistoryRoutes, { prefix: '/api/contacts' })
  await server.register(contactCommunicationRoutes, { prefix: '/api/contacts' })
  await server.register(async (instance) => contactActivityRoutes(instance), {
    prefix: '/api/contacts',
  })
  await server.register(contactChannelRoutes, { prefix: '' })
  await server.register(async (instance) => contactLabelRoutes(instance), {
    prefix: '/api/contacts',
  })
  await server.register(async (instance) => contactGroupRoutes(instance), {
    prefix: '/api/contacts',
  })
  await server.register(async (instance) => contactPreferenceRoutes(instance), {
    prefix: '/api/contacts',
  })
  await server.register(contactBulkRoutes, { prefix: '/api/contacts' })
  await server.register(
    async (instance) => contactWaitingRoutes(instance, new ContactWaitingService(getDatabase())),
    { prefix: '/api/contacts' }
  )
  await server.register(contactImportRoutes, { prefix: '' })
  await server.register(contactDuplicateRoutes, { prefix: '/api/contacts' })
  await server.register(contactMergeRoutes, { prefix: '/api/contacts' })
  await server.register(enhancedContactRoutes, { prefix: '/api/contacts-enhanced' })
  await server.register(async (instance) => companyLabelRoutes(instance), {
    prefix: '/api/companies',
  })
  await server.register(companyCommunicationRoutes, { prefix: '/api/companies' })
  await server.register(companyRoutes, { prefix: '/api/companies' })
  await server.register(companySetupRoutes, { prefix: '/api/companies' })
  await server.register(companyDomainSuggestionRoutes, { prefix: '/api/companies' })
  await server.register(ownIdentityRoutes, { prefix: '/api/workspace/own-identity' })
  await server.register(companyAcceptanceRoutes, { prefix: '/api/companies' })
  await server.register(projectRoutes, { prefix: '/api/projects' })
  await server.register(workProjectsRoutes, { prefix: '/api/work/projects' })
  await server.register(initiativeRoutes, { prefix: '/api/initiatives' })
  await server.register(initiativeRegistryRoutes, { prefix: '/api' })
  await server.register(interactionRoutes, { prefix: '/api/interactions' })
  await server.register(hatRoutes, { prefix: '/api/hats' })
  await server.register(userRoutes, { prefix: '/api/user' })
  await server.register(notificationRoutes, { prefix: '/api/user/notifications' })
  // SET-M01's tenant-isolation migration is part of the required database
  // baseline. Keep the route-level quarantine available for an explicit
  // rollback, but activate the tenant-scoped implementation in normal Core.
  await server.register(promptsRoutes, {
    prefix: '/api/prompts',
    quarantined: false,
  })
  await server.register(threadRoutes, { prefix: '/api/chat/threads' })
  await server.register(threadOrganizationRoutes, { prefix: '/api/chat/threads' })
  await server.register(messageRoutes, { prefix: '/api/chat' })
  await server.register(chatCommandRoutes, { prefix: '' })
  await server.register(chatStreamRoutes, { prefix: '' })
  await server.register(chatRunDetailsRoutes, { prefix: '' })
  await server.register(mailComposeRoutes, { prefix: '' })
  await server.register(forumRoutes, { prefix: '/api/forum' })
  await server.register(agentRoutes, { prefix: '/api/agents' })
  await server.register(agentRoutes, { prefix: '/api/employees' })
  await server.register(policyRoutes, { prefix: '/api/policies' })
  await server.register(policyAssignmentRoutes, { prefix: '/api/policy-assignments' })
  await server.register(teamConfigRoutes, { prefix: '/api/team-config' })
  await server.register(systemTeamRoutes, { prefix: '' })
  await server.register(searchRoutes, { prefix: '' })
  await server.register(knowledgeRoutes, { prefix: '' })
  await server.register(knowledgeLabRoutes, { prefix: '' })
  await server.register(searchSettingsRoutes, { prefix: '' })
  await server.register(proposalSettingsRoutes, { prefix: '' })
  await server.register(objectPromptBackfillSettingsRoutes, { prefix: '' })
  await server.register(modulesSettingsRoutes, { prefix: '' })
  await server.register(startRoutes, { prefix: '' })
  await server.register(todayRoutes, { prefix: '' })
  await server.register(settingsLogsRoutes, { prefix: '' })
  await server.register(settingsCompanySetupRoutes, { prefix: '' })
  await server.register(settingsChatBehaviorRoutes, { prefix: '' })
  await server.register(settingsOutboundGateRoutes, { prefix: '' })
  await server.register(guestRoutes, { prefix: '' })
  await server.register(settingsTodayPreparationRoutes, { prefix: '' })
  await server.register(mailRoutineSettingsRoutes, { prefix: '' })
  await server.register(proactiveRoutes, { prefix: '' })
  await server.register(companionRoutes, { prefix: '' })
  await server.register(settingsAudioPresentationRoutes, { prefix: '' })
  await server.register(audioPresentationRoutes, { prefix: '' })
  await server.register(settingsPresentationTemplatesRoutes, { prefix: '' })
  await server.register(settingsUploadLimitsRoutes, {
    service: chatUploadLimitsService,
    guards: {
      tenantRead: requireWorkspaceLimitsRead,
      tenantManage: requireWorkspaceLimitsManage,
      platformRead: requirePlatformAdmin,
      platformManage: requirePlatformAdmin,
    },
  })
  await server.register(settingsContactCreationRoutes, {})
  await server.register(settingsSemanticMemoryRoutes, {
    service: semanticMemorySettingsService,
    // Resolved per request so registration stays free of a database handle, matching the lazy
    // runtime getters the other Atomic Unit routes use.
    coverage: {
      readTenant: (input) => createSemanticSourceCoverageService(getDatabase()).readTenant(input),
      readTenantSources: (input) =>
        createSemanticSourceCoverageService(getDatabase()).readTenantSources(input),
    },
    admissionControlPlane: {
      readCurrent: (input) =>
        createSemanticSourceAdmissionControlPlaneService(getDatabase()).readCurrent(input),
      mutate: (input) =>
        createSemanticSourceAdmissionControlPlaneService(getDatabase()).mutate(input),
    },
    readGuard: requireWorkspaceSettingsRead,
    mutationGuard: requireWorkspaceAiRuntimeManage,
    canManage: (request) => workspaceCapabilityGranted(request, 'workspace.ai_runtime.manage'),
  })
  await server.register(aiUsageAccountingRoutes, {
    service: aiUsageAccountingService,
    guards: {
      tenantRead: requireTenantAdmin,
      platformRead: requirePlatformAdmin,
    },
  })
  await server.register(aiUsageReconciliationRoutes, {
    importer: aiUsageReconciliationImporter,
    platformWriteGuard: requirePlatformAdmin,
  })
  await server.register(adminAIWorkloadRolloutRoutes, { prefix: '' })
  await server.register(emailTriageSettingsRoutes, { prefix: '' })
  await server.register(emailGateSettingsRoutes, { prefix: '' })
  await server.register(inboundEmailSettingsRoutes, { prefix: '' })
  await server.register(emailGateEmailsRoutes, { prefix: '' })
  await server.register(integrationsSyncHealthRoutes, { prefix: '' })
  await server.register(debugEmailsRoutes, { prefix: '' })
  await server.register(communicationRoutes, { prefix: '' })
  await server.register(automationRoutes, { prefix: '/api/automations' })
  await server.register(workflowBuilderRoutes, { prefix: '' })
  await server.register(taskPromptRoutes, { prefix: '' })
  await server.register(semanticSearchRoutes, { prefix: '' })
  await server.register(googleIntegrationRoutes, { prefix: '' })
  await server.register(microsoftIntegrationRoutes, { prefix: '' })
  await server.register(imapIntegrationRoutes, { prefix: '' })
  await server.register(mailImportRoutes)
  await server.register(integrationRoutes, { prefix: '' })
  await server.register(registerCalDavIntegrationRoutes)
  await server.register(defaultIntegrationAccountRoutes, { prefix: '' })
  await server.register(telegramIntegrationRoutes, { prefix: '' })
  await server.register(uconnectorRoutes, { prefix: '' })
  await server.register(connectorCatalogRoutes, { prefix: '' })
  await server.register(connectionsRoutes, { prefix: '' })
  await server.register(boardRoutes, { prefix: '/api/boards' })
  await server.register(objectsRoutes, { prefix: '/api/objects' })
  await server.register(taskBoardRoutes, { prefix: '/api/task-boards' })
  await server.register(taskRoutes, { prefix: '/api/tasks' })
  await server.register(workRoutes, { prefix: '/api/work' })
  await server.register(workCaptureRoutes, { prefix: '' })
  await server.register(voiceInputRoutes, { prefix: '' })
  // From here on a provider key that hits its quota, needs billing or is rejected notifies a person.
  registerProviderKeyIssueNotifier()
  await server.register(artifactRoutes, { prefix: '' })
  await server.register(chartExportRoutes, { prefix: '' })
  await server.register(settingsChartExportRoutes, { prefix: '' })
  await server.register(aiEmployeeRoutes, { prefix: '' })
  await server.register(activityEventRoutes, { prefix: '' })
  await server.register(activityIntelligenceRoutes, { prefix: '' })
  await server.register(compatibilityRoutes, { prefix: '' })
  await server.register(preparedObjectsRoutes, { prefix: '' })
  await server.register(decideFeedbackRoutes, { prefix: '' })
  await server.register(atomicContextRoutes, { prefix: '' })
  await server.register(atomicUnitGovernedActionRoutes, { prefix: '' })
  await server.register(objectWikiRoutes, { prefix: '' })
  await server.register(objectWikiItemActionRoutes, { prefix: '' })
  await server.register(memoryInspectionRoutes, { prefix: '' })
  await server.register(processRoutes, { prefix: '' })
  await server.register(processCatalogRoutes, { prefix: '' })
  await server.register(pluginRoutes, { prefix: '' })
  await server.register(pluginRunnerHostRoutes, { prefix: '' })
  await server.register(pluginAdminRoutes, { prefix: '' })
  await server.register(devControlItemsRoutes, { prefix: '' })
  await server.register(pluginGatewayInternalRoutes, { prefix: '' })
  await server.register(pluginUiSessionRoutes, { prefix: '' })
  await server.register(pluginUiSurfaceInvokeRoutes, { prefix: '' })
  // TD-046 S3: the loopback runner RPC over the shared work feed the runner-host route enqueues on
  // when SARA_PLUGIN_RUNNER_MODE=external. `503` for every call while its credential is unset.
  await server.register(pluginRunnerInternalRoutes, {
    prefix: '',
    service: getRunnerServiceComposition().service,
  })
  await server.register(knowledgeDoorInternalRoutes, { prefix: '' })
  await server.register(delegateSessionInternalRoutes, { prefix: '' })
  await server.register(workSessionsInternalRoutes, { prefix: '' })
  await server.register(workDoorRoutes, { prefix: '' })
  await server.register(pluginHostBridgeRoutes, { prefix: '', adminGuard: requirePlatformAdmin })
  await server.register(adminOperationsRoutes, { prefix: '' })
  await server.register(adminPlaygroundRoutes, { prefix: '' })
  await server.register(adminTenantSelectorRoutes, { prefix: '' })
  await server.register(adminTenantRoutes, { prefix: '' })
  await server.register(adminRuntimeSettingsRoutes, { prefix: '' })
  await server.register(providerEgressPolicyRoutes, { prefix: '' })
  await server.register(reviewCenterRoutes, { prefix: '' })
  await server.register(reviewCenterAdvancedRoutes, { prefix: '' })
  await server.register(workItemRoutes, { prefix: '/api/work-items' })
  await server.register(proposalRoutes, { prefix: '/api/proposals' })
  await server.register(calendarRoutes, { prefix: '' })
  await server.register(assetRoutes, { prefix: '' })
  await server.register(avatarRoutes, { prefix: '' })
  await server.register(outboundSendRoutes, { prefix: '' })
  await server.register(dashboardMetricsRoutes, { prefix: '' })
  await server.register(noteRoutes, { prefix: '' })
  await server.register(timelineRoutes, { prefix: '' })
  await server.register(toolDirectoryRoutes, { prefix: '' })
  await server.register(capabilityRoutes, { prefix: '' })
  await server.register(evidenceResearchRoutes, { prefix: '' })
  await server.register(toolBrokerRoutes, { prefix: '' })
  await server.register(toolBrokerWriteRoutes, { prefix: '' })
  await server.register(workPlannerRoutes, { prefix: '' })
  await server.register(youtubeRoutes)
  await server.register(agenticRoutes, { prefix: '/api/agentic' })
  await server.register(advisorRoutes, { prefix: '' })
  await server.register(coreEngineMetricsRoutes, { prefix: '' })
  await server.register(heartbeatHealthRoutes, { prefix: '' })
  await server.register(autonomyRuntimeRoutes, { prefix: '' })
  await server.register(agentRuntimeRoutes, { prefix: '' })
  await server.register(agentSessionEventsRoutes, { prefix: '' })
  await server.register(aiRuntimeProfileRoutes, { prefix: '' })
  await server.register(routingWorkbenchRoutes, { prefix: '' })
  await server.register(taskslabRoutes, { prefix: '' })
  await server.register(decisionObservationRoutes, { prefix: '' })
  // Each read subject is independently registered against its canonical persistent adapter.
  // Task responsibility exposes its persisted mandate and a separately labelled AgentSession
  // evidence slice. Full task liveness remains gated on a truthful Task snapshot source.
  await server.register(employeeMailboxReadModelRoutes, {
    service: new TeamReadModelService({
      authorization: new MailboxAdminOnlyAuthorizationPort(),
      sources: new MailboxReadModelSourcePort(),
      capabilities: new UnreachableTeamCapabilityReadPort(),
    }),
  })
  await server.register(subprocessReadModelRoutes, {
    service: new TeamReadModelService({
      authorization: new SubprocessAdminOnlyAuthorizationPort(),
      sources: new SubprocessReadModelSourcePort(),
      capabilities: new UnreachableTeamCapabilityReadPort(),
    }),
  })
  const taskResponsibilityReadService = new TaskResponsibilityReadModelService({
    authorization: new TaskResponsibilityAdminOnlyAuthorizationPort(),
    mandates: new TaskResponsibilityMandateReadAdapter(),
    sessions: agentSessionService,
  })
  await server.register(taskResponsibilityReadModelRoutes, {
    service: taskResponsibilityReadService,
  })
  await server.register(taskSessionEvidenceReadModelRoutes, {
    service: taskResponsibilityReadService,
  })

  server.addHook('onClose', async () => {
    await damJobRunnerService.stop()
  })

  // Global error handler
  server.setErrorHandler((error: any, request, reply) => {
    server.log.error(error)

    reply.status(error.statusCode || 500).send({
      error: {
        message: error.message || 'Internal server error',
        code: error.code || 'INTERNAL_SERVER_ERROR',
      },
    })
  })

  // 404 handler
  server.setNotFoundHandler((request, reply) => {
    reply.status(404).send({
      error: {
        message: 'Route not found',
        code: 'NOT_FOUND',
        path: request.url,
      },
    })
  })

  return server
}

/**
 * Start the server
 */
export async function startServer(): Promise<void> {
  const startedAt = new Date()
  await initializeChatSenderCutoff(getPlatformAdminRoleDatabase(), startedAt)
  await applyCoreRuntimeSettings()
  const server = await createServer()
  const port = env.PORT
  const host = env.HOST
  const runtimeHeartbeatConfig: Record<string, unknown> = {
    service_version: SERVICE_VERSION,
    build_commit: BUILD_COMMIT,
    build_time: BUILD_TIME,
    host,
    port,
  }
  let pipelineMonitor: ReturnType<typeof startPipelineMonitoring> | null = null
  const runtimeHeartbeat = createRuntimeInstanceHeartbeat({
    runtimeRole: 'core_api',
    processName: CORE_PROCESS_NAME,
    heartbeatEnabled: null,
    queues: [],
    refreshIntervalMs: 30_000,
    config: runtimeHeartbeatConfig,
  })
  server.addHook('onClose', async () => {
    try {
      await pipelineMonitor?.stop()
    } finally {
      await runtimeHeartbeat.stop()
    }
  })

  try {
    startConfigurationListener()
    // Load the lazy chat ingress modules before accepting the first turn after a publish.
    const chatModulesStartedAt = performance.now()
    await Promise.all([
      import('./ai-runtime/gateway/AIModelGateway'),
      import('./ai-runtime/messages'),
      import('./ai-runtime/workloads'),
      import('./ai-runtime/RuntimeProfileResolverFacade'),
      import('./services/AgentRuntimeService'),
      import('./services/TenantEffectiveAISettingsResolver'),
      import('./ai-runtime/gateway/adapterFeatureFlags'),
      import('./ai-runtime/capabilities'),
      import('./services/ModelCapabilityService'),
      import('./services/chat/ChatTurnLifecycleService'),
      import('./ai-employees/canonical/tools/executor/sourceDetailTools'),
      import('./services/atomic-units/AtomicUnitProductionRuntime'),
      import('./services/chat/DemoRequestChatExecutor'),
      import('./ai-employees/canonical/runtime/loopLifecycle'),
      import('./services/chat/memory-pass/ChatMemoryPassBackground'),
    ])
    server.log.info(`core.startup.chat_modules_ms=${Math.round(performance.now() - chatModulesStartedAt)}`)
    await server.listen({ port, host })
    try {
      await runtimeHeartbeat.start()
      // An additional request-only Core on a shared database (board.hosted-sara.example) must start no
      // periodic work of its own. The monitor stays with the Core that already owns it.
      if (!isHotApi && process.env.SARA_PIPELINE_MONITORING_ENABLED !== 'false') pipelineMonitor = startPipelineMonitoring({
        runtimeInstanceId: runtimeHeartbeat.getRuntimeInstanceId(),
        heartbeatConfig: runtimeHeartbeatConfig,
        // Root-managed Demo startup only: exercise the real monitor with a TEST copy,
        // without editing the Ops file or accepting a client-supplied filesystem path.
        earlyWarningFilePath: getCapturedRuntimeEnvironmentIfPresent() === 'demo'
          ? process.env.SARA_EARLY_WARNING_STATUS_FILE?.trim() || undefined
          : undefined,
      })
      server.log.info(
        {
          runtime_instance_id: runtimeHeartbeat.getRuntimeInstanceId(),
          runtime_role: 'core_api',
          process_name: CORE_PROCESS_NAME,
          build: BUILD_METADATA,
        },
        '[RuntimeHeartbeat] Core API runtime heartbeat started'
      )
    } catch (error) {
      server.log.error(error, '[RuntimeHeartbeat] Failed to start core API runtime heartbeat')
      throw error
    }
    server.log.info(`🚀 SARA Core API listening on ${host}:${port}`)

    // Say out loud when this process will redirect users into another environment.
    // Measured on dev-preview 2026-08-18: SARA_RUNTIME_ENVIRONMENT=dev with
    // PUBLIC_URL=https://app.hosted-sara.example, so every OAuth callback handed the user to production.
    // The process had both facts and never compared them.
    //
    // Reported, not enforced. Refusing to boot would take an environment down over a value an
    // owner may have set deliberately; an unmissable line at startup is the honest middle. The
    // 'unknown' verdict is logged too, because "could not check" must not look like "checked".
    const publicUrlEnvironment = describePublicUrlEnvironment({
      runtimeEnvironment: process.env.SARA_RUNTIME_ENVIRONMENT,
      publicUrl: getPublicAppUrl(),
    })
    if (publicUrlEnvironment.state === 'mismatch') {
      server.log.error(
        `🚨 Environment/redirect mismatch: ${publicUrlEnvironment.message} (ledger item 3)`
      )
    } else if (publicUrlEnvironment.state === 'unknown') {
      server.log.warn(
        `⚠️ Redirect environment unverified: ${publicUrlEnvironment.message} (ledger item 3)`
      )
    }
    server.log.info(`📚 API Documentation: http://${host}:${port}/docs`)
    server.log.info(
      {
        CORE_ENGINE_ENABLED: env.CORE_ENGINE_ENABLED,
        CHAT_COMMAND_ENABLED: env.CHAT_COMMAND_ENABLED,
        CORE_ENGINE_CANARY_ENABLED: env.CORE_ENGINE_CANARY_ENABLED,
        CORE_ENGINE_CANARY_TENANT_IDS: env.CORE_ENGINE_CANARY_TENANT_IDS,
        CORE_ENGINE_CANARY_CHANNELS: env.CORE_ENGINE_CANARY_CHANNELS,
        SARA_BOARD_MEMBERSHIP_MODE: env.SARA_BOARD_MEMBERSHIP_MODE,
        SARA_BOARD_ENTITY_SCHEMA_MODE: env.SARA_BOARD_ENTITY_SCHEMA_MODE,
      },
      '[FeatureFlags] CoreEngine rollout flags'
    )
    const demoRuntime = getCapturedRuntimeEnvironmentIfPresent() === 'demo'
    if (env.SARA_CORE_API_ONLY || demoRuntime) {
      server.log.info(
        {
          api_only: env.SARA_CORE_API_ONLY,
          demo_worker_only: demoRuntime,
          dam_job_runner: 'suppressed',
        },
        demoRuntime
          ? '[RuntimeRole] Demo Core never starts DAM; the Demo worker owns the runner'
          : '[RuntimeRole] Core API-only mode active; DAM job runner startup suppressed'
      )
    } else {
      await runWithDatabaseTenantContext(
        {
          tenantId: null,
          userId: null,
          tenantRole: 'platform_worker',
          isPlatformAdmin: true,
        },
        () => damJobRunnerService.start()
      )
    }
    if (env.TOOL_CATALOG_SYNC_ON_STARTUP) {
      try {
        const toolSyncResult = await runWithDatabaseTenantContext(
          {
            tenantId: null,
            userId: null,
            tenantRole: 'platform_worker',
            isPlatformAdmin: true,
          },
          () => syncToolCatalog()
        )
        server.log.info({ toolSyncResult }, '[Tools] Catalog synced from code authority')
      } catch (error) {
        server.log.error({ error }, '[Tools] Catalog sync failed')
      }
    } else {
      server.log.info('[Tools] Startup catalog sync disabled for this runtime')
    }
  } catch (err) {
    server.log.error(err)
    process.exit(1)
  }
}
