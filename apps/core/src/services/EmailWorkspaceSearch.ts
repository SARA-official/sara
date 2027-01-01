import { sql, type RawBuilder } from 'kysely'
import { mailboxReadAccountPredicate } from './MailboxReadAccess'
import { emailMessageAiAllowedPredicate, MAIL_PROVIDERS } from './MailIdentityService'
import { emailSpeakerSourceHashSql } from './EmailMessageSpeakerViewService'
import { stripHtml } from './EmailMessageNormalizationService'
import { currentStepTimingsSnapshot, recordStepTiming, stepScopedMemo } from '../ai-employees/canonical/runtime/stepTimings'
import { emailWordForms, formWords, senderNames, wholeWordsQuery, wordStartQuery, type WordForms } from './retrieval/emailSearchTerms'

export type EmailSearchMode = 'complete' | 'relevant'
export type EmailSearchHitCounts = { total: number; word: number; substring_only: number; recipient: number }
export type EmailSearchCandidate = {
  id: string; message_id: string; received_at: Date | null; ingested_at: Date | null
  hit_kinds: string[]; sparse_score: number
  /** Positions in `alternatives`, counted from 1. */
  matched_terms: number[]
  /** The other forms of the searched words that this mail holds. Read only for a caller that gives `onWordForms`. */
  forms: string[]
  /** Searched words that turned out to be a sender's name: no other forms of them were searched. The same in every row. */
  named: string[]
}
export type EmailSearchInput = {
  executor: any
  tenantId: string
  userId: string
  literal: string
  /** Separate search terms of which any one may match. Without them `literal` is the one term. */
  alternatives?: string[]
  accounts?: string[]
  from?: Date | null
  toExclusive?: Date | null
  compiledQuery?: string
  /** Told which words have other forms to search, and which. Each row's `named` takes the names out again. */
  onWordForms?: (searched: WordForms[]) => void
}

const MIN_ACCOUNTS_FOR_HASHED_DOCUMENT_EXCLUSION = 8
const MISSING_DOCUMENT_PAGE_SIZE = 250

export function emailSearchHitCounts(rows: readonly { hit_kinds: readonly string[] }[]): EmailSearchHitCounts {
  const counts = { total: rows.length, word: 0, substring_only: 0, recipient: 0 }
  for (const row of rows) {
    if (!Array.isArray(row.hit_kinds)) throw new Error('Email search hit provenance is unavailable')
    if (row.hit_kinds.includes('word')) counts.word++
    if (row.hit_kinds.includes('substring') && !row.hit_kinds.includes('word')) counts.substring_only++
    if (row.hit_kinds.includes('recipient')) counts.recipient++
  }
  return counts
}

export function emailSearchCoverage(matched: EmailSearchHitCounts, returned: EmailSearchHitCounts) {
  const omitted = Object.fromEntries(Object.keys(matched).map(key => [key,
    matched[key as keyof EmailSearchHitCounts] - returned[key as keyof EmailSearchHitCounts],
  ])) as EmailSearchHitCounts
  if (Object.values(omitted).some(value => value < 0)) throw new Error('Email search coverage does not match its result page')
  return { matched, returned, omitted,
    fact: `Matched ${matched.total} authorized messages: ${matched.word} word, ${matched.substring_only} substring-only, ${matched.recipient} recipient (recipient overlaps other kinds). Returned ${returned.total}; ${omitted.total} not shown. Continue with next_cursor or mode complete for all matches.` }
}

/** Verify the current transaction actor for both discovery and reused matches. */
async function emailSearchContext(input: EmailSearchInput) {
  const context = await sql<{ tenant: string | null; actor: string | null; needle: string }>`
    SELECT public.app_current_tenant_id() tenant, public.app_current_user_id() actor,
      lower(${input.literal}) needle
  `.execute(input.executor)
  const session = context.rows[0]
  if (!session?.tenant || session.tenant !== input.tenantId || !input.userId || session.actor !== input.userId) {
    throw new Error('Email search requires the verified tenant and mailbox actor')
  }
  const accounts = input.accounts ?? []
  const accountFilter = accounts.length ? sql<boolean>`em.source_account_id=ANY(${accounts}::uuid[])` : sql<boolean>`TRUE`
  const readableAccount = mailboxReadAccountPredicate('a', input.userId)
  const authority = sql<boolean>`EXISTS (SELECT 1 FROM public.integration_account a
        WHERE a.id=em.source_account_id AND a.tenant_id=em.tenant_id AND a.user_id=em.user_id
          AND ${readableAccount})`
  const literal = input.literal.length >= 2 && input.literal.startsWith('"') && input.literal.endsWith('"')
    ? input.literal.slice(1, -1) : input.literal
  const needle = session.needle.startsWith('"') && session.needle.endsWith('"')
    ? session.needle.slice(1, -1) : session.needle
  return { session, accounts, accountFilter, authority, readableAccount, literal, needle }
}

