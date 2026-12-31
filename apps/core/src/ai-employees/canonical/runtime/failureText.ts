/** A page its reader may read, withheld as a whole because of single entries. */
const WITHHELD_PAGES = {
  SDK_SOURCE_CHANGED: 'an entry of this page changed, or could not be confirmed, while the page was read. Read the page once more. If it is withheld again, answer from the other results and name this gap',
  SDK_ENTRY_UNCONFIRMED: 'an entry of this page could not be confirmed against its stored original. Reading the page again gives the same. Answer from the other results and name this gap',
}

// The model copies what it reads. Name the failure in words here; the stored receipt keeps the code.
// A code without a known meaning stays, so no information is lost.
const MEANINGS: Record<string, string> = {
  UPSTREAM_ERROR: 'service error', PROVIDER_REQUEST_FAILED: 'service error', EXECUTION_ERROR: 'service error',
  UPSTREAM_TIMEOUT: 'time limit reached', READ_TIME_BUDGET_EXCEEDED: 'time limit reached', time_limit: 'time limit reached',
  UPSTREAM_UNAVAILABLE: 'service unavailable', UPSTREAM_RATE_LIMIT: 'service busy', RATE_LIMITED: 'service busy',
  SDK_SOURCE_NOT_AUTHORIZED: 'source not authorized', SCHEMA_VALIDATION_FAILED: 'invalid arguments',
  NOT_FOUND: 'entry not available', CAPABILITY_NOT_LOADED_OR_AUTHORIZED: 'reference no longer valid',
  CANCELLED: 'cancelled', incomplete_read: 'incomplete read', code_run_failed: 'program error',
  wall_time_limit: 'time limit of the whole program, 30 s', cpu_time_limit: 'computing time limit of the program',
  ...WITHHELD_PAGES, memory_limit: 'memory limit of the program', call_limit: 'call limit of the program',
}
export const isWithheldPage = (code: unknown): code is keyof typeof WITHHELD_PAGES => typeof code === 'string' && Object.hasOwn(WITHHELD_PAGES, code)
export const withheldPageText = (code: keyof typeof WITHHELD_PAGES) => WITHHELD_PAGES[code][0]!.toUpperCase() + WITHHELD_PAGES[code].slice(1) + '. Coverage unknown. Do not repeat writes.'

export const failureText = (code: string) => MEANINGS[code] ?? code

const CODES = new RegExp('\\b(?:' + Object.keys(MEANINGS).filter(code => /^[A-Z_]+$/.test(code)).join('|') + ')\\b', 'g')
/** For server-written status lines. Never applied to quoted source text. */
export const plainFailures = (text: string) => text.replace(CODES, failureText)
