// The same authorized operation serves direct and SDK reads. Only IDs and coverage cross pages.
// Ranking follows the measured final.py configuration. Search cues never become evidence.
import type { Kysely, Transaction } from 'kysely'
import type { Database } from '../../../config/database'
import { executeReadOnlyDatabaseTransaction } from '../../../config/database-query-access'
import { authorizedCandidates, readKnowledgeCandidates, readKnowledgeWords, readOriginalVectors } from '../../../db/operations/knowledgeCandidates'
import { type NamePage, readNamePages } from '../../../db/operations/knowledgeNames'
import { readSearchOriginals } from '../../../db/operations/knowledgeOriginals'
import { getDatabaseTenantContext } from '../../../services/DatabaseTenantContext'
import { placeOf } from '../../../services/read-adapters/namedIn'
import { KnowledgeReadDemand, knowledgeReadDemand } from '../../../services/read-adapters/knowledgeReadDemand'
import { prepareSearchVectors } from './searchVectors'
import { RIGHTS_MAX_AGE_MS, selectSearchEntries } from './searchJudgments'
import { SearchRound } from './searchRound'
import { directReadWave } from '../../../services/read-adapters/directReadWave'
import { matchesRequest } from './knowledgeState'
import { recordStepTiming, timeStepAwait } from './stepTimings'
import { knowledgeTime } from './knowledgePresentation'
import type { KnowledgeOrder, StateRequest } from './knowledgePage'

type SearchContext = {
  sourceMessageId: string; threadId: string; agentId: string; sessionId: string; turnId: string
  before: readonly string[]
  revalidate: () => Promise<void>
  settling?: (work: Promise<unknown>) => void
  beforeSettlement?: () => Promise<void>
}
type Originals = NonNullable<Awaited<ReturnType<typeof readSearchOriginals>>>
type Selection = {
  ids: string[]; examined: number; limitations: string[]
  fresh?: (request: StateRequest) => Originals | undefined
  /** Of a look-up by name: the page of each name. */
  named?: NamePage[]
}
type Remainder = Selection & { through: number }

function windowOf(request: StateRequest, selection: Selection, size: number, previous = 0) {
  const ids = selection.ids.slice(0, size)
  const through = previous + ids.length
  const rest = selection.ids.slice(size)
  return {
    entries: ids.map(id => ({ readPath: 'atomic_unit:' + id })), through,
    next: rest.length ? JSON.stringify({ ids: rest, through, examined: selection.examined, limitations: selection.limitations }) : null,
    ...(selection.fresh && !previous ? { fresh: selection.fresh } : {}),
    bound: request, revision: request.revision, examined: selection.examined,
    // Exhausting a relevance selection never proves absence in the source.
    sliceComplete: false, limitations: [...selection.limitations,
      'Ranked candidates left for source verification: ' + rest.length + '. This selection does not cover the whole collection.'],
  }
}

