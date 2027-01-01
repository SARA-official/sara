// Recheck the bound source, preceding exchange and current instruction revision before disclosure.
// Provider authorization and lease ownership remain the caller's responsibility.
import { AsyncResource } from 'node:async_hooks'
import type { Kysely } from 'kysely'
import type { Database } from '../../../config/database'
import type { NativeToolTurnInput } from '../../../ai-runtime/gateway/chatTurnGateway'
import { readChatInstructionRevision, subscribeRuntimeConfigurationChanges } from '../../../ai-runtime/RuntimeConfigurationRevision'
import { readChatContinuity } from '../../../db/operations/chatContinuity'
import { readOwnKnowledgeChanges, readReplacedKnowledge } from '../../../db/operations/chatOwnKnowledge'
import { readChatSource } from '../../../db/operations/chatSource'
import { sourceRefusal } from '../../../db/operations/sourceRefusal'
import { getChatTurnSnapshotScope } from '../../../services/chat/ChatTurnSnapshot'
import { recordStepTiming, timeStepAwait } from '../runtime/stepTimings'
import { changedRulesNote, storedRule } from './instructionMarkdown'
import { collectHistoryProof } from './previousMarks'
import { priorRows, type HistoryProof } from './previousEvidence'
import { getDatabaseTenantContext } from '../../../services/DatabaseTenantContext'
import { isOwnWork } from '../../../services/MailboxReadAccess'
import { answersStillSame, chatHistory, chatHistoryAsAllowed, chatHistoryStillOpen, readHistoryNow, historyInFull, linesStillSame, refreshHistoryOriginals, stepsStillSame, withCheckedOriginals, withHistoryFiles, withoutMessages, type ChatHistory } from './chatHistory'
import { carryDisclosure, checkDisclosure } from './disclosure'
import type { Original } from '../runtime/compactedTurns'
import { currentStartForTurn, type StartReceipt } from './liveInput'

// A tenant-wide epoch can move without changing this chat's instructions.
// Share only the comparison for this immutable start, database and exact revision.
// Source, continuity and the live revision are still read on every disclosure.
type Comparison = { db: Kysely<Database>; revision: string; checked: Promise<void> }
const comparisons = new WeakMap<StartReceipt, Comparison>()
// A notification received while assembling the first input cannot yet start a comparison.
// It only changes the order of work on the first disclosure, never the decision.
const changedDuringAssembly = new WeakSet<object>()

function replayedSources(history: ChatHistory | undefined) {
  const originals = history?.parts.originals
  if (originals?.length) return new Set(originals.flatMap(row => row.closed ? [] : row.sourceRefs))
}

async function verifyOriginals(db: Kysely<Database>, prepared: StartReceipt['prepared'], joined?: () => Promise<HistoryProof | undefined>) {
  const { previous, selection, history } = prepared
  const replay = prepared.previousInHistory ? replayedSources(history) : undefined
  if (selection && selection.evidence.assertCurrent !== previous?.assertCurrent) {
    await selection.evidence.assertCurrent(db, joined, replay)
    for (const ref of selection.evidence.withdrawn ?? []) previous?.withdrawn.add(ref)
  }
  if (previous) await timeStepAwait('start.previous_authority', () => previous.assertCurrent(db, joined, replay))
}

/**
 * May this turn go on with the rules as they are now? A rule that is new, or that has a newer version in its place, never
 * ends the answer: the next request carries the new list. Neither does anything this turn changed itself. A rule that no
 * longer applies ends it, and so does any doubt about why it is gone. Returns the rules that somebody else added or changed,
 * and those that got a newer version. The turn may have worked with the older one, so its rights are asked again each time.
 */
