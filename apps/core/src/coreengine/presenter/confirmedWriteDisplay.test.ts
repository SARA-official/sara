import { describe, expect, test } from 'vitest'
import { addConfirmedWriteDisplay, confirmedWriteDisplay, writeDisplayNames } from './confirmedWriteDisplay'
import { sanitizeAssistantPresentationText } from './sanitizeAssistantOutput'

const task = 'b48b1f96-135b-4034-aec9-80f151f409b8'
const hat = '13d1a3ff-ca73-4645-a0dd-3e8a9417b954'
const other = '11111111-1111-4111-8111-111111111111'
const receipt = {
  outcome: 'executed', what: 'task', id: task, status: 'updated', transition: 'updated',
  state_after: { status: 'active', hat_id: hat },
  display_labels: writeDisplayNames('Aufgabe von Fabian', 'CEO nordwerk'),
  execution_provenance: { principal: { id: other } },
}

describe('confirmed write display', () => {
  test('labels only an exactly confirmed custom record reference', () => {
    const display = confirmedWriteDisplay(addConfirmedWriteDisplay({ outcome: 'executed',
      what: 'custom_entity_record', id: task, status: 'updated', state_after: 'updated',
      display_labels: writeDisplayNames('TEST Lead') }), 'de')!
    expect(display.identifierLabels).toEqual({ [`custom_entity_record:${task}`]: 'TEST Lead' })
    const source = `custom_entity_record:${task}; custom_entity_record:${other}; ${task}`
    expect(sanitizeAssistantPresentationText(source, { language: 'de', confirmedWrite: display }).responseText)
      .toBe(`TEST Lead; custom_entity_record:${other}; ${task}`)
  })

  test('adds human labels without changing technical receipt or business text', () => {
    const before = structuredClone(receipt)
    const enriched = addConfirmedWriteDisplay(receipt)
    const { display_labels: ignored, ...rest } = enriched
    const { display_labels: oldLabels, ...expected } = before
    expect(rest).toEqual(expected)
    expect(receipt).toEqual(before)
    expect(enriched.display_labels).toMatchObject({ de: {
      name: 'Aufgabe von Fabian', hat_name: 'CEO nordwerk', status: 'geändert',
      state: 'aktiv', transition: 'geändert', operation: 'Datenänderung',
    } })
  })

  test('replaces only confirmed typed references, confirmed Hat and operation', () => {
    const confirmedWrite = confirmedWriteDisplay(addConfirmedWriteDisplay(receipt), 'de')!
    const source = `Geändert mit data.change: task:${task}; Hat ${hat}. Unbekannt task:${other}; ${task}.`
    const result = sanitizeAssistantPresentationText(source, { language: 'de', confirmedWrite }).responseText
    expect(result).toBe(`Geändert mit Datenänderung: Aufgabe von Fabian; Hat CEO nordwerk. Unbekannt task:${other}; ${task}.`)
    expect(sanitizeAssistantPresentationText(source, { language: 'de' }).responseText).toBe(source)
  })

  test('preserves the existing quote, backtick, URL and heading protections', () => {
    const confirmedWrite = confirmedWriteDisplay(addConfirmedWriteDisplay(receipt), 'de')!
    const source = `„task:${task} data.change active updated“\n\`hat:${hat}\`\nhttps://example.com/task:${task}\n# data.change task:${task}`
    expect(sanitizeAssistantPresentationText(source, { language: 'de', confirmedWrite }).responseText).toBe(source.replace(`hat:${hat}`, 'CEO nordwerk'))
  })

  test('handles the confirmed operation in compound prose and preserves literal source names', () => {
    const confirmedWrite = confirmedWriteDisplay(addConfirmedWriteDisplay(receipt), 'de')!
    const source = `Ein data.change-Schritt.\nDateiname: data.change\nUnbestätigt task:${hat}; https://example.com/data.change`
    expect(sanitizeAssistantPresentationText(source, { language: 'de', confirmedWrite }).responseText)
      .toBe(`Ein Datenänderung-Schritt.\nDateiname: data.change\nUnbestätigt task:${hat}; https://example.com/data.change`)
  })

  test('localizes a confirmed operation at sentence end, preserving source literals and other operation names', () => {
    const confirmedWrite = confirmedWriteDisplay(addConfirmedWriteDisplay(receipt), 'de')!
    const source = 'Ausgeführt über data.change. Danach data.change... Weiter.\n„data.change.“\n`data.change.`\nDateiname: data.change.json\nhttps://example.com/data.change.\ndata.change.next data.change/path other.data.change'
    expect(sanitizeAssistantPresentationText(source,{language:'de',confirmedWrite}).responseText)
      .toBe(source.replace('über data.change.','über Datenänderung.').replace('Danach data.change...','Danach Datenänderung...'))
    expect(sanitizeAssistantPresentationText(source,{language:'de'}).responseText).toBe(source)
  })

  test('labels the confirmed receipt state field without changing quoted data, code or source paths', () => {
    const confirmedWrite = confirmedWriteDisplay(addConfirmedWriteDisplay(receipt), 'de')!
    const source = 'Rückmeldung: state_after description = „TEST Beschreibung“.\n„state_after“\n`state_after`\nDateiname: state_after.json\nhttps://example.com/state_after\nreceipt.state_after state_after/next state_after_extra'
    expect(sanitizeAssistantPresentationText(source, { language: 'de', confirmedWrite }).responseText)
      .toBe(source.replace('Rückmeldung: state_after', 'Rückmeldung: Zustand danach'))
    expect(sanitizeAssistantPresentationText(source, { language: 'en', confirmedWrite }).responseText)
      .toBe(source.replace('Rückmeldung: state_after', 'Rückmeldung: state after'))
    expect(sanitizeAssistantPresentationText(source, { language: 'de' }).responseText).toBe(source)
  })

  test.each(['rejected', 'prepared', 'not_offered', 'unknown'])('does not bind %s receipts', outcome => {
    const denied = { ...receipt, outcome }
    expect(addConfirmedWriteDisplay(denied)).toBe(denied)
    expect(confirmedWriteDisplay(denied)).toBeNull()
  })

  test('error status and error code cannot bind despite a success-shaped outcome', () => {
    expect(confirmedWriteDisplay({ ...receipt, status: 'error' })).toBeNull()
    expect(confirmedWriteDisplay({ ...receipt, error_code: 'denied' })).toBeNull()
  })

  test('no-effect stays no-effect in both technical fields and human labels', () => {
    const enriched = addConfirmedWriteDisplay({ ...receipt, outcome: 'executed_no_effect', transition: null })
    expect(enriched).toMatchObject({ outcome: 'executed_no_effect', transition: null,
      display_labels: { de: { status: 'ohne Wirkung', transition: 'ohne Änderung' } } })
  })
})
