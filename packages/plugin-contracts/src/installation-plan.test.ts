import { describe, expect, it } from 'vitest'

import {
  InstallationPlanError,
  openInstallationScope,
  planInstallation,
  requireInScope,
  type AppliedMigration,
} from './installation-plan'
import type { PluginMigration } from './manifest'

const migration = (key: string, sha256: string): PluginMigration => ({
  key,
  path: `sql/${key}.sql`,
  sha256,
  destructive: false,
})
const DIGEST_A = 'a'.repeat(64)
const DIGEST_B = 'b'.repeat(64)
const FIRST = migration('0001_first', DIGEST_A)
const SECOND = migration('0002_second', DIGEST_B)
const applied = (key: string, sha256: string): AppliedMigration => ({ key, sha256 })

const INSTALLATION_A = '00000000-0000-4000-8000-00000000d102'
const INSTALLATION_B = '00000000-0000-4000-8000-00000000d202'

describe('planInstallation', () => {
  it('plans a fresh installation as every declared migration, in order', () => {
    const plan = planInstallation([FIRST, SECOND], [])
    expect(plan.kind).toBe('fresh')
    expect(plan.pending.map((m) => m.key)).toEqual(['0001_first', '0002_second'])
    expect(plan.satisfied).toEqual([])
  })

  it('plans an upgrade as only the migrations that are missing', () => {
    const plan = planInstallation([FIRST, SECOND], [applied('0001_first', DIGEST_A)])
    expect(plan.kind).toBe('upgrade')
    expect(plan.pending.map((m) => m.key)).toEqual(['0002_second'])
    expect(plan.satisfied).toEqual(['0001_first'])
  })

  it('reports a no-op only when every digest matches, not when the count does', () => {
    const plan = planInstallation(
      [FIRST, SECOND],
      [applied('0001_first', DIGEST_A), applied('0002_second', DIGEST_B)]
    )
    expect(plan.kind).toBe('no_op')
    expect(plan.pending).toEqual([])

    expect(() =>
      planInstallation(
        [FIRST, SECOND],
        [applied('0001_first', DIGEST_A), applied('0002_second', DIGEST_A)]
      )
    ).toThrow(InstallationPlanError)
  })

  it('refuses a declared migration that ran with different content', () => {
    expect(() => planInstallation([FIRST], [applied('0001_first', DIGEST_B)])).toThrow(
      /was applied with digest/u
    )
  })

  it('refuses an applied migration the manifest does not declare', () => {
    expect(() => planInstallation([FIRST], [applied('0009_unknown', DIGEST_A)])).toThrow(
      /does not declare/u
    )
  })

  it('refuses a migration inserted before one that already ran (prefix order)', () => {
    const inserted = migration('0001b_inserted', 'c'.repeat(64))
    expect(() =>
      planInstallation(
        [FIRST, inserted, SECOND],
        [applied('0001_first', DIGEST_A), applied('0002_second', DIGEST_B)]
      )
    ).toThrow(/must be a prefix of the declared order/u)
    // Negative pole: the same migration appended after the applied prefix is an ordinary upgrade.
    const plan = planInstallation(
      [FIRST, SECOND, inserted],
      [applied('0001_first', DIGEST_A), applied('0002_second', DIGEST_B)]
    )
    expect(plan.kind).toBe('upgrade')
    expect(plan.pending.map((m) => m.key)).toEqual(['0001b_inserted'])
  })

  it('refuses an applied set with a gap even when every applied key is declared', () => {
    expect(() => planInstallation([FIRST, SECOND], [applied('0002_second', DIGEST_B)])).toThrow(
      /"0001_first" is declared before the applied migration "0002_second"/u
    )
  })

  it('refuses duplicate keys on either side', () => {
    expect(() => planInstallation([FIRST, FIRST], [])).toThrow(/Declared migrations/u)
    expect(() =>
      planInstallation([FIRST], [applied('0001_first', DIGEST_A), applied('0001_first', DIGEST_A)])
    ).toThrow(/Applied migrations/u)
  })
})

describe('installation scope', () => {
  it('gives two installations different scope keys', () => {
    expect(openInstallationScope(INSTALLATION_A).scopeKey).not.toBe(
      openInstallationScope(INSTALLATION_B).scopeKey
    )
  })

  it('refuses a row that belongs to another installation', () => {
    const scope = openInstallationScope(INSTALLATION_A)
    expect(requireInScope(scope, { installation_id: INSTALLATION_A, value: 1 })).toEqual({
      installation_id: INSTALLATION_A,
      value: 1,
    })
    expect(() => requireInScope(scope, { installation_id: INSTALLATION_B })).toThrow(
      /not to 00000000-0000-4000-8000-00000000d102/u
    )
  })

  it('refuses an installation id that is not a UUID', () => {
    expect(() => openInstallationScope('installation-a')).toThrow(InstallationPlanError)
  })
})
