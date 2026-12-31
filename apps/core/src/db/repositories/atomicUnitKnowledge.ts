import { readKnowledge, withPointVisibility } from './knowledgeRead'
import { notSaraHiddenUnit, notSaraHiddenUnitByS83 } from './atomicUnitSaraVisibility'
import { chatQuestionPayloads } from '../../services/chat/ChatTurnSnapshot'
import { ATOMIC_UNIT_COLUMNS } from './atomicUnitPersistence'
/** Canonical atomic-unit queries used by the admitted knowledge reader. */
import { sql, type InferResult, type Kysely, type Transaction, type Selectable, type RawBuilder } from 'kysely'
import { recordStepTiming, timeStepAwait } from '../../ai-employees/canonical/runtime/stepTimings'
import { ATOMIC_UNIT_SUBJECT_LINK_ROLES, type Database } from '../../config/database'
import type { DevelopmentActionTarget } from '../../services/read-adapters/developmentKnowledgeRelevance'
import type { KnowledgeAtomicReadInput } from '../../services/read-adapters/KnowledgeAtomicReadGateway'
import { TENANT_WORKSPACE_KEY } from '../../services/atomic-units/AtomicUnitStoreDomain'
import { isDevelopmentHistoryLabel, listAtomicLabelDefinitions } from '../../services/atomic-units/AtomicLabelRegistry'
import { DEVELOPMENT_SUBJECT_TYPES, isDevelopmentSubjectType, type DevelopmentSubjectType } from '../../services/atomic-units/AtomicUnitTypes'
import { emailMessageProviderStateSql } from '../../services/MailIdentityService'
import { mailboxReadSourcePredicate } from '../../services/MailboxReadAccess'
import { keysetPage } from '../paging'
import { simpleSearchLexeme } from '../simpleSearchTsQuery'
const UNIT_COLUMNS = ATOMIC_UNIT_COLUMNS.atomic_unit.detail
const HEAD_COLUMNS = ATOMIC_UNIT_COLUMNS.atomic_unit_head.detail
const candidateHeadColumns = sql.join([
  'id', 'tenant_id', 'workspace_key', 'current_unit_id', 'current_assessment_id', 'head_version',
  'exposure_state', 'contradiction_group_id', 'subject_object_ref_id', 'primary_scope_object_ref_id',
  'label_key', 'label_semantic_major_version',
].map(column => sql.ref(`h.${column}`)))
const ASSESSMENT_COLUMNS = ATOMIC_UNIT_COLUMNS.atomic_unit_assessment.detail
const TRANSITION_COLUMNS = ATOMIC_UNIT_COLUMNS.atomic_unit_transition.detail
type Trx = Transaction<Database>

export type DevelopmentCandidatePage = {
  afterRef?: string
  characters: number
  lineCharacters: (record: Record<string, unknown>) => number
  includeOversized?: boolean
}

/** Count only admitted candidates, using their existing relevance order. */
export function pageDevelopmentCandidates(
  ordered: Array<Record<string, unknown>>,
  { afterRef, characters, lineCharacters, includeOversized = true }: DevelopmentCandidatePage,
  displayCount?: number,
) {
  const distinct = new Map<string, Record<string, unknown>>()
  for (const record of ordered) {
    const ref = String(record.ref)
    if (!distinct.has(ref)) distinct.set(ref, record)
  }
  const candidates = [...distinct.values()]
  const position = afterRef === undefined ? -1 : candidates.findIndex(record => record.ref === afterRef)
  if (afterRef !== undefined && position < 0) return null

  const start = position + 1
  let end = start
  let oversizedRef: string | undefined
  for (; end < (displayCount ?? candidates.length); end++) {
    const record = candidates[end]!
    const size = lineCharacters(record)
    if (size > characters) {
      if (end === start && includeOversized) {
        oversizedRef = String(record.ref)
        end++
      }
      break
    }
    characters -= size
  }
  const records = candidates.slice(start, end)
  const remaining = candidates.length - end
  return {
    records, remaining, oversizedRef,
    nextRef: remaining && records.length ? String(records.at(-1)!.ref) : undefined,
    orderedRefs: [...distinct.keys()],
  }
}

/** Complete link set under the same policy as unitsForObject.
 * Subject reads also admit the object's own role (company, project) beside the
 * historical `about` rows; action reads stay limited to `about`. */
export async function readKnowledgeLinkedUnits(
  trx: Trx, tenantId: string, subjectRefs: readonly string[], aboutOnly = false, actionPoint = false,
) {
  if (!subjectRefs.length) return []
  const result = await sql<{ unit_id: string; object_ref_id: string }>`
    ${actionPoint ? sql`/* named_plan:knowledge_action_links_v1 */` : sql``}SELECT DISTINCT link.unit_id, link.object_ref_id
    ${readKnowledge('link').from} link
    JOIN public.object_ref ref ON ref.tenant_id = link.tenant_id AND ref.id = link.object_ref_id
    WHERE link.tenant_id = ${tenantId}::uuid AND link.workspace_key = ${TENANT_WORKSPACE_KEY}::uuid
      AND link.object_ref_id = ANY(${subjectRefs}::uuid[])
      AND ref.deleted_at IS NULL AND ref.no_ai_usage = FALSE
      AND public.atomic_unit_visible_v1(link.tenant_id, link.workspace_key, link.unit_id)
      AND link.role IN (${sql.join(aboutOnly ? ['about'] : [...ATOMIC_UNIT_SUBJECT_LINK_ROLES])})
  `.execute(trx)
  return result.rows
}

/** F-L12 name rule for EXACTF: a contact (full name or nickname), company,
 * initiative or project whose whole name, single name word (>= 4 characters)
 * or last name word (>= 5 characters, df 1..300) stands in the question. Its
 * units carry that subject or an object link on it, admitted like
 * readKnowledgeLinkedUnits. Weights are ln(N/(hits+1))+1 with N the tenant's
 * unit population; folding is SARA's immutable_unaccent (a for umlauts). */
export async function knowledgeEntityNameUnits(trx: Kysely<Database>, tenantId: string, questionWords: readonly string[]) {
  const asked = [...new Set(questionWords.filter(word => word))]
  if (!asked.length) return []
  const { rows } = await sql<{ unit_id: string; weight: number }>`
    WITH entity AS MATERIALIZED (
      SELECT ref.id AS ref_id, named.nm,
        regexp_split_to_array(lower(public.immutable_unaccent(named.nm)),'[^[:alnum:]]+') AS toks
      FROM (
        SELECT o.id, coalesce(nullif(btrim(coalesce(c.first_name,'')||' '||coalesce(c.last_name,'')),''), c.nickname) AS nm
        FROM public.contact c
        JOIN public.object_ref o ON o.tenant_id=c.tenant_id AND o.object_type='contact' AND o.object_id=c.id
        WHERE c.tenant_id=${tenantId}::uuid AND c.deleted_at IS NULL
        UNION ALL
        SELECT o.id, co.name FROM public.company co
        JOIN public.object_ref o ON o.tenant_id=co.tenant_id AND o.object_type='company' AND o.object_id=co.id
        WHERE co.tenant_id=${tenantId}::uuid AND co.deleted_at IS NULL
        UNION ALL
        SELECT o.id, i.name FROM public.initiative i
        JOIN public.object_ref o ON o.tenant_id=i.tenant_id AND o.object_type='initiative' AND o.object_id=i.id
        WHERE i.tenant_id=${tenantId}::uuid
        UNION ALL
        SELECT o.id, p.name FROM public.project p
        JOIN public.object_ref o ON o.tenant_id=p.tenant_id AND o.object_type='project' AND o.object_id=p.id
        WHERE p.tenant_id=${tenantId}::uuid
      ) named JOIN public.object_ref ref ON ref.id=named.id
      WHERE named.nm IS NOT NULL AND length(btrim(named.nm)) >= 4
        AND ref.deleted_at IS NULL AND ref.no_ai_usage = FALSE
    ), df AS MATERIALIZED (
      SELECT tok,count(*) AS df FROM entity CROSS JOIN LATERAL unnest(toks) tok GROUP BY tok
    ), hit AS MATERIALIZED (
      SELECT e.ref_id FROM entity e
      WHERE (cardinality(e.toks) > 1
          AND position(' '||btrim(array_to_string(e.toks,' '))||' ' IN ' '||${asked.join(' ')}||' ') > 0)
        OR (cardinality(e.toks) = 1 AND length(e.toks[1]) >= 4 AND e.toks[1] = ANY(${asked}::text[]))
        OR (cardinality(e.toks) > 1 AND length(e.toks[cardinality(e.toks)]) >= 5
          AND e.toks[cardinality(e.toks)] = ANY(${asked}::text[])
          AND EXISTS (SELECT FROM df WHERE df.tok=e.toks[cardinality(e.toks)] AND df.df BETWEEN 1 AND 300))
    ), linked AS MATERIALIZED (
      SELECT h.ref_id, link.unit_id
      FROM hit h JOIN public.atomic_unit_object_link link
        ON link.tenant_id=${tenantId}::uuid AND link.object_ref_id=h.ref_id
      JOIN public.object_ref ref ON ref.tenant_id=link.tenant_id AND ref.id=link.object_ref_id
      WHERE ref.deleted_at IS NULL AND ref.no_ai_usage = FALSE
        AND public.atomic_unit_visible_v1(link.tenant_id, link.workspace_key, link.unit_id)
        AND link.role IN (${sql.join([...ATOMIC_UNIT_SUBJECT_LINK_ROLES])})
      UNION
      SELECT h.ref_id, unit.id
      FROM hit h JOIN public.atomic_unit unit
        ON unit.tenant_id=${tenantId}::uuid AND unit.subject_object_ref_id=h.ref_id
      WHERE public.atomic_unit_visible_v1(unit.tenant_id, unit.workspace_key, unit.id)
    ), hits AS MATERIALIZED (
      SELECT ref_id,count(DISTINCT unit_id) AS hits FROM linked GROUP BY ref_id
    ), population AS MATERIALIZED (
      SELECT greatest(count(*),1) AS n FROM public.atomic_unit WHERE tenant_id=${tenantId}::uuid
    )
    SELECT linked.unit_id::text AS unit_id,
      max(ln(population.n::float8/(hits.hits+1))+1)::float8 AS weight
    FROM linked JOIN hits USING(ref_id) CROSS JOIN population
    GROUP BY linked.unit_id ORDER BY weight DESC, unit_id`.execute(trx)
  return rows
}

export function developmentSubjectRefQuery(trx: Trx, tenantId: string, objectType: DevelopmentSubjectType) {
  return trx.selectFrom('object_ref').where('tenant_id', '=', tenantId).where('object_type', '=', objectType)
    .where('deleted_at', 'is', null).where('no_ai_usage', '=', false).where('visibility_scope', 'in', ['tenant', 'scope'])
}

/** Resolve the requested non-file identities. The linked assertions still need normal admission. */
export async function readDevelopmentActionRefs(
  trx: Trx, { tenantId, userId }: Pick<KnowledgeAtomicReadInput, 'tenantId' | 'userId'>,
  targets: readonly DevelopmentActionTarget[],
) {
  if (!targets.length) return []
  const { rows } = await sql<DevelopmentActionTarget & { id: string }>`
    WITH requested AS (
      SELECT * FROM unnest(${targets.map(target => target.type)}::text[], ${targets.map(target => target.key)}::text[])
        AS target(type, key)
    )
    SELECT DISTINCT ref.id, target.type, target.key
    FROM requested target JOIN object_ref ref
      ON ref.tenant_id = ${tenantId}::uuid AND ref.object_type = target.type
      AND ref.source_provider = 'knowledge-door' AND ref.source_external_id = target.key
    WHERE target.type IN ('dev_card', 'dev_topic')
      AND ref.deleted_at IS NULL AND ref.no_ai_usage = false AND ref.visibility_scope IN ('tenant', 'scope')
    UNION
    SELECT ref.id, target.type, target.key
    FROM requested target JOIN object_ref ref
      ON ref.tenant_id = ${tenantId}::uuid AND ref.object_type = target.type
      AND ref.object_id = (CASE WHEN target.type IN ('task', 'contact') THEN target.key END)::uuid
    WHERE ref.deleted_at IS NULL AND ref.no_ai_usage = false AND ref.visibility_scope IN ('tenant', 'scope')
      AND (ref.visibility_scope = 'tenant' OR ref.owner_user_id = ${userId}::uuid)
      AND CASE target.type
        WHEN 'task' THEN EXISTS (SELECT 1 FROM task t
          WHERE t.tenant_id = ref.tenant_id AND t.id = ref.object_id AND t.deleted_at IS NULL)
        WHEN 'contact' THEN EXISTS (SELECT 1 FROM contact c
          WHERE c.tenant_id = ref.tenant_id AND c.id = ref.object_id AND c.is_active)
        ELSE false
      END
  `.execute(trx)
  return rows
}

type KnowledgeLineageRow = {
  unit_id: string; source_object_ref_id?: string; evidence_object_ref_id?: string
  source_version: string; source_hash: Buffer; observed_at: Date; kind: 'source' | 'evidence'
  id?: string; consumption_role?: string; source_role?: string; evidence_role?: string; sensitivity?: string
  policy_snapshot_json?: Record<string, any>; quote_text?: string | null
  locator_json?: Record<string, unknown> | null; locator_ciphertext?: Buffer | null
  locator_nonce?: Buffer | null; locator_tag?: Buffer | null; locator_key_version?: string | null
}
type KnowledgeAtomicCandidateRow = Partial<Selectable<Database['atomic_unit']>> & {
  id: string
  subject_object_ref_id: string
  primary_scope_object_ref_id: string
  head_id: string | null
  head_version: number | null
  exposure_state: string | null
  contradiction_group_id: string | null
  assessment: Record<string, any> | null
  lexical_score: number
  lexical_match?: boolean
  lexical_exact_match?: boolean
  lexical_word_match?: boolean
  development_subject_key?: string
  development_subject_type?: string
  development_subject_object_id?: string
  lifecycle_state?: string | null
  lifecycle_at?: Date | null
  lifecycle_recorded_at?: Date | null
  superseding_unit_id?: string | null
  transition_type?: string | null
  reason_code?: string | null
  reason_text?: string | null
  change_cursor_at?: string
  is_retracted_notice?: boolean
  retired_at?: Date | null
  retired_recorded_at?: Date | null
  retirement_state?: string | null
  __head_sort?: string
  has_live_source?: boolean
  encrypted?: boolean
  payload_omitted?: boolean
  population_count?: string
  early_nonmatch_count?: string
  inactive_census?: boolean
  binding_candidate?: boolean
  topic_prefix_match?: boolean
  topic_fields?: Record<string, unknown>
  topic_pin_header?: string | null
  topic_wording_length?: number
  notebook_refs?: string[]
  has_notices?: boolean
  superseded_notice_ids?: string[]
  discarded_notice_ids?: string[]
}

/** Development entries that record one dated event and never have a current head. */
const DATED_DEVELOPMENT_LABELS = listAtomicLabelDefinitions().map(label => label.key).filter(isDevelopmentHistoryLabel)

/** One non-holdable cursor per read-only digest transaction. PostgreSQL keeps
 * the ordered keys, including the lookahead, private to that snapshot. Only
 * the next keyset page goes through point visibility and source admission. */
/** Development entries the change digest counts but does not show. A label with "ledger" counts as ledger. */
export const DIGEST_NOISE_KINDS = ['attempt', 'regression', 'stoerung', 'ledger']

/** Counts by noise category. Such entries are counted from their keys and never loaded. */
export type SkippedChanges = Record<string, number>
type NoiseOf = (ids: string[]) => Promise<Map<string, string>>

export function developmentChangeScan(trx: Trx) {
  type Key = { id: string | null; candidate_count: string }
  let opened = false
  let lookahead: Key | undefined
  // With a classifier: signal keys not handed out yet, and the noise since the last of them.
  const waiting: Array<{ id: string; skipped: SkippedChanges }> = []
  let skipped: SkippedChanges = {}
  let census = '0', ended = false
  const readSignal = async (size: number, noiseOf: NoiseOf) => {
    while (!ended && waiting.length <= size) {
      const { rows } = await sql<Key>`FETCH FORWARD ${sql.lit(size * 4)} FROM development_changes`.execute(trx)
      census = rows[0]?.candidate_count ?? census
      ended = rows.length < size * 4
      const ids = rows.flatMap(row => row.id ? [row.id] : [])
      const noise = ids.length ? await noiseOf(ids) : new Map<string, string>()
      for (const id of ids) {
        const category = noise.get(id)
        if (category) skipped[category] = (skipped[category] ?? 0) + 1
        else { waiting.push({ id, skipped }); skipped = {} }
      }
    }
    const page = waiting.splice(0, size)
    // The key after the page is the lookahead. It keeps its own count for the next page.
    return { candidate_count: census, page_ids: [...page, ...waiting.slice(0, 1)].map(key => key.id),
      skipped: page, tail: waiting.length ? {} : skipped }
  }
  return async (changes: RawBuilder<unknown>, after: RawBuilder<unknown>, size: number, noiseOf?: NoiseOf): Promise<{
    candidate_count: string; page_ids: string[]; skipped?: typeof waiting; tail?: SkippedChanges
  }> => {
    if (opened && !lookahead && !waiting.length) throw new Error('CHANGE_CONTINUATION_DID_NOT_ADVANCE')
    if (!opened) {
      opened = true
      // The left join retains the full census even at the end of the window.
      await sql`DECLARE development_changes NO SCROLL CURSOR FOR
        ${changes}
        SELECT page.id, census.candidate_count
        FROM (SELECT count(*)::text AS candidate_count FROM changes) census
        LEFT JOIN (SELECT id, changed_at FROM changes ${after}) page ON true
        ORDER BY page.changed_at DESC, page.id DESC`.execute(trx)
    }
    if (noiseOf) return readSignal(size, noiseOf)
    const { rows } = await sql<Key>`FETCH FORWARD ${sql.lit(lookahead ? size : size + 1)}
      FROM development_changes`.execute(trx)
    if (lookahead) rows.unshift(lookahead)
    lookahead = rows[size]
    return { candidate_count: rows[0]!.candidate_count, page_ids: rows.flatMap(row => row.id ? [row.id] : []) }
  }
}

interface KnowledgeCandidateQuery {
  input: KnowledgeAtomicReadInput
  aboutMe: boolean
  querySearch: boolean
  mailPerson: boolean
  subject: { object_ref_id: string } | null | undefined
  subjectRefs: readonly string[]
  linkedUnitIds: readonly string[]
  query: string
  changePosition: { at: string; id: string } | null
  developmentScan?: ReturnType<typeof developmentChangeScan>
  forceInactiveCensus?: boolean
  developmentPrefixOnly?: true | 'topic'
  developmentTopicFirstPage?: boolean
  deliveryIndex?: 'indexed' | 'canonical'
  developmentActionScoped?: 'file' | 'linked'
  actionPoint?: boolean
  explicitIds?: boolean
  exactVersions?: true
  issuedSearchNoticeIds?: readonly string[]
  /** Literal development search reads only the units that can answer it. */
  developmentLiteral?: DevelopmentLiteralScope
  /** DB-PERF DEVFAST: postings-selected unit ids for the development text search. */
  developmentSearchSeed?: readonly string[]
  /** DB-PERF SLICE A: admitted-order basis read carries no payload for plain rows. */
  developmentLiteralBasis?: true
  /** Test-only seam: false runs the former full-population candidate read. */
  developmentFastPath?: boolean
  developmentPackage?: boolean
  questionProjection?: boolean
  /** Rank every selected unit without payloads; the gateway reads the page payloads. */
  developmentTextRankOnly?: true | 'sentence'
}

export type DevelopmentLiteralScope = {
  openTopic: boolean
  /** Lane names compared with a rule's `lane:<name>/` key, exactly as the identifier ranker does. */
  lanes: readonly string[]
  /** Identified card/file subjects and their linked units. */
  subjectRefs: readonly string[]
  unitIds: readonly string[]
}
// Historical cardinality belongs to the exact label version, not to the unit type:
// a historical decision still has unit_type="decision".
export const HISTORICAL_EVENT_LABELS = listAtomicLabelDefinitions().filter(
  definition => definition.cardinality.kind === 'historical_event'
)

export async function readKnowledgeMailThreads(trx: Trx, input: KnowledgeAtomicReadInput, mailAddress: string | null) {
  const query = trx.selectFrom(sql<{ id: string | null; thread_id: string; has_units: boolean }>`(
        SELECT DISTINCT ref.id, thread.id AS thread_id,
          EXISTS (SELECT 1 ${readKnowledge('unit', 'local').from} unit WHERE unit.tenant_id = ${input.tenantId}::uuid
            AND unit.workspace_key = ${TENANT_WORKSPACE_KEY}::uuid AND unit.subject_object_ref_id = ref.id) AS has_units
        FROM thread_participant participant
        JOIN email_thread thread ON thread.id = participant.thread_id AND thread.tenant_id = ${input.tenantId}::uuid
        LEFT JOIN object_ref ref ON ref.tenant_id = thread.tenant_id AND ref.object_type = 'email_thread' AND ref.object_id = thread.id
        WHERE thread.tenant_id = ${input.tenantId}::uuid AND participant.email_norm = ${mailAddress} AND thread.deleted_at IS NULL
          AND (ref.id IS NULL OR (ref.deleted_at IS NULL AND ref.no_ai_usage = false AND ref.visibility_scope IN ('tenant', 'scope')))
          AND ${mailboxReadSourcePredicate({tenantId:'thread.tenant_id',ownerUserId:'thread.user_id',sourceAccountId:'thread.source_account_id'}, input.userId)}
      
)`.as('matched')).select(['id', 'thread_id', 'has_units'])
  const rows: { id: string | null; thread_id: string; has_units: boolean }[] = []
  let after: string | null = null
  do {
    const page = await keysetPage({ query, key: ['thread_id', 'id'], after })
    rows.push(...page.rows)
    after = page.next
  } while (after !== null)
  return { rows, next: null }
}

const contextColumns = [...UNIT_COLUMNS, 'head_id', 'head_version', 'exposure_state', 'contradiction_group_id', 'assessment', 'lifecycle_state', 'lifecycle_at', 'lifecycle_recorded_at', 'superseding_unit_id', 'transition_type', 'reason_code', 'reason_text', 'lexical_score', 'change_cursor_at'] as const
const currentColumns = ['id', 'subject_object_ref_id', 'primary_scope_object_ref_id', 'value_object_ref_id', 'unit_type', 'label_key', 'label_schema_version', 'schema_version', 'qualifier_schema_version', 'value_type', 'sensitivity', 'observed_at', 'valid_from', 'valid_until', 'value_json', 'value_ciphertext', 'value_nonce', 'value_tag', 'value_key_version', 'qualifiers_json', 'qualifiers_ciphertext', 'qualifiers_nonce', 'qualifiers_tag', 'qualifiers_key_version', 'head_id', 'head_version', 'exposure_state', 'contradiction_group_id', 'is_retracted_notice', '__head_sort', 'assessment', 'lexical_match', 'lexical_score'] as const

export const deletedMailMessage = sql`(message.deleted_at IS NOT NULL OR message.sync_state = 'tombstoned'
  OR ${emailMessageProviderStateSql('message')} = 'deleted')`
export const deletedMailThread = sql`(thread.deleted_at IS NOT NULL OR thread.sync_state = 'tombstoned')`

