import { sql, type RawBuilder } from 'kysely'
import { simpleSearchLexeme } from '../../db/simpleSearchTsQuery'

/**
 * Mail search vectors are built as to_tsvector('simple', unaccent(...)) (email_message_set_search_vector),
 * so stored lexemes carry no umlauts: "Jörg" is stored as "jorg". The sparse lookup functions apply the raw
 * term (and are owned by postgres, so a migration cannot change them), so a term must be folded the same
 * way before it is handed over, or every word with ä/ö/ü/ß matches nothing (measured 2026-10-14 on Demo:
 * jörg 0 / jorg 1, böhm 0 / bohm 4, für 0 / fur 135).
 *
 * German typing without umlauts ("Joerg", "Boehm", "fuer") is added as an alternative spelling: the lookup
 * ORs its terms, so the original term still matches and the folded one finds the umlaut word.
 */
export function emailSearchTermVariants(terms: readonly string[]): string[] {
  const out: string[] = []
  for (const term of terms) {
    out.push(term)
    if (/ae|oe|ue/i.test(term)) {
      out.push(term.replace(/ae/gi, 'a').replace(/oe/gi, 'o').replace(/ue/gi, 'u'))
    }
  }
  return [...new Set(out)]
}

/** The text[] argument for sara_email_sparse_candidate_*lookup: every variant folded by public.unaccent. */
export function emailSparseQueryTermsArray(terms: readonly string[]): RawBuilder<unknown> {
  const variants = emailSearchTermVariants(terms)
  return sql`ARRAY[${sql.join(variants.map((term) => sql`public.unaccent(${term})`))}]::text[]`
}

/** AND the words within one model-selected alternative, OR its alternatives.
 * PostgreSQL tokenization and quoting handle phrases, punctuation and tsquery metacharacters;
 * no vocabulary expansion, stemming heuristic or content-dependent rewrite runs here.
 */
export function emailSparseTsQuery(terms: readonly string[], prefix = false): RawBuilder<unknown> {
  const query = prefix
    ? sql`to_tsquery('simple',COALESCE((SELECT string_agg(${simpleSearchLexeme(sql`lexeme`, true)},' & ' ORDER BY lexeme)
        FROM unnest(tsvector_to_array(to_tsvector('simple',term.value))) AS words(lexeme)),''))`
    : sql`plainto_tsquery('simple',term.value)`
  return sql`(SELECT COALESCE(string_agg(query::text,' | ') FILTER (WHERE numnode(query)>0),'')::tsquery
    FROM (SELECT ${query} AS query FROM unnest(${emailSparseQueryTermsArray(terms)}) AS term(value)) queries)`
}

/** Which of these mails hold a term as a whole word in one of its forms: "Rechnung" also as "Rechnungen", never as
 * "Rechnungsnummer". A word of the mail is a form when PostgreSQL gives it the same stem. The words of one term stand side by
 * side, several terms are alternatives. Only mails without the exact words are looked into for other forms. */
export function wholeWordMails(tenantId: string, ids: RawBuilder<unknown>, exact: string, terms: readonly string[]): RawBuilder<unknown> {
  const stem = (language: 'german' | 'english', word: RawBuilder<unknown>) => sql`ts_lexize(${sql.lit(`pg_catalog.${language}_stem`)},${word})`
  const same = (language: 'german' | 'english') => sql`(${stem(language, sql`held.word`)}=${stem(language, sql`token.lexeme`)} AND ${stem(language, sql`token.lexeme`)}<>'{}')`
  const named = sql`mail.tenant_id=${tenantId}::uuid AND mail.id=ANY(${ids})`
  return sql`WITH exact AS MATERIALIZED (SELECT mail.id FROM public.email_message mail WHERE ${named} AND mail.search_vector @@ ${exact}::tsquery),
      rest AS MATERIALIZED (SELECT mail.id,mail.search_vector FROM public.email_message mail WHERE ${named} AND mail.id NOT IN (SELECT id FROM exact)),
      token AS MATERIALIZED (SELECT term.number,place,word.lexeme FROM unnest(${emailSparseQueryTermsArray(terms)}) WITH ORDINALITY term(value,number)
        CROSS JOIN LATERAL unnest(to_tsvector('simple',term.value)) word(lexeme,places,weights) CROSS JOIN LATERAL unnest(word.places) place),
      held AS MATERIALIZED (SELECT DISTINCT word FROM rest CROSS JOIN LATERAL unnest(tsvector_to_array(rest.search_vector)) word WHERE left(word,3) IN (SELECT left(lexeme,3) FROM token)),
      form AS (SELECT number,place,lexeme FROM token UNION SELECT token.number,token.place,held.word FROM held JOIN token ON left(held.word,3)=left(token.lexeme,3) AND (${same('german')} OR ${same('english')})),
      standing AS MATERIALIZED (SELECT string_agg(words,' | ')::tsquery AS query FROM (SELECT string_agg(forms,' <-> ' ORDER BY place) AS words
        FROM (SELECT number,place,'('||string_agg(${simpleSearchLexeme(sql`lexeme`)},' | ')||')' AS forms FROM form GROUP BY number,place) placed GROUP BY number) written)
    SELECT id FROM exact UNION ALL SELECT rest.id FROM rest WHERE rest.search_vector @@ (SELECT query FROM standing)`
}
