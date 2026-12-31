import { describe, expect, it } from 'vitest'

import {
  PLUGIN_SETTINGS_MAX_BYTES,
  admitPluginSettings,
  isPluginSettingsRevisionConflict,
  nextPluginSettingsRevision,
} from './settings'

// The same settings schema the PLAT-106 DB rehearsal writes; there SQL stores
// { max_items: 'not-a-number' } without complaint, and here Core refuses it.
const manifest = {
  settings: {
    schema: {
      type: 'object',
      properties: { max_items: { type: 'integer', minimum: 1 } },
      additionalProperties: false,
    },
    defaults: { max_items: 10 },
  },
  secrets: [
    {
      key: 'API_TOKEN',
      required: true,
      label_i18n_key: 'secret.token',
      usage: ['sync.run'],
    },
  ],
}

const permissive = {
  settings: { schema: { type: 'object' }, defaults: {} },
  secrets: manifest.secrets,
}

describe('admitPluginSettings', () => {
  it('admits values that satisfy the release settings schema', () => {
    expect(admitPluginSettings(manifest, { max_items: 5 })).toEqual({
      ok: true,
      values: { max_items: 5 },
    })
  })

  it('refuses values the schema rejects, which SQL alone would store', () => {
    expect(admitPluginSettings(manifest, { max_items: 'not-a-number' })).toEqual({
      ok: false,
      code: 'PLUGIN_SETTINGS_SCHEMA_REJECTED',
    })
    expect(admitPluginSettings(manifest, { max_items: 0 })).toMatchObject({ ok: false })
    expect(admitPluginSettings(manifest, { unknown: true })).toMatchObject({ ok: false })
  })

  it.each([null, [1, 2], 'text', 3])('refuses the non-object %j', (value) => {
    expect(admitPluginSettings(manifest, value)).toEqual({
      ok: false,
      code: 'PLUGIN_SETTINGS_NOT_OBJECT',
    })
  })

  it('refuses a declared secret key even under a permissive schema', () => {
    expect(admitPluginSettings(permissive, { api_token: 'x' })).toEqual({
      ok: false,
      code: 'PLUGIN_SETTINGS_SECRET_KEY',
    })
  })

  it('refuses values above the stored size bound', () => {
    const large = { blob: 'x'.repeat(PLUGIN_SETTINGS_MAX_BYTES) }
    expect(admitPluginSettings(permissive, large)).toEqual({
      ok: false,
      code: 'PLUGIN_SETTINGS_TOO_LARGE',
    })
  })

  it('returns a detached copy', () => {
    const input = { max_items: 5 }
    const admitted = admitPluginSettings(manifest, input)
    input.max_items = 6
    expect(admitted).toEqual({ ok: true, values: { max_items: 5 } })
  })
})

describe('settings revisions', () => {
  it('computes the next revision from the observed one', () => {
    expect(nextPluginSettingsRevision(0)).toBe(1)
    expect(nextPluginSettingsRevision(4)).toBe(5)
    expect(() => nextPluginSettingsRevision(-1)).toThrow(RangeError)
    expect(() => nextPluginSettingsRevision(1.5)).toThrow(RangeError)
  })

  it('recognizes only the revision unique violation as a conflict', () => {
    expect(
      isPluginSettingsRevisionConflict({ code: '23505', constraint: 'plugin_setting_revision_key' })
    ).toBe(true)
    expect(isPluginSettingsRevisionConflict({ code: '23505', constraint: 'other_key' })).toBe(false)
    expect(isPluginSettingsRevisionConflict({ code: '23514' })).toBe(false)
    expect(isPluginSettingsRevisionConflict(null)).toBe(false)
  })
})
