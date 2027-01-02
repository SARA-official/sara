import { liveRead } from '../../../services/chat/liveRead'
// One write-ahead step per provider invocation. Direct and SDK calls enter
// the same executor. Only the server assigns evidence, actor and lease.
import { getDatabase } from '../../../config/database'
import type { MailboxReadStatus } from '../../../services/read-adapters/ReadAdapter'
import type { NativeToolCall, NativeToolTurnResult } from '../../../ai-runtime/messages/chatTurnTypes'
import { executeCanonicalAgentTool } from '../tools/executor'
import { checkOnboardingToolCall } from '../../../onboarding/onboardingChatRuntime'
import {
  assertTurnEvidenceCurrent, bindDirectReadEvidence, dispatchDirectRead, fourReadSlots, type ReadSlots, type TurnEvidence,
} from '../sdk/sdkHost'
import { refusedIds, withheldPageCode, withoutRefusedEntries } from '../sdk/readEvidence'
import { withheldPageText } from '../runtime/failureText'
import { forgetWithheldSources, rememberedWorkspaceSources, type CanonicalAgentToolReferenceStore } from '../tools/executor/references'
import { expandWorkspaceReadCalls, regroupWorkspaceReadResults } from '../runtime/loopToolSupport'
import { runChatProgram } from '../sdk/chatProgram'
import { onlyReads } from '../tools/registry'
import { beginStepRecord, extractCoreEngineActionLogId, settleStepRecord } from '../runtime/stepRecovery'
import { chatCarrierArgumentRepairs } from '../runtime/toolSchemaProjection'
import { recordToolArgumentSyntaxStep } from '../runtime/toolArgumentSyntax'
import { isToolResultError, memoryRefusalReceipt, parseToolResultError } from '../runtime/loopToolSupport'
import { LOST_CALL_NOTE } from '../../../ai-runtime/tools/readsBeforeLostCall'
import type { ActiveChat, ChatBroker } from './broker'
import { isRecordChange } from './recordChanges'
import { changeSteps } from './changeSteps'
import { executeCustomRecordChange } from '../runtime/customRecordChange'
import { projectChatRecordChangeRefusal } from '../runtime/chatRecordChangeRuntime'
import { directReadWave } from '../../../services/read-adapters/directReadWave'
import { headerFromList, runMailAwareWave } from './mailWave'
import { openedReadGroup } from './readGroups'
import { callKind, readWaves } from './readWaves'
import { forgetRemovedRecord } from '../session/removedRecords'
import type { ChangedEntry } from '../session/replacedEntries'
import { beginLogolyticsTurnPhase, recordLogolyticsToolCall, withChatRead } from '../../../observability/logolytics'

// Safe tool outcome metadata only. Never arguments, result text or user data.
function logolyticsToolOutcome(result: string) {
  try {
    const parsed: unknown = JSON.parse(result)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const record = parsed as Record<string, unknown>
    const nested = (key: string) => record[key] && typeof record[key] === 'object' && !Array.isArray(record[key])
      ? record[key] as Record<string, unknown> : undefined
    const delivery = nested('delivery_coverage')
    const coverageObject = nested('coverage')
    const pagination = nested('pagination')
    const rawCoverage = record.coverage
    let coverage: 'complete' | 'partial' | 'unknown' | undefined
    if (rawCoverage === 'complete' || rawCoverage === 'partial' || rawCoverage === 'unknown') coverage = rawCoverage
    else if (rawCoverage === true) coverage = 'complete'
    else if (rawCoverage === false) coverage = 'partial'
    else {
      const complete = typeof delivery?.complete_for_request === 'boolean' ? delivery.complete_for_request
        : typeof coverageObject?.complete_for_request === 'boolean' ? coverageObject.complete_for_request
          : typeof coverageObject?.complete === 'boolean' ? coverageObject.complete
            : typeof record.complete === 'boolean' ? record.complete : undefined
      if (complete !== undefined) coverage = complete ? 'complete' : 'partial'
      else if (record.status === 'error' || record.status === 'rejected' || typeof record.error_code === 'string') coverage = 'unknown'
    }
    const hasMore = typeof record.has_more === 'boolean' ? record.has_more
      : typeof record.hasMore === 'boolean' ? record.hasMore
        : typeof pagination?.has_more === 'boolean' ? pagination.has_more
          : typeof coverageObject?.has_more === 'boolean' ? coverageObject.has_more : undefined
    return {
      ...(coverage ? { coverage } : {}),
      ...(hasMore === undefined ? {} : { hasMore }),
    }
  } catch {
    return {}
  }
}