async function changedRules(db: Kysely<Database>, { key, prepared, replacedByOthers = new Set() }: StartReceipt, current: StartReceipt['prepared']) {
  const ended = (ids: readonly string[] = []) => sourceRefusal('CHAT_START_EVIDENCE_CHANGED', 'rule', ids.map(id => 'atomic_unit:' + id))
  if (current.input.policyText !== prepared.input.policyText) throw ended()
  if (current.contextDigest !== prepared.contextDigest) {
    // A rules notification can also be the notification of the withdrawal.
    // Only the old exchange or selection may disappear. The binding stays exact.
    const lost = [prepared.exchange?.request?.id, prepared.exchange?.answer?.id, prepared.selection?.answer.id]
      .some(id => id && prepared.history?.parts.rows.some(row => row.id === id && row.open) &&
        current.history && (current.history.closed.has(id) || !current.history.parts.rows.some(row => row.id === id && row.open)))
    if (!lost || !prepared.bindingDigest || current.bindingDigest !== prepared.bindingDigest) throw ended()
  }
  // The results of the previous answer may have changed since their own check. They keep the rule of that check.
  await verifyOriginals(db, prepared)
  const changed = [...new Set([...prepared.rules.keys(), ...current.rules.keys()])]
    .filter(id => prepared.rules.get(id) !== current.rules.get(id))
  const others = new Set<string>()
  const own = await readOwnKnowledgeChanges(db, key, [...changed, ...replacedByOthers])
  // An entry that is gone although its latest change left it active was hidden by someone else.
  const foreign = changed.filter(id => !(current.rules.has(id) ? own.current : own.ended).has(id))
  const replaced = new Set([...[...replacedByOthers].filter(id => !own.ended.has(id)), ...foreign.filter(id => !current.rules.has(id))])
  const newer = await readReplacedKnowledge(db, key, [...replaced], current.rules)
  const gone = [...replaced].filter(id => !newer.has(id))
  if (gone.length) throw ended(gone)
  for (const id of foreign) {
    const at = current.rules.has(id) ? id : newer.get(id)!
    const before = prepared.rules.get(id), was = before === undefined ? undefined : storedRule(before, key), now = storedRule(current.rules.get(at)!, key)
    // A rule that is only a hint by now, or meant for another chat, was withdrawn from this one.
    if (was && was.applies && !now.applies) throw ended([id])
    if (now.applies && (!was?.applies || was.line !== now.line) && !own.current.has(at)) others.add(at)
  }
  return { others, replaced }
}

/** What the next request says about changes by somebody else. The rules themselves stand in their lists. */
export function noteOfChangedRules({ key, prepared, changedByOthers }: StartReceipt) {
  const wordings = [...changedByOthers ?? []].flatMap(id => {
    const rule = prepared.rules.get(id)
    return rule ? [storedRule(rule, key).wording] : []
  })
  return wordings.length ? '\n\n' + changedRulesNote(wordings) : ''
}

function sameOriginals(before: StartReceipt['prepared']['previous'], after: StartReceipt['prepared']['previous']) {
  return before?.authorityDigest && after?.authorityDigest && !before.ended.size && !after.ended.size &&
    !before.withdrawn?.size && !after.withdrawn?.size &&
    before.authorityDigest() === after.authorityDigest()
}

// A rules refresh can replace the profile during a live check, but cannot reopen a refused answer.
async function keepClosures(db: Kysely<Database>, key: StartReceipt['key'], fresh: ChatHistory | undefined, shown: ChatHistory | undefined) {
  if (!fresh || !shown || shown === fresh) return fresh
  let history = fresh, previous = shown
  if (history.parts.sent || previous.parts.sent) {
    // Both can still go on as the conversation was sent. Otherwise each is compared from its stored steps.
    const state = ({ open, closed, parts }: ChatHistory) => JSON.stringify([open, [...closed].sort(), parts.sent?.proof.turn, parts.changes ?? 0,
      parts.originals?.map(row => row.kind === 'tool_result' && [row.stepId, row.closed, row.disclosure])])
    if (state(history) === state(previous)) return previous.parts.fileVersions ? withHistoryFiles(db, key, history, previous.parts.fileVersions) : history
    history = await historyInFull(db, key, history)
    previous = await historyInFull(db, key, previous)
  }
  const open = new Set(history.open)
  const lost = [...previous.closed, ...previous.open.filter(entry => !open.has(entry)).map(entry => entry.split(':')[0]!)]
  // The new profile does not issue a new conversation. Revalidate the actual
  // steps of this turn, including partial pages and any earlier withdrawals.
  const { originals, views, fileVersions, changes, lost: withdrawn } = previous.parts
  if (originals?.length || fileVersions) {
    const kept = chatHistory({ ...history.parts, originals, views, fileVersions, changes,
      lost: [...history.parts.lost ?? [], ...withdrawn ?? []] },
      new Set([...history.closed, ...lost]), history.render, history.selected, history.profile)
    // The newer snapshot may already have closed a step that this turn still shows. Its stamp says nothing changed
    // since, so nobody would ask again.
    return originals?.length ? withCheckedOriginals(kept, history.parts.originals) : kept
  }
  return withoutMessages(history, lost)
}

