import type { WorkPlannerDynamicChildNodePlan } from './types'

/**
 * Hard fan-out ceiling for one WorkPlanner run, derived from the coverage goal
 * the model actually asked for.
 *
 * Why this exists, measured rather than assumed. Evidence Research run
 * 51e58d9b (2026-08-31 02:37) carried `coverage_goal: sufficient` correctly
 * through every layer -- `tool_broker_run.intent_json.coverage_goal`,
 * `plan_json.metadata.coverage_goal`, and
 * `coverage_json.execution_policy.effective_coverage_goal` all read
 * `sufficient` -- and still grew to 90 nodes over 49 minutes. The goal was
 * never lost in transit; it was recorded and then never enforced on fan-out.
 * `source_partition` expands into a fresh `source_partition` per frontier
 * generation (EvidenceResearchWorkPlannerNodeExecutors.ts frontier expansion),
 * so depth was unbounded and every generation multiplied the node count.
 *
 * The existing `RecallGovernor` bounds candidates drained and wall clock. It
 * does not bound the shape of the graph, which is the dimension that ran away.
 * This module adds exactly that dimension and nothing else.
 *
 * Evidence Research ends by coverage and liveness, never by graph size or depth.
 * Its capability therefore resolves to `null`, including when an older run carries
 * a coverage goal or environment budget. Other capabilities retain these budgets.
 */
export type WorkPlannerFanoutCoverageGoal = 'targeted' | 'sufficient' | 'exhaustive'

export interface WorkPlannerFanoutBudget {
  coverage_goal: WorkPlannerFanoutCoverageGoal
  /** Total nodes the run may hold, static plan nodes included. */
  max_nodes: number
  /** Deepest expansion generation, counting static plan nodes as depth 0. */
  max_depth: number
}

export type WorkPlannerFanoutRefusalReason = 'node_budget' | 'depth_budget'

export interface WorkPlannerFanoutAdmission {
  admitted: WorkPlannerDynamicChildNodePlan[]
  refused: WorkPlannerDynamicChildNodePlan[]
  refusal_reason: WorkPlannerFanoutRefusalReason | null
}

interface FanoutBudgetDefaults {
  nodes: number
  depth: number
  nodesEnvKey: string
  depthEnvKey: string
}

/**
 * `exhaustive` keeps room for two frontier generations on top of the static
 * plan, which is what the two runs that produced usable answers actually used.
 * `sufficient` is the incident's goal and gets the tight shape the owner asked
 * for. `targeted` names explicit sources, so it never needs to expand wide.
 */
const FANOUT_BUDGET_DEFAULTS: Record<WorkPlannerFanoutCoverageGoal, FanoutBudgetDefaults> = {
  targeted: {
    nodes: 12,
    depth: 2,
    nodesEnvKey: 'SARA_WORKPLANNER_NODE_BUDGET_TARGETED',
    depthEnvKey: 'SARA_WORKPLANNER_DEPTH_BUDGET_TARGETED',
  },
  sufficient: {
    nodes: 12,
    depth: 2,
    nodesEnvKey: 'SARA_WORKPLANNER_NODE_BUDGET_SUFFICIENT',
    depthEnvKey: 'SARA_WORKPLANNER_DEPTH_BUDGET_SUFFICIENT',
  },
  exhaustive: {
    nodes: 60,
    depth: 4,
    nodesEnvKey: 'SARA_WORKPLANNER_NODE_BUDGET_EXHAUSTIVE',
    depthEnvKey: 'SARA_WORKPLANNER_DEPTH_BUDGET_EXHAUSTIVE',
  },
}

function boundedEnvInt(
  env: NodeJS.ProcessEnv,
  key: string,
  fallback: number,
  min: number,
  max: number
): number {
  const raw = env[key]
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback
  const parsed = Number(raw)
  if (!Number.isFinite(parsed)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(parsed)))
}

export function isWorkPlannerFanoutCoverageGoal(
  value: unknown
): value is WorkPlannerFanoutCoverageGoal {
  return value === 'targeted' || value === 'sufficient' || value === 'exhaustive'
}

/**
 * Resolves the budget for a run, or `null` when the run declares no coverage
 * goal. `null` means "expand as before" -- never "expand nothing".
 */
export function resolveWorkPlannerFanoutBudget(input: {
  capabilityId?: string
  coverageGoal: unknown
  env?: NodeJS.ProcessEnv
}): WorkPlannerFanoutBudget | null {
  if (input.capabilityId === 'workspace.evidence-research') return null
  if (!isWorkPlannerFanoutCoverageGoal(input.coverageGoal)) return null
  const env = input.env ?? process.env
  const defaults = FANOUT_BUDGET_DEFAULTS[input.coverageGoal]
  return {
    coverage_goal: input.coverageGoal,
    max_nodes: boundedEnvInt(env, defaults.nodesEnvKey, defaults.nodes, 1, 5_000),
    max_depth: boundedEnvInt(env, defaults.depthEnvKey, defaults.depth, 1, 64),
  }
}

