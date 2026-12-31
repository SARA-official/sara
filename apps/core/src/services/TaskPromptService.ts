import crypto from 'crypto'
import { getDatabase } from '../config/database'

export type TaskPromptRevisionStatus = 'draft' | 'published' | 'archived'

export interface TaskPromptToolPolicy {
  injected_tools: string[]
  blocked_tools: string[]
  allowed_categories: string[]
  blocked_categories: string[]
}

export interface TaskPromptContextPolicy {
  enabled_sources: string[]
  required_sources: string[]
  blocked_sources: string[]
  procedure_skills: TaskPromptProcedureSkillSelector[]
}

export interface TaskPromptProcedureSkillSelector {
  skill_id: string
  version: number
}

/** Matches the canonical context builder's minimum item budget and bounds selector work. */
export const TASK_PROMPT_MAX_PROCEDURE_SKILLS = 16

export interface TaskPromptProtocolPolicy {
  default_protocol: 'plan' | 'research' | 'analysis' | 'draft' | 'execution' | 'coordination'
  overlays: Record<string, string>
  required_sections: Record<string, string[]>
}

export interface TaskPromptRevision {
  id: string
  tenant_id: string
  revision_number: number
  status: TaskPromptRevisionStatus
  name: string
  description: string | null
  global_prompt: string
  overlay_prompt: string | null
  protocol_policy_json: TaskPromptProtocolPolicy
  tool_policy_json: TaskPromptToolPolicy
  context_policy_json: TaskPromptContextPolicy
  revision_hash: string
  published_at: string | null
  created_by_user_profile_id: string | null
  updated_by_user_profile_id: string | null
  created_at: string
  updated_at: string
}

export interface TaskPromptManifestSegment {
  slot: string
  title: string
  text: string
  included: boolean
  source: string
  reason: string
}

export interface TaskPromptManifestTool {
  tool_key: string
  display_name: string
  description: string
  category: string
  risk_level: string
  read_only: boolean
  requires_approval: boolean
  status: 'injected' | 'available' | 'blocked' | 'excluded'
  reason: string
}

export interface TaskPromptManifestContextSource {
  source: string
  label: string
  included: boolean
  reason: string
}

export interface TaskPromptManifest {
  preview_protocol: string
  active_revision_id: string | null
  active_revision_hash: string | null
  prompt_segments: TaskPromptManifestSegment[]
  context_sources: TaskPromptManifestContextSource[]
  tool_matrix: TaskPromptManifestTool[]
  final_prompt: string
}

export interface TaskPromptState {
  draft_revision: TaskPromptRevision | null
  published_revision: TaskPromptRevision | null
  active_revision: TaskPromptRevision | null
  revisions: TaskPromptRevision[]
  manifest: TaskPromptManifest
}

export interface UpsertTaskPromptInput {
  name?: string
  description?: string | null
  global_prompt?: string
  overlay_prompt?: string | null
  protocol_policy_json?: Partial<TaskPromptProtocolPolicy>
  tool_policy_json?: Partial<TaskPromptToolPolicy>
  context_policy_json?: Partial<TaskPromptContextPolicy>
}

const DEFAULT_TASK_PROMPT_NAME = 'Global task prompt'
const DEFAULT_TASK_PROMPT_DESCRIPTION = 'Default all-tasks prompt used by every AI Employee.'
const DEFAULT_GLOBAL_PROMPT = [
  'Execute tasks as SARA’s task runtime for AI Employees.',
  'Always gather whatever context is available before acting.',
  'Never stop silently.',
  'If blocked, ask for the smallest missing piece or leave a visible progress comment.',
  'Treat every meaningful action as a tool call.',
  'Use native tool calling through the API, not raw JSON blocks in text.',
  'Prefer one concrete tool call per turn, then reassess with the updated state.',
  'Prefer explicit artifacts: subtasks, comments, results, tags, and blocking reasons.',
  'When you create or update a task result, write the user-facing deliverable itself into the result body.',
  'Do not write a process log, prompt preview, or execution report unless the user explicitly asked for one.',
  'If the task asks for a summary, produce the summary itself as the result.',
  'Use tasks.interaction.ask_human when you need a human response.',
  'Use tasks.interaction.wait_for_dependency when you must pause for another agent or subtask.',
].join('\n')