/** Check document capture once per search step and scan all missing documents if needed. */
export async function emailSearchMissingDocumentMatches(input: EmailSearchInput): Promise<string[]> {
  if (input.alternatives && input.alternatives.length > 1) {
    const found = new Set<string>()
    for (const literal of input.alternatives)
      for (const id of await emailSearchMissingDocumentMatches({ ...input, literal, alternatives: undefined })) found.add(id)
    return [...found]
  }
  const { session, accounts, accountFilter, authority, readableAccount, needle } = await emailSearchContext(input)
  let scanned = false
  const result = stepScopedMemo(JSON.stringify([session.tenant, session.actor, needle, input.accounts ?? [], input.from ?? null, input.toExclusive ?? null]), async () => {
    scanned = true
    recordStepTiming('email_search.missing_document_scans',
      (currentStepTimingsSnapshot()['email_search.missing_document_scans'] ?? 0) + 1)
    const capture = await sql<{ maintained: boolean }>`SELECT EXISTS (
      SELECT 1 FROM pg_catalog.pg_trigger
      WHERE tgrelid = 'public.email_message'::regclass
        AND tgname = 'email_workspace_visible_document_capture'
        AND tgenabled = 'A'
    ) AS maintained`.execute(input.executor)
    if (capture.rows[0]?.maintained === true) return []

    let broad = false
    if (input.from == null && input.toExclusive == null
      && (accounts.length === 0 || accounts.length >= MIN_ACCOUNTS_FOR_HASHED_DOCUMENT_EXCLUSION)) {
      const verified = await sql<{ broad: boolean }>`SELECT EXISTS (
        SELECT 1 FROM public.integration_account a
        WHERE a.tenant_id=${session.tenant}::uuid AND ${readableAccount}
          AND a.provider IN (${sql.join(MAIL_PROVIDERS)})
          AND ${accounts.length ? sql`a.id=ANY(${accounts}::uuid[])` : sql`TRUE`}
        OFFSET ${MIN_ACCOUNTS_FOR_HASHED_DOCUMENT_EXCLUSION - 1}
      ) AS broad`.execute(input.executor)
      broad = verified.rows[0]?.broad === true
    }
    // Both IDs are non-null primary keys. For broad scopes, PostgreSQL can hash the RLS-visible IDs once per page query.
    const missingDocument = broad
      ? sql<boolean>`em.id NOT IN (SELECT d.message_id FROM public.email_workspace_visible_document d)`
      : sql<boolean>`NOT EXISTS (SELECT 1 FROM public.email_workspace_visible_document d WHERE d.message_id=em.id)`
    const datedAccounts = accounts.length > 0 && (input.from != null || input.toExclusive != null)
    const missingMatches: string[] = []
    let afterId: string | null = null
    while (true) {
      const after = sql`(${afterId}::uuid IS NULL OR em.id>${afterId}::uuid)`
      const pageOrder = sql`ORDER BY em.id LIMIT ${sql.lit(MISSING_DOCUMENT_PAGE_SIZE)}`
      // Bind all leading index columns from the verified mailbox before applying the date range.
      // OFFSET 0 keeps the account-driven scan parameterized even when there are several accounts.
      const missingPage = datedAccounts ? sql`
        WITH missing_page AS MATERIALIZED (
          SELECT em.id,em.tenant_id,em.user_id,em.source_account_id,em.subject,em.snippet,
            em.from_name,em.from_email_norm,em.from_addr,em.to_emails_norm,em.cc_emails_norm,
            em.body_html,em.body_text,em.body_clean_text,em.speaker_source_hash,
            em.sent_at,em.received_at,em.ingested_at,em.in_reply_to,em."references",em.message_id_header
          FROM public.integration_account a
          CROSS JOIN LATERAL (
            SELECT em.* FROM public.email_message em
            WHERE em.tenant_id=a.tenant_id AND em.user_id=a.user_id AND em.source_account_id=a.id
              ${input.from != null ? sql`AND em.received_at>=${input.from}::timestamptz` : sql``}
              ${input.toExclusive != null ? sql`AND em.received_at<${input.toExclusive}::timestamptz` : sql``}
              AND ${after}
              AND ${emailMessageAiAllowedPredicate('em')}
              AND ${missingDocument}
            OFFSET 0
          ) em
          WHERE a.tenant_id=${session.tenant}::uuid AND a.id=ANY(${accounts}::uuid[])
            AND ${readableAccount}
          ${pageOrder}
        )` : sql``
      const page: { rows: Array<{ id: string; headers: string; body_html: string | null;
        body_text: string | null; body_clean_text: string | null; view_text: string | null }> } = await sql<any>`
        ${missingPage}
        SELECT em.id,lower(coalesce(em.subject,'')||E'\n'||coalesce(em.snippet,'')||E'\n'||
          coalesce(em.from_name,'')||E'\n'||coalesce(em.from_email_norm,'')||E'\n'||
          coalesce(em.from_addr::text,'')||E'\n'||coalesce(em.to_emails_norm::text,'')||E'\n'||
          coalesce(em.cc_emails_norm::text,'')) headers,
          em.body_html,em.body_text,em.body_clean_text, speaker.view_text
        FROM ${datedAccounts ? sql`missing_page` : sql`public.email_message`} em
        LEFT JOIN LATERAL (
          SELECT v.view_text FROM public.email_message_speaker_view v
          WHERE v.tenant_id=em.tenant_id AND v.user_id=em.user_id
            AND v.source_account_id=em.source_account_id AND v.email_message_id=em.id
            AND v.segments_version=3 AND v.source_hash=${emailSpeakerSourceHashSql('em')}
            AND v.view_hash=encode(sha256(convert_to(v.view_text,'UTF8')),'hex')
          ORDER BY v.observed_at DESC,v.id DESC LIMIT 1
        ) speaker ON TRUE
        ${datedAccounts ? sql`ORDER BY em.id` : sql`
          WHERE em.tenant_id=${session.tenant}::uuid AND ${authority} AND ${accountFilter}
            AND ${emailMessageAiAllowedPredicate('em')}
            AND (${input.from ?? null}::timestamptz IS NULL OR em.received_at>=${input.from ?? null}::timestamptz)
            AND (${input.toExclusive ?? null}::timestamptz IS NULL OR em.received_at<${input.toExclusive ?? null}::timestamptz)
            AND ${after}
            AND ${missingDocument}
          ${pageOrder}`}
      `.execute(input.executor)
      if (!page.rows.length) break
      const texts = page.rows.map(row => row.view_text ?? (row.body_html ? stripHtml(row.body_html) : row.body_text ?? row.body_clean_text ?? ''))
      // Use PostgreSQL lower rather than a second locale/case-folding definition.
      const normalized = await sql<{ index: number; body: string }>`SELECT ord::integer AS index,lower(value) body
        FROM unnest(${texts}::text[]) WITH ORDINALITY AS bodies(value,ord)`.execute(input.executor)
      for (const row of normalized.rows) {
        const source = page.rows[row.index - 1]
        if (`${source.headers}\n${row.body}`.includes(needle)) missingMatches.push(source.id)
      }
      afterId = page.rows[page.rows.length - 1].id
      if (page.rows.length < MISSING_DOCUMENT_PAGE_SIZE) break
    }
    return missingMatches
  })
  if (!scanned) recordStepTiming('email_search.missing_document_scan_reuses',
    (currentStepTimingsSnapshot()['email_search.missing_document_scan_reuses'] ?? 0) + 1)
  return result
}

