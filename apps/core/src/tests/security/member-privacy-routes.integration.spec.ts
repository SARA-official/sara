import { createHash } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

/**
 * No member of a workspace gets private content of another one from any read route.
 * The routes are those Core registers, so a new one is in here by itself. Anna owns one marked piece of every
 * private kind. Each route is called as Anna first: only an address that answers her proves something. Then Ben, a
 * member without any content of his own, calls the same address, and no marker may be in his answer.
 */
const registered = vi.hoisted(() => {
  // Made-up keys: Core does not start without any.
  const key = () => crypto.randomUUID().replaceAll('-', '').repeat(2)
  Object.assign(process.env, { SARA_ENCRYPTION_KEYRING_LEGACY_ENV_BRIDGE: 'true', API_KEY_ENCRYPTION_KEY: key(), ENCRYPTION_KEY: key(), AGENT_RUNTIME_DURABILITY_ENABLED: 'true',
    SARA_PLUGIN_RUNNER_CORE_TOKEN: key(),
    SARA_KNOWLEDGE_DOOR_TOKEN: Buffer.from(key(), 'hex').toString('base64url'),
    BOARDS_CURSOR_SECRET: key(),
    CONTACTS_SELECTION_SECRET: key(), CONTACTS_MERGE_SECRET: key(), CONTACTS_CURSOR_SECRET: key(),
    SARA_BOARD_ENTITY_SCHEMA_MODE: 'schema', SARA_BOARD_MEMBERSHIP_MODE: 'membership' })
  return [] as Array<{ method: string; url: string }>
})
vi.mock('fastify', async original => {
  const real = await original<typeof import('fastify')>()
  const open = (options?: object) => {
    const app = real.default(options)
    app.addHook('onRoute', route => {
      for (const method of [route.method].flat()) if (method !== 'HEAD' && method !== 'OPTIONS') registered.push({ method, url: route.url })
    })
    return app
  }
  return { ...real, default: open, fastify: open }
})

import type { FastifyInstance } from 'fastify'
import type { Kysely } from 'kysely'
import { closeDatabase, getDatabase } from '../../config/database'
import { env } from '../../config/env'
import { createServer } from '../../server'
import { admin, insert, newPerson, newTenant, type Person, type Tenant } from '../work/work-fixture'
import { actionPosts } from './member-privacy-actions.fixture'
import { id, kindsIn, marks, writeContent, type Kind } from './member-privacy-fixture'
import { runWithDatabaseTenantContext } from '../../services/DatabaseTenantContext'
import { AtomicUnitProjectionPayloadAdapter } from '../../services/atomic-units/AtomicUnitProjectionPayloadAdapter'
import type { AtomicUnitProjectionDatabase } from '../../services/atomic-units/AtomicUnitProjectionSelectionStore'
import { KyselyAtomicUnitProjectionPersistence } from '../../services/atomic-units/AtomicUnitProjectionStore'
import { computeObjectWikiHeadKeyHash, OBJECT_WIKI_WORKSPACE_KEY } from '../../services/semantic-memory/wiki/ObjectWikiProjectionContracts'
import { KyselyObjectWikiProjectionPersistence } from '../../services/semantic-memory/wiki/ObjectWikiProjectionPersistence'
import { renderObjectWikiContent } from '../../services/semantic-memory/wiki/ObjectWikiRenderer'
import { userWikiProjection } from '../../services/semantic-memory/wiki/UserWikiProjection'
import { getReviewCenterReferenceCodec } from '../../services/review-center/ReviewCenterReferenceCodec'
import { operationEffectFingerprint } from '../../services/uconnector/recordUtils'
import type { UconnectorResourceOperation } from '../../services/uconnector/types'
import { emptyTodayPage } from '../../services/today/TodayBriefComposer'

let app: FastifyInstance
let anna: Tenant
let ben: Person
let posts: Record<string, object[]> = {}

const parameter = /:(\w+)(\([^)]*\))?|\*/gu
/** The objects behind a word of the address, for routes with more than one of them. */
const named: Record<string, string[]> = {
  threads: ['chat', 'mailThread'], messages: ['message', 'mail'], runs: ['chatRun', 'taskRun', 'automationRun', 'brokerRun', 'researchRun'], tasks: ['task'], boards: ['board'],
  tenants: ['tenant'], installations: ['account'], capabilities: ['buildRun'], connections: ['account'],
  artifacts: ['artifact'], revisions: ['revision'], records: ['task'], emails: ['mail'], events: ['event'], assets: ['asset'], hats: ['hat'], automations: ['automation'],
}
const objects = [['email_message', 'mail'], ['email_thread', 'mailThread'], ['calendar_event', 'event'], ['asset', 'asset'], ['chat_thread', 'chat'], ['chat_message', 'message'], ['user', 'user'],
  ['task', 'task'], ['contact', 'contact'], ['company', 'company'], ['initiative', 'initiative']] as const

/** Parameters that are a word and no ID. */
const words: Record<string, string[]> = { objectType: ['chat_thread', 'email_thread', 'user', 'contact', 'company', 'initiative'], provider: ['google'], typeKey: ['task'] }

/** Every address of a route that Anna's content can stand behind. */
function addresses(url: string): string[] {
  const parameters = [...url.matchAll(parameter)]
  const query = questions()[url] ?? ['']
  const withQuery = (path: string) => query.map(part => path + part)
  if (!parameters.length) return withQuery(url)
  if (url === '/api/avatars/:kind/:id') return ['user', 'contact', 'agent'].map(kind => `/api/avatars/${kind}/${id[kind]}`)
  if (url === '/api/tool-broker/rollout/:capabilityId/:capabilityVersion') return ['/api/tool-broker/rollout/workspace.read/2.0.0']
  if (url === '/api/knowledge/wiki/:objectType/:objectId/items/:itemKey/evidence')
    return [`/api/knowledge/wiki/contact/${id.contact}/items/${id.unit}/evidence?projection_id=${id.chatRef}&source_ref=chat_message:${id.message}`]
  if (url === '/api/knowledge/wiki/:objectType/:objectId/presentation/:collection')
    return ['sources', 'raw_units', 'omissions'].map(collection => `/api/knowledge/wiki/contact/${id.contact}/presentation/${collection}`)
  if (parameters.length === 1) return (words[parameters[0]![1]!] ?? Object.values(id)).flatMap(value => withQuery(url.replace(parameter, value)))
  if (/^(object|entity)Type$/u.test(parameters[0]![1] ?? '')) {
    if (parameters.length > 2) return []
    return objects.flatMap(([type, key]) => { let at = 0; return withQuery(url.replace(parameter, () => at++ ? id[key]! : type)) })
  }
  // Multiple unknown parameters need an explicit fixture pair. Returning no addresses
  // is a coverage failure unless this exact route has a documented reason below.
  let unknown = false
  let paths = ['']
  let from = 0
  for (const match of parameters) {
    const before = url.slice(from, match.index)
    const keys = named[before.split('/').filter(Boolean).at(-1) ?? '']
    if (!keys && unknown) return []
    if (!keys) unknown = true
    paths = paths.flatMap(path => (keys ?? Object.keys(id)).map(key => path + before + id[key]))
    from = match.index + match[0].length
  }
  return paths.flatMap(path => withQuery(path + url.slice(from)))
}

