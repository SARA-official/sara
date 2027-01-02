// Which conversations of a ranking stand on one page. The ranking can hold hundreds of matches. Whether an earlier
// answer may still be shown is checked only for the conversations of the page, never for the whole ranking.
import type { ChatRankedMessage } from './ChatReadPages'
import { cutText } from '../../utils/textCut'

export interface ChatTopicConversation {
  /** The best match that may be shown. It decides the place of the conversation. */
  row: ChatRankedMessage
  /** Every match of the conversation that may be shown, best first. */
  refs: string[]
  /** The place of `row` in the ranking. */
  at: number
}

/**
 * The first `until` conversations by their best visible match, in the order a check of the whole ranking would give.
 * `withheld` returns which of the given answers may not be shown. `skip` names conversations an earlier page delivered.
 */
export async function chatTopicConversations(ranked: readonly ChatRankedMessage[], until: number,
  withheld: (answers: string[]) => Promise<ReadonlySet<string>>, skip: (threadId: string) => boolean = () => false) {
  const matches = new Map<string, { row: ChatRankedMessage; at: number }[]>()
  ranked.forEach((row, at) => {
    const group = matches.get(row.id)
    if (group) group.push({ row, at })
    else matches.set(row.id, [{ row, at }])
  })
  const skipped = [...matches].filter(([id]) => skip(id))
  const waiting = [...matches].filter(([id]) => !skip(id)).map(([, rows]) => rows)
  const found: ChatTopicConversation[] = []
  let hidden = 0
  // Start with just the requested page. Replace missing or displaced hits only.
  // Grow across long withheld runs even when a partial page was already found.
  for (let step = until * 2;; step *= 2) {
    found.sort((a, b) => a.at - b.at)
    // A conversation whose best match is withheld moves back to its next one, so others can come before it. That place
    // can be the end of the ranking: the next conversations then fill the page long before everything up to there is checked.
    const bound = found[until - 1]?.at ?? Infinity
    const next = waiting.findIndex(rows => rows[0]!.at >= bound)
    const stable = found.filter(hit => hit.at < (waiting[0]?.[0]?.at ?? Infinity)).length
    const needed = !hidden ? until - stable : found.length ? Math.max(until - stable, hidden) : step
    const batch = waiting.splice(0, Math.min(next < 0 ? waiting.length : next, needed))
    if (!batch.length) break
    const answers = batch.flat().filter(({ row }) => row.review_answer).map(({ row }) => row.message_id)
    const closed = answers.length ? await withheld(answers) : new Set<string>()
    hidden += closed.size
    for (const rows of batch) {
      const shown = rows.filter(({ row }) => !closed.has(row.message_id))
      if (shown.length) found.push({ ...shown[0]!, refs: shown.map(({ row }) => 'chat_message:' + row.message_id) })
    }
  }
  // Only unchecked conversations and checked survivors can still appear after this page.
  const behindIds = [...waiting.map(rows => rows[0]!.row.id), ...found.slice(until).map(({ row }) => row.id)]
  return { page: found.slice(0, until), hidden, behindIds, behind: behindIds.length,
    skipped: skipped.length, lastSkipped: Math.max(-1, ...skipped.map(([, rows]) => rows[0]!.at)) }
}

type Group = { row: ChatRankedMessage; at: number }[]

/** Earlier answers one read can check for a number within its time. The statement over their receipts grows with them:
 * about 1,000 did not finish inside the ten seconds of a chat read, 240 took five (Demo, 2027-01-01). Beyond that the
 * number is said to be incomplete. Nothing is left out: every conversation still has its page. */
export const COUNTED_ANSWERS = 400
/** Further conversations checked for their one line where a group is not counted as a whole. A page holds fewer lines. */
const LINES_ASKED = 40

/**
 * The conversations of a ranking in the order they are read: the first `count` by rank, then every further one that
 * holds the searched words, then all others. Those with the words are checked as one set, so their number names only
 * conversations that may be read. `words` says which of several required words a message holds; without it every word
 * match holds them. A further page leaves out what earlier ones delivered (`skip`) or starts at `offset`.
 */
