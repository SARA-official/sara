import { routingClassQuestion, type RoutingClass } from '../../../playground/fairCases'
import { CHAT_TEST_ACTOR_PATTERN } from '../../types'

export { routingClassQuestion }
export type AgentWorkspaceRoute = { class: RoutingClass; confidence: number; source: 'predecider' | 'standalone'; readMode: 'all' | 'bundle' | 'code' | 'existing' }
export function agentWorkspaceEnabled(): boolean { return process.env.SARA_AGENT_WORKSPACE_V2 === 'true' }
export function isAgentWorkspaceCodeRoute(route: unknown): boolean {
  if (!route || typeof route !== 'object') return false
  const value = route as { class?: unknown; source?: unknown; readMode?: unknown }
  return (value.source === 'predecider' || value.source === 'standalone') && value.readMode === 'code' &&
    (value.class === 'join_or_convert' || value.class === 'fixed_workflow')
}
export function readAgentRunTestAttribution(snapshot: Record<string, unknown> | undefined) {
  const origin = snapshot?.origin
  const testActor = snapshot?.test_actor
  if ((origin === 'acceptance' || origin === 'lane_test') &&
      typeof testActor === 'string' && CHAT_TEST_ACTOR_PATTERN.test(testActor)) {
    return { origin, test_actor: testActor }
  }
}
export function agentWorkspaceCodeRunAllowed(
  route: unknown, run: { tool_scope_snapshot_json?: Record<string, unknown> },
): boolean {
  if (!agentWorkspaceEnabled() || !isAgentWorkspaceCodeRoute(route)) return false
  const mode = process.env.SARA_AGENT_CODE_RUN
  if (mode === 'on') return true
  if (mode !== 'test') return false

  // Chat and Task persist server-verified run_origin as origin on the current run.
  return readAgentRunTestAttribution(run.tool_scope_snapshot_json) !== undefined
}
export function agentWorkspaceRoute(answer: unknown, source: AgentWorkspaceRoute['source']): AgentWorkspaceRoute | undefined {
  if (!answer || typeof answer !== 'object') return undefined
  const value = answer as { type?: unknown; choice?: unknown; confidence?: unknown }
  if (value.type !== 'choice' || typeof value.choice !== 'string' ||
      !Object.prototype.hasOwnProperty.call(routingClassQuestion.criteria, value.choice) ||
      typeof value.confidence !== 'number' || !Number.isFinite(value.confidence) || value.confidence < 0 || value.confidence > 1) return undefined
  const cls = value.choice as RoutingClass
  return { class: cls, confidence: value.confidence, source, readMode: cls === 'list_or_count' ? 'all' : cls === 'person_or_topic' ? 'bundle' : cls === 'join_or_convert' || cls === 'fixed_workflow' ? 'code' : 'existing' }
}
export async function applyAgentWorkspaceRoute(state: { run: { tool_scope_snapshot_json: any }; context: any }, route: AgentWorkspaceRoute | undefined, enabled: boolean, persist: (snapshot: any) => Promise<unknown>): Promise<void> {
  if (!enabled || !route) return
  state.context.agentWorkspaceRoute = route
  const snapshot = { ...state.run.tool_scope_snapshot_json, agentWorkspaceRoute: route }
  await persist(snapshot)
  state.run.tool_scope_snapshot_json = snapshot
}
