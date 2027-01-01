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

/** The nouns with a plural on -er, with or without umlaut: a closed class. Any other -er ("Maler", "Bäcker", "Sender")
 * belongs to the word itself. Compounds end in one of them ("Rathäuser"). */
const ER_PLURAL = /(?:amt|bad|band|bild|blatt|brett|buch|dach|dorf|fach|fass|feld|geist|geld|geschlecht|gesicht|glas|glied|grab|gras|gut|haus|holz|horn|huhn|kalb|kind|kleid|korn|kraut|lamm|land|licht|lied|loch|mann|maul|mund|nest|rad|rand|rind|schild|schloss|strauch|tal|tuch|volk|wald|wort|wurm)$/

/** Same stem, but another word in English, which is most of the mail: "Kinder" would list every "kind regards", "Daten" (the
 * plural of "Datum") every "date" (measured 01.01.2027 on Demo: 1235 and 3300 more mails). */
const OTHER_WORD: Record<string, readonly string[]> = { kinder: ['kind', 'kinds'], daten: ['date', 'dates'] }

/** A searched word without umlaut signs, as the word index stores it. */
export const foldedWord = (word: string) => word.toLowerCase().normalize('NFKD').replace(/\p{M}/gu, '').replace(/ß/g, 'ss')

/** Which other spellings can be a grammatical form of a word: an ending is taken off or swapped, nothing else. They are only
 * candidates; PostgreSQL decides with `sameStem`. Longer forms that begin with the word are left out, the word search already
 * finds those. Words under four letters, numbers, addresses and anything with another sign get none.
 * The shortest rest keeps common words apart: "note" is not "not", "care" is not "car", "Listen" is not
 * "list". */
export function wordFormCandidates(written: string): string[] {
  if (!/^\p{L}{4,}$/u.test(written)) return []
  const word = foldedWord(written), umlaut = /[äöü]/i.test(written.normalize('NFC'))
  const bases = new Set<string>()
  const cut = (ending: string, shortest: number, add = '', fits: (rest: string) => boolean = () => true) => {
    const rest = word.slice(0, -ending.length)
    if (word.endsWith(ending) && rest.length >= shortest && fits(rest)) bases.add(rest + add)
  }
  // Plural and person: cartons, boxes, deliveries, Tags.
  cut('ies', 2, 'y'); cut('s', 3, '', rest => !rest.endsWith('s')); cut('es', 4); cut('es', 3, '', rest => /(?:s|x|z|ch|sh)$/.test(rest))
  // German plural and case: Verträge, Rechnungen, Kunden, Häuser, Kindern.
  for (const ending of ['e', 'em']) cut(ending, umlaut ? 3 : 4)
  cut('en', umlaut ? 3 : 5)
  cut('n', 4, '', rest => /(?:e|el|er)$/.test(rest))
  for (const ending of ['er', 'ern']) cut(ending, 3, '', rest => ER_PLURAL.test(rest))
  // English past: confirmed, invoiced, shipped, replied.
  cut('ied', 2, 'y'); cut('ed', 3); cut('d', 3, '', rest => rest.endsWith('e'))
  cut('ed', 4, '', rest => /([bdgmnprt])\1$/.test(rest))
  for (const base of [...bases]) if (/([bdgmnprt])\1$/.test(base) && word === `${base}ed`) bases.add(base.slice(0, -1))
  const forms = new Set<string>()
  for (const base of bases) for (const ending of ['', 's', 'es', 'e', 'en', 'n']) forms.add(base + ending)
  if (/[^aeiou]y$/.test(word)) forms.add(`${word.slice(0, -1)}ies`)
  return [...forms].filter(form => form.length >= 3 && !form.startsWith(word) && !OTHER_WORD[word]?.includes(form))
}

/** The one definition of a form of a word: PostgreSQL gives both the same stem, German or English. Both without umlaut signs. */
export function sameStem(form: RawBuilder<unknown>, word: RawBuilder<unknown>): RawBuilder<unknown> {
  const stem = (language: 'german' | 'english', of: RawBuilder<unknown>) => sql`ts_lexize(${sql.lit(`pg_catalog.${language}_stem`)},${of})`
  const same = (language: 'german' | 'english') => sql`(${stem(language, form)}=${stem(language, word)} AND ${stem(language, word)}<>'{}')`
  return sql`(${same('german')} OR ${same('english')})`
}

export type WordForms = { word: string; forms: string[] }
/** The words of one search term, as the search function splits them. Quoted text, an address, "or" and a leading minus mean
 * something of their own: such a term is searched as it is written. */
export function formWords(term: string): string[] {
  const words = term.trim().split(/\s+/).filter(word => /[\p{L}\p{N}]/u.test(word))
  return term.includes('"') || term.includes('@') || words.some(word => word.startsWith('-') || word.toLowerCase() === 'or') ? [] : words
}

/** What the shared mail search is asked so that it matches words and nothing else. The first word stands in no mail: with it
 * the text as a whole is no part of any mail either, and the index of the parts of words ends at once. Quoted words are taken as
 * whole words there; an unquoted word also as the start of a word, as in every search. */
const NOWHERE = 'qzxjvkq'
export const wholeWordsQuery = (words: readonly string[]) => [NOWHERE, ...words].map(word => `"${word}"`).join(' OR ')
export const wordStartQuery = (word: string) => `${NOWHERE} or ${word}`

/** The other forms to search for the words of these terms. A contact's name has none. A sender's name is told by
 * `senderNames`, which looks at the mails found. */
