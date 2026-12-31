import crypto from 'crypto'

export interface WorkflowGraphNode {
  id: string
  type: string
  label?: string | null
  position?: { x: number; y: number } | null
  data?: Record<string, unknown> | null
}

export interface WorkflowGraphEdge {
  id: string
  source: string
  target: string
  sourceHandle?: string | null
  targetHandle?: string | null
  data?: Record<string, unknown> | null
}

export interface WorkflowGraph {
  nodes: WorkflowGraphNode[]
  edges: WorkflowGraphEdge[]
  viewport?: Record<string, unknown> | null
  metadata?: Record<string, unknown> | null
}

export interface WorkflowNodeDefinition {
  type_key: string
  display_name: string
  category: string
  input_ports: string[]
  output_ports: string[]
  params_schema_json: Record<string, unknown>
  compile_rule: string
}

export interface ToolValidationRef {
  tool_key: string
  risk_level: string
}

export interface WorkflowValidationContext {
  nodeDefinitions: WorkflowNodeDefinition[]
  tools: ToolValidationRef[]
}

export interface WorkflowValidationResult {
  ok: boolean
  errors: string[]
  warnings: string[]
  entry_node_id: string | null
}

export interface CompiledNode {
  type: string
  config: Record<string, unknown>
  next?: string
  true?: string
  false?: string
  cases?: Record<string, string>
}

export interface WorkflowCompiledIr {
  version: 'ir.v1'
  automation_id: string
  entry: string
  default_hat_id: string | null
  nodes: Record<string, CompiledNode>
}

export interface CompiledAutomationMirror {
  trigger: {
    trigger_type: 'event' | 'schedule' | 'manual'
    event_key: string | null
    schedule_cron: string | null
    schedule_timezone: string | null
    source_provider: string | null
  } | null
  filters: Array<{
    entity_type: string
    conditions: Record<string, unknown>
  }>
  guards: Array<{
    guard_type:
      | 'permission_check'
      | 'rate_limit'
      | 'quiet_hours'
      | 'requires_approval'
      | 'dry_run_only'
    config: Record<string, unknown>
  }>
  actions: Array<{
    action_type: 'ai_agent' | 'system'
    agent_id: string | null
    system_action_key: string | null
    inputs: Record<string, unknown>
    outputs: Record<string, unknown>
  }>
}

export interface WorkflowCompileResult {
  compiled_ir: WorkflowCompiledIr
  compiled_hash: string
  graph_hash: string
  compiler_meta: {
    node_count: number
    edge_count: number
    warnings: string[]
  }
  mirror: CompiledAutomationMirror
}

const TRIGGER_TYPES = new Set(['trigger.manual', 'trigger.schedule', 'trigger.event'])
const ALLOWED_EVENT_KEYS = new Set([
  'email.received',
  'calendar.event.created',
  'calendar.event.updated',
  'task.status_changed',
])
const PAGE_TRIGGER_PREFIX = 'page.hat.button:'
const IF_ELSE_TYPE = 'if_else'
const FOR_EACH_TYPE = 'for_each_item'
const GATE_APPROVAL_TYPE = 'gate.approval'

const TOOL_ALIAS_NODE_MAP: Record<
  string,
  {
    tool_key: string
    default_payload?: Record<string, unknown>
  }
