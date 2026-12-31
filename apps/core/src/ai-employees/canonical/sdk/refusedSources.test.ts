import { expect, it } from 'vitest'
import { directReadEvidence, refusedIds, withoutRefusedEntries } from './readEvidence'
import { withoutRefusedSources } from './refusedSources'

const uuid = (n: number) => `11111111-2222-4333-8444-${String(n).padStart(12, '0')}`
const file = (n: number, mail?: number, title = `File number ${n} of the shared folder`) => ({ ref: 'asset:' + uuid(n), title,
  parent_mails: mail ? [{ ref: 'email_message:' + uuid(mail), subject: `Subject of the closed mail number ${mail}` }] : [] })
const page = (records: ReturnType<typeof file>[], extra: object = {}) => ({ broker_run_id: uuid(900), result: { records,
  provenance: { source_refs: refs(records) }, coverage: { completeness: 'complete_for_request', returned_count: records.length, has_more: false },
  read_adapter_meta: { query_shape: 'document.enumeration', source_refs: refs(records), limitations: ['Kept.'], document_scope: { warnings: ['Bleibt.'] },
    coverage: { status: 'complete', returned_count: records.length, negative_claims_allowed: true, predicate_exhausted: true, complete_for_request: true } }, ...extra } })
const refs = (records: ReturnType<typeof file>[]) => records.flatMap(row => [row.ref, ...row.parent_mails.map(mail => mail.ref)])
const refused = (...n: number[]) => Object.assign(new Error('SDK_SOURCE_NOT_AUTHORIZED'), { sources: new Set(n.map(id => 'email_message:' + uuid(id))) })
const read = (value: unknown) => (value as ReturnType<typeof page>).result

it('leaves out the file of a closed mail, whole, delivers the other files and says how many are missing', () => {
  const result = withoutRefusedEntries(refused(70), page([file(1), file(2, 70), file(3, 71)]))
  expect(read(result).records.map(row => row.ref)).toEqual([1, 3].map(n => 'asset:' + uuid(n)))
  expect(JSON.stringify(result)).not.toMatch(new RegExp(`${uuid(70)}|${uuid(2)}|number 70|number 2 `))
  expect(read(result).provenance.source_refs).toEqual(refs([file(1), file(3, 71)]))
  expect(read(result).coverage).toMatchObject({ returned_count: 2, completeness: 'bounded', negative_claims_allowed: false })
  expect(read(result).read_adapter_meta).toMatchObject({ coverage: { returned_count: 2, complete_for_request: false, negative_claims_allowed: false },
    limitations: ['Kept.', '1 entry of this page left out: the source check does not allow it. Name the number if completeness matters.'],
    document_scope: { warnings: ['Bleibt.', 'Ein Eintrag dieser Seite fehlt: Die Rechteprüfung lässt ihn nicht zu.'] } })
  expect(directReadEvidence(JSON.stringify(result))!.sourceRefs).not.toContain('email_message:' + uuid(70))
  expect([...refusedIds(refused(70))!]).toEqual([uuid(70)])
})

it('counts the missing files on the part of a longer read they came from', () => {
  const part = (record_count: number) => ({ record_count, coverage: { returned_count: record_count } })
  const result = withoutRefusedEntries(refused(70), page([file(1), file(2, 70), file(3)], { page_metadata: [part(2), part(1)] }))
  expect(read(result)).toMatchObject({ page_metadata: [{ record_count: 1, coverage: { returned_count: 1 } }, part(1)] })
})

it('shows nothing when no record is left, or when something of the closed one stands beside the records', () => {
  expect(() => withoutRefusedEntries(refused(70), page([file(2, 70)]))).toThrow('SDK_SOURCE_NOT_AUTHORIZED')
  const overview = { summary: 'About the Subject of the closed mail number 70.' }
  expect(withoutRefusedSources(page([file(1), file(2, 70)], overview), new Set(['email_message:' + uuid(70)]))).toBeUndefined()
  expect(withoutRefusedSources(page([file(1), file(2, 70)], { also: uuid(70) }), new Set(['email_message:' + uuid(70)]))).toBeUndefined()
})

it('keeps a refusal without names whole', () => {
  expect(() => withoutRefusedEntries(new Error('SDK_SOURCE_NOT_AUTHORIZED'), page([file(1), file(2)]))).toThrow('SDK_SOURCE_NOT_AUTHORIZED')
})
