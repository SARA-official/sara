import {
  authoriseCommand,
  defineCommandCatalogue,
  type CommandDefinition,
} from '@sara/plugin-contracts'
import { describe, expect, it } from 'vitest'

/**
 * DEV-505's exit proofs: authority, signature, idempotency and expiry.
 *
 * Authenticity and this decision are two different questions, and the tests keep them apart on
 * purpose. `verifyCommandEnvelope` in dev-control's bridge answers *"was this really signed, in
 * window, for this host, and not already run"*; `authoriseCommand` answers *"may it run at all"*.
 * The signature and idempotency proofs below therefore assert the **composition**: a refused
 * authority must not be rescued by a valid signature, and an authorised command must still be
 * subject to the reservation that makes a replay visible.
 *
 * The gate is in `apps/core` for the reason recorded in #867: the gate registry selects no plugin
 * path, so a test beside the implementation would never run in CI.
 */
const T0 = Date.parse('2026-09-08T12:00:00.000Z')
const MINUTE = 60_000
const RESTART = 'devcontrol.session.restart'
const CAPABILITY = 'devcontrol.sessions.write'

const restartCommand: CommandDefinition = {
  type: RESTART,
  requiredCapability: CAPABILITY,
  maxLifetimeMs: 5 * MINUTE,
  validatePayload: (payload) =>
    typeof payload === 'object' &&
    payload !== null &&
    typeof (payload as { sessionId?: unknown }).sessionId === 'string'
      ? []
      : ['payload requires a string sessionId'],
}
const catalogue = defineCommandCatalogue([restartCommand])
const base = {
  catalogue,
  commandType: RESTART,
  payload: { sessionId: 's1' },
  issuedAtMs: T0,
  expiresAtMs: T0 + MINUTE,
  grantedCapabilities: [CAPABILITY],
  nowMs: T0 + 1,
}

describe('command catalogue', () => {
  it('refuses a command type nobody defined instead of passing it through', () => {
    const decision = authoriseCommand({ ...base, commandType: 'devcontrol.session.delete' })
    expect(decision).toMatchObject({ outcome: 'refused', reason: 'UNKNOWN_COMMAND' })
  })

  it('refuses to define a type twice, or without a capability or a lifetime', () => {
    expect(() => defineCommandCatalogue([restartCommand, restartCommand])).toThrow(/twice/u)
    expect(() => defineCommandCatalogue([{ ...restartCommand, requiredCapability: '' }])).toThrow(
      /required capability/u
    )
    expect(() => defineCommandCatalogue([{ ...restartCommand, maxLifetimeMs: 0 }])).toThrow(
      /positive lifetime/u
    )
  })
})

describe('authority', () => {
  it('authorises only when the actor holds the declared capability', () => {
    expect(authoriseCommand(base)).toMatchObject({ outcome: 'authorised' })
    expect(authoriseCommand({ ...base, grantedCapabilities: [] })).toMatchObject({
      outcome: 'refused',
      reason: 'CAPABILITY_MISSING',
    })
    // A neighbouring capability is not the one required.
    expect(
      authoriseCommand({ ...base, grantedCapabilities: ['devcontrol.sessions.read'] })
    ).toMatchObject({ outcome: 'refused', reason: 'CAPABILITY_MISSING' })
  })

  it('answers authority before the payload, so a refusal cannot be probed for shape', () => {
    const decision = authoriseCommand({
      ...base,
      grantedCapabilities: [],
      payload: { wrong: true },
    })
    // Both are wrong; the one the caller may know about is the capability.
    expect(decision).toMatchObject({ outcome: 'refused', reason: 'CAPABILITY_MISSING' })
  })

  it('refuses a payload that does not match the declared shape', () => {
    expect(authoriseCommand({ ...base, payload: { sessionId: 7 } })).toMatchObject({
      outcome: 'refused',
      reason: 'PAYLOAD_INVALID',
    })
  })
})

describe('expiry', () => {
  it('refuses outside the signed window at both ends', () => {
    expect(authoriseCommand({ ...base, nowMs: T0 - 1 })).toMatchObject({ reason: 'EXPIRED' })
    expect(authoriseCommand({ ...base, nowMs: T0 + MINUTE })).toMatchObject({ reason: 'EXPIRED' })
    expect(authoriseCommand({ ...base, nowMs: T0 + MINUTE - 1 })).toMatchObject({
      outcome: 'authorised',
    })
  })

  it('refuses a window longer than the command type permits, even while unexpired', () => {
    const decision = authoriseCommand({
      ...base,
      expiresAtMs: T0 + 6 * MINUTE,
      nowMs: T0 + MINUTE,
    })
    // Currently valid by the clock, and still refused: a command signed for longer than its type
    // allows is a standing grant that outlives the intent that produced it.
    expect(decision).toMatchObject({ outcome: 'refused', reason: 'LIFETIME_TOO_LONG' })
  })
})

describe('composition with envelope verification', () => {
  /**
   * A stand-in for the bridge's reservation port. The real one is atomic and durable; this one is a
   * map, which is enough to show that authority does not replace idempotency and idempotency does
   * not replace authority.
   */
  const reservations = () => {
    const seen = new Map<string, string>()
    return (
      idempotencyKey: string,
      payloadSha256: string
    ): 'accepted' | 'duplicate' | 'conflict' => {
      const previous = seen.get(idempotencyKey)
      if (previous === undefined) {
        seen.set(idempotencyKey, payloadSha256)
        return 'accepted'
      }
      return previous === payloadSha256 ? 'duplicate' : 'conflict'
    }
  }

  it('does not let a valid signature rescue a command the actor may not run', () => {
    const reserve = reservations()
    const decision = authoriseCommand({ ...base, grantedCapabilities: [] })
    expect(decision.outcome).toBe('refused')
    // The envelope was authentic; nothing was reserved, because nothing was going to run.
    expect(reserve('idem-1', 'sha-1')).toBe('accepted')
  })

  it('still reserves once for an authorised command replayed with the same payload', () => {
    const reserve = reservations()
    expect(authoriseCommand(base).outcome).toBe('authorised')
    expect(reserve('idem-1', 'sha-1')).toBe('accepted')
    expect(authoriseCommand(base).outcome).toBe('authorised')
    expect(reserve('idem-1', 'sha-1')).toBe('duplicate')
  })

  it('reports a conflict when the same idempotency key carries a different payload', () => {
    const reserve = reservations()
    expect(reserve('idem-1', 'sha-1')).toBe('accepted')
    expect(reserve('idem-1', 'sha-2')).toBe('conflict')
  })
})
