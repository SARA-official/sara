/**
 * The shipped error catalogues, for test harnesses that must render the real sentences.
 *
 * A harness that retypes `errors.*` copy is a harness that can agree with a mistake: it passes
 * while the product prints a raw key, because the fixture had a sentence the catalogue does not.
 * Pointing the harnesses at the shipped files closes that gap — but `messages/` may only be read
 * from `src/i18n`, so they read it from here rather than reaching across the boundary themselves.
 *
 * Both locales, unlike `error-codes.ts`: a harness renders copy and needs the German too. Nothing
 * in the product imports this module, so neither catalogue is pulled into a product bundle by it.
 */

import errorMessagesDe from '../../messages/de/errors.json'
import errorMessagesEn from '../../messages/en/errors.json'

export { errorMessagesDe, errorMessagesEn }

/** The two catalogues by locale, for a harness that renders in whichever one it was given. */
export const errorMessagesByLocale = {
  de: errorMessagesDe,
  en: errorMessagesEn,
} as const
