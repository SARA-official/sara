import type { CanonicalAgentSourceType } from '../types'

/** Existing source choices; authority and lifecycle fences remain at their current owners. */
export interface RunSettings {
  readonly runtimeProfileKey: 'canonical_agent.chat' | 'global.default' | 'canonical_agent.relationship_research'
  readonly deadline: 'chat_input' | 'none' | 'research_child'
  readonly start: 'now' | 'heartbeat_or_manual' | 'dispatch' | 'heartbeat' | 'scheduled'
  readonly humanInLoop: 'write_proposal' | 'ask_human' | 'none'
  readonly writer: 'chat_writer' | 'task_tools' | 'research_submit' | 'result_sentence'
  readonly mailGuard: 'principal' | 'principal+task_authors'
  readonly toolScope: 'chat' | 'task' | 'dispatch_allowlist' | 'chore' | 'routine' | 'mail_routine'
  readonly modelView: 'chat_view' | 'raw'
  readonly ownerPrompt: 'turn_pin' | 'run_pin' | 'none'
  readonly historyConversion: 'canonical' | 'legacy'
}

const RUN_SETTINGS = {
  chat: {
    runtimeProfileKey: 'canonical_agent.chat', deadline: 'chat_input', start: 'now',
    humanInLoop: 'write_proposal', writer: 'chat_writer', mailGuard: 'principal',
    toolScope: 'chat', modelView: 'chat_view', ownerPrompt: 'turn_pin', historyConversion: 'canonical',
  },
  task: {
    runtimeProfileKey: 'global.default', deadline: 'none', start: 'heartbeat_or_manual',
    humanInLoop: 'ask_human', writer: 'task_tools', mailGuard: 'principal+task_authors',
    toolScope: 'task', modelView: 'chat_view', ownerPrompt: 'run_pin', historyConversion: 'canonical',
  },
  research: {
    runtimeProfileKey: 'canonical_agent.relationship_research', deadline: 'research_child', start: 'dispatch',
    humanInLoop: 'none', writer: 'research_submit', mailGuard: 'principal',
    toolScope: 'dispatch_allowlist', modelView: 'raw', ownerPrompt: 'none', historyConversion: 'canonical',
  },
  chore: {
    runtimeProfileKey: 'global.default', deadline: 'none', start: 'heartbeat',
    humanInLoop: 'none', writer: 'task_tools', mailGuard: 'principal',
    toolScope: 'chore', modelView: 'raw', ownerPrompt: 'none', historyConversion: 'canonical',
  },
  routine: {
    runtimeProfileKey: 'global.default', deadline: 'none', start: 'scheduled',
    humanInLoop: 'none', writer: 'result_sentence', mailGuard: 'principal',
    toolScope: 'routine', modelView: 'chat_view', ownerPrompt: 'run_pin', historyConversion: 'canonical',
  },
  mail_routine: {
    runtimeProfileKey: 'global.default', deadline: 'none', start: 'scheduled',
    humanInLoop: 'none', writer: 'result_sentence', mailGuard: 'principal',
    toolScope: 'mail_routine', modelView: 'chat_view', ownerPrompt: 'run_pin', historyConversion: 'canonical',
  },
} as const satisfies Record<CanonicalAgentSourceType, RunSettings>

export function resolveRunSettings<Source extends CanonicalAgentSourceType>(
  sourceType: Source,
): (typeof RUN_SETTINGS)[Source] {
  return RUN_SETTINGS[sourceType]
}
