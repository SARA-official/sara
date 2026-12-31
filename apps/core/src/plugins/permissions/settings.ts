import {
  JsonValueSchema,
  validateJsonSchemaDefault,
  type JsonValue,
  type PluginManifest,
} from '@sara/plugin-contracts'

/**
 * PLAT-106 settings admission. The database (`public.plugin_setting`, M3) only checks that a
 * revision is a JSON object under 64 KiB and that two writers of one revision collide; whether the
 * values satisfy the installed release's `settings.schema` is decided here, before any INSERT.
 *
 * Settings are not a secret store (that is M4): a value whose key is a declared secret key is
 * refused even when a permissive schema would admit it.
 */

export const PLUGIN_SETTINGS_MAX_BYTES = 65_536

export type PluginSettingsRejection =
  | 'PLUGIN_SETTINGS_NOT_OBJECT'
  | 'PLUGIN_SETTINGS_TOO_LARGE'
  | 'PLUGIN_SETTINGS_SECRET_KEY'
  | 'PLUGIN_SETTINGS_SCHEMA_REJECTED'

export type PluginSettingsAdmission =
  | { readonly ok: true; readonly values: Readonly<Record<string, JsonValue>> }
  | { readonly ok: false; readonly code: PluginSettingsRejection }

export const admitPluginSettings = (
  manifest: Pick<PluginManifest, 'settings' | 'secrets'>,
  values: unknown
): PluginSettingsAdmission => {
  if (typeof values !== 'object' || values === null || Array.isArray(values)) {
    return { ok: false, code: 'PLUGIN_SETTINGS_NOT_OBJECT' }
  }
  const parsed = JsonValueSchema.safeParse(values)
  if (!parsed.success) return { ok: false, code: 'PLUGIN_SETTINGS_NOT_OBJECT' }
  const object = parsed.data as Record<string, JsonValue>
  if (Buffer.byteLength(JSON.stringify(object), 'utf8') > PLUGIN_SETTINGS_MAX_BYTES) {
    return { ok: false, code: 'PLUGIN_SETTINGS_TOO_LARGE' }
  }
  const secretKeys = new Set(manifest.secrets.map(({ key }) => key.toLowerCase()))
  if (Object.keys(object).some((key) => secretKeys.has(key.toLowerCase()))) {
    return { ok: false, code: 'PLUGIN_SETTINGS_SECRET_KEY' }
  }
  if (!validateJsonSchemaDefault(manifest.settings.schema, object).success) {
    return { ok: false, code: 'PLUGIN_SETTINGS_SCHEMA_REJECTED' }
  }
  return { ok: true, values: Object.freeze(structuredClone(object)) }
}

/** The revision a writer that last saw `observedRevision` (0 for none) must insert. */
export const nextPluginSettingsRevision = (observedRevision: number): number => {
  if (!Number.isSafeInteger(observedRevision) || observedRevision < 0) {
    throw new RangeError('observed settings revision must be a non-negative safe integer')
  }
  return observedRevision + 1
}

/** A stale writer (two tabs, one older revision) surfaces as this unique violation. */
export const isPluginSettingsRevisionConflict = (error: unknown): boolean => {
  const candidate = error as { code?: unknown; constraint?: unknown } | null
  return candidate?.code === '23505' && candidate.constraint === 'plugin_setting_revision_key'
}
