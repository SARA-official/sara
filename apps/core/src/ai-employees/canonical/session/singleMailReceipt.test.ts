import { expect, it } from 'vitest'
import { singleMailReceipt } from './singleMailReceipt'

const ref = 'email_message:11111111-2222-4333-8444-555555555555'
function response(refs: string[], allowed = refs) {
  return { tool: 'mail_latest', status: 'success', result: JSON.stringify({ result: {
    records: refs.map(ref => ({ ref, subject: 'Subject', from_name: 'Contact' })),
    provenance: { source_refs: allowed },
  } }) }
}
it('binds a single verified latest mail without model bookkeeping', () => {
  expect(singleMailReceipt([response([ref])], true)).toEqual([{ ref }])
})
it('never selects a mail from mixed, denied, ambiguous or unverified reads', () => {
  const one = response([ref])
  expect(singleMailReceipt([one], false)).toBeUndefined()
  expect(singleMailReceipt([one, one], true)).toBeUndefined()
  expect(singleMailReceipt([{ ...one, tool: 'workspace_read' }], true)).toBeUndefined()
  expect(singleMailReceipt([{ ...one, status: 'error' }], true)).toBeUndefined()
  expect(singleMailReceipt([response([ref], [])], true)).toBeUndefined()
  expect(singleMailReceipt([response([ref, ref + '1'])], true)).toBeUndefined()
})
