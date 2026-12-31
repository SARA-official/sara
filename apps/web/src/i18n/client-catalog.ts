import type { AbstractIntlMessages } from 'next-intl'
import type { AppMessages } from './load-messages'

export const ROUTE_PATH_HEADER = 'x-sara-page-path'
export const FULL_CATALOG_PROBE_HEADER = 'x-sara-catalog-full-probe'
export const CONTACT_DETAIL_MESSAGE_PATHS = ['knowledge', 'dam.recordFiles', 'dam.links'] as const
/** Shared shell consumers, including navigation titles/search, notifications and contextual help. */
export const SHELL_MESSAGE_PATHS = [
  'common',
  // The persistent companion is a shell consumer on every route, including Today.
  'companion',
  'chat',
  'settings.aiRuntime',
  // SemanticMessage is also rendered by the persistent companion, outside the route provider.
  'settings.proactive',
  'work.presentation',
  'work.box.routineDraft.cadence',
  'navigation',
  'notifications',
  'status',
  'errors',
  'auth',
  'help',
  'settings.navigation',
  'settings.appearance.navigation',
  'settings.inboundEmail.nav',
  // The app-wide mail composer (ComposerHost in the shell) can open on any route, outside every route provider.
  'crm.contactsV2.compose',
] as const

const object = (value: unknown): value is AppMessages =>
  !!value && typeof value === 'object' && !Array.isArray(value)

export function mergeMessages(base: AppMessages, overrides: AppMessages): AbstractIntlMessages {
  const result = { ...base }
  for (const [key, value] of Object.entries(overrides)) {
    result[key] = object(value) && object(base[key]) ? mergeMessages(base[key], value) : value
  }
  return result as AbstractIntlMessages
}

export function pickMessagePaths(
  messages: AppMessages,
  paths: readonly string[]
): AbstractIntlMessages {
  const result: AppMessages = {}
  for (const path of paths) {
    const parts = path.split('.')
    let value: unknown = messages
    for (const key of parts) value = object(value) ? value[key] : undefined
    if (value === undefined) continue
    let target = result
    for (const key of parts.slice(0, -1)) {
      if (!object(target[key])) target[key] = {}
      target = target[key] as AppMessages
    }
    target[parts[parts.length - 1]] = value
  }
  return result as AbstractIntlMessages
}

/** Complete feature families, including their drawers and editors. Root/shell copy stays above. */
const PAGE_MESSAGE_PATHS: Record<string, readonly string[]> = {
  today: ['today', 'tasks.testData'],
  decide: [], // ComposerHost supplies crm.contactsV2.compose in the shared shell.
  chat: [],
  contacts: ['crm.contactsV2'],
  companies: ['crm.companiesIndex', 'crm.contactsV2.index', 'crm.companiesWorkspace.projects.sortBy'],
  work: ['work', 'tasks'],
  tasks: ['tasks', 'boards', 'boardRelations', 'work'],
  boards: ['boards', 'tasks', 'boardRelations', 'work.taskAttachments', 'work.media.codes.audioTooLarge'],
  objects: ['objects', 'boards', 'tasks', 'boardRelations'],
  pages: [],
  projects: ['boards.projects'],
  hats: [],
  initiatives: [],
  policies: [],
  automations: ['settings.processesPage', 'settings.runInventory', 'settings.accountPages.save'],
  calendar: ['calendar', 'tasks.testData'],
  emails: ['email'],
  'email-debug': ['email'],
  'emails-v2': ['email'],
  dam: ['dam', 'knowledge'],
  briefing: ['briefing'],
  feed: [],
  forum: [],
  notes: [],
  settings: ['settings'],
  account: [],
  admin: ['settings.reviewCenter'],
  employees: ['settings.employeeRuntime'],
  'ai-employees': [],
  operations: ['settings.processesPage.queueConsumer'],
  governance: ['settings.reviewCenter'],
  connectors: ['settings.universalConnector', 'settings.connectorCatalog',
    'settings.providerCredentials.oauthApplications', 'settings.integrationsPage.callback'],
  plugins: ['settings.plugins'],
  search: [],
  notifications: [],
  proposals: [],
  approvals: [],
  learnings: [],
  inbox: [],
  dashboard: [],
  timeline: [],
  launcher: [],
  tools: [],
  'design-system': [],
  'auth-debug': [],
  'my-profile': [],
  'rapid-review': [],
  welcome: [],
  login: [],
  register: [],
  'forgot-password': [],
  'reset-password': [],
  help: [],
}

