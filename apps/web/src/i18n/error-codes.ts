/**
 * Which error codes the shipped catalogue actually has a sentence for.
 *
 * next-intl renders a key it cannot resolve as the key itself, so a surface that trusted every code
 * the backend can name would eventually print `errors.HTTP_502` at a reader. Deciding that needs
 * the catalogue's key set, and reading a catalogue is this layer's job: `src/i18n` is the one place
 * allowed to reach into `messages/`, which is why the boundary check exempts it and flags everyone
 * else. Features ask here instead of importing the JSON themselves.
 *
 * English only, and deliberately. It is the file every other locale is completed against — the
 * parity check is what enforces that — so a code English does not carry is a code no locale
 * carries, and pulling a second catalogue in here would put a locale nobody asked for into every
 * bundle that resolves an error.
 */

import errorCatalogue from '../../messages/en/errors.json'

/** Every code the catalogue names, as a set: this is asked once per failure, on a render path. */
export const ERROR_MESSAGE_CODES: ReadonlySet<string> = new Set(Object.keys(errorCatalogue))

/** Whether the catalogue has a sentence for this code. */
export function hasErrorMessage(code: string): boolean {
  return ERROR_MESSAGE_CODES.has(code)
}