async function compareInstructions(db: Kysely<Database>, start: StartReceipt, revision: string, verifyPrevious: boolean) {
  const prior = comparisons.get(start)
  if (prior?.db === db && prior.revision === revision) {
    await prior.checked
    return false
  }
  // What this comparison starts from. A later one can adopt its newer list before this one has read its own.
  const given = { ...start }, { key, prepared } = given
  let verifiedHere = false
  const compared = async (comparison: Comparison) => {
    recordStepTiming('start.revalidated_after_change', 1)
    const { loadCurrentChatInput } = await import('./currentInput')
    // Let the new snapshot verify this probe against its own counters and database clock.
    // A concurrent write or expiry still makes it read the full validity boundary again.
    const refs = prepared.records?.refs.length ? prepared.records.refs : undefined
    const held = prepared.history?.parts.held
    const current = held ? await loadCurrentChatInput(db, key, prepared.ownerPrefix, revision, refs, held)
      : refs ? await loadCurrentChatInput(db, key, prepared.ownerPrefix, revision, refs)
      : await loadCurrentChatInput(db, key, prepared.ownerPrefix, revision)
    if (!current.memoryRevision) throw new Error('CHAT_START_EVIDENCE_CHANGED')
    if (current.input.policyText !== prepared.input.policyText || current.comparisonDigest !== prepared.comparisonDigest ||
        given.replacedByOthers?.size) {
      const { others, replaced } = await changedRules(db, given, current)
      if (others.size) start.foreignChanges = (start.foreignChanges ?? 0) + 1
      // A comparison that began later saw a newer list. It must not be overwritten by this one.
      if (comparisons.get(start) === comparison) {
        recordStepTiming('start.rules_adopted', 1)
        recordStepTiming('start.rules_changed_by_others', others.size)
        // Checks of the previous answer keep comparing with what this turn was first given.
        start.prepared = Object.freeze({ ...current, history: await keepClosures(db, key, current.history, start.prepared.history),
          previous: prepared.previous, exchange: prepared.exchange, previousInHistory: prepared.previousInHistory && current.previousInHistory })
        carryDisclosure(current, start.prepared, !!prepared.previous && !sameOriginals(prepared.previous, current.previous))
        start.changedByOthers = new Set([...start.changedByOthers ?? [], ...others])
        start.replacedByOthers = replaced
      }
    } else if (verifyPrevious && current.memoryRevision === revision && sameOriginals(prepared.previous, current.previous) &&
        ((!prepared.selection && !current.selection) || (prepared.selection && current.selection &&
          sameOriginals(prepared.selection.evidence, current.selection.evidence)))) {
      // Only this caller opened that fresh snapshot. Other disclosures still check their
      // own sources, even when they joined the same comparison or a listener got here first.
      verifiedHere = true
    }
    // A snapshot opened after the epoch probe may already see another write.
    return current.memoryRevision === revision
  }
  const comparison: Comparison = { db, revision, checked: Promise.resolve() }
  comparisons.set(start, comparison)
  const checked = compared(comparison)
  comparison.checked = checked.then(() => undefined)
  const forget = () => { if (comparisons.get(start) === comparison) comparisons.delete(start) }
  void checked.then(unchanged => { if (!unchanged) forget() }, forget)
  await comparison.checked
  return verifiedHere && comparisons.get(start) === comparison && start.prepared === prepared ? revision : false
}

