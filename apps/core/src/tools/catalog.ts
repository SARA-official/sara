import { z } from 'zod'
import { coreEngine } from '../coreengine'
import { getDatabase } from '../config/database'
import { env } from '../config/env'
import { getDatabaseTenantContext } from '../services/DatabaseTenantContext'
import { preparedWorkspaceService } from '../services/PreparedWorkspaceService'
import { isTenantAllowedByCanary } from '../heartbeat/rollout'
import {
  getCanonicalAgentToolAliases,
  listCanonicalAgentToolRegistryEntries,
  type CanonicalAgentToolRegistryEntry,
} from '../ai-employees/canonical/tools/registry'
import type { ToolDef } from './types'

const emptyHandler: ToolDef['handler'] = async () => ({
  ok: true,
  note: 'Tool is registered for deterministic routing and discovery.',
})

const taskStatusSchema = z.enum([
  'backlog',
  'todo',
  'in_progress',
  'review',
  'done',
  'cancelled',
  'blocked',
])

function canonicalAgentToolCategory(entry: CanonicalAgentToolRegistryEntry): string {
  if (entry.name === 'get_my_capabilities') return 'core'
  if (entry.name.startsWith('connected_') || entry.name === 'source_summary_create' ||
      entry.name.startsWith('uconnector_')) {
    return 'connectors'
  }
  if (entry.name.startsWith('crm_')) return 'crm'
  if (entry.name.startsWith('email_')) return 'email'
  if (entry.name.startsWith('calendar_')) return 'calendar'
  if (entry.name.startsWith('asset_') || entry.name === 'document_place') return 'assets'
  if (entry.name.startsWith('prepared_')) return 'prepared_context'
  if (entry.name.startsWith('initiative_')) return 'initiatives'
  if (entry.name.startsWith('task_result_')) return 'tasks'
  if (entry.name.startsWith('system_') || entry.name === 'person_question_ask') return 'tasks'
  if (entry.name.startsWith('task_')) return 'tasks'
  if (entry.name.startsWith('chat_')) return 'chat'
  if (entry.name.startsWith('chore_') || entry.name === 'employee_hidden_work_create') return 'chores'
  if (entry.name.startsWith('web_')) return 'web'
  return 'canonical_agent'
}

function canonicalAgentToolKeywords(entry: CanonicalAgentToolRegistryEntry): string[] {
  return [
    entry.name.replaceAll('_', ' '),
    entry.name,
    ...entry.aliases,
    ...(entry.coreEngineIntent ? [entry.coreEngineIntent] : []),
  ]
}

function canonicalAgentToolDef(entry: CanonicalAgentToolRegistryEntry): ToolDef {
  return {
    tool_key: entry.name,
    display_name: entry.name
      .replaceAll('_', ' ')
      .replace(/\b\w/g, (letter) => letter.toUpperCase()),
    description: entry.description,
    category: canonicalAgentToolCategory(entry),
    tier: entry.handlerKind === 'runtime_meta' ? 'tier1' : 'tier2',
    risk: entry.metadata.side_effects ? 'mutation' : 'read_only',
    intent_family: entry.coreEngineIntent ?? entry.name,
    keywords: canonicalAgentToolKeywords(entry),
    negative_keywords: [],
    requires: {
      source: ['canonical_agent_code_registry'],
      scopes: entry.scopes,
      handler_kind: [entry.handlerKind],
      ...(entry.aliases.length > 0 ? { aliases: entry.aliases } : {}),
      ...(entry.coreEngineIntent ? { coreengine_intent: [entry.coreEngineIntent] } : {}),
    },
    schema: entry.schema,
    handler: emptyHandler,
  }
}

const CANONICAL_AGENT_CATALOG_TOOL_DEFS =
  listCanonicalAgentToolRegistryEntries().map(canonicalAgentToolDef)
const CANONICAL_AGENT_ALIAS_KEYS = getCanonicalAgentToolAliases()

function mergeToolDefs(tools: ToolDef[]): ToolDef[] {
  const merged: ToolDef[] = []
  const seen = new Set<string>()
  for (const tool of tools) {
    if (CANONICAL_AGENT_ALIAS_KEYS.has(tool.tool_key)) {
      continue
    }
    if (seen.has(tool.tool_key)) {
      continue
    }
    seen.add(tool.tool_key)
    merged.push(tool)
  }
  return merged
}

