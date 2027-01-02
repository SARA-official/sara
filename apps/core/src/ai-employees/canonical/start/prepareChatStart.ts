import { carriedProof, carryDisclosure } from './disclosure'
import { conversationToKeep } from './sentConversation'
import { withHistoryFiles } from './chatHistory'
import type { SentTurn } from '../runtime/chatStepViews'
// Compose an authorized source with the SDK tool surface. Never own model, lease or write execution.
// currentInput owns data, liveDispatch owns disclosure checks, sharedVoice owns immutable prompt pins.
import type { Kysely } from 'kysely'
import { getDatabase, type Database } from '../../../config/database'
import type { AgentLoopRunInput } from '../../types'
import { readChatFiles } from '../../../db/operations/chatFiles'
import type { ChatSourceKey } from '../../../db/operations/chatSource'
import { runWithChatTurnSnapshot } from '../../../services/chat/ChatTurnSnapshot'
import { readOnboardingPromptSettings } from '../../../onboarding/onboardingPromptSettings'
import { renderOnboardingChatPrompt } from '../../../onboarding/onboardingChatRuntime'
import { timeStepAwait } from '../runtime/stepTimings'
import { pinSourceTurnOwnerPrompt, withChatOwnerSourceTurn } from '../sharedVoice'
import { loadCurrentChatInput } from './currentInput'
import { unmarkSources } from './previousMarks'
import { precedingRequest } from './instructionMarkdown'
import { NOTHING_READ, ONLY_FILES_READ } from './firstInput'
import { bindLiveInput, type StartReceipt } from './liveInput'
import { noteOfChangedRules, revalidateStart, withEarlyComparison } from './liveDispatch'

const NO_TURNS: readonly never[] = []

export function withChatStartScope<T>(input: AgentLoopRunInput, run: () => Promise<T>): Promise<T> {
  const threadId = input.chatThreadId ?? (input.sourceType === 'chat' ? input.sourceEntityId : null)
  if (!threadId) return run()
  const { tenantId, requestedByUserId: actorUserId } = input
  return withChatOwnerSourceTurn({ tenantId, threadId, actorUserId }, () =>
    runWithChatTurnSnapshot({ tenantId, threadId,
      sessionId: input.agentSessionId ?? null, turnId: input.chatTurnId ?? null },
      () => withEarlyComparison(getDatabase(), tenantId, run)))
}

function chatKey(input: AgentLoopRunInput): ChatSourceKey {
  const { tenantId, agentId, requestedByUserId: actorId, chatSourceMessageId: messageId,
    chatTurnId: turnId, agentSessionId: sessionId } = input
  const threadId = input.chatThreadId ?? input.sourceEntityId
  if (!threadId || !actorId || !messageId || !turnId || !sessionId || !agentId) {
    throw new Error('CHAT_START_DISPATCH_SCOPE_MISMATCH')
  }
  return Object.freeze({ tenantId, agentId, actorId, threadId, messageId, turnId, sessionId })
}

