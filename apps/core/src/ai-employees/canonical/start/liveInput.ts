// Publish the current input receipt to this turn only. Never let a receipt authorize an action.
import type { ChatSourceKey } from '../../../db/operations/chatSource'
import { getChatTurnSnapshotScope } from '../../../services/chat/ChatTurnSnapshot'
import { markChatTurn } from '../../../observability/logolytics'
import { recordStepTiming } from '../runtime/stepTimings'
import type { loadCurrentChatInput } from './currentInput'

export type StartReceipt = {
  key: ChatSourceKey
  prepared: Awaited<ReturnType<typeof loadCurrentChatInput>>
  /** Rules and preferences of `prepared` that somebody else added or changed after this turn had started. */
  changedByOthers?: ReadonlySet<string>
  /** Grows with every such change. A request that left at another count was written under other rules. */
  foreignChanges?: number
  /** Rules this turn was given that somebody replaced since. It may have worked with them, so they must stay readable. */
  replacedByOthers?: ReadonlySet<string>
}
const turnStarts = new WeakMap<object, StartReceipt>()

export function bindLiveInput(start: StartReceipt) {
  const scope = getChatTurnSnapshotScope()
  const { key, prepared } = start
  if (!scope || scope.turnId !== key.turnId || scope.threadId !== key.threadId ||
      scope.tenantId !== key.tenantId || scope.sessionId !== key.sessionId) {
    throw new Error('CHAT_START_DISPATCH_SCOPE_MISMATCH')
  }
  turnStarts.set(scope, start)
  const { input, receipt } = prepared
  const turns = prepared.history?.turns ?? []
  const history = { turns: turns.length, chars: turns.reduce((sum, turn) => sum + turn.content.length, 0) }
  recordStepTiming('start.history_turns', history.turns)
  recordStepTiming('start.history_bytes', turns.reduce((sum, turn) => sum + Buffer.byteLength(turn.content), 0))
  scope.knowledge = { params: {
    context_mode: 'current_input', context_package_version: 'current_input_sdk_v1',
    knowledge_context_tokens: Math.ceil((input.turn.length + history.chars) / 3), knowledge_context_tokens_method: 'chars_div3',
  } }
  recordStepTiming('start.policy_bytes', Buffer.byteLength(input.policyText))
  recordStepTiming('start.data_bytes', Buffer.byteLength(input.turn))
  recordStepTiming('start.schema_bytes', Buffer.byteLength(JSON.stringify(prepared.wireTools)))
  recordStepTiming('start.history_verified', Number(receipt.continuity === 'available'))
  recordStepTiming('start.prior_results', receipt.priorResults)
  recordStepTiming('start.prior_omitted', receipt.priorOmitted)
  recordStepTiming('start.preferences', receipt.preferenceCount)
  recordStepTiming('start.rules', receipt.ruleCount)
  recordStepTiming('start.constraint_partial', Number(receipt.constraintStatus === 'partial'))
  markChatTurn('contextReady', 'current_input')
}

export function currentStartForTurn() {
  const scope = getChatTurnSnapshotScope()
  return scope ? turnStarts.get(scope) : undefined
}

export const CURRENT_CHAT_NOT_READ = 'That is the current chat. Read its messages above. Use the tool results in this conversation. Check current records with workspace_read.'

/** The chat whose messages stand in the context of the running turn. Read tools leave it out. */
export function chatInContext(): string | undefined {
  const start = currentStartForTurn()
  return start?.prepared.history ? start.key.threadId : undefined
}
