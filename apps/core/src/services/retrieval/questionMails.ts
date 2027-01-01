// Which mails a question without search words can be about, best first. The mails of a person or a short period are few: they
// are listed once, and the words and the meaning of the question are compared with them alone. Otherwise two indexes name the
// mails, side by side: the words of the question and the passages closest in meaning. Rights are checked for the mails they
// name, never for the mailbox. An empty search term once stood in for the question. It matches every mail, so each such search
// read all texts.
import { sql, type RawBuilder, type Transaction } from 'kysely'
import type { Database } from '../../config/database'
import { textArray } from '../../db/repositories/emailMessage'
import { emailSearchCandidates, type EmailSearchInput } from '../EmailWorkspaceSearch'
import { emailRecognizedAsSpam } from '../email-index/EmailIndexSource'
import { emailSearchTermVariants, wholeWordMails } from './emailSearchTerms'

/** Passages taken from the vector index, as in the search of past chats. The answer says how far the search by meaning went. */
export const NEAREST_PASSAGES = 600
/** A period with more mails is searched over the two indexes. Comparing its mails one by one would cost more. A person's mails
 * always are compared. */
export const PERIOD_MAILS = 2000
/** A word is common when it stands in three of a hundred mails of a sample of those this user may read. */
const SAMPLE = 800, COMMON = 24

export type QuestionMail = { id: string; body_hash: string | null; updated_at: Date; effective_at: Date | null; noise_level: string | null; score: number | null }
export type QuestionWord = { word: string; common: boolean }
export type QuestionVector = { provider: string; model: string; dimensions: number; vector: readonly number[] }
type Scope = {
  tenantId: string
  accountIds: readonly string[]
  /** Mailbox rights and correspondence alone: without NoAI and without the filters of the read. */
  mailbox: RawBuilder<unknown>
  /** NoAI and deletion of the source. */
  aiAllowed: RawBuilder<unknown>
  /** The whole predicate over `em`: rights, NoAI, deletion and every filter of the read. Nothing is named without it. */
  where: RawBuilder<unknown>
  effectiveAt: RawBuilder<unknown>
  noiseLevel: RawBuilder<unknown>
  /** The filters leave few mails: a person's, or those of a time range. */
  narrow?: 'person' | 'period'
  /** The time range alone. */
  period: RawBuilder<unknown>
}

/** The words of a question as the word index stores them. */
export const questionLexemes = (question: string) => sql<string[]>`tsvector_to_array(to_tsvector('simple',public.unaccent(${question})))`
/** Written "ASMOE" also finds "ASMÖ", as in every mail search. */
const holds = (word: string) => sql`search_vector @@ (${sql.join(emailSearchTermVariants([word]).map(form => sql`quote_literal(${sql.lit(form)}::text)::tsquery`), sql` || `)})`

/** Which words are common in the user's own mail. Looking up a common word reads much of the mailbox and tells no mail apart.
 * Only mails this user may read are asked: statistics of the whole table would tell what others write about. In a mailbox
 * smaller than the sample no word is left out. IDs are random, so the first ones are spread over all years. */
async function weighWords(trx: Transaction<Database>, scope: Scope, lexemes: readonly string[]): Promise<QuestionWord[]> {
  const words = lexemes.filter(word => word.length > 1)
  if (!words.length) return []
  const { rows } = await sql<{ word: string; mails: number; sampled: number }>`WITH picked AS MATERIALIZED (
      SELECT mail.id FROM (SELECT DISTINCT user_id FROM public.integration_account WHERE tenant_id=${scope.tenantId}::uuid AND id=ANY(${textArray([...scope.accountIds])}::uuid[])) owner
      CROSS JOIN LATERAL (SELECT id FROM public.email_message WHERE tenant_id=${scope.tenantId}::uuid AND user_id=owner.user_id AND deleted_at IS NULL ORDER BY id LIMIT ${sql.lit(SAMPLE)}) mail LIMIT ${sql.lit(SAMPLE)})
    SELECT held.word,count(*)::int AS mails,(SELECT count(*)::int FROM picked) AS sampled FROM public.email_message em
    CROSS JOIN LATERAL unnest(tsvector_to_array(em.search_vector)) held(word)
    WHERE em.id=ANY(ARRAY(SELECT id FROM picked)) AND ${scope.mailbox} AND ${scope.aiAllowed} AND held.word=ANY(${textArray(emailSearchTermVariants(words))}) GROUP BY held.word`.execute(trx)
  const mails = new Map(rows.map(row => [row.word, row.mails]))
  return words.map(word => {
    const held = rows[0]?.sampled === SAMPLE ? emailSearchTermVariants([word]).reduce((sum, form) => sum + (mails.get(form) ?? 0), 0) : 0
    return { word, common: held >= COMMON }
  })
}