const HELD_WRITE = JSON.stringify({ status: 'rejected', error_code: 'RULES_CHANGED_BEFORE_WRITE', executed: false,
  message: 'Not executed. A rule or preference changed after you asked for this. Read the lists as they are now and decide again.' })

type Program = Awaited<ReturnType<typeof runChatProgram>>

// Only a persisted answer releases the turn before its saves. Both other phases still own the active run.
export type QueuedSavePhase = 'after_answer' | 'before_failure' | 'before_silent_end'

export async function executeOperation(active: ActiveChat, broker: ChatBroker, wire: NativeToolCall,
  served: NativeToolTurnResult['servedRuntime'], stepIndex: number, sharedList?: Parameters<typeof headerFromList>[0],
  predecessors?: Promise<boolean>,
  /** A save that waited for the answer. Recheck permission at the write as for an immediate call. */
  waited?: QueuedSavePhase, nextIndex?: () => number, withSlot?: ReadSlots) {
  await active.assertActive()
  if (!isRecordChange(wire)) return executeCall(active, broker, wire, await broker.admit(wire), served, stepIndex, sharedList, predecessors, waited, withSlot)
  const calls = await broker.changes.admit(wire)
  const done: Awaited<ReturnType<typeof executeCall>>[] = []
  for (const call of calls) {
    done.push(await executeCall(active, broker, wire, call, served, done.length ? nextIndex?.() ?? stepIndex : stepIndex))
    // The second command builds on the first. After an error the rest is named, never run.
    if (done.at(-1)!.message.status === 'error') break
  }
  const last = done.at(-1)!
  if (calls.length === 1) return last
  return { ...last, mailboxStatuses: done.flatMap(item => item.mailboxStatuses), message: { ...last.message, result: changeSteps(calls.map(call => call.name), done.map(item => item.message)) } }
}

