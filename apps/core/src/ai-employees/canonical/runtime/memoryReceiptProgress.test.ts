import { describe, expect, it } from 'vitest'
import { chatMemoryReceiptProgress } from './memoryReceiptProgress'

describe('queued chat memory receipt progress', () => {
  it('surfaces the exact canonical receipt after a queued save', () => {
    const receipt = 'Gemerkt: TEST statement · Fakt · Quelle: Owner · Gespeichert am 19.12.2026, 23:00'
    expect(chatMemoryReceiptProgress(JSON.stringify({ status: 'activated', canonical_receipt: receipt,
      entries: [{ action: 'stored', activated: true, unit_id: 'unit-1' }] }), false)).toEqual({
      label: receipt, detail: receipt, phase: 'completed', status: 'complete',
    })
  })

  it.each([
    ['rejected entry', { entries: [{ action: 'rejected', error_code: 'POLICY_DENIED', message: 'The save was refused.' }] }, false],
    ['unconfirmed entry', { entries: [{ action: 'unconfirmed', error_code: 'KNOWLEDGE_WRITE_OUTCOME_UNVERIFIED' }] }, true],
    ['failed result', { status: 'error', error_code: 'EXECUTION_ERROR', message: 'The save failed.' }, true],
  ])('keeps a failed queued save visible (%s)', (_name, parsed, failed) => {
    const progress = chatMemoryReceiptProgress(JSON.stringify(parsed), failed)
    expect(progress).toMatchObject({ phase: 'errored', status: 'error' })
    expect(progress?.detail.length).toBeGreaterThan(0)
    expect(progress?.error?.length).toBeGreaterThan(0)
  })
})

describe('claim versus write', () => {
  it('never presents an activated write without its canonical receipt as saved', () => {
    expect(chatMemoryReceiptProgress(JSON.stringify({
      status: 'activated', entries: [{ action: 'stored', activated: true, unit_id: 'unit-1' }],
    }), false)).toBeNull()
    expect(chatMemoryReceiptProgress(JSON.stringify({ status: 'activated', canonical_receipt: '   ' }), false)).toBeNull()
    expect(chatMemoryReceiptProgress(JSON.stringify({
      status: 'activated', canonical_receipt: 'Saved: no.' ,
    }), true)).toMatchObject({ phase: 'errored', status: 'error' })
  })
})
