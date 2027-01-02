import { describe, expect, it } from 'vitest'
import { admitReplyFields } from './replyFields'
import { chatMessageCreateExecutionSchema } from '../tools/schemas'
import { answerServerNotes } from '../../../services/chat/chatSemanticMessages'

const focus = { subject: 'Progress', latest_report_or_proposal: null, question: null, options: [], status: 'done' }
const choices = [{ label: 'First', value: 'Take the first.' }, { label: 'Second', value: 'Take the second.' }]
const text = 'Die fertige Antwort.'
// The writer refuses a whole reply for this internal text.
const receipt = '[Already delivered in message 7549139b-3e0d-4266-91ba-d63d94e42ba1; the full Details appear separately in this conversation.]'

describe('fields beside a finished reply', () => {
  it('passes valid fields unchanged', () => {
    const fields = { details: 'Not opened: one mail.', focus, response_choices: choices, response_language: 'de', sources: [1, 'Title'] }
    expect(admitReplyFields(text, fields)).toEqual({ content: text, dropped: [], fields: { language: 'de', details: fields.details,
      responseChoices: choices, focus, sources: [1, 'Title'], onboardingWebsiteDeclined: false } })
    // The envelope the provider sometimes wraps around the options is no error.
    expect(admitReplyFields(text, { response_choices: { choices } }).fields.responseChoices).toEqual(choices)
  })

  it('sends the answer unchanged when a field that the chat no longer shows comes along', () => {
    const { content, dropped, fields } = admitReplyFields(text, { content: text, status_message: 'Ich schreibe die Antwort.',
      presentation_fact_mentions: [{ job_id: 'x', counts: 7 }], reasoning_content: 'x', used_snippets: [1] })
    expect([content, dropped]).toEqual([text, []])
    expect(Object.values(fields).filter(Boolean)).toEqual([])
  })

  it.each([
    ['focus', { ...focus, task: null }], ['focus', { ...focus, sources: [{ as_of: null }] }], ['focus', 'Progress'],
    ['response_language', 'd'], ['response_language', 7], ['details', 7], ['details', receipt], ['details', [receipt]], ['sources', { other: 'x' }],
  ])('leaves out an unusable %s and keeps the answer', (field, value) => {
    const { content, dropped, fields } = admitReplyFields(text, { [field]: value })
    expect([content, dropped]).toEqual([text, [field]])
    expect(Object.values(fields).filter(Boolean)).toEqual([])
  })

  it('never loses the limits written in details of the wrong shape, or a single source', () => {
    expect(admitReplyFields(text, { details: ['Not opened: one mail.', { limit: 'Calendar unread.' }] }).fields.details)
      .toBe('Not opened: one mail.\nCalendar unread.')
    expect(admitReplyFields(text, { sources: 3 }).fields.sources).toEqual([3])
    expect(admitReplyFields(text, { sources: { ref: 'x' } }).fields.sources).toEqual([{ ref: 'x' }])
    // The binding tells the reader that a source could not be linked. It must see even an ambiguous one.
    const sources = [1, { ref: 'x', reference: 'y' }, 'Title']
    expect(admitReplyFields(text, { sources })).toMatchObject({ dropped: [], fields: { sources } })
  })

  it.each([
    ['too many', Array.from({ length: 21 }, (_, i) => ({ label: 'Option ' + (i + 1), value: 'v' })), '21. Option 21'],
    ['one without a value', [choices[0], { label: 'Second' }], '2. Second'],
    ['plain strings', ['First', 'Second'], '2. Second'],
    ['an extra key', [{ ...choices[0], id: 'a' }], '1. First'],
  ])('says that the buttons are missing and lists every option: %s', (_, value, last) => {
    const { content, dropped, fields } = admitReplyFields(text, { response_choices: value })
    // The answer stays as she wrote it. The sentence about the buttons stands beside it.
    expect(content).toBe(text)
    const [beside] = answerServerNotes({ missing_choices: JSON.stringify(fields.missingChoices) }, 'de')
    expect(beside).toMatch(/^Die Auswahlknöpfe zu dieser Antwort fehlen/)
    expect(beside!.split('\n').at(-1)).toBe(last)
    expect([dropped, fields.responseChoices]).toEqual([['response_choices'], undefined])
  })

  const [a, b] = choices as [typeof choices[number], typeof choices[number]]
  const both = ['First', 'Second']
  it.each<[string, unknown, string[]]>([
    ['wrapped as options', { options: [a, b] }, both],
    ['wrapped with another field', { choices: [a, b], allow_other: true }, both],
    ['wrapped under a heading', { label: 'Which one?', options: [a, b] }, both],
    ['wrapped texts under a heading', { title: 'Which one?', options: both }, both],
    ['wrapped as value', { value: [a, b] }, both],
    ['wrapped object as value', { value: { a: 'First', b: 'Second' } }, both],
    ['beside a list', { choices: [a], other: b }, both],
    ['a text beside a list', { question: 'Which one?', type: 'single', choices: [a], other: 'Second' }, both],
    ['one list inside another', [[a, b]], both],
    ['one option without a list', a, ['First']],
    ['JSON text', JSON.stringify([a, b]), both],
    ['wrapped JSON text', JSON.stringify({ choices: [a, b] }), both],
    ['JSON text of each option', [JSON.stringify(a), JSON.stringify(b)], both],
    ['lines', '- First\n- Second', both],
    ['numbered dates stay whole', '1. Jänner\n2. Jänner', ['1. Jänner', '2. Jänner']],
    ['keyed texts', { yes: 'First', no: 'Second' }, both],
    ['keyed objects and texts', { yes: a, no: 'Second' }, both],
    ['numbers', [1, 2], ['1', '2']],
    ['number labels', [{ label: 1, value: 2 }, { label: 3, value: 4 }], ['1', '3']],
    ['only values', [{ value: 'First' }, { value: 'Second' }], both],
    ['another name for the label', [{ value: 'x', text: 'First' }, { title: 'Second', id: '7' }], both],
    ['an empty label', [{ label: '', value: 'First' }, b], both],
    ['an extra list', [{ ...a, tags: ['x'] }, b], both],
    ['a label with an answer beside options', { label: 'Which one?', value: 'x', options: [a, b] }, ['Which one?', ...both]],
    ['an extra object', [{ label: 'First', meta: { rank: 1 } }, b], both],
    ['an extra list without a value', [{ label: 'First', tags: ['x'] }, b], ['First', 'x', 'Second']],
    ['several lines in one option', [{ label: 'First\n2. Wrong', id: 'a' }, 'Second\npart'], ['First 2. Wrong', 'Second part']],
    ['equal labels', [{ label: 'Yes', value: 'Delete A', id: 1 }, { label: 'Yes', value: 'Delete B' }], ['Yes: Delete A', 'Yes: Delete B']],
    ['equal labels with objects', [{ label: 'Yes', value: { id: 'A' } }, { label: 'Yes', value: { id: 'B' } }], ['Yes: A', 'Yes: B']],
  ])('lists every option of another shape: %s', (_, value, expected) => {
    const { content, dropped, fields } = admitReplyFields(text, { response_choices: value })
    expect(content).toBe(text)
    expect(fields.missingChoices).toEqual(expected)
    expect(dropped).toEqual(['response_choices'])
  })

  it('names a choice of which nothing readable is left, in the language of the answer', () => {
    expect(admitReplyFields(text, { response_choices: [] })).toMatchObject({ content: text, fields: { missingChoices: [] } })
    expect(admitReplyFields(text, { response_choices: [{}] }).fields.missingChoices).toEqual([])
    expect(answerServerNotes({ missing_choices: '[]' }, 'de')[0]).toContain('eine Auswahl, die wegen eines Fehlers fehlt')
    expect(answerServerNotes({ missing_choices: '[]' }, 'en')[0]).toContain('a choice that is missing')
  })

  it('hands on only what the writer accepts', () => {
    const id = '3de90da0-6c66-46c9-8087-ed16859d11e2'
    const { content, fields } = admitReplyFields(text, { details: 7, focus: [], response_choices: 'a', response_language: '', sources: true })
    expect(chatMessageCreateExecutionSchema.safeParse({ content, details: fields.details, focus: fields.focus, response_choices: fields.responseChoices,
      response_language: fields.language, sources: fields.sources, missing_choices: fields.missingChoices, thread_id: id, agent_session_id: id, agent_session_run_id: id }).success).toBe(true)
  })
})
