import { describe, expect, it } from 'vitest'

import {
  compileWorkflowGraph,
  type CompiledAutomationMirror,
  type WorkflowValidationContext,
} from './graphCompiler'
import {
  assertLegacyActionsSupported,
  buildLegacyGraphFromAutomation,
  decideLegacyBackfillWrite,
  decideLegacyGraphWrite,
  isLegacyOwnedGraph,
  riskyToolKeysFromCatalog,
  type LegacyAutomationAction,
  type LegacyAutomationDefinition,
} from './legacyAutomationGraph'

const TOOLS = [
  { tool_key: 'tasks.create', risk_level: 'mutation' },
  { tool_key: 'proposals.create', risk_level: 'mutation' },
  { tool_key: 'web_search', risk_level: 'read' },
  { tool_key: 'timeline_query', risk_level: 'read' },
]

function definition(type_key: string, category: string) {
  return {
    type_key,
    display_name: type_key,
    category,
    input_ports: ['in'],
    output_ports: ['next'],
    params_schema_json: {},
    compile_rule: 'test',
  }
}

const CONTEXT: WorkflowValidationContext = {
  nodeDefinitions: [
    definition('trigger.manual', 'trigger'),
    definition('trigger.schedule', 'trigger'),
    definition('trigger.event', 'trigger'),
    definition('filter.conditions', 'filter'),
    definition('gate.approval', 'guard'),
    definition('guard.rate_limit', 'guard'),
    definition('guard.quiet_hours', 'guard'),
    definition('guard.permission_check', 'guard'),
    definition('guard.dry_run_only', 'guard'),
    definition('ai.decide_to_proposal', 'decide'),
    definition('tool.call', 'act'),
    definition('verify.basic', 'verify'),
    definition('learn.candidate', 'learn'),
    definition('agent.delegate', 'act'),
    definition('note.unmapped_legacy_item', 'control'),
    definition('stop', 'control'),
  ],
  tools: TOOLS,
}

/**
 * Representative legacy automations: every trigger type, filters, each mapped guard type, agent
 * and system actions, both renamed legacy keys, a risky tool with and without an approval guard,
 * and an action the translator cannot map.
 */
const CORPUS: LegacyAutomationDefinition[] = [
  {
    id: 'auto-event',
    trigger: {
      trigger_type: 'event',
      event_key: 'email.received',
      schedule_cron: null,
      schedule_timezone: null,
      source_provider: 'gmail',
    },
    filters: [{ entity_type: 'email_message', conditions: { from_contains: 'example.com' } }],
    guards: [
      { guard_type: 'rate_limit', config: { max_per_hour: 5 } },
      { guard_type: 'quiet_hours', config: { from: '22:00', to: '06:00' } },
    ],
    actions: [
      { action_type: 'ai_agent', agent_id: 'agent-1', inputs: { goal: 'triage' } },
      { action_type: 'system', system_action_key: 'task.create', inputs: { title: 'Follow up' } },
    ],
  },
  {
    id: 'auto-schedule',
    trigger: {
      trigger_type: 'schedule',
      event_key: null,
      schedule_cron: '0 7 * * 1',
      schedule_timezone: 'Europe/Vienna',
      source_provider: null,
    },
    filters: [],
    guards: [
      { guard_type: 'requires_approval', config: { approver: 'owner' } },
      { guard_type: 'permission_check', config: { scope: 'tasks' } },
      { guard_type: 'dry_run_only', config: {} },
    ],
    actions: [
      { action_type: 'system', system_action_key: 'proposal.generate', inputs: { kind: 'weekly' } },
      { action_type: 'system', system_action_key: ' web_search ', inputs: { q: 'news' } },
    ],
  },
  {
    id: 'auto-manual',
    trigger: {
      trigger_type: 'manual',
      event_key: null,
      schedule_cron: null,
      schedule_timezone: null,
      source_provider: null,
    },
    filters: [
      { entity_type: 'task', conditions: {} },
      { entity_type: 'note', conditions: { tag: 'x' } },
    ],
    guards: [],
    actions: [
      { action_type: 'system', system_action_key: '', inputs: { lost: true } },
      { action_type: 'system', system_action_key: 'timeline_query', inputs: { days: 7 } },
    ],
  },
  {
    id: 'auto-unknown-guard',
    trigger: {
      trigger_type: 'manual',
      event_key: null,
      schedule_cron: null,
      schedule_timezone: null,
      source_provider: null,
    },
    filters: [{ entity_type: 'task', conditions: { status: 'todo' } }],
    guards: [
      { guard_type: 'business_hours_only', config: { tz: 'UTC' } },
      { guard_type: 'rate_limit', config: { max_per_hour: 1 } },
    ],
    actions: [{ action_type: 'system', system_action_key: 'timeline_query', inputs: {} }],
  },
]

