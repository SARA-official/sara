import { sql, type RawBuilder } from 'kysely'

/** Quote an already tokenized PostgreSQL simple lexeme before using it as tsquery syntax. */
export function simpleSearchLexeme(lexeme: RawBuilder<unknown>, prefix = false): RawBuilder<string> {
  const quoted = sql<string>`quote_literal(${lexeme})`
  return prefix ? sql`${quoted}||':*'` : quoted
}
