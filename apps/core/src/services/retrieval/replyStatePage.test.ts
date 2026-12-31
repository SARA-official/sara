import { expect, it } from 'vitest'
import type { EmailSenderRecencyInput, EmailSenderRecencyResult } from './EmailRetrievalGatewayService'
import { replyStatePage } from './replyStatePage'

type State = 'no_reply_detected' | 'replied_after_confirmed'
/** A mailbox of one person, newest first, that answers like the ordinary list. */
function mailbox(states: State[], ceiling = Infinity) {
  const asked: EmailSenderRecencyInput[] = []
  const read = async (input: EmailSenderRecencyInput) => {
    asked.push(input)
    const from = input.cursor ? Number(input.cursor.id) + 1 : 0, count = input.count!, rows = states.slice(from, from + count), more = states.length > from + count
    const messages = rows.map((reply_state, at) => ({ ref: 'email_message:' + (from + at), message_id: String(from + at), effective_at: '2026-12-01T00:00:00.000Z', correspondence: { reply_state } }))
    return { messages, retrieval: { direction: input.direction ?? 'all' }, stage_timings: { pool_wait_ms: 1, resolution_ms: 1, query_ms: 1 }, limitations: [],
      coverage: { returned_count: rows.length, requested_count: count, matched_total: Math.min(ceiling, states.length - from), has_more: more, predicate_exhausted: !more, negative_claims_allowed: !more,
        continuation: { supported: true, cursor: more ? { effective_at: '2026-12-01T00:00:00.000Z', id: String(from + rows.length - 1) } : null } } } as unknown as EmailSenderRecencyResult
  }
  return { read, asked }
}
const input = { tenantId: 't', userId: 'u', participants: [{ email: 'ada@example.com' }], count: 2, replyStates: ['no_reply_detected' as const] }
const open = 'no_reply_detected', done = 'replied_after_confirmed'

it('looks at the mails of the page only and says how many may still match', async () => {
  const { read, asked } = mailbox([open, done, open, open, ...Array<State>(96).fill(done)])
  const page = await replyStatePage(input, read)
  expect(page.messages.map(message => message.message_id)).toEqual(['0', '2'])
  // Four of a hundred mails were looked at. None was asked for by its reply state, and no sent mail was read.
  expect(asked).toHaveLength(2)
  expect(asked.every(list => list.replyStates === undefined && list.direction === 'inbound')).toBe(true)
  expect(page.retrieval.direction).toBe('all')
  expect(page.coverage).toMatchObject({ returned_count: 2, has_more: true, matched_total: 99, upper_bound: true, predicate_exhausted: false, continuation: { cursor: { id: '2' } } })
  const next = await replyStatePage({ ...input, cursor: page.coverage.continuation.cursor }, read)
  expect(next.messages.map(message => message.message_id)).toEqual(['3'])
  expect(next.coverage).toMatchObject({ has_more: false, matched_total: 1, predicate_exhausted: true, negative_claims_allowed: true, continuation: { cursor: null } })
  expect(next.coverage).not.toHaveProperty('upper_bound')
})

it('gives no upper number where the mailbox was not counted to its end', async () => {
  const page = await replyStatePage(input, mailbox(Array<State>(5000).fill(open), 2000).read)
  expect(page.coverage).toMatchObject({ has_more: true, matched_total: 4, lower_bound: true })
})

it('leaves every other list as it is', async () => {
  const { read, asked } = mailbox([open, done])
  for (const other of [{ ...input, replyStates: undefined }, { ...input, participants: [] }]) {
    await replyStatePage(other, read)
    expect(asked.at(-1)).toBe(other)
  }
  await replyStatePage({ ...input, replyStates: ['not_applicable'] }, read)
  expect(asked.at(-1)!.direction).toBeUndefined()
})