export async function prepareChatStart(db: Kysely<Database>, input: AgentLoopRunInput) {
  const key = chatKey(input)
  const assemble = () => timeStepAwait('start.assemble', () => loadCurrentChatInput(db, key))
  const attached = () => timeStepAwait('start.files', () => readChatFiles(db, { tenantId: key.tenantId, threadId: key.threadId, userId: key.actorId }, key.messageId))
  // Neither read uses the other's result. A borrowed transaction has one connection and keeps the order.
  const [initial, files] = db.isTransaction ? [await assemble(), await attached()] as const : await Promise.all([assemble(), attached()])
  const prefix = await pinSourceTurnOwnerPrompt(db, {
    tenantId: key.tenantId, actorUserId: key.actorId, sessionId: key.sessionId,
    threadId: key.threadId, turnId: key.turnId, sourceMessageId: key.messageId,
  }, initial.ownerPrefix)
  const bindReceipts = initial.source.preparedPending && initial.source.sender === 'owner' &&
    !initial.onboarding && !initial.proactive_snapshot
  let bound = false
  if (bindReceipts) {
    const { ChatUserApprovalService } = await import('../../../services/chat/ChatUserApprovalService')
    bound = await new ChatUserApprovalService(db).bindPreparedDecisionReceipts({
      tenantId: key.tenantId, userId: key.actorId, threadId: key.threadId, turnId: key.turnId,
      sessionId: key.sessionId, sourceMessageId: key.messageId,
    })
  }
  const prepared = !bound && prefix === initial.ownerPrefix ? initial : await loadCurrentChatInput(db, key, prefix, undefined, undefined, initial.history?.parts.held)
  const { source, onboarding } = prepared
  let system = prepared.input.policyText
  // Read again for every request: a rule saved or changed meanwhile belongs to the next one.
  const sent = prepared.history?.parts.sent
  const copies = new Map([...sent?.copies ?? [], ...prepared.history?.parts.rows.flatMap(row => prepared.history?.parts.views?.turns.get(row.id)?.sent?.copies ?? []) ?? []]
    .map(([version, asset, copy]) => [version, { asset, copy }] as const))
  let attachedCopies: SentTurn['copies']
  let filesText = '', filesRead = false, originals: SentTurn['files']
  const sentFiles = new Map(sent?.files)
  const restored = new Set(prepared.history?.parts.rows.flatMap(row =>
    row.open && !prepared.history?.closed.has(row.id) ? sentFiles.get(row.id) ?? prepared.history?.parts.views?.turns.get(row.id)?.sent?.files?.versions ?? [] : []))
  const readImages = new Map<string, string>()
  // The file gate of this chat has just named these. Turns from before the saved file list show them only as pictures.
  const attachedBefore = new Set(files?.earlier.map(file => file.versionId))
  const images = [...sent?.images ?? [], ...[...prepared.history?.parts.views?.turns ?? []].flatMap(([question, { run, messages }]) =>
    messages.flatMap(({ image_ref: image }) => image ? [[question, run, image.asset_version_id, image.asset_id] as const] : []))]
  for (const [question, run, version, asset] of images) {
    if (prepared.history!.closed.has(question) || restored.has(version)) continue
    if (attachedBefore.has(version) || prepared.history?.parts.originals?.some(row => row.runId === run && !row.closed &&
        row.sourceRefs.includes('asset:' + asset))) readImages.set(version, asset)
  }
  const turn = () => filesRead ? receipt.prepared.input.turn.replace(NOTHING_READ, ONLY_FILES_READ) : receipt.prepared.input.turn
  const question = '## Current user message\n' + unmarkSources(prepared.input.userText)
  // What the server has to say about the exchange before stands first, as it will when this turn is history.
  const front = (text: string) => [...receipt.prepared.history?.pending ?? [], text].join('\n\n')
  let userText = () => front(turn() + noteOfChangedRules(receipt) + (filesText && '\n\n' + filesText) + '\n\n' + question)
  if (onboarding) {
    const { prompt } = await readOnboardingPromptSettings(db)
    system = renderOnboardingChatPrompt({ onboarding_prompt: prompt, currentInteraction: {
      display_name: source.displayName }, user_language: { primary_language: source.primaryLanguage } }, onboarding)
    // A click keeps its own instruction. Any other message of the setup stands alone behind the turns.
    if (!source.feedback) userText = () => front(filesText ? filesText + '\n\n' + question : prepared.input.userText)
  }
  const receipt: StartReceipt = { key, prepared }
  async function historyFiles(allowed: ReadonlySet<string>, withdrawn = false) {
    const current = receipt.prepared
    if (!current.history) return
    receipt.prepared = Object.freeze({ ...current, history: await withHistoryFiles(db, key, current.history, allowed, withdrawn) })
    carryDisclosure(current, receipt.prepared)
  }
  // The pictures of a read are asked with the other files of this turn (attachedFiles.ts), before anything is sent.
  if (restored.size || sent?.shown.length) await historyFiles(new Set([...files?.earlier.map(file => file.versionId) ?? [], ...sent ? readImages.keys() : []]))
  bindLiveInput(receipt)
  return Object.freeze({ ...prepared, key, system, files, get userText() { return userText() },
    /** The turns of this chat before the current message. */
    get liveHistory() { return receipt.prepared.history },
    get history() { return receipt.prepared.history?.turns ?? NO_TURNS },
    get withdrawals() {
      const current = receipt.prepared.history
      return (current?.closed.size ?? 0) + (current?.parts.changes ?? 0)
    },
    get signs() { return receipt.prepared.history?.parts.signs ?? [] },
    get originals() { return receipt.prepared.history?.parts.originals ?? [] },
    /** What the next turn may take over: the conversation as this turn last sent it, with the proof of its sources. */
    conversation() {
      const { history, records } = receipt.prepared, proof = carriedProof(receipt.prepared)
      return history && proof && conversationToKeep(history, proof, records?.refs ?? [])
    },
    get sentTurn(): SentTurn | undefined {
      if (onboarding || source.feedback || prepared.proactive_snapshot) return
      const header = receipt.prepared.input.header
      return { front: true, header: filesRead ? header.replace(NOTHING_READ, ONLY_FILES_READ) : header, files: originals, copies: attachedCopies }
    },
    restored, historyFiles, copies, readImages,
    exchangeVisible() {
      const withheld = receipt.prepared.history?.closed
      return ![prepared.exchange?.request?.id, prepared.exchange?.answer?.id].some(id => id && withheld?.has(id))
    },
    /** Passages that nothing may rewrite: what the user wrote, now and before, and the files. */
    get verbatim() { return [question, filesText, ...receipt.prepared.history
      ? receipt.prepared.history.turns.flatMap((turn, index) => turn.role === 'user' && !turn.image_ref && !turn.content.startsWith('{')
        ? [turn.content.slice(index ? 0 : receipt.prepared.history!.profile.length)] : [])
      : [precedingRequest(receipt.prepared.exchange)]] },
    /** Set by attachFiles.ts, when the run is open and the files have their signs. `read`: some of their content is shown. */
    describeFiles(text: string, read: boolean, sent?: SentTurn['files'], copied?: SentTurn['copies']) {
      filesText = text; filesRead = read; originals = sent; attachedCopies = copied
    },
    get foreignRuleChanges() { return receipt.foreignChanges ?? 0 }, revalidate: (disclosure?: 'exchange') => revalidateStart(db, receipt, disclosure) })
}

export type ChatStart = Awaited<ReturnType<typeof prepareChatStart>>