/** Every further word adds to the score, so a mail with all of them leads, and a rare word such as a name counts more than
 * several everyday ones. Only the given mails count for how rare a word is. */
function scoreWords(rows: readonly (QuestionMail & { held: string[] })[], words: readonly string[]): QuestionMail[] {
  const forms = new Map<string, string>(words.flatMap(word => emailSearchTermVariants([word]).map((form): [string, string] => [form, word])))
  const held = rows.map(row => [...new Set(row.held.flatMap(form => forms.get(form) ?? []))]), count = new Map<string, number>()
  for (const word of held.flat()) count.set(word, (count.get(word) ?? 0) + 1)
  return rows.map(({ held: _held, ...mail }, at) => ({ ...mail, score: held[at]!.reduce((sum, word) => sum + 1 / count.get(word)!, 0) }))
    .filter(mail => mail.score > 0).sort((a, b) => b.score - a.score || (a.id < b.id ? 1 : -1))
}

export type TermMail = QuestionMail & { subject: string | null; from_email_norm: string | null; from_name: string | null; match_subject: boolean; match_sender: boolean
  match_phrase: boolean; full_word: boolean; spam: boolean; hit_kinds: string[]; matched_terms: number[]; forms: string[]; named: string[]; automatic: boolean }
/** The mails that hold search terms, named by the one mail search that the mail lists of the user ask too: parts of words, whole
 * words and recipients. One statement names them, checks the rights and reads what their order needs. No text is read here. */
export async function mailsByTerms(trx: Transaction<Database>, scope: Pick<Scope, 'where' | 'effectiveAt'>, input: EmailSearchInput & {
  words: string; phrase: string; /** Set for an order by time: whole words count in all their forms. */ forms?: readonly string[]
  subjectMatch: RawBuilder<unknown>; senderMatch: RawBuilder<unknown> }): Promise<TermMail[]> {
  const hits = await emailSearchCandidates('complete', input)
  // Whole words are among the hits already. The index names them for less than a look at each hit.
  const stands = (query: string) => sql`MATERIALIZED (SELECT word.id FROM public.email_message word WHERE word.tenant_id=${input.tenantId}::uuid AND word.search_vector @@ ${query}::tsquery)`
  const alone = input.forms || input.phrase === input.words
  const { rows } = await sql<TermMail>`WITH hit AS MATERIALIZED (${hits}), word_mail AS ${input.forms ? sql`MATERIALIZED (${wholeWordMails(input.tenantId, sql`ARRAY(SELECT id FROM hit)`, input.phrase, input.forms)})`
    : stands(input.words)}${alone ? sql`` : sql`, phrase_mail AS ${stands(input.phrase)}`}
    SELECT mail.*,hit.hit_kinds,hit.matched_terms,hit.forms,hit.named,mail.id IN (SELECT id FROM word_mail) AS full_word,
      ${alone ? sql`false` : sql`mail.id IN (SELECT id FROM phrase_mail)`} AS match_phrase
    FROM hit CROSS JOIN LATERAL (SELECT em.id,em.body_hash,em.updated_at,${scope.effectiveAt} AS effective_at,NULL::text AS noise_level,NULL::float8 AS score,em.subject,em.from_email_norm,em.from_name,
      ${input.subjectMatch} AS match_subject,${input.senderMatch} AS match_sender,${emailRecognizedAsSpam('em')} AS spam,em.is_auto_generated AS automatic
      -- Each hit is looked up once by its key. As a join, the planner compared every hit with every mail.
      FROM public.email_message em WHERE em.id=hit.id AND ${scope.where} OFFSET 0) mail`.execute(trx)
  // One word is its own phrase. It is looked up once.
  return input.phrase === input.words ? rows.map(row => ({ ...row, match_phrase: row.full_word })) : rows
}
/** Several terms are alternatives: a mail that holds more of them comes first. Then where a term stands, then the time. */
export const termTier = (mail: TermMail) => mail.match_subject || mail.match_sender ? 0 : mail.match_phrase && mail.full_word ? 1 : mail.full_word ? 2 : 3

