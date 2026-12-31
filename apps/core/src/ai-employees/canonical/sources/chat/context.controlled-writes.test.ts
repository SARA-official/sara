import { describe, expect, it } from 'vitest'
import { resolveToolBrokerControlledWriteProposalReadiness } from './context'

function readiness(
  overrides: Partial<Parameters<typeof resolveToolBrokerControlledWriteProposalReadiness>[0]> = {}
) {
  return resolveToolBrokerControlledWriteProposalReadiness({
    enabled: true,
    connectionWriteAccessEnabled: true,
    schemaReady: true,
    connectorReadsReady: true,
    harnessReady: true,
    ...overrides,
  })
}

describe('Canonical agent runtime controlled-write proposal readiness', () => {
  it('requires the platform switch and explicit connection write access', () => {
    expect(readiness({ enabled: false })).toBe(false)
    expect(readiness({ connectionWriteAccessEnabled: false })).toBe(false)
  })

  it('fails closed unless the durable schema, semantic reads, and harness are all ready', () => {
    expect(readiness({ schemaReady: false })).toBe(false)
    expect(readiness({ connectorReadsReady: false })).toBe(false)
    expect(readiness({ harnessReady: false })).toBe(false)
  })

  it('becomes ready only when every rollout and runtime condition is satisfied', () => {
    expect(readiness()).toBe(true)
  })
})