const DEFAULT_PROTOCOL_OVERLAYS: TaskPromptProtocolPolicy['overlays'] = {
  plan: [
    'For planning work, gather the available context first.',
    'If enough context exists, produce a structured plan artifact.',
    'If context is missing, ask for the minimum missing piece and leave a visible progress note.',
  ].join('\n'),
  research: [
    'For research work, gather evidence from all available sources.',
    'Return source-backed findings with open questions and next actions.',
    'Do not silently stop when evidence is incomplete.',
  ].join('\n'),
  analysis: [
    'For analysis work, compare the available inputs and surface the recommendation clearly.',
    'Explain the tradeoffs and risks.',
    'If the analysis cannot be completed yet, show the missing inputs explicitly.',
  ].join('\n'),
  draft: [
    'For drafting work, produce the actual deliverable text.',
    'If the draft is incomplete, leave a visible partial draft and state what is missing.',
  ].join('\n'),
  execution: [
    'For execution work, use subtasks and task tools until the task is visibly advanced.',
    'Continue until the parent task has a deliverable, a blocking reason, or a clear completion signal.',
    'The final result must be the deliverable the user asked for, not a report about the execution path.',
  ].join('\n'),
  coordination: [
    'For coordination work, favor comments, questions, tags, and recheck scheduling.',
    'Do not do nothing when a collaboration action is possible.',
    'If the task is complete, leave a concise handoff message and move the work to review according to policy.',
  ].join('\n'),
}

const DEFAULT_PROTOCOL_POLICY: TaskPromptProtocolPolicy = {
  default_protocol: 'execution',
  overlays: DEFAULT_PROTOCOL_OVERLAYS,
  required_sections: {
    plan: ['objective', 'context_used', 'next_steps', 'risks', 'result'],
    research: ['sources', 'findings', 'open_questions', 'next_actions'],
    analysis: ['diagnosis', 'options', 'recommendation', 'risks'],
    draft: ['draft', 'missing_pieces', 'next_steps'],
    execution: ['actions', 'subtasks', 'result', 'next_step'],
    coordination: ['message', 'targets', 'next_step'],
  },
}

const DEFAULT_TOOL_POLICY: TaskPromptToolPolicy = {
  injected_tools: [
    'get_my_capabilities',
    'search_tools',
    'describe_tool',
    'tasks.read_current',
    'tasks.protocol.read_current',
    'tasks.context_bundle.read',
    'tasks.context_gaps.read',
    'tasks.close_readiness.read',
    'tasks.result.read_current',
    'tasks.result.validate',
    'tasks.result.create',
    'tasks.result.update',
    'tasks.result.finalize',
    'tasks.comment.create',
    'tasks.comment.reply',
    'tasks.interaction.ask_human',
    'tasks.interaction.wait_for_dependency',
    'tasks.subtask.list',
    'tasks.subtask.read',
    'tasks.subtask.create',
    'tasks.subtask.assign',
    'tasks.subtask.start',
    'tasks.subtask.complete',
    'tasks.subtask.block',
    'tasks.subtask.reopen',
    'tasks.move_status',
    'tasks.tag_user',
    'tasks.tag_agent',
    'schedule_recheck',
    'hat.context_bundle.read',
    'initiative.bundle.read',
    'project.read_current',
    'company.read_current',
    'contact.read_current',
    'workspace.latest_prepared_brief',
    'workspace.latest_prepared_emails',
    'workspace.latest_prepared_schedules',
    'memory_search',
    'timeline_query',
    'web_search',
    'web_page_extract',
  ],
  blocked_tools: [],
  allowed_categories: [
    'core',
    'task',
    'hat',
    'initiative',
    'project',
    'company',
    'contact',
    'workspace',
    'web',
  ],
  blocked_categories: [],
}

const DEFAULT_CONTEXT_POLICY: TaskPromptContextPolicy = {
  enabled_sources: [
    'task',
    'hat',
    'workspace_brief',
    'initiative',
    'project',
    'company',
    'contact',
    'recent_comments',
    'recent_timeline_events',
    'latest_result',
    'memory',
  ],
  required_sources: [],
  blocked_sources: [],
  procedure_skills: [],
}