async function executeCall(active: ActiveChat, broker: ChatBroker, wire: NativeToolCall, call: NativeToolCall,
  served: NativeToolTurnResult['servedRuntime'], stepIndex: number, sharedList?: Parameters<typeof headerFromList>[0],
  predecessors?: Promise<boolean>, waited?: QueuedSavePhase, withSlot?: ReadSlots) {
  const mailboxStatuses: MailboxReadStatus[] = []
  let result: string
  let program: Program | undefined
  let read: TurnEvidence | undefined
  let replaced: ReadonlyMap<string, ChangedEntry> = new Map()
  let stepId: string
  let latencyMs: number
  let status: 'error' | 'success'
  let error: ReturnType<typeof parseToolResultError>
  // Match the diagnostic step interval, including settlement but not the wait
  // for earlier steps to be displayed. Concurrent phases share one clock.
  const startedPerf = performance.now()
  const finishTool = beginLogolyticsTurnPhase('tools')
  try {
    const db = getDatabase()
    const startedAt = new Date()
    const fence = { db, sessionId: active.sessionId, tenantId: active.run.tenant_id, runId: active.runId,
      runLeaseOwner: active.leaseOwner, runLeaseGeneration: active.leaseGeneration, toolKey: call.name }
    stepId = await beginStepRecord({ ...fence, stepIndex, toolCallId: call.id,
      inputJson: wire.arguments, normalizedInputJson: call.arguments }, { startedAt })
    await recordToolArgumentSyntaxStep(db, active.run.tenant_id, active.runId, stepId, wire)
    let store: CanonicalAgentToolReferenceStore | undefined
    let known: ReadonlySet<object> = new Set()
    let registered = ''
    try {
      if (call.validationError) {
        result = projectChatRecordChangeRefusal(JSON.stringify({ status: 'rejected', error_code: call.validationError.code,
          message: call.validationError.message, executed: false }), call.validationError)
      } else if (call.name !== 'code.run' && !onlyReads(call.name, call.arguments) &&
          !await broker.mayWrite()) {
        // Reads go on. What changes something is decided again under the rules as they are now.
        result = HELD_WRITE
      } else {
        const bound = await broker.bind(call, stepId, served, wire.name === 'execute' || call.name === 'code.run')
        const input = { ...bound, runtime: { ...bound.runtime!,
          normalizationRepairs: [
            ...chatCarrierArgumentRepairs({ tool: wire.name, payload: wire.arguments }),
            ...(wire.argumentSyntaxRepairs?.filter(item => item.kind === 'batch_page' || item.kind === 'knowledge_details') ?? []),
            ...(wire.name === 'workspace_read' && wire.arguments.domain === 'task' && wire.arguments.read_mode === 'detail' &&
              /^(?:\d+|\[\d+\])$/.test(String(wire.arguments.record_ref)) && String(call.arguments.record_ref).startsWith('task:')
              ? [{ kind: 'task_number', detail: 'Opened the task with the matching sign.' }] : []),
          ],
          recordMailboxStatus: (status: MailboxReadStatus) => { mailboxStatuses.push({ ...status }) },
          ...(waited === 'after_answer' ? { queuedMemoryAfterReply: true } : {}),
        } }
        if (call.name === 'code.run') {
          program = await runChatProgram({
            db, input, signal: active.signal, cursors: broker.cursors, predecessors, mayWrite: broker.mayWrite, withSlot,
            executeTool: async request => {
              await broker.loadSchema(request.toolName)
              return executeCanonicalAgentTool({ ...request, payload: broker.openRecords(request.payload) }, db)
            },
          })
          read = program.read
          result = JSON.stringify(program.receipt)
        } else {
          const onboarding = await checkOnboardingToolCall(db, input)
          if (call.name === 'workspace_read') {
            store = input.referenceStore
            known = rememberedWorkspaceSources(store)
            const shared = onboarding == null && sharedList ? headerFromList(sharedList) : undefined
            result = onboarding ?? shared ?? await dispatchDirectRead(db, input, active.signal,
              request => executeCanonicalAgentTool(request, db))
            registered = result
            // The producing list retains its original disclosure guard in this batch.
            read = shared ? undefined : bindDirectReadEvidence(input, result, startedAt)
            while (read) try { replaced = await assertTurnEvidenceCurrent(db, [read], active.signal); break } catch (error) {
              // One entry the check refuses does not cost the others. The rest is checked again on its own. Several gates
              // can refuse one after the other: each round leaves out at least one entry, or passes the refusal on.
              const kept = JSON.stringify(withoutRefusedEntries(error, JSON.parse(result) as Record<string, unknown>))
              forgetWithheldSources(store, known, registered, kept, refusedIds(error))
              result = kept
              read = bindDirectReadEvidence(input, result, startedAt)
            }
          } else if (call.name === 'connected_system_read' || call.name === 'connected_result_read') {
            result = onboarding ?? await liveRead(input, active.signal, () =>
              withChatRead({ readId: stepId, attempt: 1 }, () => executeCanonicalAgentTool(input, db)))
          } else if (call.name === 'execute') result = onboarding ??
            // Records of a user-defined type have no command of their own. The board right carries them.
            await executeCustomRecordChange(db, { ...input, toolName: 'board_create' })
          else if (onlyReads(call.name, call.arguments)) {
            result = onboarding ?? await liveRead(input, active.signal, () => executeCanonicalAgentTool(input, db))
          } else result = onboarding ?? await executeCanonicalAgentTool(input, db)
        }
      }
    } catch (error) {
      // Withhold only this new result. A revoked source from a previous round
      // must still stop delivery through the coordinator's evidence checks.
      if (!(error instanceof Error)) throw error
      const invalid = call.name === 'code.run' && error.message === 'SDK_PROGRAM_INVALID'
      const denied = (call.name === 'workspace_read' || call.name === 'code.run') &&
        error.message === 'SDK_SOURCE_NOT_AUTHORIZED'
      if (!invalid && !denied) throw error
      await active.assertActive()
      read = undefined
      program = undefined
      forgetWithheldSources(store, known, registered, undefined, refusedIds(error))
      // Not a missing right: say what happened, and whether reading again can help.
      const withheld = call.name === 'workspace_read' ? withheldPageCode(error) : undefined
      result = JSON.stringify({ status: 'error', error_code: withheld ?? error.message,
        message: withheld ? withheldPageText(withheld) : invalid ? 'Supply only a non-empty source string. No program was run.' :
          'This result was withheld. Coverage is unknown. Use other authorized results, state the gap and do not retry this request or repeat writes.' })
    }
    error = parseToolResultError(result)
    status = isToolResultError(result) ? 'error' as const : 'success' as const
    if (status === 'success' && !program && !onlyReads(call.name, call.arguments))
      forgetRemovedRecord(broker.referenceStore, call.name, result)
    // No model reads this result any more. Its receipt has to say that nothing was saved, and why.
    if (waited && status === 'error') result = memoryRefusalReceipt(result, error?.error_code)
    await active.assertActive()
    latencyMs = Date.now() - startedAt.getTime()
    await settleStepRecord({ ...fence, stepId, resultStatus: status,
      resultJson: { tool_result: result, ...(program ? { chat_program_evidence: program.evidence } : {}) },
      latencyMs, actionLogId: extractCoreEngineActionLogId(call.name, result),
      errorJson: error ? { code: error.error_code } : null,
    })
  } finally {
    finishTool?.()
  }
  const endedAt = performance.now()
  // A program that overlapped earlier reads is shown only after them, so its
  // view sees the chat paths and references those reads registered.
  await predecessors
  recordLogolyticsToolCall({
    stepIndex, stepId, toolCallId: call.id, tool: call.name,
    startedAt: startedPerf, endedAt, latencyMs,
    status, errorCode: error?.error_code ?? null,
    resultBytes: Buffer.byteLength(result, 'utf8'),
    ...logolyticsToolOutcome(result),
  })
  return {
    message: { tool_use_id: wire.id, tool: wire.name, payload: wire.arguments,
      ...(program ? { projection: program.projection } : {}),
      result: program ? program.modelResult(result)
        : status === 'success' && wire.name === 'workspace_read' ? broker.mailPaths.attach(wire.arguments, result) : result, status },
    read,
    replaced,
    mailboxStatuses: status === 'success' ? mailboxStatuses : [],
  }
}