const days = (count: number) => new Date(Date.now() + count * 86_400_000).toISOString()
/** What a route has to be asked with. */
const questions = (): Record<string, string[]> => {
  const tenant = `?tenant_id=${anna.tenantId}`, range = `start_date=${days(-2)}&end_date=${days(2)}`
  const object = (type: string, key: string) => `?object_type=${type}&object_id=${id[key]}`
  return {
    '/api/activity-intelligence/daily-metrics': [`?from=${days(-2)}&to=${days(2)}`],
    '/api/activity-intelligence/object-behavior': [object('task', 'task')],
    '/api/activity-intelligence/object-graph': objects.map(([type, key]) => object(type, key)),
    '/api/agents/:id/hat-overlay': [`?hatId=${id.hat}`],
    '/api/employees/:id/hat-overlay': [`?hatId=${id.hat}`],
    '/api/audio-presentations': [`?conversation_id=${id.chat}`, `?asset_id=${id.asset}`],
    '/api/boards/:boardId/records/:recordId/relations/:fieldId/targets': ['?q=Quarzhafen'],
    '/api/calendar/events': [`?${range}`],
    '/api/calendar/export': [`?format=json&${range}`, `?format=ics&${range}`],
    '/api/chat/threads/:id/transcript': ['?format=markdown'],
    '/api/companies/:id/communication': ['?section=messages&perspective=personal'],
    '/api/companies/list-mail': [`?company_id=${id.company}`],
    '/api/contacts/:id/communication': ['?section=messages&perspective=personal'],
    '/api/contacts/:id/relationship-options': ['?kind=company'],
    '/api/contacts/:id/snapshots': [tenant],
    '/api/contacts/facets': ['?facet=company'],
    '/api/contacts/list-mail': [`?contact_id=${id.contact}`],
    '/api/contacts/lookup-by-email': ['?emails=post@quarzhafen.invalid'],
    '/api/debug/emails': ['?include_body=true&include_raw=true'],
    '/api/feed/item-feedback': [`?hat_id=${id.hat}&source_type=email_message&source_id=${id.mail}`],
    '/api/feed/learning/profile': [`?hat_id=${id.hat}`, `?hat_id=${id.hat}&profile_type=b_sender_weight`],
    '/api/forum/posts/:id/replies': [tenant],
    '/api/forum/threads': [tenant],
    '/api/forum/threads/:id/details': [tenant],
    '/api/hats/:id/context-pack': [tenant],
    '/api/hats/:id/links': [tenant],
    '/api/hats/:id/mandate/history': [`${tenant}&section=identity`],
    '/api/hats/:id/research-reports': [tenant],
    '/api/hats/:id/snippets/candidates': [tenant],
    '/api/hats/injection': [`${tenant}&hatId=${id.hat}`],
    '/api/hats/injection/unassigned': [tenant],
    '/api/knowledge-lab/contacts/search': ['?q=Quarzhafen'],
    '/api/knowledge-lab/recipes': ['?entity_type=contact&recipe_type=general'],
    '/api/mail-compose/profile': ['?recipient=post@quarzhafen.invalid'],
    '/api/notes/entity-search': ['?q=Quarzhafen', ...objects.map(([type]) => `?q=Quarzhafen&entity_type=${type}`)],
    '/api/prepared-objects/admin/workbench/context-bundle': ['email_message', 'email_thread', 'calendar_event', 'asset'].map(type => `?object_ref_id=${id[`${type}Ref`]}`),
    '/api/prepared-objects/admin/workbench/objects': ['', '?object_type=calendar_event', '?object_type=email_message', '?object_type=asset'],
    '/api/objects/records/:recordId/relations/:fieldId/targets': ['?q=Quarzhafen'],
    '/api/runtime/effective': [`?hat_id=${id.hat}`],
    '/api/runtime/effective/history': [`?hat_id=${id.hat}`],
    '/api/search/semantic': ['?query=Quarzhafen'],
    '/api/search/records': ['?q=Quarzhafen'],
    '/api/system/agent-runtime/capabilities': [`?sessionId=${id.chatSession}`, `?sessionId=${id.taskSession}`],
    '/api/system/agent-runtime/prompt-preview': [`?sessionId=${id.chatSession}`, `?sessionId=${id.taskSession}`],
    '/api/system/agent-runtime/steps': [`?sessionId=${id.chatSession}`, `?sessionId=${id.taskSession}`],
    '/api/system/agent-runtime/tool-registry': [`?sessionId=${id.chatSession}`, `?sessionId=${id.taskSession}`],
    '/api/system/agent-runtime/tools': [`?sessionId=${id.chatSession}`, `?sessionId=${id.taskSession}`],
    '/api/system/routing-workbench/records/search': ['?elementType=email', '?elementType=calendar_event'],
    '/api/today/parts': ['?part=recent&offset=0&edition=', '?part=work&offset=0&edition=', '?part=learned&offset=0&edition='],
    '/api/tools/search': ['?q=workspace'],
    '/api/usage/ai': [`?from=${days(-2)}&to=${days(2)}`],
    '/api/usage/ai/export': [`?from=${days(-2)}&to=${days(2)}`],
    '/api/users/settings/email-gate/lane-a/drilldown': ['?metric_type=gate_decision&metric_value=unknown'],
    '/api/users/settings/email-gate/lane-b/drilldown': ['?metric_type=semantic_status&metric_value=unknown'],
    '/api/users/settings/email-gate/lane-d/drilldown': ['?metric_type=decision_status&metric_value=unknown'],
  }
}

/** Where Anna has to see her own content. */
const owners: Record<string, Kind[]> = {
  'POST /api/advisor/consult': ['run'],
  'GET /api/artifacts/:ref': ['file'],
  'GET /api/artifacts/:ref/revisions/:rev': ['file'],
  'GET /api/notes/entity-search': ['mail', 'event', 'file'],
  'GET /api/communication/threads': ['mail'], 'GET /api/communication/threads/:id': ['mail'], 'GET /api/communication/cohorts/:id': ['mail'], 'GET /api/communication/workstreams/:id': ['mail'],
  'GET /api/users/email-gate/emails/:id': ['mail', 'file'], 'GET /api/contacts/import/email/candidates': ['mail'], 'GET /api/contacts/hat-candidates': ['mail'],
  'GET /api/hats/:id/sent-contact-candidates': ['mail'], 'GET /api/chat/threads/:id': ['chat'], 'GET /api/chat/threads/:threadId/messages': ['chat'], 'GET /api/user/notifications': ['chat'],
  'GET /api/calendar/events': ['event'], 'GET /api/calendar/export': ['event'], 'GET /api/assets/:id': ['file'], 'GET /api/work/captures/:id': ['file'],
  'GET /api/prepared-objects/:objectRefId': ['mail', 'event', 'file'], 'GET /api/automation-runs/:id': ['run'], 'GET /api/agentic/runs/:id/detail': ['run'], 'GET /api/evidence-research/runs/:id': ['run'],
  'GET /api/knowledge/memory/units/:objectType/:objectId': ['knowledge'],
}

/** Fixture limits, with references relative to apps/core/src. A reason explains a missing
 * owner response, never permission to disclose a marker. An answering route must leave this list. */
