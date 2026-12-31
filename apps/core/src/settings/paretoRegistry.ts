import { TODAY_PREPARATION_KEY } from '@sara/contracts'
import { DEFAULT_MAIN_MODEL_RESPONSE_MAX_BYTES } from '../ai-runtime/gateway/mainModelResponseLimits'
import { CHART_EXPORT_SETTINGS_KEY, SYSTEM_CHART_EXPORT_DEFAULTS } from '../artifacts/chart/exportOptions'
/**
 * Repository-owned definitions for the settings adopted by the Pareto control
 * plane. Domain tables remain authoritative; this registry describes ownership,
 * scope, validation, redaction, runtime impact, and legacy compatibility.
 */
import { DEFAULT_SEMANTIC_MEMORY_SOURCE_SETTINGS } from './semantic-memory/contracts'

export const MAIL_ATTACHMENT_BACKFILL_DEFAULTS = { fetches_per_second: 1, old_image_read_exception: false }

export const CHAT_MEMORY_PASS_SETTING_KEY = 'chat.memory_pass' as const
export const CHAT_MEMORY_PASS_DEFAULTS = {
  enabled: false,
  dry_run: true,
  catalog_variant: false,
} as const

export type SettingScope = 'platform' | 'tenant' | 'user'
export type SettingValueKind = 'boolean' | 'number' | 'string' | 'object' | 'secret' | 'resource'
export type SettingSensitivity = 'public' | 'internal' | 'secret'
export type SettingReload = 'request' | 'cache_invalidation' | 'worker_restart' | 'process_restart'

export interface SettingOwner {
  route: string
  api: string
  service: string
}

export interface SettingPersistence {
  kind: 'generic_key' | 'domain_table'
  table: string
  key?: string
}

export interface ParetoSettingDefinition<T = unknown> {
  key: string
  version: number
  domain: 'ai' | 'search' | 'knowledge' | 'integrations' | 'prompts' | 'limits'
  owner: SettingOwner
  scopes: readonly SettingScope[]
  kind: SettingValueKind
  sensitivity: SettingSensitivity
  nullable: boolean
  nullMeaning: 'inherit' | 'explicit_none' | 'not_applicable'
  productDefault: T | null
  readCapability: string
  mutationCapability: string
  persistence: SettingPersistence
  runtimeConsumers: readonly string[]
  reload: SettingReload
  audit: 'redacted_value' | 'fingerprint_only'
  compatibilityAliases: readonly string[]
  usedBy: readonly string[]
}

export interface EffectiveSetting<T = unknown> {
  key: string
  definitionVersion: number
  value: T | null
  configuredValue: T | null
  source: 'tenant_override' | 'platform_default' | 'product_default'
  revision: number | null
  editable: boolean
  editCapability: string
  reload: SettingReload
}