const SETTINGS_MESSAGE_PATHS: Record<string, readonly string[]> = {
  '': [],
  appearance: ['settings.appearance'],
  profile: ['settings.profilePage', 'settings.interfaceTimezone', 'settings.interfaceLanguage',
    'settings.appearance', 'settings.accountPages.save', 'settings.accountPages.visibility'],
  workspace: ['settings.workspacePage', 'settings.guests', 'settings.todayPreparation'],
  security: ['settings.accountPages.security', 'settings.accountPages.visibility', 'settings.accountPages.save'],
  data: ['settings.accountPages.data', 'settings.accountPages.visibility', 'settings.accountPages.save'],
  notifications: ['settings.accountPages.notifications', 'settings.accountPages.visibility', 'settings.accountPages.save'],
  modules: ['settings.modules', 'settings.plugins.navigation'],
  routes: ['settings.routesPage'],
  decisions: ['settings.decisions'],
  'work-items': ['settings.workItems'],
  integrations: ['settings.integrationsPage', 'settings.searchPage', 'settings.connectorCatalog',
    'settings.providerCredentials', 'settings.defaultIntegrationAccounts', 'settings.providerEgressPolicy', 'settings.accountPages.save'],
  'provider-credentials': [],
  'api-keys': [],
  search: [],
  roles: [],
  system: [],
  ai: [],
  'wiki-editor': ['settings.wikiEditor', 'knowledge'],
  memory: ['settings.memoryInspection', 'knowledge'],
  'mail-voice': ['settings.mailVoice', 'settings.accountPages.save', 'settings.accountPages.visibility', 'settings.outboundGate'],
  'inbound-email': ['settings.inboundEmail', 'settings.inboundEmailExpertCanonical', 'email'],
  briefing: ['briefingSettings', 'settings.accountPages.save', 'calendar.ownerSettings'],
  calendars: ['calendar.ownerSettings'],
  sara: ['settings.saraPersonality', 'settings.proactive', 'settings.companion'],
  'sara-personality': [],
  'semantic-memory': ['settings.semanticMemory', 'settings.semanticMemoryPresentation'],
  review: ['settings.reviewCenter'],
  'email-gate': [],
  'email-hidden': ['settings.inboundEmail.parts.sender_visibility'],
  plugins: ['settings.plugins'],
  'data-model': ['objects', 'boards'],
}