> = {
  'research.hat_context': {
    tool_key: 'hat_onboarding_stage_run',
    default_payload: { stage: 'context' },
  },
  'research.seed_queries': {
    tool_key: 'hat_onboarding_stage_run',
    default_payload: { stage: 'seed_queries' },
  },
  'research.web_search': {
    tool_key: 'hat_onboarding_stage_run',
    default_payload: { stage: 'web_search' },
  },
  'research.extract_pages': {
    tool_key: 'hat_onboarding_stage_run',
    default_payload: { stage: 'extract_pages' },
  },
  'research.extract_linkedin': {
    tool_key: 'hat_onboarding_stage_run',
    default_payload: { stage: 'extract_linkedin' },
  },
  'research.extract_linkedin_playwright': {
    tool_key: 'hat_onboarding_stage_run',
    default_payload: { stage: 'extract_linkedin_playwright' },
  },
  'research.sent_incoming_map': {
    tool_key: 'hat_onboarding_stage_run',
    default_payload: { stage: 'sent_incoming_map' },
  },
  'research.language_keyword_extract': {
    tool_key: 'hat_onboarding_stage_run',
    default_payload: { stage: 'language_keyword_extract' },
  },
  'research.hat_initiative_task_hints': {
    tool_key: 'hat_onboarding_stage_run',
    default_payload: { stage: 'hat_initiative_task_hints' },
  },
  'research.contact_candidate_generate': {
    tool_key: 'hat_onboarding_stage_run',
    default_payload: { stage: 'contact_candidate_generate' },
  },
  'research.association_upsert': {
    tool_key: 'hat_onboarding_stage_run',
    default_payload: { stage: 'association_upsert' },
  },
  'research.normalize_evidence': {
    tool_key: 'hat_onboarding_stage_run',
    default_payload: { stage: 'normalize_evidence' },
  },
  'research.summarize': {
    tool_key: 'hat_onboarding_stage_run',
    default_payload: { stage: 'summarize' },
  },
  'research.persist_report': {
    tool_key: 'hat_onboarding_persist_report',
  },
}

/**
 * AR18: what WorkflowRuntimeService can actually do with a compiled node type. `executable` types
 * have an executor; `pass_through` types are traversed without one (trigger, control, filter,
 * guard and marker nodes). Everything else -- including registered action nodes such as
 * `agent.delegate` that no executor handles -- is `unsupported` and must be rejected visibly, never
 * recorded as a successful skip. Compile-time validation and the runtime share this classification.
 */
const WORKFLOW_EXECUTABLE_NODE_TYPES = new Set(['tool.call', 'ai.decide_to_proposal', 'agent.run'])
const WORKFLOW_PASS_THROUGH_NODE_TYPES = new Set([
  'trigger.manual',
  'trigger.schedule',
  'trigger.event',
  'source.prepared_feed',
  'for_each_item',
  'if_else',
  'switch',
  'set_var',
  'filter.conditions',
  'gate.approval',
  'guard.rate_limit',
  'guard.quiet_hours',
  'guard.permission_check',
  'guard.dry_run_only',
  'stop',
  'note.unmapped_legacy_item',
])

export type WorkflowRuntimeNodeSupport = 'executable' | 'pass_through' | 'unsupported'

/** Classifies a graph or compiled node type by runtime support, after tool-alias resolution. */
export function workflowRuntimeNodeSupport(nodeType: string): WorkflowRuntimeNodeSupport {
  const compiledType = TOOL_ALIAS_NODE_MAP[nodeType] ? 'tool.call' : nodeType
  if (WORKFLOW_EXECUTABLE_NODE_TYPES.has(compiledType)) return 'executable'
  if (WORKFLOW_PASS_THROUGH_NODE_TYPES.has(compiledType)) return 'pass_through'
  return 'unsupported'
}

const RISKY_TOOL_LEVELS = new Set(['mutation', 'destructive', 'high', 'critical'])
const NEGATIVE_EDGE_LABELS = new Set(['false', 'no', '0'])
const POSITIVE_EDGE_LABELS = new Set(['true', 'yes', '1'])

function asObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  return value as Record<string, unknown>
}

function asArray<T>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : []
}

function normalizedBranch(value: unknown): 'true' | 'false' | null {
  if (typeof value !== 'string') return null
  const normalized = value.trim().toLowerCase()
  if (POSITIVE_EDGE_LABELS.has(normalized)) return 'true'
  if (NEGATIVE_EDGE_LABELS.has(normalized)) return 'false'
  return null
}

function resolveToolKeyForNode(node: WorkflowGraphNode): string | null {
  const data = asObject(node.data)
  if (node.type === 'tool.call') {
    return typeof data.tool_key === 'string' && data.tool_key.trim().length > 0
      ? data.tool_key
      : null
  }
  const alias = TOOL_ALIAS_NODE_MAP[node.type]
  return alias?.tool_key ?? null
}

