import { knowledgeReadDemand } from '../../../services/read-adapters/knowledgeReadDemand'
import { searchContent } from './searchContent'
import { randomUUID } from 'node:crypto'
import type { Kysely } from 'kysely'
import type { Database } from '../../../config/database'
import type { NativeJudgmentRuntimeKey } from '../../../ai-runtime/workloads/nativeJudgmentWorkloads'
import type { TypeSafeJudgmentResult } from '../../../ai-runtime/adapters/TypeSafeSystemOneAdapter'
import { getAIWorkloadDefinition } from '../../../ai-runtime/workloads/catalog'
import { assertSearchActor, type SearchRequest } from './searchVectors'

type Entry = { id: string; text: string; vector: number[] | null }
type Rating = { needed: number; helpful: number; count: number }
type Selection = { ids: string[]; limitations: string[]; calls: number; judged: number }

/** No original leaves for a judgment on rights older than this. */
export const RIGHTS_MAX_AGE_MS = 60_000
const RIGHTS_MARGIN_MS = 3_000
const criteria = {
  needed: 'the entry states something about exactly the asked subject that decides the answer or that must be respected when acting on this message',
  helpful: 'same subject, adds context, does not decide',
  unrelated: 'different subject, or only shares words with the message',
}

function messageFor(input: SearchRequest) {
  const prior = (input.before ?? []).filter(Boolean).map(text => Array.from(text).slice(-900).join(''))
  const prefix = prior.length
    ? 'Earlier in the conversation:\n' + prior.join('\n---\n') + '\n\nNew message (this is what counts):\n'
    : ''
  return Array.from(searchContent(prefix + input.question)).slice(0, 4000).join('')
}

function interleave(entries: readonly Entry[]) {
  const width = Math.ceil(entries.length / 24)
  const batches = Array.from({ length: 2 * width }, (): Entry[] => [])
  entries.forEach((entry, rank) => {
    batches[rank % width]!.push(entry)
    batches[width + rank % width]!.push(entries[entries.length - rank - 1]!)
  })
  return batches
}

function similar(a: number[] | null, b: number[] | null) {
  if (!a || !b || !a.length || a.length !== b.length) return false
  let ab = 0, aa = 0, bb = 0
  for (let i = 0; i < a.length; i++) {
    ab += a[i]! * b[i]!
    aa += a[i]! * a[i]!
    bb += b[i]! * b[i]!
  }
  return aa > 0 && bb > 0 && ab / Math.sqrt(aa * bb) >= 0.85
}

function rankedIds(entries: readonly Entry[], ratings: ReadonlyMap<string, Rating>, keepAll = false) {
  const ranked = entries.map((entry, rank) => {
    const rating = ratings.get(entry.id)
    const value = rating ? (rating.needed + 0.5 * rating.helpful) / rating.count : 0
    return { entry, score: value + 0.3 / (5 + rank) }
  }).sort((a, b) => b.score - a.score)

  // Keep the already delivered prefix exactly as ranked before extending the selection.
  const firstPage = ranked.slice(0, 40)
  const distinct: Entry[] = [], deferred: Entry[] = []
  for (const { entry } of firstPage) {
    const duplicate = distinct.some(other => similar(entry.vector, other.vector))
    if (duplicate) deferred.push(entry)
    else distinct.push(entry)
  }
  const prefix = [...distinct, ...deferred]
  const laterDistinct: Entry[] = [], laterDeferred: Entry[] = []
  for (const { entry } of ranked.slice(40)) {
    const duplicate = [...distinct, ...laterDistinct].some(other => similar(entry.vector, other.vector))
    if (duplicate) laterDeferred.push(entry)
    else laterDistinct.push(entry)
  }
  return [...prefix, ...laterDistinct, ...laterDeferred].filter(entry => {
    const rating = ratings.get(entry.id)
    return keepAll || !rating || (rating.needed + rating.helpful) / rating.count > 0.5
  }).map(entry => entry.id)
}