async function compareLiveInstructions(db: Kysely<Database>, start: StartReceipt, verifyPrevious = false) {
  const { key, prepared } = start
  const compared = comparisons.get(start)
  const revision = await readChatInstructionRevision(db, key.tenantId,
    compared?.db === db ? compared.revision : prepared.memoryRevision)
  return revision !== prepared.memoryRevision && await compareInstructions(db, start, revision, verifyPrevious)
}

/**
 * Another writer can move the revision while this turn reads or the model writes, most often the memory pass
 * of the previous turn. Compare at that moment, beside the work, and not only when the next request waits.
 * This decides nothing: each disclosure reads the live revision and reuses a comparison of exactly that one.
 */
export async function withEarlyComparison<T>(db: Kysely<Database>, tenantId: string, run: () => Promise<T>): Promise<T> {
  let running: Promise<void> | undefined
  let again = false, closed = false
  const compare = async () => {
    do {
      again = false
      const start = currentStartForTurn()
      // A failed or refused comparison is not remembered. The next disclosure repeats it and refuses.
      if (start) await compareLiveInstructions(db, start).catch(() => undefined)
      else {
        const scope = getChatTurnSnapshotScope()
        if (scope) changedDuringAssembly.add(scope)
      }
    } while (again && !closed)
  }
  // The hint arrives outside the turn; the comparison needs the turn's actor and connections.
  const unsubscribe = subscribeRuntimeConfigurationChanges(AsyncResource.bind((changed: string | null) => {
    if (changed !== null && changed !== tenantId.toLowerCase()) return
    if (running) { again = true; return }
    running = compare().finally(() => { running = undefined })
  }))
  try { return await run() }
  finally { closed = true; unsubscribe(); await running }
}

// Only callers present before the first read share its decision. A new send, even
// while an earlier query is in flight, must see every intervening commit.
const pending = new WeakMap<StartReceipt, { db: Kysely<Database>; scope: string; check: Promise<void> }>()
export function revalidateStart(db: Kysely<Database>, start: StartReceipt, disclosure: 'full' | 'exchange' = 'full'): Promise<void> {
  const scope = JSON.stringify([disclosure, getDatabaseTenantContext(), isOwnWork()])
  const prior = pending.get(start)
  if (prior?.db === db && prior.scope === scope) return prior.check
  const check: Promise<void> = Promise.resolve().then(() => {
    if (pending.get(start)?.check === check) pending.delete(start)
    return checkStart(db, start, disclosure)
  })
  pending.set(start, { db, scope, check })
  return check
}