const liveChatMessages = (tenantId: RawBuilder<unknown>, messageFilter: RawBuilder<unknown>) => sql`
  SELECT message.id FROM chat_messages message JOIN chat_threads thread ON thread.id = message.thread_id
  WHERE thread.tenant_id = ${tenantId} AND ${messageFilter} AND message.deleted_at IS NULL
`
const liveEmailMessages = (tenantId: RawBuilder<unknown>, messageFilter: RawBuilder<unknown>) => sql`
  SELECT message.id FROM email_message message
  WHERE message.tenant_id = ${tenantId} AND ${messageFilter} AND NOT ${deletedMailMessage}
`

// A present native source can only be available or blocked in full admission.
const liveKnowledgeSourceReference = (chatExists: RawBuilder<unknown>, mailExists: RawBuilder<unknown>) => sql`
  ref.deleted_at IS NULL AND CASE ref.object_type
    WHEN 'chat_thread' THEN EXISTS (
      SELECT 1 FROM chat_threads thread WHERE thread.tenant_id = ref.tenant_id AND thread.id = ref.object_id
        AND thread.owner_user_id IS NOT NULL
    )
    WHEN 'chat_message' THEN ${chatExists}
    WHEN 'email_message' THEN ${mailExists}
    WHEN 'email_thread' THEN EXISTS (
      SELECT 1 FROM email_thread thread
      WHERE thread.tenant_id = ref.tenant_id AND thread.id = ref.object_id AND NOT ${deletedMailThread}
    )
    ELSE false
  END
`

export function knowledgeLiveSources(input: KnowledgeAtomicReadInput, unitFilter: RawBuilder<unknown>) {
  return sql<{ unit_id: string }>`
    SELECT DISTINCT source.unit_id
    ${readKnowledge('source', 'local').from} source
    JOIN object_ref ref ON ref.tenant_id = source.tenant_id AND ref.id = source.source_object_ref_id
    WHERE source.tenant_id = ${input.tenantId}::uuid AND source.workspace_key = ${TENANT_WORKSPACE_KEY}::uuid
      AND ${unitFilter} AND ${liveKnowledgeSourceReference(
        sql`EXISTS (${liveChatMessages(sql`ref.tenant_id`, sql`message.id = ref.object_id`)})`,
        sql`EXISTS (${liveEmailMessages(sql`ref.tenant_id`, sql`message.id = ref.object_id`)})`,
      )}
  `
}

type KnowledgeCandidateResult = {
  rows: KnowledgeAtomicCandidateRow[]; next: string | null
  candidateCount?: number
  /** Every entry of the window, newest first, for a read that asks for them and for no page. */
  windowIds?: string[]
  backdatedCount?: number
  skippedChanges?: { before: Array<{ id: string; skipped: SkippedChanges }>; tail: SkippedChanges }
  excludedDevelopmentCount?: number
  /** Visible development population count from the fast-path posting lookup. */
  developmentPopulationCount?: number
  textPopulation?: {
    count: number
    earlyNonmatches: number
    inactiveCensus: boolean
    notebookRefs: string[]
    hasNotices: boolean
    supersededNoticeIds: string[]
    discardedNoticeIds: string[]
  }
}

/** One bound, hyphen-split simple-token set for stored and admitted decrypted vectors. */
export function knowledgeSearchTerms(query: string) {
  const term = sql`token.lexeme`
  const exact = simpleSearchLexeme(term)
  // lexeme_texts: each word as it is spelled in the text form of a tsvector (quotes and backslashes doubled).
  return sql`
    SELECT array_agg(token.lexeme ORDER BY token.lexeme) AS lexemes,
      array_agg(NULLIF(to_tsquery('simple', ${simpleSearchLexeme(term, true)}),
        (pg_catalog.array_to_tsvector(ARRAY[token.lexeme])::text || ':*')::tsquery
      ) ORDER BY token.lexeme) AS prefixes,
      array_agg(replace(replace(token.lexeme, E'\\\\', E'\\\\\\\\'), '''', '''''') ORDER BY token.lexeme) AS lexeme_texts,
      to_tsquery('simple', string_agg(${exact}, ' & ' ORDER BY token.lexeme)) AS exact_query,
      to_tsquery('simple', string_agg(${exact}, ' | ' ORDER BY token.lexeme)) AS rank_query
    FROM unnest(tsvector_to_array(to_tsvector('simple', ${knowledgeSearchText(query)}))) token(lexeme)
  `
}

/** Development prompts rank informative terms independently, including both working languages. */
export function developmentKnowledgeSearchTerms(query: string) {
  const term = sql`token.lexeme`
  const queryFor = (language: 'simple' | 'german' | 'english', prefix: boolean) => sql`
    to_tsquery(${language}::regconfig, string_agg(${simpleSearchLexeme(term, prefix)}, ' | ' ORDER BY token.lexeme))`
  return sql`
    SELECT array_agg(token.lexeme) AS lexemes,
      ${queryFor('simple', true)} AS rank_query,
      ${queryFor('german', false)} AS german_query, ${queryFor('english', false)} AS english_query
    FROM unnest(tsvector_to_array(to_tsvector('simple', ${knowledgeSearchText(query)}))) token(lexeme)
    WHERE to_tsvector('german', token.lexeme) <> ''::tsvector
      AND to_tsvector('english', token.lexeme) <> ''::tsvector
  `
}

function developmentRankOperands() {
  return sql`
    rank_operands AS MATERIALIZED (
      SELECT part.*, parsed.operand,
        parsed.operand COLLATE "C" = part.source COLLATE "C" AS is_literal
      FROM (
        SELECT token.lexeme, direct.source, direct.exact, direct.prefix, false AS german, false AS english
        FROM terms CROSS JOIN LATERAL unnest(terms.lexemes) token(lexeme)
        CROSS JOIN LATERAL (VALUES
          (${simpleSearchLexeme(sql`token.lexeme`)}, true, false),
          (${simpleSearchLexeme(sql`token.lexeme`, true)}, false, true)
        ) direct(source, exact, prefix)
        UNION ALL
        SELECT lexeme, quote_literal(lexeme), false, false, german, english
        FROM language_matches
      ) part
      CROSS JOIN LATERAL (SELECT to_tsquery('simple', part.source)::text AS operand OFFSET 0) parsed
      WHERE parsed.operand <> ''
    ), shared_rank_queries AS MATERIALIZED (
      -- A parser-expanded operand can contribute positions even if its own branch
      -- does not match. Keep its full expression in every document query.
      SELECT (string_agg('(' || operand || ')', ' | ') FILTER (WHERE exact))::tsquery AS exact,
        (string_agg('(' || operand || ')', ' | ') FILTER (WHERE prefix))::tsquery AS prefix,
        (string_agg('(' || operand || ')', ' | ') FILTER (WHERE german))::tsquery AS german,
        (string_agg('(' || operand || ')', ' | ') FILTER (WHERE english))::tsquery AS english
      FROM rank_operands WHERE NOT is_literal
    )
  `
}

function developmentDocumentRankQueries() {
  return sql`
    literal_prefixes AS MATERIALIZED (
      -- Each literal prefix has one operand. JSONB keys use the same bytewise equality
      -- as COLLATE "C". Probe once per distinct length instead of once per operand.
      SELECT length(lexeme) AS size, jsonb_object_agg(lexeme, operand) AS operands
      FROM rank_operands WHERE is_literal AND prefix
      GROUP BY length(lexeme)
    ), vocabulary_operands AS MATERIALIZED (
      SELECT lexeme, operand, exact, prefix, german, english FROM rank_operands WHERE is_literal AND NOT prefix
      UNION ALL
      SELECT stored.lexeme, matched.operand, false, true, false, false
      FROM vocabulary stored CROSS JOIN LATERAL (
        SELECT prefix.operands ->> left(stored.lexeme, prefix.size) AS operand
        FROM literal_prefixes prefix
        WHERE prefix.size <= length(stored.lexeme)
        OFFSET 0
      ) matched
      WHERE matched.operand IS NOT NULL
    ), document_rank_queries AS MATERIALIZED (
      -- A literal with no corresponding vector lexeme contributes no positions to ts_rank_cd.
      SELECT local.id, coalesce(shared.exact || local.exact, shared.exact, local.exact) AS exact,
        coalesce(shared.prefix || local.prefix, shared.prefix, local.prefix) AS prefix,
        coalesce(shared.german || local.german, shared.german, local.german) AS german,
        coalesce(shared.english || local.english, shared.english, local.english) AS english
      FROM (
        SELECT document.id, (string_agg(DISTINCT operand, ' | ') FILTER (WHERE exact))::tsquery AS exact,
          (string_agg(DISTINCT operand, ' | ') FILTER (WHERE prefix))::tsquery AS prefix,
          (string_agg(DISTINCT operand, ' | ') FILTER (WHERE german))::tsquery AS german,
          (string_agg(DISTINCT operand, ' | ') FILTER (WHERE english))::tsquery AS english
        FROM document_lexemes document JOIN vocabulary_operands matched
          ON matched.lexeme COLLATE "C" = document.lexeme COLLATE "C"
        GROUP BY document.id
      ) local CROSS JOIN shared_rank_queries shared
    )
  `
}

/**
 * Expand each language and trigram query once against the admitted vocabulary.
 * Positional ranks use the existing stored vectors, including their word order.
 * Stem each stored lexeme as a token. The vectors already contain the component
 * tokens of hyphenated words, so they each receive their own stem expansion.
 */
export function developmentKnowledgeSearchMatches(
  documents: RawBuilder<unknown>, query: string, topicPrefix = false, binding?: { allIds?: readonly string[]; filterVocabulary: boolean },
) {
  // The GIN trigram index uses the same upper bound: an extent cannot share more
  // trigrams with the term than the entire lexeme shares. Recheck with <% below.
  const trigramBound = topicPrefix ? sql`
    GROUP BY token.lexeme, stored.lexeme, token.trigram_count
    HAVING (count(*)::real / token.trigram_count::real
      >= current_setting('pg_trgm.word_similarity_threshold', true)::real) IS NOT FALSE
  ` : sql``
  // Language expansion can produce compound operands. Its dictionary must
  // include every eligible binding unit even when only some need a score.
  // A sparse score set can use its own vector lexemes directly. For broad
  // reads let the projection narrow prefix and fuzzy candidates as well.
  const matchingLexemes = sql`
      ${binding ? sql`projected AS MATERIALIZED (
        SELECT matched.* FROM terms CROSS JOIN LATERAL public.atomic_unit_dev_binding_vocabulary_v1(
          ${binding.allIds ? sql`${binding.allIds}::uuid[]` : sql`ARRAY(SELECT id FROM vectors)`},
          ${binding.filterVocabulary ? sql`terms.lexemes` : sql`ARRAY[]::text[]`},
          ${developmentQueryStems(sql`terms.german_query`)}, ${developmentQueryStems(sql`terms.english_query`)},
          terms.german_query, terms.english_query, terms.rank_query
        ) matched WHERE terms.lexemes IS NOT NULL
      ),` : sql``}
      document_lexemes AS MATERIALIZED (
        SELECT vectors.id, stored.lexeme
        FROM vectors CROSS JOIN LATERAL unnest(tsvector_to_array(vectors.vector)) stored(lexeme)
        ${binding?.filterVocabulary ? sql`JOIN projected USING (lexeme)` : sql``}
      ), vocabulary AS MATERIALIZED (
        SELECT DISTINCT lexeme FROM document_lexemes
      ), language_matches AS MATERIALIZED (${binding ? sql`
        SELECT lexeme, german, english FROM projected WHERE german OR english
      ` : sql`
        SELECT stored.lexeme, stems.german, stems.english
        FROM vocabulary stored CROSS JOIN terms
        CROSS JOIN LATERAL (
          SELECT array_to_tsvector(ts_lexize('pg_catalog.german_stem', stored.lexeme)) @@ terms.german_query AS german,
            array_to_tsvector(ts_lexize('pg_catalog.english_stem', stored.lexeme)) @@ terms.english_query AS english
          OFFSET 0
        ) stems
        WHERE CASE WHEN stems.german OR stems.english
          THEN NOT to_tsvector('simple', stored.lexeme) @@ terms.rank_query ELSE false END
      `}
      )
    `
  return sql`
    WITH terms AS MATERIALIZED (${developmentKnowledgeSearchTerms(query)}), vectors AS MATERIALIZED (
      SELECT input.id, CASE WHEN terms.lexemes IS NOT NULL THEN input.vector END AS vector
      FROM (${documents}) input CROSS JOIN terms
    ), ${matchingLexemes}, ${developmentRankOperands()}, ${developmentDocumentRankQueries()}, query_trigrams AS MATERIALIZED (
      SELECT token.lexeme, key.trigram COLLATE "C" AS trigram
        ${topicPrefix ? sql`, count(*) OVER (PARTITION BY token.lexeme) AS trigram_count` : sql``}
      FROM terms CROSS JOIN LATERAL unnest(terms.lexemes) token(lexeme)
      CROSS JOIN LATERAL unnest(public.show_trgm(token.lexeme)) key(trigram)
    ), trigram_candidates AS MATERIALIZED (
      SELECT ${topicPrefix ? sql`` : sql`DISTINCT`} token.lexeme AS term, stored.lexeme
      FROM vocabulary stored
      CROSS JOIN LATERAL unnest(public.show_trgm(stored.lexeme)) key(trigram)
      JOIN query_trigrams token ON token.trigram = key.trigram COLLATE "C"
      ${trigramBound}
    ), similar_lexemes AS MATERIALIZED (
      -- A pair without a shared trigram contributes zero even at a zero threshold.
      SELECT term, lexeme, public.word_similarity(term, lexeme) AS similarity
      FROM trigram_candidates WHERE term OPERATOR(public.<%) lexeme
    ), fuzzy_scores AS MATERIALIZED (
      SELECT id, sum(similarity::float8)::real AS score FROM (
        SELECT document.id, matched.term, max(matched.similarity) AS similarity
        FROM document_lexemes document JOIN similar_lexemes matched USING (lexeme)
        GROUP BY document.id, matched.term
      ) per_term GROUP BY id
    ), ${developmentKnowledgeScores()}
  `
}

/** Score only the vectors needed on this prefix, in the same RLS snapshot. */
export async function readDevelopmentBindingRanks(
  trx: Trx, tenantId: string, query: string, bindingIds: readonly string[], ids: readonly string[], filterVocabulary: boolean,
) {
  if (!ids.length) return []
  return (await sql<{
    id: string; lexical_score: number; lexical_match: boolean; lexical_word_match: boolean; lexical_exact_match: boolean
  }>`${developmentKnowledgeSearchMatches(sql`
    SELECT u.id, u.search_tsv AS vector ${readKnowledge('unit', 'local').from} u WHERE ${knowledgeCandidateUnitScope(tenantId, ids)}
  `, query, true, { allIds: bindingIds, filterVocabulary })}`.execute(trx)).rows
}

function developmentKnowledgeScores() {
  return sql`
    scores AS MATERIALIZED (
      SELECT v.id, CASE WHEN v.vector @@ coalesce(local.exact, shared.exact)
          THEN ts_rank_cd(v.vector, coalesce(local.exact, shared.exact)) ELSE 0 END AS exact,
        greatest(CASE WHEN v.vector @@ coalesce(local.prefix, shared.prefix)
            THEN ts_rank_cd(v.vector, coalesce(local.prefix, shared.prefix)) ELSE 0 END,
          CASE WHEN v.vector @@ coalesce(local.german, shared.german)
            THEN ts_rank_cd(v.vector, coalesce(local.german, shared.german)) ELSE 0 END,
          CASE WHEN v.vector @@ coalesce(local.english, shared.english)
            THEN ts_rank_cd(v.vector, coalesce(local.english, shared.english)) ELSE 0 END)
        + coalesce(fuzzy.score, 0) * 0.1 AS related
      FROM vectors v CROSS JOIN shared_rank_queries shared
      LEFT JOIN document_rank_queries local ON local.id = v.id
      LEFT JOIN fuzzy_scores fuzzy ON fuzzy.id = v.id
    )
    SELECT id, exact + related > 0 AS lexical_word_match, exact + related > 0 AS lexical_match,
      exact > 0 AS lexical_exact_match, (exact + related)::float8 AS lexical_score
    FROM scores
  `
}

// Read normalized, quoted operands without retokenizing the stems as prose.
function developmentQueryStems(query: RawBuilder<unknown>) {
  return sql`ARRAY(
    SELECT (tsvector_to_array(parsed.parts[1]::tsvector))[1]
    FROM regexp_matches(${query}::text, $$'(?:[^']|'')*'$$, 'g') AS parsed(parts)
  )`
}

/** SQL preselection only. Role, pin, scope, lifecycle and lineage are resolved by the reader. */
function developmentBindingCandidate() {
  return sql`(u.label_key IN ('dev.rule', 'dev.decision')
    AND (u.qualifiers_ciphertext IS NOT NULL OR u.qualifiers_json #>> '{fields,author_kind}' = 'owner'))`
}

/** Human-readable query terms, evaluated only for admitted rows selected for display. */
export async function readDevelopmentMatchWords(
  trx: Trx, tenantId: string, query: string, ids: readonly string[], decrypted: readonly DecryptedKnowledgeSearchRow[],
) {
  const decoded = new Set(decrypted.map(row => row.id))
  const stored = ids.filter(id => !decoded.has(id))
  const { rows } = await sql<{ id: string; words: string[] }>`
    WITH terms AS MATERIALIZED (${developmentKnowledgeSearchTerms(query)}), documents AS MATERIALIZED (
      SELECT id, search_tsv AS vector ${readKnowledge('unit', 'local').from}
      WHERE tenant_id = ${tenantId}::uuid AND workspace_key = ${TENANT_WORKSPACE_KEY}::uuid AND id = ANY(${stored}::uuid[])
      UNION ALL
      SELECT payload.id, to_tsvector('simple',
        ${developmentKnowledgeSearchDocument(sql`payload.value_json`, sql`payload.qualifiers_json`)})
      FROM jsonb_to_recordset(${JSON.stringify(decrypted)}::jsonb) AS payload(id uuid, value_json jsonb, qualifiers_json jsonb)
    ), word_pairs AS MATERIALIZED (
      SELECT token.word, to_tsquery('simple', ${simpleSearchLexeme(sql`token.word`, true)}) AS prefix,
        to_tsquery('german', ${simpleSearchLexeme(sql`token.word`)}) AS german,
        to_tsquery('english', ${simpleSearchLexeme(sql`token.word`)}) AS english
      FROM terms CROSS JOIN LATERAL unnest(terms.lexemes) token(word)
    ), document_words AS MATERIALIZED (
      SELECT document.id, word.lexeme
      FROM documents document CROSS JOIN LATERAL unnest(tsvector_to_array(document.vector)) word(lexeme)
    ), vocabulary AS MATERIALIZED (
      SELECT lexeme, to_tsvector('simple', lexeme) AS simple,
        array_to_tsvector(ts_lexize('pg_catalog.german_stem', lexeme)) AS german,
        array_to_tsvector(ts_lexize('pg_catalog.english_stem', lexeme)) AS english
      FROM (SELECT DISTINCT lexeme FROM document_words) words
    ), matching_words AS MATERIALIZED (
      SELECT vocabulary.lexeme, term.word FROM vocabulary CROSS JOIN word_pairs term
      WHERE vocabulary.simple @@ term.prefix OR vocabulary.german @@ term.german OR vocabulary.english @@ term.english
        OR term.word OPERATOR(public.<%) vocabulary.lexeme
    )
    SELECT document.id, array_agg(DISTINCT term.word ORDER BY term.word) AS words
    FROM document_words document JOIN matching_words term USING (lexeme)
    GROUP BY document.id
  `.execute(trx)
  return new Map(rows.map(row => [row.id, row.words]))
}

/** Rank stored development candidates using the transactionally maintained vocabulary. */
function storedDevelopmentKnowledgeSearchMatches(tenantId: string, query: string) {
  function rankPart(part: 'exact' | 'prefix' | 'german' | 'english') {
    const shared = sql.ref(`shared.${part}`)
    const local = sql.ref(`local.${part}`)
    const vectorQuery = sql`coalesce(${local}, ${shared})`
    return sql`CASE WHEN ${shared} IS NULL THEN coalesce(${sql.ref(`${part}_rank.rank`)}, 0)
      WHEN v.vector @@ ${vectorQuery} THEN ts_rank_cd(v.vector, ${vectorQuery})
      ELSE 0 END`
  }
  return sql`
    WITH terms AS MATERIALIZED (${developmentKnowledgeSearchTerms(query)}), candidate_ids AS MATERIALIZED (
      SELECT array_agg(id) AS ids FROM development_units
    ), language_matches AS MATERIALIZED (
      SELECT matched.*
      FROM terms CROSS JOIN candidate_ids ids
      CROSS JOIN LATERAL public.atomic_unit_dev_language_lexemes_v1(
        ids.ids, ${developmentQueryStems(sql`terms.german_query`)}, ${developmentQueryStems(sql`terms.english_query`)},
        terms.german_query, terms.english_query, terms.rank_query
      ) matched
    ), ${developmentRankOperands()}, literal_operands AS (
      SELECT array_agg(lexeme) FILTER (WHERE exact) AS exact,
        array_agg(lexeme) FILTER (WHERE prefix) AS prefix,
        array_agg(lexeme) FILTER (WHERE german) AS german,
        array_agg(lexeme) FILTER (WHERE english) AS english
      FROM rank_operands WHERE is_literal
    ), lexical_counts AS MATERIALIZED (
      SELECT counts.*
      FROM candidate_ids ids CROSS JOIN terms CROSS JOIN literal_operands literal
      CROSS JOIN LATERAL public.atomic_unit_dev_lexical_counts_v2(
        ids.ids, terms.lexemes, literal.exact, literal.prefix, literal.german, literal.english
      ) counts
    ), distinct_positions AS (
      SELECT DISTINCT positions.n
      FROM lexical_counts c CROSS JOIN shared_rank_queries shared
      CROSS JOIN LATERAL (VALUES
        (c.exact_positions, shared.exact), (c.prefix_positions, shared.prefix),
        (c.german_positions, shared.german), (c.english_positions, shared.english)
      ) positions(n, expanded_query)
      WHERE positions.n > 0 AND positions.expanded_query IS NULL
    ), position_ranks AS MATERIALIZED (
      -- A literal OR query over weight-D positions contributes one cover per
      -- distinct position. Compute the same rank for each observed count.
      SELECT counts.n, ts_rank_cd(
        string_agg('l' || block.number || ':' || block.positions, ' ')::tsvector,
        string_agg('l' || block.number, ' | ')::tsquery
      ) AS rank
      FROM distinct_positions counts
      CROSS JOIN LATERAL (
        SELECT p / 256 AS number, string_agg(p::text, ',' ORDER BY p) AS positions
        FROM generate_series(1, counts.n) position(p)
        GROUP BY p / 256
      ) block
      GROUP BY counts.n
    ), vectors AS MATERIALIZED (
      -- Parser-expanded operands still need the old positional query on the
      -- actual stored vector. Skip vector reads for literal-only searches.
      SELECT u.id, u.search_tsv AS vector
      FROM shared_rank_queries shared CROSS JOIN candidate_ids ids
      ${readKnowledge('unit').join} u ON u.id = ANY(ids.ids)
        AND u.tenant_id = ${tenantId}::uuid AND u.workspace_key = ${TENANT_WORKSPACE_KEY}::uuid
      WHERE shared.exact IS NOT NULL OR shared.prefix IS NOT NULL
        OR shared.german IS NOT NULL OR shared.english IS NOT NULL
    ), document_lexemes AS MATERIALIZED (
      SELECT v.id, stored.lexeme
      FROM vectors v CROSS JOIN LATERAL unnest(tsvector_to_array(v.vector)) stored(lexeme)
    ), vocabulary AS MATERIALIZED (
      SELECT DISTINCT lexeme FROM document_lexemes
    ), ${developmentDocumentRankQueries()}, scores AS (
      SELECT c.unit_id AS id, ${rankPart('exact')} AS exact,
        greatest(${rankPart('prefix')}, ${rankPart('german')}, ${rankPart('english')})
        + coalesce(c.fuzzy_score, 0) * 0.1 AS related
      FROM lexical_counts c CROSS JOIN shared_rank_queries shared
      LEFT JOIN vectors v ON v.id = c.unit_id
      LEFT JOIN document_rank_queries local ON local.id = c.unit_id
      LEFT JOIN position_ranks exact_rank ON exact_rank.n = c.exact_positions
      LEFT JOIN position_ranks prefix_rank ON prefix_rank.n = c.prefix_positions
      LEFT JOIN position_ranks german_rank ON german_rank.n = c.german_positions
      LEFT JOIN position_ranks english_rank ON english_rank.n = c.english_positions
    )
    SELECT id, exact + related > 0 AS lexical_word_match, exact + related > 0 AS lexical_match,
      exact > 0 AS lexical_exact_match, (exact + related)::float8 AS lexical_score
    FROM scores
  `
}