function compileNodeConfig(node: WorkflowGraphNode): {
  type: string
  config: Record<string, unknown>
} {
  const data = asObject(node.data)
  const alias = TOOL_ALIAS_NODE_MAP[node.type]
  if (!alias) {
    return {
      type: node.type,
      config: data,
    }
  }

  const rawPayload = asObject(data.payload)
  const payload = {
    ...(alias.default_payload || {}),
    ...rawPayload,
  }

  return {
    type: 'tool.call',
    config: {
      ...data,
      tool_key: alias.tool_key,
      payload,
    },
  }
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item)).join(',')}]`
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
    a.localeCompare(b)
  )
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(',')}}`
}

export function hashCanonicalJson(value: unknown): string {
  return crypto.createHash('sha256').update(stableStringify(value)).digest('hex')
}

function detectCycle(
  nodes: WorkflowGraphNode[],
  edges: WorkflowGraphEdge[]
): { hasCycle: boolean; cycleNodeId?: string } {
  const nodeById = new Map(nodes.map((node) => [node.id, node]))
  const adjacency = new Map<string, string[]>()
  for (const edge of edges) {
    const source = nodeById.get(edge.source)
    // Allow cyclical structures directly originating from for_each_item loop control.
    if (source?.type === FOR_EACH_TYPE) continue
    const existing = adjacency.get(edge.source) || []
    existing.push(edge.target)
    adjacency.set(edge.source, existing)
  }

  const visiting = new Set<string>()
  const visited = new Set<string>()

  const dfs = (nodeId: string): string | null => {
    if (visiting.has(nodeId)) return nodeId
    if (visited.has(nodeId)) return null
    visiting.add(nodeId)
    for (const next of adjacency.get(nodeId) || []) {
      const cycleAt = dfs(next)
      if (cycleAt) return cycleAt
    }
    visiting.delete(nodeId)
    visited.add(nodeId)
    return null
  }

  for (const node of nodes) {
    const cycleAt = dfs(node.id)
    if (cycleAt) return { hasCycle: true, cycleNodeId: cycleAt }
  }
  return { hasCycle: false }
}

