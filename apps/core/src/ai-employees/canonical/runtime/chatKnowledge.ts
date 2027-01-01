import type { Kysely, Transaction } from 'kysely'
import type { Database } from '../../../config/database'
import { executeReadOnlyDatabaseTransaction } from '../../../config/database-query-access'
import { isDemoHot } from '../../../config/demoHot'
import type { NamePage } from '../../../db/operations/knowledgeNames'
import { getRuntimeBuildMetadata } from '../../../services/RuntimeInstanceHeartbeatService'
import { getChatTurnSnapshotScope } from '../../../services/chat/ChatTurnSnapshot'
import { changeWindow, changeWindowNote } from '../../../services/read-adapters/changeWindow'
import { type ChangeOverview, earlierNote, overviewDays, releaseHistory } from './changeOverview'
import { entryHeadline } from './entryHeadline'
import { knowledgeTime, originWords, titleFor } from './knowledgePresentation'
import { type DevelopmentNews, readDevelopmentNews, WORK_LOG_KINDS } from '../../../db/operations/developmentNews'
import { isDevelopmentOwner } from '../../../services/read-adapters/developmentOwner'
import { TENANT_WORKSPACE_KEY } from '../../../services/atomic-units/AtomicUnitStoreDomain'
import type { CurrentStateWorkspaceReadInput } from '../../../services/read-adapters/CurrentStateReadAdapter'
import type { KnowledgeWorkspaceReadInput } from '../../../services/read-adapters/KnowledgeReadAdapter'
import {
  buildReadAdapterResult, openReadCursor, openStoredReadCursor, readCursorBinding, readCursorStaleError, ReadAdapterRequestError,
  sealReadCursor, type ReadAdapterResult,
} from '../../../services/read-adapters/ReadAdapter'
import type { createKnowledgeSearch } from './knowledgeSearch'
import { withDevelopmentStates } from './mixedChanges'
import { readKnowledgePage, readReplacedDevelopment, type KnowledgeOrder, type StatePosition, type StateRequest } from './knowledgePage'

type Input = (KnowledgeWorkspaceReadInput | CurrentStateWorkspaceReadInput) & { retainedKnowledgeCursor?: string }
type Page = ReadAdapterResult<Record<string, unknown>>
type Load = (cursor: string | undefined) => Promise<Page>
type Binding = { tenantId: string; actorId: string; runId: string; userText: string }

// The start of this process. A restart moves it, so the release runs at least since then.
const startedAt = new Date(Date.now() - process.uptime() * 1000).toISOString()
/** The running release of Demo-Hot, when the newest note names another one or is older than its build. */
function unnotedRelease(note: { original: string; observedAt: string }) {
  if (!isDemoHot) return
  const { build_commit: commit, build_time: built } = getRuntimeBuildMetadata(), named = /\bRelease ([0-9a-f]{10})\b/.exec(note.original)?.[1]
  if (named ? !commit.startsWith(named) : built !== null && Date.parse(built) > Date.parse(note.observedAt)) return { commit, since: startedAt }
}

/** Said on the first page of an ordinary search to the one person who can read the other store. */
export const OTHER_STORE = 'Not searched here: what is stored about building SARA, her harness, tools and settings, with what the owner decided about them in their own words. Read it with category "dev".'

type NewsPosition = { cut: string | null; revision: string; changed: boolean; withheld: number; deliveryUnknown?: boolean }
type ChangesInput = CurrentStateWorkspaceReadInput & { dateRange: { from: string; to: string } }
// Entries of one overview read. Only whole days are listed, so this is a page size and never hides a day.
const overviewEntries = 100