const LEGACY_TOOL_DEFS: ToolDef[] = [
  {
    tool_key: 'get_my_capabilities',
    display_name: 'Get My Capabilities',
    description: 'Return the effective capability and policy snapshot for the active principal.',
    category: 'core',
    tier: 'tier1',
    risk: 'read_only',
    intent_family: 'capabilities.read',
    keywords: ['capabilities', 'permissions', 'what can i do', 'rechte', 'fähigkeiten'],
    negative_keywords: ['delete all', 'remove all'],
    schema: z.object({}).strict(),
    handler: emptyHandler,
  },
  {
    tool_key: 'search_tools',
    display_name: 'Search Tools',
    description:
      'Search the tool directory to discover capabilities not injected in the current turn.',
    category: 'core',
    tier: 'tier1',
    risk: 'read_only',
    intent_family: 'tools.search',
    keywords: ['search tools', 'find tool', 'lookup tool', 'tool list', 'werkzeuge'],
    negative_keywords: ['run', 'execute'],
    schema: z
      .object({
        query: z.string().min(1),
        categories: z.array(z.string().min(1)).optional(),
        limit: z.number().int().min(1).max(20).optional(),
      })
      .strict(),
    handler: emptyHandler,
  },
  {
    tool_key: 'describe_tool',
    display_name: 'Describe Tool',
    description: 'Return full schema, prerequisites, and effective allow/deny status for one tool.',
    category: 'core',
    tier: 'tier1',
    risk: 'read_only',
    intent_family: 'tools.describe',
    keywords: ['describe tool', 'tool schema', 'tool details', 'werkzeug details'],
    negative_keywords: ['execute now'],
    schema: z
      .object({
        tool_key: z.string().min(1),
      })
      .strict(),
    handler: emptyHandler,
  },
  {
    tool_key: 'web_search',
    display_name: 'Web Search',
    description:
      'Run external web/news lookup through configured search providers for grounded research.',
    category: 'web',
    tier: 'tier2',
    risk: 'read_only',
    intent_family: 'web.search',
    keywords: [
      'web search',
      'news',
      'headlines',
      'latest updates',
      'look up online',
      'internet search',
    ],
    negative_keywords: ['delete', 'update', 'create', 'send'],
    schema: z
      .object({
        query: z.string().min(1),
      })
      .strict(),
    handler: emptyHandler,
  },
  {
    tool_key: 'hat_get_context_pack',
    display_name: 'Hat Get Context Pack',
    description: 'Load compact hat context pack for onboarding/research workflows.',
    category: 'hat',
    tier: 'tier1',
    risk: 'read_only',
    intent_family: 'hat.get_context_pack',
    keywords: ['hat context', 'hat onboarding', 'context pack', 'mandate'],
    negative_keywords: ['delete', 'update'],
    schema: z
      .object({
        hat_id: z.string().uuid(),
        mode: z.enum(['runtime', 'debug']).optional(),
        limit_tasks: z.number().int().min(1).max(100).optional(),
      })
      .strict(),
    handler: emptyHandler,
  },
  {
    tool_key: 'hat.context_bundle.read',
    display_name: 'Read Hat Context Bundle',
    description: 'Read the current hat context bundle for task planning and execution.',
    category: 'hat',
    tier: 'tier1',
    risk: 'read_only',
    intent_family: 'hat.context_bundle.read',
    keywords: ['hat context bundle', 'read hat context', 'hat bundle'],
    negative_keywords: ['delete', 'update'],
    schema: z
      .object({
        hat_id: z.string().uuid(),
        mode: z.enum(['runtime', 'debug']).optional(),
        limit_tasks: z.number().int().min(1).max(100).optional(),
      })
      .strict(),
    handler: emptyHandler,
  },
  {
    tool_key: 'research_seed_queries_generate',
    display_name: 'Research Seed Queries',
    description: 'Generate deterministic onboarding research query set from hat context.',
    category: 'research',
    tier: 'tier2',
    risk: 'read_only',
    intent_family: 'research.seed_queries_generate',
    keywords: ['seed queries', 'research plan', 'onboarding research'],
    negative_keywords: ['delete', 'send'],
    schema: z
      .object({
        hat_id: z.string().uuid(),
      })
      .strict(),
    handler: emptyHandler,
  },
  {
    tool_key: 'hat_onboarding_research_run',
    display_name: 'Hat Onboarding Research Run',
    description:
      'Run full hat onboarding research (web + linkedin + normalization + summary + persistence).',
    category: 'research',
    tier: 'tier2',
    risk: 'mutation',
    intent_family: 'hat.onboarding_research_run',
    keywords: ['hat onboarding research', 'company research', 'competitor research'],
    negative_keywords: ['delete all'],
    schema: z
      .object({
        hat_id: z.string().uuid(),
        max_web_results: z.number().int().min(1).max(20).optional(),
        max_pages: z.number().int().min(1).max(20).optional(),
        max_chars: z.number().int().min(500).max(20000).optional(),
      })
      .strict(),
    handler: emptyHandler,
  },
  {
    tool_key: 'hat_onboarding_stage_run',
    display_name: 'Hat Onboarding Stage Run',
    description:
      'Run one transparent onboarding stage and persist stage artifact for this workflow run.',
    category: 'research',
    tier: 'tier2',
    risk: 'read_only',
    intent_family: 'hat.onboarding_research_stage',
    keywords: ['hat onboarding stage', 'research stage', 'transparent stage'],
    negative_keywords: ['delete all'],
    schema: z
      .object({
        hat_id: z.string().uuid(),
        stage: z.enum([
          'context',
          'seed_queries',
          'web_search',
          'extract_pages',
          'extract_linkedin',
          'extract_linkedin_playwright',
          'sent_incoming_map',
          'language_keyword_extract',
          'hat_initiative_task_hints',
          'contact_candidate_generate',
          'association_upsert',
          'normalize_evidence',
          'summarize',
        ]),
        max_web_results: z.number().int().min(1).max(20).optional(),
        max_pages: z.number().int().min(1).max(20).optional(),
        max_chars: z.number().int().min(500).max(20000).optional(),
      })
      .strict(),
    handler: emptyHandler,
  },
  {
    tool_key: 'hat_onboarding_persist_report',
    display_name: 'Hat Onboarding Persist Report',
    description: 'Persist final onboarding report/evidence from stage artifacts.',
    category: 'research',
    tier: 'tier2',
    risk: 'mutation',
    intent_family: 'hat.onboarding_research_persist',
    keywords: ['persist onboarding report', 'store research report'],
    negative_keywords: ['delete all'],
    schema: z
      .object({
        hat_id: z.string().uuid(),
      })
      .strict(),
    handler: emptyHandler,
  },
  {
    tool_key: 'web_page_extract',
    display_name: 'Web Page Extract',
    description: 'Fetch and extract key text/title snippets from public pages.',
    category: 'web',
    tier: 'tier2',
    risk: 'read_only',
    intent_family: 'web.page_extract',
    keywords: ['extract webpage', 'crawl page', 'page content'],
    negative_keywords: ['login', 'private'],
    schema: z
      .object({
        urls: z.array(z.string().url()).min(1).max(30),
        max_chars: z.number().int().min(500).max(20000).optional(),
      })
      .strict(),
    handler: emptyHandler,
  },
  {
    tool_key: 'linkedin_profile_extract_public',
    display_name: 'LinkedIn Public Extract',
    description: 'Extract profile hints from public LinkedIn URLs (no login/session).',
    category: 'web',
    tier: 'tier2',
    risk: 'read_only',
    intent_family: 'linkedin.profile_extract_public',
    keywords: ['linkedin profile', 'public linkedin', 'profile extract'],
    negative_keywords: ['private', 'login'],
    schema: z
      .object({
        urls: z.array(z.string().url()).min(1).max(15),
        max_chars: z.number().int().min(500).max(20000).optional(),
      })
      .strict(),
    handler: emptyHandler,
  },
  {
    tool_key: 'research_evidence_normalize',
    display_name: 'Research Evidence Normalize',
    description: 'Normalize and deduplicate raw research evidence records.',
    category: 'research',
    tier: 'tier2',
    risk: 'read_only',
    intent_family: 'research.evidence_normalize',
    keywords: ['normalize evidence', 'dedupe evidence', 'research evidence'],
    negative_keywords: ['delete', 'update'],
    schema: z
      .object({
        evidence_items: z.array(z.record(z.string(), z.unknown())).min(1).max(500),
      })
      .strict(),
    handler: emptyHandler,
  },
  {
    tool_key: 'ai_research_summarize',
    display_name: 'AI Research Summarize',
    description: 'Create deterministic structured summary from normalized evidence.',
    category: 'research',
    tier: 'tier2',
    risk: 'read_only',
    intent_family: 'research.summarize',
    keywords: ['research summary', 'summarize evidence', 'hat summary'],
    negative_keywords: ['delete', 'update'],
    schema: z
      .object({
        hat_id: z.string().uuid(),
        normalized_evidence: z.array(z.record(z.string(), z.unknown())).min(1).max(500),
      })
      .strict(),
    handler: emptyHandler,
  },
  {
    tool_key: 'ai_research_agentic_expand',
    display_name: 'AI Research Agentic Expand',
    description: 'Expand seed research queries with bounded heuristic/agentic variants.',
    category: 'research',
    tier: 'tier2',
    risk: 'read_only',
    intent_family: 'research.agentic_expand',
    keywords: ['agentic expand', 'research expand', 'query expansion'],
    negative_keywords: ['delete', 'update'],
    schema: z
      .object({
        hat_id: z.string().uuid(),
        seed_queries: z.array(z.string().min(1)).min(1).max(100),
        max_queries: z.number().int().min(1).max(30).optional(),
      })
      .strict(),
    handler: emptyHandler,
  },
  {
    tool_key: 'research_merge_deterministic_agentic',
    display_name: 'Research Merge Deterministic/Agentic',
    description: 'Merge deterministic baseline findings with optional agentic findings.',
    category: 'research',
    tier: 'tier2',
    risk: 'read_only',
    intent_family: 'research.merge',
    keywords: ['merge findings', 'deterministic agentic merge'],
    negative_keywords: ['delete', 'update'],
    schema: z
      .object({
        deterministic_result: z.record(z.string(), z.unknown()).default({}),
        agentic_result: z.record(z.string(), z.unknown()).default({}),
      })
      .strict(),
    handler: emptyHandler,
  },
  {
    tool_key: 'research_report_persist',
    display_name: 'Research Report Persist',
    description: 'Persist onboarding research report, evidence, and artifact record.',
    category: 'research',
    tier: 'tier2',
    risk: 'mutation',
    intent_family: 'research.report_persist',
    keywords: ['persist research', 'save report', 'store evidence'],
    negative_keywords: ['delete all'],
    schema: z
      .object({
        hat_id: z.string().uuid(),
        report: z.record(z.string(), z.unknown()),
        evidence_items: z.array(z.record(z.string(), z.unknown())).max(1000).optional(),
      })
      .strict(),
    handler: emptyHandler,
  },
  {
    tool_key: 'memory_search',
    display_name: 'Memory Search',
    description: 'Search stored workspace memory and historical content.',
    category: 'memory',
    tier: 'tier1',
    risk: 'read_only',
    intent_family: 'memory.search',
    keywords: ['memory', 'history', 'what happened', 'search notes', 'verlauf'],
    negative_keywords: ['delete history'],
    schema: z
      .object({
        query: z.string().min(1),
        limit: z.number().int().min(1).max(50).optional(),
        cursor: z.string().optional(),
      })
      .strict(),
    handler: async (ctx, args: any) => {
      const { createDefaultReadAdapterRegistry } = await import('../services/read-adapters/ReadAdapterRegistry')
      const actor = getDatabaseTenantContext()
      const userId = actor?.tenantId === ctx.tenant_id && actor.userId ? actor.userId : ctx.principal_id
      return createDefaultReadAdapterRegistry(getDatabase()).knowledge.read({
        domain: 'knowledge', readMode: 'search', tenantId: ctx.tenant_id,
        userId, answerContract: 'research', question: args.query,
        count: args.limit ?? 25, requestedCount: args.limit, cursor: args.cursor,
      })
    },
  },
  {
    tool_key: 'timeline_query',
    display_name: 'Timeline Query',
    description: 'Query timeline events by tenant and optional date range.',
    category: 'timeline',
    tier: 'tier1',
    risk: 'read_only',
    intent_family: 'timeline.read',
    keywords: ['timeline', 'activity', 'history', 'events', 'chronik', 'ereignisse'],
    negative_keywords: ['delete timeline'],
    schema: z
      .object({
        from: z.string().datetime().optional(),
        to: z.string().datetime().optional(),
        limit: z.number().int().min(1).max(200).optional(),
      })
      .strict(),
    handler: async (ctx, args: any) => {
      let query = getDatabase()
        .selectFrom('timeline_event')
        .selectAll()
        .where('tenant_id', '=', ctx.tenant_id)

      if (args.from) {
        query = query.where('occurred_at', '>=', new Date(args.from))
      }
      if (args.to) {
        query = query.where('occurred_at', '<=', new Date(args.to))
      }

      return query
        .orderBy('occurred_at', 'desc')
        .limit(args.limit ?? 25)
        .execute()
    },
  },
  {
    tool_key: 'coreengine_execute_intent',
    display_name: 'CoreEngine Execute Intent',
    description: 'Execute a structured intent through CoreEngine with idempotency.',
    category: 'coreengine',
    tier: 'tier1',
    risk: 'mutation',
    intent_family: 'coreengine.execute',
    keywords: ['execute intent', 'act', 'run command', 'mutation', 'ausführen'],
    negative_keywords: ['just explain', 'no changes'],
    schema: z
      .object({
        intent: z.string().min(1),
        payload: z.record(z.string(), z.unknown()).default({}),
        dry_run: z.boolean().default(false),
        idempotency_key: z.string().min(1),
      })
      .strict(),
    handler: async (ctx, args: any) => {
      if (ctx.mode !== 'command') {
        return {
          status: 'blocked',
          reason: 'coreengine_execute_intent is only available in command mode.',
        }
      }

      if (args.dry_run) {
        return {
          status: 'dry_run_preview',
          requires_confirmation: true,
          intent: args.intent,
          payload: args.payload,
        }
      }

      return coreEngine.execute({
        source: ctx.source,
        lane: 'execution',
        tenant_id: ctx.tenant_id,
        principal_type: ctx.principal_type,
        principal_id: ctx.principal_id,
        thread_id: ctx.thread_id,
        active_hat_id: ctx.active_hat_id ?? null,
        raw_intent: {
          intent: args.intent,
          payload: args.payload,
        },
        idempotency_key: args.idempotency_key,
      })
    },
  },
  {
    tool_key: 'workspace.latest_prepared_brief',
    display_name: 'Latest Prepared Brief',
    description: 'Return latest prepared emails and schedules from deterministic read models.',
    category: 'workspace',
    tier: 'tier2',
    risk: 'read_only',
    intent_family: 'workspace.read',
    keywords: [
      'latest prepared brief',
      'latest emails and schedules',
      'prepared workspace',
      'neueste emails und termine',
      'aktueller überblick',
    ],
    negative_keywords: ['delete', 'update', 'create'],
    schema: z
      .object({
        limit: z.number().int().min(1).max(50).optional(),
        domains: z.array(z.enum(['emails', 'schedules'])).optional(),
      })
      .strict(),
    handler: async (ctx, args: any) => {
      if (
        !env.HEARTBEAT_TOOLS_PREPARED_ENABLED ||
        !isTenantAllowedByCanary({
          tenantId: ctx.tenant_id,
          allowlistRaw: env.HEARTBEAT_CANARY_TENANT_IDS.join(','),
        })
      ) {
        return { status: 'disabled', reason: 'prepared_tools_rollout_flag' }
      }
      return preparedWorkspaceService.getLatestPreparedBrief({
        tenant_id: ctx.tenant_id,
        user_id: ctx.principal_id,
        limit: args.limit,
        domains: args.domains,
      })
    },
  },
  {
    tool_key: 'workspace.latest_prepared_emails',
    display_name: 'Latest Prepared Emails',
    description: 'Return latest prepared emails with deterministic ordering.',
    category: 'workspace',
    tier: 'tier2',
    risk: 'read_only',
    intent_family: 'workspace.read',
    keywords: [
      'latest emails',
      'prepared emails',
      'newest mails',
      'neueste mails',
      'aktuelle emails',
    ],
    negative_keywords: ['send email', 'delete email', 'mark as read'],
    schema: z
      .object({
        limit: z.number().int().min(1).max(50).optional(),
      })
      .strict(),
    handler: async (ctx, args: any) => {
      if (
        !env.HEARTBEAT_TOOLS_PREPARED_ENABLED ||
        !isTenantAllowedByCanary({
          tenantId: ctx.tenant_id,
          allowlistRaw: env.HEARTBEAT_CANARY_TENANT_IDS.join(','),
        })
      ) {
        return { status: 'disabled', reason: 'prepared_tools_rollout_flag' }
      }
      return preparedWorkspaceService.getLatestPreparedEmails({
        tenant_id: ctx.tenant_id,
        user_id: ctx.principal_id,
        limit: args.limit,
      })
    },
  },
  {
    tool_key: 'workspace.latest_prepared_schedules',
    display_name: 'Latest Prepared Schedules',
    description: 'Return upcoming prepared schedules with deterministic ordering.',
    category: 'workspace',
    tier: 'tier2',
    risk: 'read_only',
    intent_family: 'workspace.read',
    keywords: [
      'latest schedules',
      'upcoming events',
      'prepared schedules',
      'nächste termine',
      'kalender überblick',
    ],
    negative_keywords: ['create event', 'delete event', 'reschedule'],
    schema: z
      .object({
        limit: z.number().int().min(1).max(50).optional(),
      })
      .strict(),
    handler: async (ctx, args: any) => {
      if (
        !env.HEARTBEAT_TOOLS_PREPARED_ENABLED ||
        !isTenantAllowedByCanary({
          tenantId: ctx.tenant_id,
          allowlistRaw: env.HEARTBEAT_CANARY_TENANT_IDS.join(','),
        })
      ) {
        return { status: 'disabled', reason: 'prepared_tools_rollout_flag' }
      }
      return preparedWorkspaceService.getLatestPreparedSchedules({
        tenant_id: ctx.tenant_id,
        user_id: ctx.principal_id,
        limit: args.limit,
      })
    },
  },
  {
    tool_key: 'tasks_search',
    display_name: 'Search Tasks',
    description: 'Search and filter tasks in the workspace.',
    category: 'tasks',
    tier: 'tier2',
    risk: 'read_only',
    intent_family: 'tasks.read',
    keywords: ['tasks', 'list tasks', 'find tasks', 'aufgaben', 'task status'],
    negative_keywords: ['delete all tasks'],
    schema: z
      .object({
        query: z.string().optional(),
        status: taskStatusSchema.optional(),
        limit: z.number().int().min(1).max(100).optional(),
      })
      .strict(),
    handler: emptyHandler,
  },
  {
    tool_key: 'tasks.read_current',
    display_name: 'Read Current Task',
    description: 'Read the full current task plus its linked execution context.',
    category: 'tasks',
    tier: 'tier1',
    risk: 'read_only',
    intent_family: 'tasks.read_current',
    keywords: ['read current task', 'current task', 'task context'],
    negative_keywords: ['delete task'],
    schema: z
      .object({
        task_id: z.string().uuid(),
      })
      .strict(),
    handler: emptyHandler,
  },
  {
    tool_key: 'tasks.protocol.read_current',
    display_name: 'Read Task Protocol',
    description: 'Resolve the current task protocol and the policy that governs it.',
    category: 'tasks',
    tier: 'tier1',
    risk: 'read_only',
    intent_family: 'tasks.protocol.read_current',
    keywords: ['task protocol', 'read protocol', 'protocol current'],
    negative_keywords: ['create task'],
    schema: z
      .object({
        task_id: z.string().uuid(),
      })
      .strict(),
    handler: emptyHandler,
  },
  {
    tool_key: 'tasks.context_bundle.read',
    display_name: 'Read Task Context Bundle',
    description: 'Load all linked task context used for planning, drafting, and execution.',
    category: 'tasks',
    tier: 'tier1',
    risk: 'read_only',
    intent_family: 'tasks.context_bundle.read',
    keywords: ['task context bundle', 'task bundle', 'context bundle'],
    negative_keywords: ['delete task'],
    schema: z
      .object({
        task_id: z.string().uuid(),
      })
      .strict(),
    handler: emptyHandler,
  },
  {
    tool_key: 'tasks.context_gaps.read',
    display_name: 'Read Task Context Gaps',
    description: 'Report which linked context sources are missing for the current task.',
    category: 'tasks',
    tier: 'tier1',
    risk: 'read_only',
    intent_family: 'tasks.context_gaps.read',
    keywords: ['context gaps', 'missing context', 'what is missing'],
    negative_keywords: ['create task'],
    schema: z
      .object({
        task_id: z.string().uuid(),
      })
      .strict(),
    handler: emptyHandler,
  },
  {
    tool_key: 'tasks.close_readiness.read',
    display_name: 'Read Task Close Readiness',
    description: 'Check whether the current task has enough context and deliverables to close.',
    category: 'tasks',
    tier: 'tier1',
    risk: 'read_only',
    intent_family: 'tasks.close_readiness.read',
    keywords: ['close readiness', 'can finalize', 'ready to close'],
    negative_keywords: ['delete task'],
    schema: z
      .object({
        task_id: z.string().uuid(),
      })
      .strict(),
    handler: emptyHandler,
  },
  {
    tool_key: 'tasks_create',
    display_name: 'Create Task',
    description: 'Create a single task via CoreEngine intent execution.',
    category: 'tasks',
    tier: 'tier2',
    risk: 'mutation',
    intent_family: 'tasks.manage',
    keywords: ['create task', 'add task', 'new task', 'aufgabe erstellen'],
    negative_keywords: ['delete task'],
    schema: z
      .object({
        title: z.string().min(1),
        description: z.string().optional(),
      })
      .strict(),
    handler: emptyHandler,
  },
  {
    tool_key: 'tasks_move_status',
    display_name: 'Move Task Status',
    description: 'Move one or more tasks to a target status.',
    category: 'tasks',
    tier: 'tier2',
    risk: 'mutation',
    intent_family: 'tasks.manage',
    keywords: ['move task', 'set task status', 'complete task', 'task done', 'status ändern'],
    negative_keywords: ['delete task'],
    schema: z
      .object({
        task_ids: z.array(z.string().uuid()).min(1).max(200),
        status: taskStatusSchema,
      })
      .strict(),
    handler: emptyHandler,
  },
  {
    tool_key: 'tasks_bulk_delete',
    display_name: 'Bulk Delete Tasks',
    description: 'Delete multiple tasks. Destructive operation requiring explicit confirmation.',
    category: 'tasks',
    tier: 'tier2',
    risk: 'destructive',
    intent_family: 'tasks.manage',
    keywords: ['delete tasks', 'bulk delete', 'remove all tasks', 'aufgaben löschen'],
    negative_keywords: ['preview', 'show tasks'],
    schema: z
      .object({
        task_ids: z.array(z.string().uuid()).min(1).max(500),
      })
      .strict(),
    handler: emptyHandler,
  },
  {
    tool_key: 'tasks.comment.create',
    display_name: 'Create Task Comment',
    description: 'Add a task comment and optionally mention users or AI Employees.',
    category: 'tasks',
    tier: 'tier2',
    risk: 'mutation',
    intent_family: 'tasks.comment.create',
    keywords: ['comment on task', 'add comment', 'leave remark', 'task discussion'],
    negative_keywords: ['delete comment'],
    schema: z
      .object({
        task_id: z.string().uuid(),
        body: z.string().min(1),
        mentions: z
          .array(
            z
              .object({
                user_profile_id: z.string().uuid().nullable().optional(),
                agent_id: z.string().uuid().nullable().optional(),
              })
              .strict()
          )
          .optional(),
      })
      .strict(),
    handler: emptyHandler,
  },
  {
    tool_key: 'tasks.comment.reply',
    display_name: 'Reply to Task Comment',
    description: 'Reply to an existing task comment thread.',
    category: 'tasks',
    tier: 'tier2',
    risk: 'mutation',
    intent_family: 'tasks.comment.reply',
    keywords: ['reply comment', 'respond to comment', 'thread reply'],
    negative_keywords: ['delete comment'],
    schema: z
      .object({
        task_id: z.string().uuid(),
        parent_comment_id: z.string().uuid(),
        body: z.string().min(1),
        mentions: z
          .array(
            z
              .object({
                user_profile_id: z.string().uuid().nullable().optional(),
                agent_id: z.string().uuid().nullable().optional(),
              })
              .strict()
          )
          .optional(),
      })
      .strict(),
    handler: emptyHandler,
  },
  {
    tool_key: 'tasks.subtask.create',
    display_name: 'Create Task Subtask',
    description: 'Create a subtask under the active task.',
    category: 'tasks',
    tier: 'tier2',
    risk: 'mutation',
    intent_family: 'tasks.subtask.create',
    keywords: ['create subtask', 'add subtask', 'break down task'],
    negative_keywords: ['delete subtask'],
    schema: z
      .object({
        task_id: z.string().uuid(),
        title: z.string().min(1),
        assignee_user_profile_id: z.string().uuid().nullable().optional(),
        due_date: z.string().datetime().nullable().optional(),
      })
      .strict(),
    handler: emptyHandler,
  },
  {
    tool_key: 'tasks.subtask.assign',
    display_name: 'Assign Task Subtask',
    description: 'Assign a subtask to a human user or clear the human assignee.',
    category: 'tasks',
    tier: 'tier2',
    risk: 'mutation',
    intent_family: 'tasks.subtask.assign',
    keywords: ['assign subtask', 'subtask assignee'],
    negative_keywords: ['unassign all'],
    schema: z
      .object({
        subtask_id: z.string().uuid(),
        assignee_user_profile_id: z.string().uuid().nullable().optional(),
      })
      .strict(),
    handler: emptyHandler,
  },
  {
    tool_key: 'tasks.subtask.set_due_date',
    display_name: 'Set Subtask Due Date',
    description: 'Set or clear the due date on a subtask.',
    category: 'tasks',
    tier: 'tier2',
    risk: 'mutation',
    intent_family: 'tasks.subtask.set_due_date',
    keywords: ['subtask due date', 'set due date', 'deadline'],
    negative_keywords: ['delete subtask'],
    schema: z
      .object({
        subtask_id: z.string().uuid(),
        due_date: z.string().datetime().nullable(),
      })
      .strict(),
    handler: emptyHandler,
  },
  {
    tool_key: 'tasks.subtask.start',
    display_name: 'Start Task Subtask',
    description: 'Mark a subtask as in progress.',
    category: 'tasks',
    tier: 'tier2',
    risk: 'mutation',
    intent_family: 'tasks.subtask.start',
    keywords: ['start subtask', 'begin subtask', 'in progress'],
    negative_keywords: ['complete subtask'],
    schema: z
      .object({
        subtask_id: z.string().uuid(),
      })
      .strict(),
    handler: emptyHandler,
  },
  {
    tool_key: 'tasks.subtask.complete',
    display_name: 'Complete Task Subtask',
    description: 'Mark a subtask as completed.',
    category: 'tasks',
    tier: 'tier2',
    risk: 'mutation',
    intent_family: 'tasks.subtask.complete',
    keywords: ['complete subtask', 'finish subtask', 'done subtask'],
    negative_keywords: ['reopen subtask'],
    schema: z
      .object({
        subtask_id: z.string().uuid(),
      })
      .strict(),
    handler: emptyHandler,
  },
  {
    tool_key: 'tasks.subtask.reopen',
    display_name: 'Reopen Task Subtask',
    description: 'Reopen a completed or blocked subtask.',
    category: 'tasks',
    tier: 'tier2',
    risk: 'mutation',
    intent_family: 'tasks.subtask.reopen',
    keywords: ['reopen subtask', 'resume subtask'],
    negative_keywords: ['delete subtask'],
    schema: z
      .object({
        subtask_id: z.string().uuid(),
        status: z
          .enum(['pending', 'in_progress', 'waiting_for_human', 'waiting_for_ai'])
          .optional(),
      })
      .strict(),
    handler: emptyHandler,
  },
  {
    tool_key: 'tasks.subtask.block',
    display_name: 'Block Task Subtask',
    description: 'Mark a subtask as blocked with a reason.',
    category: 'tasks',
    tier: 'tier2',
    risk: 'mutation',
    intent_family: 'tasks.subtask.block',
    keywords: ['block subtask', 'subtask blocked', 'waiting'],
    negative_keywords: ['complete subtask'],
    schema: z
      .object({
        subtask_id: z.string().uuid(),
        blocked_reason: z.string().min(1),
      })
      .strict(),
    handler: emptyHandler,
  },
  {
    tool_key: 'tasks.result.create',
    display_name: 'Create Task Result',
    description: 'Create a task deliverable/result artifact for the active task.',
    category: 'tasks',
    tier: 'tier2',
    risk: 'mutation',
    intent_family: 'tasks.result.create',
    keywords: ['create result', 'deliverable', 'task output', 'final answer', 'work product'],
    negative_keywords: ['delete result'],
    schema: z
      .object({
        task_id: z.string().uuid(),
        subtask_id: z.string().uuid().nullable().optional(),
        result_type: z.enum(['text', 'markdown', 'json', 'link', 'file', 'proposal']),
        title: z.string().min(1),
        content: z.string().optional().nullable(),
        content_json: z.record(z.string(), z.any()).optional().nullable(),
        metadata_json: z.record(z.string(), z.any()).optional().nullable(),
        status: z.enum(['draft', 'final', 'superseded']).optional(),
      })
      .strict(),
    handler: emptyHandler,
  },
  {
    tool_key: 'tasks.result.update',
    display_name: 'Update Task Result',
    description: 'Update an existing task deliverable/result artifact.',
    category: 'tasks',
    tier: 'tier2',
    risk: 'mutation',
    intent_family: 'tasks.result.update',
    keywords: ['update result', 'revise deliverable', 'edit output'],
    negative_keywords: ['delete result'],
    schema: z
      .object({
        result_id: z.string().uuid(),
        title: z.string().min(1).optional(),
        content: z.string().optional().nullable(),
        content_json: z.record(z.string(), z.any()).optional().nullable(),
        metadata_json: z.record(z.string(), z.any()).optional().nullable(),
        status: z.enum(['draft', 'final', 'superseded']).optional(),
      })
      .strict(),
    handler: emptyHandler,
  },
  {
    tool_key: 'tasks.result.finalize',
    display_name: 'Finalize Task Result',
    description: 'Mark a task deliverable/result artifact as final.',
    category: 'tasks',
    tier: 'tier2',
    risk: 'mutation',
    intent_family: 'tasks.result.finalize',
    keywords: ['finalize result', 'mark final deliverable', 'publish output'],
    negative_keywords: ['delete result'],
    schema: z
      .object({
        result_id: z.string().uuid(),
      })
      .strict(),
    handler: emptyHandler,
  },
  {
    tool_key: 'tasks.result.validate',
    display_name: 'Validate Task Result',
    description: 'Validate a task deliverable/result artifact against protocol and context.',
    category: 'tasks',
    tier: 'tier1',
    risk: 'read_only',
    intent_family: 'tasks.result.validate',
    keywords: ['validate result', 'check deliverable', 'result quality', 'finalize result'],
    negative_keywords: ['delete result'],
    schema: z
      .object({
        task_id: z.string().uuid(),
        result_id: z.string().uuid().nullable().optional(),
      })
      .strict(),
    handler: emptyHandler,
  },
  {
    tool_key: 'tasks.result.read_current',
    display_name: 'Read Current Task Result',
    description: 'Read the latest task deliverable/result artifact.',
    category: 'tasks',
    tier: 'tier1',
    risk: 'read_only',
    intent_family: 'tasks.result.read',
    keywords: ['read result', 'latest deliverable', 'current output'],
    negative_keywords: ['delete result'],
    schema: z
      .object({
        task_id: z.string().uuid(),
      })
      .strict(),
    handler: emptyHandler,
  },
  {
    tool_key: 'initiative.bundle.read',
    display_name: 'Read Initiative Bundle',
    description: 'Load the complete initiative context bundle, including goals and deliverables.',
    category: 'initiative',
    tier: 'tier1',
    risk: 'read_only',
    intent_family: 'initiative.bundle.read',
    keywords: ['initiative bundle', 'read initiative', 'initiative context'],
    negative_keywords: ['delete initiative'],
    schema: z
      .object({
        initiative_id: z.string().uuid(),
      })
      .strict(),
    handler: emptyHandler,
  },
  {
    tool_key: 'project.read_current',
    display_name: 'Read Current Project',
    description: 'Read the current project context linked to the active task.',
    category: 'project',
    tier: 'tier1',
    risk: 'read_only',
    intent_family: 'project.read_current',
    keywords: ['project context', 'read project', 'current project'],
    negative_keywords: ['delete project'],
    schema: z
      .object({
        project_id: z.string().uuid(),
      })
      .strict(),
    handler: emptyHandler,
  },
  {
    tool_key: 'company.read_current',
    display_name: 'Read Current Company',
    description: 'Read the current company context linked to the active task.',
    category: 'company',
    tier: 'tier1',
    risk: 'read_only',
    intent_family: 'company.read_current',
    keywords: ['company context', 'read company', 'current company'],
    negative_keywords: ['delete company'],
    schema: z
      .object({
        company_id: z.string().uuid(),
      })
      .strict(),
    handler: emptyHandler,
  },
  {
    tool_key: 'contact.read_current',
    display_name: 'Read Current Contact',
    description: 'Read the current contact context linked to the active task.',
    category: 'contact',
    tier: 'tier1',
    risk: 'read_only',
    intent_family: 'contact.read_current',
    keywords: ['contact context', 'read contact', 'current contact'],
    negative_keywords: ['delete contact'],
    schema: z
      .object({
        contact_id: z.string().uuid(),
      })
      .strict(),
    handler: emptyHandler,
  },
  {
    tool_key: 'mention_user',
    display_name: 'Mention User',
    description: 'Tag a human user in a task comment or reply.',
    category: 'tasks',
    tier: 'tier2',
    risk: 'mutation',
    intent_family: 'tasks.mention_user',
    keywords: ['mention user', 'tag user', '@user'],
    negative_keywords: ['mention all'],
    schema: z
      .object({
        user_profile_id: z.string().uuid(),
        body: z.string().optional(),
      })
      .strict(),
    handler: emptyHandler,
  },
  {
    tool_key: 'mention_agent',
    display_name: 'Mention AI Employee',
    description: 'Tag an AI Employee in a task comment or reply.',
    category: 'tasks',
    tier: 'tier2',
    risk: 'mutation',
    intent_family: 'tasks.mention_agent',
    keywords: ['mention agent', 'tag ai employee', '@agent'],
    negative_keywords: ['mention all'],
    schema: z
      .object({
        agent_id: z.string().uuid(),
        body: z.string().optional(),
      })
      .strict(),
    handler: emptyHandler,
  },
  {
    tool_key: 'ask_user_question',
    display_name: 'Ask User Question',
    description: 'Ask the task owner or creator a structured follow-up question.',
    category: 'tasks',
    tier: 'tier1',
    risk: 'mutation',
    intent_family: 'tasks.ask',
    keywords: ['ask question', 'follow up', 'need info'],
    negative_keywords: ['answer only'],
    schema: z
      .object({
        task_id: z.string().uuid(),
        question: z.string().min(1),
        reasons: z.array(z.string().min(1)).optional(),
        recommended_next_step: z.string().optional(),
      })
      .strict(),
    handler: emptyHandler,
  },
  {
    tool_key: 'tasks.interaction.ask_human',
    display_name: 'Ask Human',
    description:
      'Pause execution by asking a human for the smallest missing piece of context or approval.',
    category: 'tasks',
    tier: 'tier1',
    risk: 'mutation',
    intent_family: 'tasks.interaction.ask_human',
    keywords: ['ask human', 'need context', 'need approval', 'follow up with human'],
    negative_keywords: ['answer silently', 'no-op'],
    schema: z
      .object({
        task_id: z.string().uuid(),
        question: z.string().min(1),
        reasons: z.array(z.string().min(1)).optional(),
        recommended_next_step: z.string().optional(),
      })
      .strict(),
    handler: emptyHandler,
  },
  {
    tool_key: 'tasks.interaction.wait_for_dependency',
    display_name: 'Wait For Dependency',
    description:
      'Pause execution until a subtask or another AI employee finishes the required dependency.',
    category: 'tasks',
    tier: 'tier1',
    risk: 'read_only',
    intent_family: 'tasks.interaction.wait_for_dependency',
    keywords: ['wait for dependency', 'pause for ai', 'wait for subtask', 'sleep'],
    negative_keywords: ['answer now', 'no-op'],
    schema: z
      .object({
        task_id: z.string().uuid(),
        dependency_task_id: z.string().uuid().optional(),
        dependency_subtask_id: z.string().uuid().optional(),
        reason: z.string().optional(),
      })
      .strict(),
    handler: emptyHandler,
  },
  {
    tool_key: 'schedule_recheck',
    display_name: 'Schedule Recheck',
    description: 'Schedule the runtime to revisit the current session later.',
    category: 'tasks',
    tier: 'tier1',
    risk: 'read_only',
    intent_family: 'tasks.schedule_recheck',
    keywords: ['schedule recheck', 'revisit later', 'heartbeat'],
    negative_keywords: ['run now'],
    schema: z
      .object({
        session_id: z.string().uuid().optional(),
        next_recheck_at: z.string().datetime().optional(),
        reason: z.string().optional(),
      })
      .strict(),
    handler: emptyHandler,
  },
  {
    tool_key: 'email_search',
    display_name: 'Search Emails',
    description: 'Search messages in connected inboxes.',
    category: 'email',
    tier: 'tier2',
    risk: 'read_only',
    intent_family: 'email.read',
    keywords: ['email search', 'find email', 'inbox', 'mail suchen', 'nachricht suchen'],
    negative_keywords: ['send email'],
    requires: {
      connectors: ['microsoft', 'google'],
    },
    schema: z
      .object({
        query: z.string().min(1),
        limit: z.number().int().min(1).max(50).optional(),
      })
      .strict(),
    handler: emptyHandler,
  },
  {
    tool_key: 'email_send',
    display_name: 'Send Email',
    description: 'Send outbound email via connected provider.',
    category: 'email',
    tier: 'tier2',
    risk: 'mutation',
    intent_family: 'email.send',
    keywords: ['send email', 'email reply', 'mail senden', 'nachricht senden'],
    negative_keywords: ['draft only'],
    requires: {
      connectors: ['microsoft', 'google', 'imap'],
    },
    schema: z
      .object({
        to: z.array(z.string().email()).min(1),
        subject: z.string().min(1),
        body: z.string().min(1),
      })
      .strict(),
    handler: emptyHandler,
  },
  {
    tool_key: 'calendar_create',
    display_name: 'Create Calendar Event',
    description: 'Create a calendar event in the connected calendar.',
    category: 'calendar',
    tier: 'tier2',
    risk: 'mutation',
    intent_family: 'calendar.manage',
    keywords: ['create event', 'schedule meeting', 'calendar', 'termin erstellen'],
    negative_keywords: ['delete calendar'],
    requires: {
      connectors: ['microsoft', 'google'],
    },
    schema: z
      .object({
        title: z.string().min(1),
        start: z.string().datetime(),
        end: z.string().datetime(),
        attendees: z.array(z.string().email()).optional(),
      })
      .strict(),
    handler: emptyHandler,
  },
]

export const TOOL_DEFS: ToolDef[] = mergeToolDefs([
  ...CANONICAL_AGENT_CATALOG_TOOL_DEFS,
  ...LEGACY_TOOL_DEFS,
])

export function loadToolDefinitions(): ToolDef[] {
  return TOOL_DEFS
}

export function getTier1ToolKeys(mode: 'talk' | 'command'): string[] {
  return TOOL_DEFS.filter((tool) => {
    if (tool.tier !== 'tier1') {
      return false
    }
    if (mode === 'talk' && tool.tool_key === 'coreengine_execute_intent') {
      return false
    }
    if (mode === 'talk' && tool.risk !== 'read_only') {
      return false
    }
    return true
  }).map((tool) => tool.tool_key)
}

export function getToolDefinition(toolKey: string): ToolDef | undefined {
  return TOOL_DEFS.find((tool) => tool.tool_key === toolKey)
}
