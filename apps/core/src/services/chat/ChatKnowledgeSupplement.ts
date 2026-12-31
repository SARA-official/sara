import { executedMailDetail, selectedKnowledgeSubject } from '../atomic-units/ExactMailContextSource'
import type { Kysely } from 'kysely'
import type { Database } from '../../config/database'
import { KyselyObjectWikiSubjectResolver } from '../atomic-units/ObjectWikiProjectionRuntime'
import { isDeniedAtomicContextItem, knowledgeWithDisclosureOmissions, type AtomicUnitCanonicalAgentContextHost, type AtomicUnitChatKnowledgeLoad } from '../atomic-units/AtomicUnitCanonicalAgentContextHost'
import { chatAssetReadingRefs, ChatTurnLifecycleService, type ChatAssetReadingRef } from './ChatTurnLifecycleService'

export { selectedKnowledgeSubject } from '../atomic-units/ExactMailContextSource'

/** One canonical read. Late completion schedules MAIN; it never authors assistant prose. */
export function createChatKnowledgeSupplement(input: {
  db: Kysely<Database>; host?: AtomicUnitCanonicalAgentContextHost | null; assetReadingRefs?: ChatAssetReadingRef[]; assetReadingDelivery?: 'vision_discrepancy'; tenantId: string; userId: string;
  agentId: string; threadId: string; turnId: string; sessionId: string; runId: string;
  promptBudgetChars: number; deadlineAt: Date | null;
}) {
  const lifecycle = new ChatTurnLifecycleService(input.db)
  const cohort = 'canary' as const // The exact cohort used for this host request is retained with its pending source.
  let selectedSubject: { objectType: 'contact' | 'company'; objectId: string } | null = null
  let mailReadObserved = false
  const retainedLoads: AtomicUnitChatKnowledgeLoad[] = []
  let pendingId: string | null = null
  let assetPendingId: string | null = null
  let assetStarting: Promise<void> | null = null
  let assetFinished: Promise<void> | null = null
  let completion: Promise<AtomicUnitChatKnowledgeLoad | null> | null = null
  let ready: AtomicUnitChatKnowledgeLoad | null = null
  let sourceSettled = false
  type KnowledgeItem = AtomicUnitChatKnowledgeLoad['items'][number]
  const usedItems = new Set<KnowledgeItem>()
  const observedDenials = new Map<AtomicUnitChatKnowledgeLoad, Set<string>>()
  let partialCoverage: { original: KnowledgeItem; rendered: KnowledgeItem } | undefined
  let finished: Promise<void> | null = null
  let starting: Promise<void> | null = null
  let startOutcome = 'not_started'
  // IDs and fixed reasons only: never source content or arbitrary exception properties.
  const log = (event: 'started' | 'terminal' | 'failure', phase: string, reason: string) => {
    console[event === 'failure' ? 'warn' : 'info']('[Chat knowledge]', { event, phase, reason,
      run_id: input.runId, turn_id: input.turnId, pending_id: pendingId })
  }
  const rememberDenied = (load: AtomicUnitChatKnowledgeLoad, refs: readonly string[]) => {
    if (!refs.length) return
    const observed = observedDenials.get(load) ?? new Set<string>()
    for (const ref of refs) observed.add(ref)
    observedDenials.set(load, observed)
  }
  log('started', 'coordinator', 'created')
  const startAssets = (): Promise<void> => assetStarting ??= (async () => {
    if (!input.assetReadingRefs?.length) return
    assetPendingId = await lifecycle.beginKnowledgeSupplement({ ...input, cohort, sourceKind: 'asset_reading', deadlineAt: input.deadlineAt })
    if (assetPendingId) await lifecycle.registerAssetReadingSources({ tenantId: input.tenantId,
      pendingId: assetPendingId, refs: input.assetReadingRefs, delivery: input.assetReadingDelivery ?? 'unknown' })
  })()
  const startOnce = async (subject: { objectType: 'contact' | 'company'; objectId: string } | null, exactMail = false) => {
    await startAssets() // Independent of semantic subject selection or host availability.
    if (completion && !exactMail) return
    if (!input.host) { startOutcome = 'host_unavailable'; return }
    if (subject) selectedSubject = subject
    // Resolve canonical authorization, not an inferred object ID or a client thread entity list.
    const selected = subject ? await new KyselyObjectWikiSubjectResolver(input.db).resolve({ tenantId: input.tenantId,
      userId: input.userId, ...subject }) : null
    if (subject && !selected) { startOutcome = 'subject_unavailable'; return }
    const id = exactMail && pendingId ? pendingId : await lifecycle.beginKnowledgeSupplement({ ...input, cohort, deadlineAt: input.deadlineAt })
    if (!id || (completion && !exactMail)) { startOutcome = 'origin_unavailable'; return }
    pendingId = id
    const context = await lifecycle.readKnowledgeSupplementContext({ tenantId: input.tenantId, pendingId: id, allowRunning: true })
    if (!context?.request) {
      startOutcome = 'request_unavailable'
      await lifecycle.settleKnowledgeSupplement({ tenantId: input.tenantId, pendingId: id, reason: 'request_unavailable' })
      return
    }
    // No await on this completion before any foreground provider request or reply commit.
    completion = input.host.load({ tenant_id: input.tenantId, user_id: input.userId,
      chat_thread_id: input.threadId, query: context.request, cohort, prompt_budget_chars: input.promptBudgetChars,
      ...(exactMail ? { exact_mail_run_id: input.runId } : {}),
      subject_refs: selected ? [{ object_ref_id: selected.object_ref_id, selection_reason: 'selected_object' }] : [],
      agent_session_id: input.sessionId, agent_session_run_id: input.runId, defer_injection_receipt: true,
    }).then(result => { sourceSettled = true; ready = result; retainedLoads.push(result); return result }).catch(() => {
      sourceSettled = true
      log('failure', 'source_load', 'source_load_failed')
      return null
    })
  }
  const start = (subject: Parameters<typeof startOnce>[0]) => {
    starting ??= startOnce(subject).catch(async () => {
      startOutcome = 'subject_or_start_unavailable'
      log('failure', 'start', 'start_failed')
      if (pendingId) await lifecycle.settleKnowledgeSupplement({ tenantId: input.tenantId, pendingId,
        reason: 'subject_or_start_unavailable' }).catch(() => { log('failure', 'start_cleanup', 'settlement_failed') })
    }).finally(() => { if (!completion) starting = null })
    return starting
  }
  return {
    ensureAssets: startAssets,
    async observe(tool: Parameters<typeof selectedKnowledgeSubject>[0]) {
      if (executedMailDetail(tool)) mailReadObserved = true
      if (completion) return
      const subject = selectedKnowledgeSubject(tool)
      if (subject) await start(subject)
    },
    ensureForFinal: () => start(null),
    pendingContextItem() {
      if (assetPendingId) return { kind: 'coverage' as const, trust: 'system_derived' as const,
        content: JSON.stringify({ asset_reading_pre_read: { status: 'pending', initial_reply_waits: false,
          asset_versions: input.assetReadingRefs, later_delivery: 'same_thread_supplement', absence_claims_allowed: false } }), refs: [] }
      return pendingId && completion && !sourceSettled ? { kind: 'coverage' as const, trust: 'system_derived' as const,
        content: JSON.stringify({ knowledge_pre_read: { status: 'pending', initial_reply_waits: false,
          later_delivery: 'same_thread_supplement', absence_claims_allowed: false } }), refs: [] } : null
    },
    async readyItems() {
      if (!ready?.enabled || !pendingId) return null // Never await the still-pending source promise.
      partialCoverage = undefined
      try {
        const current = await lifecycle.readKnowledgeSupplementContext({ tenantId: input.tenantId, pendingId, allowRunning: true })
        if (!current) return []
        const disclosure = await ready.revalidateDisclosure?.()
        if (!disclosure?.allowed) return []
        rememberDenied(ready, disclosure.deniedUnitRefs)
        const denied = new Set(disclosure.deniedUnitRefs)
        const items = ready.items.filter(item => !isDeniedAtomicContextItem(item, denied))
        if (denied.size) {
          const index = items.findIndex(item => item.kind === 'coverage')
          if (index >= 0) {
            const original = items[index]
            const rendered = knowledgeWithDisclosureOmissions(original)
            partialCoverage = { original, rendered }
            items[index] = rendered
          }
        }
        const origins = ready.chat_origins?.filter(origin =>
          !denied.has(origin.claim_id) && !(origin.unit_ref && denied.has(origin.unit_ref)))
        return Array.isArray(origins) ? [...items, { kind: 'coverage' as const, trust: 'system_derived' as const,
          content: JSON.stringify({ knowledge_source_origins: origins, instruction_authority: false }), refs: [] }] : items
      } catch (error) {
        log('failure', 'ready_context', 'ready_context_failed')
        throw error // Preserve the caller's existing error path.
      }
    },
    notePromptItems(items: AtomicUnitChatKnowledgeLoad['items']) {
      if (ready) for (const item of ready.items) {
        const presented = partialCoverage?.original === item ? partialCoverage.rendered : item
        if (items.some(candidate => candidate.content === presented.content &&
            candidate.kind === presented.kind && JSON.stringify(candidate.refs) === JSON.stringify(presented.refs))) usedItems.add(item)
      }
    },
    finish(status: string): Promise<void> {
      // Source-scoped rows share the same durable wake/MAIN path, without coupling their lifetimes.
      assetFinished ??= (async () => {
        await assetStarting
        if (!assetPendingId) return
        if (status !== 'completed') await lifecycle.settleKnowledgeSupplement({ tenantId: input.tenantId,
          pendingId: assetPendingId, reason: 'main_not_completed' })
        else await lifecycle.refreshAssetReadingContinuation({ tenantId: input.tenantId, pendingId: assetPendingId })
      })().catch(() => log('failure', 'asset_handoff', 'asset_reading_handoff_failed'))
      // Release foreground/FIFO immediately. Only the source promise continues; no model call here.
      finished ??= (async () => {
        await starting
        if (mailReadObserved && status === 'completed') {
          await completion
          await startOnce(selectedSubject, true)
        }
        if (!completion || !pendingId) { log('terminal', 'finish', startOutcome); return }
        const injection = await completion
        if (status !== 'completed') {
          await lifecycle.settleKnowledgeSupplement({ tenantId: input.tenantId, pendingId, reason: 'main_not_completed' })
          return
        }
        if (!injection) {
          await lifecycle.settleKnowledgeSupplement({ tenantId: input.tenantId, pendingId, reason: 'source_unavailable' })
          return
        }
        const refs: string[] = []
        let blockedReason: string | undefined
        let omittedReason: string | undefined
        let needsContinuation = false
        for (const loaded of retainedLoads) {
          const unused = loaded.enabled ? loaded.items.filter(item => !usedItems.has(item)) : []
          const disclosure = loaded.source_read?.status !== 'unavailable' && unused.length
            ? await loaded.revalidateDisclosure?.() : undefined
          if (disclosure?.allowed) rememberDenied(loaded, disclosure.deniedUnitRefs)
          await loaded.recordDelivery?.([...usedItems], observedDenials.get(loaded))
          // An unavailable read's coverage marker is not recoverable late knowledge. Preserve
          // the actual read failure instead of misclassifying absent read lineage as revoked access.
          if (loaded.source_read?.status === 'unavailable') {
            needsContinuation = true
            blockedReason = `source_read_unavailable:${loaded.source_read.reason}:${loaded.source_read.code}`
            continue
          }
          if (!unused.length) continue
          needsContinuation = true
          if (!disclosure?.allowed) {
            blockedReason = `source_disclosure_unavailable:${disclosure?.reason ?? 'disclosure_check_failed'}`
            continue
          }
          const denied = new Set(disclosure.deniedUnitRefs)
          if (unused.some(item => isDeniedAtomicContextItem(item, denied))) {
            omittedReason = 'source_disclosure_unavailable:claim_disclosure_changed'
            if (!loaded.omitted_unit_count && !loaded.continuation_ref &&
                unused.every(item => isDeniedAtomicContextItem(item, denied) || item.kind === 'coverage')) continue
          }
          // Foreign host exposes its EXISTING exact collection ref. Never persist copied item text.
          const recoveryRef = loaded.recovery_ref
          if (typeof recoveryRef !== 'string' || !recoveryRef) blockedReason = 'host_recovery_ref_handin_required'
          else refs.push(recoveryRef)
        }
        if (refs.length === 0) blockedReason ??= omittedReason
        if (!needsContinuation) {
          await lifecycle.settleKnowledgeSupplement({ tenantId: input.tenantId, pendingId, reason: 'consumed_in_main_or_host_disabled' })
          return
        }
        await lifecycle.retainKnowledgeContinuation({ tenantId: input.tenantId, pendingId,
          recoveryRefs: refs, blockedReason })
        log('terminal', 'handoff', blockedReason ?? omittedReason ?? 'canonical_main_wake_ready')
      })().catch(async () => {
        log('failure', 'handoff', 'source_handoff_failed')
        if (pendingId) await lifecycle.retainKnowledgeContinuation({ tenantId: input.tenantId, pendingId,
          recoveryRefs: [], blockedReason: 'source_handoff_failed' }).catch(() => log('failure', 'handoff', 'pending_write_failed'))
      })
      return Promise.resolve()
    },
  }
}