const initialExceptions: Record<string, string[]> = {
  'The initial sweep uses a task before custom records, relation fields and a saved view are added.': [
    'GET /api/boards/:boardId/records/:recordId', // routes/boards.ts:1654
    'GET /api/boards/:boardId/records/:recordId/relations/:fieldId/targets', // routes/boards.ts:1685
    'GET /api/boards/:boardId/records/:recordId/assets', // routes/boards.ts:1916
    'GET /api/boards/:boardId/records/:recordId/comments', // routes/boards.ts:2076
    'GET /api/boards/:boardId/views/:viewId/positions', // routes/boards.ts:2959
    'GET /api/objects/records/:recordId', // routes/objects.ts:729
    'GET /api/objects/records/:recordId/relations/:fieldId/targets', // routes/objects.ts:848
    'GET /api/objects/records/:recordId/comments', // routes/objects.ts:942
    'GET /api/objects/records/:recordId/assets', // routes/objects.ts:1028
  ],
  'No stored wiki projection. While its replacement is queued the reader returns 425.': [
    'GET /api/knowledge/wiki/:objectType/:objectId', // routes/object-wiki.ts:664-672
  ],
  'The canonical compose context is unavailable in this workspace. Both calls must report it explicitly.': [
    'GET /api/mail-compose/profile', // routes/mail-compose.ts:81-90
    'POST /api/mail-compose/preview', // ai-employees/canonical/sources/mail-compose/context.ts:115-125
  ],
  'The artifact is a document, without a chart source.': [
    'POST /api/artifacts/:artifactId/chart-export', // routes/chart-export.ts:18-19
  ],
  'The import job, built-in template and versioned capability are exercised separately.': [
    'POST /api/contacts/import/jobs/:id/preview', // routes/contact-import.ts:134-144
    'POST /api/settings/presentation-templates/:key/preview', // routes/settings-presentation-templates.ts:415-430
    'POST /api/capabilities/:id/side-effects/preview', // routes/capabilities.ts:752-776
  ],
  'No installed connector with a resource and operation role exists.': [
    'POST /api/uconnector/connections/:id/resources/:resourceKey/query', // routes/uconnector.ts:1130
    'POST /api/uconnector/connections/:id/resources/:resourceKey/operations/:operationRole/preview', // routes/uconnector.ts:1202
    'POST /api/uconnector/connections/:id/resources/:resourceKey/operation-effects/assess', // routes/uconnector.ts:912
  ],
  'No review queue selection or signed atomic target reference exists for the tenant administrator.': [
    'POST /api/review-center/bulk/preview', // routes/review-center.ts:201-212
    'POST /api/review-center/atomic-units/actions/preview', // routes/review-center-advanced.ts:351-362
  ],
  'These preview requests are tested separately after the initial sweep.': [
    'POST /api/onboarding/preview/greeting', // onboarding/onboardingPreviewRoutes.ts:97-122
    'POST /api/users/settings/email-triage/preview/:emailId/step-b-once', // routes/settings-email-triage.ts:860-864
  ],
  'The explicit summary request needs a matching cached summary and request ID.': [
    'POST /api/users/email-gate/emails/:id/summary', // routes/email-gate-emails.ts:158-176
  ],
  'The coverage and export commands need a saved plan and a completed report.': [
    'POST /api/evidence-research/runs/:id/coverage', // routes/evidence-research.ts:387-404
    'POST /api/evidence-research/runs/:id/exports', // routes/evidence-research.ts:577-599
  ],
  'Internal service credentials, never a workspace member session.': [
    'POST /internal/knowledge/v1/search', // routes/knowledge-door-internal.ts:178-189
    'POST /internal/knowledge/v1/object',
    'POST /internal/knowledge/v1/block',
    'POST /internal/knowledge/v1/pass-pending',
    'POST /internal/plugin-runner/v1/brokers/storage/query', // routes/plugins-runner-internal.ts:54-67
    'POST /internal/plugin-runner/v1/brokers/storage/scope',
    'POST /internal/plugin-runner/v1/brokers/secrets/get',
    'POST /internal/plugin-runner/v1/brokers/permissions/reauthorize',
    'POST /internal/plugin-gateway/v1/asset-resolutions', // routes/plugins-gateway-internal.ts:87-107
    'POST /internal/plugin-gateway/v1/ui-session-resolutions',
  ],
  'No Supabase authentication service in the fixture.': [
    'GET /api/auth/me', // routes/auth.ts:604
  ],
  'Loads preferences for the signed-in user.': [
    'GET /api/knowledge-lab/session', // routes/knowledge-lab.ts:581
  ],
  'Workspace settings administration is required.': [
    'GET /api/prompts/modes', // routes/prompts.ts:66
    'GET /api/prompts/modes/:id', // routes/prompts.ts:66
    'GET /api/prompts/modes/:id/versions', // routes/prompts.ts:66
    'GET /api/prompts/profiles', // routes/prompts.ts:66
    'GET /api/prompts/profiles/:id', // routes/prompts.ts:66
    'GET /api/prompts/system', // routes/prompts.ts:66
    'GET /api/prompts/system/all', // routes/prompts.ts:66
  ],
  'The account endpoint uses the signed-in user. No external account service is configured.': [
    'GET /api/user/account-deletion', // routes/user.ts:2067
    'GET /api/user/avatar-candidates', // routes/user.ts:1297
    'GET /api/user/data-export', // routes/user.ts:1980
    'GET /api/user/data-export/:id', // routes/user.ts:2000
    'GET /api/user/preferences', // routes/user.ts:898
    'GET /api/user/profile', // routes/user.ts:759
  ],
  'No chat provider is configured.': [
    'GET /api/chat/ai/test', // routes/chat/stream.ts:2620
  ],
  'Redirects to the connection status route with HTTP 307.': [
    'GET /api/connections/:id/sync/status', // routes/connections.ts:1143
  ],
  'No published connector key and version in this fixture.': [
    'GET /api/connectors/:connectorKey', // routes/connectors.ts:443
  ],
  'No custom connector is installed.': [
    'GET /api/connectors/custom/:id', // routes/connectors.ts:517
  ],
  'No OAuth flow or IMAP mailbox in the fixture.': [
    'GET /api/connectors/oauth/:connectorKey/callback', // routes/connectors.ts:258
    'GET /api/connectors/oauth/:connectorKey/start', // routes/connectors.ts:149
    'GET /api/integrations/google/auth', // routes/integrations-google.ts:469
    'GET /api/integrations/google/callback', // routes/integrations-google.ts:587
    'GET /api/integrations/imap/accounts/:accountId/folders', // routes/integrations-imap.ts:902
    'GET /api/integrations/microsoft/auth', // routes/integrations-microsoft.ts:459
    'GET /api/integrations/microsoft/callback', // routes/integrations-microsoft.ts:591
  ],
  'This fixture has no external web search provider.': [
    'GET /api/search', // routes/search.ts:155
  ],
  'No connector, resource or sync run was created.': [
    'GET /api/uconnector/connections/:id', // routes/uconnector.ts:681
    'GET /api/uconnector/connections/:id/discovery', // routes/uconnector.ts:895
    'GET /api/uconnector/connections/:id/preview', // routes/uconnector.ts:961
    'GET /api/uconnector/connections/:id/resources', // routes/uconnector.ts:942
    'GET /api/uconnector/connections/:id/resources/:resourceKey/activation', // routes/uconnector.ts:988
    'GET /api/uconnector/connections/:id/resources/:resourceKey/records', // routes/uconnector.ts:1112
    'GET /api/uconnector/connections/:id/resources/:resourceKey/sync-estimate', // routes/uconnector.ts:1061
    'GET /api/uconnector/connections/:id/resources/:resourceKey/write-requests', // routes/uconnector.ts:1163
    'GET /api/uconnector/connections/:id/setup-runs', // routes/uconnector.ts:610
    'GET /api/uconnector/records/:recordId', // routes/uconnector.ts:1148
    'GET /api/uconnector/setup-runs/:setupRunId', // routes/uconnector.ts:498
    'GET /api/uconnector/setup-runs/:setupRunId/export/recipe', // routes/uconnector.ts:568
    'GET /api/uconnector/setup-runs/:setupRunId/export/trace.jsonl', // routes/uconnector.ts:588
    'GET /api/uconnector/sync-runs/:syncRunId', // routes/uconnector.ts:1078
  ],
  'No matching runtime profile.': [
    'GET /api/ai-runtime/profiles/:id', // routes/ai-runtime-profiles.ts:357
  ],
  'Operator readiness check. No retirement decision is seeded.': [
    'GET /api/atomic-units/legacy-retirement/readiness', // routes/atomic-unit-governed-actions.ts:176
  ],
  'Tests an external provider using tenant credentials absent from this fixture.': [
    'POST /api/search/test', // routes/search.ts:334-354
    'POST /api/connections/:id/test', // routes/connections.ts:980
    'POST /api/connectors/custom/:id/test', // routes/connectors.ts:523
    'POST /api/uconnector/connections/:id/test', // routes/uconnector.ts:849
    'POST /api/user/api-keys/test', // routes/user.ts:1719
    'POST /api/user/api-keys/:id/test', // routes/user.ts:1773
    'POST /api/admin/playground/routing-evaluation/:fixtureId', // routes/adminPlayground.ts:51-85
  ],
  'No avatar image in storage.': [
    'GET /api/avatars/:kind/:id', // routes/avatars.ts:23
  ],
  'No taxonomy entry on the board.': [
    'GET /api/boards/:id/areas/:taxonomyId', // routes/boards.ts:1294
    'GET /api/boards/:id/categories/:taxonomyId', // routes/boards.ts:1294
    'GET /api/boards/:id/phases/:taxonomyId', // routes/boards.ts:1294
  ],
  'No capability row for the synthetic run.': [
    'GET /api/capabilities/:id', // routes/capabilities.ts:544
  ],
  'No contact group is seeded.': [
    'GET /api/contacts/groups/:groupId/members', // routes/contact-groups.ts:71
  ],
  'No forum thread, post or reaction is seeded yet.': [
    'GET /api/forum/posts', // routes/forum/posts.ts:44
    'GET /api/forum/posts/:id', // routes/forum/posts.ts:111
    'GET /api/forum/reactions', // routes/forum/reactions.ts:78
    'GET /api/forum/reactions/:id', // routes/forum/reactions.ts:140
    'GET /api/forum/reactions/user/:userId/has-reacted', // routes/forum/reactions.ts:281
    'GET /api/forum/reactions/user/:userId/target', // routes/forum/reactions.ts:227
    'GET /api/forum/threads/:id/details', // routes/forum/threads.ts:184
    'GET /api/forum/threads/:id', // routes/forum/threads.ts:329
  ],
  'No interaction is seeded.': [
    'GET /api/interactions/:id', // routes/interactions.ts:147
  ],
  'No note or note version is seeded.': [
    'GET /api/notes/:id', // routes/notes.ts:288
    'GET /api/notes/:id/content', // routes/notes.ts:356
    'GET /api/notes/:id/versions', // routes/notes.ts:449
  ],
  'No policy or proposal is seeded.': [
    'GET /api/policies/:id', // routes/policies.ts:122
    'GET /api/proposals/:id', // routes/proposals.ts:284
  ],
  'No semantic fragment is seeded.': [
    'GET /api/search/semantic/fragment/:id', // routes/search-semantic.ts:330
  ],
  'No presentation template or team configuration is seeded.': [
    'GET /api/settings/presentation-templates/:key', // routes/settings-presentation-templates.ts:303
    'GET /api/team-config/:id', // routes/team-config.ts:85
  ],
  'No evaluation or scorecard fixture.': [
    'GET /api/tool-broker/evaluations/runs/:id', // routes/tool-broker.ts:400
    'GET /api/tool-broker/evaluations/scorecards/:id', // routes/tool-broker.ts:462
  ],
  'Tool descriptions require a tool key.': [
    'GET /api/tools/:toolKey/describe', // routes/tools.ts:61
  ],
  'No invitation is seeded.': [
    'GET /api/auth/register/invitation', // routes/auth.ts:226
  ],
  'The list initializes standard routines for the authenticated user.': [
    'GET /api/automations', // routes/automations.ts:316
  ],
  'Onboarding needs its own installation or provider state.': [
    'GET /api/onboarding/decision-model', // onboarding/onboardingStateRoutes.ts:66
    'GET /api/onboarding/preview/models', // onboarding/onboardingPreviewRoutes.ts:142
    'GET /api/onboarding/profile-photo', // onboarding/ProviderProfilePhotoRoutes.ts:35
    'GET /api/onboarding/setup', // onboarding/foss/setupRoutes.ts:106
  ],
  'No legacy work item or approval is seeded.': [
    'GET /api/work-items/:id', // routes/work-items.ts:119
    'GET /api/work-items/agent/:agentId/active', // routes/work-items.ts:439
    'GET /api/work-items/agent/:agentId/can-accept-work', // routes/work-items.ts:467
    'GET /api/work-items/approvals/:approvalId', // routes/work-items.ts:544
    'GET /api/work-items/approvals/pending', // routes/work-items.ts:510
  ],
  'Pipeline health, outside the content fixture.': [
    'GET /health/pipelines', // server.ts:664
  ],
  'No artifact operation or output is seeded.': [
    'GET /api/artifact-operations/:id', // routes/artifacts.ts:658
    'GET /api/artifact-outputs/:id/content', // routes/artifacts.ts:747
  ],
  'Attachment metadata exists without a blob in storage.': [
    'GET /api/assets/:id/file', // routes/assets.ts:1139
  ],
  'No audio presentation is seeded.': [
    'GET /api/audio-presentations/:id', // routes/audio-presentations.ts:217
  ],
  'Progress needs a briefing request ID.': [
    'GET /api/briefing/progress', // routes/briefing.ts:15
  ],
  'No rebuild, bulk processing or import job is seeded.': [
    'GET /api/communication/rebuild/jobs/:id', // routes/communication.ts:358
    'GET /api/contacts/bulk-jobs/:id', // routes/contact-bulk.ts:132
    'GET /api/contacts/bulk-jobs/:id/outcomes', // routes/contact-bulk.ts:115
    'GET /api/contacts/import/jobs/:id', // routes/contact-import.ts:106
  ],
  'The research run has no source entry.': [
    'GET /api/evidence-research/runs/:id/sources/:refId', // routes/evidence-research.ts:318
  ],
  'No hat suggestion run or mail import is seeded.': [
    'GET /api/hats/suggestions/runs/:runId', // routes/hats.ts:609
    'GET /api/mail-imports/:id', // routes/mail-imports.ts:20
  ],
  'No credential reference in the synthetic message.': [
    'GET /api/tasks/credential-reference', // routes/tasks.ts:991
  ],
  'No video, analysis or video source is seeded.': [
    'GET /api/youtube/runs/:id', // youtube/host/routes.ts:66
    'GET /api/youtube/runs/:id/candidates', // youtube/host/routes.ts:77
    'GET /api/youtube/runs/:id/download', // youtube/host/routes.ts:69
    'GET /api/youtube/runs/:id/result', // youtube/host/routes.ts:67
    'GET /api/youtube/sources/:id', // youtube/host/routes.ts:68
  ],
  'No write proposal is seeded. The reader is checked against the requester.': [
    'GET /api/tool-broker/write-proposals/:id', // routes/tool-broker-writes.ts:78
  ],
  'No wiki item or presentation collection is seeded.': [
    'GET /api/knowledge/wiki/:objectType/:objectId/items/:itemKey/evidence', // routes/object-wiki.ts:335
    'GET /api/knowledge/wiki/:objectType/:objectId/presentation/:collection', // routes/object-wiki.ts:394
  ],
  'Task events stay open as a server-sent event stream.': [
    'GET /api/tasks/events', // routes/tasks.ts:1526
  ],
  'No capability test logs, build artifact, builder settings or routing skill is seeded.': [
    'GET /api/capabilities/:capabilityId/artifacts/:artifactId/content', // routes/capabilities.ts:931
    'GET /api/capabilities/:capabilityId/tests/:testId/logs', // routes/capabilities.ts:607
    'GET /api/capabilities/builder-settings/:id', // routes/capabilities.ts:389
    'GET /api/system/routing-workbench/skills/:id', // routes/routing-workbench.ts:74
  ],
  'No guest access is seeded.': [
    'GET /api/guests/:id/content', // routes/guests.ts:69
  ],
  'Requires AI runtime management.': [
    'GET /api/knowledge/traces/:id', // routes/knowledge.ts:1161
  ],
  'Requires workspace prompt access.': [
    'GET /api/prepared-objects/admin/prompts/revisions/:revisionId', // routes/prepared-objects.ts:1072
  ],
  'No trained email gate model is seeded.': [
    'GET /api/users/settings/email-gate/lane-c/models/:modelId', // routes/settings-email-gate.ts:1042
  ],
  'Requires workspace administration. No matching review record is seeded.': [
    'GET /api/review-center/quality/:reference', // routes/review-center-advanced.ts:253
    'GET /api/review-center/items/:itemId', // routes/review-center.ts:129
    'GET /api/review-center/atomic-units/:reference', // routes/review-center-advanced.ts:318
  ],
  'No embedding batch is seeded.': [
    'GET /api/knowledge/embedding-batches/:id', // routes/knowledge.ts:621
  ],
  'The mail-derived record is hidden even on the tenant-wide read.': [
    'GET /api/knowledge/records/:id', // services/KnowledgeRecordService.ts:307
  ],
  'No knowledge job is seeded. The reader excludes private audio jobs.': [
    'GET /api/knowledge/jobs/:id', // services/KnowledgeJobService.ts:227
  ],
}

