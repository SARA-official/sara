import { withProviderBudgetSource } from '../../../ai-runtime/usage/budget/ProviderBudgetSourceContext'
// The chat loop. It owns the order of a turn and nothing else: start, ask the model, run its calls, check, answer.
//
// Where work belongs. Add it there, in a small file with one purpose that says so in its first line:
//   ../start/    what SARA knows before the first request: message, attached files, rules, previous answer, tools
//   ../round/    one round: the request, its pictures, its calls, the receipts of actions, saves that wait for the answer
//   ../sdk/      programs SARA writes, and the check that what she read may still be used
//   ../session/  what is stored: lease, citations, delivery of the answer, failure
//   ../tools/    the tools: schemas, texts, rights, executors
//   ./*Markdown  how results read for the model
// SQL belongs into ../../../db/operations. Nothing here formats text, reads the database or decides about rights.
import { withBrokerDeadlineReads } from '../../../toolbroker/ToolBrokerPaging'
import { withQueryEmbeddingReuse } from '../../../services/prepared-work/queryEmbeddingReuse'
import { getDatabase } from '../../../config/database'
import type { MailboxReadStatus } from '../../../services/read-adapters/ReadAdapter'
import type { AgentLoopRunInput, AgentLoopRunResult } from '../../types'
import { historyLoss, rememberRound, restsOnLoss } from './withdrawnHistory'
import { answerSources, bindKnowledgeCitations, createCitationChoices } from '../session/knowledgeCitations'
import { singleMailReceipt } from '../session/singleMailReceipt'
import { priorReplySources } from '../session/priorReplySources'
import { admitReplyFields, isTextualReplyEnvelope, type ReplyFields } from '../session/replyFields'
import { AnswerNeedsRound, AnswerRefused, createReplacedEntries, withServerNote } from '../session/replacedEntries'
import { openChatRun, type AnswerOptions } from '../session'
import { mayEndSilently, OWNER_FEEDBACK_SILENT_OUTPUT } from '../../../services/chat/ChatOwnerFeedbackSource'
import { attachFiles } from '../start/attachedFiles'
import { prepareChatStart, withChatStartScope } from '../start/prepareChatStart'
import { createChatBroker } from '../round/broker'
import { createDispatch } from '../round/dispatch'
import { answerIdentity, bindChatModel } from '../round/model'
import { executeBatch } from '../round/operations'
import { createQueuedSaves } from '../round/queuedSaves'
import { assertTurnEvidenceCurrent, turnReadEvidence, type TurnEvidence } from '../sdk/sdkHost'
import { makeToolCallBatchMessage, makeToolResultBatchMessage, queuedChatMemoryResult } from './loopToolSupport'
import { RunLeaseLostError } from './RunLeaseService'
import { latestMailCounts } from './mailCoverage'
import { withStepTimings } from './stepTimings'
import { repairCanonicalToolArgumentSyntax } from './toolArgumentSyntax'

export function runCanonicalTurn(input: AgentLoopRunInput): Promise<AgentLoopRunResult> {
  // One owner for in-flight reads across all model rounds. The broker still
  // checks the saved selector, membership and page rights on every resume.
  // The same question to mail and to past chats is turned into a vector once per turn. Every use still resolves actor and runtime.
  return withStepTimings({}, () => withChatStartScope(input, () => withQueryEmbeddingReuse(() => withBrokerDeadlineReads(() => runChat(input)))))
}

async function runChat(input: AgentLoopRunInput): Promise<AgentLoopRunResult> {
  const [start, model] = await Promise.all([prepareChatStart(getDatabase(), input), bindChatModel(input)])
  const active = await openChatRun({ input, systemPrompt: start.system, modelId: model.modelId,
    contextWindowTokens: model.contextWindowTokens,
    tools: start.authorizedTools, context: { ...start, onboarding_context: start.onboarding } })
  if (active.inactive) return active.inactive
  return withProviderBudgetSource({ tenantId: active.tenantId, threadId: active.threadId,
    messageId: active.userMessageId, runId: active.runId }, () => executeChat(start, active, model))
}

