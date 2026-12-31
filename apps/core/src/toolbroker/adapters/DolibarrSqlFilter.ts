/**
 * Builds Dolibarr `sqlfilters` predicates from a model-supplied free-text term.
 *
 * `sqlfilters` is the only free-text-capable parameter Dolibarr declares on `GET /invoices` and
 * `GET /thirdparties` (measured against the live discovery, 2026-08-31). It is a provider-side
 * predicate that Dolibarr compiles into SQL, so the term is treated as hostile input: the escaper
 * is an ALLOWLIST, not a blocklist. Everything that carries structural meaning in the predicate
 * grammar — `'` `%` `(` `)` `:` `,` `<` `>` `=` `\` `;` and every other punctuation mark — is
 * replaced with a space rather than escaped, because there is no documented escape sequence in
 * that grammar to escape it WITH.
 *
 * The field lists below are restricted to columns the provider's own discovered `sqlfilters`
 * parameter description attests:
 *   invoices     — "(t.ref:like:'SO-%') and (t.date_creation:<:'20160101')"
 *   thirdparties — "((t.nom:like:'TheCompany%') or (t.name_alias:like:'TheCompany%')) and …"
 * Adding a column that is not attested there risks a provider-side SQL error on every search,
 * which would be a worse failure than the silent no-op this replaces. Extend the list only after
 * measuring the column against the live instance.
 */

/** Terms longer than this are truncated before they ever reach the predicate. */
export const DOLIBARR_SQLFILTER_MAX_TERM_CHARS = 64

/** Columns the provider's own `sqlfilters` documentation attests for each resource. */
export const DOLIBARR_INVOICE_SEARCH_FIELDS = ['t.ref'] as const
export const DOLIBARR_THIRDPARTY_SEARCH_FIELDS = ['t.nom', 't.name_alias'] as const

const SAFE_FIELD_PATTERN = /^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/i

/**
 * Reduces a free-text term to characters that cannot alter the predicate's structure.
 *
 * Letters (any script), digits, spaces and a small set of punctuation that appears inside real
 * business identifiers (`. - _ / + & @`) survive. Everything else becomes a space. The result is
 * whitespace-collapsed and capped, so it is safe to interpolate between the quotes of a
 * `field:like:'%…%'` clause.
 */
export function escapeDolibarrSqlFilterValue(value: string): string {
  if (typeof value !== 'string') return ''
  return value
    .normalize('NFC')
    .replace(/[\p{Cc}\p{Cf}]/gu, ' ')
    .replace(/[^\p{L}\p{N} ./\-_+&@]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, DOLIBARR_SQLFILTER_MAX_TERM_CHARS)
    .trim()
}

/**
 * Builds an `or`-joined `like` predicate over the given columns, or `null` when the term carries
 * nothing searchable once escaped. `null` means "send no filter", never "send an empty filter" —
 * an empty predicate is a Dolibarr syntax error.
 */
export function buildDolibarrSqlFilters(
  fields: readonly string[],
  query: string | null | undefined
): string | null {
  const term = escapeDolibarrSqlFilterValue(query ?? '')
  if (!term) return null
  const safeFields = fields.filter((field) => SAFE_FIELD_PATTERN.test(field))
  if (safeFields.length === 0) return null
  return safeFields.map((field) => `(${field}:like:'%${term}%')`).join(' or ')
}

const CALENDAR_DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/

/**
 * A period predicate on one date column, or `null` when the period carries no usable bound.
 *
 * Grammar: https://wiki.dolibarr.org/index.php?title=Universal_Search_Filter_Syntax — operators
 * "=, <, >, <=, >=, !=, in, notin, like, notlike, is, isnot"; "If value is a date, it must use the
 * international format into simple quotes ('YYYY-MM-DD' or 'YYYY-MM-DD HH:MM:SS')"; conditions
 * combine with parentheses and AND/OR. The bounds are calendar days produced by the adapter, never
 * model text, and are re-checked against the day pattern before they are interpolated.
 *
 * The columns passed here are the ones the adapters already send as `sortfield` on every read
 * (`t.datef` for invoices, `t.datec` for thirdparties), so they are known to exist on alias `t`.
 * The inclusive upper day is sent as "before the next day", which is the same set for a DATE
 * column and for a DATETIME column.
 */
export function buildDolibarrDateSqlFilter(
  field: string,
  period: { from: string | null; to: string | null }
): string | null {
  if (!SAFE_FIELD_PATTERN.test(field)) return null
  const clauses: string[] = []
  if (period.from && CALENDAR_DAY_PATTERN.test(period.from)) {
    clauses.push(`(${field}:>=:'${period.from}')`)
  }
  if (period.to && CALENDAR_DAY_PATTERN.test(period.to)) {
    const next = new Date(`${period.to}T00:00:00.000Z`)
    if (Number.isFinite(next.getTime())) {
      next.setUTCDate(next.getUTCDate() + 1)
      clauses.push(`(${field}:<:'${next.toISOString().slice(0, 10)}')`)
    }
  }
  return clauses.length > 0 ? clauses.join(' and ') : null
}

/** AND-joins independent predicates, each kept in its own parentheses; `null` when none is set. */
export function joinDolibarrSqlFilters(...predicates: Array<string | null>): string | null {
  const present = predicates.filter((predicate): predicate is string => Boolean(predicate))
  if (present.length === 0) return null
  if (present.length === 1) return present[0]!
  return present.map((predicate) => `(${predicate})`).join(' and ')
}
