// The mails of one person in a given reply state. Whether a mail was answered is worked out for the mails of the page only:
// the ordinary list names the next mails over its indexes, and those in another state are left out of the page.
import { EMAIL_COVERAGE_MATCH_CEILING } from '../../config/emailRetrievalLimits'
import type { EmailSenderRecencyInput, EmailSenderRecencyResult } from './EmailRetrievalGatewayService'

type Page = EmailSenderRecencyResult
const NO_STATE = 'not_applicable'

export async function replyStatePage(input: EmailSenderRecencyInput, read: (input: EmailSenderRecencyInput) => Promise<Page>): Promise<Page> {
  const { replyStates: states, ...list } = input
  if (!states?.length || !input.participants.length || input.draftView) return read(input)
  // Only received mail has a reply state. A sent one never needs to be looked at for any other.
  const received = !states.includes(NO_STATE) && (input.direction ?? 'all') === 'all'
  const found: Page['messages'] = [], timings: Record<string, number> = {}
  let page: Page, cursor = input.cursor ?? null
  do {
    page = await read({ ...list, ...(received ? { direction: 'inbound' as const } : {}), cursor })
    for (const message of page.messages) if (message.correspondence && states.includes(message.correspondence.reply_state)) found.push(message)
    for (const [stage, ms] of Object.entries(page.stage_timings)) timings[stage] = (timings[stage] ?? 0) + ms
    cursor = page.coverage.continuation.cursor
    // One more than the page says for certain that something follows.
  } while (cursor && found.length <= page.coverage.requested_count)
  const { coverage } = page, messages = found.slice(0, coverage.requested_count), last = messages.at(-1)
  const more = found.length > messages.length
  // The mails that were not looked at yet, all of which could still be in this state.
  const ahead = coverage.matched_total - coverage.returned_count, counted = coverage.matched_total < EMAIL_COVERAGE_MATCH_CEILING
  return { ...page, messages, stage_timings: timings as unknown as Page['stage_timings'],
    retrieval: { ...page.retrieval, direction: input.direction ?? 'all' },
    coverage: { ...coverage, returned_count: messages.length, matched_total: found.length + (more && counted ? ahead : 0), has_more: more,
      ...(more && (ahead || !counted) ? counted ? { upper_bound: true as const } : { lower_bound: true as const } : {}),
      predicate_exhausted: !more && coverage.predicate_exhausted, negative_claims_allowed: !more && coverage.negative_claims_allowed,
      continuation: { supported: true, cursor: more && last?.effective_at ? { effective_at: last.effective_at, id: last.message_id } : null } } }
}