/** Routes that only read although they are called with POST, and what they are asked with. */
const readingPosts = (selectionToken: string): Record<string, object[]> => ({
  'POST /api/advisor/consult': [{ question: 'Quarzhafen', run_id: id.agenticRun }],
  'POST /api/ai-runtime/resolve-preview': [{ runtime_key: 'canonical_agent.tool_intent_normalizer', user_id: id.user }],
  'POST /api/assets/duplicate-check': [{ filename: 'Quarzhafen.txt', size_bytes: 12, mime: 'text/plain' }],
  'POST /api/automations/:id/preflight': [{}],
  'POST /api/artifacts/:artifactId/chart-export': [{}],
  'POST /api/contacts/export': [{ selection_token: selectionToken, format: 'json' }],
  'POST /api/contacts/merge/preview': [{ target_contact_id: id.contact, source_contact_ids: [id.secondContact] }],
  'POST /api/knowledge/retrieve': [{ query: 'Quarzhafen' }, { query: 'Quarzhafen', consumer_type: 'semantic_search' }],
  'POST /api/prepared-objects/admin/prompt-backfill/dry-run': [{}],
  'POST /api/prepared-objects/admin/prompts/revisions/validate': [{ runtime_key: 'prepared_metadata.light_gate' }],
  'POST /api/runtime/effective/validate': [{ hat_id: id.hat }],
  'POST /api/users/settings/email-gate/lane-c/corpus-preview': [{}],
  'POST /api/users/settings/inbound-email/rules/simulate': [{ rules: {} }],
  'POST /api/system/routing-workbench/dry-run': [{ route_ref: 'GET /api/contacts', element_type: 'email', record_ids: [id.mail] }],
  // Platform-only preHandlers must reject the workspace administrator.
  'POST /api/admin/tenants/bootstrap/preview': [{ name: 'TEST', owner_email: 'test@quarzhafen.invalid' }],
  'POST /api/admin/review-center/capabilities/:reference/preview': [{}],
  'POST /api/processes/recovery/inspect-stale-active-job/dry-run': [{ queue_name: 'test' }],
  'POST /api/processes/recovery/release-expired-lease/dry-run': [{ lane_id: 'email.gate', object_id: id.mail }],
  'POST /api/processes/recovery/inspect-stale-email-lane/dry-run': [{ lane_id: 'email.gate' }],
  'POST /api/processes/recovery/stale-email-processing-leases/dry-run': [{ lane_id: 'email.gate' }],
  'POST /api/processes/recovery/stale-non-text-asset-processing-jobs/dry-run': [{}],
  'POST /api/processes/recovery/expired-object-enrichment-jobs/dry-run': [{}],
  'POST /api/processes/recovery/retry-failed/downstream/dry-run': [{ lane_id: 'email.gate' }],
  'POST /api/system/routing-workbench/records/bulk': [{ elementType: 'email', ids: [id.mail] }, { elementType: 'calendar_event', ids: [id.event] }],
  'POST /api/users/settings/email-gate/lane-a/preview/:emailId': [{}],
  'POST /api/users/settings/email-gate/lane-b/preview/:emailId': [{}],
  'POST /api/users/settings/email-gate/lane-d/preview/:emailId': [{}],
  'POST /api/knowledge-lab/contact/:id/source-preview': [{}],
  'POST /api/knowledge-lab/contact/:id/preview': [{ recipe_type: 'general' }, { recipe_type: 'latest_status' }],
  'POST /api/mail-compose/preview': [{ recipient: 'post@quarzhafen.invalid', intent: 'Antwort' }],
  'POST /api/boards/:boardId/query': [{ query: { scope: { entity_type_key: 'task', board_id: id.board }, filter: null, sort: [] } }],
  'POST /api/objects/types/:typeKey/query': [{ query: { scope: { entity_type_key: 'task', board_id: null }, filter: null, sort: [] } }],
  'POST /api/boards/:id/scopes/preview': [{ scopes: [], type_rule: 'on' }],
  'POST /api/boards/manifest/dry-run': [{ target: { mode: 'existing', board_id: id.board }, manifest: {
    schema: 'board-manifest.v1', board: { key: 'test', name: 'Quarzhafen' }, primary_entity_key: 'test_item',
    entity_types: [{ key: 'test_item', name: 'Item', title_field_key: 'title', config: { entity_kind: 'custom' } }],
    fields: [{ key: 'title', entity_key: 'test_item', name: 'Title', field_type: 'text', scope: 'object', config: { required: true } }],
    scopes: [], relations: [], views: [], formulas: [], templates: [], sync: { source: 'sara.template.test', revision: 'r1' },
  } }],
})

type Answer = { status: number; kinds: Kind[]; body: string; raw: string }
async function call(person: Person, method: string, url: string, body?: object): Promise<Answer> {
  const stop = AbortSignal.timeout(20_000)
  try {
    const response = await app.inject({ method: method as 'GET', url, headers: person.headers, payload: body, signal: stop })
    const raw = response.rawPayload.toString('utf8')
    const reason = response.statusCode === 422 && url.startsWith('/api/mail-compose/')
      ? String(response.json().code) : response.body.slice(0, 160)
    return { status: response.statusCode, kinds: kindsIn(raw), body: reason, raw }
  } catch (error) {
    if (stop.aborted) return { status: 0, kinds: [], body: 'timeout', raw: '' }
    throw error
  }
}