/** Every mail of a person or period, newest first, and the words of the question it holds. Undefined: too many for a period. */
async function mailsWithin(trx: Transaction<Database>, scope: Scope, lexemes: readonly string[]): Promise<(QuestionMail & { held: string[] })[] | undefined> {
  if (scope.narrow === 'period') {
    const { rows: [size] } = await sql<{ mails: number }>`SELECT count(*)::int AS mails FROM (SELECT 1 FROM public.email_message em WHERE ${scope.mailbox} AND ${scope.period} LIMIT ${sql.lit(PERIOD_MAILS + 1)}) counted`.execute(trx)
    if (size!.mails > PERIOD_MAILS) return undefined
  }
  const { rows } = await sql<QuestionMail & { held: string[] }>`WITH scope AS MATERIALIZED (${light(scope)} WHERE ${scope.where})
    SELECT scope.*,NULL::float8 AS score,ARRAY(SELECT word FROM unnest(tsvector_to_array(mail.search_vector)) word WHERE word=ANY(${textArray(emailSearchTermVariants(lexemes))})) AS held
    FROM scope JOIN public.email_message mail ON mail.id=scope.id ORDER BY scope.effective_at DESC,scope.id DESC`.execute(trx)
  return rows
}

/** How close the stored passages of these mails are to the question. */
async function closenessOf(trx: Transaction<Database>, scope: Scope, ids: readonly string[], question: QuestionVector): Promise<Map<string, number>> {
  const { rows } = await sql<{ id: string; score: number }>`SELECT ref.object_id AS id,-min(passage.vector_data <=> ${vectorOf(question)})::float8 AS score
    FROM public.object_ref ref JOIN public.prepared_chunk_embedding passage ON passage.object_ref_id=ref.id AND ${mailPassage(scope.tenantId)}
    WHERE ref.tenant_id=${scope.tenantId}::uuid AND ref.object_type='email_message' AND ref.deleted_at IS NULL AND NOT ref.no_ai_usage AND ref.object_id=ANY(${textArray([...ids])}::uuid[])
    GROUP BY ref.object_id`.execute(trx)
  return new Map(rows.map(row => [row.id, row.score]))
}
const vectorOf = (question: QuestionVector) => sql`${`[${question.vector.join(',')}]`}::vector(1536)`

/** The mails with at least one uncommon word of the question, over the word index. */
async function mailsByWords(trx: Transaction<Database>, scope: Scope, words: QuestionWord[]): Promise<{ words: QuestionWord[]; mails: QuestionMail[] }> {
  const rare = words.filter(({ common }) => !common).map(({ word }) => word)
  if (!rare.length) return { words, mails: [] }
  const { rows } = await sql<QuestionMail & { held: string[] }>`WITH held AS MATERIALIZED (SELECT id,array_agg(word) AS words FROM (${sql.join(rare.map(word => sql`
      SELECT id,${sql.lit(word)}::text AS word FROM public.email_message WHERE tenant_id=${scope.tenantId}::uuid AND ${holds(word)}`), sql` UNION ALL `)}) hit GROUP BY id)
    ${light(scope, sql`,held.words AS held`)} JOIN held ON held.id=em.id WHERE em.id=ANY(ARRAY(SELECT id FROM held)) AND ${scope.where}`.execute(trx)
  return { words, mails: scoreWords(rows, rare) }
}

