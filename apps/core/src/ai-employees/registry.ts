import {
  AGENT_LOOP_VERSION_IDS,
  CURRENT_AGENT_LOOP_VERSION_ID,
  type AgentLoopStrategy,
  type AgentLoopVersionId,
  type AgentLoopVersionRecord,
  type RunnableAgentLoopVersionId,
} from './types'
import { canonicalAgentLoopStrategy } from './canonical'

export const defaultAgentLoopVersionId = CURRENT_AGENT_LOOP_VERSION_ID
export const defaultNewTaskAgentLoopVersionId = CURRENT_AGENT_LOOP_VERSION_ID
export const defaultNewChatAgentLoopVersionId = CURRENT_AGENT_LOOP_VERSION_ID

export const agentLoopVersions: AgentLoopVersionRecord[] = [
  {
    id: 'canonical',
    label: 'Canonical agent runtime',
    description: 'The canonical shared AI Employee runtime for chat, tasks, and chores.',
    isDefault: true,
    isRunnable: true,
    status: 'current',
  },
]

export const agentLoopStrategies: Record<RunnableAgentLoopVersionId, AgentLoopStrategy> = {
  canonical: canonicalAgentLoopStrategy,
}

export function listAgentLoopVersions(): AgentLoopVersionRecord[] {
  return agentLoopVersions
}

export function listRunnableAgentLoopVersions(): AgentLoopVersionRecord[] {
  return agentLoopVersions.filter((version) => version.isRunnable)
}

export function isRunnableAgentLoopVersionId(value: string): value is RunnableAgentLoopVersionId {
  return value === CURRENT_AGENT_LOOP_VERSION_ID
}

export function isAgentLoopVersionId(value: string): value is AgentLoopVersionId {
  return AGENT_LOOP_VERSION_IDS.some((version) => version === value)
}

export function resolveRunnableAgentLoopVersionId(
  value?: string | null
): RunnableAgentLoopVersionId {
  if (!value || isAgentLoopVersionId(value)) {
    return CURRENT_AGENT_LOOP_VERSION_ID
  }
  throw new Error(`Unsupported AI employee loop version: ${value}`)
}

export function getDefaultAgentLoopVersionId(): RunnableAgentLoopVersionId {
  return defaultAgentLoopVersionId
}

export function getDefaultNewTaskAgentLoopVersionId(): RunnableAgentLoopVersionId {
  return defaultNewTaskAgentLoopVersionId
}

export function getDefaultNewChatAgentLoopVersionId(): RunnableAgentLoopVersionId {
  return defaultNewChatAgentLoopVersionId
}

export function getAgentLoopStrategy(versionId: RunnableAgentLoopVersionId): AgentLoopStrategy {
  return agentLoopStrategies[versionId]
}