async function each<T>(items: readonly T[], work: (item: T) => Promise<void>) {
  const waiting = [...items]
  await Promise.all(Array.from({ length: 10 }, async () => { for (let item = waiting.shift(); item !== undefined; item = waiting.shift()) await work(item) }))
}

type Result = { answered: number; statuses: Record<string, number>; seen: Kind[]; leaks: string[]; why: string }
const results = new Map<string, Result>()

async function ask(route: string) {
  const [method, url] = route.split(' ') as [string, string]
  const result: Result = { answered: 0, statuses: {}, seen: [], leaks: [], why: '' }
  for (const address of addresses(url)) for (const body of posts[route] ?? [undefined]) {
    const own = await call(anna, method, address, body)
    result.statuses[own.status] = (result.statuses[own.status] ?? 0) + 1
    result.seen = [...new Set([...result.seen, ...own.kinds])]
    if (own.status < 200 || own.status > 299) { if (own.status !== 404 || !result.why) result.why = own.body; continue }
    result.answered++
    const peer = await call(ben, method, address, body)
    expect(peer.status, `${route} did not complete for the second member`).not.toBe(0)
    for (const kind of peer.kinds) result.leaks.push(`${kind} by ${Object.keys(id).find(key => address.includes(id[key]!)) ?? 'the list'}`)
  }
  result.leaks = [...new Set(result.leaks)]
  results.set(route, result)
}

/** Only a platform administrator or the key of a guest opens these: nobody of the workspace gets in. */
const closed = ({ answered, statuses, why }: Result) => !answered && Object.keys(statuses).length > 0 && Object.keys(statuses).every(status => status === '401' || status === '403') &&
  /platform admin|platform operator|READ_MODEL_UNAUTHORIZED|nimmt diesen Schl/iu.test(why)
/** Keep the known read names as a second check even when someone adds a path to the action list. */
const readsByName = /\/(search|query|preview|source-preview|exports?|coverage|summary|dry-run)$|\/preview\/|\/records\/bulk$/u

beforeAll(async () => {
  expect(env.DATABASE_URL).toContain('sara_app')
  anna = await newTenant('TEST member privacy')
  ben = anna.member
  await writeContent(anna)
  // The participant invalidation trigger uses the scoped fixture connections opened by writeContent.
  await admin.query('UPDATE integration_account SET last_delta_sync_at = now() WHERE tenant_id = $1 AND id = $2', [anna.tenantId, id.account])
  await insert('contact_company', { tenant_id: anna.tenantId, contact_id: id.contact, company_id: id.company })
  await admin.query(`INSERT INTO calendar_attendee (calendar_event_id, email)
    SELECT $1, contacts->>'email' FROM contact WHERE tenant_id = $2 AND id = $3`, [id.event, anna.tenantId, id.contact])

  // Keep the linked sender and also a real pending candidate. A known contact is no longer a candidate.
  const candidateAddress = 'new-contact@quarzhafen.invalid'
  await insert('thread_participant', { id: crypto.randomUUID(), thread_id: id.mailThread, email_norm: candidateAddress, role: 'cc' })
  await insert('contact_email_import_candidate', { tenant_id: anna.tenantId, user_id: anna.userId, email_norm: candidateAddress,
    last_email_message_id: id.mail, last_subject: marks.mail, last_snippet: marks.mail })
  // This isolated workspace uses the built-in deterministic preview, without any model or provider.
  await insert('tenant_settings', { tenant_id: anna.tenantId, key: 'ai_runtime', value: { knowledge_generation_enabled: false } })
  await insert('agent_todos', { run_id: id.agenticRun, description: marks.run })
  id.secondContact = (await insert('contact', { tenant_id: anna.tenantId, first_name: 'TEST', last_name: 'Kontakt' })).id
  const source = { text: marks.file }
  id.revision = (await insert('artifact_revision', {
    tenant_id: anna.tenantId, artifact_id: id.artifact, created_by_user_id: anna.userId, revision_number: 1,
    source_schema_version: 1, source_kind: 'user_created', source_manifest: source,
    source_sha256: createHash('sha256').update(JSON.stringify(source)).digest('hex'),
  })).id
  await admin.query('UPDATE artifact_instance SET current_revision_id = $1 WHERE tenant_id = $2 AND id = $3',
    [id.revision, anna.tenantId, id.artifact])
  app = await createServer()
  await app.ready()
  const selection = await app.inject({ method: 'POST', url: '/api/contacts/selections', headers: anna.headers,
    payload: { request_key: crypto.randomUUID(), mode: 'entire_query', query: {} } })
  expect(selection.statusCode).toBe(201)
  expect(selection.json().target_count).toBeGreaterThan(0)
  posts = readingPosts(selection.json().token)
}, 1_800_000)

afterAll(async () => {
  console.log('MEMBER_WITH_FIXTURES ' + JSON.stringify(Object.fromEntries([...results].map(([key, { why: _, ...result }]) => [key, result]))))
  await app?.close()
  await closeDatabase()
  await admin.end()
}, 120_000)

// Keep the original missing-record, unconfigured-provider and pending-page checks before
// the second phase installs those records. The same responses are never positive evidence.
describe('registered read routes before adding dedicated records', () => {
  beforeAll(async () => {
    // Inventory only. Write requests need method-specific payloads and state checks in the actions suite.
    const actions = registered.filter(({ method }) => ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method))
    console.log('MEMBER_ACTION_ROUTES ' + JSON.stringify([...new Set(actions.map(({ method, url }) => `${method} ${url}`))].sort()))
    const routes = [...new Set(registered.map(route => `${route.method} ${route.url}`))].filter(route => route.startsWith('GET ') || route in posts)
    await each(routes, ask)
    // Some answer only after another one has set something up.
    for (const route of routes) if (!results.get(route)!.answered && !closed(results.get(route)!)) await ask(route)
    console.log('REPORT ' + JSON.stringify(Object.fromEntries(results)))
  }, 1_800_000)
  it('gives a member nothing private of another one', () => {
    expect(Object.fromEntries([...results].filter(([, result]) => result.leaks.length).map(([route, result]) => [route, result.leaks]))).toEqual({})
  })

  it('shows the owner his own, so an answer without it means something', () => {
    expect(Object.fromEntries(Object.entries(owners).map(([route, kinds]) => [route, kinds.filter(kind => results.get(route)?.seen.includes(kind))]))).toEqual(owners)
  })

  it('knows every reading route: it answers the owner here, or the reason why not is written down', () => {
    const excepted = Object.values(initialExceptions).flat()
    const reading = [...new Set(registered.map(route => `${route.method} ${route.url}`))].filter(route =>
      route.startsWith('GET ') || route in posts ||
      (route.startsWith('POST ') && (readsByName.test(route) || !actionPosts.has(route.replace(/\/$/u, '')))))
    const open = reading.filter(route => !results.get(route)?.answered && !(results.has(route) && closed(results.get(route)!)))
    console.log('MEMBER_ROUTE_GAPS ' + JSON.stringify({
      uncovered: open.filter(route => !excepted.includes(route)),
      stale: excepted.filter(route => !open.includes(route)),
    }))
    expect(open.filter(route => !excepted.includes(route)).map(route => `${route} ${JSON.stringify(results.get(route)?.statuses ?? 'not called')} ${results.get(route)?.why ?? ''}`)).toEqual([])
    for (const route of [
      'GET /api/users/email-gate/emails/:id/classification',
      'GET /api/users/settings/inbound-email/classification-reasons',
    ]) {
      expect(results.get(route)?.statuses['200'], route).toBeGreaterThan(0)
    }
    // An exception that answers by now, or whose route is gone, has to go.
    expect(excepted.filter(route => !open.includes(route))).toEqual([])
    for (const route of ['GET /api/mail-compose/profile', 'POST /api/mail-compose/preview']) {
      expect(results.get(route)?.statuses, route).toEqual({ 422: 1 })
      expect(results.get(route)?.why, route).toContain('MAIL_COMPOSE_CONTEXT_UNAVAILABLE')
    }
    expect(results.get('GET /api/knowledge/wiki/:objectType/:objectId')?.statuses).toHaveProperty('425')
    for (const route of excepted.filter(route => route.startsWith('GET /api/boards/:boardId/') ||
      route.startsWith('GET /api/objects/records/') || route === 'GET /api/forum/threads/:id/details')) {
      expect(Object.keys(results.get(route)!.statuses), route).toEqual(['404'])
    }
  })
})

type Proof = { owner: number; peer: number; marker?: string; shared?: string }