export const PARETO_SETTINGS = {
  leadsFromMailInquiries: {
    key: 'leads.from_mail_inquiries', version: 1, domain: 'knowledge',
    owner: { route: '/settings/semantic-memory', api: '/api/settings', service: 'LeadIntakeService' },
    scopes: ['tenant'], kind: 'object', sensitivity: 'internal', nullable: false, nullMeaning: 'not_applicable',
    productDefault: { enabled: false }, readCapability: 'workspace.settings.read', mutationCapability: 'workspace.ai_runtime.manage',
    persistence: { kind: 'generic_key', table: 'tenant_settings', key: 'leads.from_mail_inquiries' },
    runtimeConsumers: ['LeadIntakeService'], reload: 'request', audit: 'redacted_value',
    compatibilityAliases: [], usedBy: ['mail-inquiry-leads'],
  },
  todayPreparation: {
    key: TODAY_PREPARATION_KEY, version: 1, domain: 'knowledge',
    owner: { route: '/settings/workspace', api: '/api/settings/today-preparation', service: 'TodayPreparationSettingsService' },
    scopes: ['tenant'], kind: 'object', sensitivity: 'internal', nullable: false, nullMeaning: 'not_applicable',
    productDefault: { new_members: true, members: {} }, readCapability: 'workspace.settings.read', mutationCapability: 'workspace.ai_runtime.manage',
    persistence: { kind: 'generic_key', table: 'tenant_settings', key: TODAY_PREPARATION_KEY },
    runtimeConsumers: ['lagebild.refresh'], reload: 'request', audit: 'redacted_value',
    compatibilityAliases: [], usedBy: ['today-preparation'],
  },
  contactsAutoCreate: {
    key: 'contacts.auto_create_enabled', version: 1, domain: 'knowledge',
    owner: { route: '/settings/semantic-memory', api: '/api/settings/contact-creation', service: 'ContactAutoCreationSettingsService' },
    scopes: ['tenant'], kind: 'object', sensitivity: 'internal', nullable: false, nullMeaning: 'not_applicable',
    productDefault: { enabled: true }, readCapability: 'workspace.settings.read', mutationCapability: 'workspace.ai_runtime.manage',
    persistence: { kind: 'generic_key', table: 'tenant_settings', key: 'contacts.auto_create_enabled' },
    runtimeConsumers: ['AutoContactCreator', 'AutoCompanyCreator'], reload: 'request', audit: 'redacted_value',
    compatibilityAliases: [], usedBy: ['contact-auto-creation'],
  },
  contactsRefreshEntityJobs: {
    key: 'contacts.refresh_entity_jobs', version: 1, domain: 'knowledge',
    owner: { route: '/automations', api: '/api/contacts', service: 'TenantSettingsService' },
    scopes: ['tenant'], kind: 'object', sensitivity: 'internal', nullable: true, nullMeaning: 'inherit',
    productDefault: { enabled: true }, readCapability: 'workspace.settings.read', mutationCapability: 'workspace.ai_runtime.manage',
    persistence: { kind: 'generic_key', table: 'tenant_settings', key: 'contacts.refresh_entity_jobs' },
    runtimeConsumers: ['ContactsIdentityService', 'ContactMergeService'], reload: 'request', audit: 'redacted_value', compatibilityAliases: [], usedBy: ['contact-refresh'],
  },
  mailAttachmentBackfill: {
    key: 'mail_attachment_backfill', version: 1, domain: 'integrations',
    owner: { route: '/automations', api: '/api/tenant-settings', service: 'TenantSettingsService' },
    scopes: ['tenant'], kind: 'object', sensitivity: 'internal', nullable: true, nullMeaning: 'inherit',
    productDefault: MAIL_ATTACHMENT_BACKFILL_DEFAULTS,
    readCapability: 'workspace.settings.read', mutationCapability: 'workspace.ai_runtime.manage',
    persistence: { kind: 'generic_key', table: 'tenant_settings', key: 'mail_attachment_backfill' },
    runtimeConsumers: ['MailAttachmentBackfillService'], reload: 'request', audit: 'redacted_value',
    compatibilityAliases: [], usedBy: ['mail-attachment-backfill'],
  },
  mailCompose: {
    key: 'mail_compose', version: 1, domain: 'prompts',
    owner: { route: '/settings/mail-voice', api: '/api/mail-compose/settings', service: 'TenantSettingsService' },
    scopes: ['tenant', 'user'], kind: 'object', sensitivity: 'internal', nullable: true, nullMeaning: 'inherit',
    productDefault: { users: {} }, readCapability: 'workspace.settings.read', mutationCapability: 'workspace.ai_runtime.manage',
    persistence: { kind: 'generic_key', table: 'tenant_settings', key: 'mail_compose' },
    runtimeConsumers: ['mail-compose'], reload: 'request', audit: 'redacted_value', compatibilityAliases: [], usedBy: ['mail-compose'],
  },
  chartExport: {
    key: CHART_EXPORT_SETTINGS_KEY, version: 1, domain: 'limits',
    owner: { route: '/settings/processes', api: '/api/settings/chart-export', service: 'TenantSettingsService' },
    scopes: ['tenant', 'user'], kind: 'object', sensitivity: 'public', nullable: true, nullMeaning: 'inherit',
    productDefault: SYSTEM_CHART_EXPORT_DEFAULTS, readCapability: 'workspace.settings.read', mutationCapability: 'workspace.ai_runtime.manage',
    persistence: { kind: 'generic_key', table: 'tenant_settings', key: CHART_EXPORT_SETTINGS_KEY },
    runtimeConsumers: ['chartExportRoutes'], reload: 'request', audit: 'redacted_value', compatibilityAliases: [], usedBy: ['chart-export'],
  },
  searchProvider: {
    key: 'search.provider',
    version: 1,
    domain: 'search',
    owner: {
      route: '/settings/search',
      api: '/api/users/settings/search',
      service: 'TenantSettingsService',
    },
    scopes: ['tenant'],
    kind: 'string',
    sensitivity: 'internal',
    nullable: false,
    nullMeaning: 'inherit',
    productDefault: 'auto',
    readCapability: 'workspace.settings.read',
    mutationCapability: 'workspace.search_policy.manage',
    persistence: { kind: 'generic_key', table: 'tenant_settings', key: 'search_provider' },
    runtimeConsumers: ['SearchService'],
    reload: 'request',
    audit: 'redacted_value',
    compatibilityAliases: ['search_provider'],
    usedBy: ['web-search', 'agent-search'],
  },
  searchLocale: {
    key: 'search.locale',
    version: 1,
    domain: 'search',
    owner: {
      route: '/settings/search',
      api: '/api/users/settings/search',
      service: 'TenantSettingsService',
    },
    scopes: ['tenant'],
    kind: 'object',
    sensitivity: 'internal',
    nullable: false,
    nullMeaning: 'inherit',
    productDefault: {},
    readCapability: 'workspace.settings.read',
    mutationCapability: 'workspace.search_policy.manage',
    persistence: { kind: 'generic_key', table: 'tenant_settings', key: 'search_locale' },
    runtimeConsumers: ['SearchService'],
    reload: 'request',
    audit: 'redacted_value',
    compatibilityAliases: ['search_locale'],
    usedBy: ['web-search', 'agent-search'],
  },
  aiRuntime: {
    key: 'ai.runtime',
    version: 2,
    domain: 'ai',
    owner: {
      route: '/settings/ai',
      api: '/api/user/ai-runtime',
      service: 'TenantSettingsService',
    },
    scopes: ['tenant'],
    kind: 'object',
    sensitivity: 'internal',
    nullable: false,
    nullMeaning: 'inherit',
    productDefault: { main_model_response_max_bytes: DEFAULT_MAIN_MODEL_RESPONSE_MAX_BYTES },
    readCapability: 'workspace.settings.read',
    mutationCapability: 'workspace.ai_runtime.manage',
    persistence: { kind: 'generic_key', table: 'tenant_settings', key: 'ai_runtime' },
    runtimeConsumers: [
      'AIModelRuntimeResolver',
      'KnowledgeGenerationService',
      'KnowledgeEmbeddingService',
    ],
    reload: 'request',
    audit: 'redacted_value',
    compatibilityAliases: ['ai_runtime', 'user_preferences.default_model'],
    usedBy: ['chat', 'knowledge-generation', 'knowledge-embedding'],
  },
  chatBehavior: {
    key: 'chat_behavior', version: 1, domain: 'ai',
    owner: { route: '/automations?process=chat', api: '/api/settings/chat-behavior', service: 'chatBehavior' },
    scopes: ['tenant'], kind: 'object', sensitivity: 'internal', nullable: false,
    nullMeaning: 'inherit', productDefault: {}, readCapability: 'workspace.settings.read',
    mutationCapability: 'workspace.ai_runtime.manage',
    persistence: { kind: 'generic_key', table: 'tenant_settings', key: 'chat_behavior' },
    runtimeConsumers: ['canonical.chat', 'chatSemanticMessages', 'ChatKnowledgeSupplement', 'ProcessCatalogService'],
    reload: 'request', audit: 'redacted_value', compatibilityAliases: [], usedBy: ['chat'],
  },
  chatMemoryPass: {
    key: CHAT_MEMORY_PASS_SETTING_KEY,
    version: 1,
    domain: 'ai',
    owner: {
      route: '/automations?process=chat',
      api: '/api/user/ai-runtime',
      service: 'ChatMemoryPassTrigger',
    },
    scopes: ['tenant'],
    kind: 'object',
    sensitivity: 'internal',
    nullable: false,
    nullMeaning: 'inherit',
    productDefault: CHAT_MEMORY_PASS_DEFAULTS,
    readCapability: 'workspace.settings.read',
    mutationCapability: 'workspace.ai_runtime.manage',
    persistence: {
      kind: 'generic_key',
      table: 'tenant_settings',
      key: CHAT_MEMORY_PASS_SETTING_KEY,
    },
    runtimeConsumers: ['ChatMemoryPassTrigger'],
    reload: 'request',
    audit: 'redacted_value',
    compatibilityAliases: [],
    usedBy: ['chat-memory-pass'],
  },
  companySetup: {
    key: 'company_setup',
    version: 1,
    domain: 'ai',
    owner: {
      route: '/automations?process=company.setup',
      api: '/api/settings/company-setup',
      service: 'CompanySetupSettingsService',
    },
    scopes: ['tenant'],
    kind: 'object',
    sensitivity: 'internal',
    nullable: false,
    nullMeaning: 'inherit',
    productDefault: {},
    readCapability: 'workspace.settings.read',
    mutationCapability: 'workspace.ai_runtime.manage',
    persistence: { kind: 'generic_key', table: 'tenant_settings', key: 'company_setup' },
    runtimeConsumers: ['CompanySetupService', 'ProcessCatalogService'],
    reload: 'request',
    audit: 'redacted_value',
    compatibilityAliases: [],
    usedBy: ['company-setup'],
  },
  audioPresentation: {
    key: 'audio_presentation',
    version: 1,
    domain: 'ai',
    owner: {
      // The page; the process is selected with `?process=audio.presentation`.
      route: '/automations',
      api: '/api/settings/audio-presentation',
      service: 'AudioPresentationSettingsService',
    },
    scopes: ['tenant'],
    kind: 'object',
    sensitivity: 'internal',
    nullable: false,
    nullMeaning: 'inherit',
    productDefault: {},
    readCapability: 'workspace.settings.read',
    mutationCapability: 'workspace.ai_runtime.manage',
    persistence: { kind: 'generic_key', table: 'tenant_settings', key: 'audio_presentation' },
    runtimeConsumers: ['AssetService', 'assets upload route', 'AudioPresentationService'],
    reload: 'request',
    audit: 'redacted_value',
    compatibilityAliases: [],
    usedBy: ['audio-presentation'],
  },
  youtubeIntelligence: {
    key: 'youtube_intelligence',
    version: 1,
    domain: 'ai',
    owner: {
      route: '/tools/youtube',
      api: '/api/youtube/settings',
      service: 'YouTubeSettingsService',
    },
    scopes: ['tenant'],
    kind: 'object',
    sensitivity: 'internal',
    nullable: false,
    nullMeaning: 'inherit',
    productDefault: {},
    readCapability: 'workspace.settings.read',
    mutationCapability: 'workspace.ai_runtime.manage',
    persistence: { kind: 'generic_key', table: 'tenant_settings', key: 'youtube_intelligence' },
    runtimeConsumers: ['YouTubeBrokerService', 'YouTubeWorkflow'],
    reload: 'request',
    audit: 'redacted_value',
    compatibilityAliases: [],
    usedBy: ['YouTube import and analysis'],
  },
  companyDomainSuggestions: {
    key: 'company_domain_suggestions',
    version: 1,
    domain: 'integrations',
    owner: {
      route: '/companies',
      api: '/api/companies/domain-suggestions',
      service: 'CompanyDomainSuggestionService',
    },
    scopes: ['tenant'],
    kind: 'object',
    sensitivity: 'internal',
    nullable: false,
    nullMeaning: 'inherit',
    productDefault: { dismissed: [] },
    readCapability: 'workspace.settings.read',
    mutationCapability: 'workspace.companies.manage',
    persistence: {
      kind: 'generic_key',
      table: 'tenant_settings',
      key: 'company_domain_suggestions',
    },
    runtimeConsumers: ['CompanyDomainSuggestionService'],
    reload: 'request',
    audit: 'redacted_value',
    compatibilityAliases: [],
    usedBy: ['company-domain-suggestions'],
  },
  workspaceOwnIdentity: {
    key: 'workspace_own_identity',
    version: 1,
    domain: 'knowledge',
    owner: {
      route: '/settings/workspace',
      api: '/api/workspace/own-identity',
      service: 'OwnIdentityService',
    },
    scopes: ['tenant'],
    kind: 'object',
    sensitivity: 'internal',
    nullable: false,
    nullMeaning: 'inherit',
    productDefault: { entries: [] },
    readCapability: 'workspace.settings.read',
    mutationCapability: 'workspace.identity.manage',
    persistence: {
      kind: 'generic_key',
      table: 'tenant_settings',
      key: 'workspace_own_identity',
    },
    runtimeConsumers: ['OwnIdentityService'],
    reload: 'request',
    audit: 'redacted_value',
    compatibilityAliases: [],
    usedBy: ['workspace-own-identity', 'company-domain-suggestions', 'chat-context'],
  },
  runtimeProfiles: {
    key: 'ai.runtime_profiles',
    version: 1,
    domain: 'ai',
    owner: {
      route: '/settings/ai',
      api: '/api/ai-runtime/profiles',
      service: 'RuntimeProfileService',
    },
    scopes: ['tenant'],
    kind: 'resource',
    sensitivity: 'internal',
    nullable: false,
    nullMeaning: 'not_applicable',
    productDefault: null,
    readCapability: 'workspace.settings.read',
    mutationCapability: 'workspace.ai_runtime.manage',
    persistence: { kind: 'domain_table', table: 'ai_runtime_profile' },
    runtimeConsumers: ['RuntimeProfileResolver', 'ProviderClientDispatcher'],
    reload: 'request',
    audit: 'redacted_value',
    compatibilityAliases: ['agent_model_config'],
    usedBy: ['agent-runtime'],
  },
  promptGovernance: {
    key: 'ai.prompt_governance',
    version: 1,
    domain: 'prompts',
    owner: {
      route: '/settings/ai/prompts',
      api: '/api/system/task-prompt',
      service: 'TaskPromptService',
    },
    scopes: ['tenant'],
    kind: 'resource',
    sensitivity: 'internal',
    nullable: false,
    nullMeaning: 'not_applicable',
    productDefault: null,
    readCapability: 'workspace.settings.read',
    mutationCapability: 'workspace.prompt_policy.manage',
    persistence: { kind: 'domain_table', table: 'task_prompt_revision' },
    runtimeConsumers: ['AgentRuntimeService'],
    reload: 'cache_invalidation',
    audit: 'redacted_value',
    compatibilityAliases: ['task_prompt_revision'],
    usedBy: ['agent-task-runtime'],
  },
  providerCredential: {
    key: 'integration.provider_credential',
    version: 1,
    domain: 'integrations',
    owner: {
      route: '/settings/provider-credentials',
      api: '/api/user/api-keys',
      service: 'TenantApiKeyService',
    },
    scopes: ['tenant'],
    kind: 'secret',
    sensitivity: 'secret',
    nullable: true,
    nullMeaning: 'explicit_none',
    productDefault: null,
    readCapability: 'workspace.settings.read',
    mutationCapability: 'workspace.integration_credentials.manage',
    persistence: { kind: 'domain_table', table: 'tenant_api_keys' },
    runtimeConsumers: ['AIModelRuntimeResolver', 'SearchService'],
    reload: 'request',
    audit: 'fingerprint_only',
    compatibilityAliases: ['integration_api_key'],
    usedBy: ['ai-providers', 'embedding-providers', 'search-providers'],
  },
  // Provider egress enforcement remains active in ProviderEgressPolicyService, but it is
  // intentionally absent here until a real editable route and API own that policy.
  chatUploadLimits: {
    key: 'chat_upload_limits',
    version: 1,
    domain: 'limits',
    owner: {
      route: '/account/data',
      api: '/api/settings/limits/chat-upload',
      service: 'ChatUploadLimitsService',
    },
    scopes: ['platform', 'tenant'],
    kind: 'object',
    sensitivity: 'internal',
    nullable: true,
    nullMeaning: 'inherit',
    productDefault: {
      maxFilesPerMessage: 50,
      maxAggregateBytes: 262144000,
      maxFileBytes: 31457280,
    },
    readCapability: 'workspace.limits.read',
    mutationCapability: 'workspace.limits.manage',
    persistence: { kind: 'generic_key', table: 'tenant_settings', key: 'chat_upload_limits' },
    runtimeConsumers: ['multipart', 'AssetService', 'chat-message', 'MessageInput'],
    reload: 'request',
    audit: 'redacted_value',
    compatibilityAliases: [],
    usedBy: ['chat-upload', 'draft-upload', 'asset-upload'],
  },
  semanticMemoryEmailProcessingAllowed: {
    key: 'semantic_memory.email_processing_allowed.v1', version: 1, domain: 'knowledge',
    owner: { route: '/settings/semantic-memory', api: '/api/settings/semantic-memory', service: 'SemanticMemorySettingsService' },
    scopes: ['tenant'], kind: 'boolean', sensitivity: 'internal', nullable: false,
    nullMeaning: 'inherit', productDefault: false,
    readCapability: 'workspace.settings.read', mutationCapability: 'workspace.ai_runtime.manage',
    persistence: { kind: 'generic_key', table: 'tenant_settings', key: 'semantic_memory.email_processing_allowed.v1' },
    runtimeConsumers: ['SemanticMemorySettingsService', 'EmailAtomicUnitSemanticExtractor', 'PreparedWorkAdmissionService'],
    reload: 'request', audit: 'redacted_value', compatibilityAliases: [],
    usedBy: ['semantic-memory-source-admission'],
  },
  semanticMemorySources: {
    key: 'semantic_memory.sources.v1',
    version: 1,
    domain: 'knowledge',
    owner: {
      route: '/settings/semantic-memory',
      api: '/api/settings/semantic-memory',
      service: 'SemanticMemorySettingsService',
    },
    scopes: ['tenant'],
    kind: 'object',
    sensitivity: 'internal',
    nullable: false,
    nullMeaning: 'inherit',
    productDefault: DEFAULT_SEMANTIC_MEMORY_SOURCE_SETTINGS,
    readCapability: 'workspace.settings.read',
    mutationCapability: 'workspace.ai_runtime.manage',
    persistence: {
      kind: 'generic_key',
      table: 'tenant_settings',
      key: 'semantic_memory.sources.v1',
    },
    runtimeConsumers: ['SemanticMemorySettingsService', 'ChatAtomicUnitMaterializationTriggerService', 'GovernedChatAtomicUnitMaterializer', 'knowledge_remember'],
    reload: 'request',
    audit: 'redacted_value',
    compatibilityAliases: [],
    usedBy: ['semantic-memory-source-admission'],
  },
} as const satisfies Record<string, ParetoSettingDefinition>

