import { describe, expect, it } from 'vitest'
import type { ChatRankedMessage } from './ChatReadPages'
import { chatTopicConversations } from './chatTopicPage'

const match = (thread: string, message: string, answer = false): ChatRankedMessage => ({ id: thread, message_id: message, review_answer: answer,
  transcript_revision: '1', message_created_at: '2026-12-29T18:00:00Z', word_score: 1, semantic_score: null, generation: null, ranking_score: 1, matching_chunk: null })
/** What a check of the whole ranking gives: the best visible match of every conversation, in the order of the ranking. */
const whole = (ranked: ChatRankedMessage[], closed: ReadonlySet<string>) =>
  [...new Map(ranked.filter(row => !closed.has(row.message_id)).reverse().map(row => [row.id, row.message_id]))]
    .sort(([, a], [, b]) => ranked.findIndex(row => row.message_id === a) - ranked.findIndex(row => row.message_id === b))
const checker = (closed: ReadonlySet<string>) => {
  const asked: string[] = []
  return { asked, check: async (ids: string[]) => { asked.push(...ids); return new Set(ids.filter(id => closed.has(id))) } }
}

describe('the conversations of one page', () => {
  it('checks the answers of the page only, not of the whole ranking', async () => {
    const ranked = Array.from({ length: 350 }, (_, index) => match('t' + index, 'm' + index, true))
    const { asked, check } = checker(new Set())
    const result = await chatTopicConversations(ranked, 10, check)
    expect(result.page.map(({ row }) => row.id)).toEqual(ranked.slice(0, 10).map(row => row.id))
    expect(asked).toEqual(ranked.slice(0, 10).map(row => row.message_id))
    expect(result).toMatchObject({ behind: 340, hidden: 0 })
  })

  it('does not check everything above the last match of a conversation whose better matches are withheld', async () => {
    const ranked = [match('fallen', 'closed', true), ...Array.from({ length: 900 }, (_, index) => match('t' + index, 'm' + index, true)), match('fallen', 'last')]
    const { asked, check } = checker(new Set(['closed']))
    const result = await chatTopicConversations(ranked, 10, check)
    expect(result.page.map(({ row }) => row.id)).toEqual(ranked.slice(1, 11).map(row => row.id))
    expect(asked).toEqual(ranked.slice(0, 11).map(row => row.message_id))
    expect(result).toMatchObject({ hidden: 1, behind: 891 })
  })

  it('grows the next check past a long withheld run even with only one place left', async () => {
    const ranked = Array.from({ length: 3161 }, (_, index) => match('t' + index, 'm' + index, true))
    const closed = new Set(ranked.slice(24, 1024).map(row => row.message_id))
    let steps = 0
    const result = await chatTopicConversations(ranked, 25, async ids => {
      steps++
      return new Set(ids.filter(id => closed.has(id)))
    })
    expect(result.page.map(hit => hit.row)).toEqual([...ranked.slice(0, 24), ranked[1024]])
    expect(steps).toBe(11)
  })

  it('needs few steps when most answers are withheld', async () => {
    const ranked = Array.from({ length: 900 }, (_, index) => match('t' + index, 'm' + index, true))
    let steps = 0
    const result = await chatTopicConversations(ranked, 10, async ids => { steps++; return new Set(ids.filter(id => Number(id.slice(1)) < 500)) })
    expect(result.page.map(({ row }) => row.id)).toEqual(ranked.slice(500, 510).map(row => row.id))
    expect(steps).toBe(5)
  })

  it('gives the order of a full check, also when the best match of a conversation is withheld', async () => {
    let seed = 7
    const random = (below: number) => (seed = seed * 48271 % 2147483647) % below
    for (let round = 0; round < 200; round++) {
      const ranked = Array.from({ length: 1 + random(40) }, (_, index) => match('t' + random(12), 'm' + index, random(3) > 0))
      const closed = new Set(ranked.filter(row => row.review_answer && random(2)).map(row => row.message_id))
      const expected = whole(ranked, closed), until = 1 + random(6)
      const { check } = checker(closed)
      const result = await chatTopicConversations(ranked, until, check)
      expect(result.page.map(({ row }) => [row.id, row.message_id])).toEqual(expected.slice(0, until))
      for (const { row, refs } of result.page)
        expect(refs).toEqual(ranked.filter(other => other.id === row.id && !closed.has(other.message_id)).map(other => 'chat_message:' + other.message_id))
      // Nothing that could still be shown is passed over in silence.
      expect(result.behind).toBeGreaterThanOrEqual(expected.length - result.page.length)
    }
  })

  it('asks for no check when only messages of the user match, and leaves out what was delivered', async () => {
    const { asked, check } = checker(new Set())
    const result = await chatTopicConversations([match('a', '1'), match('b', '2'), match('a', '3'), match('c', '4')], 5, check, id => id === 'b')
    expect(asked).toEqual([])
    expect(result.page.map(({ row, refs }) => [row.id, refs])).toEqual([['a', ['chat_message:1', 'chat_message:3']], ['c', ['chat_message:4']]])
    expect(result).toMatchObject({ skipped: 1, lastSkipped: 1, behind: 0 })
  })
})
