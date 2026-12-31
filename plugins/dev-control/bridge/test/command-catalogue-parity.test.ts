import { describe, expect, it } from 'vitest'

// `@sara/plugin-contracts` is the public contract this bridge mirror is kept in step with. Test
// files are not bundled (only `src/**` is, by `build-bundle.mjs`), and the plugin-platform boundary
// gate (`scripts/plugin-platform/boundary.mjs`, `isProductionSource`) skips every check but the
// runner-internal-import one for `.test.ts` files, so this import carries none of the weight that
// keeps `src/command-catalogue.ts` from importing it. In this worktree `@sara/*` resolves through a
// symlinked `node_modules` back to the shared checkout at `/srv/sara/sara`; that is the known trap
// where a workspace package's HEAD can differ from this branch's. It does not apply here: this test
// only reads `@sara/plugin-contracts`, never writes it, and the shared checkout was confirmed clean
// and at the same commit as `origin/dev` before this test was written.
import {
  authoriseCommand as contractAuthoriseCommand,
  defineCommandCatalogue as contractDefineCommandCatalogue,
} from '@sara/plugin-contracts'

import {
  authoriseCommand as bridgeAuthoriseCommand,
  bridgeCommandCatalogue,
  defineCommandCatalogue as bridgeDefineCommandCatalogue,
} from '../src/command-catalogue.js'

const NOW = Date.parse('2026-09-08T12:00:00.000Z')
const MINUTE = 60_000

// The exact definition object the bridge dispatches with today, not a re-typed copy of it. Feeding
// the same object into both engines means a divergence in these cases can only come from the engine
// logic (`authoriseCommand`'s check order and outcomes), which is the one thing this file exists to
// pin -- not from the two sides quietly drifting on what "adapter.probe" is allowed to mean.
const probeDefinition = bridgeCommandCatalogue.definitions.get('adapter.probe')
if (probeDefinition === undefined) throw new Error('fixture assumption broken: no adapter.probe')

const bridgeCatalogue = bridgeDefineCommandCatalogue([probeDefinition])
const contractCatalogue = contractDefineCommandCatalogue([probeDefinition])

const CAPABILITY = probeDefinition.requiredCapability

interface Case {
  readonly name: string
  readonly commandType: string
  readonly payload: unknown
  readonly issuedAtMs: number
  readonly expiresAtMs: number
  readonly grantedCapabilities: readonly string[]
  readonly nowMs: number
}

// The table the coordinator asked for: one case per refusal reason plus the accepted probe. Each is
// run through both engines below and must decide identically -- not just the same `outcome`, but the
// same refusal `reason` and `detail` text, since a caller may act on either.
const cases: readonly Case[] = [
  {
    name: 'unknown command type',
    commandType: 'session.start',
    payload: { engine: 'codex' },
    issuedAtMs: NOW,
    expiresAtMs: NOW + MINUTE,
    grantedCapabilities: [CAPABILITY],
    nowMs: NOW,
  },
  {
    name: 'missing capability',
    commandType: 'adapter.probe',
    payload: { engine: 'codex' },
    issuedAtMs: NOW,
    expiresAtMs: NOW + MINUTE,
    grantedCapabilities: [],
    nowMs: NOW,
  },
  {
    name: 'malformed payload',
    commandType: 'adapter.probe',
    payload: { engine: 'not-an-engine' },
    issuedAtMs: NOW,
    expiresAtMs: NOW + MINUTE,
    grantedCapabilities: [CAPABILITY],
    nowMs: NOW,
  },
  {
    name: 'lifetime too long',
    commandType: 'adapter.probe',
    payload: { engine: 'codex' },
    issuedAtMs: NOW,
    expiresAtMs: NOW + 6 * MINUTE,
    grantedCapabilities: [CAPABILITY],
    nowMs: NOW,
  },
  {
    name: 'expired (now past the signed window)',
    commandType: 'adapter.probe',
    payload: { engine: 'codex' },
    issuedAtMs: NOW,
    expiresAtMs: NOW + MINUTE,
    grantedCapabilities: [CAPABILITY],
    nowMs: NOW + 2 * MINUTE,
  },
  {
    name: 'accepted probe',
    commandType: 'adapter.probe',
    payload: { engine: 'claude_code' },
    issuedAtMs: NOW,
    expiresAtMs: NOW + MINUTE,
    grantedCapabilities: [CAPABILITY],
    nowMs: NOW,
  },
]

describe('command-catalogue.ts stays in parity with @sara/plugin-contracts typed-commands', () => {
  it.each(cases.map((c) => [c.name, c] as const))('%s', (_name, testCase) => {
    const bridgeResult = bridgeAuthoriseCommand({ catalogue: bridgeCatalogue, ...testCase })
    const contractResult = contractAuthoriseCommand({ catalogue: contractCatalogue, ...testCase })

    // `definition` is the same object on both sides by construction (see `probeDefinition` above),
    // so a structural `toEqual` would pass even if the engines disagreed everywhere else that
    // matters. Compare the decision fields explicitly instead.
    if (bridgeResult.outcome === 'authorised') {
      expect(contractResult.outcome).toBe('authorised')
    } else {
      expect(contractResult).toEqual({
        outcome: 'refused',
        reason: bridgeResult.reason,
        detail: bridgeResult.detail,
      })
    }
  })

  it('agrees on every case name the coordinator asked for', () => {
    expect(cases.map((c) => c.name)).toEqual([
      'unknown command type',
      'missing capability',
      'malformed payload',
      'lifetime too long',
      'expired (now past the signed window)',
      'accepted probe',
    ])
  })
})
