// Adapt the independently prepared chat start to the common source interface.
// The coordinator owns dispatch, subsequent rounds and terminal delivery.
import { getDatabase } from '../../../../config/database'
import { checkOnboardingToolCall } from '../../../../onboarding/onboardingChatRuntime'
import { projectProactiveRuntimeInstructions } from '../../../../services/ProactivePolicy'
import type { AgentLoopRunInput } from '../../../types'
import { executeCanonicalAgentTool, type CanonicalAgentExecutorInput } from '../../tools/executor'
import type { ChatStart } from '../../start/prepareChatStart'
import type { CanonicalAgentSourceAdapter } from '../types'

export const canonicalAgentChatAdapter: CanonicalAgentSourceAdapter<ChatStart> = {
  sourceType: 'chat',
  async loadContext(input: AgentLoopRunInput, db = getDatabase()) {
    const { prepareChatStart } = await import('../../start/prepareChatStart')
    return prepareChatStart(db as ReturnType<typeof getDatabase>, input)
  },
  renderPrompt: ({ context }) => context.system,
  getToolDefinitions: context => context.authorizedTools,
  getWithheldTools: context => context.gatedTools,
  getRuntimeInstructionProjector: context => context.proactive_snapshot ? projectProactiveRuntimeInstructions : undefined,
  getRunSnapshotFields: context => ({
    chat_tool_surface: context.chat_tool_surface,
    ...(context.proactive_snapshot && { proactive: context.proactive_snapshot }),
    ...(context.onboarding && { chat_context: 'onboarding' }),
  }),
  async executeTool(call: CanonicalAgentExecutorInput) {
    return await checkOnboardingToolCall(getDatabase(), call) ?? executeCanonicalAgentTool(call)
  },
  buildInitialTranscript: context => [{ role: 'user', content: context.userText }],
  async injectHiddenFields({ key }) {
    return { thread_id: key.threadId, reply_to_user_message_ids: [key.messageId] }
  },
  async finalizeNoToolTurn() {
    return { kind: 'end_turn', reason: 'chat_reply_completed' }
  },
}
