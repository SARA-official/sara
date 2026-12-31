import { describe, expect, it } from 'vitest'
import {
  LEGACY_MIGRATION_RUNNER_ERROR,
  parseMigrationDirection,
  rejectLegacyMigrationInvocation,
  resolveMigrationDescriptor,
} from './migration-loader'

describe('retired Core migration module loader', () => {
  it('rejects every historical direction instead of loading an in-process migration', () => {
    for (const direction of [undefined, 'up', 'down']) {
      expect(() => parseMigrationDirection(direction)).toThrow(LEGACY_MIGRATION_RUNNER_ERROR)
    }
  })

  it('rejects historical migration filenames without filesystem or module access', async () => {
    await expect(
      resolveMigrationDescriptor('20260201_create_hats_tables.ts', 'up')
    ).rejects.toThrow(LEGACY_MIGRATION_RUNNER_ERROR)
  })

  it('reports that legacy arguments selected the retired authority', () => {
    expect(() => rejectLegacyMigrationInvocation(['migration.ts', 'down'])).toThrow(
      'Received 2 legacy argument(s).'
    )
  })
})
