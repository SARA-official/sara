import { describe, expect, it } from 'vitest'
import { deliveredMailKey, resumedMailNotes, resumeMailOrder } from './EmailReadCursor'

const mails = (...ids: string[]) => ids.map(id => ({ ref: `email_message:${id}` }))
const keys = (...ids: string[]) => new Set(mails(...ids).map(deliveredMailKey))
const order = (items: ReturnType<typeof mails>, delivered: Set<string>) => {
  const { items: rows, ...rest } = resumeMailOrder(items, row => row, delivered, 'revision')
  return { ids: rows.map(row => row.ref.slice('email_message:'.length)).join(''), ...rest }
}

describe('F203: a mail list that changed between two pages', () => {
  it('continues behind the delivered mails and names what is new before them and what is gone', () => {
    expect(order(mails('n', 'a', 'c', 'd', 'e'), keys('a', 'b', 'c'))).toMatchObject({ ids: 'acnde', shown: 2, ahead: 1, gone: 1 })
    expect(resumedMailNotes({ ahead: 1, gone: 1 })).toEqual([
      'New or changed since the earlier page: 1 matching mail ranks before mails already shown. It comes first here.',
      '1 mail shown earlier no longer matches or can no longer be read.'])
  })
  it('changes neither order nor wording when only later mails were added', () => {
    const resumed = order(mails('a', 'b', 'c', 'd', 'x'), keys('a', 'b'))
    expect(resumed).toMatchObject({ ids: 'abcdx', shown: 2, ahead: 0, gone: 0 })
    expect(resumedMailNotes(resumed)).toEqual([])
    expect(resumed.revision).toMatch(/^[a-f0-9]{64}$/)
    expect(resumed.revision).not.toBe('revision')
  })
  it('keeps two workstreams of one mail apart', () => {
    const [mail] = mails('a')
    expect(deliveredMailKey({ ...mail, workstream: { ref: 'communication_workstream:1' } }))
      .not.toBe(deliveredMailKey({ ...mail, workstream: { ref: 'communication_workstream:2' } }))
  })
})