const indexedMails = (tenantId: string) => sql`SELECT ref.object_id FROM public.object_ref ref WHERE ref.tenant_id=${tenantId}::uuid AND ref.object_type='email_message'
  AND ref.deleted_at IS NULL AND NOT ref.no_ai_usage AND ref.id=ANY(ARRAY(SELECT DISTINCT passage.object_ref_id FROM public.prepared_chunk_embedding passage WHERE ${storedPassage(tenantId)}))`

const MEANING_SETTINGS = { 'hnsw.iterative_scan': 'relaxed_order', 'hnsw.ef_search': String(NEAREST_PASSAGES) }
/** The latest mails within the filters, or the oldest, only as many as the page needs. */
async function mailsInTime(trx: Transaction<Database>, scope: Scope, order: TimeOrder): Promise<QuestionMail[]> {
  const direction = order.oldest ? sql`ASC` : sql`DESC`
  const { rows } = await sql<QuestionMail>`${light(scope, sql`,NULL::float8 AS score`)} WHERE em.tenant_id=${scope.tenantId}::uuid AND ${scope.where}
    ORDER BY ${scope.effectiveAt} ${direction},em.id ${direction} LIMIT ${sql.lit(order.limit)}`.execute(trx)
  return rows
}
/** An order by time that was asked for. The limit is one mail more than the page needs, so that it shows whether more follow. */
export type TimeOrder = { oldest: boolean; limit: number }

/** compared: how the passages were read. `all` compared every indexed mail within the filters, `nearest` the closest ones. */
type MeaningFound = { compared: 'none' | 'nearest' | 'all'; mails: QuestionMail[] }
/** The mails with the closest passages, over the vector index. */
async function mailsByMeaning(trx: Transaction<Database>, scope: Scope, question: QuestionVector): Promise<MeaningFound> {
  const vector = vectorOf(question)
  const { rows } = await sql<QuestionMail & { passages: number }>`WITH near AS MATERIALIZED (
      SELECT passage.object_ref_id,passage.vector_data <=> ${vector} AS distance FROM public.prepared_chunk_embedding passage
      WHERE ${mailPassage(scope.tenantId)}
        -- Inside the index scan, so that mails which may not be named never use up the places.
        AND (SELECT true FROM public.object_ref ref JOIN public.email_message em ON em.tenant_id=ref.tenant_id AND em.id=ref.object_id
          WHERE ref.id=passage.object_ref_id AND ref.tenant_id=${scope.tenantId}::uuid AND ref.object_type='email_message'
            AND ref.deleted_at IS NULL AND NOT ref.no_ai_usage AND ${scope.where} LIMIT 1)
      ORDER BY binary_quantize(passage.vector_data::vector(1536))::bit(1536) <~> binary_quantize(${vector})::bit(1536)
      LIMIT ${sql.raw(String(NEAREST_PASSAGES))}
    ), scored AS MATERIALIZED (SELECT ref.object_id AS id,-min(near.distance)::float8 AS score
      FROM near JOIN public.object_ref ref ON ref.id=near.object_ref_id AND ref.tenant_id=${scope.tenantId}::uuid GROUP BY ref.object_id)
    ${light(scope, sql`,scored.score,(SELECT count(*)::int FROM near) AS passages`)} JOIN scored ON scored.id=em.id
      WHERE em.id=ANY(ARRAY(SELECT id FROM scored)) AND ${scope.where} ORDER BY scored.score DESC,em.id DESC`.execute(trx)
  if (rows[0]?.passages === NEAREST_PASSAGES) return { compared: 'nearest', mails: rows.map(({ passages: _passages, ...mail }) => mail) }
  // The index scan ends after hnsw.max_scan_tuples, so a filter that few mails pass gets fewer than asked for. Then all of
  // theirs are compared, as in the search of past chats.
  const { rows: mails } = await sql<QuestionMail>`WITH allowed AS MATERIALIZED (${light(scope)} WHERE em.id=ANY(ARRAY(${indexedMails(scope.tenantId)})) AND ${scope.where})
    SELECT allowed.*,(SELECT -min(passage.vector_data <=> ${vector})::float8 FROM public.object_ref ref JOIN public.prepared_chunk_embedding passage ON passage.object_ref_id=ref.id
      WHERE ref.tenant_id=${scope.tenantId}::uuid AND ref.object_type='email_message' AND ref.object_id=allowed.id AND ${mailPassage(scope.tenantId)}) AS score
    FROM allowed ORDER BY score DESC NULLS LAST,id DESC`.execute(trx)
  return { compared: 'all', mails }
}
/** Only these vectors are in the index. */
const inMeaningIndex = (question: QuestionVector) => question.provider === 'openai' && question.model === 'text-embedding-3-small' && question.dimensions === 1536
/** These conditions repeat the partial index idx_prepared_chunk_embedding_bq_hnsw_oa3s_v1 word for word. */
const mailPassage = (tenantId: string) => sql`${storedPassage(tenantId)} AND vector_dims(passage.vector_data)=1536`
/** The same without the last condition, which loads each vector. */
const storedPassage = (tenantId: string) => sql`passage.tenant_id=${tenantId}::uuid AND passage.object_type='email_message'
  AND passage.is_current AND passage.status='ready' AND passage.invalidated_at IS NULL AND passage.embedding_provider='openai'
  AND passage.embedding_model='text-embedding-3-small' AND passage.embedding_dim=1536`

