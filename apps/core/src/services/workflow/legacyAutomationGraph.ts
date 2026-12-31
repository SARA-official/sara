/**
 * Legacy automation -> workflow graph translation, and the rule for when the legacy writer may
 * persist that translation.
 *
 * ACT-09 made AutomationService an import adapter onto WorkflowBuilderService: the flat
 * automation_trigger/filter/guard/action rows are translated here and persisted only through the
 * OCC-guarded saveGraph()/compileGraph() path. AR18 moved the translator out of AutomationService
 * unchanged so that WorkflowBuilderService.getGraph() derives an unsaved graph with the same
 * translation instead of a second, lossy one, and added the ownership rule below so the legacy
 * writer can no longer overwrite a graph the Workflow Builder owns.
 */

import { OperationError } from '../../utils/errors'
import { workflowRuntimeNodeSupport, type WorkflowGraph } from './graphCompiler'

/** ACT-09 silent-skip fix: a legacy guard/action item that had no mapping to a graph node type. */
export interface LegacyUnmappedItem {
  kind: 'guard' | 'action'
  raw: Record<string, unknown>
  reason: string
}

export interface LegacyAutomationAction {
  action_type: string
  agent_id?: string | null
  system_action_key?: string | null
  inputs?: unknown
}

/** The subset of AutomationService's AutomationDetails the translation reads. */
export interface LegacyAutomationDefinition {
  id: string
  trigger: {
    trigger_type: string
    event_key: string | null
    schedule_cron: string | null
    schedule_timezone: string | null
    source_provider: string | null
  } | null
  filters: Array<{ entity_type: string; conditions: unknown }>
  guards: Array<{ guard_type: string; config: unknown }>
  actions: LegacyAutomationAction[]
}

/** Legacy system action keys that translate to a graph node of the same type, not `tool.call`. */
const LEGACY_NATIVE_ACTION_NODE_TYPES = new Set([
  'verify.basic',
  'learn.candidate',
  'agent.delegate',
])

const RISKY_TOOL_RISK_LEVELS = new Set(['mutation', 'destructive', 'high', 'critical'])

function asObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return {}
  }
  return value as Record<string, unknown>
}

export function mapLegacySystemActionKeyToToolKey(actionKey: string): string {
  const normalized = actionKey.trim()
  if (normalized === 'task.create') return 'tasks.create'
  if (normalized === 'proposal.generate') return 'proposals.create'
  return normalized
}

export function riskyToolKeysFromCatalog(
  tools: ReadonlyArray<{ tool_key: string; risk_level: string | null }>
): Set<string> {
  return new Set(
    tools
      .filter((tool) => RISKY_TOOL_RISK_LEVELS.has(String(tool.risk_level || '').toLowerCase()))
      .map((tool) => tool.tool_key)
  )
}

/**
 * The graph node type a legacy action translates to, or null when it has no mapping (parked as a
 * `note.unmapped_legacy_item` marker by the translator).
 */
export function legacyActionNodeType(action: LegacyAutomationAction): string | null {
  if (action.action_type === 'ai_agent') return 'ai.decide_to_proposal'
  const actionKey = action.system_action_key?.trim() ?? ''
  if (!actionKey) return null
  return LEGACY_NATIVE_ACTION_NODE_TYPES.has(actionKey) ? actionKey : 'tool.call'
}

/**
 * AR18: rejects, before anything is written, a legacy action whose node has no workflow runtime
 * executor. Such an action used to compile and then be recorded as `skipped` on every run.
 */
export function assertLegacyActionsSupported(actions: readonly LegacyAutomationAction[]): void {
  const unsupported = actions
    .map((action) => legacyActionNodeType(action))
    .filter(
      (nodeType): nodeType is string =>
        nodeType !== null && workflowRuntimeNodeSupport(nodeType) === 'unsupported'
    )
  if (unsupported.length > 0) {
    throw new OperationError(
      `Unsupported workflow action: ${[...new Set(unsupported)].join(', ')} has no workflow runtime executor and would never run.`,
      'WORKFLOW_ACTION_UNSUPPORTED',
      422
    )
  }
}

