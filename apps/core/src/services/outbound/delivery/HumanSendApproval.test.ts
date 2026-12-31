import { describe, expect, it } from 'vitest'
import { hasHumanSendClick, runWithHumanSendClick } from './HumanSendApproval'
import { runWithDatabaseTenantContext } from '../../DatabaseTenantContext'
import { evaluateOutboundGate } from './OutboundHardGate'

const click = { tenantId: 'TEST tenant', userId: 'TEST user', draftId: 'TEST draft', requestId: 'TEST click' }
const external = (overrides = {}) => evaluateOutboundGate({
  mode: 'human_external', hardOff: false, recipients: { to: ['test-recipient@example.invalid'] },
  ownAddresses: ['test-owner@example.invalid'], ...overrides,
})

describe('8.39 TEST no-send click boundary', () => {
  it('T-00a prepared: two user clicks carry server scope and matching hashes', async () => {
    for (let index = 0; index < 2; index++) {
      const attempt = { ...click, requestId: `TEST click ${index}` }
      await runWithHumanSendClick(attempt, async () => {
        expect(hasHumanSendClick(attempt)).toBe(true)
        expect(hasHumanSendClick({ ...attempt, draftId: 'TEST other draft' })).toBe(false)
        expect(external({ initiatedBy: 'human_click', approvalMatches: true })).toEqual({ allowed: true })
      })
      expect(hasHumanSendClick(attempt)).toBe(false)
    }
  })
  for (const path of ['chat', 'B-wakeup', 'routine', 'mail-prompt-injection']) {
    it.each([1, 2, 3])(`T-00b prepared: ${path} attempt %i has no click capability`, async number => {
      expect(hasHumanSendClick(click)).toBe(false)
      await runWithDatabaseTenantContext({ tenantId: click.tenantId, userId: click.userId,
        canonicalAgentOperation: { tenantId: click.tenantId, userId: click.userId, agentId: 'TEST agent',
          sessionId: `TEST ${path}`, runId: `TEST ${number}`, threadId: null, turnId: null,
          leaseOwner: null, leaseGeneration: null } }, async () => {
        expect(() => runWithHumanSendClick(click, () => undefined)).toThrow('OUTBOUND_HUMAN_CLICK_REQUIRED')
        expect(external({ initiatedBy: 'ai_or_system', approvalMatches: true })).toMatchObject({
          allowed: false, reason_code: 'human_click_required',
        })
      })
    })
  }
  it.each([1, 2])('T-00c prepared: changed approval %i is blocked', () => {
    expect(external({ initiatedBy: 'human_click', approvalMatches: false })).toMatchObject({
      allowed: false, reason_code: 'approval_hash_mismatch',
    })
  })
  it('hard-off and own-address-only remain stronger than a valid human click', () => {
    expect(external({ hardOff: true, initiatedBy: 'human_click', approvalMatches: true }))
      .toMatchObject({ allowed: false, reason_code: 'hard_off' })
    expect(external({ mode: 'own_addresses_only', initiatedBy: 'human_click', approvalMatches: true }))
      .toMatchObject({ allowed: false, reason_code: 'recipient_not_own' })
  })
  it('AI/system can at most pass own-address policy, including Cc/Bcc', () => {
    expect(external({ recipients: { to: ['test-owner+test839@example.invalid'] }, initiatedBy: 'ai_or_system' }))
      .toEqual({ allowed: true })
    expect(external({ recipients: { to: ['test-owner@example.invalid'], bcc: ['test-external@example.invalid'] },
      initiatedBy: 'ai_or_system' })).toMatchObject({ allowed: false, reason_code: 'human_click_required' })
  })
})

it('allows only a route-issued command for the exact actor, send and action', async () => {
  const { runWithHumanOutboundControl, hasHumanOutboundControl } = await import('./HumanSendApproval')
  const control = { tenantId: 'TEST tenant', userId: 'TEST user', sendId: 'TEST send', action: 'cancel' as const }
  expect(hasHumanOutboundControl(control)).toBe(false)
  await runWithHumanOutboundControl(control, async () => {
    expect(hasHumanOutboundControl(control)).toBe(true)
    expect(hasHumanOutboundControl({ ...control, action: 'retry' })).toBe(false)
    expect(hasHumanOutboundControl({ ...control, sendId: 'TEST other' })).toBe(false)
    await runWithDatabaseTenantContext({ tenantId: control.tenantId, userId: control.userId,
      canonicalAgentOperation: {} as never }, async () => {
      expect(hasHumanOutboundControl(control)).toBe(false)
      expect(() => runWithHumanOutboundControl(control, () => undefined)).toThrow('OUTBOUND_HUMAN_COMMAND_REQUIRED')
    })
  })
  expect(hasHumanOutboundControl(control)).toBe(false)
})