/** The order of the change list. It names stored entries by the time of their event; the state reader releases them. */
function newsOrder(db: Kysely<Database>, input: ChangesInput, size: number, prior: (StatePosition & Partial<NewsPosition>) | undefined,
  receive: (news: DevelopmentNews, position: NewsPosition) => void): KnowledgeOrder {
  return async (request, after) => {
    const [at, id] = after?.split('|') ?? []
    const read = (tx: Transaction<Database>) => readDevelopmentNews(tx, {
      tenantId: input.tenantId, from: input.dateRange.from, to: input.dateRange.to, size, cut: prior?.cut,
      workLog: input.readMode === 'changes', ...(at && id ? { after: { at, id } } : {}),
    })
    const news = await (db.isTransaction ? read(db as Transaction<Database>) : executeReadOnlyDatabaseTransaction(db, read, 'repeatable read'))
    const timing = changeWindow(input.dateRange, prior ? prior.cut : news.cut)
    const revision = readCursorBinding([news.counts, news.earlier, news.release])
    const changed = Boolean(prior && (prior.changed || prior.revision !== revision))
    receive(news, { cut: timing.cut, revision, changed, withheld: prior?.withheld ?? 0 })
    const overview = input.readMode === 'changes_digest'
    const keys = news.keys.slice(0, size), last = keys.at(-1)
    // Replaced entries come last: their replacement is an entry of its own and keeps its place.
    const shown = overview ? [...!after && news.release ? [news.release] : [], ...keys.map(key => key.id), ...news.replaced.map(link => link.id)]
      : keys.map(key => key.id)
    const paths = [...new Set(shown)].map(path => ({ readPath: 'atomic_unit:' + path }))
    const earlier = !after && !overview ? earlierNote(news) : ''
    const withdrawn = news.counts.some(row => row.state === 'withdrawn')
    return { entries: paths, next: news.keys.length > size && last ? last.at + '|' + last.id : null, bound: request,
      revision: request.revision, through: (prior?.through ?? 0) + paths.length, examined: paths.length,
      sliceComplete: overview || Boolean(timing.cut && !timing.pending && !changed && !withdrawn),
      limitations: overview ? [] : [changeWindowNote(input.dateRange, timing), earlier,
        changed && 'The visible results changed between pages. Restart the same read without a cursor for a fresh list.',
        withdrawn && 'Withdrawn entries are excluded.'].filter((note): note is string => !!note) }
  }
}

/** Entries of one search that are shown in full, over all its pages. */
const FULL_ENTRIES = 25