export type ParetoSettingKey = (typeof PARETO_SETTINGS)[keyof typeof PARETO_SETTINGS]['key']

const definitions = Object.values(PARETO_SETTINGS) as readonly ParetoSettingDefinition[]

export function listParetoSettingDefinitions(): readonly ParetoSettingDefinition[] {
  return definitions
}

export function getParetoSettingDefinition(keyOrAlias: string): ParetoSettingDefinition | null {
  return (
    definitions.find(
      (definition) =>
        definition.key === keyOrAlias || definition.compatibilityAliases.includes(keyOrAlias)
    ) ?? null
  )
}

export function validateParetoSettingRegistry(
  entries: readonly ParetoSettingDefinition[] = definitions
): string[] {
  const errors: string[] = []
  const keys = new Set<string>()
  const owners = new Map<
    string,
    {
      key: string
      service: string
      persistenceKind: SettingPersistence['kind']
      persistenceTable: string
      persistenceKeys: Set<string>
    }
  >()
  for (const definition of entries) {
    if (keys.has(definition.key)) errors.push(`duplicate key: ${definition.key}`)
    keys.add(definition.key)
    if (!definition.scopes.length) errors.push(`missing legal scope: ${definition.key}`)
    if (!definition.readCapability || !definition.mutationCapability) {
      errors.push(`missing capability: ${definition.key}`)
    }
    if (definition.kind === 'secret' && definition.persistence.kind === 'generic_key') {
      errors.push(`secret cannot use generic settings store: ${definition.key}`)
    }
    const ownerKey = `${definition.owner.route}|${definition.owner.api}`
    const existingOwner = owners.get(ownerKey)
    if (existingOwner && existingOwner.key !== definition.key) {
      // One settings route may own multiple values only when each maps to its own generic key.
      const sameOwner = existingOwner.service === definition.owner.service
      const distinctGenericKeys =
        existingOwner.persistenceKind === 'generic_key' &&
        definition.persistence.kind === 'generic_key' &&
        existingOwner.persistenceTable === definition.persistence.table &&
        definition.persistence.key !== undefined &&
        !existingOwner.persistenceKeys.has(definition.persistence.key)
      if (!sameOwner || !distinctGenericKeys) {
        errors.push(`duplicate canonical owner: ${existingOwner.key}, ${definition.key}`)
      } else {
        existingOwner.persistenceKeys.add(definition.persistence.key)
      }
    } else if (!existingOwner) {
      owners.set(ownerKey, {
        key: definition.key,
        service: definition.owner.service,
        persistenceKind: definition.persistence.kind,
        persistenceTable: definition.persistence.table,
        persistenceKeys: new Set(
          definition.persistence.kind === 'generic_key' && definition.persistence.key
            ? [definition.persistence.key]
            : []
        ),
      })
    }
    if (definition.nullable && definition.nullMeaning === 'not_applicable') {
      errors.push(`nullable setting lacks null semantics: ${definition.key}`)
    }
  }
  return errors
}

const registryErrors = validateParetoSettingRegistry()
if (registryErrors.length) {
  throw new Error(`Invalid Pareto settings registry: ${registryErrors.join('; ')}`)
}
