/**
 * The one narrowing from backend message parameters to ICU arguments.
 *
 * Wave 1 wrote this twice — once for the conversation's view models and once for the state notice —
 * because the two panes had separate writers and the same contract. It lives here now, in `model/`,
 * so both call sites resolve a parameter identically: whatever the backend sends, `SemanticMessage`,
 * `RouterNotice` and `ChatStateNotice` interpolate it the same way or not at all.
 */

import type { ApiErrorParam } from '@sara/contracts'

/** What the i18n layer accepts as an ICU argument. */
export type TranslationValues = Record<string, string | number>

/**
 * Narrows backend message parameters to what the i18n layer can interpolate.
 *
 * `ApiErrorParam` allows null and boolean; ICU arguments do not. A null carries no value, so it is
 * dropped rather than printed as the word "null"; a boolean is passed through as its literal so a
 * `select` clause in the catalogue can branch on it.
 *
 * Callers that hold an optional parameter bag pass it straight through — an absent bag is the empty
 * one, and the catalogue key decides whether that is enough.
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