export function buildLegacyGraphFromAutomation(
  automation: LegacyAutomationDefinition,
  riskyToolKeys: Set<string>
): { graph: WorkflowGraph; unmappedItems: LegacyUnmappedItem[] } {
  const nodes: WorkflowGraph['nodes'] = []
  const edges: WorkflowGraph['edges'] = []
  const unmappedItems: LegacyUnmappedItem[] = []
  let x = 0
  let cursor: string | null = null
  let nodeIndex = 0
  let autoApprovalInserted = false
  const hasApprovalGuard = automation.guards.some(
    (guard) => guard.guard_type === 'requires_approval'
  )

  const connectFromCursor = (targetId: string) => {
    if (!cursor) {
      cursor = targetId
      return
    }
    edges.push({
      id: `e_${cursor}_${targetId}`,
      source: cursor,
      target: targetId,
    })
    cursor = targetId
  }

  const pushNode = (type: string, data: Record<string, unknown>): string => {
    nodeIndex += 1
    const id = `n_${nodeIndex}`
    nodes.push({
      id,
      type,
      position: { x, y: 0 },
      data,
    })
    x += 260
    connectFromCursor(id)
    return id
  }

  // ACT-09 silent-skip fix: content the legacy translator cannot map to a graph node used to
  // disappear via a bare `continue` -- no marker, no log, nothing the Workflow Builder could show.
  // This still excludes the item from the executable chain (not wired via connectFromCursor,
  // same as before), but records it visibly: as a non-executable `note.unmapped_legacy_item`
  // node the builder renders, and in `unmappedItems`, which lands in the graph's own metadata so
  // compileGraph() can surface `compiler_meta.compile_status: 'partial_unmapped'`.
  const pushUnmappedMarker = (
    kind: 'guard' | 'action',
    raw: Record<string, unknown>,
    reason: string
  ): void => {
    unmappedItems.push({ kind, raw, reason })
    nodeIndex += 1
    const id = `n_${nodeIndex}`
    nodes.push({
      id,
      type: 'note.unmapped_legacy_item',
      position: { x, y: 160 },
      data: { original_type: kind, raw, reason },
    })
    x += 260
  }

  const triggerType =
    automation.trigger?.trigger_type === 'event'
      ? 'trigger.event'
      : automation.trigger?.trigger_type === 'schedule'
        ? 'trigger.schedule'
        : 'trigger.manual'

  pushNode(triggerType, {
    event_key: automation.trigger?.event_key ?? undefined,
    schedule_cron: automation.trigger?.schedule_cron ?? undefined,
    schedule_timezone: automation.trigger?.schedule_timezone ?? undefined,
    source_provider: automation.trigger?.source_provider ?? undefined,
  })

  for (const filter of automation.filters) {
    pushNode('filter.conditions', {
      entity_type: filter.entity_type,
      conditions: asObject(filter.conditions),
    })
  }

  for (const guard of automation.guards) {
    const guardType =
      guard.guard_type === 'requires_approval'
        ? 'gate.approval'
        : guard.guard_type === 'rate_limit'
          ? 'guard.rate_limit'
          : guard.guard_type === 'quiet_hours'
            ? 'guard.quiet_hours'
            : guard.guard_type === 'permission_check'
              ? 'guard.permission_check'
              : guard.guard_type === 'dry_run_only'
                ? 'guard.dry_run_only'
                : null
    if (!guardType) {
      pushUnmappedMarker(
        'guard',
        { guard_type: guard.guard_type, config: asObject(guard.config) },
        `unmapped_guard_type:${guard.guard_type}`
      )
      continue
    }
    pushNode(guardType, asObject(guard.config))
  }

  for (const action of automation.actions) {
    const nodeType = legacyActionNodeType(action)

    if (nodeType === 'ai.decide_to_proposal') {
      pushNode('ai.decide_to_proposal', {
        agent_id: action.agent_id ?? undefined,
        ...asObject(action.inputs),
      })
      continue
    }

    if (nodeType === null) {
      pushUnmappedMarker(
        'action',
        {
          action_type: action.action_type,
          agent_id: action.agent_id ?? null,
          inputs: asObject(action.inputs),
        },
        'missing_system_action_key'
      )
      continue
    }

    const actionKey = (action.system_action_key ?? '').trim()
    const mappedToolKey = mapLegacySystemActionKeyToToolKey(actionKey)
    const isRiskyTool = riskyToolKeys.has(mappedToolKey)

    if (!hasApprovalGuard && !autoApprovalInserted && isRiskyTool) {
      pushNode('gate.approval', {
        required: true,
        reason: `Auto-inserted during migration for risky tool ${mappedToolKey}`,
      })
      autoApprovalInserted = true
    }

    if (nodeType === 'tool.call') {
      pushNode('tool.call', {
        tool_key: mappedToolKey,
        payload: asObject(action.inputs),
      })
    } else {
      pushNode(nodeType, asObject(action.inputs))
    }
  }

  pushNode('stop', {})

  return {
    graph: {
      nodes,
      edges,
      metadata: {
        source: 'legacy_migration',
        legacy_automation_id: automation.id,
        unmapped_items: unmappedItems,
      },
    },
    unmappedItems,
  }
}