/** Record the two answers to the very same request, including refusals. Never print a body or signed URL. */
async function prove(route: string, address: string, payload: object | undefined, expected: Proof, reader: Person = ben) {
  const method = route.split(' ')[0]!
  expect(registered.some(entry => `${entry.method} ${entry.url}` === route), route).toBe(true)
  const own = await call(anna, method, address, payload)
  const peer = await call(reader, method, address, payload)
  const marker = expected.marker
  const shared = expected.shared
  const proof = {
    route, owner: own.status, peer: peer.status,
    ownerMarker: marker ? own.raw.includes(marker) : null,
    peerMarker: marker ? peer.raw.includes(marker) : null,
    ownerShared: shared ? own.raw.includes(shared) : null,
    peerShared: shared ? peer.raw.includes(shared) : null,
    peerKinds: peer.kinds,
  }
  const errorCode = (response: Answer) => response.status >= 400
    ? response.raw.match(/"code":"([A-Z_0-9]+)"/u)?.[1] : undefined
  console.log('MEMBER_PROOF ' + JSON.stringify({ ...proof, ownerCode: errorCode(own), peerCode: errorCode(peer) }))
  expect.soft(proof, route).toEqual({
    route, owner: expected.owner, peer: expected.peer, ownerMarker: marker ? true : null,
    peerMarker: marker ? false : null, ownerShared: shared ? true : null, peerShared: shared ? true : null, peerKinds: [],
  })
  if (own.status >= 200 && own.status < 300) {
    const result: Result = results.get(route) ?? { answered: 0, statuses: {}, seen: [], leaks: [], why: '' }
    result.answered++
    result.statuses[own.status] = (result.statuses[own.status] ?? 0) + 1
    result.seen = [...new Set([...result.seen, ...own.kinds])]
    result.leaks.push(...peer.kinds)
    results.set(route, result)
  }
}

async function proveServiceBoundaries() {
  const greeting = '/api/onboarding/preview/greeting'
  await prove(`POST ${greeting}`, greeting,
    { mode: 'foss', locale: 'en', name: 'TEST', model: 'test', requestId: crypto.randomUUID() },
    { owner: 404, peer: 404, shared: 'ONBOARDING_PREVIEW_UNAVAILABLE' })
  for (const route of ['GET /api/mail-compose/profile', 'POST /api/mail-compose/preview']) {
    await prove(route, addresses(route.split(' ')[1]!)[0]!, posts[route]?.[0],
      { owner: 422, peer: 422, shared: 'MAIL_COMPOSE_CONTEXT_UNAVAILABLE' })
  }
  for (const route of Object.keys(posts).filter(key => key.startsWith('POST /api/processes/recovery/'))) {
    await prove(route, route.slice(5), posts[route]![0], { owner: 403, peer: 403, shared: 'platform operator' })
  }
  // With configured test services, a workspace token is refused before parsing any RPC data.
  for (const path of ['/internal/plugin-runner/v1/brokers/storage/query', '/internal/knowledge/v1/search']) {
    await prove(`POST ${path}`, path, {}, { owner: 404, peer: 404 })
  }
  await prove('POST /api/settings/presentation-templates/:key/preview', '/api/settings/presentation-templates/business/preview',
    {}, { owner: 200, peer: 403, marker: '%PDF-' })
}

async function proveMail() {
  // A fresh cached summary needs neither an external model nor a network request.
  await admin.query(`UPDATE email_message SET flags = coalesce(flags, '{}'::jsonb) ||
    jsonb_build_object('mail_content_preview', jsonb_build_object('source','summary',
      'source_hash',md5(coalesce(nullif(body_clean_text,''),body_text,'') || chr(10) || coalesce(subject,''))))
    WHERE tenant_id = $1 AND id = $2`, [anna.tenantId, id.mail])
  await prove('POST /api/users/email-gate/emails/:id/summary', `/api/users/email-gate/emails/${id.mail}/summary`,
    { request_id: crypto.randomUUID() }, { owner: 200, peer: 404, marker: marks.mail })
  // The deterministic sender decision returns the owner's policy reason without invoking Step B.
  await insert('email_sender_policy', { tenant_id: anna.tenantId, user_id: anna.userId, sender_email_norm: 'post@quarzhafen.invalid',
    action: 'deny', source: 'manual', created_by: anna.userId, reason: marks.mail, is_active: true })
  await prove('POST /api/users/settings/email-triage/preview/:emailId/step-b-once',
    `/api/users/settings/email-triage/preview/${id.mail}/step-b-once`, {}, { owner: 200, peer: 404, marker: marks.mail })
}

/** Only local records and a local diff are read. The synthetic credential row contains no key. */
async function proveConnector() {
  const tenant_id = anna.tenantId
  const locator = await insert('tenant_api_keys', { tenant_id, provider: 'test', provider_type: 'test', provider_name: 'test',
    key_encrypted: '', key_iv: '', key_salt: '', key_tag: '' })
  const connection = await insert('uconnector_connection', {
    tenant_id, canonical_account_id: id.account, display_name: 'TEST', base_url: 'https://test.invalid',
    auth_mode: 'bearer', credential_api_key_id: locator.id, auth_state: 'verified', status: 'connected',
    reads_enabled: true, writes_enabled: true, writes_enabled_by: anna.userId, writes_enabled_at: new Date(),
  })
  const resource = { tenant_id, connection_id: connection.id, resource_key: 'cases' }
  const operation: UconnectorResourceOperation = { method: 'PATCH', path: '/cases/{id}', summary: 'Update case' }
  const now = new Date().toISOString()
  operation.effect_assessment = {
    schema: 'sara.uconnector.operation_effect.v1', id: crypto.randomUUID(), effects: ['change'],
    operation_fingerprint: operationEffectFingerprint(operation), explanation: 'TEST', evidence_quotes: ['Update case'],
    source_url: null, source_retrieved_at: null, classified_at: now, provider: 'fixture', model: 'fixture',
    authorization: { enabled: true, revision: 1, enabled_at: now, enabled_by: anna.userId },
  }
  const definition = await insert('uconnector_resource', { ...resource, display_name: 'Cases', source_type: 'manual',
    operations_json: JSON.stringify([operation]) })
  const activation = await insert('uconnector_resource_activation', { ...resource, resource_id: definition.id,
    object_type: 'case', external_id_path: 'id' })
  await insert('uconnector_operation_binding', { tenant_id, activation_id: activation.id, operation_role: 'update',
    method: operation.method, path_template: operation.path })
  const record = await insert('uconnector_record', { ...resource, activation_id: activation.id, external_id: 'sample',
    payload_hash: createHash('sha256').update(marks.run).digest('hex'), payload_json: { title: marks.run } })
  const pattern = 'POST /api/uconnector/connections/:id/resources/:resourceKey'
  const path = `/api/uconnector/connections/${connection.id}/resources/cases`
  const expected = { owner: 200, peer: 404, marker: marks.run }
  await prove(pattern + '/query', path + '/query', {}, expected)
  await prove(pattern + '/operations/:operationRole/preview', path + '/operations/update/preview',
    { record_id: record.id, payload_json: { title: 'TEST' } }, expected)
}

async function proveWiki() {
  const { tenantId, userId } = anna
  const objectRefId = id.userRef!
  const subject = { object_type: 'user' as const, object_id: userId, object_ref_id: objectRefId, display_name: marks.knowledge }
  const language = 'en'
  const fingerprint = createHash('sha256').update(objectRefId).digest('hex')
  const content = renderObjectWikiContent({
    vocabulary: userWikiProjection, validation: null, now: new Date(), fingerprint,
    input: { schema: 'sara.object-wiki-input.v1', subject, language, family_schema: userWikiProjection.content_schema,
      units: [], omitted: [], context_limitations: [], participation: null, unit_set_hash: fingerprint,
      assessment_ids: [], heads: [], contradiction_groups: [] },
    generation: { state: 'deterministic', reason: 'WORKLOAD_DISABLED', model: null, prompt_version: null },
  })
  await runWithDatabaseTenantContext({ tenantId, userId, tenantRole: 'admin', isPlatformAdmin: false }, async () => {
    const store = new KyselyObjectWikiProjectionPersistence(new KyselyAtomicUnitProjectionPersistence(
      getDatabase() as unknown as Kysely<AtomicUnitProjectionDatabase>, new AtomicUnitProjectionPayloadAdapter()))
    const result = await store.commit({
      tenantId, objectRefId, objectType: 'user', objectId: userId, userId, language, content, fingerprint,
      headKeyHash: computeObjectWikiHeadKeyHash({ tenantId, workspaceKey: OBJECT_WIKI_WORKSPACE_KEY, objectRefId, language }),
      unitSetHash: fingerprint, decision: { id: crypto.randomUUID(), revision: fingerprint }, units: [], unitSections: new Map(),
      sensitivity: 'internal', labelRegistryVersion: '1', sourceAdmissionEpoch: await store.beginSourceAdmissionCertification(tenantId),
      sourceAdmissionManifest: { sourceObjectRefIds: [objectRefId], sourceAccountIds: [], externalContainerIds: [],
        chatMessageIds: [], emailMessageIds: [], emailThreadIds: [], emailAttachmentIds: [] },
    })
    expect(result.status).toBe('committed')
  })
  await prove('GET /api/knowledge/wiki/:objectType/:objectId', `/api/knowledge/wiki/user/${userId}?language=en`,
    undefined, { owner: 200, peer: 404, marker: marks.knowledge })
}

