import { describe, expect, it } from 'vitest'
import type { IndexVerdict } from './EmailIndexClassifier'
import {
  applyMachineMailJudgment, decideMachineMailWithoutJudgment, isCertainPayment, keepSettledMachineMail, machineMailReason,
} from './MachineMailRule'

const answer = (kind: IndexVerdict['kind'], confidence: number) => ({ kind, confidence, model: 'jev-1.14.0' })
const stages = { machineReason: 'bulk_band' as const, decision: null, facts: { bulk_band: true } }
const noise = { admission: 'noise', reason: 'bulk_band', stage: 1 }

describe('machine mail rule', () => {
  it('names a machine sender, and nothing for mail of a person', () => {
    expect(machineMailReason({ bulkBand: true, automatic: true })).toBe('bulk_band')
    expect(machineMailReason({ bulkBand: false, automatic: true })).toBe('automatic_without_human_message')
    expect(machineMailReason({ bulkBand: false, automatic: false })).toBeNull()
  })

  it('decides without a judgment only for a distribution list or mail that may not be judged', () => {
    expect(decideMachineMailWithoutJudgment('bulk_band', { distributionList: true, judgmentAllowed: true })).toEqual(noise)
    expect(decideMachineMailWithoutJudgment('bulk_band', { distributionList: false, judgmentAllowed: false })).toEqual(noise)
    expect(decideMachineMailWithoutJudgment('bulk_band', {})).toEqual(noise)
    expect(decideMachineMailWithoutJudgment('bulk_band', { distributionList: false, judgmentAllowed: true })).toBeNull()
    expect(decideMachineMailWithoutJudgment(null, { distributionList: true })).toBeNull()
  })

  it('admits machine mail only as a certain payment', () => {
    const payment = answer('payment_or_invoice', 0.6)
    expect(isCertainPayment(payment)).toBe(true)
    expect(applyMachineMailJudgment(stages, payment)).toEqual({ stages, judgment: payment })
    for (const other of [answer('payment_or_invoice', 0.59), answer('vendor_pitch', 0.9), answer('newsletter_marketing', 0.4),
      answer('customer_inquiry', 0.9), answer('scam_phishing', 1)]) {
      expect(applyMachineMailJudgment(stages, other)).toEqual({
        stages: { ...stages, decision: noise, facts: { bulk_band: true, machine_judgment: other } }, judgment: null,
      })
    }
  })

  it('leaves the answer for mail of a person alone', () => {
    const person = { ...stages, machineReason: null }, pitch = answer('vendor_pitch', 0.9)
    expect(applyMachineMailJudgment(person, pitch)).toEqual({ stages: person, judgment: pitch })
  })

  it('keeps the settled verdict of already judged machine mail on every recalculation', () => {
    expect(keepSettledMachineMail(stages, { admission: 'noise', judgment: null }).decision).toEqual(noise)
    expect(keepSettledMachineMail(stages, { admission: 'noise', judgment: answer('automated', 0.9) }).decision).toBeNull()
    expect(keepSettledMachineMail(stages, { admission: null, judgment: null }).decision).toBeNull()
    expect(keepSettledMachineMail(stages, undefined).decision).toBeNull()
  })
})
