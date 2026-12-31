import { expect, it } from 'vitest'
import { DATA_CHANGE_CHAT_CONTRACT, DATA_CHANGE_EXECUTE_DESCRIPTION } from './chat'

it('names records in the data.change contract by what the chat shows, and drops nothing else', () => {
  expect(DATA_CHANGE_CHAT_CONTRACT).toContain('the number of its heading with the brackets, e.g. "[12]"')
  expect(DATA_CHANGE_CHAT_CONTRACT).toContain('every field ending in _id and source_ref take such a number too')
  // The chat shows no handle. A word for one would send the model looking for it.
  expect(DATA_CHANGE_CHAT_CONTRACT).not.toMatch(/handle/i)
  expect(DATA_CHANGE_CHAT_CONTRACT.length).toBeGreaterThan(DATA_CHANGE_EXECUTE_DESCRIPTION.length - 200)
})

it('says beside each field what it needs, once', () => {
  expect(DATA_CHANGE_CHAT_CONTRACT).toContain('role_title only together with company_id or company_record.')
  expect(DATA_CHANGE_CHAT_CONTRACT).toContain('which fields were saved and which were not. No read is needed to check it.')
  // 5110 before. Every chat that writes reads it.
  expect(DATA_CHANGE_CHAT_CONTRACT.length).toBeLessThan(4800)
})