// Direct door searches use literal substring/prefix matching, not the paged
// adapter's multilingual scoring. Postings only narrow the vectors to recheck.
// Keep every admitted head for semantic fusion, including lexical misses.
function developmentSentenceMatches(tenantId: string, query: string, indexed: boolean) {
  return sql`
    WITH terms AS MATERIALIZED (${knowledgeSearchTerms(query)}),
    ${indexed ? sql`word_units AS MATERIALIZED (
      SELECT hit.unit_id AS id FROM terms
      CROSS JOIN LATERAL public.atomic_unit_dev_literal_units_v1(terms.lexemes, ARRAY[]::text[], false) hit
      UNION
      SELECT u.id FROM terms CROSS JOIN LATERAL unnest(terms.prefixes) token(prefix)
      ${readKnowledge('unit', 'local').join} u ON u.search_tsv @@ token.prefix
      WHERE token.prefix IS NOT NULL AND u.tenant_id = ${tenantId}::uuid
        AND u.workspace_key = ${TENANT_WORKSPACE_KEY}::uuid AND u.label_key LIKE 'dev.%'
    ),` : sql``}
    matched_vectors AS MATERIALIZED (
      SELECT u.id, u.search_tsv AS vector FROM development_units selected
      ${indexed ? sql`JOIN word_units USING (id)` : sql``}
      ${readKnowledge('unit', 'local').join} u ON u.id = selected.id
      WHERE u.tenant_id = ${tenantId}::uuid AND u.workspace_key = ${TENANT_WORKSPACE_KEY}::uuid
    )
    SELECT v.id, text_match.* FROM matched_vectors v CROSS JOIN terms
    ${knowledgeSearchMatch(sql`v.vector`)}
  `
}

/**
 * Rank every selected development unit from the stored vocabulary, without
 * reading its payload columns. The gateway then reads payloads for the delivered page only.
 */
export async function readDevelopmentKnowledgeSearchRanks(
  trx: Trx,
  tenantId: string,
  ids: readonly string[],
  query: string,
  mode?: { sentencePostings: boolean } | { historyBindingIds: readonly string[] },
) {
  const historyBindingIds = mode && 'historyBindingIds' in mode ? mode.historyBindingIds : undefined
  if (!ids.length && !historyBindingIds?.length) return new Map<string, {
    lexical_word_match: boolean; lexical_match: boolean; lexical_exact_match: boolean; lexical_score: number
  }>()
  const result = await sql<{ id: string; lexical_word_match: boolean; lexical_match: boolean
    lexical_exact_match: boolean; lexical_score: number }>`
    WITH development_units AS MATERIALIZED (SELECT unnest(${ids}::uuid[]) AS id)
    SELECT ranked.id, ranked.lexical_word_match, ranked.lexical_match,
      ranked.lexical_exact_match, ranked.lexical_score
    FROM ( ${mode && 'sentencePostings' in mode ? developmentSentenceMatches(tenantId, query, mode.sentencePostings)
      : storedDevelopmentKnowledgeSearchMatches(tenantId, query)} ) ranked
    ${historyBindingIds ? sql`WHERE ranked.lexical_word_match
      ${historyBindingIds.length ? sql`UNION ALL SELECT * FROM (
        ${developmentKnowledgeSearchMatches(sql`
          SELECT u.id, u.search_tsv AS vector ${readKnowledge('unit', 'local').from} u
          WHERE ${knowledgeCandidateUnitScope(tenantId, historyBindingIds)}
        `, query, true, { filterVocabulary: true })}
      ) binding WHERE binding.lexical_word_match` : sql``}` : sql``}
  `.execute(trx)
  return new Map(result.rows.map(row => [row.id, row]))
}

// F13 bounds each payload read, including unpaged delivery. Drain every batch.
function* knowledgePayloadPages(ids: readonly string[]) {
  const pageSize = 100
  for (let offset = 0; offset < ids.length; offset += pageSize) yield ids.slice(offset, offset + pageSize)
}

// Development candidate ranking reads no delivered payload: one bounded statement
// covers up to 1000 ids instead of 42 planning roundtrips for the literal scope.
// Every id is still visited; the batch is a statement shape, never a result limit.
function* developmentCandidatePages(ids: readonly string[]) {
  const pageSize = 1000
  for (let offset = 0; offset < ids.length; offset += pageSize) yield ids.slice(offset, offset + pageSize)
}

/** The payload columns of the ids that the current page delivers. */
export async function readKnowledgePayloads(trx: Trx, tenantId: string, ids: readonly string[]) {
  const rows: KnowledgeAtomicCandidateRow[] = []
  for (const batch of knowledgePayloadPages([...new Set(ids)])) {
    const result = await sql<KnowledgeAtomicCandidateRow>`
      SELECT u.id, u.subject_object_ref_id, u.primary_scope_object_ref_id, u.value_object_ref_id,
        u.unit_type, u.label_key, u.label_schema_version, u.schema_version, u.qualifier_schema_version,
        u.value_type, u.sensitivity, u.observed_at, u.valid_from, u.valid_until,
        u.value_json, u.value_ciphertext, u.value_nonce, u.value_tag, u.value_key_version,
        u.qualifiers_json, u.qualifiers_ciphertext, u.qualifiers_nonce, u.qualifiers_tag, u.qualifiers_key_version
      ${readKnowledge('unit', 'local').from} u
      WHERE ${knowledgeCandidateUnitScope(tenantId, batch)}
    `.execute(trx)
    rows.push(...result.rows)
  }
  return rows
}

export function developmentKnowledgeSearchDocument(value: RawBuilder<unknown>, qualifiers: RawBuilder<unknown>) {
  return sql`concat_ws(' ', ${value}->>'value', ${qualifiers} #>> '{fields,rule_key}')`
}

function knowledgeSearchText(query: string) {
  return query.replace(/[-\u2010\u2011]+/gu, ' ')
}

function knowledgeSearchLexemeText(vector: RawBuilder<unknown>) {
  return sql`pg_catalog.strip(${vector})::text`
}

function knowledgeSearchTokenMatch(vector: RawBuilder<unknown>, lexemeText: RawBuilder<unknown>) {
  // The text is 'lexeme' 'lexeme' ... and simple search lexemes contain no spaces, so matches of
  // the equally escaped word stay within one document lexeme.
  // Only prefix queries reparsed into a different operand or a phrase can add matches.
  return sql`strpos(${lexemeText}, token.lexeme_text) > 0 OR (token.prefix IS NOT NULL AND ${vector} @@ token.prefix)`
}

function knowledgeSearchRank(vector: RawBuilder<unknown>, wordMatch: RawBuilder<unknown>) {
  return sql`COALESCE(${vector} @@ terms.exact_query, false) AS lexical_exact_match,
    CASE WHEN ${wordMatch} THEN COALESCE(ts_rank_cd(${vector}, terms.rank_query), 0) ELSE 0 END::float8 AS lexical_score`
}

export function knowledgeSearchMatch(vector: RawBuilder<unknown>, includeRank = true) {
  return sql`CROSS JOIN LATERAL (
    SELECT matched_count > 0 AS lexical_word_match,
      COALESCE(matched_count = cardinality(terms.lexemes), false) AS lexical_match
      ${includeRank ? sql`, ${knowledgeSearchRank(vector, sql`matched_count > 0`)}` : sql``}
    FROM (
      SELECT ${knowledgeSearchLexemeText(vector)} AS lexeme_text
      OFFSET 0
    ) document
    CROSS JOIN LATERAL (
      SELECT count(*) FILTER (WHERE ${knowledgeSearchTokenMatch(vector, sql`document.lexeme_text`)}) AS matched_count
      FROM unnest(terms.lexemes, terms.prefixes, terms.lexeme_texts) token(lexeme, prefix, lexeme_text)
    ) counts
  ) text_match`
}

export type DecryptedKnowledgeSearchRow = { id: string; label_key: string; value_json: unknown; qualifiers_json: unknown }

export function knowledgeDecryptedSearchVectors(rows: readonly DecryptedKnowledgeSearchRow[]) {
  // Word counts still need the query terms on a miss. With no admitted decrypted
  // rows, keep the same empty relation without issuing a payload read.
  if (!rows.length) return sql`SELECT NULL::text AS id, NULL::tsvector AS vector WHERE FALSE`
  return sql`
    SELECT payload.id,
      to_tsvector('simple', concat_ws(' ', payload.label_key, payload.value_json::text, payload.qualifiers_json::text)) AS vector
    FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb)
      AS payload(id text, label_key text, value_json jsonb, qualifiers_json jsonb)
  `
}

function knowledgeCandidateUnitScope(tenantId: string, ids: readonly string[]) {
  return sql`u.tenant_id = ${tenantId}::uuid AND u.workspace_key = ${TENANT_WORKSPACE_KEY}::uuid
    AND u.id = ANY(${ids}::uuid[])
    AND ${notSaraHiddenUnit('u')}`
}

/** Candidate content fetch for ids already selected by the broad candidate read.
 * Withheld derived chat notes stay in that selected set so the gateway admission
 * batch can report them as SOURCE_POLICY_FILTERED; content readers that are handed
 * admitted ids directly keep the full derived guard. */
function knowledgeCandidateContentScope(tenantId: string, ids: readonly string[]) {
  return sql`u.tenant_id = ${tenantId}::uuid AND u.workspace_key = ${TENANT_WORKSPACE_KEY}::uuid
    AND u.id = ANY(${ids}::uuid[])
    AND ${notSaraHiddenUnitByS83('u')}`
}

/** Reuse the candidate vectors after the gateway has admitted the matching units. */
export async function readKnowledgeSearchWordCounts(
  trx: Trx,
  tenantId: string,
  query: string,
  admittedIds: ReadonlySet<string>,
  decryptedRows: readonly DecryptedKnowledgeSearchRow[],
) {
  const admittedDecryptedRows = new Map<string, DecryptedKnowledgeSearchRow>()
  for (const row of decryptedRows) {
    if (admittedIds.has(row.id)) admittedDecryptedRows.set(row.id, row)
  }
  const { rows } = await sql<{ word: string; match_count: string }>`
    WITH terms AS (${knowledgeSearchTerms(query)}), words AS (
      SELECT token.lexeme, token.prefix, token.lexeme_text
      FROM terms CROSS JOIN LATERAL unnest(terms.lexemes, terms.prefixes, terms.lexeme_texts) token(lexeme, prefix, lexeme_text)
      WHERE cardinality(terms.lexemes) > 1
    ), spelling AS (
      SELECT DISTINCT ON (term.lexeme) term.lexeme, parsed.token, parsed.ordinality
      FROM ts_debug('simple', ${knowledgeSearchText(query)}) WITH ORDINALITY AS parsed
      CROSS JOIN LATERAL unnest(parsed.lexemes) AS term(lexeme)
      ORDER BY term.lexeme, parsed.ordinality
    ), decrypted AS MATERIALIZED (${knowledgeDecryptedSearchVectors([...admittedDecryptedRows.values()])}),
    vectors AS MATERIALIZED (
      SELECT document.vector, ${knowledgeSearchLexemeText(sql`document.vector`)} AS lexeme_text
      ${readKnowledge('unit', 'local').from} u LEFT JOIN decrypted ON decrypted.id::uuid = u.id
      CROSS JOIN LATERAL (
        SELECT CASE WHEN decrypted.id IS NULL THEN u.search_tsv ELSE decrypted.vector END AS vector
      ) document
      WHERE ${knowledgeCandidateUnitScope(tenantId, [...admittedIds])}
    )
    SELECT COALESCE(spelling.token, token.lexeme) AS word,
      count(*) FILTER (WHERE ${knowledgeSearchTokenMatch(sql`vectors.vector`, sql`vectors.lexeme_text`)})::text AS match_count
    FROM words token
    LEFT JOIN spelling ON spelling.lexeme = token.lexeme
    LEFT JOIN vectors ON true
    GROUP BY token.lexeme, spelling.token, spelling.ordinality
    ORDER BY spelling.ordinality, token.lexeme
  `.execute(trx)
  return rows
}

// The candidate columns of the knowledge text population, in the order its readers use.
function populationCandidateColumns(alias: string) {
  return sql.join(['head_id', 'head_version', 'exposure_state', 'contradiction_group_id', 'current_assessment_id',
    'unit_id', 'is_retracted_notice', 'retired_at', 'retirement_state', 'superseding_unit_id', 'reason_text']
    .map(column => sql.ref(`${alias}.${column}`)))
}

// Assertion payloads are immutable by unit ID. Never reuse admission, lifecycle,
// source rights, heads or assessments across the package and working-state reads.
const payloadColumns = [
  'value_json', 'value_ciphertext', 'value_nonce', 'value_tag', 'value_key_version',
  'qualifiers_json', 'qualifiers_ciphertext', 'qualifiers_nonce', 'qualifiers_tag', 'qualifiers_key_version',
] as const
export type QuestionUnitPayload = Pick<KnowledgeAtomicCandidateRow, typeof payloadColumns[number]>