/** Existing execution hard deadline; exact queued-job state, never a finite job census. */
export async function knowledgeSupplementOriginGone(scope: {
  deadline_at: string | null; queue_owned?: boolean; queue_job_id?: string | null; tenant_id?: string; asset_reading_pending_id?: string; asset_reading_refs?: ChatAssetReadingRef[]
}, nowMs: number, queue: { getJob(id: string): Promise<{ getState(): Promise<string> } | undefined> }): Promise<boolean> {
  if (scope.tenant_id && scope.asset_reading_pending_id && chatAssetReadingRefs(scope).length) {
    const { getDatabase } = await import('../../config/database')
    await new ChatTurnLifecycleService(getDatabase()).refreshAssetReadingContinuation({
      tenantId: scope.tenant_id, pendingId: scope.asset_reading_pending_id })
    return false // Exact source completion/terminal state and existing access/stop fences own this row.
  }
  if (scope.deadline_at !== null) {
    const deadline = Date.parse(scope.deadline_at)
    if (!Number.isFinite(deadline) || nowMs >= deadline) return true
  }
  if (scope.queue_owned !== true || !scope.queue_job_id) return false
  const job = await queue.getJob(scope.queue_job_id)
  return !job || !['active', 'waiting', 'delayed', 'waiting-children', 'prioritized'].includes(await job.getState())
}