/** One relation for both presentations. Reuse missing matches only within the
 * same read and search scope; current authorization is checked on every page.
 * A word also finds its other grammatical forms ("cartons" a mail that says "carton"): the same search function is asked for
 * them as whole words, so rights, mailbox, NoAI and dates hold as for the word as written. Those mails rank like parts of
 * words, behind the word as written.
 */
export async function emailSearchCandidates(
  mode: EmailSearchMode,
  input: EmailSearchInput & { missingMatches?: string[] },
): Promise<RawBuilder<EmailSearchCandidate>> {
  if (mode !== 'complete' && mode !== 'relevant') throw new Error('Unsupported email search mode')
  const { session, accounts, accountFilter, authority, literal } = await emailSearchContext(input)
  const missingMatches = input.missingMatches ?? await emailSearchMissingDocumentMatches(input)
  // One joined text requires every word of every term in the same mail and so reported a false zero.
  const terms = input.alternatives?.length ? [...new Set(input.alternatives)] : [input.literal]
  // The account list goes on the join below, not into the function. Inside it, the list turns the
  // indexed text lookup into a scan: 'Rechnung' took over 25 s with it and 0.7 s without, for the
  // same 4,740 mails. The function still admits only the actor's own and granted mailboxes.
  const rankQuery = input.compiledQuery !== undefined ? sql`${input.compiledQuery}::tsquery`
    : sql`coalesce((SELECT to_tsquery('simple',string_agg(quote_literal(word)||':*',' & ' ORDER BY word))
        FROM unnest(tsvector_to_array(to_tsvector('simple',public.unaccent(${literal})))) words(word)),''::tsquery)`
  const searched = await emailWordForms(input.executor, session.tenant, terms)
  input.onWordForms?.(searched)
  const formsOf = new Map(searched.map(({ word, forms }) => [word, forms]))
  const everyForm = [...new Set(searched.flatMap(({ forms }) => forms))]
  const search = (literal: string) => sql`public.sara_email_search_candidates_v2(
        ${input.tenantId}::uuid,${input.userId}::uuid,${literal},'{}'::uuid[],
        ${input.from ?? null}::timestamptz,${input.toExclusive ?? null}::timestamptz,NULL::text)`
  const asWritten = (word: string) => sql`SELECT id,received_at,ingested_at FROM ${search(wordStartQuery(word))}`
  const inForms = (word: string) => sql`SELECT id,received_at,ingested_at FROM ${search(wholeWordsQuery(formsOf.get(word)!))}
        WHERE NOT EXISTS (SELECT 1 FROM sender_name WHERE sender_name.word=${word})`
  const formed = terms.flatMap((term, index) => {
    const words = formWords(term)
    if (!words.some(word => formsOf.has(word))) return []
    // Several words of one term all have to stand in the mail, each as written or in a form.
    const each = words.length === 1 ? inForms(words[0]!) : sql.join(words.map(word => formsOf.has(word)
      ? sql`(${asWritten(word)} UNION ${inForms(word)})` : sql`(${asWritten(word)})`), sql` INTERSECT `)
    return [sql`SELECT id,received_at,ingested_at,ARRAY['word']::text[],${sql.lit(index + 1)}::int,true FROM (${each}) formed_hit`]
  })
  return sql<EmailSearchCandidate>`
    WITH written AS MATERIALIZED (
      ${sql.join(terms.map((term, index) => sql`SELECT id,received_at,ingested_at,hit_kinds,${sql.lit(index + 1)}::int AS term FROM ${search(term)}`), sql` UNION ALL `)}
    ), sender_name AS MATERIALIZED (
      ${formed.length ? senderNames(session.tenant, sql`written`, [...formsOf.keys()]) : sql`SELECT NULL::text AS word WHERE FALSE`}
    ), candidates AS MATERIALIZED (
      ${sql.join([sql`SELECT written.*,false AS formed FROM written`, ...formed], sql` UNION ALL `)}
      UNION ALL
      SELECT em.id,em.received_at,em.ingested_at,ARRAY['substring']::text[],NULL::int,false
      FROM public.email_message em WHERE em.tenant_id=${session.tenant}::uuid
        AND em.id=ANY(${missingMatches}::uuid[]) AND ${authority} AND ${accountFilter}
        AND ${emailMessageAiAllowedPredicate('em')}
    ), deduplicated AS (
      SELECT c.id,c.received_at,c.ingested_at,array_agg(DISTINCT kind ORDER BY kind) hit_kinds,
        coalesce(array_agg(DISTINCT c.term) FILTER (WHERE c.term IS NOT NULL),'{}'::int[]) matched_terms,
        bool_or(c.formed) formed
      FROM candidates c CROSS JOIN LATERAL unnest(c.hit_kinds) kinds(kind)
      GROUP BY c.id,c.received_at,c.ingested_at
    )
    SELECT c.id,c.id message_id,c.received_at,c.ingested_at,c.hit_kinds,c.matched_terms,
      ${input.onWordForms ? sql`CASE WHEN c.formed THEN ARRAY(SELECT form FROM unnest(ARRAY[${sql.join(everyForm)}]::text[]) form
        WHERE em.search_vector @@ quote_literal(form)::tsquery) ELSE '{}'::text[] END` : sql`'{}'::text[]`} forms, ARRAY(SELECT word FROM sender_name) named,
      ${mode === 'relevant' ? sql`ts_rank_cd(em.search_vector,${rankQuery})::double precision` : sql`0::double precision`} sparse_score
    FROM deduplicated c JOIN public.email_message em ON em.id=c.id AND em.tenant_id=${session.tenant}::uuid
    WHERE ${accountFilter}
  `
}
