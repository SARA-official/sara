import { describe, expect, it } from 'vitest'

import { derivePluginInstallationNames } from './installation-names.mjs'

const FIXTURE_INSTALLATION_ID = '123e4567-e89b-12d3-a456-426614174000'
const SECOND_INSTALLATION_ID = '123e4567-e89b-12d3-a456-426614174001'

describe('derivePluginInstallationNames', () => {
  it('uses the versioned SHA-256 naming contract for a canonical UUID', () => {
    expect(derivePluginInstallationNames(FIXTURE_INSTALLATION_ID)).toEqual({
      schemaName: 'plugin_i_99fc45c917049bc34175',
      roleName: 'plugin_r_99fc45c917049bc34175',
      ownerRoleName: 'plugin_o_99fc45c917049bc34175',
    })
  })

  it('derives distinct schema and role names for distinct installations', () => {
    const first = derivePluginInstallationNames(FIXTURE_INSTALLATION_ID)
    const second = derivePluginInstallationNames(SECOND_INSTALLATION_ID)

    expect(first.schemaName).not.toBe(second.schemaName)
    expect(first.roleName).not.toBe(second.roleName)
    expect(first.ownerRoleName).not.toBe(second.ownerRoleName)
    expect(first.schemaName).toMatch(/^plugin_i_[0-9a-f]{20}$/u)
    expect(first.roleName).toMatch(/^plugin_r_[0-9a-f]{20}$/u)
    expect(first.ownerRoleName).toMatch(/^plugin_o_[0-9a-f]{20}$/u)
  })

  it('derives all three names from one shared suffix', () => {
    const names = derivePluginInstallationNames(FIXTURE_INSTALLATION_ID)
    const suffix = names.schemaName.slice('plugin_i_'.length)
    expect(names.roleName).toBe(`plugin_r_${suffix}`)
    expect(names.ownerRoleName).toBe(`plugin_o_${suffix}`)
  })

  it.each([
    '123E4567-e89b-12d3-a456-426614174000',
    '123e4567-e89b-12d3-a456-42661417400',
    'installation-a',
    '',
  ])('rejects a non-canonical installation id: %s', (installationId) => {
    expect(() => derivePluginInstallationNames(installationId)).toThrow('canonical lowercase UUID')
  })

  it('rejects non-string input at the runtime boundary', () => {
    expect(() => derivePluginInstallationNames(null as never)).toThrow(TypeError)
  })
})