export async function emailWordForms(executor: any, tenantId: string, terms: readonly string[]): Promise<WordForms[]> {
  const pairs = [...new Set(terms.flatMap(formWords))].flatMap(word => emailSearchTermVariants([word])
    .flatMap(variant => wordFormCandidates(variant).map(form => ({ word, variant: foldedWord(variant), form }))))
  if (!pairs.length) return []
  const column = (values: string[]) => sql`ARRAY[${sql.join(values)}]::text[]`
  // A name typed without its umlaut signs still names it; a word typed with them does not name the plain spelling.
  const { rows } = await sql<WordForms>`WITH formed AS MATERIALIZED (
      SELECT pair.word,array_agg(DISTINCT pair.form ORDER BY pair.form) AS forms
      FROM unnest(${column(pairs.map(pair => pair.word))},${column(pairs.map(pair => pair.variant))},${column(pairs.map(pair => pair.form))}) AS pair(word,variant,form)
      WHERE ${sameStem(sql`pair.form`, sql`pair.variant`)} GROUP BY pair.word
    )
    SELECT formed.word,formed.forms FROM formed WHERE NOT EXISTS (
      SELECT 1 FROM public.contact person
      CROSS JOIN LATERAL unnest(regexp_split_to_array(lower(concat_ws(' ',person.first_name,person.last_name,person.nickname)),'[^[:alpha:]]+')) name
      WHERE person.tenant_id=${tenantId}::uuid AND person.deleted_at IS NULL AND lower(formed.word) IN (name,public.unaccent(name))
    )`.execute(executor)
  return rows.filter(row => row.forms?.length)
}

/** Which of these words are a sender's name among the mails `found` holds: a word of a name of two or three words whose address
 * is made of that name (inez.alba@, i.alba@). A role such as "Hosting_Rechnungen" is no such name. */
export function senderNames(tenantId: string, found: RawBuilder<unknown>, words: readonly string[]): RawBuilder<unknown> {
  return sql`SELECT asked.word FROM unnest(ARRAY[${sql.join(words)}]::text[]) AS asked(word)
    CROSS JOIN LATERAL (SELECT lower(asked.word) AS written,public.unaccent(lower(asked.word)) AS folded) spelled
    WHERE EXISTS (SELECT 1 FROM ${found} hit JOIN public.email_message mail ON mail.tenant_id=${tenantId}::uuid AND mail.id=hit.id
      CROSS JOIN LATERAL (SELECT regexp_split_to_array(btrim(lower(mail.from_name)),'[[:space:],]+') AS names,
        split_part(lower(mail.from_email_norm),'@',1) AS address) sender
      -- The address is looked at first: it costs less than taking the name apart.
      WHERE strpos(replace(replace(replace(sender.address,'ae','a'),'oe','o'),'ue','u')||' '||sender.address,spelled.folded)>0
        AND cardinality(sender.names) BETWEEN 2 AND 3
        AND EXISTS (SELECT 1 FROM unnest(sender.names) name WHERE spelled.written IN (name,public.unaccent(name)))
        AND EXISTS (SELECT 1 FROM unnest(sender.names) part CROSS JOIN LATERAL public.unaccent(part) other
          -- An address writes "ü" as "u" or "ue".
          WHERE other<>spelled.folded AND ARRAY[sender.address,replace(replace(replace(sender.address,'ae','a'),'oe','o'),'ue','u')] && ARRAY[
            other||'.'||spelled.folded,spelled.folded||'.'||other,other||spelled.folded,left(other,1)||'.'||spelled.folded,left(other,1)||spelled.folded]))`
}

/** Which of these mails hold a term as a whole word in one of its forms: "Rechnung" also as "Rechnungen", never as
 * "Rechnungsnummer". A word of the mail is a form when PostgreSQL gives it the same stem. The words of one term stand side by
 * side, several terms are alternatives. Only mails without the exact words are looked into for other forms. */
export function wholeWordMails(tenantId: string, ids: RawBuilder<unknown>, exact: string, terms: readonly string[]): RawBuilder<unknown> {
  const named = sql`mail.tenant_id=${tenantId}::uuid AND mail.id=ANY(${ids})`
  return sql`WITH exact AS MATERIALIZED (SELECT mail.id FROM public.email_message mail WHERE ${named} AND mail.search_vector @@ ${exact}::tsquery),
      rest AS MATERIALIZED (SELECT mail.id,mail.search_vector FROM public.email_message mail WHERE ${named} AND mail.id NOT IN (SELECT id FROM exact)),
      token AS MATERIALIZED (SELECT term.number,place,word.lexeme FROM unnest(${emailSparseQueryTermsArray(terms)}) WITH ORDINALITY term(value,number)
        CROSS JOIN LATERAL unnest(to_tsvector('simple',term.value)) word(lexeme,places,weights) CROSS JOIN LATERAL unnest(word.places) place),
      held AS MATERIALIZED (SELECT DISTINCT word FROM rest CROSS JOIN LATERAL unnest(tsvector_to_array(rest.search_vector)) word WHERE left(word,3) IN (SELECT left(lexeme,3) FROM token)),
      form AS (SELECT number,place,lexeme FROM token UNION SELECT token.number,token.place,held.word FROM held JOIN token ON left(held.word,3)=left(token.lexeme,3) AND ${sameStem(sql`held.word`, sql`token.lexeme`)}),
      standing AS MATERIALIZED (SELECT string_agg(words,' | ')::tsquery AS query FROM (SELECT string_agg(forms,' <-> ' ORDER BY place) AS words
        FROM (SELECT number,place,'('||string_agg(${simpleSearchLexeme(sql`lexeme`)},' | ')||')' AS forms FROM form GROUP BY number,place) placed GROUP BY number) written)
    SELECT id FROM exact UNION ALL SELECT rest.id FROM rest WHERE rest.search_vector @@ (SELECT query FROM standing)`
}