export interface WorkflowGraphOwnershipSnapshot {
  graph: { graph_version: number } | null
  compiled: { compiled_version: number; compiler_meta: unknown } | null
}

export type LegacyGraphWriteDecision =
  | { kind: 'derive'; expectedGraphVersion: number | null }
  | { kind: 'compile_stored'; expectedGraphVersion: number }
  | { kind: 'skip' }
  | { kind: 'reject'; currentGraphVersion: number }

/**
 * A stored graph belongs to the legacy writer only while its current version is exactly the one
 * the legacy importer last compiled: `compiler_meta.source = 'legacy_import'` (ACT-09) or the
 * pre-ACT-09 `migration_source = 'legacy_automation'`. A Workflow Builder save bumps
 * `graph_version` past `compiled_version`; a builder compile rewrites `compiler_meta` without the
 * legacy marker. Either way the graph is the builder's from then on.
 */
export function isLegacyOwnedGraph(snapshot: WorkflowGraphOwnershipSnapshot): boolean {
  if (!snapshot.graph || !snapshot.compiled) return false
  if (snapshot.compiled.compiled_version !== snapshot.graph.graph_version) return false
  const meta = asObject(snapshot.compiled.compiler_meta)
  return meta.source === 'legacy_import' || meta.migration_source === 'legacy_automation'
}

/**
 * AR18: whether a legacy mutation may re-derive the graph from the mirror rows.
 *
 * - no graph yet: derive, asserting that none exists (`expectedGraphVersion: null`);
 * - the mutation changes no translated field (trigger, filters, guards, actions): nothing to
 *   re-derive, so the stored graph is left alone whoever owns it;
 * - legacy-owned graph: derive, conditioned on the version observed here, not a re-read;
 * - builder-owned graph: reject, so the stale mirror rows can never overwrite it.
 */
export function decideLegacyGraphWrite(
  snapshot: WorkflowGraphOwnershipSnapshot,
  translatedFieldsChanged: boolean
): LegacyGraphWriteDecision {
  if (!snapshot.graph) return { kind: 'derive', expectedGraphVersion: null }
  if (!translatedFieldsChanged) return { kind: 'skip' }
  if (isLegacyOwnedGraph(snapshot)) {
    return { kind: 'derive', expectedGraphVersion: snapshot.graph.graph_version }
  }
  return { kind: 'reject', currentGraphVersion: snapshot.graph.graph_version }
}

/**
 * AR18: the decision for the paths that only need a compiled IR to run -- runNow, setEnabled's
 * migration backfill and the schedule backfill. They change no step, so a stored graph that was
 * saved but never compiled is compiled as it is (conditioned on its observed version) instead of
 * being re-derived from the mirror rows or refused as builder-owned. Everything else follows
 * decideLegacyGraphWrite() as a step-changing write.
 */
export function decideLegacyBackfillWrite(
  snapshot: WorkflowGraphOwnershipSnapshot
): LegacyGraphWriteDecision {
  if (snapshot.graph && !snapshot.compiled) {
    return { kind: 'compile_stored', expectedGraphVersion: snapshot.graph.graph_version }
  }
  return decideLegacyGraphWrite(snapshot, true)
}