async function checkStart(db: Kysely<Database>, start: StartReceipt, disclosure: 'full' | 'exchange'): Promise<void> {
  const { key } = start
  let { prepared } = start
  await timeStepAwait('start.before_dispatch', async () => {
    const quick = await checkDisclosure(prepared, db, key)
    if (quick && start.prepared !== prepared) return revalidateStart(db, start, disclosure)
    const shown = (disclosure === 'full' || !!prepared.history?.parts.originals?.length) && prepared.history
    // A conversation taken over as it was sent is loaded once something of it has changed. A step that no row alone
    // decides about is asked by itself, and changes nothing while the answer is the same.
    let loading = false, askedAlone: Awaited<ReturnType<typeof stepsStillSame>> | undefined, answersAlone: Awaited<ReturnType<typeof answersStillSame>>
    if (shown && shown.parts.sent) {
      loading = !quick || quick.rebind || quick.titles && shown.parts.lines.size > 0 && !await linesStillSame(db, key, shown)
      if (!loading && quick!.affected.size) {
        answersAlone = await answersStillSame(db, key, shown, quick!.affected, quick!.unchanged)
        loading = !answersAlone
      }
      if (!loading && quick!.results.size) {
        askedAlone = await stepsStillSame(db, key, shown, quick!.results)
        loading = !askedAlone
      }
    }
    const history = shown
    const renewed = history && (quick?.rebind || loading)
      ? await (await import('./currentInput')).refreshChatDisclosure(db, key, prepared,
        (tx, proof) => verifyOriginals(tx, prepared, async () => proof)) : undefined
    const selected = prepared.selection?.answer
    const readSource = () => readChatSource(db, key)
    const continuity = () => readChatContinuity(db, prepared.source, key.turnId, undefined, selected)
    const readBoth = async () => {
      if (renewed) return [renewed.source, renewed.exchange] as const
      if (quick && !quick.rebind && !quick.boundary) return [prepared.source, prepared.exchange] as const
      if (db.isTransaction) return [await readSource(), await continuity()] as const
      // Cancellation invalidates both queries. Keep the error of the source
      // check first, independent of which parallel reader finished first.
      const [source, prior] = await Promise.allSettled([readSource(), continuity()])
      if (source.status === 'rejected') throw source.reason
      if (prior.status === 'rejected') throw prior.reason
      return [source.value, prior.value] as const
    }
    const [source, exchange] = await readBoth()
    if (JSON.stringify(source) !== JSON.stringify(prepared.source)) throw new Error('CHAT_START_MESSAGE_CHANGED')
    // Search may quote the preceding answer. If it depends on an earlier
    // step, recompute its visibility before letting that quotation leave.
    const withdrawn: string[] = []
    if (selected?.id && selected.id !== prepared.precedingAnswerId) {
      const fresh = await readChatContinuity(db, source, key.turnId, selected.id, selected)
      if (!fresh?.answer && prepared.history?.selected === selected.id) withdrawn.push(selected.id)
      else if (JSON.stringify(fresh?.answer) !== JSON.stringify(selected))
        throw sourceRefusal('CHAT_PREVIOUS_EVIDENCE_CHANGED', 'selected answer', ['chat_message:' + selected.id])
    }
    const check = prepared.previous?.withholdAnswer && exchange && exchange.answer?.id === prepared.precedingAnswerId
      ? { ...exchange, status: 'incomplete', answer: null } : exchange
    const changed = JSON.stringify(check) !== JSON.stringify(prepared.exchange)
    const missing = [prepared.exchange?.request?.id, prepared.exchange?.answer?.id].filter((id): id is string =>
      !!id && id !== check?.request?.id && id !== check?.answer?.id)
    // An earlier question or answer can disappear while the turn runs. All other
    // continuity differences retain their own refusal, including edits in place.
    if (changed && (!prepared.history || !missing.length || !missing.some(id => prepared.history!.parts.rows.some(row => row.id === id))))
      throw new Error('CHAT_START_PREVIOUS_EXCHANGE_CHANGED')
    if (renewed?.refused) throw renewed.refused
    missing.push(...withdrawn)
    const scope = getChatTurnSnapshotScope()
    const comparing = scope && changedDuringAssembly.delete(scope) && currentStartForTurn() === start && prepared.previous?.authorityDigest &&
      (!prepared.selection || prepared.selection.evidence.authorityDigest)
    let checked: Promise<{ proof?: HistoryProof }> | undefined, steps: { proof?: Pick<HistoryProof, 'answers' | 'seen'>; originals?: readonly Original[] } | undefined
    const verifyPrevious = async () => {
      if (renewed || quick && !quick.previous) return
      const joined = checked ? async () => (await checked)?.proof : undefined
      await verifyOriginals(db, prepared, joined)
    }
    const parallel = history && !db.isTransaction && !comparing
    if (history) {
      const reviewed = renewed?.history
      // Without the short check both halves need the present rows: read them once.
      const both = !quick && history.parts.originals?.some(row => !row.closed && row.stepId)
        ? readHistoryNow(db, key, history.parts.held, true) : undefined
      // Whoever uses it sees the error. This only keeps an earlier failure of another check from leaving it unheard.
      void both?.catch(() => undefined)
      const open = () => chatHistoryStillOpen(db, key, history, both)
      const notices = () => !quick || quick.titles
        ? prepared.refreshNotices?.() : undefined
      const permitted = new Set(reviewed?.open)
      const unchanged = reviewed ? history.open.filter(entry => !permitted.has(entry)).map(entry => entry.split(':')[0]!)
        : quick && !quick.rebind ? true as const : db.isTransaction ? await open() : open()
      const affected = quick?.rebind ? undefined : quick?.affected
      const allowed = reviewed && history.parts.sent ? historyInFull(db, key, history, reviewed).then(value => ({ value, proof: undefined }))
        : reviewed ? Promise.resolve({ value: chatHistory({ ...history.parts,
        lines: reviewed.parts.lines, sourceDeleted: reviewed.parts.sourceDeleted },
        new Set([...history.closed, ...reviewed.closed]), history.render, history.selected, history.profile), proof: undefined })
        : answersAlone ? Promise.resolve(answersAlone)
        : affected && !affected.size && (!history.parts.lines.size || !quick?.titles) ? Promise.resolve({ value: history, proof: undefined })
        : collectHistoryProof(() => chatHistoryAsAllowed(db, key, history, affected), quick?.unchanged)
      checked = allowed
      const [stillOpen, { value }, input] = db.isTransaction
        ? [await unchanged, await allowed, await notices()] as const
        : await Promise.all([unchanged, allowed, notices(), parallel && verifyPrevious()])
      const visible = withoutMessages(value, [...(stillOpen === true ? [] : stillOpen), ...missing])
      if (askedAlone) steps = askedAlone
      const fresh = !askedAlone && !(reviewed && history.parts.sent) && visible.parts.originals?.length && (!quick || quick.results.size)
        ? await refreshHistoryOriginals(db, key, visible, quick?.results, reviewed, both, found => { steps = found }) : visible
      if (prepared.previousInHistory && prepared.previous && fresh.parts.originals !== history.parts.originals) {
        const kept = replayedSources(fresh)
        for (const ref of replayedSources(history) ?? []) if (!kept?.has(ref)) prepared.previous.withdrawn.add(ref)
      }
      if (start.prepared !== prepared) {
        const latest = start.prepared
        const safe = await keepClosures(db, key, latest.history, fresh)
        if (safe !== latest.history) {
          start.prepared = Object.freeze({ ...latest, history: safe })
          carryDisclosure(latest, start.prepared)
        }
        // Recheck the new snapshot's own titles, notices and permissions before letting it leave.
        return revalidateStart(db, start, disclosure)
      }
      if (fresh !== history || input && input.turn !== prepared.input.turn) {
        const before = prepared
        start.prepared = prepared = Object.freeze({ ...prepared, history: fresh, input: input ?? prepared.input })
        carryDisclosure(renewed ?? before, prepared)
      }
    }
    if (!history && missing.length && prepared.history) {
      const safe = withoutMessages(await historyInFull(db, key, prepared.history), missing)
      if (safe !== prepared.history) {
        const before = prepared
        start.prepared = prepared = Object.freeze({ ...prepared, history: safe })
        carryDisclosure(before, prepared)
      }
    }
    if (comparing && !quick?.current) {
      const verified = await compareLiveInstructions(db, start, true)
      if (verified && await readChatInstructionRevision(db, key.tenantId, verified) === verified &&
          start.prepared === prepared) return
    }
    if (!parallel) await verifyPrevious()
    if (!quick?.current) await compareLiveInstructions(db, start)
    if (history && start.prepared !== prepared) return revalidateStart(db, start, disclosure)
    quick?.accept?.(history && prepared.history ? { shown: prepared.history.parts.originals, found: steps?.originals, closed: prepared.history.closed,
      proofs: [(await checked)?.proof, steps?.proof], previous: quick.previous && prepared.previous ? priorRows(prepared.previous) : undefined } : undefined)
  })
}

export async function checkLiveDispatch(db: Kysely<Database>, request: NativeToolTurnInput) {
  const start = currentStartForTurn()
  if (!start) return
  const { key, prepared } = start
  const runtime = request.runtimeContext
  if (runtime?.tenant_id !== key.tenantId || runtime.user_id !== key.actorId ||
      runtime.thread_id !== key.threadId || runtime.agent_id !== key.agentId) {
    throw new Error('CHAT_START_DISPATCH_IDENTITY_CHANGED')
  }
  await revalidateStart(db, start)
  const delivered = request.messages.some(message => message.role === 'user' &&
    typeof message.content === 'string' && message.content.includes(prepared.input.turn))
  if (!delivered) throw new Error('CHAT_START_INPUT_MISSING')
  recordStepTiming('start.main_markdown', 1)
}