export async function selectSearchEntries(
  db: Kysely<Database>, input: SearchRequest & { candidates: readonly Entry[]; recheck: (signal: AbortSignal) => Promise<Set<string>>; vectorsReady?: Promise<void>
    /** In a compact, a low score changes the location in the directory, never access to an original. */
    keepAll?: boolean
    /** When the read that authorized these candidates began (performance.now()). */
    authorizedAt?: number
  },
): Promise<Selection> {
  assertSearchActor(input)
  const entries = input.candidates
  if (!entries.length) return { ids: [], limitations: [], calls: 0, judged: 0 }

  const demand = knowledgeReadDemand(input.signal)
  await demand?.requested()
  const workloadKey = 'chat.tool_intent_normalizer'
  const workload = getAIWorkloadDefinition(workloadKey)
  const [{ AIModelGateway }, { RuntimeProfileResolver }, { neutralizeServerEnvelopes }] = await Promise.all([
    import('../../../ai-runtime/gateway/AIModelGateway'),
    import('../../../ai-runtime/profiles/RuntimeProfileResolver'),
    import('./serverEnvelopeNeutralization'),
  ])
  await demand?.requested()
  input.signal?.throwIfAborted()
  const profile = await new RuntimeProfileResolver(db, { initializeDefaults: false }).resolveOptional({
    tenantId: input.tenantId, userId: input.userId, agentId: input.agentId, sourceType: 'chat',
    runtimeKey: workload.runtime_key as NativeJudgmentRuntimeKey, sessionId: input.sessionId,
    state: { source_entity_type: 'chat_thread', source_entity_id: input.threadId },
  })
  input.signal?.throwIfAborted()
  let available = entries
  let allowed: Set<string> | undefined
  let rightsAt = input.authorizedAt ?? performance.now()
  let renewalMargin = RIGHTS_MARGIN_MS
  const rightsCurrent = (margin = 0) => performance.now() - rightsAt < RIGHTS_MAX_AGE_MS - margin
  // The gateway already waits for beforeSend after capacity, credentials and budget.
  // Renew in the existing safety margin, never during preparation. Waiting for
  // every capacity lease here would deadlock simultaneous searches sharing those leases.
  let latest: { work: Promise<void>; ready: boolean; stop: AbortController } | undefined
  const checkRights = () => {
    const startedAt = performance.now()
    latest?.stop.abort()
    const stop = new AbortController()
    const signal = input.signal ? AbortSignal.any([stop.signal, input.signal]) : stop.signal
    const check: NonNullable<typeof latest> = { stop, ready: false, work: input.recheck(signal).then(ids => {
      if (latest !== check) return
      allowed = ids
      rightsAt = startedAt
      available = entries.filter(row => ids.has(row.id))
      if (!available.length) throw new Error('SDK_SOURCE_NOT_AUTHORIZED')
      // A check older than its own validity cannot authorize even the first send.
      check.ready = rightsCurrent()
      // If the read itself used the margin, late siblings may still use the remaining
      // fraction of the minute. Starting the same read again would not buy them time.
      renewalMargin = rightsCurrent(RIGHTS_MARGIN_MS) ? RIGHTS_MARGIN_MS : 0
    }).catch(error => {
      if (latest === check) rightsAt = -Infinity
      throw error
    }) }
    latest = check
    return check.work
  }
  const beforeSend = async () => {
    if (rightsCurrent(renewalMargin)) return
    if (!latest || latest.ready) await checkRights()
    else await latest.work
  }
  let resumed: { generation: number; work: Promise<void> } | undefined
  const recheck = (generation: number) => {
    if (resumed?.generation !== generation) resumed = { generation, work: checkRights() }
    return resumed.work
  }
  const changed = () => available.length === entries.length ? [] : ['Some original sources changed or became unavailable.']
  const unjudged = (count: number) => count ? [
    `${count} entries without a relevance judgment are included in this selection. Read this page and use page next while more are available.`,
  ] : []
  const fallback = (calls: number) => ({
    ids: available.map(entry => entry.id), calls, judged: 0,
    limitations: ['Relevance was unavailable. Entries follow the retrieval order.', ...unjudged(available.length), ...changed()],
  })
  if (!profile.profile || profile.capability.protocol !== 'typesafe_systemone') return fallback(0)

  // Both passes share the actor's native profile. A failed evaluator must not change the model.
  const gateway = new AIModelGateway(undefined, undefined, undefined, async () => null)
  const guard = (text: string) => neutralizeServerEnvelopes(text, {
    audit: input.turnId ? { tenantId: input.tenantId, turnId: input.turnId, workload: workloadKey } : undefined,
  }).text
  const message = guard(messageFor(input))
  const batches = interleave(entries.map(entry => ({
    ...entry, text: guard(Array.from(searchContent(entry.text)).slice(0, 2000).join('')),
  })))
  const ratings = new Map<string, Rating>()
  let calls = 0
  await Promise.all(batches.map(async group => {
    let batch: Entry[] = []
    let refused = 0
    const current = () => {
      const valid = rightsCurrent() && batch.every(row => !allowed || allowed.has(row.id))
      if (!valid) refused++
      return valid
    }
    const send = async (signal?: AbortSignal, started?: () => void, beforeTransport?: () => void) => {
      signal?.throwIfAborted()
      if (refused > 2) return
      batch = allowed ? group.filter(row => allowed!.has(row.id)) : group
      if (!batch.length) return
      const sent = batch
      const guardTransport = beforeTransport ?? (() => {
        if (!current()) throw new Error('SDK_SOURCE_NOT_AUTHORIZED')
      })
      let checkFailure: unknown
      const keys = batch.map((_, i) => 'E' + String(i + 1).padStart(2, '0'))
      const state = {
        message,
        entries: Object.fromEntries(batch.map((entry, i) => [keys[i]!, entry.text])),
      }
      // A judgment counts once its outcome is stored. Settling its cost waits until the page is delivered.
      return new Promise<TypeSafeJudgmentResult['answers'] | undefined>((resolve, reject) => {
        const evaluated = gateway.evaluateNativeIntent({
          on_judgment_ready: async judgment => {
            input.settling?.(Promise.resolve().then(() => evaluated))
            resolve(judgment.answers)
          },
          before_settlement: input.settling && input.beforeSettlement,
          workload: workloadKey, resolved_profile: profile, signal, before_transport: guardTransport,
          before_send: async () => {
            signal?.throwIfAborted()
            try { await beforeSend() }
            catch (error) { checkFailure = error; throw error }
            signal?.throwIfAborted()
            if (!rightsCurrent()) throw new Error('KNOWLEDGE_SEARCH_RIGHTS_EXPIRED')
            guardTransport()
          },
          on_transport_started: () => {
            calls++
            started?.()
          },
          runtime_context: {
            tenant_id: input.tenantId, user_id: input.userId, agent_id: input.agentId,
            thread_id: input.threadId, run_id: input.runId, runtime_key: workload.runtime_key,
            lane: 'chat', trace_id: randomUUID(),
            metadata: {
              workload: workloadKey, utility: 'knowledge_search_relevance', session_id: input.sessionId,
              source_entity_type: 'chat_thread', source_entity_id: input.threadId,
              chat_turn_id: input.turnId, chat_source_message_id: input.sourceMessageId,
            },
          },
          state,
          questions: Object.fromEntries(keys.map(key => [key, {
            type: 'choice' as const,
            instructions: `Knowledge entry ${key} was found for state.message. How relevant is entry ${key} for answering or acting on exactly this message?`,
            criteria,
          }])),
        })
        evaluated.then(result => resolve(result.status === 'completed' ? result.answers : undefined), reject)
      }).then(answers => ({ answers, sent, keys })).catch(error => {
        // A paused admission belongs to the continuation. Other unavailable
        // provider results retain the existing partial-ranking semantics.
        if (signal?.aborted) throw error
        if (checkFailure) throw checkFailure
        return undefined
      })
    }
    const output = demand ? await demand.dispatch(recheck, send, current) : await send(input.signal)
    if (!output) return
    const { answers, sent, keys } = output
    if (!answers) return
    for (const [index, entry] of sent.entries()) {
      const answer = answers[keys[index]!]
      const p = answer?.type === 'choice' ? answer.probabilities : undefined
      if (!p || ![p.needed, p.helpful, p.unrelated].every(Number.isFinite)) continue
      const rating = ratings.get(entry.id) ?? { needed: 0, helpful: 0, count: 0 }
      rating.needed += p.needed!
      rating.helpful += p.helpful!
      rating.count++
      ratings.set(entry.id, rating)
    }
  })).finally(() => latest?.stop.abort())
  input.signal?.throwIfAborted()
  if (!ratings.size) return fallback(calls)
  await input.vectorsReady
  input.signal?.throwIfAborted()
  const judged = available.filter(row => ratings.has(row.id)).length
  const incomplete = available.some(entry => ratings.get(entry.id)?.count === 1)
  return {
    ids: rankedIds(available, ratings, input.keepAll), calls, judged,
    limitations: [...changed(), ...unjudged(available.length - judged), ...(incomplete ? ['Some entries could not be assessed in both relevance passes.'] : [])],
  }
}