function buildKnowledgeCandidateSql(context: KnowledgeCandidateQuery, systemC = false, sharedIds: string[] = []) {
  const { input, aboutMe, querySearch, mailPerson, subject, subjectRefs, linkedUnitIds, query, changePosition, issuedSearchNoticeIds } = context
  const recentChanges = input.recentChanges
  const twoPhase = querySearch && !recentChanges && !aboutMe
  const textSearch = twoPhase && !issuedSearchNoticeIds && !input.openWorkChatThreadId && !input.rankQuestion
  // The package and its version recheck share the same private-thread restriction.
  const developmentThread = context.developmentPackage ? sql`EXISTS (
    SELECT 1 FROM chat_threads thread WHERE thread.tenant_id = ${input.tenantId}::uuid
      AND thread.id = ${input.memoryThreadId}::uuid AND thread.owner_user_id = ${input.userId}::uuid
      AND thread.visibility = 'private'
  )` : undefined
  const narrowPopulation = textSearch && !systemC && !input.section && input.category !== 'dev'
  const orderedTerms = narrowPopulation && !context.explicitIds && !context.exactVersions
    && !context.developmentPackage && !input.developmentRelevance && !input.developmentUnitIds
    && (input.sourceState ?? 'active') === 'active'
  const developmentTextSearch = textSearch && input.category === 'dev' && !input.developmentRelevance
  // DB-PERF DEVFAST: after lexeme/object postings selected the query matches, only
  // those unit ids enter the unchanged RLS, head, lifecycle and assessment query.
  const developmentSeed = context.developmentSearchSeed
  // DB-PERF A2: the exact literal seed ids are materialized once per candidate
  // statement and every seed-scoped set reads that one set.
  const developmentSeedCte = developmentSeed === undefined ? sql``
    : sql`development_seed AS MATERIALIZED (SELECT unnest(${developmentSeed}::uuid[]) AS id),`
  const developmentSeedUnit = developmentSeed === undefined ? sql``
    : sql`AND u.id IN (SELECT id FROM development_seed)`
  const developmentSeedHead = developmentSeed === undefined ? sql``
    : sql`AND h.current_unit_id IN (SELECT id FROM development_seed)`
  const developmentSeedClaim = developmentSeed === undefined ? sql``
    : sql`AND current_unit_id IN (SELECT id FROM development_seed)`
  // The chat package ranks every admitted payload itself. Carry it out of the
  // same RLS scan and use the existing set-based head and assessment joins.
  const questionProjection = twoPhase && context.questionProjection
  const history = context.deliveryIndex === 'indexed' && input.sourceState === 'inactive'
    && typeof input.developmentRelevance === 'object' && !context.developmentPrefixOnly
  const batchHeads = developmentTextSearch || questionProjection
  // DB-PERF A2: the literal/identifier fastpath reads the seed heads once for both
  // the current heads and the complete head-claim set over those same seed ids.
  const literalSeedHeads = developmentTextSearch && developmentSeed !== undefined
    && !questionProjection && !narrowPopulation && !developmentThread
    && !context.developmentActionScoped && !context.developmentPrefixOnly
    && !input.developmentRelevance && input.category === 'dev'
  const developmentBeforeAction = typeof input.developmentRelevance === 'object'
  const developmentLabels = developmentBeforeAction
    ? sql`AND label_key IN ('dev.rule', 'dev.decision', 'dev.issue', 'dev.finding')`
    : input.developmentRelevance ? sql`AND label_key IN ('dev.rule', 'dev.decision')` : sql``
  // The before-action classifier never selects plaintext research or successful attempts.
  // Protected qualifiers, issue history and every potentially relevant finding still go through admission.
  const developmentFindingScope = developmentBeforeAction && input.developmentPage && !context.developmentActionScoped ? sql`
    AND (u.label_key <> 'dev.finding' OR u.qualifiers_ciphertext IS NOT NULL
      OR u.qualifiers_json #>> '{fields,kind}' IN ('stoerung', 'regression')
      OR (u.qualifiers_json #>> '{fields,kind}' = 'attempt'
        AND u.qualifiers_json #>> '{fields,outcome}' IS DISTINCT FROM 'worked'))
  ` : sql``
  const bindingCandidate = developmentBindingCandidate()
  const explicitObjects = typeof input.developmentRelevance === 'object' ? input.developmentRelevance.objects : []
  const namedCards = explicitObjects.filter(object => object.type === 'card').map(object => object.key.toLowerCase())
  const namedPaths = explicitObjects.filter(object => object.type === 'file').map(object => object.key.normalize('NFC').replace(/^\.\//u, ''))
  const namedStructure = (unit: 'u' | 'named') => {
    const field = (key: string) => sql`${sql.ref(`${unit}.qualifiers_json`)} #> ARRAY['fields', ${key}]::text[]`
    const jsonValues = (value: RawBuilder<unknown>) => sql`jsonb_array_elements_text(
      CASE jsonb_typeof(${value}) WHEN 'array' THEN ${value} ELSE jsonb_build_array(${value}) END)`
    return sql`
      (${namedCards.length ? sql`EXISTS (
        SELECT 1 FROM object_ref subject WHERE subject.tenant_id = ${input.tenantId}::uuid
          AND subject.id = ${sql.ref(`${unit}.subject_object_ref_id`)}
          AND subject.object_type = 'dev_card' AND lower(normalize(subject.source_external_id)) = ANY(${namedCards}::text[])
        UNION ALL SELECT 1 FROM ${jsonValues(field('cards'))} AS card(key)
          WHERE lower(normalize(card.key)) = ANY(${namedCards}::text[])
        UNION ALL SELECT 1 WHERE lower(normalize(${field('card')} #>> '{}')) = ANY(${namedCards}::text[])
      )` : sql`false`}
      OR ${namedPaths.length ? sql`EXISTS (
        SELECT 1 FROM ${jsonValues(field('paths'))} AS path(key)
        WHERE regexp_replace(normalize(path.key), '^\\./', '') = ANY(${namedPaths}::text[])
      )` : sql`false`})
    `
  }
  const developmentPrefixScope = context.developmentPrefixOnly ? sql`
    AND (${bindingCandidate}${namedCards.length || namedPaths.length ? sql`
      OR u.qualifiers_ciphertext IS NOT NULL OR ${namedStructure('u')}
      OR (u.label_key = 'dev.issue' AND u.qualifiers_json #>> '{fields,issue_id}' IN (
        SELECT named.qualifiers_json #>> '{fields,issue_id}' ${readKnowledge('unit', 'local').from} named
        WHERE named.tenant_id = ${input.tenantId}::uuid AND named.workspace_key = ${TENANT_WORKSPACE_KEY}::uuid
          AND named.label_key IN ('dev.finding', 'dev.issue') AND ${namedStructure('named')}
          AND ${notSaraHiddenUnit('named')}
      ))` : sql``})
  ` : sql``
  const developmentReplayIds = input.developmentReplayRefs?.flatMap(ref => /^atomic_unit:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu.test(ref)
    ? [ref.slice('atomic_unit:'.length)] : [])
  const changeCount = recentChanges?.count ?? 25
  const storedAt = sql`COALESCE(lifecycle.created_at,u.created_at)`
  // A dated entry is news when its event happened. Storing it again or correcting it later is counted, not listed.
  // An older event that is stored here for the first time is new to the reader and keeps its storage time.
  const datedEntry = sql`u.label_key = ANY(${DATED_DEVELOPMENT_LABELS}::text[])`
  const replacedVersion = sql`(EXISTS (SELECT 1 ${readKnowledge('transition', 'local').from} earlier
      WHERE earlier.tenant_id=u.tenant_id AND earlier.workspace_key=u.workspace_key
        AND earlier.superseding_unit_id=u.id AND earlier.unit_id <> u.id AND earlier.next_state='superseded')
    OR EXISTS (SELECT 1 ${readKnowledge('transition', 'local').from} own
      WHERE own.tenant_id=u.tenant_id AND own.workspace_key=u.workspace_key AND own.unit_id=u.id AND own.next_state='superseded'))`
  // Taking an entry back is news, also for one whose text was corrected before.
  const withdrawn = sql`COALESCE(lifecycle.transition_type,'') IN ('user_retract', 'user_forget', 'retracted')`
  // The version lookup runs only for an older event stored inside the window.
  const changedAt = recentChanges?.eventClock ? sql`CASE WHEN ${datedEntry} AND (u.observed_at >= ${recentChanges.from}::timestamptz
    OR ${storedAt} < ${recentChanges.from}::timestamptz OR (NOT ${withdrawn} AND ${replacedVersion})) THEN u.observed_at ELSE ${storedAt} END` : storedAt
  // The wake reader's existing inclusive window is also used by its durable checkpoints.
  const recentWindow = recentChanges && !recentChanges.unitRefs
    ? recentChanges.exclusiveEnd
      ? sql`${changedAt} >= ${recentChanges.from}::timestamptz AND ${changedAt} < ${recentChanges.to}::timestamptz`
      : sql`${changedAt} BETWEEN ${recentChanges.from}::timestamptz AND ${recentChanges.to}::timestamptz`
    : null
  const changeScope = sql`u.label_key <> 'sara.chat_note'`
  const latestLifecycle = sql`LEFT JOIN LATERAL (
          SELECT ${sql.join(TRANSITION_COLUMNS.map(column => sql.ref(`t.${column}`)))} ${readKnowledge('transition', 'local').from} t WHERE t.tenant_id = u.tenant_id
            AND t.workspace_key = u.workspace_key AND t.unit_id = u.id
            ${context.exactVersions ? sql`AND (t.next_state IS DISTINCT FROM 'superseded'
              OR t.previous_state IS DISTINCT FROM t.next_state
              OR t.transition_type IN ('user_retract', 'user_forget', 'retracted'))` : sql``}
          ORDER BY t.unit_sequence DESC LIMIT 1
        ) lifecycle ON true`
  const candidateScope = sql`u.tenant_id = ${input.tenantId}::uuid AND u.workspace_key = ${TENANT_WORKSPACE_KEY}::uuid
          AND NOT EXISTS (SELECT 1 ${readKnowledge('trash', 'local').from} trash
            WHERE trash.tenant_id=u.tenant_id AND trash.workspace_key=u.workspace_key
              AND trash.unit_id=u.id AND trash.deleted_at IS NOT NULL)
          AND ${notSaraHiddenUnit('u')}`
  const exactUnitPolicy = sql`NOT EXISTS (SELECT 1 FROM object_ref policy WHERE policy.tenant_id=u.tenant_id
    AND policy.object_type='atomic_unit' AND policy.object_id=u.id
    AND (policy.no_ai_usage OR policy.deleted_at IS NOT NULL
      OR (policy.visibility_scope <> 'tenant' AND policy.owner_user_id IS DISTINCT FROM ${input.userId}::uuid)))`
  const matchingRefs = sql`${subjectRefs}::uuid[]`
  const matchingUnits = sql`${[...linkedUnitIds]}::uuid[]`
  // The exact subject's bound units let PostgreSQL compute the visible groups once per statement.
  const linkedGroupMatch = sql`h.contradiction_group_id = ANY(ARRAY(
      SELECT DISTINCT linked_transition.contradiction_group_id
      ${readKnowledge('transition', 'local').from} linked_transition
      WHERE linked_transition.tenant_id = ${input.tenantId}::uuid
        AND linked_transition.workspace_key = ${TENANT_WORKSPACE_KEY}::uuid
        AND linked_transition.unit_id = ANY(${matchingUnits})
        AND linked_transition.contradiction_group_id IS NOT NULL
    ))`
  const headSubjectMatch = sql`(h.subject_object_ref_id = ANY(${matchingRefs}) OR h.current_unit_id = ANY(${matchingUnits}) OR
    ${linkedGroupMatch})`
  const visibleUnitColumns = sql.join((twoPhase
    ? ['id', 'tenant_id', 'workspace_key', 'subject_object_ref_id', 'primary_scope_object_ref_id', 'label_key', 'label_schema_version', 'observed_at']
    : UNIT_COLUMNS).map(column => sql.ref(column)))
  // P13 carries identity and validity through the first scan. Payloads follow admission.
  const twoPhasePayloadColumns = twoPhase ? sql`, value_object_ref_id, unit_type, schema_version, qualifier_schema_version, value_type, sensitivity, valid_from, valid_until` : sql``
  const twoPhaseEncryptedColumn = twoPhase && !narrowPopulation ? sql`,
      (value_ciphertext IS NOT NULL OR qualifiers_ciphertext IS NOT NULL) AS encrypted` : sql``
  // Development_action_units carries no payload columns, so the encrypted marker
  // is computed once while reading atomic_unit and then read by name.
  const twoPhaseCarriedMarker = twoPhase && !narrowPopulation ? sql`, encrypted` : sql``
  const developmentActionCtes = context.developmentActionScoped ? sql`
    development_action_units AS MATERIALIZED (
      SELECT ${visibleUnitColumns}${twoPhasePayloadColumns}${twoPhaseEncryptedColumn}, u.qualifiers_json #>> '{fields,issue_id}' AS issue_id
      ${readKnowledge('unit', 'local').from} u
      WHERE ${candidateScope} AND ${exactUnitPolicy} AND u.label_key LIKE 'dev.%' ${developmentLabels}
        AND (u.subject_object_ref_id = ANY(${matchingRefs}) OR u.id = ANY(${matchingUnits}))
        ${developmentReplayIds ? sql`AND u.id = ANY(${developmentReplayIds}::uuid[])` : sql``}
    ), development_issue_heads AS MATERIALIZED (
      SELECT h.id, h.current_unit_id ${readKnowledge('head', 'local').from} h
      WHERE h.tenant_id = ${input.tenantId}::uuid AND h.workspace_key = ${TENANT_WORKSPACE_KEY}::uuid
        AND h.label_key = 'dev.issue' AND h.exposure_state IN ('active', 'contested')
        AND h.cardinality_key IN (SELECT issue_id FROM development_action_units WHERE issue_id IS NOT NULL)
    ),
  ` : sql``
  // Both select the same rows as NOT LIKE 'dev.%'. The comparisons are leakproof, so PostgreSQL
  // applies them before the row policy and never evaluates the policy for development rows.
  // Units use the CASE spelling: for the plain OR the planner expects about half of the real rows
  // and then rescans visible_units in a nested loop for the contested members.
  const unitOutsideDevelopment = sql`CASE WHEN label_key COLLATE "C" < 'dev.' THEN true ELSE label_key COLLATE "C" >= 'dev/' END`
  const headOutsideDevelopment = sql`(h.label_key COLLATE "C" < 'dev.' OR h.label_key COLLATE "C" >= 'dev/')`
  const shared = sharedIds.length
    ? sql`LEFT JOIN unnest(${sharedIds}::uuid[]) shared(payload_id) ON shared.payload_id = u.id` : sql``
  const projectColumn = (column: string) => {
    const field = sql.ref(`u.${column}`)
    if (!sharedIds.length || !payloadColumns.some(name => name === column)) return field
    return sql`CASE WHEN shared.payload_id IS NULL THEN ${field} END AS ${sql.ref(column)}`
  }
  const visibleUnits = !querySearch ? sql`` : sql`visible_units AS MATERIALIZED (
    ${context.developmentActionScoped ? sql`
    SELECT ${visibleUnitColumns}${twoPhasePayloadColumns}${twoPhaseCarriedMarker} FROM development_action_units
    UNION
    SELECT ${visibleUnitColumns}${twoPhasePayloadColumns}${twoPhaseEncryptedColumn} ${readKnowledge('unit', 'local').from} u
    WHERE ${candidateScope} AND ${exactUnitPolicy}
      AND u.id IN (SELECT current_unit_id FROM development_issue_heads)
    ` : sql`
    SELECT ${visibleUnitColumns}${twoPhasePayloadColumns}${twoPhaseEncryptedColumn}
      ${history ? sql`, ${developmentBindingCandidate()} AS binding_candidate,
        CASE WHEN u.label_key = 'dev.rule' THEN split_part(u.value_json->>'value', chr(10), 1) END AS topic_pin_header,
        u.qualifiers_json->'fields' AS topic_fields` : sql``}
      ${questionProjection ? sql`, ${sql.join(payloadColumns.map(projectColumn))}` : sql``}
      ${narrowPopulation ? sql`, search_tsv,
        ${orderedTerms ? sql`${knowledgeSearchLexemeText(sql`u.search_tsv`)} AS lexeme_text,` : sql``}
        (value_ciphertext IS NOT NULL OR qualifiers_ciphertext IS NOT NULL) AS encrypted` : sql``}
    ${readKnowledge('unit', 'local').from} u ${shared}
    WHERE tenant_id = ${input.tenantId}::uuid AND workspace_key = ${TENANT_WORKSPACE_KEY}::uuid
      AND ${notSaraHiddenUnitByS83('u')}
      AND ${input.category === 'dev' ? sql`label_key LIKE 'dev.%' ${developmentSeedUnit}`
        : narrowPopulation || (questionProjection && !developmentThread) ? unitOutsideDevelopment : developmentThread
          ? sql`(label_key NOT LIKE 'dev.%' OR ${developmentThread})` : sql`label_key NOT LIKE 'dev.%'`}
      ${developmentLabels}
      ${developmentFindingScope}
      ${developmentPrefixScope}
      ${developmentReplayIds ? sql`AND u.id = ANY(${developmentReplayIds}::uuid[])` : sql``}
      ${issuedSearchNoticeIds ? sql`AND u.id = ANY(${issuedSearchNoticeIds}::uuid[]) AND ${exactUnitPolicy}` : sql``}
    `}
  ),`
  const scopeHeadsToVisibleUnits = context.developmentActionScoped === 'file' || context.developmentPrefixOnly === 'topic'
  // An active head can only return a visible current unit. A contested head must
  // share the visible member's full subject, scope and label, as in current_candidates.
  const visibleUnitHeads = scopeHeadsToVisibleUnits ? sql`AND h.id = ANY(ARRAY(
    SELECT scoped.id ${readKnowledge('head', 'local').from} scoped
    WHERE scoped.tenant_id = ${input.tenantId}::uuid AND scoped.workspace_key = ${TENANT_WORKSPACE_KEY}::uuid
      AND scoped.exposure_state = 'active' AND scoped.current_unit_id = ANY(ARRAY(SELECT id FROM visible_units))
    UNION ALL
    SELECT DISTINCT scoped.id FROM visible_units member ${readKnowledge('head', 'local').join} scoped
      ON scoped.tenant_id = member.tenant_id AND scoped.workspace_key = member.workspace_key
      AND scoped.subject_object_ref_id = member.subject_object_ref_id
      AND scoped.primary_scope_object_ref_id = member.primary_scope_object_ref_id
      AND scoped.label_key = member.label_key AND scoped.label_semantic_major_version = member.label_schema_version
    WHERE scoped.exposure_state = 'contested'
  ))` : sql``
  const assessmentScope = sql`a.tenant_id = u.tenant_id AND a.workspace_key = u.workspace_key AND a.unit_id = u.id
    AND (c.current_assessment_id IS NULL OR a.id = c.current_assessment_id)`
  // Search candidate rows are narrowed here and admitted through the gateway's
  // derived-note batch. Non-search reads keep the full per-row guard.
  const candidateRowVisibility = querySearch ? notSaraHiddenUnitByS83('u') : notSaraHiddenUnit('u')
  const currentIsNotTrashed = batchHeads
    ? sql`(c.is_retracted_notice OR (u.id NOT IN (
      SELECT unit_id ${readKnowledge('trash', 'local').from}
      WHERE tenant_id = ${input.tenantId}::uuid AND workspace_key = ${TENANT_WORKSPACE_KEY}::uuid
        AND deleted_at IS NOT NULL
    ) AND ${candidateRowVisibility}))`
    : sql`(c.is_retracted_notice OR (NOT EXISTS (SELECT 1 ${readKnowledge('trash', 'local').from} trash
      WHERE trash.tenant_id=u.tenant_id AND trash.workspace_key=u.workspace_key
        AND trash.unit_id=u.id AND trash.deleted_at IS NOT NULL) AND ${candidateRowVisibility}))`
  const currentIsNotRetired = sql`(c.is_retracted_notice OR NOT EXISTS (
    SELECT 1 FROM retired_units retired WHERE retired.unit_id = u.id))`
  const searchContextTransition = sql`(t.next_state IN ('superseded', 'contradicted')
    OR t.transition_type = 'user_correct'
    OR (t.transition_type = 'evidence_changed' AND t.reason_code = 'OWNER_CORRECTION_EVIDENCE'))`
  // A chat question ranks the whole visible workspace. Keep each RLS scan inside
  // its tenant and workspace, then match the visible set once. OFFSET 0 prevents
  // PostgreSQL from flattening the scans into one index lookup per visible unit.
  const workspaceQuestion = questionProjection && !narrowPopulation && !issuedSearchNoticeIds
    && !input.developmentRelevance && !context.developmentActionScoped && !context.developmentPrefixOnly
  // Sentence ranking needs the entire development population. Share the RLS
  // scan with the claim census, including non-development and inactive claims.
  // Only current_heads applies the development and exposure filters. Contested
  // heads with no current unit must still reach the transition join.
  const sentenceHeads = context.developmentTextRankOnly === true && developmentTextSearch
    && developmentSeed === undefined && !questionProjection && !narrowPopulation && !issuedSearchNoticeIds
    && !developmentThread && !input.developmentRelevance && !context.developmentActionScoped
    && !context.developmentPrefixOnly && input.category === 'dev' && !systemC
  const sharedHeads = workspaceQuestion || sentenceHeads
  const assessmentRows = sql`
      SELECT unit_id, id, created_at, resolved_authority_class, support_state, confirmation_state
      ${readKnowledge('assessment', 'local').from}
      WHERE tenant_id = ${input.tenantId}::uuid AND workspace_key = ${TENANT_WORKSPACE_KEY}::uuid`
  const transitionScope = sql`${readKnowledge('transition', 'local').from}
    WHERE tenant_id = ${input.tenantId}::uuid AND workspace_key = ${TENANT_WORKSPACE_KEY}::uuid
      AND affected_head_key IS NULL`
  const candidateTransitions = workspaceQuestion ? sql`FROM (
      SELECT unit_id, next_state, transition_type, created_at, superseding_unit_id, unit_sequence
      ${transitionScope} OFFSET 0
    ) scoped_transitions WHERE unit_id IN (SELECT id FROM visible_units)`
    : sql`${transitionScope}
        ${input.developmentRelevance || batchHeads ? sql`AND unit_id IN (SELECT id FROM visible_units)` : sql``}
        ${issuedSearchNoticeIds ? sql`AND unit_id = ANY(${issuedSearchNoticeIds}::uuid[])` : sql``}`
  // DB-PERF A2: one transition scan over the exact seed-bound visible units computes
  // both the latest lifecycle state and the latest retirement event by window rank.
  // Same rows, ordering and predicates as the former DISTINCT ON plus per-unit lateral.
  const literalSeedTransitions = developmentSeed !== undefined && developmentTextSearch
    && batchHeads && !questionProjection && !workspaceQuestion
  const literalTransitions = sql`literal_transitions AS MATERIALIZED (
    SELECT transition.unit_id, transition.next_state, transition.transition_type, transition.created_at,
      transition.superseding_unit_id, transition.previous_state, transition.effective_at,
      transition.transaction_at, transition.reason_text, transition.unit_sequence,
      row_number() OVER (PARTITION BY transition.unit_id ORDER BY transition.unit_sequence DESC) AS state_rank,
      max(CASE WHEN transition.previous_state IS DISTINCT FROM transition.next_state
        OR transition.transition_type IN ('user_retract', 'user_forget', 'retracted')
        THEN transition.unit_sequence END) OVER (PARTITION BY transition.unit_id) AS retirement_sequence
    ${readKnowledge('transition', 'local').from} transition
    WHERE transition.tenant_id = ${input.tenantId}::uuid AND transition.workspace_key = ${TENANT_WORKSPACE_KEY}::uuid
      AND transition.affected_head_key IS NULL
      AND transition.unit_id IN (SELECT id FROM visible_units)
      ${issuedSearchNoticeIds ? sql`AND transition.unit_id = ANY(${issuedSearchNoticeIds}::uuid[])` : sql``}
  ),`
  const literalRetiredUnits = sql`retired_units AS MATERIALIZED (
    SELECT latest_state.unit_id, latest_state.next_state, latest_state.transition_type, latest_state.created_at,
      latest_state.superseding_unit_id, retirement_event.transition_type AS retirement_type,
      ${input.category === 'dev' ? sql`CASE WHEN retirement_event.next_state IN ('superseded','expired') OR retirement_event.transition_type = 'user_retract'
        THEN retirement_event.effective_at ELSE retirement_event.created_at END AS retirement_at,
        retirement_event.transaction_at AS retired_recorded_at` : sql`retirement_event.created_at AS retirement_at`},
      retirement_event.superseding_unit_id AS replacement_unit_id,
      retirement_event.reason_text AS retirement_reason_text
    FROM literal_transitions latest_state
    LEFT JOIN literal_transitions retirement_event
      ON retirement_event.unit_id = latest_state.unit_id
        AND retirement_event.unit_sequence = latest_state.retirement_sequence
    WHERE latest_state.state_rank = 1
      AND latest_state.next_state IN ('superseded','invalidated','expired','archived')
  )`
  const batchAssessments = sql`
    assessments AS MATERIALIZED (
      ${workspaceQuestion
        ? sql`SELECT * FROM (${assessmentRows} OFFSET 0) scoped_assessments
            WHERE unit_id IN (SELECT id FROM visible_units)`
        : sql`${assessmentRows} AND unit_id = ANY(ARRAY(SELECT id FROM visible_units))`}
    ), latest_assessments AS (
      SELECT DISTINCT ON (unit_id) * FROM assessments ORDER BY unit_id, created_at DESC, id DESC
    )`
  const joinAssessments = sql`
    LEFT JOIN assessments fixed ON fixed.id = c.current_assessment_id AND fixed.unit_id = c.unit_id
    LEFT JOIN latest_assessments latest ON latest.unit_id = c.unit_id AND c.current_assessment_id IS NULL
  `
  // The counting base of the narrow text search (visible units with head, contested members,
  // historical occurrences and retirement notices, each with its assessment and after the trash and
  // retirement filters) uses atomic_unit_search_population_v1, which triggers keep current in the
  // writing transaction (migration V20261211000000). The rows carry no visibility decision: heads,
  // current_heads and visible_units below apply the unchanged row policies exactly as the live form did,
  // and the table has the unit policy of atomic_unit_transition. Units written outside READ COMMITTED
  // carry a 'recheck' row and are computed live here, with the previous logic.
  const tenantScope = (alias: string) => sql`${sql.ref(`${alias}.tenant_id`)} = ${input.tenantId}::uuid
    AND ${sql.ref(`${alias}.workspace_key`)} = ${TENANT_WORKSPACE_KEY}::uuid`
  const recheckGate = sql`EXISTS (SELECT 1 FROM recheck_units)`
  const noticeCondition = (retired: string, event: string) => sql`((${sql.ref(`${retired}.next_state`)} = 'invalidated'
      AND ${sql.ref(`${event}.retirement_type`)} IN ('user_retract','user_forget','retracted'))
    OR (${sql.ref(`${retired}.next_state`)} = 'superseded' AND ${sql.ref(`${event}.retirement_type`)} IN ('user_correct', 'source_update')))`
  const narrowCandidates = sql`search_transitions AS MATERIALIZED (
          -- Only context and contradiction transitions, through idx_atomic_unit_transition_search_context_v1.
          SELECT unit_id, superseding_unit_id, next_state, transition_type, reason_code
          ${readKnowledge('transition', 'local').from} t
          WHERE ${tenantScope('t')}
            AND (contradiction_group_id IS NOT NULL OR next_state IN ('superseded', 'contradicted')
              OR transition_type = 'user_correct'
              OR (transition_type = 'evidence_changed' AND reason_code = 'OWNER_CORRECTION_EVIDENCE'))
            AND (unit_id IN (SELECT id FROM visible_units) OR superseding_unit_id IN (SELECT id FROM visible_units))
        ), stored_population AS MATERIALIZED (
          SELECT p.unit_id, p.head_id, p.candidate_kind, p.head_version, p.exposure_state, p.contradiction_group_id,
            p.current_assessment_id, p.is_retracted_notice, p.retired_at, p.retirement_state, p.superseding_unit_id,
            p.reason_text, p.resolved_authority_class, p.support_state, p.confirmation_state
          ${readKnowledge('population', 'local').from} p
          WHERE ${tenantScope('p')}
        ), recheck_units AS MATERIALIZED (
          SELECT DISTINCT unit_id FROM stored_population WHERE candidate_kind = 'recheck'
        ), recheck_members AS MATERIALIZED (
          SELECT id, subject_object_ref_id, primary_scope_object_ref_id, label_key, label_schema_version
          FROM visible_units WHERE ${recheckGate} AND id IN (SELECT unit_id FROM recheck_units)
        ), recheck_transitions AS MATERIALIZED (
          SELECT unit_id, unit_sequence, affected_head_key, previous_state, next_state, transition_type, created_at,
            superseding_unit_id, reason_text, contradiction_group_id
          ${readKnowledge('transition', 'local').from} t
          WHERE ${recheckGate} AND ${tenantScope('t')} AND unit_id = ANY(ARRAY(SELECT id FROM recheck_members))
        ), recheck_retired AS MATERIALIZED (
          SELECT latest.unit_id, latest.next_state
          FROM (
            SELECT DISTINCT ON (unit_id) unit_id, next_state
            FROM recheck_transitions
            WHERE affected_head_key IS NULL
            ORDER BY unit_id, unit_sequence DESC
          ) latest
          WHERE latest.next_state IN ('superseded','invalidated','expired','archived')
        ), recheck_events AS (
          SELECT DISTINCT ON (event.unit_id) event.unit_id, event.transition_type AS retirement_type,
            event.created_at AS retirement_at, event.superseding_unit_id AS replacement_unit_id,
            event.reason_text AS retirement_reason_text
          FROM recheck_transitions event JOIN recheck_retired retired ON retired.unit_id = event.unit_id
          WHERE event.affected_head_key IS NULL AND retired.next_state IN ('invalidated','superseded')
            AND (event.previous_state IS DISTINCT FROM event.next_state
              OR event.transition_type IN ('user_retract','user_forget','retracted'))
          ORDER BY event.unit_id, event.unit_sequence DESC
        ), recheck_assessments AS MATERIALIZED (
          SELECT unit_id, id, created_at, resolved_authority_class, support_state, confirmation_state
          ${readKnowledge('assessment', 'local').from} a
          WHERE ${recheckGate} AND ${tenantScope('a')} AND unit_id = ANY(ARRAY(SELECT id FROM recheck_members))
        ), recheck_latest AS (
          SELECT DISTINCT ON (unit_id) * FROM recheck_assessments ORDER BY unit_id, created_at DESC, id DESC
        ), recheck_current AS (
          SELECT h.id AS head_id, 'active'::text AS candidate_kind, h.head_version, h.exposure_state,
            h.contradiction_group_id, h.current_assessment_id, h.current_unit_id AS unit_id
          FROM current_heads h
          WHERE h.exposure_state = 'active' AND h.current_assessment_id IS NOT NULL
            AND h.current_unit_id IN (SELECT id FROM recheck_members)
          UNION
          SELECT h.id, 'contested', h.head_version, h.exposure_state, h.contradiction_group_id, NULL::uuid, member.id
          FROM current_heads h JOIN recheck_transitions transition ON transition.contradiction_group_id = h.contradiction_group_id
          JOIN recheck_members member ON member.id = transition.unit_id
            AND member.subject_object_ref_id = h.subject_object_ref_id
            AND member.primary_scope_object_ref_id = h.primary_scope_object_ref_id
            AND member.label_key = h.label_key AND member.label_schema_version = h.label_semantic_major_version
          WHERE h.exposure_state = 'contested'
          UNION
          SELECT NULL::uuid, 'historical', NULL::bigint, 'active', NULL::uuid, NULL::uuid, member.id FROM recheck_members member
        ), recheck_candidates AS (
          SELECT c.unit_id, c.head_id, c.candidate_kind, c.head_version, c.exposure_state, c.contradiction_group_id,
            c.current_assessment_id, false AS is_retracted_notice, NULL::timestamptz AS retired_at,
            NULL::text AS retirement_state, NULL::uuid AS superseding_unit_id, NULL::text AS reason_text
          FROM recheck_current c
          UNION ALL
          SELECT retired.unit_id, NULL::uuid, 'notice', NULL::bigint, 'inactive', NULL::uuid, NULL::uuid, true,
            event.retirement_at, retired.next_state, event.replacement_unit_id, event.retirement_reason_text
          FROM recheck_retired retired JOIN recheck_events event ON event.unit_id = retired.unit_id
          WHERE ${noticeCondition('retired', 'event')}
        ), search_population AS NOT MATERIALIZED (
          SELECT * FROM stored_population
          WHERE candidate_kind <> 'recheck' AND unit_id NOT IN (SELECT unit_id FROM recheck_units)
          UNION ALL
          SELECT c.*,
            COALESCE(fixed.resolved_authority_class, latest.resolved_authority_class),
            COALESCE(fixed.support_state, latest.support_state),
            COALESCE(fixed.confirmation_state, latest.confirmation_state)
          FROM recheck_candidates c
          LEFT JOIN recheck_assessments fixed ON fixed.id = c.current_assessment_id AND fixed.unit_id = c.unit_id
          LEFT JOIN recheck_latest latest ON latest.unit_id = c.unit_id AND c.current_assessment_id IS NULL
          WHERE COALESCE(fixed.id, latest.id) IS NOT NULL
            AND (c.is_retracted_notice OR NOT EXISTS (SELECT 1 ${readKnowledge('trash', 'local').from} trash
              WHERE ${tenantScope('trash')} AND trash.unit_id = c.unit_id AND trash.deleted_at IS NOT NULL))
            AND (c.is_retracted_notice OR NOT EXISTS (SELECT 1 FROM recheck_retired retired WHERE retired.unit_id = c.unit_id))
        ), candidates AS (
          -- Visibility as in the live form: a head only while it is a visible current head, a historical
          -- occurrence or a notice only without a visible head on the unit, and (in population) every
          -- unit only while it is in visible_units. Exclude null head claims before NOT IN
          -- so a vacant head cannot hide unrelated historical units or notices.
          SELECT ${populationCandidateColumns('p')}, p.resolved_authority_class, p.support_state, p.confirmation_state
          FROM search_population p
          WHERE p.candidate_kind IN ('active', 'contested')
            AND EXISTS (SELECT 1 FROM current_heads h WHERE h.id = p.head_id AND h.exposure_state = p.exposure_state)
          UNION ALL
          SELECT ${populationCandidateColumns('p')}, p.resolved_authority_class, p.support_state, p.confirmation_state
          FROM search_population p
          WHERE p.candidate_kind = 'historical'
            AND EXISTS (SELECT 1 FROM visible_units occurrence
              JOIN unnest(${HISTORICAL_EVENT_LABELS.map(label => label.key)}::text[],
                ${HISTORICAL_EVENT_LABELS.map(label => label.version)}::integer[]) historical_label(label_key, label_version)
                ON historical_label.label_key = occurrence.label_key
                  AND historical_label.label_version = occurrence.label_schema_version
              WHERE occurrence.id = p.unit_id)
            AND p.unit_id NOT IN (SELECT current_unit_id FROM heads WHERE current_unit_id IS NOT NULL)
          UNION ALL
          SELECT ${populationCandidateColumns('p')}, p.resolved_authority_class, p.support_state, p.confirmation_state
          FROM search_population p
          WHERE p.candidate_kind = 'notice'
            AND p.unit_id NOT IN (SELECT current_unit_id FROM heads WHERE current_unit_id IS NOT NULL)
        ),`
  // Search keeps the old visible and assessed population for its counts. Only rows that
  // can affect text selection, source state or the existing context reads reach phase two.
  // The candidates already carry their assessment and passed the trash and retirement filters
  // (search population table).
  const textPopulation = sql`
    ${orderedTerms ? sql`search_tokens AS MATERIALIZED (
      SELECT token.* FROM terms
      CROSS JOIN LATERAL unnest(terms.lexemes, terms.prefixes, terms.lexeme_texts) token(lexeme, prefix, lexeme_text)
      ORDER BY length(token.lexeme_text), token.lexeme
    ), reverse_search_tokens AS MATERIALIZED (
      SELECT * FROM search_tokens ORDER BY length(lexeme_text) DESC, lexeme
    ),` : sql``} text_matches AS MATERIALIZED (
      SELECT u.id, text_match.*
      FROM visible_units u CROSS JOIN terms
      ${orderedTerms ? sql`CROSS JOIN LATERAL (
        -- Stop on the first supporting term, or the first missing term. Derive
        -- the escaped document text from the same admitted immutable vector.
        SELECT EXISTS (
          SELECT 1 FROM search_tokens token
          WHERE ${knowledgeSearchTokenMatch(sql`u.search_tsv`, sql`u.lexeme_text`)}
        ) AS lexical_word_match,
          cardinality(terms.lexemes) IS NOT NULL AND NOT EXISTS (
            SELECT 1 FROM reverse_search_tokens token
            WHERE (${knowledgeSearchTokenMatch(sql`u.search_tsv`, sql`u.lexeme_text`)}) IS NOT TRUE
          ) AS lexical_match
        OFFSET 0
      ) text_match` : knowledgeSearchMatch(sql`u.search_tsv`, false)}
      WHERE EXISTS (SELECT 1 FROM candidates c WHERE c.unit_id = u.id)
    ), population AS MATERIALIZED (
      SELECT ${populationCandidateColumns('c')}, u.observed_at, u.subject_object_ref_id, u.primary_scope_object_ref_id, u.label_key,
        text_match.lexical_word_match AS word_match, text_match.lexical_match AS all_words_match,
        u.encrypted, c.resolved_authority_class, c.support_state, c.confirmation_state
      FROM candidates c JOIN visible_units u ON u.id = c.unit_id
      JOIN text_matches text_match ON text_match.id = u.id
    ), notebook_units AS MATERIALIZED (
      SELECT DISTINCT unit_id, subject_object_ref_id, primary_scope_object_ref_id
      FROM population WHERE label_key = 'sara.chat_note'
    ), census AS MATERIALIZED (
      SELECT ${context.forceInactiveCensus === true}::boolean OR NOT EXISTS (
        SELECT 1 FROM population WHERE (all_words_match OR encrypted) AND NOT is_retracted_notice
      ) AS inactive_census
    ), matching_subjects AS (
      SELECT DISTINCT subject_object_ref_id FROM population
      WHERE word_match OR encrypted AND NOT is_retracted_notice
    ), context_units AS MATERIALIZED (
      -- A live nonmatch can still be a predecessor, a resolution endpoint or
      -- correction evidence. Their admission and expansion stay in the gateway.
      SELECT DISTINCT CASE endpoint.side WHEN 'from' THEN t.unit_id ELSE t.superseding_unit_id END AS unit_id
      FROM search_transitions t
      CROSS JOIN (VALUES ('from'), ('to')) endpoint(side)
      WHERE ${searchContextTransition}
    ), text_candidates AS MATERIALIZED (
      SELECT p.*, bool_or(p.word_match OR p.encrypted OR p.contradiction_group_id IS NOT NULL
        OR p.exposure_state = 'contested'
        OR p.is_retracted_notice AND EXISTS (
          SELECT 1 FROM matching_subjects matched WHERE matched.subject_object_ref_id = p.subject_object_ref_id)
        OR NOT p.is_retracted_notice AND context.unit_id IS NOT NULL)
        OVER (PARTITION BY p.unit_id) AS keep_for_context
      FROM population p LEFT JOIN context_units context ON context.unit_id = p.unit_id
    ), live_source_units AS MATERIALIZED (
      SELECT p.unit_id FROM text_candidates p CROSS JOIN census
      WHERE NOT p.is_retracted_notice AND p.exposure_state <> 'contested'
        AND NOT p.all_words_match AND NOT p.encrypted AND (census.inactive_census OR p.keep_for_context)
    ), derivation_edges AS MATERIALIZED (
      -- Both consumers need the same RLS-filtered lineage rows for overlapping units.
      SELECT source.unit_id, source.source_object_ref_id
      ${readKnowledge('source', 'local').from} source
      WHERE source.tenant_id = ${input.tenantId}::uuid AND source.workspace_key = ${TENANT_WORKSPACE_KEY}::uuid
        AND source.unit_id = ANY(ARRAY(
          SELECT unit_id FROM live_source_units UNION SELECT unit_id FROM notebook_units
        ))
    ), source_edges AS MATERIALIZED (
      SELECT edge.unit_id, edge.source_object_ref_id FROM derivation_edges edge
      WHERE edge.unit_id IN (SELECT unit_id FROM live_source_units)
    ), notebook_refs AS (
      SELECT DISTINCT ref.id
      FROM object_ref ref
      WHERE ref.tenant_id = ${input.tenantId}::uuid AND ref.object_type IN ('chat_thread', 'chat_message')
        AND ref.id = ANY(ARRAY(
          SELECT subject_object_ref_id FROM notebook_units
          UNION
          SELECT primary_scope_object_ref_id FROM notebook_units
          UNION
          SELECT edge.source_object_ref_id FROM derivation_edges edge
          WHERE edge.unit_id IN (SELECT unit_id FROM notebook_units)
          UNION
          SELECT edge.evidence_object_ref_id ${readKnowledge('evidence', 'local').from} edge
          WHERE edge.tenant_id = ${input.tenantId}::uuid AND edge.workspace_key = ${TENANT_WORKSPACE_KEY}::uuid
            AND edge.unit_id = ANY(ARRAY(SELECT unit_id FROM notebook_units))
        ))
    ), referenced_objects AS MATERIALIZED (
      SELECT ref.id, ref.tenant_id, ref.object_id, ref.object_type, ref.deleted_at
      FROM object_ref ref
      WHERE ref.tenant_id = ${input.tenantId}::uuid AND ref.deleted_at IS NULL
        AND ref.object_type IN ('chat_thread', 'chat_message', 'email_message', 'email_thread')
        AND ref.id = ANY(ARRAY(SELECT DISTINCT source_object_ref_id FROM source_edges))
    ), live_chat_messages AS MATERIALIZED (
      ${liveChatMessages(sql`${input.tenantId}::uuid`, sql`message.id = ANY(ARRAY(
        SELECT object_id FROM referenced_objects WHERE object_type = 'chat_message'
      ))`)}
    ), live_email_messages AS MATERIALIZED (
      ${liveEmailMessages(sql`${input.tenantId}::uuid`, sql`message.id = ANY(ARRAY(
        SELECT object_id FROM referenced_objects WHERE object_type = 'email_message'
      ))`)}
    ), live_references AS MATERIALIZED (
      -- A native object can support many units. Apply its live-source state to every edge.
      SELECT ref.id FROM referenced_objects ref WHERE ${liveKnowledgeSourceReference(
        sql`ref.object_id IN (SELECT id FROM live_chat_messages)`,
        sql`ref.object_id IN (SELECT id FROM live_email_messages)`,
      )}
    ), live_sources AS MATERIALIZED (
      SELECT DISTINCT source.unit_id
      FROM source_edges source
      -- Keep this a membership test. A join rescanned every edge for each live reference.
      WHERE (source.source_object_ref_id IN (SELECT id FROM live_references)) IS TRUE
    ), classified AS MATERIALIZED (
      SELECT p.*, census.inactive_census,
        (p.unit_id IN (SELECT unit_id FROM live_sources)) IS NOT TRUE AS no_live_source
      FROM text_candidates p CROSS JOIN census
    ), candidate_counts AS (
      SELECT count(*) AS population_count,
        count(DISTINCT unit_id) FILTER (WHERE NOT is_retracted_notice
          AND NOT keep_for_context AND (NOT inactive_census OR NOT no_live_source)) AS early_nonmatch_count,
        (SELECT inactive_census FROM census) AS inactive_census,
        ARRAY(SELECT id FROM notebook_refs) AS notebook_refs,
        COALESCE(bool_or(is_retracted_notice), false) AS has_notices,
        COALESCE(array_agg(DISTINCT unit_id) FILTER (WHERE is_retracted_notice
          AND NOT keep_for_context), ARRAY[]::uuid[]) AS discarded_notice_ids,
        COALESCE(array_agg(DISTINCT unit_id) FILTER (WHERE is_retracted_notice
          AND NOT keep_for_context AND retirement_state = 'superseded'), ARRAY[]::uuid[]) AS superseded_notice_ids
      FROM classified
    )`
  // A hidden or non-development head can still disqualify an occurrence or notice.
  // Read every current-unit claim visible under the same tenant and workspace policy.
  const candidateHeads = sharedHeads ? sql`current_heads` : sql`heads`
  const literalSeedHeadsCte = literalSeedHeads ? sql`development_heads AS MATERIALIZED (
    SELECT ${sql.join(HEAD_COLUMNS.map(column => sql.ref(`h.${column}`)))}
    ${readKnowledge('head', 'local').from} h
    WHERE h.tenant_id = ${input.tenantId}::uuid AND h.workspace_key = ${TENANT_WORKSPACE_KEY}::uuid
      AND h.current_unit_id IN (SELECT id FROM development_seed)
  ),` : sql``
  const batchHeadClaims = batchHeads ? sql`
    ${sharedHeads ? sql`current_heads AS MATERIALIZED (
      SELECT h.* FROM heads h WHERE h.exposure_state IN ('active', 'contested')
        ${sentenceHeads ? sql`AND h.label_key LIKE 'dev.%'` : developmentThread ? sql`` : sql`AND ${headOutsideDevelopment}`}
    ),` : sql``}
    head_claims AS MATERIALIZED (
      SELECT current_unit_id ${literalSeedHeads ? sql`FROM development_heads` : sharedHeads ? sql`FROM heads` : readKnowledge('head', 'local').from}
      ${literalSeedHeads ? sql`WHERE current_unit_id IS NOT NULL` : sql`WHERE tenant_id = ${input.tenantId}::uuid AND workspace_key = ${TENANT_WORKSPACE_KEY}::uuid
        AND current_unit_id IS NOT NULL ${developmentSeedClaim}`}
    ), ${batchAssessments},
  ` : sql``
  const unitColumns = sql.join(UNIT_COLUMNS.map(projectColumn))
  const subjectScope = sql`WHERE ${candidateScope}
    AND ${aboutMe && !systemC ? sql`(u.subject_object_ref_id = ${subject!.object_ref_id}::uuid OR u.id = ANY(${matchingUnits}))` : sql`true`}
    ${isDevelopmentSubjectType(input.objectType) ? sql`AND u.label_key LIKE 'dev.%'
      ${input.developmentUnitIds ? sql`AND u.id = ANY(${input.developmentUnitIds}::uuid[])` : sql``}` : sql``}`
  const candidate = aboutMe || recentChanges ? sql<KnowledgeAtomicCandidateRow>`(
        SELECT ${systemC ? sql`subject.position,` : sql``} ${unitColumns}, head.head_id, head.head_version, head.exposure_state, head.contradiction_group_id,
          to_jsonb(assessment) AS assessment, lifecycle.next_state AS lifecycle_state,
          lifecycle.effective_at AS lifecycle_at,
          CASE WHEN u.label_key LIKE 'dev.%' THEN lifecycle.transaction_at ELSE lifecycle.created_at END AS lifecycle_recorded_at,
          lifecycle.superseding_unit_id, lifecycle.transition_type, lifecycle.reason_code, lifecycle.reason_text, 0::float8 AS lexical_score,
          to_char(${changedAt} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS change_cursor_at
        FROM ${systemC ? sql`system_c_subjects subject
          ${readKnowledge('unit', 'local').join} u ON subject.own_user
            AND (u.subject_object_ref_id = subject.subject_ref OR u.id = ANY(subject.linked_unit_ids))`
          : sql`atomic_unit u ${shared}`}
        LEFT JOIN LATERAL (
          SELECT h.id AS head_id, h.head_version, h.exposure_state, h.contradiction_group_id
          ${readKnowledge('head', 'local').from} h WHERE h.tenant_id = u.tenant_id AND h.workspace_key = u.workspace_key
            AND h.current_unit_id = u.id ORDER BY h.head_version DESC LIMIT 1
        ) head ON true
        LEFT JOIN LATERAL (
          SELECT ${sql.join(ASSESSMENT_COLUMNS.map(column => sql.ref(`a.${column}`)))} ${readKnowledge('assessment', 'local').from} a WHERE a.tenant_id = u.tenant_id
            AND a.workspace_key = u.workspace_key AND a.unit_id = u.id
          ORDER BY a.created_at DESC, a.id DESC LIMIT 1
        ) assessment ON true
        ${latestLifecycle}
        ${subjectScope}
          ${recentChanges?.unitRefs ? sql`AND u.id = ANY(${recentChanges.unitRefs.map(ref => ref.slice(12))}::uuid[])
            AND ${exactUnitPolicy}
            ${developmentThread ? sql`AND (u.label_key NOT LIKE 'dev.%' OR ${developmentThread})` : sql``}` : sql``}
          ${recentWindow ? sql`AND ${recentWindow} AND ${changeScope}
            AND ${recentChanges?.development ? sql`u.label_key LIKE 'dev.%'` : sql`u.label_key NOT LIKE 'dev.%'`}` : sql``}
          ${changePosition ? sql`AND (${changedAt},u.id) < (${changePosition.at}::timestamptz,${changePosition.id}::uuid)` : sql``}
        ${systemC ? sql`` : sql`ORDER BY ${recentChanges ? sql`${changedAt} DESC` : sql`u.observed_at DESC`}, u.id DESC`}
      
)` : sql<KnowledgeAtomicCandidateRow>`(
        WITH ${developmentActionCtes}${developmentSeedCte}${literalSeedHeadsCte}${scopeHeadsToVisibleUnits ? visibleUnits : sql``}heads AS MATERIALIZED (
          ${literalSeedHeads ? sql`SELECT ${sql.join(HEAD_COLUMNS.map(column => sql.ref(`h.${column}`)))}
          FROM development_heads h
          WHERE h.tenant_id = ${input.tenantId}::uuid
            AND h.workspace_key = ${TENANT_WORKSPACE_KEY}::uuid
            AND h.label_key LIKE 'dev.%'
            AND h.exposure_state IN ('active', 'contested')` : sql`SELECT ${systemC ? sql`h.position,` : sql``} ${systemC || narrowPopulation || sharedHeads
            ? candidateHeadColumns : sql.join(HEAD_COLUMNS.map(column => sql.ref(`h.${column}`)))}
          ${systemC ? sql`FROM system_c_heads` : readKnowledge('head', 'local').from} h
          WHERE h.tenant_id = ${input.tenantId}::uuid
            AND h.workspace_key = ${TENANT_WORKSPACE_KEY}::uuid
            ${context.developmentActionScoped ? sql`
              AND (${headSubjectMatch} OR h.id = ANY(ARRAY(SELECT id FROM development_issue_heads)))
            ` : systemC || querySearch ? sql`` : sql`AND ${subjectRefs.length > 0 || linkedUnitIds.length > 0}::boolean AND ${headSubjectMatch}`}
            ${querySearch && !narrowPopulation && !questionProjection && !developmentThread && !sentenceHeads ? (input.category === 'dev' ? sql`AND h.label_key LIKE 'dev.%' ${developmentSeedHead}` : sql`AND h.label_key NOT LIKE 'dev.%'`) : sql``}
            ${narrowPopulation || (questionProjection && !workspaceQuestion && !developmentThread) ? sql`AND ${headOutsideDevelopment}` : sql``}
            ${developmentLabels}
            ${narrowPopulation || sharedHeads ? sql`` : sql`AND h.exposure_state IN ('active', 'contested')`}
            ${visibleUnitHeads}`}
        ), ${narrowPopulation ? sql`current_heads AS (
          SELECT * FROM heads WHERE label_key NOT LIKE 'dev.%' AND exposure_state IN ('active', 'contested')
        ), ${scopeHeadsToVisibleUnits ? sql`` : visibleUnits} ${narrowCandidates} terms AS (${knowledgeSearchTerms(query)}),`
        : sql`${scopeHeadsToVisibleUnits ? sql`` : visibleUnits} ${batchHeadClaims} current_candidates AS (
          SELECT ${systemC ? sql`h.position,` : sql``} h.id AS head_id, h.head_version, h.exposure_state, h.contradiction_group_id,
            h.current_assessment_id, h.current_unit_id AS unit_id
          FROM ${candidateHeads} h WHERE h.exposure_state = 'active' AND h.current_assessment_id IS NOT NULL
          UNION
          SELECT ${systemC ? sql`h.position,` : sql``} h.id, h.head_version, h.exposure_state, h.contradiction_group_id,
            NULL::uuid, transition.unit_id
          FROM ${candidateHeads} h ${readKnowledge('transition', 'local').join} transition
            ON transition.tenant_id = h.tenant_id AND transition.workspace_key = h.workspace_key
              AND transition.contradiction_group_id = h.contradiction_group_id
          ${querySearch ? sql`JOIN visible_units` : readKnowledge('unit', 'local').join} member ON member.tenant_id = h.tenant_id
            AND member.workspace_key = h.workspace_key AND member.id = transition.unit_id
            AND member.subject_object_ref_id = h.subject_object_ref_id
            AND member.primary_scope_object_ref_id = h.primary_scope_object_ref_id
            AND member.label_key = h.label_key AND member.label_schema_version = h.label_semantic_major_version
          WHERE h.exposure_state = 'contested'
          ${querySearch || mailPerson ? sql`UNION
          SELECT NULL::uuid, NULL::integer, 'active'::text, NULL::uuid, NULL::uuid, occurrence.id
          ${querySearch ? sql`FROM visible_units` : readKnowledge('unit', 'local').from} occurrence
          JOIN unnest(${HISTORICAL_EVENT_LABELS.map(label => label.key)}::text[],
            ${HISTORICAL_EVENT_LABELS.map(label => label.version)}::integer[]) historical_label(label_key, label_version)
            ON historical_label.label_key = occurrence.label_key
              AND historical_label.label_version = occurrence.label_schema_version
          WHERE occurrence.tenant_id = ${input.tenantId}::uuid AND occurrence.workspace_key = ${TENANT_WORKSPACE_KEY}::uuid
            AND ${querySearch ? sql`true` : sql`occurrence.subject_object_ref_id = ANY(${subjectRefs}::uuid[])`}
            AND ${batchHeads ? sql`occurrence.id NOT IN (SELECT current_unit_id FROM head_claims)`
              : sql`NOT EXISTS (SELECT 1 ${readKnowledge('head', 'local').from} current_head WHERE current_head.tenant_id = occurrence.tenant_id
                AND current_head.workspace_key = occurrence.workspace_key AND current_head.current_unit_id = occurrence.id)`}` : sql``}
        ), ${querySearch ? literalSeedTransitions
          ? sql`${literalTransitions} ${literalRetiredUnits},`
          : sql`retired_units AS MATERIALIZED (
          SELECT latest_state.unit_id, latest_state.next_state, latest_state.transition_type, latest_state.created_at, latest_state.superseding_unit_id, retirement_event.transition_type AS retirement_type,
            retirement_event.retirement_at, ${input.category === 'dev' ? sql`retirement_event.retired_recorded_at,` : sql``}
            retirement_event.superseding_unit_id AS replacement_unit_id, retirement_event.reason_text AS retirement_reason_text FROM (
            SELECT DISTINCT ON (unit_id) unit_id, next_state, transition_type, created_at, superseding_unit_id
            ${candidateTransitions}
            ORDER BY unit_id, unit_sequence DESC
          ) latest_state
          LEFT JOIN LATERAL (
            SELECT event.transition_type,
              ${input.category === 'dev' ? sql`CASE WHEN event.next_state IN ('superseded','expired') OR event.transition_type = 'user_retract'
                THEN event.effective_at ELSE event.created_at END AS retirement_at,
                event.transaction_at AS retired_recorded_at` : sql`event.created_at AS retirement_at`},
              event.superseding_unit_id, event.reason_text ${readKnowledge('transition', 'local').from} event
            WHERE event.tenant_id = ${input.tenantId}::uuid AND event.workspace_key = ${TENANT_WORKSPACE_KEY}::uuid
              AND event.unit_id = latest_state.unit_id AND event.affected_head_key IS NULL
              AND (event.previous_state IS DISTINCT FROM event.next_state
                OR event.transition_type IN ('user_retract','user_forget','retracted'))
            ORDER BY event.unit_sequence DESC LIMIT 1
          ) retirement_event ON true
          WHERE latest_state.next_state IN ('superseded','invalidated','expired','archived')
        ),` : sql``} ${twoPhase ? sql`` : sql`terms AS (
          SELECT to_tsquery('simple', string_agg(quote_literal(term.lexeme), ' | ')) AS query
          FROM unnest(to_tsvector('simple', ${query})) term
        ),`} candidates AS (
          SELECT ${systemC ? sql`current_candidates.position,` : sql``} current_candidates.head_id, current_candidates.head_version, current_candidates.exposure_state, current_candidates.contradiction_group_id, current_candidates.current_assessment_id, current_candidates.unit_id, false AS is_retracted_notice
          FROM current_candidates
          ${querySearch ? sql`UNION ALL
          SELECT NULL::uuid, NULL::integer, 'inactive'::text, NULL::uuid, NULL::uuid,
            retired.unit_id, true
          FROM retired_units retired
          ${developmentBeforeAction ? sql`` : sql`WHERE ((retired.next_state = 'invalidated'
              AND retired.retirement_type IN ('user_retract','user_forget','retracted'))
            OR (retired.next_state = 'superseded' AND retired.retirement_type IN ('user_correct', 'source_update')))
            AND ${batchHeads ? sql`retired.unit_id NOT IN (SELECT current_unit_id FROM head_claims)`
              : sql`NOT EXISTS (SELECT 1 ${readKnowledge('head', 'local').from} live_head
                WHERE live_head.tenant_id = ${input.tenantId}::uuid
                  AND live_head.workspace_key = ${TENANT_WORKSPACE_KEY}::uuid
                  AND live_head.current_unit_id = retired.unit_id)`}`}` : sql``}
        )`}${narrowPopulation ? sql` ${textPopulation}, selected_candidates AS (` : querySearch ? sql`, read_candidates AS MATERIALIZED (
          -- Join retirement once for the complete candidate set. Joining it after the
          -- per-unit assessment lateral made PostgreSQL rescan it for every candidate.
          SELECT c.head_id, c.head_version, c.exposure_state, c.contradiction_group_id, c.current_assessment_id, c.unit_id, c.is_retracted_notice, retirement.retirement_at AS retired_at, retirement.next_state AS retirement_state,
            ${input.category === 'dev' ? sql`retirement.retired_recorded_at,` : sql``}
            retirement.replacement_unit_id AS superseding_unit_id, retirement.retirement_reason_text AS reason_text
          FROM candidates c LEFT JOIN retired_units retirement ON retirement.unit_id = c.unit_id
        )` : sql``}
        SELECT ${systemC ? sql`c.position,` : sql``} ${narrowPopulation ? sql`c.unit_id AS id, c.observed_at,
          u.subject_object_ref_id, u.primary_scope_object_ref_id, u.value_object_ref_id, u.unit_type, u.label_key,
          u.label_schema_version, u.schema_version, u.qualifier_schema_version, u.value_type, u.sensitivity,
          u.valid_from, u.valid_until, u.encrypted` : twoPhase ? sql`u.id, u.observed_at, u.subject_object_ref_id, u.primary_scope_object_ref_id,
          u.value_object_ref_id, u.unit_type, u.label_key, u.label_schema_version, u.schema_version,
          u.qualifier_schema_version, u.value_type, u.sensitivity, u.valid_from, u.valid_until,
          u.encrypted${history ? sql`, u.binding_candidate, u.topic_pin_header, u.topic_fields,
            dev_subject.source_external_id AS development_subject_key, dev_subject.object_type AS development_subject_type,
            dev_subject.object_id AS development_subject_object_id` : sql``}${questionProjection ? sql`, u.value_json, u.value_ciphertext, u.value_nonce, u.value_tag, u.value_key_version,
            u.qualifiers_json, u.qualifiers_ciphertext, u.qualifiers_nonce, u.qualifiers_tag, u.qualifiers_key_version,
            false AS lexical_match, 0::float8 AS lexical_score` : sql``}` : sql`u.id, u.subject_object_ref_id, u.primary_scope_object_ref_id, u.value_object_ref_id,
          u.unit_type, u.label_key, u.label_schema_version, u.schema_version, u.qualifier_schema_version, u.value_type, u.sensitivity,
          u.observed_at, u.valid_from, u.valid_until,
          u.value_json, u.value_ciphertext, u.value_nonce, u.value_tag, u.value_key_version,
          u.qualifiers_json, u.qualifiers_ciphertext, u.qualifiers_nonce, u.qualifiers_tag, u.qualifiers_key_version`},
          c.head_id, c.head_version, c.exposure_state, c.contradiction_group_id, c.is_retracted_notice, COALESCE(c.head_id::text, 'ffffffff-ffff-ffff-ffff-ffffffffffff') AS __head_sort,
          ${querySearch ? sql`c.retired_at, c.retirement_state, c.superseding_unit_id, c.reason_text,` : sql``}
          ${querySearch && input.category === 'dev' ? sql`c.retired_recorded_at,` : sql``}
          ${narrowPopulation ? sql`jsonb_build_object(
            'resolved_authority_class', c.resolved_authority_class,
            'support_state', c.support_state,
            'confirmation_state', c.confirmation_state
          ) AS assessment, NOT c.no_live_source AS has_live_source,
          c.word_match AS lexical_word_match, c.all_words_match AS lexical_match,
          ${knowledgeSearchRank(sql`u.search_tsv`, sql`c.word_match`)}
          FROM classified c JOIN visible_units u ON u.id = c.unit_id CROSS JOIN terms
          WHERE c.keep_for_context OR (c.inactive_census AND NOT c.is_retracted_notice AND c.no_live_source)
          ` : sql`${batchHeads ? sql`jsonb_build_object(
            'resolved_authority_class', COALESCE(fixed.resolved_authority_class, latest.resolved_authority_class),
            'support_state', COALESCE(fixed.support_state, latest.support_state),
            'confirmation_state', COALESCE(fixed.confirmation_state, latest.confirmation_state)
          )` : sql`to_jsonb(assessment)`} AS assessment
          ${twoPhase ? sql`` : sql`,
          u.search_tsv @@ plainto_tsquery('simple', ${query}) AS lexical_match,
          COALESCE(ts_rank_cd(u.search_tsv, terms.query), 0)::float8 AS lexical_score`}
        FROM ${querySearch ? sql`read_candidates` : sql`candidates`} c ${querySearch ? sql`JOIN visible_units` : readKnowledge('unit', 'local').join} u ON u.id = c.unit_id
          AND u.tenant_id = ${input.tenantId}::uuid AND u.workspace_key = ${TENANT_WORKSPACE_KEY}::uuid
        ${history ? sql`LEFT JOIN object_ref dev_subject ON dev_subject.id = u.subject_object_ref_id
          AND dev_subject.tenant_id = u.tenant_id AND dev_subject.object_type = ANY(${DEVELOPMENT_SUBJECT_TYPES}::text[])
          AND dev_subject.deleted_at IS NULL AND dev_subject.no_ai_usage = false
          AND dev_subject.visibility_scope IN ('tenant', 'scope')` : sql``}
        ${twoPhase ? sql`` : sql`CROSS JOIN terms`}
        ${batchHeads ? joinAssessments : sql`JOIN LATERAL (
          SELECT a.resolved_authority_class, a.support_state, a.confirmation_state
          ${readKnowledge('assessment', 'local').from} a
          WHERE ${assessmentScope}
          ORDER BY a.created_at DESC, a.id DESC LIMIT 1
        ) assessment ON true`}
        ${querySearch ? sql`` : sql`LEFT JOIN LATERAL (
          SELECT latest.next_state
          ${readKnowledge('transition', 'local').from} latest
          WHERE latest.tenant_id = u.tenant_id AND latest.workspace_key = u.workspace_key
            AND latest.unit_id = u.id AND latest.affected_head_key IS NULL
          ORDER BY latest.unit_sequence DESC LIMIT 1
        ) lifecycle ON true`}
        WHERE u.tenant_id = ${input.tenantId}::uuid AND ${currentIsNotTrashed}
          ${batchHeads ? sql`AND COALESCE(fixed.id, latest.id) IS NOT NULL` : sql``}
          ${developmentBeforeAction ? sql`AND ${candidateScope}` : sql``}
          -- A withdrawn assertion is a notice only, never a current value. Subject/source
          -- deletion and NoAI still pass through the complete admission below.
          -- Heads own current exposure. Source facts begin with an inactive lifecycle;
          -- only an explicit later retirement overrides their active/contested head.
          AND ${querySearch ? currentIsNotRetired : sql`(lifecycle.next_state IS NULL OR lifecycle.next_state NOT IN
              ('superseded','invalidated','expired','archived'))`}
          ${issuedSearchNoticeIds ? sql`AND c.is_retracted_notice` : sql``}`}
        ${narrowPopulation ? sql`)
        SELECT selected_candidates.*, candidate_counts.*
        FROM selected_candidates LEFT JOIN candidate_counts ON false
        UNION ALL
        SELECT selected_candidates.*, candidate_counts.*
        FROM candidate_counts LEFT JOIN selected_candidates ON false`
          : systemC ? sql`` : sql`ORDER BY u.observed_at DESC, u.id DESC, c.head_id DESC`}
      
)`
  return { candidate, twoPhase, textSearch, developmentTextSearch, history, narrowPopulation, recentWindow, latestLifecycle, candidateScope, changeScope, changeCount, changedAt, datedEntry, replacedVersion }
}

/** Complete ordered candidate populations, keeping the same unit under each matching subject and head. */
export async function readSystemCKnowledgeCandidates(
  trx: Trx,
  input: Pick<KnowledgeAtomicReadInput, 'tenantId' | 'userId'>,
  subjects: readonly { position: number; context: KnowledgeCandidateQuery }[],
): Promise<Map<number, KnowledgeCandidateResult>> {
  if (!subjects.length) return new Map()
  const scope = subjects.map(({ position, context }) => ({
    position,
    own_user: context.aboutMe,
    subject_ref: context.subject?.object_ref_id,
    subject_refs: context.subjectRefs,
    linked_unit_ids: context.linkedUnitIds,
  }))
  // The SQL branches are the same as for one subject. Align their projections for
  // UNION ALL without serializing payloads (which include bytea) through JSON.
  const context: KnowledgeCandidateQuery = { input, aboutMe: true, querySearch: false,
    mailPerson: false, subject: null, subjectRefs: [], linkedUnitIds: [], query: '', changePosition: null }
  const columns = [...new Set([...contextColumns, ...currentColumns])]
  const unionColumns = (selected: readonly string[]) => sql.join(columns.map(column =>
    selected.includes(column) ? sql.ref(column) : sql`NULL AS ${sql.ref(column)}`))
  const headScope = sql`h.tenant_id = ${input.tenantId}::uuid AND h.workspace_key = ${TENANT_WORKSPACE_KEY}::uuid
    AND h.exposure_state IN ('active', 'contested')`
  const result = await sql<KnowledgeAtomicCandidateRow & { position: number }>`/* system_c_knowledge_candidates_v2 */
    WITH system_c_subjects AS MATERIALIZED (
      SELECT * FROM jsonb_to_recordset(${JSON.stringify(scope)}::jsonb) AS subject(
        position integer, own_user boolean, subject_ref uuid, subject_refs uuid[], linked_unit_ids uuid[]
      )
    ), linked_transitions AS MATERIALIZED (
      -- Read visible contradiction links once for the whole subject batch.
      SELECT t.unit_id, t.contradiction_group_id
      ${readKnowledge('transition', 'local').from} t
      WHERE t.tenant_id = ${input.tenantId}::uuid AND t.workspace_key = ${TENANT_WORKSPACE_KEY}::uuid
        AND t.contradiction_group_id IS NOT NULL
    ), system_c_heads AS (
      -- Carry the matched head through UNION so we do not fetch it again by id.
      SELECT subject.position, matched.*
      FROM system_c_subjects subject
      CROSS JOIN LATERAL (
        SELECT ${candidateHeadColumns} ${readKnowledge('head', 'local').from} h
        WHERE ${headScope} AND h.subject_object_ref_id = ANY(subject.subject_refs)
        UNION
        SELECT ${candidateHeadColumns} ${readKnowledge('head', 'local').from} h
        WHERE ${headScope} AND h.current_unit_id = ANY(subject.linked_unit_ids)
        UNION
        SELECT ${candidateHeadColumns}
        FROM (
          SELECT DISTINCT t.contradiction_group_id
          FROM linked_transitions t
          WHERE t.unit_id = ANY(subject.linked_unit_ids)
        ) linked
        ${readKnowledge('head', 'local').join} h ON h.contradiction_group_id = linked.contradiction_group_id
        WHERE ${headScope} AND h.contradiction_group_id IS NOT NULL
      ) matched
      WHERE NOT subject.own_user
    )
    SELECT position, ${unionColumns(contextColumns)}
    FROM ${buildKnowledgeCandidateSql(context, true).candidate} own_candidates
    UNION ALL
    SELECT position, ${unionColumns(currentColumns)}
    FROM ${buildKnowledgeCandidateSql({ ...context, aboutMe: false }, true).candidate} other_candidates
    ORDER BY position, observed_at DESC NULLS LAST, id DESC NULLS LAST, __head_sort DESC NULLS LAST
  `.execute(trx)
  const byPosition = new Map<number, KnowledgeCandidateResult>()
  for (const { position, __head_sort: _headSort, ...row } of result.rows) {
    const group = byPosition.get(position) ?? { rows: [], next: null }
    group.rows.push(row)
    byPosition.set(position, group)
  }
  return byPosition
}

/**
 * Every development unit that can enter a literal (identifier route) search answer.
 * The stored lexemes are `atomic_unit_dev_lexeme`, one row per lexeme of `search_tsv`, so a unit
 * can match any term of an open topic. For identifiers it matches all words exactly when `knowledgeSearchMatch` reports `lexical_match`: each query token
 * is a literal part of one of its lexemes (vocabulary trigram index), or its reparsed prefix query
 * matches (the partial dev GIN index on the same expression as `search_tsv`). Also kept: correction
 * predecessors and evidence of those matches, the identified subjects and links, lane rules named
 * by the question, and every unit with a deleted or withheld source/evidence object, so the source
 * census counts exactly as over the complete population. Everything else is counted, not read.
 */
async function readDevelopmentLiteralUnits(trx: Trx, tenantId: string, query: string, scope: DevelopmentLiteralScope) {
  const tenant = sql`${tenantId}::uuid`
  const workspace = sql`${TENANT_WORKSPACE_KEY}::uuid`
  const slugLanes = [...new Set(scope.lanes.filter(lane => /^[A-Za-z0-9-]+$/u.test(lane)).map(lane => lane.toLowerCase()))]
  const otherLanes = scope.lanes.some(lane => !/^[A-Za-z0-9-]+$/u.test(lane))
  const { rows } = await sql<{ id: string }>`/* development_literal_units_v1 */
    WITH terms AS MATERIALIZED (${knowledgeSearchTerms(query)}), tokens AS MATERIALIZED (
      SELECT token.lexeme, token.prefix FROM terms CROSS JOIN LATERAL unnest(terms.lexemes, terms.prefixes) token(lexeme, prefix)
    ), lexeme_units AS MATERIALIZED (
      -- sara_app has no SELECT on the dev vocabulary and lexeme tables; the definer function scopes by tenant.
      SELECT f.kind, f.token, f.unit_id
      FROM public.atomic_unit_dev_literal_units_v1(
        (SELECT COALESCE(array_agg(tokens.lexeme), ARRAY[]::text[]) FROM tokens), ${slugLanes}::text[], ${otherLanes}
      ) f
    ), token_units AS (
      SELECT lexeme_unit.token, lexeme_unit.unit_id AS id FROM lexeme_units lexeme_unit WHERE lexeme_unit.kind = 'token'
      UNION
      SELECT tokens.lexeme, u.id FROM tokens ${readKnowledge('unit', 'local').join} u
        ON u.search_tsv @@ tokens.prefix
      WHERE tokens.prefix IS NOT NULL AND u.tenant_id = ${tenant} AND u.workspace_key = ${workspace} AND u.label_key LIKE 'dev.%'
    ), word_units AS MATERIALIZED (
      SELECT token_units.id FROM token_units GROUP BY token_units.id
      ${scope.openTopic ? sql`` : sql`HAVING count(DISTINCT token_units.token) = (SELECT cardinality(lexemes) FROM terms)`}
      UNION SELECT u.id ${readKnowledge('unit', 'local').from} u
      WHERE u.tenant_id = ${tenant} AND u.workspace_key = ${workspace} AND u.label_key LIKE 'dev.%'
        AND (u.value_ciphertext IS NOT NULL OR u.qualifiers_ciphertext IS NOT NULL)
    ), corrected AS MATERIALIZED (
      SELECT correction.unit_id AS id ${readKnowledge('transition', 'local').from} correction
      WHERE correction.tenant_id = ${tenant} AND correction.workspace_key = ${workspace}
        AND correction.transition_type = 'user_correct' AND correction.superseding_unit_id IN (SELECT id FROM word_units)
    ), lane_units AS MATERIALIZED (
      -- Every lane rule key yields the lexeme 'lane'; a slug lane name also yields <lane> or <lane>/...
      -- (both measured on all 5,275 lane rules, 10.12.2026). The rule key itself decides below.
      SELECT DISTINCT lexeme_unit.unit_id AS id FROM lexeme_units lexeme_unit WHERE lexeme_unit.kind = 'lane'
    )
    SELECT id FROM word_units
    UNION SELECT id FROM corrected
    UNION SELECT evidence.superseding_unit_id ${readKnowledge('transition', 'local').from} evidence
      WHERE evidence.tenant_id = ${tenant} AND evidence.workspace_key = ${workspace}
        AND evidence.transition_type = 'evidence_changed' AND evidence.reason_code = 'OWNER_CORRECTION_EVIDENCE'
        AND evidence.superseding_unit_id IS NOT NULL
        AND evidence.unit_id IN (SELECT id FROM word_units UNION SELECT id FROM corrected)
    UNION SELECT u.id ${readKnowledge('unit', 'local').from} u
      WHERE u.tenant_id = ${tenant} AND u.workspace_key = ${workspace} AND u.label_key = 'dev.rule'
        AND u.id IN (SELECT id FROM lane_units)
        AND substring(u.qualifiers_json #>> '{fields,rule_key}' from '^lane:([^/]+)/') = ANY(${[...scope.lanes]}::text[])
    UNION SELECT u.id ${readKnowledge('unit', 'local').from} u
      WHERE u.tenant_id = ${tenant} AND u.workspace_key = ${workspace}
        AND (u.subject_object_ref_id = ANY(${[...scope.subjectRefs]}::uuid[]) OR u.id = ANY(${[...scope.unitIds]}::uuid[]))
    UNION SELECT source.unit_id FROM object_ref ref ${readKnowledge('source', 'local').join} source
        ON source.tenant_id = ref.tenant_id AND source.source_object_ref_id = ref.id AND source.workspace_key = ${workspace}
      WHERE ref.tenant_id = ${tenant} AND (ref.deleted_at IS NOT NULL OR ref.no_ai_usage)
    UNION SELECT edge.unit_id FROM object_ref ref ${readKnowledge('evidence', 'local').join} edge
        ON edge.tenant_id = ref.tenant_id AND edge.evidence_object_ref_id = ref.id AND edge.workspace_key = ${workspace}
      WHERE ref.tenant_id = ${tenant} AND (ref.deleted_at IS NOT NULL OR ref.no_ai_usage)
  `.execute(trx)
  return new Set(rows.map(row => row.id))
}

async function readDevelopmentPopulationCount(trx: Trx, tenantId: string) {
  const { rows } = await sql<{ count: string }>`
    SELECT count(*)::text AS count
    ${readKnowledge('unit', 'local').from} u
    WHERE u.tenant_id = ${tenantId}::uuid AND u.workspace_key = ${TENANT_WORKSPACE_KEY}::uuid
      AND u.label_key LIKE 'dev.%'
      AND ${notSaraHiddenUnit('u')}
      AND NOT EXISTS (SELECT 1 ${readKnowledge('trash', 'local').from} trash
        WHERE trash.tenant_id = u.tenant_id AND trash.workspace_key = u.workspace_key
          AND trash.unit_id = u.id AND trash.deleted_at IS NOT NULL)
  `.execute(trx)
  return Number(rows[0]?.count ?? 0)
}

/**
 * DB-PERF DEVFAST: resolve the development search seed from existing postings.
 * Literal searches reuse atomic_unit_dev_literal_units_v1 before any candidate
 * read. Sentence searches resolve exact, prefix, stem and fuzzy vocabulary
 * operands through atomic_unit_dev_search_candidates_v1. Only unit ids enter the
 * unchanged candidate query; every returned row still passes RLS and admission.
 */
async function readDevelopmentSearchSeed(
  trx: Trx, tenantId: string, query: string, literalScope?: DevelopmentLiteralScope,
) {
  if (!literalScope) {
    const populationCount = await readDevelopmentPopulationCount(trx, tenantId)
    const seed = new Set<string>()
    const { rows } = await sql<{ unit_id: string }>`
      WITH terms AS MATERIALIZED (${developmentKnowledgeSearchTerms(query)})
      SELECT matched.unit_id
      FROM terms
      CROSS JOIN LATERAL public.atomic_unit_dev_search_candidates_v1(
        coalesce(terms.lexemes, ARRAY[]::text[]),
        ${developmentQueryStems(sql`terms.german_query`)},
        ${developmentQueryStems(sql`terms.english_query`)},
        terms.german_query, terms.english_query, terms.rank_query
      ) matched
      WHERE terms.lexemes IS NOT NULL
    `.execute(trx)
    for (const row of rows) seed.add(row.unit_id)
    if (seed.size) {
      const support = await sql<{ id: string }>`
        WITH seed AS MATERIALIZED (SELECT unnest(${[...seed]}::uuid[]) AS id),
        seed_groups AS MATERIALIZED (
          SELECT DISTINCT grouped.contradiction_group_id, grouped.subject_object_ref_id FROM (
            SELECT head.contradiction_group_id, head.subject_object_ref_id
            FROM public.atomic_unit_head head
            WHERE head.tenant_id = ${tenantId}::uuid AND head.workspace_key = ${TENANT_WORKSPACE_KEY}::uuid
              AND head.contradiction_group_id IS NOT NULL
              AND head.current_unit_id IN (SELECT id FROM seed)
            UNION
            SELECT head.contradiction_group_id, head.subject_object_ref_id
            FROM public.atomic_unit_transition transition
            JOIN public.atomic_unit_head head
              ON head.tenant_id = transition.tenant_id AND head.workspace_key = transition.workspace_key
              AND head.contradiction_group_id = transition.contradiction_group_id
            WHERE transition.tenant_id = ${tenantId}::uuid
              AND transition.workspace_key = ${TENANT_WORKSPACE_KEY}::uuid
              AND transition.contradiction_group_id IS NOT NULL
              AND transition.unit_id IN (SELECT id FROM seed)
          ) grouped WHERE grouped.contradiction_group_id IS NOT NULL
        ), contested AS MATERIALIZED (
          SELECT peer.current_unit_id AS id
          FROM seed_groups group_key
          JOIN public.atomic_unit_head peer
            ON peer.tenant_id = ${tenantId}::uuid AND peer.workspace_key = ${TENANT_WORKSPACE_KEY}::uuid
            AND peer.contradiction_group_id = group_key.contradiction_group_id
            AND peer.subject_object_ref_id = group_key.subject_object_ref_id
          WHERE peer.exposure_state = 'contested' AND peer.current_unit_id IS NOT NULL
            AND peer.label_key LIKE 'dev.%'
          UNION
          SELECT transition.unit_id AS id
          FROM seed_groups group_key
          JOIN public.atomic_unit_transition transition
            ON transition.tenant_id = ${tenantId}::uuid
            AND transition.workspace_key = ${TENANT_WORKSPACE_KEY}::uuid
            AND transition.contradiction_group_id = group_key.contradiction_group_id
          WHERE transition.affected_head_key IS NULL AND transition.unit_id IS NOT NULL
        ), corrections AS MATERIALIZED (
          SELECT transition.unit_id AS predecessor, transition.superseding_unit_id AS replacement
          FROM public.atomic_unit_transition transition
          WHERE transition.tenant_id = ${tenantId}::uuid
            AND transition.workspace_key = ${TENANT_WORKSPACE_KEY}::uuid
            AND transition.transition_type = 'user_correct'
            AND transition.superseding_unit_id IN (SELECT id FROM seed)
        ), evidence AS MATERIALIZED (
          SELECT transition.unit_id AS predecessor, transition.superseding_unit_id AS evidence_id
          FROM public.atomic_unit_transition transition
          JOIN corrections
            ON corrections.predecessor = transition.unit_id
          WHERE transition.tenant_id = ${tenantId}::uuid
            AND transition.workspace_key = ${TENANT_WORKSPACE_KEY}::uuid
            AND transition.transition_type = 'evidence_changed'
            AND transition.reason_code = 'OWNER_CORRECTION_EVIDENCE'
        ), support AS (
          SELECT id FROM contested WHERE id IS NOT NULL
          UNION SELECT predecessor FROM corrections WHERE predecessor IS NOT NULL
          UNION SELECT replacement FROM corrections WHERE replacement IS NOT NULL
          UNION SELECT predecessor FROM evidence WHERE predecessor IS NOT NULL
          UNION SELECT evidence_id FROM evidence WHERE evidence_id IS NOT NULL
        )
        SELECT DISTINCT unit.id
        FROM support
        JOIN public.atomic_unit unit
          ON unit.tenant_id = ${tenantId}::uuid AND unit.workspace_key = ${TENANT_WORKSPACE_KEY}::uuid
          AND unit.id = support.id AND unit.label_key LIKE 'dev.%'
      `.execute(trx)
      for (const row of support.rows) seed.add(row.id)
    }
    return { ids: [...seed], literal: undefined, populationCount }
  }
  // DB-PERF SLICE A: population count, literal seed and its contested/correction
  // support set are one read-only statement over one RLS snapshot. The old
  // three-statement chain repeated RLS helpers and paid three planning roundtrips;
  // every branch and filter below is the unchanged an internal task set.
  const tenant = sql`${tenantId}::uuid`
  const workspace = sql`${TENANT_WORKSPACE_KEY}::uuid`
  const slugLanes = [...new Set(literalScope.lanes.filter(lane => /^[A-Za-z0-9-]+$/u.test(lane)).map(lane => lane.toLowerCase()))]
  const otherLanes = literalScope.lanes.some(lane => !/^[A-Za-z0-9-]+$/u.test(lane))
  const { rows: [row] } = await sql<{ population_count: string; literal_ids: string[]; support_ids: string[] }>`
    WITH population AS MATERIALIZED (
      SELECT count(*)::text AS count
      ${readKnowledge('unit', 'local').from} u
      WHERE u.tenant_id = ${tenantId}::uuid AND u.workspace_key = ${workspace}
        AND u.label_key LIKE 'dev.%'
        AND ${notSaraHiddenUnit('u')}
        AND NOT EXISTS (SELECT 1 ${readKnowledge('trash', 'local').from} trash
          WHERE trash.tenant_id = u.tenant_id AND trash.workspace_key = u.workspace_key
            AND trash.unit_id = u.id AND trash.deleted_at IS NOT NULL)
    ), terms AS MATERIALIZED (${knowledgeSearchTerms(query)}), tokens AS MATERIALIZED (
      SELECT token.lexeme, token.prefix FROM terms CROSS JOIN LATERAL unnest(terms.lexemes, terms.prefixes) token(lexeme, prefix)
    ), lexeme_units AS MATERIALIZED (
      -- sara_app has no SELECT on the dev vocabulary and lexeme tables; the definer function scopes by tenant.
      SELECT f.kind, f.token, f.unit_id
      FROM public.atomic_unit_dev_literal_units_v1(
        (SELECT COALESCE(array_agg(tokens.lexeme), ARRAY[]::text[]) FROM tokens), ${slugLanes}::text[], ${otherLanes}
      ) f
    ), token_units AS (
      SELECT lexeme_unit.token, lexeme_unit.unit_id AS id FROM lexeme_units lexeme_unit WHERE lexeme_unit.kind = 'token'
      UNION
      SELECT tokens.lexeme, u.id FROM tokens ${readKnowledge('unit', 'local').join} u
        ON u.search_tsv @@ tokens.prefix
      WHERE tokens.prefix IS NOT NULL AND u.tenant_id = ${tenant} AND u.workspace_key = ${workspace} AND u.label_key LIKE 'dev.%'
        AND ${notSaraHiddenUnit('u')}
    ), word_units AS MATERIALIZED (
      SELECT token_units.id FROM token_units GROUP BY token_units.id
      ${literalScope.openTopic ? sql`` : sql`HAVING count(DISTINCT token_units.token) = (SELECT cardinality(lexemes) FROM terms)`}
      UNION SELECT u.id ${readKnowledge('unit', 'local').from} u
      WHERE u.tenant_id = ${tenant} AND u.workspace_key = ${workspace} AND u.label_key LIKE 'dev.%'
        AND ${notSaraHiddenUnit('u')}
        AND (u.value_ciphertext IS NOT NULL OR u.qualifiers_ciphertext IS NOT NULL)
    ), correction_transitions AS MATERIALIZED (
      -- One scan feeds both the user_correct predecessors and their evidence rows.
      SELECT transition.unit_id, transition.superseding_unit_id, transition.transition_type, transition.reason_code
      ${readKnowledge('transition', 'local').from} transition
      WHERE transition.tenant_id = ${tenant} AND transition.workspace_key = ${workspace}
        AND (transition.transition_type = 'user_correct'
          OR (transition.transition_type = 'evidence_changed' AND transition.reason_code = 'OWNER_CORRECTION_EVIDENCE'))
    ), corrected AS MATERIALIZED (
      SELECT correction.unit_id AS id FROM correction_transitions correction
      WHERE correction.transition_type = 'user_correct' AND correction.superseding_unit_id IN (SELECT id FROM word_units)
    ), evidence AS MATERIALIZED (
      SELECT evidence.superseding_unit_id AS id FROM correction_transitions evidence
      WHERE evidence.transition_type = 'evidence_changed' AND evidence.reason_code = 'OWNER_CORRECTION_EVIDENCE'
        AND evidence.superseding_unit_id IS NOT NULL
        AND evidence.unit_id IN (SELECT id FROM word_units UNION SELECT id FROM corrected)
    ), lane_units AS MATERIALIZED (
      -- Every lane rule key yields the lexeme 'lane'; a slug lane name also yields <lane> or <lane>/...
      -- (both measured on all 5,275 lane rules, 10.12.2026). The rule key itself decides below.
      SELECT DISTINCT lexeme_unit.unit_id AS id FROM lexeme_units lexeme_unit WHERE lexeme_unit.kind = 'lane'
    ), literal_ids AS MATERIALIZED (
      SELECT id FROM word_units
      UNION SELECT id FROM corrected
      UNION SELECT id FROM evidence
      UNION SELECT u.id ${readKnowledge('unit', 'local').from} u
        WHERE u.tenant_id = ${tenant} AND u.workspace_key = ${workspace} AND u.label_key = 'dev.rule'
          AND ${notSaraHiddenUnit('u')}
          AND u.id IN (SELECT id FROM lane_units)
          AND substring(u.qualifiers_json #>> '{fields,rule_key}' from '^lane:([^/]+)/') = ANY(${[...literalScope.lanes]}::text[])
      UNION SELECT u.id ${readKnowledge('unit', 'local').from} u
        WHERE u.tenant_id = ${tenant} AND u.workspace_key = ${workspace}
          AND ${notSaraHiddenUnit('u')}
          AND (u.subject_object_ref_id = ANY(${[...literalScope.subjectRefs]}::uuid[]) OR u.id = ANY(${[...literalScope.unitIds]}::uuid[]))
      UNION SELECT source.unit_id FROM object_ref ref ${readKnowledge('source', 'local').join} source
          ON source.tenant_id = ref.tenant_id AND source.source_object_ref_id = ref.id AND source.workspace_key = ${workspace}
        WHERE ref.tenant_id = ${tenant} AND (ref.deleted_at IS NOT NULL OR ref.no_ai_usage)
      UNION SELECT edge.unit_id FROM object_ref ref ${readKnowledge('evidence', 'local').join} edge
          ON edge.tenant_id = ref.tenant_id AND edge.evidence_object_ref_id = ref.id AND edge.workspace_key = ${workspace}
        WHERE ref.tenant_id = ${tenant} AND (ref.deleted_at IS NOT NULL OR ref.no_ai_usage)
    ), support_ids AS MATERIALIZED (
      -- Card 1.110 kept every contested/conflicting candidate row plus literal
      -- matches. Preserve that support set without reading the whole population.
      SELECT DISTINCT id FROM (
        SELECT h.current_unit_id AS id
        FROM public.atomic_unit_head h
        WHERE h.tenant_id = ${tenantId}::uuid AND h.workspace_key = ${TENANT_WORKSPACE_KEY}::uuid
          AND h.label_key LIKE 'dev.%' AND h.current_unit_id IS NOT NULL
          AND (h.exposure_state = 'contested' OR h.contradiction_group_id IS NOT NULL)
        UNION
        SELECT transition.unit_id AS id
        FROM public.atomic_unit_transition transition
        JOIN public.atomic_unit unit
          ON unit.tenant_id = transition.tenant_id AND unit.workspace_key = transition.workspace_key
          AND unit.id = transition.unit_id
        WHERE transition.tenant_id = ${tenantId}::uuid
          AND transition.workspace_key = ${TENANT_WORKSPACE_KEY}::uuid
          AND transition.affected_head_key IS NULL AND transition.contradiction_group_id IS NOT NULL
          AND unit.label_key LIKE 'dev.%'
      ) support WHERE id IS NOT NULL
    )
    SELECT population.count AS population_count,
      COALESCE((SELECT array_agg(id ORDER BY id) FROM literal_ids), ARRAY[]::uuid[]) AS literal_ids,
      COALESCE((SELECT array_agg(id ORDER BY id) FROM support_ids WHERE id NOT IN (SELECT id FROM literal_ids)), ARRAY[]::uuid[]) AS support_ids
    FROM population
  `.execute(trx)
  const literal = new Set<string>(row?.literal_ids ?? [])
  const seed = new Set<string>([...literal, ...(row?.support_ids ?? [])])
  return { ids: [...seed], literal, populationCount: Number(row?.population_count ?? 0) }
}

export async function readKnowledgeCandidates(trx: Trx, context: KnowledgeCandidateQuery): Promise<KnowledgeCandidateResult> {
  const { input, aboutMe, querySearch, query, issuedSearchNoticeIds } = context
  const { recentChanges } = input
  const shared = context.questionProjection || context.exactVersions ? chatQuestionPayloads(input) : undefined
  const payloads = shared?.rows
  const sharedIds = !payloads?.size ? [] : context.questionProjection ? [...payloads.keys()]
    : [...new Set(recentChanges?.unitRefs?.map(ref => ref.slice('atomic_unit:'.length)).filter(id => payloads.has(id)))]
  // DB-PERF DEVFAST: postings narrowing is proven only for the literal/identifier
  // route, whose ordering has no semantic channel. The sentence route uses
  // preparedRanking over the admitted population (live embeddings), so it keeps
  // the complete old population unchanged; narrowing it would silently change
  // semantic hits and order.
  const developmentFastPath = context.developmentFastPath !== false && !context.aboutMe && querySearch
    && !recentChanges && context.input.category === 'dev'
    && !context.input.developmentRelevance && !context.input.rankQuestion && !issuedSearchNoticeIds
    && !context.input.openWorkChatThreadId
    && context.developmentTextRankOnly === undefined && context.developmentLiteral !== undefined
  const developmentSeed = developmentFastPath
    ? await readDevelopmentSearchSeed(trx, input.tenantId, query, context.developmentLiteral) : undefined
  const candidateContext = developmentSeed
    ? { ...context, developmentSearchSeed: developmentSeed.ids } : context
  const { candidate, twoPhase, textSearch, developmentTextSearch, history, narrowPopulation,
    recentWindow, latestLifecycle, candidateScope, changeScope, changeCount, changedAt, datedEntry, replacedVersion } = buildKnowledgeCandidateSql(candidateContext, false, sharedIds)
  const sharePayloads = (rows: KnowledgeAtomicCandidateRow[]) => {
    if (!shared || !payloads) return
    const skipped = new Set(sharedIds)
    for (const row of rows) {
      // Only rows returned by this caller's RLS query can receive a payload.
      const prior = payloads.get(row.id)
      if (prior) {
        Object.assign(row, prior)
        if (skipped.has(row.id)) shared.reused++
      } else payloads.set(row.id, {
        value_json: row.value_json, value_ciphertext: row.value_ciphertext, value_nonce: row.value_nonce,
        value_tag: row.value_tag, value_key_version: row.value_key_version, qualifiers_json: row.qualifiers_json,
        qualifiers_ciphertext: row.qualifiers_ciphertext, qualifiers_nonce: row.qualifiers_nonce,
        qualifiers_tag: row.qualifiers_tag, qualifiers_key_version: row.qualifiers_key_version,
      })
    }
    recordStepTiming('knowledge.atomic.distinct_payloads', payloads.size)
    recordStepTiming('knowledge.atomic.reused_payloads', shared.reused)
  }
  const retirementColumns = input.category === 'dev' ? ['retired_recorded_at'] as const : []
  const selectedColumns = aboutMe || recentChanges ? contextColumns : querySearch
    ? [...currentColumns, ...retirementColumns, 'retired_at', 'retirement_state', 'superseding_unit_id', 'reason_text'] as const : currentColumns
  if (twoPhase) {
    if (context.questionProjection) {
      const rows = await trx.selectFrom(candidate.as('matched')).select(selectedColumns)
        .orderBy('observed_at', 'desc').orderBy('id', 'desc').orderBy('__head_sort', 'desc').execute()
      sharePayloads(rows)
      return { rows, next: null }
    }
    // Keep candidate multiplicity (a unit may occur under multiple heads) and SQL order.
    // The rank-only development page returns no payload rows, so the projection
    // columns the gateway's visibility and record checks read must pass through this select.
    const rankOnlyColumns = narrowPopulation || history || (developmentTextSearch && context.developmentTextRankOnly) ? [
      'subject_object_ref_id', 'primary_scope_object_ref_id', 'label_key', 'label_schema_version',
      'value_object_ref_id', 'unit_type', 'schema_version', 'qualifier_schema_version', 'value_type',
      'sensitivity', 'valid_from', 'valid_until', 'encrypted',
    ] as const : []
    const candidateQuery = trx.selectFrom(candidate.as('matched'))
      .$if(Boolean(context.actionPoint), query => query.modifyFront(sql`/* named_plan:knowledge_action_candidates_v1 */`))
      .$if(Boolean(context.explicitIds), query => query.modifyFront(sql`/* named_plan:knowledge_id_candidates_v1 */`))
      .select(['id', 'observed_at', 'head_id', 'head_version', 'exposure_state', 'contradiction_group_id',
        'is_retracted_notice', '__head_sort', 'assessment', 'retired_at', 'retirement_state', 'superseding_unit_id', 'reason_text',
        ...retirementColumns, ...rankOnlyColumns])
      .$if(history, query => query.select(['binding_candidate', 'topic_pin_header', 'topic_fields',
        'development_subject_key', 'development_subject_type', 'development_subject_object_id']))
      .$if(narrowPopulation, query => query.select([
        'lexical_word_match', 'lexical_match', 'lexical_exact_match', 'lexical_score',
        'has_live_source', 'population_count', 'early_nonmatch_count', 'inactive_census', 'notebook_refs',
        'has_notices', 'superseded_notice_ids', 'discarded_notice_ids',
      ]))
      .orderBy('observed_at', 'desc').orderBy('id', 'desc').orderBy('__head_sort', 'desc')
    const compiledCandidate = candidateQuery.compile()
    // P13's pg_stat_statements probe identifies the form by its leading comment.
    const candidates = (await trx.executeQuery<InferResult<typeof candidateQuery>[number]>(narrowPopulation
      ? { ...compiledCandidate, sql: `/* knowledge_text_population_v2 */ ${compiledCandidate.sql}` }
      : compiledCandidate)).rows
    const rows: KnowledgeAtomicCandidateRow[] = []
    let textPopulation: KnowledgeCandidateResult['textPopulation']
    if (narrowPopulation) {
      // The aggregate always supplies one row, even when no candidates survive.
      const counts = candidates.find(row => row.id === null)!
      textPopulation = {
        count: Number(counts.population_count),
        earlyNonmatches: Number(counts.early_nonmatch_count),
        inactiveCensus: counts.inactive_census === true,
        notebookRefs: counts.notebook_refs!,
        hasNotices: counts.has_notices === true,
        supersededNoticeIds: counts.superseded_notice_ids ?? [],
        discardedNoticeIds: counts.discarded_notice_ids ?? [],
      }
    }
    let selected = candidates.filter(row => row.id !== null)
    if (narrowPopulation) {
      return { rows: selected.map(row => ({ ...row, payload_omitted: true })), next: null, textPopulation }
    }
    if (developmentTextSearch && context.developmentLiteral && (selected.length > 0 || developmentSeed)) {
      // The population stays counted (examined, excluded, notices); only units that
      // can answer the literal question, or carry its source census, reach content and admission.
      const literal = developmentSeed?.literal ?? await readDevelopmentLiteralUnits(trx, input.tenantId, query, context.developmentLiteral)
      const keep = new Set(selected.filter(row => literal.has(row.id) || row.exposure_state === 'contested'
        || row.contradiction_group_id !== null).map(row => row.id))
      const dropped = selected.filter(row => !keep.has(row.id))
      const kept = selected.filter(row => keep.has(row.id))
      const live = kept.length ? await knowledgeLiveSources(input, sql`source.unit_id = ANY(${[...keep]}::uuid[])`).execute(trx) : { rows: [] }
      const liveIds = new Set(live.rows.map(row => row.unit_id))
      textPopulation = {
        count: developmentSeed?.populationCount ?? selected.length,
        earlyNonmatches: developmentSeed
          ? Math.max(0, developmentSeed.populationCount - new Set(kept.map(row => row.id)).size)
          : new Set(dropped.map(row => row.id)).size,
        inactiveCensus: true,
        notebookRefs: [],
        hasNotices: selected.some(row => row.is_retracted_notice),
        supersededNoticeIds: [],
        discardedNoticeIds: developmentSeed ? []
          : [...new Set(dropped.filter(row => row.is_retracted_notice).map(row => row.id))],
      }
      selected = kept.map(row => ({ ...row, has_live_source: liveIds.has(row.id) }))
    }
    if (history || (developmentTextSearch && context.developmentTextRankOnly)) {
      // Classify history from the same head scan. Preserve separate language
      // vocabularies for the binding and remaining units, including compounds.
      const ids = new Set<string>()
      const bindingIds = new Set<string>()
      for (const row of selected) {
        if (history && !row.development_subject_type) continue
        if (history && row.binding_candidate) bindingIds.add(row.id)
        else ids.add(row.id)
      }
      const rank = () => readDevelopmentKnowledgeSearchRanks(trx, input.tenantId, [...ids], query,
        history ? { historyBindingIds: [...bindingIds] } : context.developmentTextRankOnly === 'sentence'
          ? { sentencePostings: context.deliveryIndex === 'indexed' } : undefined)
      const ranks = history ? await timeStepAwait('knowledge.atomic.vocabulary_match_ms', rank) : await rank()
      return { rows: selected.map(row => ({ ...row, payload_omitted: true, ...(ranks.get(row.id) ?? {
        lexical_score: 0, lexical_match: false, lexical_word_match: false, lexical_exact_match: false,
      }) })), next: null,
        ...(developmentSeed ? { developmentPopulationCount: developmentSeed.populationCount } : {}) }
    }
    if (selected.length > 0) {
      const ids = [...new Set(selected.map(row => row.id))]
      // P13 already returned identity rows. Other searches still require live
      // match fields, including protected qualifiers for development ranking.
      const identityColumns = sql`u.id, u.subject_object_ref_id, u.primary_scope_object_ref_id, u.value_object_ref_id,
          u.unit_type, u.label_key, u.label_schema_version, u.schema_version, u.qualifier_schema_version, u.value_type, u.sensitivity,
          u.observed_at, u.valid_from, u.valid_until`
      // Only the pin marker, scope and exact displayed length participate in topic ranking.
      // Keep protected values opaque here. They need the existing request-local codec.
      const topicPrefix = context.deliveryIndex && context.developmentPrefixOnly === 'topic'
      const contentColumns = topicPrefix ? sql`${identityColumns},
          (u.value_ciphertext IS NOT NULL OR u.qualifiers_ciphertext IS NOT NULL) AS encrypted,
          true AS payload_omitted,
          substring(u.value_json->>'value' FROM '^note [^[:cntrl:]]+? von [^[:space:]]+ pin:') AS topic_pin_header,
          jsonb_strip_nulls(jsonb_build_object(
            'author_kind', u.qualifiers_json #> '{fields,author_kind}', 'kind', u.qualifiers_json #> '{fields,kind}',
            'rule_key', u.qualifiers_json #> '{fields,rule_key}',
            'cards', u.qualifiers_json #> '{fields,cards}', 'paths', u.qualifiers_json #> '{fields,paths}',
            'topics', u.qualifiers_json #> '{fields,topics}', 'withdrawn', u.qualifiers_json #> '{fields,withdrawn}',
            'issue_id', u.qualifiers_json #> '{fields,issue_id}', 'source_ref', u.qualifiers_json #> '{fields,source_ref}'
          )) || CASE WHEN u.qualifiers_json #> '{fields,card}' IS NULL THEN '{}'::jsonb
            ELSE jsonb_build_object('card', u.qualifiers_json #> '{fields,card}') END AS topic_fields,
          char_length(CASE WHEN u.qualifiers_json #> '{fields,truncated}' = 'true'::jsonb
            THEN regexp_replace(u.value_json->>'value', ' …[[]gekürzt, Volltext: ledger:evt_[0-9a-f]{20,32}[]]$', '')
            ELSE u.value_json->>'value' END) AS topic_wording_length`
        : sql`${identityColumns}
          ${issuedSearchNoticeIds ? sql`` : sql`,
            u.value_json, u.value_ciphertext, u.value_nonce, u.value_tag, u.value_key_version,
            u.qualifiers_json, u.qualifiers_ciphertext, u.qualifiers_nonce, u.qualifiers_tag, u.qualifiers_key_version`}`
      const literalBasis = context.developmentLiteralBasis === true && developmentTextSearch && !input.developmentRelevance
      // DB-PERF SLICE A: the admitted order basis needs only match fields. Plain
      // payload stays unread; encrypted rows are fetched below because their stored
      // match is re-evaluated on the decrypted document.
      const basisColumns = sql`${identityColumns},
        (u.value_ciphertext IS NOT NULL OR u.qualifiers_ciphertext IS NOT NULL) AS encrypted,
        u.qualifiers_json->'fields' AS __basis_qualifier_fields,
        CASE WHEN jsonb_typeof(u.value_json) = 'object' AND jsonb_typeof(u.value_json->'value') = 'string'
          THEN u.value_json->>'value' ELSE '' END AS __basis_value_text`
      const rankBinding = Boolean(query) && typeof input.developmentRelevance === 'object'
      const indexedTopic = rankBinding && (topicPrefix || context.developmentTopicFirstPage) && context.deliveryIndex === 'indexed'
      const rankRemaining = Boolean(query) && !context.developmentPrefixOnly
      // The one-element array detoasts each stored vector once for matching and ranking.
      const textMatches = developmentTextSearch ? sql`
        CROSS JOIN LATERAL unnest(ARRAY[u.search_tsv]) search_document(vector)
        ${knowledgeSearchMatch(sql`search_document.vector`)}
      ` : textSearch ? knowledgeSearchMatch(sql`u.search_tsv`) : sql``
      const contentQuery = (batch: string[]) => input.developmentRelevance ? sql<KnowledgeAtomicCandidateRow>`${context.explicitIds ? sql`/* named_plan:knowledge_id_payload_v1 */ `
        : context.actionPoint ? sql`/* named_plan:knowledge_action_payload_v1 */ ` : sql``}/* development_knowledge_candidates_v5 */
        WITH units AS MATERIALIZED (
          SELECT ${contentColumns}${indexedTopic && context.developmentTopicFirstPage ? sql`,
            ${developmentBindingCandidate()} AS binding_candidate` : indexedTopic ? sql`,
            u.search_tsv @@ (SELECT rank_query FROM (${developmentKnowledgeSearchTerms(query)}) terms) AS topic_prefix_match,
            ${developmentBindingCandidate()} AS binding_candidate` : rankBinding ? sql`,
            CASE WHEN ${developmentBindingCandidate()} THEN u.search_tsv END AS search_tsv,
            ${developmentBindingCandidate()} AS binding_candidate` : sql``}
          ${readKnowledge('unit', 'local').from} u WHERE ${knowledgeCandidateContentScope(input.tenantId, batch)}
        ), development_subjects AS MATERIALIZED (
          SELECT subject.id, subject.source_external_id, subject.object_type, subject.object_id
          FROM object_ref subject
          WHERE subject.id IN (SELECT DISTINCT subject_object_ref_id FROM units)
            AND subject.tenant_id = ${input.tenantId}::uuid AND subject.object_type = ANY(${DEVELOPMENT_SUBJECT_TYPES}::text[])
            AND subject.deleted_at IS NULL AND subject.no_ai_usage = false
            AND subject.visibility_scope IN ('tenant', 'scope')
        ), development_units AS MATERIALIZED (
          SELECT u.id FROM units u JOIN development_subjects subject ON subject.id = u.subject_object_ref_id
          ${rankBinding ? sql`WHERE NOT coalesce(u.binding_candidate, false)` : sql``}
        ), binding_matches AS MATERIALIZED (${rankBinding && !indexedTopic
          ? developmentKnowledgeSearchMatches(sql`
              SELECT u.id, u.search_tsv AS vector FROM units u
              JOIN development_subjects subject ON subject.id = u.subject_object_ref_id
              WHERE u.binding_candidate
            `, query, true, context.deliveryIndex === 'indexed' ? { filterVocabulary: true } : undefined)
          : sql`SELECT NULL::uuid AS id, false AS lexical_word_match, false AS lexical_match,
              false AS lexical_exact_match, 0::float8 AS lexical_score WHERE false`}),
        text_matches AS MATERIALIZED (
          SELECT * FROM binding_matches
          ${rankRemaining ? sql`UNION ALL SELECT * FROM (
            ${storedDevelopmentKnowledgeSearchMatches(input.tenantId, query)}
          ) ranked` : sql``}
        )
        SELECT ${topicPrefix ? sql`${identityColumns}, u.encrypted, u.payload_omitted,
          u.topic_pin_header, u.topic_fields, u.topic_wording_length${indexedTopic ? sql`, u.topic_prefix_match` : sql``}` : contentColumns}, subject.source_external_id AS development_subject_key, subject.object_type AS development_subject_type,
          subject.object_id AS development_subject_object_id,
          ${indexedTopic && context.developmentTopicFirstPage ? sql`u.binding_candidate,` : sql``}
          text_match.lexical_word_match, text_match.lexical_match,
          text_match.lexical_exact_match, text_match.lexical_score
        FROM units u LEFT JOIN development_subjects subject ON subject.id = u.subject_object_ref_id
        LEFT JOIN text_matches text_match ON text_match.id = u.id
      ` : sql<KnowledgeAtomicCandidateRow>`
        WITH terms AS (
          ${textSearch ? knowledgeSearchTerms(query) : sql`
            SELECT to_tsquery('simple', string_agg(quote_literal(term.lexeme), ' | ')) AS query
            FROM unnest(to_tsvector('simple', ${query})) term`}
        )
        SELECT ${literalBasis ? basisColumns : contentColumns}
          ${textSearch ? sql`, text_match.*` : sql`,
          u.search_tsv @@ plainto_tsquery('simple', ${query}) AS lexical_match,
          COALESCE(ts_rank_cd(u.search_tsv, terms.query), 0)::float8 AS lexical_score`}
        ${readKnowledge('unit', 'local').from} u
        CROSS JOIN terms
        ${textMatches}
        WHERE ${knowledgeCandidateContentScope(input.tenantId, batch)}
      `
      const byId = new Map<string, KnowledgeAtomicCandidateRow>()
      // Identifier ranking still needs values for the literal candidates. Keep
      // its original selection and restore duplicate heads only after all pages.
      for (const batch of developmentTextSearch ? developmentCandidatePages(ids) : [ids]) {
        const statement = contentQuery(batch)
        // The indexed prefix adds its selective scoring time to this same span.
        const content = rankBinding
          ? await timeStepAwait('knowledge.atomic.vocabulary_match_ms', () => statement.execute(trx))
          : await statement.execute(trx)
        for (const row of content.rows) byId.set(row.id, row)
      }
      if (literalBasis) {
        const encryptedIds = selected.filter(row => row.encrypted).map(row => row.id)
        if (encryptedIds.length) {
          const payloads = new Map((await readKnowledgePayloads(trx, input.tenantId, encryptedIds))
            .map(row => [String(row.id), row]))
          for (const row of byId.values()) {
            const payload = payloads.get(String(row.id))
            if (payload) Object.assign(row, payload)
          }
        }
      }
      const missing = ids.filter(id => !byId.has(id))
      if (missing.length) throw new Error(`KNOWLEDGE_CANDIDATE_CONTENT_MISSING: ${missing.length} of ${ids.length}`)
      for (const { __head_sort: _headSort, population_count: _population, early_nonmatch_count: _early,
        inactive_census: _census, has_notices: _notices, superseded_notice_ids: _superseded,
        discarded_notice_ids: _discarded, ...candidateRow } of selected) {
        rows.push({ ...byId.get(candidateRow.id)!, ...candidateRow })
      }
    }
    return { rows, next: null, textPopulation }
  }
  const candidateQuery = trx.selectFrom(candidate.as('matched')).select(selectedColumns)
  if (context.exactVersions) {
    const rows = await candidateQuery.orderBy('change_cursor_at', 'desc').orderBy('id', 'desc').execute()
    sharePayloads(rows)
    return { rows, next: null }
  }
  if (recentChanges) {
    // Keep the full-window census independent of the cursor. Only the ordered
    // keys (including keysetPage's lookahead) need head, assessment and payload
    // projection. Both statements use the gateway's repeatable-read snapshot.
    const pageFor = (ids?: string[]) => keysetPage({
      query: ids ? candidateQuery.where(sql<boolean>`id = ANY(${ids}::uuid[])`) : candidateQuery,
      key: [{ column: 'change_cursor_at', direction: 'desc' }, { column: 'id', direction: 'desc' }],
      size: changeCount,
    })
    if (!recentWindow) return pageFor()
    const latest = sql`latest AS (
        SELECT DISTINCT ON (t.unit_id) t.unit_id, t.created_at, t.transition_type
        ${readKnowledge('transition', 'local').from} t
        WHERE t.tenant_id = ${input.tenantId}::uuid AND t.workspace_key = ${TENANT_WORKSPACE_KEY}::uuid
        ORDER BY t.unit_id, t.unit_sequence DESC
      )`
    const position = context.changePosition
    const after = position ? sql`(changed_at, id) < (${position.at}::timestamptz, ${position.id}::uuid)` : sql`true`
    if (!recentChanges.development && recentChanges.exclusiveEnd === true) {
      // One set read finds the window, its counts and the keys of the page. Only those keys are loaded.
      const { rows: [window] } = await sql<{ candidate_count: string; excluded_development_count: string; page_ids: string[]; window_ids?: string[] }>`
        WITH ${latest}, changes AS MATERIALIZED (
          SELECT u.id, ${changedAt} AS changed_at, u.label_key LIKE 'dev.%' AS development
          ${readKnowledge('unit', 'local').from} u
          LEFT JOIN latest lifecycle ON lifecycle.unit_id = u.id
          WHERE ${candidateScope} AND ${recentWindow} AND ${changeScope}
        )
        SELECT count(*)::text AS candidate_count, (count(*) FILTER (WHERE development))::text AS excluded_development_count,
          ARRAY(SELECT id FROM changes WHERE NOT development AND ${after} ORDER BY changed_at DESC, id DESC LIMIT ${changeCount + 1}) AS page_ids
          ${recentChanges.census ? sql`, ARRAY(SELECT id FROM changes WHERE NOT development ORDER BY changed_at DESC, id DESC) AS window_ids` : sql``}
        FROM changes
      `.execute(trx)
      const page = window!.page_ids.length && !recentChanges.census
        ? await withPointVisibility(trx, () => pageFor(window!.page_ids)) : { rows: [], next: null }
      return { ...page, excludedDevelopmentCount: Number(window!.excluded_development_count), candidateCount: Number(window!.candidate_count),
        ...(window!.window_ids ? { windowIds: window!.window_ids } : {}) }
    }
    if (!recentChanges.development) {
      const page = await pageFor()
      // The inclusive wake reader only requests the excluded development tally.
      const { rows: [counts] } = await sql<{ excluded_development_count: string }>`
        SELECT count(*)::text AS excluded_development_count
        ${readKnowledge('unit', 'local').from} u
        ${latestLifecycle}
        WHERE ${candidateScope} AND ${recentWindow} AND u.label_key LIKE 'dev.%'
      `.execute(trx)
      return { ...page, excludedDevelopmentCount: Number(counts!.excluded_development_count) }
    }
    const changes = sql`
      WITH ${latest}, changes AS MATERIALIZED (
        SELECT u.id, ${changedAt} AS changed_at
        ${readKnowledge('unit', 'local').from} u
        LEFT JOIN latest lifecycle ON lifecycle.unit_id = u.id
        WHERE ${candidateScope} AND ${recentWindow} AND ${changeScope}
          AND u.label_key LIKE 'dev.%'
      )
    `
    // The digest counts ledger, attempt, regression and disturbance entries without showing them. They are
    // most of a window, so tell them apart by label and kind before heads, sources and links are read.
    // An encrypted kind stays unknown here and is classified after the load.
    const noiseOf: NoiseOf = async ids => new Map((await withPointVisibility(trx, () => sql<{ id: string; category: string }>`
      SELECT id, category FROM (
        SELECT u.id, CASE WHEN u.label_key ~* 'ledger' THEN 'ledger'
          WHEN u.label_key = 'dev.finding' THEN u.qualifiers_json #>> '{fields,kind}' END AS category
        ${readKnowledge('unit', 'local').from} u
        WHERE u.tenant_id = ${input.tenantId}::uuid AND u.workspace_key = ${TENANT_WORKSPACE_KEY}::uuid
          AND u.id = ANY(${ids}::uuid[])
      ) classified WHERE category = ANY(${DIGEST_NOISE_KINDS}::text[])
    `.execute(trx))).rows.map(row => [row.id, row.category]))
    const window: Awaited<ReturnType<NonNullable<typeof context.developmentScan>>> = context.developmentScan
      ? await context.developmentScan(changes, sql`WHERE ${after}`, changeCount, noiseOf)
      : (await sql<{ candidate_count: string; page_ids: string[] }>`
          ${changes}
          SELECT count(*)::text AS candidate_count,
            ARRAY(SELECT id FROM changes WHERE ${after} ORDER BY changed_at DESC, id DESC LIMIT ${changeCount + 1}) AS page_ids
          FROM changes
        `.execute(trx)).rows[0]!
    const page = window.page_ids.length
      ? await withPointVisibility(trx, () => pageFor(window.page_ids)) : { rows: [], next: null }
    if (context.developmentScan && page.next !== null && page.rows.some((row, i) => row.id !== window.page_ids[i]))
      throw new Error('CHANGE_CONTINUATION_DID_NOT_ADVANCE')
    // Entries stored in this window about earlier events stay countable and readable by storage time.
    const backdated = recentChanges.eventClock && !position ? (await sql<{ count: string }>`
      SELECT count(*)::text AS count ${readKnowledge('unit', 'local').from} u
      WHERE ${candidateScope} AND ${datedEntry} AND ${replacedVersion} AND u.observed_at < ${recentChanges.from}::timestamptz
        AND u.created_at >= ${recentChanges.from}::timestamptz AND u.created_at < ${recentChanges.to}::timestamptz
    `.execute(trx)).rows[0]!.count : undefined
    return { ...page, excludedDevelopmentCount: 0, candidateCount: Number(window.candidate_count),
      ...(backdated === undefined ? {} : { backdatedCount: Number(backdated) }),
      ...(window.skipped ? { skippedChanges: { before: window.skipped, tail: window.tail ?? {} } } : {}) }
  }
  // Every caller needs all candidates before delivery. A page of this query joins and sorts the complete
  // set again, so read it once, in the same order and with the same multiplicity.
  const ordered = candidateQuery.orderBy('observed_at', order => order.desc().nullsLast())
    .orderBy('id', order => order.desc().nullsLast())
  const complete = await (aboutMe ? ordered : ordered.orderBy('__head_sort', order => order.desc().nullsLast())).execute()
  return { rows: complete.map(({ __head_sort: _headSort, ...row }) => row), next: null }
}

/** The page is constructed from candidate rows inside the gateway snapshot.
 * Exact/version reads require the complete evidence policy, including chat programs.
 * Keep UNION ALL and stable per-family order even when addresses repeat.
 */
export async function readKnowledgeLineagePage(trx: Trx, tenantId: string, unitIds: readonly string[], compact: boolean, namedLineage = false) {
  if (!unitIds.length) return []
  const evidencePolicy = compact
    ? sql`CASE WHEN evidence.policy_snapshot_json ? 'chat_program'
          THEN jsonb_build_object('mail', evidence.policy_snapshot_json->'mail', 'chat_program', evidence.policy_snapshot_json->'chat_program')
          ELSE jsonb_build_object('mail', evidence.policy_snapshot_json->'mail') END`
    : sql`evidence.policy_snapshot_json`
  const result = await sql<KnowledgeLineageRow>`${namedLineage ? sql`/* named_plan:knowledge_id_lineage_v1 */ ` : sql``}/* knowledge_lineage_page */
    WITH page_ids AS MATERIALIZED (
      SELECT DISTINCT id FROM unnest(${unitIds}::uuid[]) requested(id) WHERE id IS NOT NULL
    ), lineage AS (
      SELECT 0 AS branch, s.canonical_address_hash AS sort_key, s.id AS row_id,
        s.unit_id, s.source_object_ref_id, s.source_version, s.source_hash, s.consumption_role, s.observed_at,
        CASE WHEN s.policy_snapshot_json ? 'chat_program'
          THEN jsonb_build_object('mail', s.policy_snapshot_json->'mail', 'chat_program', s.policy_snapshot_json->'chat_program')
          ELSE jsonb_build_object('mail', s.policy_snapshot_json->'mail') END AS policy_snapshot_json,
        'source'::text AS kind, NULL::uuid AS id, NULL::uuid AS evidence_object_ref_id,
        NULL::text AS evidence_role, NULL::text AS sensitivity, NULL::jsonb AS locator_json,
        NULL::bytea AS locator_ciphertext, NULL::bytea AS locator_nonce, NULL::bytea AS locator_tag,
        NULL AS locator_key_version, NULL::text AS quote_text
      ${readKnowledge('source', 'local').from} s
      WHERE s.tenant_id = ${tenantId}::uuid AND s.workspace_key = ${TENANT_WORKSPACE_KEY}::uuid
        AND s.unit_id = ANY(ARRAY(SELECT id FROM page_ids))
      UNION ALL
      SELECT 1, evidence.canonical_address_hash, evidence.id, evidence.unit_id, NULL, evidence.source_version,
        evidence.source_hash, NULL, evidence.observed_at, ${evidencePolicy}, 'evidence'::text AS kind,
        evidence.id, evidence.evidence_object_ref_id, evidence.evidence_role, evidence.sensitivity,
        evidence.locator_json, evidence.locator_ciphertext, evidence.locator_nonce, evidence.locator_tag,
        evidence.locator_key_version, evidence.quote_text
      ${readKnowledge('evidence', 'local').from} evidence
      WHERE evidence.tenant_id = ${tenantId}::uuid AND evidence.workspace_key = ${TENANT_WORKSPACE_KEY}::uuid
        AND evidence.unit_id = ANY(ARRAY(SELECT id FROM page_ids))
    )
    SELECT unit_id, source_object_ref_id, source_version, source_hash, consumption_role, observed_at,
      policy_snapshot_json, kind, id, evidence_object_ref_id, evidence_role, sensitivity, locator_json,
      locator_ciphertext, locator_nonce, locator_tag, locator_key_version, quote_text
    FROM lineage ORDER BY branch, sort_key, row_id`.execute(trx)
  return result.rows
}

export async function readKnowledgeNoticeEvidence(trx: Trx, input: KnowledgeAtomicReadInput, noticeIds: readonly string[]) {
  const query = readKnowledge('transition').select(trx)
    .where('tenant_id', '=', input.tenantId).where('workspace_key', '=', TENANT_WORKSPACE_KEY)
    .where('unit_id', 'in', [...noticeIds]).where('transition_type', '=', 'evidence_changed')
    .where('reason_code', '=', 'OWNER_CORRECTION_EVIDENCE').where('superseding_unit_id', 'is not', null)
    .select(['id', 'unit_id', 'unit_sequence', 'superseding_unit_id'])
  const rows: { unit_id: string; evidence_unit_id: string }[] = []
  let after: string | null = null
  do {
    const page = await keysetPage({ query, key: ['unit_id', 'unit_sequence', 'id'], after })
    for (const row of page.rows) if (row.superseding_unit_id) rows.push({ unit_id: row.unit_id, evidence_unit_id: row.superseding_unit_id })
    after = page.next
  } while (after !== null)
  return { rows, next: null }
}

export async function readKnowledgeCorrectionLinks(trx: Trx, input: KnowledgeAtomicReadInput, directIds: readonly string[], admittedIds: ReadonlySet<string>) {
  const query = trx.selectFrom(sql<{ replacement_id: string; predecessor_id: string; evidence_id: string }>`(
            SELECT DISTINCT correction.superseding_unit_id AS replacement_id,
              correction.unit_id AS predecessor_id, evidence.superseding_unit_id AS evidence_id
            ${readKnowledge('transition', 'local').from} correction ${readKnowledge('transition', 'local').join} evidence
              ON evidence.tenant_id = correction.tenant_id AND evidence.workspace_key = correction.workspace_key
              AND evidence.unit_id = correction.unit_id
            WHERE correction.tenant_id = ${input.tenantId}::uuid
              AND correction.workspace_key = ${TENANT_WORKSPACE_KEY}::uuid
              AND correction.transition_type = 'user_correct'
              AND correction.superseding_unit_id = ANY(${directIds}::uuid[])
              AND correction.unit_id = ANY(${[...admittedIds]}::uuid[])
              AND evidence.transition_type = 'evidence_changed'
              AND evidence.reason_code = 'OWNER_CORRECTION_EVIDENCE'
              AND evidence.superseding_unit_id = ANY(${[...admittedIds]}::uuid[])
            ORDER BY replacement_id, evidence_id, predecessor_id
          
)`.as('matched')).select(['replacement_id', 'evidence_id', 'predecessor_id'])
  const rows: { replacement_id: string; predecessor_id: string; evidence_id: string }[] = []
  let after: string | null = null
  do {
    const page = await keysetPage({ query, key: ['replacement_id', 'evidence_id', 'predecessor_id'], after })
    rows.push(...page.rows)
    after = page.next
  } while (after !== null)
  return { rows, next: null }
}

/** Narrow the encrypted dictionary with the same parser and stem dictionaries
 * as the final rank. The trigram and prefix keys are a union, never a cutoff. */
export function developmentLookupTags(query: string) {
  return sql`WITH terms AS (${developmentKnowledgeSearchTerms(query)})
    SELECT DISTINCT tag FROM terms CROSS JOIN LATERAL (
      SELECT 'tri:'||g AS tag FROM unnest(terms.lexemes) w CROSS JOIN LATERAL unnest(public.show_trgm(w)) g
      UNION ALL SELECT 'start:'||left(w,3) FROM unnest(${developmentQueryStems(sql`terms.rank_query`)}) w
      UNION ALL SELECT 'de:'||w FROM unnest(${developmentQueryStems(sql`terms.german_query`)}) w
      UNION ALL SELECT 'en:'||w FROM unnest(${developmentQueryStems(sql`terms.english_query`)}) w
    ) keys`
}