export async function chatTopicReading(ranked: readonly ChatRankedMessage[], input: {
  count: number; offset?: number; skip?: (threadId: string) => boolean
  withheld: (answers: string[]) => Promise<ReadonlySet<string>>
  words?: ReadonlyMap<string, readonly boolean[]>
  /** Conversations counted on their own, after the others. */
  later?: (threadId: string) => boolean
}) {
  const { count, offset = 0, skip = () => false, later = () => false, words } = input
  const closed = new Map<string, boolean>()
  const ask = async (answers: string[]) => {
    const unknown = [...new Set(answers)].filter(id => !closed.has(id))
    if (unknown.length) {
      const refused = await input.withheld(unknown)
      for (const id of unknown) closed.set(id, refused.has(id))
    }
    return new Set(answers.filter(id => closed.get(id)))
  }
  const readable = (row: ChatRankedMessage) => !row.review_answer || closed.get(row.message_id) === false
  const groups = new Map<string, Group>()
  ranked.forEach((row, at) => {
    const group = groups.get(row.id)
    if (group) group.push({ row, at })
    else groups.set(row.id, [{ row, at }])
  })
  const hits = (rows: Group) => rows.filter(({ row }) => row.word_score != null)
  const holds = (rows: Group) => {
    if (!rows.length || !words) return rows.length > 0
    const held = rows.map(({ row }) => words.get(row.message_id) ?? [])
    return held[0]!.length > 0 && held[0]!.every((_, word) => held.some(flags => flags[word]))
  }
  const holding = [...groups].filter(([, rows]) => holds(hits(rows)))
  // Own conversations are counted and named. The others keep their place behind them: checking those as well would make
  // every search wait for material nobody asked about. They are counted only where there are no own ones.
  const own = holding.some(([id]) => !later(id))
  const candidates = own ? holding.filter(([id]) => !later(id)) : holding
  const answersOf = (rows: Group) => rows.filter(({ row }) => row.review_answer).map(({ row }) => row.message_id)
  // The user's own words need no check: where they already hold every word, the conversation counts without one.
  const unproven = candidates.filter(([, rows]) => !holds(hits(rows).filter(({ row }) => !row.review_answer)))
  const [first, second] = [false, true].map(group => unproven.filter(([id]) => later(id) === group).flatMap(([, rows]) => answersOf(hits(rows)))) as [string[], string[]]
  const counted = { own: first.length <= COUNTED_ANSWERS, later: own ? holding.length === candidates.length : second.length <= COUNTED_ANSWERS }
  const lines = unproven.filter(([id]) => !(later(id) ? counted.later : counted.own) && !skip(id)).slice(0, LINES_ASKED)
  await ask([...counted.own ? first : [], ...counted.later ? second : [], ...lines.flatMap(([, rows]) => answersOf(hits(rows))),
    ...[...groups.values()].slice(0, count).flatMap(answersOf)])
  const complete = new Set(candidates.filter(([, rows]) => holds(hits(rows).filter(({ row }) => readable(row)))).map(([id]) => id))

  const head = (await chatTopicConversations(ranked, count, ask)).page
  const taken = new Set(head.map(hit => hit.row.id))
  const further = candidates.filter(([id]) => complete.has(id) && !taken.has(id)).map(([, rows]): ChatTopicConversation => {
    const shown = hits(rows).filter(({ row }) => readable(row))
    // Its place is that of its best match not known to be closed, whether or not that one had to be checked.
    const { at } = hits(rows).find(({ row }) => !closed.get(row.message_id))!
    return { ...shown[0]!, at, refs: shown.map(({ row }) => 'chat_message:' + row.message_id) }
  }).sort((a, b) => a.at - b.at)
  for (const hit of further) taken.add(hit.row.id)
  const ordered = [...head, ...further]
  const available = ordered.filter(hit => !skip(hit.row.id))
  const others = ranked.filter(row => !taken.has(row.id))
  const tail = await chatTopicConversations(others, Math.max(0, offset + count - available.length), ask, skip)
  const sequence = [...available, ...tail.page]
  const page = sequence.slice(offset, offset + count)
  // Further conversations with the words follow the page one line each. The others wait for their own page.
  const named = available.slice(offset + page.length).filter(hit => complete.has(hit.row.id))

  // The word match says why a conversation is here, so it is the one to show: the message with most of the searched words,
  // the best ranked of those. The place of the conversation stays that of its best match.
  const held = (row: ChatRankedMessage) => words?.get(row.message_id)?.filter(Boolean).length ?? 0
  const shown = (hit: ChatTopicConversation) => ({ ...hit,
    row: hits(groups.get(hit.row.id)!).filter(({ row }) => readable(row)).sort((a, b) => held(b.row) - held(a.row) || a.at - b.at)[0]?.row ?? hit.row })
  // Conversations of which every match is closed are no match any more.
  const gone = new Set([...groups].filter(([id, rows]) => !skip(id) && rows.every(({ row }) => row.review_answer && closed.get(row.message_id))).map(([id]) => id))
  const total = groups.size - gone.size
  const skipped = [...groups.keys()].filter(skip).length
  const lastSkipped = ordered.reduce((last, hit, at) => skip(hit.row.id) ? at : last, -1)
  const ahead = page.filter(hit => {
    const place = ordered.findIndex(other => other.row.id === hit.row.id)
    return place >= 0 ? place < lastSkipped || tail.skipped > 0 : hit.at < tail.lastSkipped
  }).length
  return { before: sequence.slice(0, offset).map(shown), page: page.map(shown), named: named.map(shown), total, skipped, ahead,
    complete, counted, groups, gone, hidden: [...closed.values()].filter(Boolean).length }
}

