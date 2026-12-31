import { describe, expect, it } from 'vitest'
import {
  DOLIBARR_INVOICE_SEARCH_FIELDS,
  DOLIBARR_SQLFILTER_MAX_TERM_CHARS,
  DOLIBARR_THIRDPARTY_SEARCH_FIELDS,
  buildDolibarrDateSqlFilter,
  buildDolibarrSqlFilters,
  escapeDolibarrSqlFilterValue,
  joinDolibarrSqlFilters,
} from './DolibarrSqlFilter'

/*
 * `sqlfilters` is compiled into SQL by the provider, so the escaper is the security boundary of
 * this whole change. Every case below is a payload built out of the exact characters that carry
 * meaning in the predicate grammar: the quote that closes a value, the parentheses that close a
 * clause, the colon that separates field/operator/value, and the percent that is the LIKE
 * wildcard.
 */
const STRUCTURAL_CHARACTERS = ["'", '%', '(', ')', ':']

describe('escapeDolibarrSqlFilterValue', () => {
  it('removes every structural character from a quote/paren/colon injection payload', () => {
    const payload = "x%') or (t.rowid:>:'0"
    const escaped = escapeDolibarrSqlFilterValue(payload)

    for (const character of STRUCTURAL_CHARACTERS) {
      expect(escaped).not.toContain(character)
    }
    expect(escaped).toBe('x or t.rowid 0')
  })

  it.each([
    ["O'Brien", 'O Brien'],
    ['100% Rabatt', '100 Rabatt'],
    ['(ORMAVO)', 'ORMAVO'],
    ['field:like:value', 'field like value'],
    ["'; DROP TABLE llx_facture; --", 'DROP TABLE llx_facture --'],
    ['a\\b`c"d', 'a b c d'],
    ['null\u0000byte\u001bescape\u200bzero', 'null byte escape zero'],
  ])('neutralises %j', (input, expected) => {
    expect(escapeDolibarrSqlFilterValue(input)).toBe(expected)
  })

  it('keeps letters of any script, digits and identifier punctuation', () => {
    expect(escapeDolibarrSqlFilterValue('Müller-Lüdenscheidt AG_2026/07 +Süd & Ost @wien')).toBe(
      'Müller-Lüdenscheidt AG_2026/07 +Süd & Ost @wien'
    )
  })

  it('caps the term length and returns nothing for an unsearchable term', () => {
    expect(escapeDolibarrSqlFilterValue('a'.repeat(500))).toHaveLength(
      DOLIBARR_SQLFILTER_MAX_TERM_CHARS
    )
    expect(escapeDolibarrSqlFilterValue("%%%'''")).toBe('')
    expect(escapeDolibarrSqlFilterValue('   ')).toBe('')
  })
})

describe('buildDolibarrSqlFilters', () => {
  it('builds an or-joined like predicate over the attested columns', () => {
    expect(buildDolibarrSqlFilters(DOLIBARR_INVOICE_SEARCH_FIELDS, 'ORMAVO')).toBe(
      "(t.ref:like:'%ORMAVO%')"
    )
    expect(buildDolibarrSqlFilters(DOLIBARR_THIRDPARTY_SEARCH_FIELDS, 'ORMAVO')).toBe(
      "(t.nom:like:'%ORMAVO%') or (t.name_alias:like:'%ORMAVO%')"
    )
  })

  it('stays structurally intact when the term is an injection payload', () => {
    const predicate = buildDolibarrSqlFilters(
      DOLIBARR_THIRDPARTY_SEARCH_FIELDS,
      "x%') or (1:like:'1"
    )

    expect(predicate).toBe(
      "(t.nom:like:'%x or 1 like 1%') or (t.name_alias:like:'%x or 1 like 1%')"
    )
    // Exactly one quoted value per clause: the payload never opened a clause of its own.
    expect(predicate?.match(/'/g)).toHaveLength(4)
    expect(predicate?.match(/\(/g)).toHaveLength(2)
  })

  it('returns null rather than an empty filter when nothing searchable survives', () => {
    expect(buildDolibarrSqlFilters(DOLIBARR_INVOICE_SEARCH_FIELDS, "'''")).toBeNull()
    expect(buildDolibarrSqlFilters(DOLIBARR_INVOICE_SEARCH_FIELDS, null)).toBeNull()
    expect(buildDolibarrSqlFilters(DOLIBARR_INVOICE_SEARCH_FIELDS, undefined)).toBeNull()
  })

  it('refuses a column name that is not a plain qualified identifier', () => {
    expect(buildDolibarrSqlFilters(["t.ref:like:'%x%') or (1"], 'ORMAVO')).toBeNull()
    expect(buildDolibarrSqlFilters(['t.ref', 'bad column'], 'ORMAVO')).toBe(
      "(t.ref:like:'%ORMAVO%')"
    )
  })
})

describe('Dolibarr period predicate', () => {
  it('sends an inclusive day range as >= from and < the day after to', () => {
    expect(buildDolibarrDateSqlFilter('t.datef', { from: '2026-01-01', to: '2026-12-31' })).toBe(
      "(t.datef:>=:'2026-01-01') and (t.datef:<:'2027-01-01')"
    )
    expect(buildDolibarrDateSqlFilter('t.datef', { from: null, to: '2024-02-28' })).toBe(
      "(t.datef:<:'2024-02-29')"
    )
    expect(buildDolibarrDateSqlFilter('t.datec', { from: '2026-02-01', to: null })).toBe(
      "(t.datec:>=:'2026-02-01')"
    )
  })

  it('never interpolates anything that is not a calendar day or a plain column', () => {
    expect(
      buildDolibarrDateSqlFilter('t.datef', { from: "2026-01-01') or (1:=:1", to: null })
    ).toBe(null)
    expect(buildDolibarrDateSqlFilter('t.datef)', { from: '2026-01-01', to: null })).toBe(null)
    expect(buildDolibarrDateSqlFilter('t.datef', { from: null, to: null })).toBe(null)
  })

  it('joins independent predicates in their own parentheses', () => {
    expect(joinDolibarrSqlFilters(null, null)).toBe(null)
    expect(joinDolibarrSqlFilters("(t.ref:like:'%a%')", null)).toBe("(t.ref:like:'%a%')")
    expect(
      joinDolibarrSqlFilters("(a:like:'%x%') or (b:like:'%x%')", "(t.datef:<:'2026-01-01')")
    ).toBe("((a:like:'%x%') or (b:like:'%x%')) and ((t.datef:<:'2026-01-01'))")
  })
})
