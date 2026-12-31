import { afterEach, describe, expect, it } from 'vitest'
import { evaluateOutboundGate, outboundMailHardOff, type OutboundGateMode } from './OutboundHardGate'
const evaluate = (mode: OutboundGateMode | null, to: unknown = ['sara.test_user+test123@gmail.com'], cc: unknown = [], bcc: unknown = []) =>
  evaluateOutboundGate({ mode, hardOff: false, recipients: { to, cc, bcc }, ownAddresses: ['sara.test_user@gmail.com', 'erika.muster@example.invalid'] })
describe('last outbound mail gate', () => {
  it('off and hard-off block even normal and own recipients', () => {
    expect(evaluate('off')).toMatchObject({ allowed: false, reason_code: 'mode_off' })
    expect(evaluateOutboundGate({ mode: 'normal', hardOff: true, recipients: { to: ['sara.test_user@gmail.com'] }, ownAddresses: [] })).toMatchObject({ allowed: false, reason_code: 'hard_off' })
  })
  it.each(['SARA.TEST_USER+test123@GMAIL.COM', 'saratest_user@googlemail.com', 's.a.r.a.t.e.s.t._.u.s.e.r@gmail.com', 'erika.muster+test123@example.invalid'])(
    'admits only normalized own address %s', email => expect(evaluate('own_addresses_only', [{ email }])).toEqual({ allowed: true }))
  it.each(['1sara.test_user@outlook.com', 'x@example.invalid', 'eri.ka@example.invalid'])(
    'does not widen own domain or Gmail aliases to %s', email => expect(evaluate('own_addresses_only', [email])).toMatchObject({ allowed: false, reason_code: 'recipient_not_own', offending: [email] }))
  it.each(['to', 'cc', 'bcc'] as const)('checks every %s recipient', field => {
    const recipients = { to: ['sara.test_user@gmail.com'], cc: [] as string[], bcc: [] as string[] }
    recipients[field].push('x@example.invalid')
    expect(evaluateOutboundGate({ mode: 'own_addresses_only', hardOff: false, recipients, ownAddresses: ['sara.test_user@gmail.com'] })).toMatchObject({ allowed: false, offending: ['x@example.invalid'] })
  })
  it('fails closed on empty, malformed, unreadable mode and own account state', () => {
    expect(evaluate('normal', [])).toMatchObject({ allowed: false, reason_code: 'no_recipients' })
    expect(evaluate('normal', ['not-an-address'])).toMatchObject({ allowed: false })
    expect(evaluate('normal', ['sara.test_user@gmail.com'], 'x@example.invalid')).toMatchObject({ allowed: false })
    expect(evaluate(null)).toMatchObject({ allowed: false, reason_code: 'state_unreadable' })
    expect(evaluateOutboundGate({ mode: 'own_addresses_only', hardOff: false, recipients: { to: ['sara.test_user@gmail.com'] }, ownAddresses: null })).toMatchObject({ allowed: false, reason_code: 'state_unreadable' })
    expect(evaluateOutboundGate({ mode: 'own_addresses_only', hardOff: false, recipients: { to: ['sara.test_user@gmail.com'] }, ownAddresses: [] })).toMatchObject({ allowed: false })
  })
  it('normal also requires a click for external delivery', () => {
    expect(evaluate('normal', ['x@example.invalid'])).toMatchObject({ allowed: false, reason_code: 'human_click_required' })
    expect(evaluateOutboundGate({ mode: 'normal', hardOff: false, recipients: { to: ['x@example.invalid'] },
      ownAddresses: [], initiatedBy: 'human_click', approvalMatches: true })).toEqual({ allowed: true })
  })
  const original = process.env.OUTBOUND_MAIL_HARD_OFF
  afterEach(() => { if (original === undefined) delete process.env.OUTBOUND_MAIL_HARD_OFF; else process.env.OUTBOUND_MAIL_HARD_OFF = original })
  it('reads hard-off directly and freshly from the host environment', () => {
    process.env.OUTBOUND_MAIL_HARD_OFF = 'true'; expect(outboundMailHardOff()).toBe(true)
    process.env.OUTBOUND_MAIL_HARD_OFF = 'false'; expect(outboundMailHardOff()).toBe(false)
  })
})