// A provider batch has one reply. Every leaf retains its own lease-bound step,
// source evidence and outcome, including an explicit failure for a missing leaf.
export async function executeBatch(active: ActiveChat, broker: ChatBroker, calls: NativeToolCall[],
  served: NativeToolTurnResult['servedRuntime'], nextIndex: () => number) {
  const parent = await Promise.all(calls.map(openedReadGroup).map(async call => ({ ...call, payload: call.arguments,
    kind: await callKind(call, broker.resolveOperation) })))
  const results: Awaited<ReturnType<typeof executeOperation>>[] = []
  // Direct calls and the reads of a program share these slots, one for each database connection of the turn.
  const withSlot = fourReadSlots()
  for (const wave of readWaves(parent)) {
    // Preserve provider order and settle every in-flight step before releasing the run.
    const leaves = expandWorkspaceReadCalls(wave).map(call => ({ ...call, index: nextIndex() }))
    const group = new WeakMap()
    const run = (call: typeof leaves[number], shared?: typeof results[number], predecessors?: Promise<boolean>) =>
      directReadWave.run(group, () => executeOperation(active, broker, { ...call, arguments: call.payload }, served, call.index, shared?.message,
        predecessors, undefined, nextIndex, withSlot))
    const direct = leaves.filter(call => call.kind === 'read' || call.kind === 'change')
    const reads = runMailAwareWave(direct, (call, shared?: typeof results[number]) => withSlot(active.signal, () => run(call, shared)))
    // The writes of a program wait until every direct call of the wave and every program before it was checked and
    // settled. A read that reports an error is settled too. A program holds no slot itself, only its reads do.
    let settled = reads.then(items => items.every(item => item.status === 'fulfilled'), () => false)
    const programs = leaves.filter(call => !direct.includes(call)).map(call => {
      const before = settled
      const running = run(call, undefined, leaves.length > 1 ? before : undefined)
      settled = Promise.all([before, running.then(() => true, () => false)]).then(done => done.every(Boolean))
      return running
    })
    const [readOutcomes, programOutcomes] = await Promise.all([reads, Promise.allSettled(programs)])
    for (const call of leaves) {
      const item = (direct.includes(call) ? readOutcomes : programOutcomes).shift()!
      if (item.status === 'rejected') throw item.reason
      results.push(item.value)
    }
  }
  const lost = new Set(calls.filter(call => call.lostCall).map(call => call.id))
  const messages = regroupWorkspaceReadResults(parent, results.map(item => item.message), 'chat')
    .map(message => lost.has(message.tool_use_id) ? { ...message, diagnostic: LOST_CALL_NOTE } : message)
  broker.changes?.remember(messages)
  return {
    evidence: results.flatMap(output => output.read ? [output.read] : []),
    replaced: new Map(results.flatMap(output => [...output.replaced])),
    mailboxStatuses: results.flatMap(output => output.mailboxStatuses),
    messages,
  }
}
