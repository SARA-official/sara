import { describe, expect, it } from 'vitest'

import {
  admitWorkPlannerFanout,
  describeWorkPlannerFanoutBudgetExhaustion,
  resolveWorkPlannerFanoutBudget,
  workPlannerNodeDepth,
} from './WorkPlannerFanoutBudget'
import type { WorkPlannerDynamicChildNodePlan } from './types'

function child(nodeKey: string, dependsOn: string[] = []): WorkPlannerDynamicChildNodePlan {
  return {
    expansion_key: `expansion/${nodeKey}`,
    node_key: nodeKey,
    node_type: 'candidate_discovery',
    execution_pool: 'database',
    depends_on: dependsOn,
    input: {},
  }
}

describe('resolveWorkPlannerFanoutBudget', () => {
  it.each(['targeted', 'sufficient', 'exhaustive'])('leaves Evidence Research %s coverage unbounded despite finite env budgets', coverageGoal => {
    const budget = resolveWorkPlannerFanoutBudget({ capabilityId: 'workspace.evidence-research', coverageGoal,
      env: { SARA_WORKPLANNER_NODE_BUDGET_EXHAUSTIVE: '60', SARA_WORKPLANNER_DEPTH_BUDGET_EXHAUSTIVE: '60' } })
    const children = Array.from({ length: 65 }, (_, index) => child(`continuation-${index}`))
    expect(budget).toBeNull()
    expect(admitWorkPlannerFanout({ budget, existingNodeKeys: new Set(), existingNodeCount: 60,
      parentDepth: 60, children })).toEqual({ admitted: children, refused: [], refusal_reason: null })
  })

  it('retains finite budgets for other capabilities declaring coverage', () => {
    expect(resolveWorkPlannerFanoutBudget({ capabilityId: 'workspace.case-research', coverageGoal: 'exhaustive', env: {} }))
      .toEqual({ coverage_goal: 'exhaustive', max_nodes: 60, max_depth: 4 })
  })

  it('binds per coverage goal and leaves goal-less runs unbudgeted', () => {
    expect(resolveWorkPlannerFanoutBudget({ coverageGoal: 'sufficient', env: {} })).toEqual({
      coverage_goal: 'sufficient',
      max_nodes: 12,
      max_depth: 2,
    })
    expect(resolveWorkPlannerFanoutBudget({ coverageGoal: 'exhaustive', env: {} })).toEqual({
      coverage_goal: 'exhaustive',
      max_nodes: 60,
      max_depth: 4,
    })
    // The proof that legitimately deep research is untouched by anything but its
    // own goal, and that capabilities recording no goal keep expanding as before.
    expect(resolveWorkPlannerFanoutBudget({ coverageGoal: undefined, env: {} })).toBeNull()
    expect(resolveWorkPlannerFanoutBudget({ coverageGoal: 'bounded', env: {} })).toBeNull()
  })

  it('honours env overrides and clamps nonsense back to the default', () => {
    expect(
      resolveWorkPlannerFanoutBudget({
        coverageGoal: 'sufficient',
        env: {
          SARA_WORKPLANNER_NODE_BUDGET_SUFFICIENT: '30',
          SARA_WORKPLANNER_DEPTH_BUDGET_SUFFICIENT: '3',
        },
      })
    ).toEqual({ coverage_goal: 'sufficient', max_nodes: 30, max_depth: 3 })

    expect(
      resolveWorkPlannerFanoutBudget({
        coverageGoal: 'exhaustive',
        env: { SARA_WORKPLANNER_NODE_BUDGET_EXHAUSTIVE: 'not-a-number' },
      })?.max_nodes
    ).toBe(60)

    expect(
      resolveWorkPlannerFanoutBudget({
        coverageGoal: 'exhaustive',
        env: { SARA_WORKPLANNER_NODE_BUDGET_EXHAUSTIVE: '0' },
      })?.max_nodes
    ).toBe(1)
  })
})

describe('workPlannerNodeDepth', () => {
  it('counts static plan nodes as depth 0 and stops at a cycle', () => {
    const nodes = new Map([
      ['root', { parent_node_id: null }],
      ['a', { parent_node_id: 'root' }],
      ['b', { parent_node_id: 'a' }],
      ['loop-1', { parent_node_id: 'loop-2' }],
      ['loop-2', { parent_node_id: 'loop-1' }],
    ])
    expect(workPlannerNodeDepth(nodes, 'root')).toBe(0)
    expect(workPlannerNodeDepth(nodes, 'a')).toBe(1)
    expect(workPlannerNodeDepth(nodes, 'b')).toBe(2)
    expect(workPlannerNodeDepth(nodes, 'loop-1')).toBe(1)
    expect(workPlannerNodeDepth(nodes, 'missing')).toBe(0)
  })
})

