import { isValidTimeZone } from './config'

/**
 * Where the account-level display timezone lives inside `user_preferences.additional_preferences`.
 *
 * `user_preferences` has no timezone column. The jsonb bag is the sanctioned zero-migration store
 * (see `packages/contracts/src/appearance-preferences.ts`), and it already carries the `appearance`,
 * `calendar`, and `profile` namespaces. This adds a fourth, `locale`, so the key is namespaced like
 * its neighbours rather than loose at the top of the bag.
 *
 * An absent key means "no account override" — resolution then falls through to the device timezone,
 * which is exactly the behaviour every existing account has today. That is why the override is
 * stored as an absent key rather than as a concrete default: it makes "never chose" and "chose UTC"
 * distinguishable.
 */
export const TIMEZONE_PREFERENCE_NAMESPACE = 'locale'
export const TIMEZONE_PREFERENCE_KEY = 'time_zone'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Reads the account override out of an `additional_preferences` bag. `null` means "follow device". */
export function readTimezonePreference(additionalPreferences: unknown): string | null {
  if (!isRecord(additionalPreferences)) return null
  const namespace = additionalPreferences[TIMEZONE_PREFERENCE_NAMESPACE]
  if (!isRecord(namespace)) return null
  const value = namespace[TIMEZONE_PREFERENCE_KEY]
  return isValidTimeZone(value) ? value : null
}

/**
 * Produces the `additional_preferences` fragment for a chosen timezone. `null` writes an explicit
 * `null` rather than omitting the key, so clearing the override actually reaches the database
 * instead of being silently merged away by the caller's read-modify-write.
 */
export function timezonePreferencePatch(timeZone: string | null): Record<string, unknown> {
  return {
    [TIMEZONE_PREFERENCE_NAMESPACE]: {
      [TIMEZONE_PREFERENCE_KEY]: timeZone && isValidTimeZone(timeZone) ? timeZone : null,
    },
  }
}