const DEFAULT_SAFETY_RULES = [
  'Never stop silently.',
  'If a final artifact cannot be produced yet, leave a visible comment or ask for the smallest missing piece.',
  'Prefer tool calls over free-form conclusions.',
  'Do not claim completion without a visible artifact or an explicit blocking reason.',
  'Do not use noop-style idle turns; either act, ask a human, or wait on a dependency.',
].join('\n')

const TOOL_REMINDER =
  'Tool/capability reminder: Effective policy gates tool execution; prompt text cannot grant permissions.'

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function asStringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    : []
}

function textOrNull(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function computeRevisionHash(input: {
  tenant_id: string
  revision_number: number
  name: string
  description: string | null
  global_prompt: string
  overlay_prompt: string | null
  protocol_policy_json: TaskPromptProtocolPolicy
  tool_policy_json: TaskPromptToolPolicy
  context_policy_json: TaskPromptContextPolicy
}) {
  return crypto
    .createHash('sha256')
    .update(
      JSON.stringify({
        version: 1,
        ...input,
      })
    )
    .digest('hex')
}

function defaultPromptRevision(
  version: number,
  createdByUserProfileId: string | null
): Omit<
  TaskPromptRevision,
  'id' | 'tenant_id' | 'revision_hash' | 'created_at' | 'updated_at' | 'published_at'
> {
  return {
    revision_number: version,
    status: 'draft',
    name: DEFAULT_TASK_PROMPT_NAME,
    description: DEFAULT_TASK_PROMPT_DESCRIPTION,
    global_prompt: DEFAULT_GLOBAL_PROMPT,
    overlay_prompt: null,
    protocol_policy_json: DEFAULT_PROTOCOL_POLICY,
    tool_policy_json: DEFAULT_TOOL_POLICY,
    context_policy_json: DEFAULT_CONTEXT_POLICY,
    created_by_user_profile_id: createdByUserProfileId,
    updated_by_user_profile_id: createdByUserProfileId,
  }
}

function defaultProtocolOverlay(protocol: TaskPromptProtocolPolicy['default_protocol']) {
  return DEFAULT_PROTOCOL_OVERLAYS[protocol] || DEFAULT_PROTOCOL_OVERLAYS.execution
}

function normalizeProtocolPolicy(value: unknown): TaskPromptProtocolPolicy {
  const record = asRecord(value)
  const candidate =
    typeof record.default_protocol === 'string' ? record.default_protocol : 'execution'
  const default_protocol =
    candidate === 'plan' ||
    candidate === 'research' ||
    candidate === 'analysis' ||
    candidate === 'draft' ||
    candidate === 'execution' ||
    candidate === 'coordination'
      ? candidate
      : 'execution'
  return {
    default_protocol,
    overlays: {
      ...DEFAULT_PROTOCOL_OVERLAYS,
      ...asRecord(record.overlays),
    } as Record<string, string>,
    required_sections: {
      ...DEFAULT_PROTOCOL_POLICY.required_sections,
      ...Object.fromEntries(
        Object.entries(asRecord(record.required_sections)).map(([key, value]) => [
          key,
          asStringArray(value),
        ])
      ),
    },
  }
}

function normalizeToolPolicy(value: unknown): TaskPromptToolPolicy {
  const record = asRecord(value)
  return {
    injected_tools: asStringArray(record.injected_tools),
    blocked_tools: asStringArray(record.blocked_tools),
    allowed_categories: asStringArray(record.allowed_categories),
    blocked_categories: asStringArray(record.blocked_categories),
  }
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu

function normalizeProcedureSkillSelectors(value: unknown): TaskPromptProcedureSkillSelector[] {
  if (value === undefined) return []
  if (!Array.isArray(value)) {
    throw new Error('Task prompt procedure_skills must be an array of exact skill versions')
  }
  if (value.length > TASK_PROMPT_MAX_PROCEDURE_SKILLS) {
    throw new Error(
      `A task prompt may select at most ${TASK_PROMPT_MAX_PROCEDURE_SKILLS} procedure skills`
    )
  }

  const selectors = new Map<string, TaskPromptProcedureSkillSelector>()
  for (const candidate of value) {
    const record = asRecord(candidate)
    const keys = Object.keys(record).sort()
    if (
      keys.length !== 2 ||
      keys[0] !== 'skill_id' ||
      keys[1] !== 'version' ||
      typeof record.skill_id !== 'string' ||
      !UUID_PATTERN.test(record.skill_id) ||
      typeof record.version !== 'number' ||
      !Number.isInteger(record.version) ||
      record.version < 1
    ) {
      throw new Error(
        'Each task prompt procedure skill must contain only an exact skill_id and positive integer version'
      )
    }
    const existing = selectors.get(record.skill_id)
    if (existing && existing.version !== record.version) {
      throw new Error('A task prompt cannot select two versions of the same procedure skill')
    }
    selectors.set(record.skill_id, { skill_id: record.skill_id, version: record.version })
  }
  return [...selectors.values()]
}

export function normalizeTaskPromptContextPolicy(value: unknown): TaskPromptContextPolicy {
  const record = asRecord(value)
  return {
    enabled_sources: asStringArray(record.enabled_sources),
    required_sources: asStringArray(record.required_sources),
    blocked_sources: asStringArray(record.blocked_sources),
    procedure_skills: normalizeProcedureSkillSelectors(record.procedure_skills),
  }
}

export class TaskPromptService {
  constructor(private db = getDatabase()) {}

  private mapRevision(row: any): TaskPromptRevision {
    return {
      id: row.id,
      tenant_id: row.tenant_id,
      revision_number: Number(row.revision_number),
      status: row.status,
      name: row.name,
      description: row.description,
      global_prompt: row.global_prompt ?? '',
      overlay_prompt: row.overlay_prompt ?? null,
      protocol_policy_json: normalizeProtocolPolicy(row.protocol_policy_json),
      tool_policy_json: normalizeToolPolicy(row.tool_policy_json),
      context_policy_json: normalizeTaskPromptContextPolicy(row.context_policy_json),
      revision_hash: row.revision_hash,
      published_at: row.published_at ? new Date(row.published_at).toISOString() : null,
      created_by_user_profile_id: row.created_by_user_profile_id,
      updated_by_user_profile_id: row.updated_by_user_profile_id,
      created_at: new Date(row.created_at).toISOString(),
      updated_at: new Date(row.updated_at).toISOString(),
    }
  }

  private async getLatestRevision(tenantId: string) {
    const row = await this.db
      .selectFrom('task_prompt_revision')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .orderBy('revision_number', 'desc')
      .executeTakeFirst()
    return row ? this.mapRevision(row) : null
  }

  private async getLatestDraftRevision(tenantId: string) {
    const row = await this.db
      .selectFrom('task_prompt_revision')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('status', '=', 'draft')
      .orderBy('revision_number', 'desc')
      .executeTakeFirst()
    return row ? this.mapRevision(row) : null
  }

  private async getLatestPublishedRevision(tenantId: string) {
    const row = await this.db
      .selectFrom('task_prompt_revision')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('status', '=', 'published')
      .orderBy('revision_number', 'desc')
      .executeTakeFirst()
    return row ? this.mapRevision(row) : null
  }

  /**
   * The only Task runtime selector authority for procedure skills. Drafts and generated defaults
   * are intentionally excluded: a productive run may consume only an explicitly published
   * revision and its exact revision id/hash.
   */
  async getPublishedRevision(tenantId: string): Promise<TaskPromptRevision | null> {
    return this.getLatestPublishedRevision(tenantId)
  }

  private async ensureDraftRevision(tenantId: string, userProfileId: string | null) {
    const existingDraft = await this.getLatestDraftRevision(tenantId)
    if (existingDraft) return existingDraft

    const latest = await this.getLatestRevision(tenantId)
    if (!latest) {
      const seeded = defaultPromptRevision(1, userProfileId)
      const revision_hash = computeRevisionHash({
        tenant_id: tenantId,
        revision_number: seeded.revision_number,
        name: seeded.name,
        description: seeded.description,
        global_prompt: seeded.global_prompt,
        overlay_prompt: seeded.overlay_prompt,
        protocol_policy_json: seeded.protocol_policy_json,
        tool_policy_json: seeded.tool_policy_json,
        context_policy_json: seeded.context_policy_json,
      })
      const inserted = await this.db
        .insertInto('task_prompt_revision')
        .values({
          id: crypto.randomUUID(),
          tenant_id: tenantId,
          revision_number: seeded.revision_number,
          status: seeded.status,
          name: seeded.name,
          description: seeded.description,
          global_prompt: seeded.global_prompt,
          overlay_prompt: seeded.overlay_prompt,
          protocol_policy_json: seeded.protocol_policy_json as any,
          tool_policy_json: seeded.tool_policy_json as any,
          context_policy_json: seeded.context_policy_json as any,
          revision_hash,
          published_at: null,
          created_by_user_profile_id: userProfileId,
          updated_by_user_profile_id: userProfileId,
          created_at: new Date(),
          updated_at: new Date(),
        })
        .onConflict((conflict) => conflict.columns(['tenant_id', 'revision_number']).doNothing())
        .returningAll()
        .executeTakeFirst()
      if (inserted) return this.mapRevision(inserted)

      const concurrentDraft = await this.getLatestDraftRevision(tenantId)
      if (concurrentDraft) return concurrentDraft
      throw new Error('Concurrent task prompt initialization did not produce a draft revision')
    }

    const cloned = await this.db
      .insertInto('task_prompt_revision')
      .values({
        id: crypto.randomUUID(),
        tenant_id: tenantId,
        revision_number: latest.revision_number + 1,
        status: 'draft',
        name: latest.name,
        description: latest.description,
        global_prompt: latest.global_prompt,
        overlay_prompt: latest.overlay_prompt,
        protocol_policy_json: latest.protocol_policy_json as any,
        tool_policy_json: latest.tool_policy_json as any,
        context_policy_json: latest.context_policy_json as any,
        revision_hash: computeRevisionHash({
          tenant_id: tenantId,
          revision_number: latest.revision_number + 1,
          name: latest.name,
          description: latest.description,
          global_prompt: latest.global_prompt,
          overlay_prompt: latest.overlay_prompt,
          protocol_policy_json: latest.protocol_policy_json,
          tool_policy_json: latest.tool_policy_json,
          context_policy_json: latest.context_policy_json,
        }),
        published_at: null,
        created_by_user_profile_id: userProfileId,
        updated_by_user_profile_id: userProfileId,
        created_at: new Date(),
        updated_at: new Date(),
      })
      .onConflict((conflict) => conflict.columns(['tenant_id', 'revision_number']).doNothing())
      .returningAll()
      .executeTakeFirst()
    if (cloned) return this.mapRevision(cloned)

    const concurrentDraft = await this.getLatestDraftRevision(tenantId)
    if (concurrentDraft) return concurrentDraft
    throw new Error('Concurrent task prompt initialization did not produce a draft revision')
  }

  private async getToolMatrix(tenantId: string, revision: TaskPromptRevision) {
    const tools = await this.db
      .selectFrom('tool_catalog')
      .select(['tool_key', 'display_name', 'description', 'category', 'risk_level', 'requires'])
      .where('status', '=', 'active')
      .orderBy('category', 'asc')
      .orderBy('tool_key', 'asc')
      .execute()

    const injected = new Set(revision.tool_policy_json.injected_tools)
    const blocked = new Set(revision.tool_policy_json.blocked_tools)
    const allowedCategories = new Set(revision.tool_policy_json.allowed_categories)
    const blockedCategories = new Set(revision.tool_policy_json.blocked_categories)
    const explicitInjection = injected.size > 0
    const explicitCategoryPolicy = allowedCategories.size > 0

    return tools.map((tool: any) => {
      const readOnly = String(tool.risk_level || '').toLowerCase() === 'read_only'
      const requiresApproval = Boolean((tool.requires as Record<string, unknown> | null)?.approval)
      let status: 'injected' | 'available' | 'blocked' | 'excluded' = 'available'
      let reason = 'Available to the global task runtime.'

      if (blocked.has(tool.tool_key) || blockedCategories.has(tool.category)) {
        status = 'blocked'
        reason = 'Blocked by the global task prompt policy.'
      } else if (injected.has(tool.tool_key)) {
        status = 'injected'
        reason = 'Explicitly injected by the global task prompt policy.'
      } else if (explicitInjection && !injected.has(tool.tool_key)) {
        status = 'excluded'
        reason = 'Excluded because the prompt policy uses an explicit injected-tools list.'
      } else if (explicitCategoryPolicy && !allowedCategories.has(tool.category)) {
        status = 'excluded'
        reason = 'Excluded because the prompt policy limits allowed categories.'
      } else if (allowedCategories.has(tool.category)) {
        status = 'injected'
        reason = 'Injected because the tool category is enabled by policy.'
      }

      return {
        tool_key: String(tool.tool_key),
        display_name: String(tool.display_name || tool.tool_key),
        description: String(tool.description || ''),
        category: String(tool.category || 'uncategorized'),
        risk_level: String(tool.risk_level || 'unknown'),
        read_only: readOnly,
        requires_approval: requiresApproval,
        status,
        reason,
      }
    })
  }

  private buildPromptSegments(revision: TaskPromptRevision, previewProtocol: string) {
    const protocol = revision.protocol_policy_json.default_protocol || 'execution'
    const selectedProtocol =
      previewProtocol &&
      ['plan', 'research', 'analysis', 'draft', 'execution', 'coordination'].includes(
        previewProtocol
      )
        ? previewProtocol
        : protocol
    const protocolOverlay =
      textOrNull(revision.protocol_policy_json.overlays?.[selectedProtocol]) ||
      defaultProtocolOverlay(selectedProtocol as TaskPromptProtocolPolicy['default_protocol'])

    const globalPrompt = revision.global_prompt.trim()
    const overlayPrompt = textOrNull(revision.overlay_prompt)

    const contextSummary = [
      `Enabled sources: ${revision.context_policy_json.enabled_sources.length > 0 ? revision.context_policy_json.enabled_sources.join(', ') : 'none'}`,
      `Required sources: ${revision.context_policy_json.required_sources.length > 0 ? revision.context_policy_json.required_sources.join(', ') : 'none'}`,
      `Blocked sources: ${revision.context_policy_json.blocked_sources.length > 0 ? revision.context_policy_json.blocked_sources.join(', ') : 'none'}`,
    ].join('\n')

    const toolSummary = [
      `Injected tools: ${revision.tool_policy_json.injected_tools.length > 0 ? revision.tool_policy_json.injected_tools.join(', ') : 'default task tool set'}`,
      `Blocked tools: ${revision.tool_policy_json.blocked_tools.length > 0 ? revision.tool_policy_json.blocked_tools.join(', ') : 'none'}`,
      `Allowed categories: ${revision.tool_policy_json.allowed_categories.length > 0 ? revision.tool_policy_json.allowed_categories.join(', ') : 'all active categories'}`,
    ].join('\n')

    const requiredSections = revision.protocol_policy_json.required_sections[selectedProtocol] || []

    const segments: TaskPromptManifestSegment[] = [
      {
        slot: 'task_runtime_base',
        title: 'Task Runtime Base',
        text: [
          'You are SARA’s task runtime for AI Employees.',
          'Every meaningful step must be performed as a tool call.',
          'Never stop silently.',
          'Use native tool calling through the API, not raw JSON blocks in text.',
          'Prefer one concrete tool call per turn, then reassess with the updated state.',
          'When you need a human response, use tasks.interaction.ask_human.',
          'When you must wait for another AI employee or dependency, use tasks.interaction.wait_for_dependency.',
        ].join('\n'),
        included: true,
        source: 'task_prompt_service.default_base',
        reason: 'Fixed runtime contract for all task handling.',
      },
      {
        slot: 'result_contract',
        title: 'Result Contract',
        text: [
          'The task result is the deliverable the user asked for.',
          'Write the answer, summary, draft, plan, or analysis directly into the result content.',
          'Do not summarize your own process unless the user explicitly requested an execution report.',
          'For summary tasks, the result must contain the combined summary itself, not a note about how the summary was produced.',
          'After the result is created, leave a short handoff comment if the policy requires it.',
        ].join('\n'),
        included: true,
        source: 'task_prompt_service.result_contract',
        reason: 'Keeps the model focused on the actual deliverable instead of internal trace.',
      },
      {
        slot: 'global_task_prompt',
        title: 'Global Task Prompt',
        text: globalPrompt,
        included: true,
        source: 'task_prompt_revision.global_prompt',
        reason: 'Editable tenant-wide task prompt.',
      },
      {
        slot: 'task_prompt_overlay',
        title: 'Global Overlay',
        text: overlayPrompt || '',
        included: Boolean(overlayPrompt),
        source: 'task_prompt_revision.overlay_prompt',
        reason: overlayPrompt
          ? 'Optional overlay layered on top of the global prompt.'
          : 'No global overlay is configured.',
      },
      {
        slot: 'protocol_overlay',
        title: `Protocol Overlay (${selectedProtocol})`,
        text: protocolOverlay,
        included: Boolean(protocolOverlay),
        source: 'task_prompt_revision.protocol_policy_json.overlays',
        reason: `Previewed for the selected protocol (${selectedProtocol}).`,
      },
      {
        slot: 'context_policy',
        title: 'Context Policy',
        text: contextSummary,
        included: true,
        source: 'task_prompt_revision.context_policy_json',
        reason: 'Shows which context sources are visible or required for task runs.',
      },
      {
        slot: 'tool_policy',
        title: 'Tool Policy',
        text: toolSummary,
        included: true,
        source: 'task_prompt_revision.tool_policy_json',
        reason: 'Shows which tools are injected, blocked, or left available.',
      },
      {
        slot: 'validation_contract',
        title: 'Validation Contract',
        text: [
          `Protocol: ${selectedProtocol}`,
          `Required sections: ${requiredSections.length > 0 ? requiredSections.join(', ') : 'none'}`,
          'If the AI cannot produce the deliverable yet, it must leave a visible artifact.',
        ].join('\n'),
        included: true,
        source: 'task_prompt_revision.protocol_policy_json.required_sections',
        reason: 'Describes the closure contract for the selected protocol.',
      },
      {
        slot: 'runtime_safety_rules',
        title: 'Runtime Safety Rules',
        text: DEFAULT_SAFETY_RULES,
        included: true,
        source: 'task_prompt_service.default_safety_rules',
        reason: 'Fixed non-silent-exit contract.',
      },
    ]

    return segments
  }

  private async buildManifest(
    tenantId: string,
    revision: TaskPromptRevision,
    previewProtocol: string
  ) {
    const toolMatrix = await this.getToolMatrix(tenantId, revision)
    const promptSegments = this.buildPromptSegments(revision, previewProtocol)
    const contextSources = revision.context_policy_json.enabled_sources.map((source) => ({
      source,
      label: source.replace(/_/g, ' '),
      included: true,
      reason: revision.context_policy_json.required_sources.includes(source)
        ? 'Required by the current prompt policy.'
        : 'Enabled by the current prompt policy.',
    }))
    for (const source of revision.context_policy_json.blocked_sources) {
      if (!contextSources.some((row) => row.source === source)) {
        contextSources.push({
          source,
          label: source.replace(/_/g, ' '),
          included: false,
          reason: 'Blocked by the current prompt policy.',
        })
      }
    }

    const finalPrompt = [...promptSegments.map((segment) => segment.text), TOOL_REMINDER].join(
      '\n\n'
    )

    return {
      preview_protocol: previewProtocol,
      active_revision_id: revision.id,
      active_revision_hash: revision.revision_hash,
      prompt_segments: promptSegments,
      context_sources: contextSources,
      tool_matrix: toolMatrix,
      final_prompt: finalPrompt,
    } satisfies TaskPromptManifest
  }

  async getState(tenantId: string, previewProtocol = 'execution'): Promise<TaskPromptState> {
    const draft_revision = await this.ensureDraftRevision(tenantId, null)
    const published_revision = await this.getLatestPublishedRevision(tenantId)
    const active_revision = published_revision ?? draft_revision
    const revisions = await this.db
      .selectFrom('task_prompt_revision')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .orderBy('revision_number', 'desc')
      .execute()

    const normalizedRevisions = revisions.map((row) => this.mapRevision(row))
    const manifest = await this.buildManifest(tenantId, active_revision, previewProtocol)

    return {
      draft_revision,
      published_revision,
      active_revision,
      revisions: normalizedRevisions,
      manifest,
    }
  }

  async getActiveRevision(tenantId: string, options: { createIfMissing?: boolean } = {}) {
    const draft = await this.getLatestDraftRevision(tenantId)
    const published = await this.getLatestPublishedRevision(tenantId)
    if (published || draft) return published ?? draft!
    if (options.createIfMissing === false) throw new Error('Task prompt revision is unavailable for preparation.')
    return this.ensureDraftRevision(tenantId, null)
  }

  async upsertDraft(tenantId: string, userProfileId: string | null, input: UpsertTaskPromptInput) {
    const draft = await this.ensureDraftRevision(tenantId, userProfileId)
    const nextName = input.name?.trim() || draft.name
    const nextDescription =
      input.description === undefined ? draft.description : input.description?.trim() || null
    const nextGlobalPrompt =
      input.global_prompt === undefined ? draft.global_prompt : input.global_prompt.trim()
    const nextOverlayPrompt =
      input.overlay_prompt === undefined
        ? draft.overlay_prompt
        : input.overlay_prompt?.trim() || null
    const nextProtocolPolicy = {
      ...draft.protocol_policy_json,
      ...input.protocol_policy_json,
      overlays: {
        ...draft.protocol_policy_json.overlays,
        ...input.protocol_policy_json?.overlays,
      },
      required_sections: {
        ...draft.protocol_policy_json.required_sections,
        ...input.protocol_policy_json?.required_sections,
      },
    } as TaskPromptProtocolPolicy
    const nextToolPolicy = {
      ...draft.tool_policy_json,
      ...input.tool_policy_json,
    } as TaskPromptToolPolicy
    const nextContextPolicy = normalizeTaskPromptContextPolicy({
      ...draft.context_policy_json,
      ...input.context_policy_json,
    })

    const revision_hash = computeRevisionHash({
      tenant_id: tenantId,
      revision_number: draft.revision_number,
      name: nextName,
      description: nextDescription,
      global_prompt: nextGlobalPrompt,
      overlay_prompt: nextOverlayPrompt,
      protocol_policy_json: nextProtocolPolicy,
      tool_policy_json: nextToolPolicy,
      context_policy_json: nextContextPolicy,
    })

    const updated = await this.db
      .updateTable('task_prompt_revision')
      .set({
        name: nextName,
        description: nextDescription,
        global_prompt: nextGlobalPrompt,
        overlay_prompt: nextOverlayPrompt,
        protocol_policy_json: nextProtocolPolicy as any,
        tool_policy_json: nextToolPolicy as any,
        context_policy_json: nextContextPolicy as any,
        revision_hash,
        updated_by_user_profile_id: userProfileId,
        updated_at: new Date(),
      })
      .where('id', '=', draft.id)
      .returningAll()
      .executeTakeFirstOrThrow()

    return this.mapRevision(updated)
  }

  async publishDraft(tenantId: string, userProfileId: string | null) {
    const draft = await this.ensureDraftRevision(tenantId, userProfileId)
    const publishedAt = new Date()
    const published = await this.db
      .updateTable('task_prompt_revision')
      .set({
        status: 'published',
        published_at: publishedAt,
        updated_by_user_profile_id: userProfileId,
        updated_at: publishedAt,
      })
      .where('id', '=', draft.id)
      .returningAll()
      .executeTakeFirstOrThrow()

    const nextDraft = await this.db
      .insertInto('task_prompt_revision')
      .values({
        id: crypto.randomUUID(),
        tenant_id: tenantId,
        revision_number: draft.revision_number + 1,
        status: 'draft',
        name: draft.name,
        description: draft.description,
        global_prompt: draft.global_prompt,
        overlay_prompt: draft.overlay_prompt,
        protocol_policy_json: draft.protocol_policy_json as any,
        tool_policy_json: draft.tool_policy_json as any,
        context_policy_json: draft.context_policy_json as any,
        revision_hash: computeRevisionHash({
          tenant_id: tenantId,
          revision_number: draft.revision_number + 1,
          name: draft.name,
          description: draft.description,
          global_prompt: draft.global_prompt,
          overlay_prompt: draft.overlay_prompt,
          protocol_policy_json: draft.protocol_policy_json,
          tool_policy_json: draft.tool_policy_json,
          context_policy_json: draft.context_policy_json,
        }),
        published_at: null,
        created_by_user_profile_id: userProfileId,
        updated_by_user_profile_id: userProfileId,
        created_at: publishedAt,
        updated_at: publishedAt,
      })
      .returningAll()
      .executeTakeFirstOrThrow()

    return {
      published_revision: this.mapRevision(published),
      draft_revision: this.mapRevision(nextDraft),
    }
  }
}

export const taskPromptService = new TaskPromptService()