/** What the order and the continuation need of a mail. No text is read for it. */
const light = (scope: Scope, more = sql``) => sql`SELECT em.id,em.body_hash,em.updated_at,${scope.effectiveAt} AS effective_at,${scope.noiseLevel} AS noise_level${more}
    FROM public.email_message em`

/** One order out of both lists: a mail high in one of them or found by both leads (reciprocal rank fusion, as in the ranking).
 * Mails with the same score share a rank. Fifty mails that only hold the same name were once ranked by their random IDs.
 * The noise policy of the read moves bulk mail down in the whole list. Mails without a score stay behind, newest first. */
export function inOneOrder({ words, meaning, others }: QuestionFound, share: (mail: QuestionMail) => number): QuestionMail[] {
  const mails = new Map<string, QuestionMail>(), points = new Map<string, number>()
  for (const list of [words?.mails ?? [], meaning.mails, others]) {
    let rank = 0
    list.forEach((mail, at) => {
      if (mail.score !== list[at - 1]?.score) rank = at
      if (!mails.has(mail.id)) mails.set(mail.id, mail)
      if (mail.score != null) points.set(mail.id, (points.get(mail.id) ?? 0) + 1 / (60 + rank + 1))
    })
  }
  const total = new Map([...mails.values()].map(mail => [mail.id, (points.get(mail.id) ?? 0) * share(mail)]))
  return [...mails.values()].sort((a, b) => total.get(b.id)! - total.get(a.id)! || Number(b.effective_at ?? 0) - Number(a.effective_at ?? 0) || (a.id < b.id ? 1 : -1))
}