describe('admitWorkPlannerFanout', () => {
  const sufficient = resolveWorkPlannerFanoutBudget({ coverageGoal: 'sufficient', env: {} })

  it('admits everything when the run declares no coverage goal', () => {
    const children = [child('a'), child('b'), child('c')]
    const admission = admitWorkPlannerFanout({
      budget: null,
      existingNodeKeys: new Set(),
      existingNodeCount: 500,
      parentDepth: 9,
      children,
    })
    expect(admission.admitted).toHaveLength(3)
    expect(admission.refused).toHaveLength(0)
    expect(admission.refusal_reason).toBeNull()
  })

  it('refuses fresh children once the node budget is spent', () => {
    const admission = admitWorkPlannerFanout({
      budget: sufficient,
      existingNodeKeys: new Set(),
      existingNodeCount: 10,
      parentDepth: 0,
      children: [child('a'), child('b'), child('c'), child('d')],
    })
    expect(admission.admitted.map((entry) => entry.node_key)).toEqual(['a', 'b'])
    expect(admission.refused.map((entry) => entry.node_key)).toEqual(['c', 'd'])
    expect(admission.refusal_reason).toBe('node_budget')
  })

  it('refuses a generation past the depth budget even with node budget to spare', () => {
    const admission = admitWorkPlannerFanout({
      budget: sufficient,
      existingNodeKeys: new Set(),
      existingNodeCount: 1,
      parentDepth: 2,
      children: [child('frontier')],
    })
    expect(admission.admitted).toHaveLength(0)
    expect(admission.refusal_reason).toBe('depth_budget')
  })

  it('never charges a re-proposed child against the budget', () => {
    // The Evidence Research source_partition governor re-proposes its whole
    // child set every poll cycle, and the dynamic dependency barrier merges
    // those keys into dossier_reduction each time.
    const admission = admitWorkPlannerFanout({
      budget: sufficient,
      existingNodeKeys: new Set(['a', 'b']),
      existingNodeCount: 12,
      parentDepth: 1,
      children: [child('a'), child('b')],
    })
    expect(admission.admitted.map((entry) => entry.node_key)).toEqual(['a', 'b'])
    expect(admission.refused).toHaveLength(0)
    expect(admission.refusal_reason).toBeNull()
  })

  it('does not admit a child whose same-batch dependency was refused', () => {
    const admission = admitWorkPlannerFanout({
      budget: sufficient,
      existingNodeKeys: new Set(),
      existingNodeCount: 11,
      parentDepth: 0,
      children: [child('start'), child('wait', ['start']), child('other-start')],
    })
    expect(admission.admitted.map((entry) => entry.node_key)).toEqual(['start'])
    // `wait` would be unclaimable without `start`; `other-start` has no budget.
    expect(admission.refused.map((entry) => entry.node_key)).toEqual(['wait', 'other-start'])
  })

  it('keeps a dependency on an already-existing node satisfiable', () => {
    const admission = admitWorkPlannerFanout({
      budget: sufficient,
      existingNodeKeys: new Set(['source_partition']),
      existingNodeCount: 5,
      parentDepth: 0,
      children: [child('discovery', ['source_partition'])],
    })
    expect(admission.admitted.map((entry) => entry.node_key)).toEqual(['discovery'])
  })
})

describe('describeWorkPlannerFanoutBudgetExhaustion', () => {
  it('names the goal that bound and the one move that lifts it', () => {
    const sentence = describeWorkPlannerFanoutBudgetExhaustion({
      budget: { coverage_goal: 'sufficient', max_nodes: 12, max_depth: 2 },
      reason: 'node_budget',
      existingNodeCount: 12,
      refusedNodeCount: 4,
    })
    expect(sentence).toContain("'sufficient'")
    expect(sentence).toContain('12-node limit')
    expect(sentence).toContain("coverage_goal 'exhaustive'")
    // No phantom advice: recovery text never tells the reader to narrow by
    // people, dates or documents when nothing proves a narrower read would help.
    expect(sentence).not.toContain('people, dates')
  })

  it('does not tell an exhaustive run to ask exhaustively again', () => {
    const sentence = describeWorkPlannerFanoutBudgetExhaustion({
      budget: { coverage_goal: 'exhaustive', max_nodes: 60, max_depth: 4 },
      reason: 'depth_budget',
      existingNodeCount: 41,
      refusedNodeCount: 2,
    })
    expect(sentence).toContain('depth 4 limit')
    expect(sentence).not.toContain("coverage_goal 'exhaustive'")
    expect(sentence).toContain('Narrow the question')
  })
})