export function validateWorkflowGraph(
  graph: WorkflowGraph,
  context: WorkflowValidationContext
): WorkflowValidationResult {
  const errors: string[] = []
  const warnings: string[] = []

  const nodes = asArray<WorkflowGraphNode>(graph.nodes)
  const edges = asArray<WorkflowGraphEdge>(graph.edges)
  if (nodes.length === 0) {
    errors.push('Graph must include at least one node.')
    return { ok: false, errors, warnings, entry_node_id: null }
  }

  const nodeIds = new Set<string>()
  for (const node of nodes) {
    if (!node.id || typeof node.id !== 'string') {
      errors.push('Every node must have a non-empty id.')
      continue
    }
    if (nodeIds.has(node.id)) {
      errors.push(`Duplicate node id: ${node.id}`)
    }
    nodeIds.add(node.id)
  }

  const definitionSet = new Set(context.nodeDefinitions.map((item) => item.type_key))
  for (const node of nodes) {
    if (!definitionSet.has(node.type)) {
      errors.push(`Unsupported node type "${node.type}" on node "${node.id}".`)
    } else if (workflowRuntimeNodeSupport(node.type) === 'unsupported') {
      errors.push(
        `Node "${node.id}" of type "${node.type}" has no workflow runtime executor and would never run. Remove it or replace it with a supported action.`
      )
    }
  }

  for (const edge of edges) {
    if (!nodeIds.has(edge.source)) {
      errors.push(`Edge "${edge.id}" references missing source node "${edge.source}".`)
    }
    if (!nodeIds.has(edge.target)) {
      errors.push(`Edge "${edge.id}" references missing target node "${edge.target}".`)
    }
  }

  const triggerNodes = nodes.filter((node) => TRIGGER_TYPES.has(node.type))
  if (triggerNodes.length !== 1) {
    errors.push(`Graph must contain exactly one trigger node. Found ${triggerNodes.length}.`)
  }

  for (const triggerNode of triggerNodes) {
    if (triggerNode.type !== 'trigger.event') continue
    const eventKey = String(asObject(triggerNode.data).event_key || '').trim()
    if (!eventKey) {
      errors.push(`trigger.event node "${triggerNode.id}" requires data.event_key.`)
      continue
    }
    const isAllowedPageTrigger = eventKey.startsWith(PAGE_TRIGGER_PREFIX)
    if (!ALLOWED_EVENT_KEYS.has(eventKey) && !isAllowedPageTrigger) {
      errors.push(
        `trigger.event node "${triggerNode.id}" has unsupported event_key "${eventKey}". Allowed: ${[
          ...ALLOWED_EVENT_KEYS,
        ].join(', ')}, or "${PAGE_TRIGGER_PREFIX}<trigger_id>".`
      )
    }
  }

  const cycle = detectCycle(nodes, edges)
  if (cycle.hasCycle) {
    errors.push(`Graph contains a non-loop cycle near node "${cycle.cycleNodeId}".`)
  }

  const outgoingBySource = new Map<string, WorkflowGraphEdge[]>()
  const incomingByTarget = new Map<string, WorkflowGraphEdge[]>()
  for (const edge of edges) {
    outgoingBySource.set(edge.source, [...(outgoingBySource.get(edge.source) || []), edge])
    incomingByTarget.set(edge.target, [...(incomingByTarget.get(edge.target) || []), edge])
  }

  for (const node of nodes) {
    if (node.type !== IF_ELSE_TYPE) continue
    const outgoing = outgoingBySource.get(node.id) || []
    if (outgoing.length !== 2) {
      errors.push(`if_else node "${node.id}" must have exactly 2 outgoing edges.`)
      continue
    }
    const labels = outgoing
      .map((edge) => normalizedBranch(edge.data?.branch ?? edge.sourceHandle))
      .filter(Boolean) as Array<'true' | 'false'>
    const uniqueLabels = new Set(labels)
    if (!(uniqueLabels.has('true') && uniqueLabels.has('false'))) {
      errors.push(
        `if_else node "${node.id}" requires branch labels true/false (edge.data.branch or sourceHandle).`
      )
    }
  }

  const toolRisk = new Map(
    context.tools.map((tool) => [tool.tool_key, tool.risk_level.toLowerCase()])
  )
  const toolNodes = nodes.filter((node) => resolveToolKeyForNode(node) !== null)
  for (const node of toolNodes) {
    const toolKey = resolveToolKeyForNode(node) || ''
    if (!toolKey) {
      errors.push(`Tool node "${node.id}" is missing tool mapping.`)
      continue
    }
    if (!toolRisk.has(toolKey)) {
      errors.push(`Tool node "${node.id}" references unknown tool "${toolKey}".`)
    }
  }

  const riskyToolNodes = toolNodes.filter((node) => {
    const toolKey = resolveToolKeyForNode(node)
    return typeof toolKey === 'string' && RISKY_TOOL_LEVELS.has(toolRisk.get(toolKey) || '')
  })

  if (riskyToolNodes.length > 0) {
    for (const toolNode of riskyToolNodes) {
      const visited = new Set<string>()
      const stack = [toolNode.id]
      let hasApprovalGate = false
      while (stack.length > 0) {
        const current = stack.pop()!
        if (visited.has(current)) continue
        visited.add(current)
        const node = nodes.find((item) => item.id === current)
        if (node?.type === GATE_APPROVAL_TYPE) {
          hasApprovalGate = true
          break
        }
        for (const incomingEdge of incomingByTarget.get(current) || []) {
          stack.push(incomingEdge.source)
        }
      }
      if (!hasApprovalGate) {
        errors.push(
          `Risky tool node "${toolNode.id}" requires a gate.approval node upstream for mutation/destructive execution.`
        )
      }
    }
  }

  const aiDecideNodes = nodes.filter((node) => node.type === 'ai.decide_to_proposal')
  for (const node of aiDecideNodes) {
    const data = asObject(node.data)
    if (typeof data.agent_id !== 'string' && typeof data.hat_id !== 'string') {
      errors.push(`ai.decide_to_proposal node "${node.id}" requires data.agent_id or data.hat_id.`)
    }
  }

  for (const node of nodes.filter((item) => item.type === 'agent.run')) {
    const data = asObject(node.data)
    if (typeof data.text !== 'string' || !data.text.trim()) {
      errors.push(`agent.run node "${node.id}" requires data.text.`)
    }
    if (typeof data.holder_agent_id !== 'string') {
      errors.push(`agent.run node "${node.id}" requires data.holder_agent_id.`)
    }
    // The agent's end finalizes the automation run, so nothing can execute after this node.
    const followsWithWork = edges.some((edge) => edge.source === node.id &&
      nodes.find((item) => item.id === edge.target)?.type !== 'stop')
    if (followsWithWork) errors.push(`agent.run node "${node.id}" can only be followed by stop.`)
  }

  const entryNodeId = triggerNodes[0]?.id ?? null
  return {
    ok: errors.length === 0,
    errors,
    warnings,
    entry_node_id: entryNodeId,
  }
}

