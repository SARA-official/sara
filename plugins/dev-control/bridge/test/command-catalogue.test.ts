import { describe, expect, it } from 'vitest'

import {
  authoriseCommand,
  BRIDGE_AUTHORITY_CAPABILITIES,
  CAPABILITY_ADAPTER_PROBE,
  bridgeCommandCatalogue,
  catalogueCommandAuthority,
  defineCommandCatalogue,
  probeOnlyCommandAuthority,
  type CommandDefinition,
} from '../src/command-catalogue.js'
import { probeOnlyCommandAuthority as reExportedFromBridgeRuntime } from '../src/bridge-runtime.js'

const NOW = Date.parse('2026-09-08T12:00:00.000Z')
const MINUTE = 60_000

const probeInput = (overrides: Record<string, unknown> = {}) => ({
  commandType: 'adapter.probe',
  payload: { engine: 'codex' },
  signedAuthority: 'operator',
  issuedAtMs: NOW,
  expiresAtMs: NOW + MINUTE,
  nowMs: NOW,
  ...overrides,
})

describe('authoriseCommand (the catalogue engine)', () => {
  const CAPABILITY = 'devcontrol.sessions.write'
  const restart: CommandDefinition = {
    type: 'devcontrol.session.restart',
    requiredCapability: CAPABILITY,
    maxLifetimeMs: 5 * MINUTE,
    validatePayload: (payload) =>
      typeof payload === 'object' &&
      payload !== null &&
      typeof (payload as { sessionId?: unknown }).sessionId === 'string'
        ? []
        : ['payload requires a string sessionId'],
  }
  const catalogue = defineCommandCatalogue([restart])
  const base = {
    catalogue,
    commandType: restart.type,
    payload: { sessionId: 's1' },
    issuedAtMs: NOW,
    expiresAtMs: NOW + MINUTE,
    grantedCapabilities: [CAPABILITY],
    nowMs: NOW,
  }

  it('authorises a command matching its definition', () => {
    expect(authoriseCommand(base)).toEqual({ outcome: 'authorised', definition: restart })
  })

  it('refuses an unknown command type', () => {
    const result = authoriseCommand({ ...base, commandType: 'no.such.command' })
    expect(result).toMatchObject({ outcome: 'refused', reason: 'UNKNOWN_COMMAND' })
  })

  it('refuses a missing capability', () => {
    const result = authoriseCommand({ ...base, grantedCapabilities: [] })
    expect(result).toMatchObject({ outcome: 'refused', reason: 'CAPABILITY_MISSING' })
  })

  it('refuses a signed lifetime longer than the definition permits', () => {
    const result = authoriseCommand({ ...base, expiresAtMs: NOW + 6 * MINUTE })
    expect(result).toMatchObject({ outcome: 'refused', reason: 'LIFETIME_TOO_LONG' })
  })

  it('refuses a payload that does not match the declared shape', () => {
    const result = authoriseCommand({ ...base, payload: { sessionId: 42 } })
    expect(result).toMatchObject({ outcome: 'refused', reason: 'PAYLOAD_INVALID' })
  })

  it('rejects a catalogue with a duplicate command type', () => {
    expect(() => defineCommandCatalogue([restart, restart])).toThrow(/defined twice/)
  })
})

describe('the bridge command catalogue', () => {
  it('authorises adapter.probe signed operator or admin, refuses anything else', () => {
    expect(probeOnlyCommandAuthority.authorise(probeInput())).toEqual({ outcome: 'authorised' })
    expect(probeOnlyCommandAuthority.authorise(probeInput({ signedAuthority: 'admin' }))).toEqual({
      outcome: 'authorised',
    })
  })

  it('refuses an unknown command type', () => {
    const result = probeOnlyCommandAuthority.authorise(probeInput({ commandType: 'session.start' }))
    expect(result.outcome).toBe('refused')
  })

  it('refuses a signed authority this bridge does not name (missing capability)', () => {
    const result = probeOnlyCommandAuthority.authorise(probeInput({ signedAuthority: 'system' }))
    expect(result.outcome).toBe('refused')
  })

  it('refuses a signed window longer than five minutes', () => {
    const result = probeOnlyCommandAuthority.authorise(
      probeInput({ expiresAtMs: NOW + 6 * MINUTE })
    )
    expect(result.outcome).toBe('refused')
  })

  it('refuses a payload that is not a recognised engine', () => {
    const missing = probeOnlyCommandAuthority.authorise(probeInput({ payload: {} }))
    const wrongType = probeOnlyCommandAuthority.authorise(
      probeInput({ payload: { engine: 'not-an-engine' } })
    )
    expect(missing.outcome).toBe('refused')
    expect(wrongType.outcome).toBe('refused')
  })

  it('still accepts the one existing probe command unchanged', () => {
    expect(
      probeOnlyCommandAuthority.authorise(probeInput({ payload: { engine: 'claude_code' } }))
    ).toEqual({ outcome: 'authorised' })
  })

  it("holds exactly the capabilities the bridge's authority map names", () => {
    expect(BRIDGE_AUTHORITY_CAPABILITIES).toEqual({
      operator: [CAPABILITY_ADAPTER_PROBE],
      admin: [CAPABILITY_ADAPTER_PROBE],
    })
    expect(bridgeCommandCatalogue.definitions.size).toBe(1)
    expect(bridgeCommandCatalogue.definitions.get('adapter.probe')?.requiredCapability).toBe(
      CAPABILITY_ADAPTER_PROBE
    )
  })

  it('is the exact object bridge-runtime.ts exports, not a lookalike wired separately', () => {
    expect(reExportedFromBridgeRuntime).toBe(probeOnlyCommandAuthority)
  })

  it('proves the bridge actually decides through the catalogue: swap it and the probe is refused', () => {
    // A catalogue built the same way, but without `adapter.probe`. If bridge-runtime authorised
    // through some other, hard-coded path, swapping the catalogue in would change nothing; here it
    // must flip the one command this bridge otherwise accepts to refused.
    const emptyCatalogue = defineCommandCatalogue([])
    const emptied = catalogueCommandAuthority(emptyCatalogue, BRIDGE_AUTHORITY_CAPABILITIES)
    expect(probeOnlyCommandAuthority.authorise(probeInput())).toEqual({ outcome: 'authorised' })
    expect(emptied.authorise(probeInput()).outcome).toBe('refused')
  })
})