type Read = <T>(stage: string, settings: Record<string, string>, read: (trx: Transaction<Database>) => Promise<T>) => Promise<{ ok: true; found: T } | { ok: false; error: unknown }>
export type QuestionFound = {
  /** Every mail within the filters is among them. */
  whole: boolean
  words?: { words: QuestionWord[]; mails: QuestionMail[] }
  meaning: MeaningFound
  /** Of a person or period: also the mails that neither a word nor the meaning names. */
  others: QuestionMail[]
  /** In order of time already, and only as far as the page needs. */
  inTime?: QuestionMail[]
}
/** Runs the parts side by side. Each reads on its own, so one that fails takes nothing with it. Nothing is left: its error. */
export async function findQuestionMails(read: Read, scope: Scope & { /** `where` without the search for the person's mails. */ whereNamed: RawBuilder<unknown> },
  lexemes: readonly string[], embedding: Promise<QuestionVector | null>, order?: TimeOrder): Promise<QuestionFound> {
  // Asked for the latest without a topic: the plain list of time. A topic is never guessed from the words of the question.
  const byTime = async (order: TimeOrder): Promise<QuestionFound> => {
    const latest = await read('question_latest_ms', {}, trx => mailsInTime(trx, scope, order))
    if (!latest.ok) throw latest.error
    return { whole: false, meaning: { compared: 'none', mails: [] }, others: [], inTime: latest.found }
  }
  if (order && !scope.narrow) return byTime(order)
  const weighing = read('question_common_words_ms', {}, trx => weighWords(trx, scope, lexemes))
  const listed = scope.narrow ? await read('question_scope_ms', {}, trx => mailsWithin(trx, scope, lexemes)) : undefined
  if (listed && !listed.ok) throw listed.error
  if (listed?.found) {
    const others = listed.found.map(({ held: _held, ...mail }) => mail), question = usable(await embedding)
    const close = question && others.length ? await read('question_meaning_ms', {}, trx => closenessOf(trx, scope, others.map(mail => mail.id), question)) : undefined
    const mails = close?.ok ? others.flatMap(mail => close.found.has(mail.id) ? [{ ...mail, score: close.found.get(mail.id)! }] : []).sort((a, b) => b.score - a.score || (a.id < b.id ? 1 : -1)) : []
    const weighed = await weighing, words = weighed.ok ? weighed.found : []
    return { whole: true, words: { words, mails: scoreWords(listed.found, words.filter(({ common }) => !common).map(({ word }) => word)) }, meaning: { compared: close?.ok || question && !others.length ? 'all' : 'none', mails }, others }
  }
  if (order) return byTime(order)
  const named = { ...scope, where: scope.whereNamed }
  const [words, meaning] = await Promise.all([weighing.then(weighed => weighed.ok ? read('question_words_ms', {}, trx => mailsByWords(trx, named, weighed.found)) : weighed),
    embedding.then(usable).then(question => question ? read('question_meaning_ms', MEANING_SETTINGS, trx => mailsByMeaning(trx, named, question)) : undefined)])
  if (!words.ok && !meaning?.ok) throw words.error
  return { whole: false, words: words.ok ? words.found : undefined, meaning: meaning?.ok ? meaning.found : { compared: 'none', mails: [] }, others: [] }
}
const usable = (question: QuestionVector | null) => question && inMeaningIndex(question) ? question : null

/** What the search covered, in plain words. A part that did not finish is named, never hidden. */
export function questionCoverage({ found, sourcesMissing, unranked, order }: { found: QuestionFound; sourcesMissing: boolean; unranked: boolean
  order: 'found' | 'closeness_not_time' | 'nothing_found' | 'no_word' }): string[] {
  const listed = (common: boolean) => (found.words?.words ?? []).filter(word => word.common === common).map(({ word }) => `"${word}"`).join(', ')
  if (found.inTime) return ['All mails within the filters in order of time. No topic was given: to get the latest on a topic, name it in topic_terms.']
  const { compared, mails } = found.meaning, inTime = 'All mails within the filters are listed in order of time.'
  return [
    ...(order === 'closeness_not_time' ? ['Ordered by closeness to the question, not by time as asked.'] : []),
    ...(found.whole ? ['Every mail within the filters is listed. The words and the meaning of the question leave none out.'] : [
      !found.words ? 'The search by words did not finish. Mails that only share words with the question can be missing.'
        : listed(false) ? `By words: all imported mail within the filters was searched for ${listed(false)}.` : 'By words: the question has no word that tells mails apart.',
      ...(listed(true) ? [`Too common to search: ${listed(true)}. To require one of them, repeat the read with topic_terms.`] : [])]),
    ...(compared === 'none' ? ['The meaning of the question could not be compared this time.' + (found.whole ? '' : ' Mails that say the same in other words can be missing.')]
      : found.whole || order === 'no_word' ? [] : [(compared === 'all' ? `By meaning: all ${mails.length} mails within the filters that have a meaning index were compared.`
        : `By meaning: the ${NEAREST_PASSAGES} closest passages were taken.`) + ' Only mails with a meaning index are compared, all others are found by their words.']),
    ...(order === 'nothing_found' ? [`No mail was found that way. ${inTime}`] : order === 'no_word' ? [inTime] : []),
    ...(sourcesMissing ? ['Mails that stored knowledge points to could not be looked up.'] : []),
    ...(unranked ? ['Matching passages could not be read this time.'] : []),
  ]
}
