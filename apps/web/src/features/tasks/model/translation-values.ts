/**
 * The one narrowing from backend parameters to ICU arguments on this route.
 *
 * Three places need it and they must agree: a task's `progress.label_params`, a bulk failure's
 * `error.params`, and a route-level `AppError`'s `params`. Written once here so a count that reads
 * "3 of 7" in a card cannot read "3 of null" in a bulk failure list.
 *
 * Deliberately identical to `features/chat/model/translation-values.ts`. The two features are
 * separately owned and the duplication is the price of that; the alternative is a shared module
 * neither one owns.
 */

import type { ApiErrorParam } from '@sara/contracts'

/** What the i18n layer accepts as an ICU argument. */
export type TranslationValues = Record<string, string | number>

/**
 * Narrows backend parameters to what the i18n layer can interpolate.
 *
 * `ApiErrorParam` allows null and boolean; ICU arguments do not. A null carries no value, so it is
 * dropped rather than printed as the word "null"; a boolean is passed through as its literal so a
 * `select` clause in the catalogue can branch on it.
 */
export function toTranslationValues(
  params: Record<string, ApiErrorParam> | undefined
): TranslationValues {
  if (!params) return {}

  return Object.fromEntries(
    Object.entries(params).flatMap(([name, value]) => {
      if (value === null) return []
      return [[name, typeof value === 'boolean' ? String(value) : value]] as [
        string,
        string | number,
      ][]
    })
  )
}