/** Legacy guard type -> graph node type, pinned independently of the translator. */
const DOCUMENTED_GUARD_NODE_TYPES: Record<string, string> = {
  requires_approval: 'gate.approval',
  rate_limit: 'guard.rate_limit',
  quiet_hours: 'guard.quiet_hours',
  permission_check: 'guard.permission_check',
  dry_run_only: 'guard.dry_run_only',
}

const DOCUMENTED_TRIGGER_NODE_TYPES: Record<string, string> = {
  event: 'trigger.event',
  schedule: 'trigger.schedule',
  manual: 'trigger.manual',
}

/**
 * The legacy key renames ACT-09 documents, pinned here independently of the translator: deriving
 * the expectation from the translator's own mapping would make a changed mapping invisible.
 */
const DOCUMENTED_LEGACY_KEY_RENAMES: Record<string, string> = {
  'task.create': 'tasks.create',
  'proposal.generate': 'proposals.create',
}

function expectedToolKey(systemActionKey: string | null | undefined): string {
  const key = (systemActionKey ?? '').trim()
  return DOCUMENTED_LEGACY_KEY_RENAMES[key] ?? key
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

/** The legacy-row view of one mirror action the canonical compiler projects. */
function legacyViewOfMirrorAction(action: CompiledAutomationMirror['actions'][number]) {
  const inputs = asRecord(action.inputs)
  if (action.action_type === 'ai_agent') {
    const rest = Object.fromEntries(Object.entries(inputs).filter(([key]) => key !== 'agent_id'))
    return { action_type: 'ai_agent', agent_id: action.agent_id, key: null, inputs: rest }
  }
  return {
    action_type: 'system',
    agent_id: null,
    key: action.system_action_key,
    inputs: asRecord(inputs.payload),
  }
}

/** What the legacy row asks for, in the same view, after ACT-09's documented key renames. */
function expectedLegacyViewOf(action: LegacyAutomationAction) {
  if (action.action_type === 'ai_agent') {
    return {
      action_type: 'ai_agent',
      agent_id: action.agent_id ?? null,
      key: null,
      inputs: asRecord(action.inputs),
    }
  }
  return {
    action_type: 'system',
    agent_id: null,
    key: expectedToolKey(action.system_action_key),
    inputs: asRecord(action.inputs),
  }
}

describe('AR18-AC02 canonical/legacy equivalence of the workflow definition', () => {
  const risky = riskyToolKeysFromCatalog(TOOLS)

  for (const legacy of CORPUS) {
    it(`compiled graph projects back to the legacy rows of ${legacy.id}`, () => {
      const { graph, unmappedItems } = buildLegacyGraphFromAutomation(legacy, risky)
      const { mirror, compiled_ir } = compileWorkflowGraph(legacy.id, graph, CONTEXT)

      // Trigger: the same trigger type and parameters.
      expect(mirror.trigger).toEqual({
        trigger_type: legacy.trigger?.trigger_type,
        event_key: legacy.trigger?.event_key ?? null,
        schedule_cron: legacy.trigger?.schedule_cron ?? null,
        schedule_timezone: legacy.trigger?.schedule_timezone ?? null,
        source_provider: legacy.trigger?.source_provider ?? null,
      })

      // Filters: every filter, in order, with its conditions.
      expect(mirror.filters).toEqual(
        legacy.filters.map((filter) => ({
          entity_type: filter.entity_type,
          conditions: asRecord(filter.conditions),
        }))
      )

      // Guards: every known legacy guard, plus exactly one approval gate when a risky tool runs
      // without an approval guard -- the one deliberate addition of the translation. An unknown
      // guard type is never projected, and never silently dropped either (see unmapped below).
      const knownGuards = legacy.guards.filter(
        (guard) => DOCUMENTED_GUARD_NODE_TYPES[guard.guard_type] !== undefined
      )
      const unknownGuards = legacy.guards.filter((guard) => !knownGuards.includes(guard))
      const translatedActionKeys = legacy.actions
        .filter((action) => action.action_type !== 'ai_agent' && action.system_action_key?.trim())
        .map((action) => expectedToolKey(action.system_action_key))
      const needsAutoApproval =
        !legacy.guards.some((guard) => guard.guard_type === 'requires_approval') &&
        translatedActionKeys.some((key) => risky.has(key))
      expect(mirror.guards).toEqual([
        ...knownGuards.map((guard) => ({
          guard_type: guard.guard_type,
          config: asRecord(guard.config),
        })),
        ...(needsAutoApproval
          ? [
              {
                guard_type: 'requires_approval',
                config: { required: true, reason: expect.stringContaining('risky tool') },
              },
            ]
          : []),
      ])

      // Actions: every requested action is either translated, in order, or reported as unmapped --
      // none disappears silently.
      const mappable = legacy.actions.filter(
        (action) => action.action_type === 'ai_agent' || action.system_action_key?.trim()
      )
      expect(mirror.actions.map(legacyViewOfMirrorAction)).toEqual(
        mappable.map(expectedLegacyViewOf)
      )

      // Disclosure: exactly the unknown guards and the unmappable actions are reported, each with
      // its raw content, in translation order (guards before actions).
      expect(unmappedItems).toEqual([
        ...unknownGuards.map((guard) => ({
          kind: 'guard',
          raw: { guard_type: guard.guard_type, config: asRecord(guard.config) },
          reason: `unmapped_guard_type:${guard.guard_type}`,
        })),
        ...legacy.actions
          .filter((action) => !mappable.includes(action))
          .map((action) =>
            expect.objectContaining({
              kind: 'action',
              raw: expect.objectContaining({ inputs: asRecord(action.inputs) }),
            })
          ),
      ])

      // Traversal: the compiled IR runs trigger, filters, guards, actions, stop -- in that order,
      // each wired to the next -- and every unmapped marker is present but never on the path.
      const expectedPath = [
        DOCUMENTED_TRIGGER_NODE_TYPES[legacy.trigger?.trigger_type ?? 'manual'],
        ...legacy.filters.map(() => 'filter.conditions'),
        ...knownGuards.map((guard) => DOCUMENTED_GUARD_NODE_TYPES[guard.guard_type]),
      ]
      let autoApprovalPlaced = false
      for (const action of mappable) {
        if (action.action_type === 'ai_agent') {
          expectedPath.push('ai.decide_to_proposal')
          continue
        }
        if (
          needsAutoApproval &&
          !autoApprovalPlaced &&
          risky.has(expectedToolKey(action.system_action_key))
        ) {
          expectedPath.push('gate.approval')
          autoApprovalPlaced = true
        }
        expectedPath.push('tool.call')
      }
      expectedPath.push('stop')

      const path: string[] = []
      const visited = new Set<string>()
      let cursor: string | undefined = compiled_ir.entry
      while (cursor && !visited.has(cursor)) {
        visited.add(cursor)
        path.push(compiled_ir.nodes[cursor].type)
        cursor = compiled_ir.nodes[cursor].next
      }
      expect(path).toEqual(expectedPath)
      const offPath = Object.entries(compiled_ir.nodes).filter(([id]) => !visited.has(id))
      expect(offPath.map(([, node]) => node.type)).toEqual(
        unmappedItems.map(() => 'note.unmapped_legacy_item')
      )
      expect(offPath.every(([, node]) => node.next === undefined)).toBe(true)
    })
  }
})

describe('legacy workflow actions without a runtime executor', () => {
  it('rejects agent.delegate, verify.basic and learn.candidate before anything is written', () => {
    for (const key of ['agent.delegate', 'verify.basic', 'learn.candidate']) {
      expect(() =>
        assertLegacyActionsSupported([
          { action_type: 'system', system_action_key: 'task.create' },
          { action_type: 'system', system_action_key: key },
        ])
      ).toThrow(expect.objectContaining({ code: 'WORKFLOW_ACTION_UNSUPPORTED', statusCode: 422 }))
    }
  })

  it('accepts executable actions and leaves an unmappable action to the visible unmapped marker', () => {
    expect(() =>
      assertLegacyActionsSupported([
        { action_type: 'ai_agent', agent_id: 'agent-1' },
        { action_type: 'system', system_action_key: 'task.create' },
        { action_type: 'system', system_action_key: '' },
      ])
    ).not.toThrow()
  })

  it('the canonical compiler rejects the translated node instead of compiling a silent skip', () => {
    const { graph } = buildLegacyGraphFromAutomation(
      {
        ...CORPUS[2],
        actions: [{ action_type: 'system', system_action_key: 'agent.delegate', inputs: {} }],
      },
      new Set()
    )
    expect(() => compileWorkflowGraph('auto-delegate', graph, CONTEXT)).toThrow(
      /agent\.delegate" has no workflow runtime executor/
    )
  })
})

describe('legacy graph write ownership', () => {
  const legacyCompiled = (version: number) => ({
    compiled_version: version,
    compiler_meta: { source: 'legacy_import' },
  })

  it('derives a first graph asserting that none exists', () => {
    expect(decideLegacyGraphWrite({ graph: null, compiled: null }, true)).toEqual({
      kind: 'derive',
      expectedGraphVersion: null,
    })
  })

  it('re-derives a legacy-owned graph conditioned on the observed version', () => {
    const snapshot = { graph: { graph_version: 3 }, compiled: legacyCompiled(3) }
    expect(isLegacyOwnedGraph(snapshot)).toBe(true)
    expect(decideLegacyGraphWrite(snapshot, true)).toEqual({
      kind: 'derive',
      expectedGraphVersion: 3,
    })
  })

  it('treats a pre-ACT-09 legacy compile as legacy-owned', () => {
    expect(
      isLegacyOwnedGraph({
        graph: { graph_version: 1 },
        compiled: { compiled_version: 1, compiler_meta: { migration_source: 'legacy_automation' } },
      })
    ).toBe(true)
  })

  it('rejects a step change against a graph the Workflow Builder compiled', () => {
    const snapshot = {
      graph: { graph_version: 4 },
      compiled: { compiled_version: 4, compiler_meta: { source: 'visual_builder' } },
    }
    expect(decideLegacyGraphWrite(snapshot, true)).toEqual({
      kind: 'reject',
      currentGraphVersion: 4,
    })
  })

  it('rejects a step change against a graph saved in the builder after the last legacy compile', () => {
    const snapshot = { graph: { graph_version: 5 }, compiled: legacyCompiled(4) }
    expect(isLegacyOwnedGraph(snapshot)).toBe(false)
    expect(decideLegacyGraphWrite(snapshot, true).kind).toBe('reject')
  })

  it('rejects a step change against a saved but never compiled graph', () => {
    expect(decideLegacyGraphWrite({ graph: { graph_version: 2 }, compiled: null }, true).kind).toBe(
      'reject'
    )
  })

  it('leaves any stored graph alone when no translated field changes', () => {
    const builderOwned = {
      graph: { graph_version: 4 },
      compiled: { compiled_version: 4, compiler_meta: { source: 'visual_builder' } },
    }
    expect(decideLegacyGraphWrite(builderOwned, false)).toEqual({ kind: 'skip' })
    expect(
      decideLegacyGraphWrite({ graph: { graph_version: 3 }, compiled: legacyCompiled(3) }, false)
    ).toEqual({ kind: 'skip' })
  })

  it('backfill compiles a saved but never compiled graph as it is instead of refusing it', () => {
    expect(decideLegacyBackfillWrite({ graph: { graph_version: 2 }, compiled: null })).toEqual({
      kind: 'compile_stored',
      expectedGraphVersion: 2,
    })
  })

  it('backfill derives a first graph and still refuses to overwrite a builder-owned one', () => {
    expect(decideLegacyBackfillWrite({ graph: null, compiled: null })).toEqual({
      kind: 'derive',
      expectedGraphVersion: null,
    })
    expect(
      decideLegacyBackfillWrite({
        graph: { graph_version: 4 },
        compiled: { compiled_version: 4, compiler_meta: { source: 'visual_builder' } },
      }).kind
    ).toBe('reject')
  })
})