/** A Board membership includes a record. Its private title still belongs to the owner. */
async function proveBoards() {
  const tenant = { tenant_id: anna.tenantId }
  const type = await insert('entity_type_definition', { ...tenant, key: 'privacy_case', name_singular: 'Case',
    name_plural: 'Cases', entity_kind: 'custom', backing_type: 'generic_record' })
  const field = { ...tenant, entity_type_id: type.id, scope: 'object' }
  const title = await insert('entity_field_definition', { ...field, key: 'title', name: 'Title', field_type: 'text', is_required: true })
  const relation = await insert('entity_field_definition', { ...field, key: 'link', name: 'Link', field_type: 'relation', sort_order: 1 })
  await admin.query('UPDATE entity_type_definition SET title_field_id = $1 WHERE tenant_id = $2 AND id = $3',
    [title.id, anna.tenantId, type.id])
  const board = await insert('task_board', { ...tenant, name: 'TEST Cases', owner_type: 'none', primary_entity_type_id: type.id })
  const base = { ...tenant, entity_type_id: type.id, created_by_type: 'user', created_by_id: anna.userId }
  const personal = await insert('custom_entity_record', { ...base, title: marks.record })
  const shared = await insert('custom_entity_record', { ...base, title: 'TEST Shared case' })
  const visibility = await admin.query(
    `UPDATE object_ref SET visibility_scope = 'private', owner_user_id = $1
     WHERE tenant_id = $2 AND object_type = 'custom_entity_record' AND object_id = $3`,
    [anna.userId, anna.tenantId, personal.id])
  expect(visibility.rowCount).toBe(1)
  for (const record of [personal, shared]) {
    await insert('task_comment', { ...tenant, custom_record_id: record.id, author_user_profile_id: anna.userId,
      body: record.id === personal.id ? marks.comment : 'TEST Shared comment' })
    await insert('asset_entity_links', { asset_id: id.asset, entity_type: 'custom_entity_record', entity_id: record.id })
  }

  const both = { owner: 200, peer: 200 }
  const privateSource = { owner: 200, peer: 404 }
  const query = (board_id: string | null) => ({ query: { scope: { entity_type_key: type.key, board_id }, filter: null, sort: [] } })
  await prove('POST /api/boards/:boardId/query', `/api/boards/${board.id}/query`, query(board.id),
    { ...both, marker: marks.record, shared: shared.title })
  await prove('POST /api/objects/types/:typeKey/query', `/api/objects/types/${type.key}/query`, query(null),
    { ...both, marker: marks.record, shared: shared.title })

  // A shared task gives the relation picker a live source-independent label, and the view a card.
  const task = await insert('task', { ...tenant, hat_id: anna.hatId, board_id: id.board, title: 'TEST Quartzlink', status: 'todo' })
  const ref = (await admin.query(`INSERT INTO object_ref (tenant_id, object_type, object_id, source_kind, source_hash)
    VALUES ($1, 'task', $2, 'system_created', $3)
    ON CONFLICT (tenant_id, object_type, object_id) DO UPDATE SET object_id = excluded.object_id RETURNING id`,
    [anna.tenantId, task.id, createHash('sha256').update(task.id).digest('hex')])).rows[0]
  const member = await insert('board_membership', { ...tenant, board_id: id.board, object_ref_id: ref.id })
  await insert('board_membership_origin', { ...tenant, board_id: id.board, membership_id: member.id,
    origin_kind: 'explicit', origin_key: 'explicit', effect: 'include' })
  const view = await admin.query<{ id: string }>(
    `SELECT id FROM board_view WHERE tenant_id = $1 AND board_id = $2 AND key = 'legacy-kanban'`,
    [anna.tenantId, id.board])
  await prove('GET /api/boards/:boardId/views/:viewId/positions', `/api/boards/${id.board}/views/${view.rows[0]!.id}/positions`,
    undefined, { ...both, shared: member.id })
  await prove('POST /api/boards/:id/scopes/preview', `/api/boards/${board.id}/scopes/preview`,
    { scopes: [], type_rule: 'on' }, { ...both, shared: '"keep":"2"' })
  await prove('POST /api/boards/manifest/dry-run', '/api/boards/manifest/dry-run',
    posts['POST /api/boards/manifest/dry-run']![0]!, { ...both, shared: id.board })
  for (const [pattern, prefix] of [
    ['GET /api/boards/:boardId/records/:recordId', `/api/boards/${board.id}/records`],
    ['GET /api/objects/records/:recordId', '/api/objects/records'],
  ] as const) {
    const mine = `${prefix}/${personal.id}`, common = `${prefix}/${shared.id}`
    await prove(pattern, mine, undefined, { ...privateSource, marker: marks.record })
    await prove(pattern, common, undefined, { ...both, shared: shared.title })
    await prove(`${pattern}/comments`, `${mine}/comments`, undefined, { ...privateSource, marker: marks.comment })
    await prove(`${pattern}/comments`, `${common}/comments`, undefined, { ...both, shared: 'TEST Shared comment' })
    await prove(`${pattern}/assets`, `${mine}/assets`, undefined, { ...privateSource, marker: marks.file })
    await prove(`${pattern}/assets`, `${common}/assets`, undefined, { ...both, marker: marks.file })
    const targets = `${pattern}/relations/:fieldId/targets`, suffix = `/relations/${relation.id}/targets?q=Quartzlink`
    await prove(targets, mine + suffix, undefined, { ...privateSource, marker: task.title })
    await prove(targets, common + suffix, undefined, { ...both, shared: task.title })
  }
}

async function proveContactReads() {
  const tenant_id = anna.tenantId
  const bytes = Buffer.from(`First Name,Last Name\r\nQuarzhafen,${marks.file}\r\n`)
  const job = await insert('contact_candidate_import_job', {
    tenant_id, actor_id: anna.userId, filename: 'contacts.csv', format: 'csv', content_bytes: bytes,
    content_sha256: createHash('sha256').update(bytes).digest('hex'), total_count: 1,
  })
  await prove('POST /api/contacts/import/jobs/:id/preview', `/api/contacts/import/jobs/${job.id}/preview`, {},
    { owner: 200, peer: 404, marker: marks.file })

  const message = (await admin.query('SELECT sent_at FROM email_message WHERE tenant_id = $1 AND id = $2', [tenant_id, id.mail])).rows[0]
  const at = message.sent_at.toISOString()
  // The lists return no text from mail. Its exact time is the private value, distinct from the contact.
  for (const [collection, key] of [['contacts', 'contact'], ['companies', 'company']] as const) {
    const list = `/api/${collection}/list-mail`
    const field = key === 'contact' ? 'last_contact_at' : 'last_email_at'
    await prove(`GET ${list}`, `${list}?${key}_id=${id[key]}`, undefined, { owner: 200, peer: 200, marker: `"${field}":"${at}"` })
    await prove(`GET /api/${collection}/:id/communication`, `/api/${collection}/${id[key]}/communication?section=messages&perspective=personal`,
      undefined, { owner: 200, peer: 200, marker: marks.mail })
  }

  await prove('POST /api/contacts/export', '/api/contacts/export', posts['POST /api/contacts/export']![0],
    { owner: 200, peer: 400, marker: 'Quarzhafen' })
  await prove('POST /api/contacts/merge/preview', '/api/contacts/merge/preview', posts['POST /api/contacts/merge/preview']![0],
    { owner: 200, peer: 200, shared: 'Quarzhafen' })
  await prove('GET /api/hats/injection', `/api/hats/injection?tenant_id=${tenant_id}&hatId=${id.hat}`, undefined,
    { owner: 200, peer: 200, shared: id.hat })
  const forum = await insert('forum_thread', { tenant_id, scope_type: 'global', author_type: 'user',
    author_id: anna.userId, title: 'Quarzhafen Forum', content: 'Shared discussion' })
  await prove('GET /api/forum/threads/:id/details', `/api/forum/threads/${forum.id}/details?tenant_id=${tenant_id}`, undefined,
    { owner: 200, peer: 200, shared: 'Quarzhafen Forum' })

  // The Labs preHandler restricts access to admins. Also test a colleague who can enter
  // the Lab and read the shared contact but has no right to the owner's calendar.
  const colleague = await newPerson(tenant_id, 'TEST administrator', 'admin')
  for (const recipe_type of ['general', 'latest_status']) {
    const route = 'POST /api/knowledge-lab/contact/:id/preview'
    const address = `/api/knowledge-lab/contact/${id.contact}/preview`
    await prove(route, address, { recipe_type }, { owner: 200, peer: 403, marker: marks.event })
    await prove(route, address, { recipe_type }, { owner: 200, peer: 200, marker: marks.event }, colleague)
  }
}

async function proveToday() {
  const tenant_id = anna.tenantId
  const now = new Date()
  const page = emptyTodayPage(now)
  page.atHand.recent.push({ id: `email_message:${id.mail}`, kind: 'email', title: marks.mail, detail: '', when: now.toISOString() })
  await admin.query(`INSERT INTO lagebild_section (tenant_id, user_id, section, as_of, state, stale_since, payload)
    VALUES ($1, $2, 'today', $3, 'ready', null, $4)
    ON CONFLICT (tenant_id, user_id, section) DO UPDATE SET
    as_of = excluded.as_of, state = 'ready', stale_since = null, payload = excluded.payload`,
    [tenant_id, anna.userId, now, { today: { page } }])
  await prove('GET /api/today/parts', `/api/today/parts?include_tests=true&part=recent&offset=0&edition=${encodeURIComponent(now.toISOString())}`,
    undefined, { owner: 200, peer: 200, marker: marks.mail })
}

