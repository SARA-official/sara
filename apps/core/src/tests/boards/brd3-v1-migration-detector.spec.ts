import { describe, expect, it } from 'vitest'

import {
  BRD3_MIGRATION_CONTRACT_CHECKS,
  buildBrd3MigrationSources,
  readBrd3MigrationTexts,
  runBrd3ContractCheck,
  type Brd3FileId,
  type Brd3MigrationSources,
} from './brd3-v1-migration-contract'
import { BRD3_MIGRATION_MUTATIONS } from './brd3-v1-migration-mutations'

/**
 * The static half of the BRD3 gate evidence, negative pole.
 *
 * Each mutation breaks the committed migration text in one deliberate way and names the contract
 * checks that must speak. A check that stays silent against its own break is not evidence, and a
 * green run of the positive suite alone cannot tell a repaired migration from a broken detector.
 *
 * The mutations are applied in memory. Nothing on disk is modified.
 */

function applyMutation(mutation: (typeof BRD3_MIGRATION_MUTATIONS)[number]): Brd3MigrationSources {
  const texts = readBrd3MigrationTexts()

  const fileId = mutation.target as Brd3FileId
  const original = texts[fileId]
  const occurrences = original.split(mutation.find).length - 1
  if (mutation.all === true) {
    expect(occurrences, `mutation ${mutation.id} matched nothing in ${fileId}`).toBeGreaterThan(0)
  } else {
    expect(occurrences, `mutation ${mutation.id} must match ${fileId} exactly once`).toBe(1)
  }
  const mutated = original.split(mutation.find).join(mutation.replace)
  expect(mutated, `mutation ${mutation.id} changed nothing`).not.toBe(original)
  return buildBrd3MigrationSources({ ...texts, [fileId]: mutated })
}

describe('the BRD3 static contract suite can fail', () => {
  for (const mutation of BRD3_MIGRATION_MUTATIONS) {
    it(`${mutation.id}: ${mutation.describe}`, () => {
      const mutated = applyMutation(mutation)
      for (const expectation of mutation.expect) {
        const result = runBrd3ContractCheck(expectation.check, mutated)
        expect(
          result.ok,
          `${expectation.check} stayed silent against the ${mutation.id} mutation`
        ).toBe(false)
        if (!result.ok) {
          expect(result.message).toContain(expectation.message)
        }
      }
    })
  }

  it('exercises every check in the registry, so an unprovable assertion is a failure', () => {
    const exercised = new Set(
      BRD3_MIGRATION_MUTATIONS.flatMap((mutation) =>
        mutation.expect.map((expectation) => expectation.check)
      )
    )
    const unexercised = BRD3_MIGRATION_CONTRACT_CHECKS.map((entry) => entry.id).filter(
      (id) => !exercised.has(id)
    )
    expect(unexercised, 'these checks have never been shown to be able to fail').toEqual([])
  })

  it('names only checks that exist', () => {
    const known = new Set(BRD3_MIGRATION_CONTRACT_CHECKS.map((entry) => entry.id))
    for (const mutation of BRD3_MIGRATION_MUTATIONS) {
      for (const expectation of mutation.expect) {
        expect(known.has(expectation.check), `unknown check ${expectation.check}`).toBe(true)
      }
    }
  })
})
