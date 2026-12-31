import { expect, it } from 'vitest'
import type { PriorItem } from '../start/previousEvidenceMarkdown'
import { priorReplySources } from './priorReplySources'
import { bindKnowledgeCitations } from './knowledgeCitations'

const mail: PriorItem = { title: 'Recent correspondence', value: 'A visible sender message.', partial: true,
  asOf: '2026-12-23T22:37:29.404Z', mail: { jobs: 255, inactive: 1, unsynced: 5, complete: true } }
const passage = 'The fourth retry recovered the original source.'
const unit: PriorItem = { title: 'Development record · 2026-12-01 12:22:59 Vienna', value: 'ja heute. ' + passage,
  partial: true, asOf: '2026-12-01T11:22:59.000Z' }
function context(...items: PriorItem[]) {
  return { items, sources: items.map((item, index) => {
    const kind = item.mail ? 'email_message' : 'atomic_unit'
    const id = kind + ':' + index
    return { title: item.title, entity_id: id, evidence_ids: [id], entity_type: kind, kind,
      as_of: item.asOf, read_receipt: item.mail ? 'checked' : undefined,
      purpose: 'result' as const, tool: 'workspace_read' as const }
  }) }
}
const measured = '**Postfach gemessen 23.12.2026 23:37:29 Wien, 255 offene Index-Jobs**, 1 inaktives Postfach, 5 ohne bestätigte Synchronisierung.'
const prior = context(mail, unit)
it('selects only the previously measured mail by a complete local time and matching count', () => {
  const titles = priorReplySources(measured, prior)
  expect(titles).toEqual([mail.title])
  expect(bindKnowledgeCitations(titles!, prior.sources)).toEqual([{ ref: 'email_message:0' }])
  expect(priorReplySources('2026-12-23 23:37:29 Vienna, 255 pending index jobs.', prior)).toEqual(titles)
})
it.each([measured.replace('23:37:29','23:37'), measured.replace('255','256'), measured.replace('1 inaktiv','2 inaktiv'),
  measured.replace('5 ohne','4 ohne'), measured.replace('23.12.2026 ',''), measured.replace('255','nicht 255'),
  measured.replace('255','1.255'), measured + ' 256 offene Index-Jobs.', '23.12.2026 23:37:29 Wien. 255 offene Index-Jobs.',
  '255 offene Index-Jobs', 'A personal assessment without any citations.'])('does not infer from %s', text => {
  expect(priorReplySources(text, prior)).toBeUndefined()
})
it('keeps only explicit titles or quotes, without creating an association from a shared timestamp', () => {
  expect(priorReplySources('Quelle: ' + unit.title, prior)).toEqual([unit.title])
  expect(priorReplySources('Quelle: ' + unit.title.replace('Development record', 'Agent report'), prior)).toBeUndefined()
  expect(priorReplySources('„' + passage + '“', prior)).toEqual([unit.title])
  expect(priorReplySources('> „' + passage + '"', prior)).toEqual([unit.title])
  expect(priorReplySources('> ' + passage + '\n' + measured, prior)?.sort()).toEqual([unit.title,mail.title].sort())
  expect(priorReplySources('Quelle: ' + mail.title + '\n' + measured.replace('255','256'), prior)).toBeUndefined()
})
it.each(['„ja“', '„heute“', '> heute', '> ourth retry', '> fourth retr', '> „ja"', '„heute.“', '„fourth retry“', passage, '> ' + passage + ' Changed.'])(
  'does not promote a word, paraphrase or unquoted text: %s', text => expect(priorReplySources(text, prior)).toBeUndefined())
it('does not guess between candidates or use withdrawn originals', () => {
  expect(priorReplySources(measured, context(mail,{...mail, title: 'Another mail'}))).toBeUndefined()
  expect(priorReplySources('> ' + passage, context(unit,{...unit, title: 'Another record'}))).toBeUndefined()
  expect(priorReplySources(measured, context(unit))).toBeUndefined()
  expect(priorReplySources(measured, null)).toBeUndefined()
  expect(priorReplySources('> ' + passage, context({ ...unit, title: mail.title }, mail))).toBeUndefined()
  const missing = context(mail)
  missing.sources[0]!.evidence_ids = []
  expect(priorReplySources(measured, missing)).toBeUndefined()
})
