import { expect, it } from 'vitest'

import en from '../../../../messages/en/chat.json'
import { localizedStarters } from './initial-starters'

it('says Core\'s fixed questions in the language of the reader and leaves every other text alone', () => {
  const t = (key: string) => key.split('.').reduce<any>((node, part) => node[part], en) as string
  const own = { id: '3', text: 'Wie steht es um „Angebot“?', reason_kind: 'overdue_task' }
  expect(localizedStarters([
    { id: '1', text: 'Was steht heute an?', reason_kind: 'daytime', text_key: 'today' },
    { id: '2', text: 'Neue Frage?', reason_kind: 'daytime', text_key: 'unknown' }, own,
  ], t).map(starter => starter.text)).toEqual(['What is on today?', 'Neue Frage?', own.text])
})