export function createChatKnowledgeReader(db: Kysely<Database>, binding: Binding, search: ReturnType<typeof createKnowledgeSearch>) {
  /** One development entry in full. A replaced one comes with the entry that holds now, never alone. */
  async function readEntry(input: Extract<Input, { domain: 'knowledge' }>, recordRef: string): Promise<Page | undefined> {
    if (input.tenantId !== binding.tenantId || input.userId !== binding.actorId) return
    const request: StateRequest = { user: { tenantId: binding.tenantId, workspace: TENANT_WORKSPACE_KEY, userId: binding.actorId },
      runId: binding.runId, question: binding.userText, area: 'development', view: 'changes', revision: readCursorBinding({ entry: recordRef }) }
    const read = async (paths: string[]) => {
      const page = await readKnowledgePage(db, request, async bound => ({ entries: paths.map(readPath => ({ readPath })), next: null, bound,
        revision: bound.revision, through: paths.length, examined: paths.length, limitations: [], sliceComplete: true }), undefined, input.signal)
      return page.status === 'read' ? page : { entries: [], replaced: [] }
    }
    let page = await read([recordRef]), holding = recordRef
    const find = () => page.replaced.find(entry => entry.readPath === recordRef)
    if (find()) {
      // The version that replaced it can have been replaced itself. Only the last one holds.
      const id = recordRef.slice('atomic_unit:'.length)
      const newer = (await readReplacedDevelopment(db, request.user, [id])).get(id)?.newer
      holding = newer ? 'atomic_unit:' + newer.source.split(':').at(-1) : ''
      if (newer) page = await read([holding, recordRef])
    }
    const holds = page.entries.find(entry => entry.readPath === holding), old = find()
    const entries = [...holds ? [holds] : [], ...old ? [{ ...old, state: 'superseded', author: undefined }] : []]
    if (!entries.length) return
    const records = entries.map(entry => ({
      ref: entry.readPath, title: titleFor('development', entry.state, entry.observedAt, entry), development_state: entry.state,
      observed_at: entry.observedAt, recorded_at: entry.recordedAt, value: entry.original,
      ...(entry.qualification ? { qualification: entry.qualification } : {}),
    }))
    const result = buildReadAdapterResult({
      records, sourceRefs: records.map(record => record.ref), examinedCount: records.length, predicateExhausted: true, hasMore: false,
      negativeClaimsAllowed: false, continuation: { supported: false, token: null }, answerContract: input.answerContract,
      authority: { entity: 'atomic_unit', source_of_truth: 'atomic_unit', tenant_scoped: true, read_path: 'canonical_domain_service' },
      queryShape: 'knowledge.atomic_unit',
      limitations: !old ? [] : [holds ? 'The requested entry was replaced. The first entry here holds instead of it.'
        : 'The requested entry was replaced and no longer holds. The entry that holds instead of it cannot be shown here.'],
    })
    result.meta.knowledge_view = { area: 'development', view: 'changes', coverage: 'complete' }
    // A text larger than one response keeps the reader that serves it in parts.
    return !input.resultFits || input.resultFits(result) ? result : undefined
  }

  return async (input: Input, load: Load): Promise<Page> => {
    // An entry of the change list opens under the gate that listed it. Most of them never own a current head,
    // so the page reader for current facts would show them and the check before the answer would refuse them.
    if (input.domain === 'knowledge' && input.recordRef?.startsWith('atomic_unit:') && input.cursor === undefined &&
        !input.section && !input.openWorkChatThreadId && isDevelopmentOwner(input)) return await readEntry(input, input.recordRef) ?? load(input.cursor)
    if (input.domain === 'knowledge'
      ? input.readMode !== 'search' || input.sourceState === 'inactive' || !input.question?.trim() ||
        input.recordRef || input.section || input.objectType || input.subject || input.label || input.openWorkChatThreadId || input.name
      : input.readMode === 'open_and_new' || !input.stores?.length || input.stores.some(store => store !== 'development')) {
      const page = await load(input.cursor)
      return input.domain !== 'current_state' || !input.stores?.includes('development') || !isDevelopmentOwner(input) ||
        input.tenantId !== binding.tenantId || input.userId !== binding.actorId ? page
        : withDevelopmentStates(db, { user: { tenantId: binding.tenantId, workspace: TENANT_WORKSPACE_KEY, userId: binding.actorId },
          runId: binding.runId, question: binding.userText, area: 'development', view: 'changes', revision: 'mixed changes' },
        page, input.resultFits, input.signal)
    }
    if (input.tenantId !== binding.tenantId || input.userId !== binding.actorId)
      throw new ReadAdapterRequestError('unavailable', 'This read does not belong to the current chat user.')

    const current = input.domain === 'knowledge'
    const question = current ? input.question! : binding.userText
    const user = { tenantId: binding.tenantId, workspace: TENANT_WORKSPACE_KEY, userId: binding.actorId }
    const field = current ? 'knowledge_cursor' : 'continuation_token'
    const names = current && input.anyOf?.length ? input.anyOf : undefined
    const area = current && input.category !== 'dev' ? 'knowledge' : 'development'
    const view = !current ? 'changes' : area === 'development' ? 'search' : 'current'
    if (area === 'development' && !isDevelopmentOwner(input))
      throw new ReadAdapterRequestError('unavailable', 'Development evidence is unavailable to this user.')
    const claims = {
      scope: { tenantId: user.tenantId, actorId: user.userId }, adapter: input.domain,
      shape: 'chat.' + area + '.' + input.readMode,
      binding: readCursorBinding({ question, view, run: binding.runId, count: current ? input.requestedCount : input.count,
        window: current ? undefined : input.dateRange, area, ...(names ? { names } : {}) }),
    }
    const request: StateRequest = { user, runId: binding.runId, question, area, view, revision: claims.binding }
    let prior: (StatePosition & Partial<NewsPosition>) | undefined
    let newsPosition: NewsPosition | undefined
    if (input.cursor !== undefined) {
      const position = (input.retainedKnowledgeCursor === input.cursor
        ? openStoredReadCursor({ ...claims, token: input.cursor, field })
        : openReadCursor({ ...claims, token: input.cursor, field })) as Omit<StatePosition, 'request'> | null
      if (!position || !Array.isArray(position.resolvedIssues)) throw readCursorStaleError(field, 'malformed')
      prior = { ...position, request }
    }
    if (!current && input.readMode === 'changes_digest') return readOverview(input as ChangesInput)
    // One page as large as the response allows, up to the count SARA asked for. Every further page costs a whole
    // broker run. With a smaller largest page the broker read the next page at once and mostly had to put it
    // aside because both together did not fit the response.
    const fits = current ? input.resultFits : undefined
    const wanted = names ? Infinity : fits ? input.requestedCount ?? Infinity : Math.min(current ? input.requestedCount ?? 8 : 8, 8)
    const kept: { selection?: { named?: NamePage[] } } = {}
    for (let size = wanted; ; ) {
      const order = current ? search(size, kept, names) : newsOrder(db, input as ChangesInput, size, prior, (_, value) => { newsPosition = value })
      const { result, through } = await readPage(order)
      if (names) result.meta.knowledge_view = { ...result.meta.knowledge_view!, named: kept.selection?.named ?? [] }
      // A short selection would read the very same originals again at every larger size.
      // Count ranked positions, including withheld entries, so no shorter window is skipped.
      const positions = through - (prior?.through ?? 0)
      if (fits && positions > 8 && !fits(result)) {
        size = Math.ceil(positions / 8) * 8 - 8
        continue
      }
      // The rest stays one page next away. Without this the broker reads on although the page is complete.
      if (fits && (size < wanted || input.requestedCount !== undefined) && result.meta.continuation.token)
        result.meta.response_full = true
      return result
    }

    async function readReleased(order: KnowledgeOrder) {
      const page = await readKnowledgePage(db, request, order, prior, input.signal)
      if (page.status === 'invalid_continuation') throw readCursorStaleError(field, 'revision_changed')
      if (page.status !== 'read') throw new ReadAdapterRequestError('unavailable', page.status === 'denied'
        ? 'Knowledge evidence could not be authorized. Coverage is unknown.'
        : 'The knowledge read was interrupted. The last confirmed position is unchanged. Coverage is unknown.')
      return page
    }

    async function readPage(order: KnowledgeOrder) {
      const page = await readReleased(order)

      const records = page.entries.map((entry, index) => {
        // Measured on 127 citations: 2 in 100 come from behind the 25th place of a search. Those entries are one
        // line with their number, which cites them and opens the whole text.
        const line = current && !names && (prior?.through ?? 0) + index >= FULL_ENTRIES
        const flat = (text: string) => text.replace(/\s+/g, ' ').trim()
        const head = line ? flat(entryHeadline(entry.original)) : '', whole = head === flat(entry.original)
        const title = titleFor(area, entry.state, entry.observedAt, entry)
        return {
          ref: entry.readPath, title, ...(area === 'development' ? { development_state: entry.state } : {}),
          observed_at: entry.observedAt, recorded_at: entry.recordedAt,
          ...(entry.qualification ? { qualification: entry.qualification } : {}),
          // A hit whose origin could not be read says so. Silence would pass it off as the user's own knowledge.
          ...(area === 'knowledge' && !entry.origin ? { origin_note: 'who said it could not be checked' }
            : entry.origin && originWords(entry.origin) ? { origin_note: originWords(entry.origin) } : {}),
          ...(current ? {} : { store: 'development', changed_at: entry.recordedAt }),
          ...(line ? { value: whole || head.endsWith('…') ? head : head + ' …', line: whole ? 'whole' : 'beginning' } : { value: entry.original }),
        }
      })
      let token: string | null = null
      if (page.next) {
        const { request: _bound, ...position } = page.next
        token = sealReadCursor({ ...claims, position: { ...position, ...newsPosition } })
      }
      const result = buildReadAdapterResult({
        records, sourceRefs: records.map(record => record.ref), examinedCount: page.examined,
        predicateExhausted: page.coverage === 'complete',
        ...(!current && page.coverage !== 'complete' ? { derivedViewCurrent: false } : {}), hasMore: Boolean(token), negativeClaimsAllowed: false,
        continuation: { supported: true, token }, answerContract: input.answerContract,
        authority: { entity: 'atomic_unit', source_of_truth: 'atomic_unit', tenant_scoped: true, read_path: 'canonical_domain_service' },
        queryShape: current ? 'knowledge.atomic_search' : 'current_state.' + input.readMode,
        limitations: [...page.limitations,
          ...(page.entries.some(entry => entry.state === 'agent_report')
            ? ['Agent reports describe observations at the stated time. Check corrections before using a claim. They do not prove current conditions or this turn’s read status.'] : []),
          ...(page.entries.some(entry => entry.state === 'historical_record')
            ? ['Historical records state what was decided or said at the stated time. Their validity today is unconfirmed. Never present them as current.'] : []),
          // Two separate stores. Without this the first search looks complete, and what the user decided about SARA is missed.
          ...(area === 'knowledge' && !prior && isDevelopmentOwner(input) ? [OTHER_STORE] : []),
          ...(area === 'development' ? ['An issue report is not proof of an open defect. A reported fix is not a deployment receipt.'] : []),
          ...(page.coverage === 'partial' ? ['Partial evidence. The total number of supported statements is unknown.'] : [])],
      })
      result.meta.knowledge_view = { area, view, coverage: page.coverage }
      if (current && input.readMode === 'search') {
        const remainder = (token: string | undefined) => {
          if (!token) return 0
          try {
            const value = JSON.parse(token)
            return Array.isArray(value.ids) ? value.ids.length : 0
          } catch { return 0 }
        }
        const total = page.through + (page.next ? remainder(page.next.token) : 0)
        const through = page.through
        const verified = page.next?.delivered ?? (prior?.delivered ?? 0) + page.entries.length
        result.meta.knowledge_view = { ...result.meta.knowledge_view,
          ranked_examined: page.examined, ranked_total: total, ranked_through: through, ranked_verified: verified }
        result.meta.limitations.push(`Ranked candidates confirmed: ${page.examined} examined; ${verified} of ${total}; ${Math.max(0, total - through)} positions remain.`)
      }
      return { result, through: page.through }
    }

    async function readOverview(changes: ChangesInput): Promise<Page> {
      let news: DevelopmentNews | undefined
      const size = changes.requestedCount ?? overviewEntries
      const page = await readReleased(newsOrder(db, changes, size, prior, (value, position) => { news = value; newsPosition = position }))
      const { keys, counts, replaced, earlier, release } = news!
      const { cut, changed } = newsPosition!
      // The broker already persisted the cursor when delivery checked the original again.
      // Its authenticated position still selects the next row. Only the disclosure counts can change.
      const turn = getChatTurnSnapshotScope()
      const withheldAtDelivery = changes.cursor && turn ? turn.overviewDeliveries?.get(readCursorBinding(changes.cursor)) : undefined
      const deliveryUnknown = Boolean(prior?.deliveryUnknown || (prior && turn && withheldAtDelivery === undefined))
      const withheld = Math.max(newsPosition!.withheld, withheldAtDelivery ?? 0)
      const timing = changeWindow(changes.dateRange, cut)
      const released = new Map(page.entries.map(entry => [entry.readPath, entry]))
      const older = new Map(page.replaced.map(entry => [entry.readPath, entry]))
      const releasePath = !prior && release ? 'atomic_unit:' + release : null
      const note = releasePath ? released.get(releasePath) : undefined
      // Of a period that ended before, it is no gap.
      const unnoted = note && Date.parse(changes.dateRange.to) > Date.parse(startedAt) ? unnotedRelease(note) : undefined
      const record = (path: string) => {
        const entry = released.get(path)!
        // The recursive news query groups every ancestor under the current version.
        // Only a separately verified link identifies the immediate successor.
        const history = replaced.flatMap(({ id, by }) => {
          const old = 'atomic_unit:' + by === path ? older.get('atomic_unit:' + id) : undefined
          return old ? [old] : []
        })
        const visible = new Set([path, ...history.map(old => old.readPath)])
        const links = history.map(old => ({
          ref: old.readPath, observed_at: old.observedAt, value: entryHeadline(old.original),
          ...(path === releasePath && old.successor && visible.has(old.successor) ? { successor: old.successor } : {}),
          ...(old.qualification ? { qualification: old.qualification } : {}),
        }))
        // A note that is only counted needs no words on the page. They took the place of entries of the newest day.
        const counted = new Set(path === releasePath ? releaseHistory(links, path).folded.map(old => old.ref) : [])
        const value = path === releasePath ? entry.original : entryHeadline(entry.original)
        const partial = value.replace(/\s+/g, ' ').trim() !== entry.original.replace(/\s+/g, ' ').trim()
        return {
          ref: path, title: titleFor(area, entry.state, entry.observedAt, entry), development_state: entry.state,
          observed_at: entry.observedAt, recorded_at: entry.recordedAt, kind: entry.kind, author: entry.author,
          ...(entry.expired ? { expired: true } : {}),
          ...(entry.qualification ? { qualification: entry.qualification } : {}),
          value: partial && !value.endsWith('…') ? value + ' …' : value,
          ...(links.length ? { replaced: links.map(({ value: words, ...old }) => counted.has(old.ref) ? old : { ...old, value: words }) } : {}),
        }
      }
      const known = keys.slice(0, size)
      // Only entries that log no work are news. Their days decide what a page can list.
      const days = new Map<string, number>()
      for (const count of counts) if (count.state === 'valid' && !WORK_LOG_KINDS.includes(count.kind))
        days.set(count.day, (days.get(count.day) ?? 0) + count.count)
      const build = (length: number) => {
        const taken = known.slice(0, length)
        // A later page of one day counts on from the lines before it.
        const shown = new Map<string, number>()
        const unreleased = new Map<string, number>()
        const sameDay = !deliveryUnknown && !changed && days.size === 1 ? [...days.keys()][0] : undefined
        if (prior && sameDay) {
          shown.set(sameDay, prior.through - withheld)
          unreleased.set(sameDay, withheld)
        }
        for (const { day, id } of taken) {
          const target = released.has('atomic_unit:' + id) ? shown : unreleased
          target.set(day, (target.get(day) ?? 0) + 1)
        }
        const lines = taken.map(key => 'atomic_unit:' + key.id).filter(path => path !== releasePath && released.has(path))
        const records = [...releasePath && released.has(releasePath) ? [releasePath] : [], ...lines].map(record)
        const quoted = new Map<string, number>()
        for (const { observed_at: at } of records.flatMap(row => row.replaced ?? []))
          if (Date.parse(at) >= Date.parse(changes.dateRange.from) && Date.parse(at) < Date.parse(changes.dateRange.to)) {
            const day = knowledgeTime(at).slice(0, 10)
            quoted.set(day, (quoted.get(day) ?? 0) + 1)
          }
        const last = taken.at(-1)
        // A single day that does not fit continues. Of several days the others are counted and read by their date.
        const continued = Boolean(last && keys.length > length && (days.size === 1 || prior))
        const held = withheld + taken.filter(key => !released.has('atomic_unit:' + key.id)).length
        const incomplete = Boolean(prior?.incomplete || withheldAtDelivery != null || held || counts.some(row => row.state === 'withdrawn') ||
          (releasePath && !released.has(releasePath)) || (page.next ? page.next.incomplete : page.coverage === 'partial'))
        const complete = !continued && !incomplete && !deliveryUnknown && !changed && !!timing.cut && !timing.pending
        const position = continued ? { token: last!.at + '|' + last!.id, through: (prior?.through ?? 0) + length,
          ...newsPosition, ...(deliveryUnknown ? { deliveryUnknown } : {}), withheld: held, incomplete, resolvedIssues: [] } : null
        const token = position ? sealReadCursor({ ...claims, position }) : null
        const overview: ChangeOverview = { window: changes.dateRange, timing, changed, incomplete, days: overviewDays(counts, shown, unreleased, quoted),
          ...(token && turn ? { deliveryKey: readCursorBinding(token) } : {}),
          ...(deliveryUnknown ? { deliveryUnknown } : {}),
          ...((changed || deliveryUnknown) && withheld ? { previouslyWithheld: withheld } : {}),
          ...(unnoted ? { unnoted } : {}), earlier, release: releasePath && released.has(releasePath) ? releasePath : null, resumed: Boolean(prior), continued }
        const result = buildReadAdapterResult({
          records, sourceRefs: records.map(row => row.ref), examinedCount: records.length + held - withheld,
          predicateExhausted: complete, ...(!complete ? { derivedViewCurrent: false } : {}), hasMore: continued, negativeClaimsAllowed: false,
          continuation: { supported: true, token },
          answerContract: input.answerContract,
          authority: { entity: 'atomic_unit', source_of_truth: 'atomic_unit', tenant_scoped: true, read_path: 'canonical_domain_service' },
          queryShape: 'current_state.' + input.readMode, limitations: [],
        })
        result.meta.knowledge_view = { area, view, coverage: complete ? 'complete' : 'partial' }
        result.meta.change_overview = overview
        return result
      }
      const fits = (length: number) => !changes.resultFits || changes.resultFits(build(length))
      let length = known.length
      if (!fits(length)) {
        let low = 1, high = length - 1
        while (low < high) {
          const middle = Math.ceil((low + high) / 2)
          if (fits(middle)) low = middle
          else high = middle - 1
        }
        length = low
      }
      // The oldest day is a line-by-line day only when all of it is here. The newest one is listed in any case.
      if (length < keys.length) {
        const cut = keys[length]!.day
        const whole = known.findIndex(key => key.day === cut)
        if (whole > 0 && whole < length) length = whole
      }
      const result = build(length)
      const overview = result.meta.change_overview!
      if (turn && overview.deliveryKey) {
        turn.overviewDeliveries ??= new Map()
        if (!turn.overviewDeliveries.has(overview.deliveryKey)) turn.overviewDeliveries.set(overview.deliveryKey, null)
      }
      return result
    }
  }
}