/**
 * Depth of a node, counting static plan nodes (no parent) as 0. The parent
 * chain is walked defensively: a cycle or a dangling parent stops the walk
 * rather than looping.
 */
export function workPlannerNodeDepth(
  nodesById: ReadonlyMap<string, { parent_node_id: string | null }>,
  nodeId: string
): number {
  let depth = 0
  let current = nodesById.get(nodeId)
  const seen = new Set<string>([nodeId])
  while (current?.parent_node_id) {
    const parentId = current.parent_node_id
    if (seen.has(parentId)) break
    seen.add(parentId)
    depth += 1
    current = nodesById.get(parentId)
    if (!current) break
  }
  return depth
}

/**
 * Decides which proposed children a run may still afford.
 *
 * Three rules, in order:
 *
 * 1. A child whose `node_key` already exists costs nothing. The Evidence
 *    Research `source_partition` governor re-proposes its whole child set on
 *    every poll cycle, and the dynamic dependency barrier merges those keys
 *    into `dossier_reduction.depends_on` each time. Charging re-proposals
 *    against the budget would refuse the run's own bookkeeping and strand the
 *    barrier.
 * 2. Depth binds before count. A child one generation past `max_depth` is
 *    refused however much node budget is left -- unbounded recursion is the
 *    runaway shape, and a wide-but-shallow graph is the affordable one.
 * 3. Fresh children are admitted in proposal order until the node budget is
 *    spent, and only while their same-batch dependencies were admitted too.
 *    Admitting `extraction_job_wait` after refusing the `extraction_job_start`
 *    it depends on would leave a node that can never become claimable.
 */
export function admitWorkPlannerFanout(input: {
  budget: WorkPlannerFanoutBudget | null
  existingNodeKeys: ReadonlySet<string>
  existingNodeCount: number
  parentDepth: number
  children: readonly WorkPlannerDynamicChildNodePlan[]
}): WorkPlannerFanoutAdmission {
  const children = [...input.children]
  if (!input.budget) {
    return { admitted: children, refused: [], refusal_reason: null }
  }

  const admitted: WorkPlannerDynamicChildNodePlan[] = []
  const refused: WorkPlannerDynamicChildNodePlan[] = []
  const freshKeys = new Set(
    children.map((child) => child.node_key).filter((key) => !input.existingNodeKeys.has(key))
  )
  const admittedFreshKeys = new Set<string>()
  let refusalReason: WorkPlannerFanoutRefusalReason | null = null

  const childDepth = input.parentDepth + 1
  const depthExceeded = childDepth > input.budget.max_depth
  const remainingNodes = Math.max(0, input.budget.max_nodes - input.existingNodeCount)

  for (const child of children) {
    if (input.existingNodeKeys.has(child.node_key)) {
      admitted.push(child)
      continue
    }
    if (depthExceeded) {
      refused.push(child)
      refusalReason = refusalReason ?? 'depth_budget'
      continue
    }
    if (admittedFreshKeys.size >= remainingNodes) {
      refused.push(child)
      refusalReason = refusalReason ?? 'node_budget'
      continue
    }
    const unmetSiblingDependency = (child.depends_on ?? []).some(
      (dependency) => freshKeys.has(dependency) && !admittedFreshKeys.has(dependency)
    )
    if (unmetSiblingDependency) {
      refused.push(child)
      refusalReason = refusalReason ?? 'node_budget'
      continue
    }
    admitted.push(child)
    admittedFreshKeys.add(child.node_key)
  }

  return { admitted, refused, refusal_reason: refusalReason }
}

/**
 * The disclosure a refused expansion writes onto the run, and the sentence the
 * final pack shows the model. It names the goal that bound, what it cost, and
 * the one move that lifts it -- never a phantom instruction.
 */
export function describeWorkPlannerFanoutBudgetExhaustion(input: {
  budget: WorkPlannerFanoutBudget
  reason: WorkPlannerFanoutRefusalReason
  existingNodeCount: number
  refusedNodeCount: number
}): string {
  const cause =
    input.reason === 'depth_budget'
      ? `expansion reached the depth ${input.budget.max_depth} limit`
      : `the run reached its ${input.budget.max_nodes}-node limit at ${input.existingNodeCount} nodes`
  const nextMove =
    input.budget.coverage_goal === 'exhaustive'
      ? 'Narrow the question or split it, then ask again.'
      : "Ask again with coverage_goal 'exhaustive' for the wider search."
  return `Research breadth was capped by the '${input.budget.coverage_goal}' coverage goal: ${cause}, so ${input.refusedNodeCount} further branch(es) were not opened. The answer covers what was already gathered. ${nextMove}`
}