function mapTrigger(node: WorkflowGraphNode): CompiledAutomationMirror['trigger'] {
  const data = asObject(node.data)
  if (node.type === 'trigger.schedule') {
    return {
      trigger_type: 'schedule',
      event_key: null,
      schedule_cron: typeof data.schedule_cron === 'string' ? data.schedule_cron : '*/5 * * * *',
      schedule_timezone:
        typeof data.schedule_timezone === 'string' ? data.schedule_timezone : 'UTC',
      source_provider: typeof data.source_provider === 'string' ? data.source_provider : null,
    }
  }
  if (node.type === 'trigger.event') {
    return {
      trigger_type: 'event',
      event_key: typeof data.event_key === 'string' ? data.event_key : 'email.received',
      schedule_cron: null,
      schedule_timezone: null,
      source_provider: typeof data.source_provider === 'string' ? data.source_provider : null,
    }
  }
  return {
    trigger_type: 'manual',
    event_key: null,
    schedule_cron: null,
    schedule_timezone: null,
    source_provider: typeof data.source_provider === 'string' ? data.source_provider : null,
  }
}

function mapGuards(nodes: WorkflowGraphNode[]): CompiledAutomationMirror['guards'] {
  const guards: CompiledAutomationMirror['guards'] = []
  for (const node of nodes) {
    const config = asObject(node.data)
    if (node.type === GATE_APPROVAL_TYPE) {
      guards.push({
        guard_type: 'requires_approval',
        config,
      })
    } else if (node.type === 'guard.rate_limit') {
      guards.push({
        guard_type: 'rate_limit',
        config,
      })
    } else if (node.type === 'guard.quiet_hours') {
      guards.push({
        guard_type: 'quiet_hours',
        config,
      })
    } else if (node.type === 'guard.permission_check') {
      guards.push({
        guard_type: 'permission_check',
        config,
      })
    } else if (node.type === 'guard.dry_run_only') {
      guards.push({
        guard_type: 'dry_run_only',
        config,
      })
    }
  }
  return guards
}

function mapFilters(nodes: WorkflowGraphNode[]): CompiledAutomationMirror['filters'] {
  return nodes
    .filter((node) => node.type === 'filter.conditions')
    .map((node) => {
      const data = asObject(node.data)
      return {
        entity_type:
          typeof data.entity_type === 'string' && data.entity_type.trim().length > 0
            ? data.entity_type
            : 'prepared_feed_item',
        conditions: asObject(data.conditions),
      }
    })
}

function mapActions(nodes: WorkflowGraphNode[]): CompiledAutomationMirror['actions'] {
  const actions: CompiledAutomationMirror['actions'] = []

  for (const node of nodes) {
    const data = asObject(node.data)
    if (node.type === 'ai.decide_to_proposal') {
      actions.push({
        action_type: 'ai_agent',
        agent_id: typeof data.agent_id === 'string' ? data.agent_id : null,
        system_action_key: null,
        inputs: data,
        outputs: {},
      })
      continue
    }

    if (node.type === 'agent.run') {
      actions.push({
        action_type: 'ai_agent',
        agent_id: typeof data.holder_agent_id === 'string' ? data.holder_agent_id : null,
        system_action_key: null,
        inputs: data,
        outputs: {},
      })
      continue
    }

    if (resolveToolKeyForNode(node)) {
      const toolKey = resolveToolKeyForNode(node)
      actions.push({
        action_type: 'system',
        agent_id: null,
        system_action_key: typeof toolKey === 'string' ? toolKey : null,
        inputs: data,
        outputs: {},
      })
      continue
    }

    if (
      node.type === 'verify.basic' ||
      node.type === 'learn.candidate' ||
      node.type === 'agent.delegate'
    ) {
      actions.push({
        action_type: 'system',
        agent_id: null,
        system_action_key: node.type,
        inputs: data,
        outputs: {},
      })
    }
  }

  return actions
}

