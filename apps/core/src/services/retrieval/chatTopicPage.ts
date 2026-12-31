// Which conversations of a ranking stand on one page. The ranking can hold hundreds of matches. Whether an earlier
// answer may still be shown is checked only for the conversations of the page, never for the whole ranking.
import type { ChatRankedMessage } from './ChatReadPages'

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
