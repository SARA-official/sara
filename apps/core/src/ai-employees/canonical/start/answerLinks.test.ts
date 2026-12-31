import { expect, it } from 'vitest'
import { createCitationChoices } from '../session/knowledgeCitations'
import { linkedRecords, linksAsSigns } from './answerLinks'

const id = (n: number) => '70000000-0000-4000-8000-' + String(n).padStart(12, '0')

it('shows a link of an earlier answer under a sign that opens the record and links it again', () => {
  const answer = `The note [[1] Harbour](/notes?note=${id(1)}) belongs to [Ada](/contacts/${id(2)}), see [the plan](https://example.invalid/${id(3)}) and [this chat](/chat?conversation=${id(4)}).`
  const refs = ['task:' + id(9), 'person:' + id(2), ...linkedRecords([answer, null])]
  expect(refs.slice(2)).toEqual(['note:' + id(1), 'contact:' + id(2)])
  const shown = linksAsSigns(answer, refs), choices = createCitationChoices(null, refs)
  expect(shown).toBe(`The note [[1] Harbour](Note_1) belongs to [Ada](Person_1), see [the plan](https://example.invalid/${id(3)}) and [this chat](/chat?conversation=${id(4)}).`)
  expect(choices.href('Note_1')).toBe('/notes?note=' + id(1))
  expect(choices.resolve({ record_ref: 'Note_1' })).toEqual({ record_ref: 'note:' + id(1) })
  expect(choices.resolve({ record_ref: 'Person 1' })).toEqual({ record_ref: 'person:' + id(2) })
})