async function executeChat(start: Awaited<ReturnType<typeof prepareChatStart>>,
  active: Awaited<ReturnType<typeof openChatRun>>, model: Awaited<ReturnType<typeof bindChatModel>>): Promise<AgentLoopRunResult> {
  // A refused check, also one that could not be answered, withholds the stored thinking of this run.
  // A stop, a time limit or a provider failure does not.
  let refused = false
  const judged = async (check: () => Promise<void>) => {
    try { await check() } catch (error) {
      if (!active.signal.aborted) refused = true
      throw error
    }
  }
  const replaced = createReplacedEntries()
  let settled: (() => Promise<void>) | undefined
  let saves: ReturnType<typeof createQueuedSaves> | undefined
  let step = 0
  let linesStored: () => Promise<void> = async () => {}
  // Set once a request has left: a turn without an answer keeps what it sent, as an answered one does.
  let keepSent: (() => Promise<void>) | undefined
  let dropSent: (() => Promise<void>) | undefined
  // The writes of what has left, which run beside the turn.
  let sentWritten: (() => Promise<void>) | undefined
  // Her calls whose results are not in the conversation yet.
  let unanswered: (() => void) | undefined
  try {
    const citations = createCitationChoices(start.previous, start.records?.refs, start.key.threadId, {
      signs: start.signs, originals: start.originals, earlier: start.files?.earlier, authorized: start.records?.authorized,
    })
    const revalidate = (disclosure?: 'exchange'): Promise<void> => judged(async () => {
      if (disclosure) await start.revalidate(disclosure)
      else await start.revalidate()
      citations.recheck(broker.referenceStore, start.originals, start.previous?.withdrawn)
      // "Forget that" mostly means a result of the previous answer, which this turn never read itself.
      replaced.add(new Map([...start.previous?.ended ?? []].map(ref => [ref, { id: ref, own: ref }])))
    })
    // The rules the running request was written under. A write it asks for is not made under other ones.
    let writtenUnder = 0, withdrawals = start.withdrawals
    const broker = createChatBroker({ ...start, revalidate }, active, citations.resolve, async () => {
      await revalidate()
      return start.foreignRuleChanges === writtenUnder && start.withdrawals === withdrawals
    })
    settled = broker.settled
    citations.restore(broker.referenceStore, { tenantId: start.key.tenantId, actorId: start.key.actorId, runId: active.runId })
    broker.referenceStore.recordHref = citations.href
    const queue = saves = createQueuedSaves(active, broker, () => start.foreignRuleChanges)
    const files = await attachFiles(start, active, broker, model, citations)
    const { ask, messages, shownBefore, saveMemory: save, keepRequest: keep, dropRequest, requestsWritten, thinkingText, linesStored: stored, quotes } = createDispatch(start, active, broker, model, files)
    const saveMemory = (sentOnly?: boolean) => save(citations.checkpoint(active.runId, broker.referenceStore), sentOnly)
    const keepRequest = (calls?: Parameters<typeof keep>[1]) => keep(citations.checkpoint(active.runId, broker.referenceStore), calls)
    dropSent = dropRequest
    sentWritten = requestsWritten
    linesStored = stored
    const evidence: TurnEvidence[] = [...files.evidence]
    const replacedRemark = () => {
      const remark = replaced.take(citations.selections)
      if (remark && evidence[0] && !evidence.some(item => item.evidence === replaced.sources)) evidence.push({ ...evidence[0], evidence: replaced.sources })
      // The page stays, but what the turn took back can no longer be linked as a source.
      const ended = replaced.ended(), sources = broker.referenceStore.currentTurnWorkspaceSources
      if (ended.size) sources.splice(0, sources.length, ...sources.filter(source => !source.entity_id || !ended.has(source.entity_id)))
      return remark
    }
    const mailboxStatuses: MailboxReadStatus[] = []
    let checkedHistory = start.liveHistory
    const verify = async () => {
      await active.assertActive()
      await revalidate()
      await judged(files.recheckNames)
      const loss = historyLoss(checkedHistory, start.liveHistory)
      if (loss) {
        // The corresponding result is removed from replay at the same dispatch boundary.
        // Every remaining read still goes through the ordinary joint SDK check.
        for (let i = evidence.length - 1; i >= 0; i--) {
          const item = evidence[i]!
          if (item.grant !== 'attached_file' && loss.references(item.evidence().sourceRefs)) evidence.splice(i, 1)
        }
        citations.recheck(broker.referenceStore, start.originals, loss.refs)
      }
      checkedHistory = start.liveHistory
      await judged(async () => replaced.add(await assertTurnEvidenceCurrent(getDatabase(), evidence, active.signal)))
    }
    const usage = { prompt_tokens: 0, completion_tokens: 0 }
    let soleMail: ReturnType<typeof singleMailReceipt>
    // One refused answer text is written again, a second refusal ends the turn.
    let refusal: string | undefined, corrected = false
    const silenceAllowed = mayEndSilently(start.source?.feedback) && !!start.selection
    for (;;) {
      // The check runs beside credential, ledger and budget. Nothing is sent before it has passed,
      // and a retried send checks again.
      const checked = verify()
      void checked.catch(() => undefined)
      let sends = 0, shown = start.liveHistory
      const response = await ask(verify, async () => {
        await (sends++ ? checked.then(verify) : checked)
        // A request that carries other rules than these is written again before it leaves.
        writtenUnder = start.foreignRuleChanges
        withdrawals = start.withdrawals
        shown = start.liveHistory
        // Stored beside the request, which does not wait: whenever a stop comes, the next message finds what left.
        keepRequest()
        keepSent = () => saveMemory(true)
      })
        .catch(async error => { await checked; throw error })
      await checked
      usage.prompt_tokens += response.usage?.prompt_tokens ?? 0
      usage.completion_tokens += response.usage?.completion_tokens ?? 0
      // Broken JSON with exactly one reading that fits the offered schema. Rights and all native checks follow as for any call.
      const calls = repairCanonicalToolArgumentSyntax(response.toolCalls, start.wireTools)
      const replies = calls.filter(call => call.name === 'chat_message_create')
      const others = calls.filter(call => call.name !== 'chat_message_create')
      // The answer does not wait for a save. Saves run after it, everything else runs now.
      const waiting = await queue.select(others, response.servedRuntime)
      const operations = others.filter(call => !waiting.some(save => save.id === call.id))
      const reply = replies[0]
      const ready = replies.length <= 1 && !reply?.validationError &&
        operations.every(call => call.name === 'knowledge_remember')
      const written = reply?.arguments.content
      const admitted = typeof written === 'string' && written.trim() ? admitReplyFields(written, reply!.arguments) : undefined
      const text = reply ? admitted?.content : response.content
      const envelopeOnly = (typeof text === 'string' && isTextualReplyEnvelope(text)) ||
        (typeof admitted?.fields.details === 'string' && isTextualReplyEnvelope(admitted.fields.details))
      const repair = 'The draft contained a textual tool envelope. Submit the full answer through the native chat_message_create tool. Keep private fields out of prose. Do not repeat completed operations.'
      if (envelopeOnly && !calls.length) {
        messages.push({ role: 'assistant', content: response.content, ...(response.protocolState ? { protocolState: response.protocolState } : {}) },
          { role: 'user', content: '[Server remark, not from the user]\n' + repair })
        continue
      }
      if (silenceAllowed && !calls.length && typeof text === 'string' && text.trim() === OWNER_FEEDBACK_SILENT_OUTPUT) {
        await Promise.all([verify(), saveMemory().catch(() => undefined), linesStored()])
        // There is no reply commit to drain these saves. The live turn still owns its lease.
        await queue.drain(step, 'before_silent_end')
        return await active.endWithoutReply()
      }
      const final = !envelopeOnly && ready && (!others.length || reply) && typeof text === 'string' && text.trim() ? text : undefined
      // What she said beside these calls is hers before any of them has a result.
      const asking = others.length && !replies.length ? makeToolCallBatchMessage(others.map(call => ({ ...call, payload: call.arguments })),
        start.withdrawals === withdrawals ? response.content : '', start.withdrawals === withdrawals ? response.protocolState : undefined) : undefined
      unanswered = asking && (() => { messages.push(asking) })
      // The thinking lines stand before anything the next step writes. An answer with nothing beside it
      // needs them only before it is committed, so they are written beside its last checks.
      if (asking) keepRequest([asking])
      if (!final || others.length) await linesStored()
      if (final && admitted?.dropped.length) console.warn('[sdk-chat] Unusable reply fields left out', { runId: active.runId, fields: admitted.dropped })
      // A finished answer is stored before anything else can fail, also before the calls beside it.
      const draft = final ? answerOptions(final) : undefined
      const saved = others.length ? draft : undefined
      // Resolve before any live check can vacate a citation slot. The recovery
      // evidence also contains uncited prior sources, so do not treat it as a citation.
      const draftRefs = draft?.sources ? bindKnowledgeCitations([...draft.sources],
        broker.referenceStore.currentTurnWorkspaceSources, citations.selections).flatMap(source => {
          if (!source || typeof source !== 'object') return []
          const ref = 'ref' in source ? source.ref : 'reference' in source ? source.reference : undefined
          return typeof ref === 'string' ? [ref] : []
        }) : []
      const used = draft ? turnReadEvidence(evidence).sourceRefs : []
      // A refused text is dealt with where the answer is committed.
      if (saved) await active.save(final!, saved).catch(error => { if (!(error instanceof AnswerRefused)) throw error })
      const batch = await executeBatch(active, broker, operations, response.servedRuntime, () => ++step)
      evidence.push(...batch.evidence)
      replaced.add(batch.replaced)
      mailboxStatuses.push(...batch.mailboxStatuses)
      const outputs = batch.messages
      if (operations.length) soleMail = step === 1 ? singleMailReceipt(outputs, evidence.length === 1) : undefined
      // Asked for under rules that somebody changed meanwhile: not saved, the model decides again.
      const held = waiting.length > 0 && !await broker.mayWrite()
      if (held) outputs.push(...(await executeBatch(active, broker, waiting.map(save => save.wire), response.servedRuntime, () => ++step)).messages)
      else queue.add(waiting)
      if (final && outputs.every(item => item.status === 'success')) {
        // Detached processing reports its own failure. A storage outage must
        // never discard an otherwise valid answer or cause a second delivery.
        // It must be stored before the commit, but not before the last evidence check starts.
        const checkpoint = saveMemory().catch(error => {
          console.error('[sdk-chat] Memory checkpoint unavailable', {
            runId: active.runId, code: error instanceof Error && /^[A-Z0-9_]+$/.test(error.message) ? error.message : 'CHECKPOINT_FAILED',
          })
        })
        const options = { ...draft!, settleChatMemory: queue.settlement(step) }
        try {
          return await active.complete(final, { ...options, thinking: await thinkingText(), beforeCommit: async () => {
            await Promise.all([verify(), checkpoint, linesStored()])
            const loss = historyLoss(shown, start.liveHistory)
            if (loss && (start.source?.selectedAnswerId && loss.refs.has('chat_message:' + start.source.selectedAnswerId) ||
                restsOnLoss(loss, { cited: draftRefs, read: used, stillRead: turnReadEvidence(evidence).sourceRefs, texts: [final, admitted?.fields ?? {}] },
                  [...start.history.map(turn => turn.content), start.userText], messages, shownBefore())))
              throw new AnswerNeedsRound()
            if (replaced.cited(options.sources, broker.referenceStore.currentTurnWorkspaceSources, citations.selections)) throw new AnswerNeedsRound()
          } })
        } catch (error) {
          if (!(error instanceof AnswerNeedsRound) || error instanceof AnswerRefused && corrected) throw error
          if (error instanceof AnswerRefused) { corrected = true; refusal = error.reason }
        }
        // With no per-word provenance the draft may quote the withdrawn message.
        // Leave the draft out of the next request, including the tool arguments.
        if (start.withdrawals !== withdrawals) {
          if (saved) await active.discard()
          if (!others.length) continue
          replies.length = 0
          calls.splice(0, calls.length, ...others)
        }
        // Not sent. A reply call gets the remark with its result below, plain text gets it here.
        if (!calls.length) {
          messages.push({ role: 'assistant', content: final, ...(response.protocolState ? { protocolState: response.protocolState } : {}) },
            { role: 'user', content: `[Server remark, not from the user]\nYour answer was not sent yet.\n${refusal ?? replacedRemark() + '\n' +
              'Give the complete answer now, corrected where the newer version matters.'} Do not repeat completed operations.` })
          refusal = undefined
          continue
        }
      } else if (saved) await active.discard()
      function answerOptions(answer: string): AnswerOptions {
        const { details, sources: named, ...fields }: Partial<ReplyFields> = admitted?.fields ?? {}
        const previous = start.previous
        const current = previous?.sources.flatMap(({ entity_id: id }, i) =>
          id && !previous.ended?.has(id) && !previous.withdrawn?.has(id) ? [i] : []) ?? []
        const listed = named ?? soleMail ?? (!reply && step === 0 && previous ? priorReplySources(answer, {
          items: current.map(i => previous.items[i]!), sources: current.map(i => previous.sources[i]!),
        }) : undefined)
        const sources = answerSources(details ? answer + '\n\n' + details : answer, listed, citations.selections)
        const read = turnReadEvidence(evidence)
        const prior = current.map(i => previous!.sources[i]!.entity_id!)
        // A cited result can precede the previous answer. Carry its checked reference into recovery too.
        for (const number of sources ?? []) {
          const selected = typeof number === 'number' && citations.selections[number - 1]
          if (selected && selected.entity_id && broker.referenceStore.currentTurnWorkspaceSources.includes(selected)) prior.push(selected.entity_id)
        }
        return {
          ...fields, toolCallId: reply?.id, referenceStore: broker.referenceStore, stepIndex: ++step, usage,
          answerBy: answerIdentity(response.servedRuntime), mailboxStatuses,
          mailCoverage: latestMailCounts(evidence.flatMap(item => item.mailCoverage ?? [])),
          requestText: start.input.userText,
          sources, citationSelections: citations.selections, ownNumbers: start.previous?.ownNumbers,
          details,
          beside: [...new Set([...queue.callIds, ...others.map(call => call.id)])],
          evidence: { ...read, sourceRefs: [...new Set([...read.sourceRefs, ...prior])] },
        }
      }
      if (!calls.length) throw new Error('CHAT_EMPTY_MODEL_RESPONSE')
      // A reply proposed alongside unfinished work is a draft. The next call
      // sees the actual results and can answer without repeating the action.
      for (const draft of replies) outputs.push({
        tool_use_id: draft.id, tool: draft.name, payload: draft.arguments, status: 'error' as const,
        result: JSON.stringify({ delivered: false, error_code: 'CHAT_REPLY_PENDING',
          message: envelopeOnly ? repair : refusal ?? 'Use the returned results and provide one complete answer. Do not repeat completed operations.' }),
      })
      refusal = undefined
      if (!held) outputs.push(...waiting.map(({ wire }) => queuedChatMemoryResult({ id: wire.id, name: wire.name, payload: wire.arguments })))
      // A rule or preference saved here applies from the next request on. Load it before that request is written.
      if (operations.some(call => call.name === 'knowledge_remember' || call.name === 'execute')) await revalidate('exchange')
      // Building the results issues the numbers that the remark names.
      const cite = citations.headings(broker.referenceStore.currentTurnWorkspaceSources)
      const results = quotes.capture(cite, knowledgeQuotes => {
        const batch = makeToolResultBatchMessage(outputs.map(item => item.tool === 'workspace_read'
          ? { ...item, projection: { ...item.projection, knowledgeQuotes } } : item), 'chat', cite)
        return withServerNote(batch, replacedRemark())
      })
      rememberRound(results, batch.evidence, outputs)
      messages.push(makeToolCallBatchMessage(calls.map(call => ({ ...call, payload: call.arguments })),
        start.withdrawals === withdrawals ? response.content : '',
        start.withdrawals === withdrawals ? response.protocolState : undefined), results, ...await files.pictures.opened(batch.messages))
      unanswered = undefined
      if (operations.some(call => call.name === 'get_my_capabilities')) await broker.registerSchemas(batch.messages)
    }
  } catch (error) {
    // A failed or stopped turn keeps the lines shown so far, stored before the run is ended.
    await linesStored()
    // Also what it sent, files and tool results included, and the calls it had not answered: the next request continues
    // this one unchanged. Nothing after a refused source, and nothing is touched when another worker has taken the run over.
    if (!(active.signal.reason instanceof RunLeaseLostError)) {
      if (!refused) unanswered?.()
      await (!refused && keepSent ? keepSent() : dropSent?.())?.catch(() =>
        console.error('[sdk-chat] Sent request not kept', { runId: active.runId }))
    }
    console.error('[sdk-chat] Turn failed', { runId: active.runId, error: error instanceof Error ? error.name : 'unknown',
      code: error instanceof Error && /^[A-Z0-9_]+$/.test(error.message) ? error.message : undefined })
    // No answer came. What the user asked to remember is saved all the same, unless the run was stopped.
    if (!active.signal.aborted) await saves?.drain(step, 'before_failure').catch(() => undefined)
    return await active.fail(error, refused || error instanceof Error && error.message.startsWith('SDK_SOURCE_NOT_AUTHORIZED'))
  } finally {
    // The reply is stored. Costs of judgments it used are settled before this turn gives up its connections.
    await settled?.()
    await sentWritten?.()
    active.close()
  }
}