/** null keeps complete copy for an unknown route family and explicit full-catalog readers. */
export function pageMessagePaths(pathname: string | null | undefined): readonly string[] | null {
  if (pathname === '/') return ['start']
  if (!pathname) return null
  if (/^\/companies\/(?!new(?:\/|$))[^/]+/.test(pathname)) {
    return ['crm', 'tasks', 'boards', 'boardRelations', 'work', 'knowledge', 'dam']
  }
  // The task dialog of an initiative carries the contact picker.
  if (/^\/hats\/[^/]+\/initiatives\/[^/]+/.test(pathname)) return ['tasks', 'knowledge', 'crm.contactsV2.contact',
    'crm.contactsV2.pickerPlaceholder', 'crm.contactsV2.search', 'crm.contactsV2.pickerEmpty']
  if (/^\/hats\/[^/]+\/initiatives(?:\/|$)/.test(pathname)) return ['tasks', 'knowledge']
  if (/^\/hats\/[^/]+\/?$/.test(pathname)) return ['knowledge']
  if (/^\/projects\/[^/]+/.test(pathname)) return ['boards.projects', 'dam.recordFiles', 'dam.links']
  if (/^\/admin\/limits(?:\/|$)/.test(pathname)) return ['settings.reviewCenter', 'settings.workspacePage.aiUsage']
  if (/^\/admin\/runtime(?:\/|$)/.test(pathname)) return ['settings.reviewCenter', 'settings.onboardingPrompt']
  // The admin shell shows the review centre's denial and error copy on every admin page.
  if (/^\/admin\/playground(?:\/|$)/.test(pathname)) return ['operations.playground', 'settings.reviewCenter.actions',
    'settings.reviewCenter.forbidden', 'settings.reviewCenter.states']
  if (/^\/settings\/(?:system\/runtime\/prompt-builder|ai\/prompts)(?:\/|$)/.test(pathname)) return ['settings.promptEditor']
  if (/^\/operations\/imports(?:\/|$)/.test(pathname)) return ['settings.importsPage',
    'settings.integrationsPage.integration.compact', 'settings.integrationsPage.integration.archive']
  if (/^\/operations\/email-gate(?:\/|$)/.test(pathname)) return ['settings.inboundEmail']
  if (/^\/operations\/knowledge(?:\/|$)/.test(pathname)) return ['knowledge', 'settings.memoryInspection']
  if (/^\/operations\/communication(?:\/|$)/.test(pathname)) return ['knowledge']
  if (/^\/operations\/activity-intelligence(?:\/|$)/.test(pathname)) return ['operations.activityLedger']
  if (/^\/operations\/processes(?:\/|$)/.test(pathname)) return ['settings.processesPage.queueConsumer', 'settings.processesPage.laneInventory']
  if (/^\/operations\/runtime\/runs(?:\/|$)/.test(pathname)) return ['settings.processesPage.queueConsumer', 'work.reads.runStatuses.abandoned']
  if (/^\/operations\/runtime\/sessions(?:\/|$)/.test(pathname)) return ['settings.processesPage.queueConsumer', 'operations.sessionSource']
  if (/^\/design-system\/object-wiki(?:\/|$)/.test(pathname)) return ['objects', 'knowledge']
  const family = pathname.split('/')[1]
  if (family === 'settings') {
    const section = pathname.split('/')[2] ?? ''
    return Object.prototype.hasOwnProperty.call(SETTINGS_MESSAGE_PATHS, section)
      ? SETTINGS_MESSAGE_PATHS[section] : PAGE_MESSAGE_PATHS.settings
  }
  return Object.prototype.hasOwnProperty.call(PAGE_MESSAGE_PATHS, family) ? PAGE_MESSAGE_PATHS[family] : null
}

export function pageMessages(messages: AppMessages, pathname: string | null): AbstractIntlMessages {
  const paths = pageMessagePaths(pathname)
  // Copy before excluding inherited shell paths; never mutate the stored public catalogues.
  const rest = structuredClone(paths ? pickMessagePaths(messages, paths) : messages)
  for (const path of SHELL_MESSAGE_PATHS) {
    const parts = path.split('.')
    let target: unknown = rest
    for (const key of parts.slice(0, -1)) target = object(target) ? target[key] : undefined
    if (object(target)) delete target[parts[parts.length - 1]]
  }
  return rest as AbstractIntlMessages
}

/** Missing translations are resolved on the server once. Retain only English overrides needed
 * if a translated ICU/rich-text value fails at runtime, rather than a second whole catalogue. */
export function prepareClientCatalog(localized: AppMessages, english: AppMessages) {
  const fallback: AppMessages = {}
  for (const [key, value] of Object.entries(english)) {
    const own = localized[key]
    if (object(value) && object(own)) {
      const child = prepareClientCatalog(own, value).fallbackMessages
      if (Object.keys(child).length) fallback[key] = child
    } else if (object(value) && own !== undefined) {
      // A malformed localized namespace must still retain the original English error fallback.
      fallback[key] = value
    } else if (
      typeof value === 'string' &&
      own !== undefined &&
      own !== value &&
      (typeof own !== 'string' || ['{', '}', '<'].some((marker) => own.includes(marker)))
    ) {
      fallback[key] = value
    }
  }
  return {
    messages: mergeMessages(english, localized),
    fallbackMessages: fallback as AbstractIntlMessages,
  }
}