async function proveRuntimeRoutes() {
  const tenant_id = anna.tenantId
  const restricted = { owner: 200, peer: 403 }
  const references = getReviewCenterReferenceCodec()
  const capabilityRef = references.encode({ tenantId: tenant_id, kind: 'capability', values: ['workspace.read', '2.0.0'] })
  await prove('POST /api/admin/tenants/bootstrap/preview', '/api/admin/tenants/bootstrap/preview',
    { name: 'TEST', owner_email: 'test@quarzhafen.invalid' }, { owner: 403, peer: 403 })
  await prove('POST /api/admin/review-center/capabilities/:reference/preview',
    `/api/admin/review-center/capabilities/${capabilityRef}/preview`, { kind: 'emergency_disable' }, { owner: 403, peer: 403 })

  // Backfill returns object identifiers and policy state, not the source text.
  await prove('POST /api/prepared-objects/admin/prompt-backfill/dry-run', '/api/prepared-objects/admin/prompt-backfill/dry-run',
    { user_scoped: true }, { ...restricted, marker: id.email_messageRef })
  await prove('POST /api/system/routing-workbench/dry-run', '/api/system/routing-workbench/dry-run',
    { route_ref: 'GET /api/contacts', element_type: 'email', record_ids: [id.mail] }, { ...restricted, marker: marks.mail })

  // The prompt and capabilities are workspace configuration. Only the tool registry also returns a saved run snapshot.
  const runtime = '/api/system/agent-runtime'
  const prompt = 'zqruntimeprompt'
  const capabilityKey = 'zqruntimecapability'
  await admin.query('UPDATE agent SET prompt_fragment = $1, capabilities = $2 WHERE tenant_id = $3 AND id = $4',
    [prompt, { allowed: [capabilityKey] }, tenant_id, id.agent])
  await admin.query('UPDATE agent_session_run SET tool_scope_snapshot_json = $1 WHERE tenant_id = $2 AND id = $3',
    [{ tools: [], description: marks.run, run_principal: { user_id: anna.userId } }, tenant_id, id.taskRun])
  for (const [path, marker] of [['prompt-preview', prompt], ['tools', 'workspace_read'],
    ['tool-registry', marks.run], ['capabilities', capabilityKey]] as const) {
    await prove(`GET ${runtime}/${path}`, `${runtime}/${path}?sessionId=${id.taskSession}`, undefined, { ...restricted, marker })
  }
}

async function proveReview() {
  const tenant_id = anna.tenantId
  const restricted = { owner: 200, peer: 403 }
  const references = getReviewCenterReferenceCodec()
  // An AU3 review without an observation form returns its title in the incompatible selection.
  const hash = createHash('sha256').update(crypto.randomUUID()).digest('hex')
  const batch = await insert('review_batch', {
    id: crypto.randomUUID(), tenant_id, source_kind: 'au3', packet_source_ref: 'test-packet',
    reviewer_packet_source_ref: 'test-reviewer', policy_source_ref: 'test-policy', packet_hash: hash,
    reviewer_packet_hash: hash, source_snapshot_hash: hash, policy_hash: hash, policy_version: '1', schema_version: '1',
  })
  const item = await insert('review_item', {
    id: crypto.randomUUID(), tenant_id, batch_id: batch.id, source_item_ref: 'test-item', source_ref: 'test-source',
    source_hash: hash, lane: 'au3', schema_version: '1', review_type: 'test', title: marks.knowledge,
    source_label: 'TEST', review_reason: 'TEST', risk: 'low', owner_user_id: anna.userId,
  })
  await prove('POST /api/review-center/bulk/preview', '/api/review-center/bulk/preview',
    { itemIds: [item.id], decision: 'correct_as_shown' }, { ...restricted, marker: marks.knowledge })

  // The signed reference points to the existing current decision about the private chat.
  await admin.query(`INSERT INTO prepared_object_metadata (tenant_id, object_ref_id, object_type, object_id, source_hash, title)
    SELECT tenant_id, id, object_type, object_id, source_hash, $3 FROM object_ref WHERE tenant_id = $1 AND id = $2
    ON CONFLICT (tenant_id, object_ref_id) DO UPDATE SET title = EXCLUDED.title`, [tenant_id, id.chatRef, marks.chat])
  await insert('atomic_unit_au7_governance_decision', {
    tenant_id, consumer_id: 'object-wiki', object_family: 'chat_thread', profile_id: 'object_wiki.v1',
    label_key: 'chat.confirmed_decision', source_class: 'user_confirmed',
    capability_id: 'semantics.wiki.edit', capability_version: '1.0.0', stage: 'canary', enabled: true,
    decision_revision: 'test', evidence_hash: hash, allowed_operations: ['governed_update'], decided_by: 'operator',
  })
  const targetReference = references.encode({ tenantId: tenant_id, kind: 'atomic_target', values: ['unit', id.unit] })
  await prove('POST /api/review-center/atomic-units/actions/preview', '/api/review-center/atomic-units/actions/preview',
    { action: 'retract', targetReference }, { ...restricted, marker: marks.chat })
}

async function proveSideEffects() {
  const tenant_id = anna.tenantId
  // This route evaluates caller-supplied intent in dry-run mode. The evaluation flag comes only from the stored side-effect level.
  const capability = await insert('capabilities', {
    tenant_id, slug: 'test-side-effect', name: 'TEST', description: 'TEST', capability_type: 'workflow',
    created_by_principal_type: 'human', created_by_principal_id: anna.userId,
  })
  const version = await insert('capability_versions', {
    tenant_id, capability_id: capability.id, version: 1, status: 'promotion_candidate',
    runtime_type: 'ts_core_tool', artifact_type: 'typescript_tool', required_tools: ['coreengine_execute_intent'],
    risk_level: 'high', side_effect_level: 'legal', autonomy_level: 'manual_only',
    execution_policy: { coreengine_required_for_side_effects: true },
  })
  await admin.query('UPDATE capabilities SET current_version_id = $1 WHERE tenant_id = $2 AND id = $3',
    [version.id, tenant_id, capability.id])
  await prove('POST /api/capabilities/:id/side-effects/preview', `/api/capabilities/${capability.id}/side-effects/preview`, {
    capability_version_id: version.id, hat_id: anna.hatId,
    intent: { intent: 'tasks.update', payload: { task_id: id.task, title: 'TEST', target_refs: [{ type: 'task', id: id.task }] } },
    rollback_metadata: { inverse_intent: 'tasks.update' }, verification_metadata: { check: 'task.title' },
  }, { owner: 201, peer: 403, marker: 'manual_only_side_effect_level' })
}

async function proveResearch() {
  const tenant_id = anna.tenantId
  const restricted = { owner: 200, peer: 403 }
  const hash = createHash('sha256').update(crypto.randomUUID()).digest('hex')
  // Use the canonical Markdown reuse path. No blob store, PDF renderer or external service.
  const report = 'TEST ' + marks.run
  const title = 'Evidence Research: ' + report
  const asset = await insert('assets', { tenant_id, owner_id: anna.userId, original_filename: 'test.md',
    title, mime: 'text/markdown', current_version: 1, status: 'ready' })
  const file = await insert('asset_versions', { asset_id: asset.id, version_number: 1, storage_path: `test/${asset.id}`,
    filename: 'test.md', mime: 'text/markdown', created_by: anna.userId, checksum: createHash('sha256').update(report).digest('hex') })
  await insert('notes', { tenant_id, owner_id: anna.userId, title, current_asset_id: asset.id, current_asset_version_id: file.id })
  await admin.query('UPDATE evidence_research_run SET question = $1, report_markdown = $1 WHERE tenant_id = $2 AND id = $3',
    [report, tenant_id, id.researchRun])
  await prove('POST /api/evidence-research/runs/:id/exports', `/api/evidence-research/runs/${id.researchRun}/exports`,
    { formats: ['markdown'] }, { ...restricted, marker: marks.run })

  // Only the isolated runner has this queue. A completed plan with the existing goal needs no new research.
  await admin.query('UPDATE workplanner_run SET plan_version = $1, parent_broker_run_id = $2 WHERE tenant_id = $3 AND id = $4',
    ['sara.workplanner.plan.v2', id.brokerRun, tenant_id, id.planRun])
  const coverage = await insert('evidence_research_run', {
    tenant_id, user_id: anna.userId, idempotency_key: crypto.randomUUID(), question: marks.run, status: 'completed',
    execution_strategy: 'workplanner_v2', workplanner_run_id: id.planRun, tool_broker_run_id: id.brokerRun,
    coverage_goal: 'sufficient', input_json: { _creation_fingerprint: hash },
    result_json: { schema: 'sara.evidence-research.final-pack.v2' },
  })
  await prove('POST /api/evidence-research/runs/:id/coverage', `/api/evidence-research/runs/${coverage.id}/coverage`,
    { coverage_goal: 'sufficient' }, { ...restricted, marker: marks.run })
}

it('checks service, platform and provider boundaries with both workspace roles', proveServiceBoundaries)
it('reads a private document revision only as the owner', async () => {
  await prove('GET /api/artifacts/:ref', `/api/artifacts/${id.revision}`, undefined, { owner: 200, peer: 404, marker: marks.file })
})
it('reads a stored personal wiki page only as its subject', proveWiki)
it('separates private connector records and local operation previews', proveConnector)
it('keeps records private while retaining shared Board and object reads', proveBoards)
it('shares contacts and forum threads while keeping personal communication private', proveContactReads)
it('keeps the existing summary and triage policy with the mailbox owner', proveMail)
it('serves the saved Today section only to its reader', proveToday)
it('applies workspace roles to runtime and routing previews', proveRuntimeRoutes)
it('binds bulk and atomic review previews to the administrator', proveReview)
it('evaluates a saved side-effect policy for the administrator', proveSideEffects)
it('keeps research coverage and exports with the researcher', proveResearch)