function branchLabel(edge: WorkflowGraphEdge): 'true' | 'false' | null {
  return normalizedBranch(edge.data?.branch ?? edge.sourceHandle)
}

export function compileWorkflowNodes(nodes: WorkflowGraphNode[], edges: WorkflowGraphEdge[]) {
  const outgoingBySource = new Map<string, WorkflowGraphEdge[]>()
  for (const edge of edges) {
    outgoingBySource.set(edge.source, [...(outgoingBySource.get(edge.source) || []), edge])
  }

  const compiledNodes: Record<string, CompiledNode> = {}
  for (const node of nodes) {
    const outgoing = [...(outgoingBySource.get(node.id) || [])].sort((a, b) =>
      a.id.localeCompare(b.id)
    )
    const compiledInput = compileNodeConfig(node)
    const compiledNode: CompiledNode = {
      type: compiledInput.type,
      config: compiledInput.config,
    }

    if (node.type === IF_ELSE_TYPE) {
      for (const edge of outgoing) {
        const branch = branchLabel(edge)
        if (branch === 'true') compiledNode.true = edge.target
        if (branch === 'false') compiledNode.false = edge.target
      }
    } else if (node.type === 'switch') {
      const cases: Record<string, string> = {}
      for (const edge of outgoing) {
        const keyRaw = edge.sourceHandle ?? asObject(edge.data).case
        const key = typeof keyRaw === 'string' && keyRaw.trim().length > 0 ? keyRaw : 'default'
        cases[key] = edge.target
      }
      compiledNode.cases = cases
    } else if (outgoing.length > 0) {
      compiledNode.next = outgoing[0].target
    }

    compiledNodes[node.id] = compiledNode
  }

  return compiledNodes
}

export function compileWorkflowGraph(
  automationId: string,
  graph: WorkflowGraph,
  context: WorkflowValidationContext
): WorkflowCompileResult {
  const validation = validateWorkflowGraph(graph, context)
  if (!validation.ok || !validation.entry_node_id) {
    throw new Error(`Workflow graph validation failed: ${validation.errors.join(' | ')}`)
  }

  const nodes = asArray<WorkflowGraphNode>(graph.nodes)
  const edges = asArray<WorkflowGraphEdge>(graph.edges)
  const compiledNodes = compileWorkflowNodes(nodes, edges)

  const triggerNode = nodes.find((node) => node.id === validation.entry_node_id)!
  const trigger = mapTrigger(triggerNode)
  const filters = mapFilters(nodes)
  const guards = mapGuards(nodes)
  const actions = mapActions(nodes)

  const decideNodeWithHat = nodes.find(
    (node) =>
      node.type === 'ai.decide_to_proposal' && typeof asObject(node.data).hat_id === 'string'
  )
  const defaultHatId = decideNodeWithHat
    ? (asObject(decideNodeWithHat.data).hat_id as string)
    : null

  const compiledIr: WorkflowCompiledIr = {
    version: 'ir.v1',
    automation_id: automationId,
    entry: validation.entry_node_id,
    default_hat_id: defaultHatId,
    nodes: compiledNodes,
  }

  return {
    compiled_ir: compiledIr,
    compiled_hash: hashCanonicalJson(compiledIr),
    graph_hash: hashCanonicalJson(graph),
    compiler_meta: {
      node_count: nodes.length,
      edge_count: edges.length,
      warnings: validation.warnings,
    },
    mirror: {
      trigger,
      filters,
      guards,
      actions,
    },
  }
}
