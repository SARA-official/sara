import { expect, it } from 'vitest'
import { formWords, wordFormCandidates } from './emailSearchTerms'

it('offers the forms that differ by an ending from the word', () => {
  for (const [word, form] of [['cartons', 'carton'], ['invoices', 'invoice'], ['boxes', 'box'], ['deliveries', 'delivery'], ['delivery', 'deliveries'],
    ['shipped', 'ship'], ['Rechnungen', 'rechnung'], ['Verträge', 'vertrag'], ['Häuser', 'haus'], ['Bilder', 'bild'], ['Kunden', 'kunde']])
    expect(wordFormCandidates(word!), word).toContain(form)
})

it('takes no ending that belongs to the word, and none that makes another common word', () => {
  for (const [word, other] of [['Maler', 'mal'], ['Maler', 'malen'], ['Bäcker', 'back'], ['Sender', 'send'], ['Listen', 'list'], ['note', 'not'],
    ['cares', 'car'], ['Kinder', 'kind'], ['Daten', 'date']])
    expect(wordFormCandidates(word!), `${word} ${other}`).not.toContain(other)
})

it('leaves short words, numbers, addresses and terms with a meaning of their own as they are written', () => {
  for (const word of ['Tag', 'box', '2027s', 'mara@example.invalid', 'E-Mails']) expect(wordFormCandidates(word), word).toEqual([])
  for (const term of ['"two cartons"', 'mara@example.invalid', 'cartons or boxes', 'cartons -boxes']) expect(formWords(term), term).toEqual([])
  expect(formWords('offene Rechnungen &')).toEqual(['offene', 'Rechnungen'])
})
