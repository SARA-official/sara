import { describe, expect, it } from 'vitest'
import type { ChatRankedMessage } from './ChatReadPages'
import { chatPassage, chatTopicConversations, chatTopicReading, COUNTED_ANSWERS } from './chatTopicPage'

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

describe('the reading order of a search', () => {
  const meaning = Array.from({ length: 6 }, (_, index) => ({ ...match('m' + index, 'meaning' + index, true), word_score: null }))
  // Of two words Mara holds both in two messages, Inez one, Kenji both in an answer that is closed, Noel both in the user's own.
  const ranked = [...meaning, match('mara', 'mara-1', true), match('inez', 'inez-1', true), match('mara', 'mara-2'), match('kenji', 'kenji-1', true), match('noel', 'noel-1')]
  const words = new Map([['mara-1', [true, false]], ['inez-1', [true, false]], ['mara-2', [false, true]], ['kenji-1', [true, true]], ['noel-1', [true, true]]])
  const ids = (hits: { row: ChatRankedMessage }[]) => hits.map(({ row }) => row.id)

  it('keeps the first page of the ranking, then names every conversation with all words and no closed one', async () => {
    const { asked, check } = checker(new Set(['kenji-1']))
    const read = await chatTopicReading(ranked, { count: 4, withheld: check, words })
    expect(ids(read.page)).toEqual(['m0', 'm1', 'm2', 'm3'])
    expect(ids(read.named)).toEqual(['mara', 'noel'])
    expect([...read.complete]).toEqual(['mara', 'noel'])
    // The closed one is in no number: ten conversations matched, nine may be read.
    expect(read).toMatchObject({ total: 9, hidden: 1 })
    expect(new Set(asked).size).toBe(asked.length)
    expect(asked).toContain('kenji-1')
    // Conversations behind the page that were found by meaning alone are not asked about.
    expect(asked).not.toContain('meaning4')
  })

  it('goes on with the further conversations that hold the words, then with the others in their order', async () => {
    const delivered = new Set(['m0', 'm1', 'm2', 'm3', 'mara'])
    const read = await chatTopicReading(ranked, { count: 4, skip: id => delivered.has(id), withheld: checker(new Set(['kenji-1'])).check, words })
    expect(ids(read.page)).toEqual(['noel', 'm4', 'm5', 'inez'])
    expect(read).toMatchObject({ named: [], skipped: 5, ahead: 0, total: 9 })
  })

  it('calls a group counted only where one check holds all its answers, and still names further conversations', async () => {
    const many = [...Array.from({ length: COUNTED_ANSWERS + 60 }, (_, index) => match('own' + index, 'o' + index, true)),
      ...Array.from({ length: 20 }, (_, index) => match('test' + index, 'x' + index, true))]
    const { asked, check } = checker(new Set(['o3']))
    const read = await chatTopicReading(many, { count: 5, withheld: check, later: id => id.startsWith('test') })
    expect(read.counted).toEqual({ own: false, later: false })
    // The page and the conversations its lines can hold, never the whole word.
    expect(asked.length).toBeLessThanOrEqual(45)
    expect(read.named.length).toBeGreaterThanOrEqual(30)
    expect(ids(read.named)).not.toContain('own3')
    // Next to own conversations the others are neither checked nor counted, alone they are.
    const few = checker(new Set()), both = await chatTopicReading(many.slice(-40), { count: 5, withheld: few.check, later: id => id.startsWith('test') })
    expect(both).toMatchObject({ counted: { own: true, later: false } })
    expect(few.asked.filter(id => id.startsWith('x'))).toEqual([])
    const alone = await chatTopicReading(many.slice(-20), { count: 5, withheld: checker(new Set()).check, later: id => id.startsWith('test') })
    expect(alone).toMatchObject({ counted: { own: true, later: true } })
    expect(alone.complete.size).toBe(20)
  })

  it('counts every word match where the searched terms are alternatives', async () => {
    const read = await chatTopicReading(ranked, { count: 4, withheld: checker(new Set()).check })
    expect(ids(read.named)).toEqual(['mara', 'inez', 'kenji', 'noel'])
  })
})

describe('the passage of a hit', () => {
  const content = 'Zuerst steht etwas anderes da. '.repeat(20) + 'Inez übernimmt das Lektorat der Website. ' + 'Danach folgt noch Text. '.repeat(20)

  it('stands around the searched words, between words, and ignores accents', () => {
    const { start, text } = chatPassage(content, ['lektorat', 'website'], null, 100)
    expect(text).toContain('Lektorat der Website')
    expect(text.length).toBeLessThanOrEqual(100)
    expect(content[start - 1]).toBe(' ')
    expect(content[start + text.length] ?? ' ').toBe(' ')
    expect(chatPassage(content, ['ubernimmt'], null, 100).text).toContain('übernimmt')
    expect(chatPassage('Die Lektorats-Seite.', ['lektorat'], null, 100)).toEqual({ start: 0, text: 'Die Lektorats-Seite.' })
  })

  it('starts between words also where only the meaning matched', () => {
    expect(chatPassage(content, [], 'uerst steht', 100).text.startsWith('steht etwas')).toBe(true)
  })
})