export function createKnowledgeSearch(db: Kysely<Database>, context: SearchContext) {
  // This map is scoped to one chat turn and its fixed conversation context.
  const waves = new WeakMap<object, {
    pending: Map<string, ReturnType<typeof KnowledgeReadDemand.share<Selection>>>
    rounds: Map<string, SearchRound>
  }>()
  const read = <T>(fn: (tx: Transaction<Database>) => Promise<T>) =>
    executeReadOnlyDatabaseTransaction(db, fn, 'repeatable read')

  async function select(request: StateRequest, round: SearchRound, seal: () => void, signal: AbortSignal,
    names?: readonly string[]): Promise<Selection> {
    const { user, runId, question } = request
    const { before, revalidate, ...identity } = context
    const area = request.area === 'development' ? 'development' as const : 'knowledge' as const
    const scope = { ...user, area, question, signal, withOrigins: true }
    const model = { ...identity, tenantId: user.tenantId, userId: user.userId, runId, question, before, signal }
    const demand = knowledgeReadDemand(signal)
    // An async permission check may outlive the last caller's read window.
    // Wait for a real consumer and refresh authority if it resumes meanwhile.
    for (;;) {
      const generation = await demand?.requested()
      signal?.throwIfAborted()
      await revalidate()
      signal?.throwIfAborted()
      if (!demand || (!demand.expired && generation === demand.currentGeneration)) break
    }
    // Keep originals only inside this selection. The position passed to another read contains IDs and coverage.
    const reader = getDatabaseTenantContext()
    let issued: { at: number; generation?: number; rows: Originals } | undefined
    const fresh = (bound: StateRequest) => issued && reader === getDatabaseTenantContext() && matchesRequest(request, bound) &&
      issued.generation === demand?.currentGeneration && performance.now() - issued.at < RIGHTS_MAX_AGE_MS
      ? issued.rows : undefined
    if (names) {
      const generation = demand?.currentGeneration
      const { at, rows, result } = await timeStepAwait('knowledge.search.named_ms', () => round.rank(async () => {
        const pages = await read(tx => readNamePages(tx, scope, names))
        seal()
        if (!pages) throw new Error('SDK_SOURCE_NOT_AUTHORIZED')
        return { pages, ids: [...new Set(pages.flatMap(page => page.ids))] }
      }, signal))
      issued = { at, generation, rows }
      return { fresh, examined: result.ids.length, limitations: [], named: result.pages,
        ids: result.ids.filter(id => names.some(name => placeOf(rows.get(id)?.original ?? '', name) >= 0)) }
    }
    const [words, vectors] = await Promise.all([
      timeStepAwait('knowledge.search.words_ms', () => read(tx => readKnowledgeWords(tx, scope))),
      timeStepAwait('knowledge.search.embeddings_ms', () => prepareSearchVectors(db, model)),
    ])
    signal?.throwIfAborted()
    const generation = await demand?.requested()
    const { result, rows, at: authorizedAt } = await timeStepAwait('knowledge.search.rank_and_authorize_ms', () =>
      round.rank(async () => {
        const ranked = await read(tx => readKnowledgeCandidates(tx, {
          ...scope, words, vectors: vectors.vectors, contextVector: vectors.contextVector,
        }))
        seal()
        return ranked
      }, signal))
    const { candidates, coverage, pointers, originals } = authorizedCandidates(result, rows)
    if (coverage.status === 'denied') throw new Error('SDK_SOURCE_NOT_AUTHORIZED')
    if (coverage.status === 'unavailable') throw new Error('KNOWLEDGE_SEARCH_UNAVAILABLE')
    if (originals) issued = { at: authorizedAt, generation, rows: originals }
    const limitations = [...vectors.limitations]
    // Nothing else tells SARA, and through her the person, that most of what is stored may still be missing here.
    if (coverage.status === 'preparing') limitations.push('This search is still being prepared for this person: up to ' + coverage.waiting +
      ' stored entries are not searchable yet. Tell the person so with this number, and do not conclude from this search that something is not stored. ' +
      'read_mode changes reads the newest entries without this search.')
    if (coverage.preparedAt) limitations.push('Newest search material: ' + knowledgeTime(coverage.preparedAt) + '. ' +
      (coverage.waiting ? 'Newer stored entries not searchable yet: ' + coverage.waiting + '. Read them with read_mode changes from that time' +
        (area === 'development' ? ', including development.' : '.') : 'No newer stored entry is waiting.') +
      ' Returned originals were checked at read time.')
    if (!coverage.originals) limitations.push('Some candidates could not be verified against current sources.')
    if (!coverage.words) limitations.push('Word matching was unavailable.')
    if (!coverage.questions) limitations.push('Some entries have no prepared search questions.')
    if (before.length && !coverage.context) limitations.push('Conversation matching was incomplete.')
    const examined = coverage.examined
    recordStepTiming('knowledge.search.candidates', candidates.length)
    const noMatchData = 'Some original passages have no semantic match data.'
    if (!candidates.length) return { ids: [], examined, limitations: coverage.passages ? limitations : [...limitations, noMatchData] }
    // Vectors never leave the server and never admit an entry. They only move near
    // duplicates back, after the judgments, so they need not delay the first request.
    const vectorsReady = timeStepAwait('knowledge.search.original_vectors_ms', () =>
      read(tx => readOriginalVectors(tx, scope, pointers))).then(vectors => {
      for (const entry of candidates) entry.vector = vectors.get(entry.id) ?? null
    })
    void vectorsReady.catch(() => {})
    await demand?.requested()
    signal?.throwIfAborted()
    await revalidate()
    // A resumed request can reuse the order and completed judgments. Permission
    // to send the originals is fresh for each resumed window, shared by its batches.
    const recheck = async (stop: AbortSignal) => {
      issued = undefined
      const generation = demand?.currentGeneration
      await revalidate()
      stop.throwIfAborted()
      const { at, rows: current } = await round.rank(async () => ({ ids: candidates.map(entry => entry.id) }), stop)
      stop.throwIfAborted()
      issued = { at, generation, rows: current }
      return new Set(candidates.filter(entry => current.get(entry.id)?.original === entry.text).map(entry => entry.id))
    }
    const selected = await timeStepAwait('knowledge.search.jev_ms', () =>
      selectSearchEntries(db, { ...model, candidates, recheck, vectorsReady, authorizedAt }))
    await vectorsReady
    if (!coverage.passages || candidates.some(entry => !entry.vector))
      limitations.push(noMatchData)
    recordStepTiming('knowledge.search.judgments', selected.calls)
    recordStepTiming('knowledge.search.judged', selected.judged)
    const allowed = new Set(candidates.map(candidate => candidate.id))
    if (selected.ids.some(id => !allowed.has(id))) throw new Error('SDK_SOURCE_NOT_AUTHORIZED')
    return { fresh, ids: [...new Set(selected.ids)], examined, limitations: [...limitations, ...selected.limitations] }
  }

  // A caller that tries a smaller page of the same read passes the same kept selection again.
  return (size: number, kept: { selection?: Selection } = {}, names?: readonly string[]): KnowledgeOrder => async (request, after, signal) => {
    if (after !== null) {
      // Only a signed position for this exact user, run, scope and question reaches this branch.
      const saved = JSON.parse(after) as Remainder
      if (!Array.isArray(saved.ids) || !saved.ids.length || !Number.isSafeInteger(saved.through))
        return { status: 'invalid_continuation' }
      return windowOf(request, saved, size, saved.through)
    }
    signal?.throwIfAborted()
    if (kept.selection) return windowOf(request, kept.selection, size)
    const { user, runId, area, question, view, revision } = request
    const wave = directReadWave.getStore() ?? context
    if (!waves.has(wave)) waves.set(wave, { pending: new Map(), rounds: new Map() })
    const { pending, rounds } = waves.get(wave)!
    const reader = getDatabaseTenantContext()
    const actor = JSON.stringify([user.tenantId, user.userId, user.workspace, runId, area,
      reader?.tenantId, reader?.userId, reader?.tenantRole, reader?.isPlatformAdmin, reader?.aiReader,
      reader?.login, reader?.canonicalAgentOperation])
    const key = JSON.stringify([actor, names ?? question, view, names ? null : revision])
    let shared = pending.get(key)
    const demand = knowledgeReadDemand(signal)
    if (!shared || shared.signal.aborted) {
      let round = rounds.get(actor)
      if (!round) {
        const scope = { ...user, area: area === 'development' ? 'development' as const : 'knowledge' as const, withOrigins: true }
        round = new SearchRound(ids => timeStepAwait('knowledge.search.authorize_originals_ms', () =>
          read(tx => readSearchOriginals(tx, scope, ids))))
        rounds.set(actor, round)
      }
      const clear = () => { if (pending.get(key) === shared) pending.delete(key) }
      shared = KnowledgeReadDemand.share(signal => select(request, round, clear, signal, names))
      pending.set(key, shared)
      shared.work.then(clear, clear)
    }
    try {
      const generation = demand?.currentGeneration
      const selection = await shared.join(signal)
      // All active calls may finish during a pause. Hydrate only on demand.
      await demand?.requested()
      kept.selection = { ...selection, fresh: bound => request === bound && generation === demand?.currentGeneration
        ? selection.fresh?.(bound) : undefined }
      return windowOf(request, kept.selection, size)
    } catch (error) {
      if (error instanceof Error && error.message === 'SDK_SOURCE_NOT_AUTHORIZED') return { status: 'denied' }
      if (error instanceof Error && error.message === 'KNOWLEDGE_SEARCH_UNAVAILABLE') return { status: 'interrupted' }
      throw error
    }
  }
}