/** One character for one, so a place in the folded text is the same place in the original. */
const folded = (text: string) => text.replace(/[^a-z0-9\s]/g, sign => {
  const plain = (sign.normalize('NFD')[0] ?? sign).toLowerCase()
  return plain.length === 1 ? plain : sign
})

/**
 * The passage of a message to show: around the place that holds most of the searched words, otherwise around the
 * passage that matched by meaning. It starts and ends between words.
 */
export function chatPassage(content: string, words: readonly string[], meaning: string | null, width: number) {
  const plain = folded(content)
  const wanted = [...new Set(words.flatMap(word => folded(word).match(/[\p{L}\p{N}]+/gu) ?? []))]
  const found = wanted.flatMap(word => [...plain.matchAll(new RegExp('(?<![\\p{L}\\p{N}])' + word + '(?![\\p{L}\\p{N}])', 'gu'))]
    .map(match => ({ word, at: match.index }))).sort((a, b) => a.at - b.at)
  const lead = Math.floor(width / 4)
  let best: { at: number; words: number } | undefined
  for (const [index, hit] of found.entries()) {
    const near = new Set<string>()
    for (let next = index; next < found.length && found[next]!.at < hit.at + width - lead; next++) near.add(found[next]!.word)
    if (!best || near.size > best.words) best = { at: hit.at, words: near.size }
    if (near.size === wanted.length) break
  }
  const anchor = best?.at ?? Math.max(0, meaning ? content.indexOf(meaning) : 0)
  let start = best ? Math.max(0, Math.min(anchor - lead, content.length - width)) : anchor
  if (start > 0 && !/\s/.test(content[start - 1]!)) {
    const gap = content.slice(start, start + lead).search(/\s/)
    if (gap >= 0 && (!best || start + gap < anchor)) start += gap + 1
  }
  let end = Math.min(content.length, start + width)
  if (end < content.length && !/\s/.test(content[end]!)) {
    const gap = content.slice(start, end).search(/\s\S*$/)
    if (gap > (best ? anchor - start : width / 2)) end = start + gap
  }
  return { start, text: cutText(content, start, end) }
}
