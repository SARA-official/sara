import { readKnowledge } from './knowledgeRead'
import { sql, type Transaction } from 'kysely'
import type { Database } from '../../config/database'
import { corrected, exactfTerms, exactQuestionIdentifiers, nameWords, questionTerms, words, FL12_PREFIX } from '../../services/chat/ChatQuestionContextPackage'
import { developmentMentions, type DevelopmentActionObject } from '../../services/read-adapters/developmentKnowledgeRelevance'
import { knowledgePostingDigest, readKnowledgeSymbol, readReadyKnowledgeEpoch,
  type KnowledgeReadScope } from '../../services/read-adapters/KnowledgeReadProjection'
import type { PreparedRetrievalBranchProvider } from '../../services/retrieval/RetrievalGatewayService'
import { knowledgeEntityNameUnits } from './atomicUnitKnowledge'

type Trx = Transaction<Database>
type Prepared = Awaited<ReturnType<PreparedRetrievalBranchProvider['prepareAtomicQuestionRanking']>>
type View = NonNullable<Awaited<ReturnType<typeof readReadyKnowledgeEpoch>>>
type VectorLiteral = ReturnType<NonNullable<Prepared>['vectorLiteral']>
export type KnowledgeSelectors = {
  question: string
  lexicalQuestion?: string
  reference?: string
  objects?: readonly DevelopmentActionObject[]
  objectTypes?: readonly string[]
  /** Already resolved by the gateway's exact-action selection. */
  actions?: readonly { id: string; rank: number }[]
  exactAction?: { subjects: string[]; units: string[] }
  ranking?: Prepared
  referenceRanking?: Prepared
}
type Group = 'primary' | 'other' | 'inactive'
type Counts = Record<Group | 'searched' | 'withoutVector', number>
type Request = { epoch: string; digest: string; branch: KnowledgeReadScope['mode'] }
export type KnowledgePosition = Request & { group: Group; after: number }
/** Only a verified search cursor supplies these. Never store the query vector. */
export type KnowledgeSearchPosition = KnowledgePosition & {
  branch: 'search'; group: 'primary' | 'inactive'; rankingIdentity: string; dimensions: number
}
export type KnowledgePageRequest = { group?: Group; size: number; offset?: number; afterId?: string }
type Binding = { id: string; ordinal: string; head_id: string | null; head_version: string | null
  version_digest: string; source_digest: string; status: string; flags: number }
type SymbolHit = { kind: string; symbol_id: string; token_ciphertext: Buffer; frequency: string; first: string }

// A binding or order mismatch blocks the epoch state it was read from, never
// a whole query shape for the life of the process (1.119). The same epoch at the
// same tracked revision is never read again; a later ready epoch, or this epoch
// after it tracked a newer revision, is. One entry per epoch id.
const boundEpochs = new WeakMap<KnowledgeReadScope, { epoch: string; state: string }>()
const mismatchedEpochs = new Map<string, string>()

function epochState(view: View) {
  return JSON.stringify([view.digest, view.tracked_revision, view.source_revision, view.policy_revision,
    view.format_version, view.next_boundary, view.content_revision])
}

/** Block the epoch state this scope last bound. Returns the blocked epoch id. */
export function reportKnowledgeEpochMismatch(scope: KnowledgeReadScope) {
  const bound = boundEpochs.get(scope)
  if (bound) mismatchedEpochs.set(bound.epoch, bound.state)
  return bound?.epoch
}

function digest(view: View, channel: string, value: string) {
  return knowledgePostingDigest(view.digest, channel, value)
}

function leadingTags(text: string, boundary: boolean) {
  const chars = Array.from(text.normalize('NFC').replace(/(^|\s)\.\/(?=\S)/gu, '$1').toLowerCase())
  const tags = new Set<string>()
  for (const [i] of chars.entries()) {
    if (boundary && i && /[\p{L}\p{N}_-]/u.test(chars[i - 1]!)) continue
    for (let size = 1; size <= 3; size++) tags.add(chars.slice(i, i + size).join(''))
  }
  return tags
}

// Decrypt only candidate dictionary keys. A key shared by many units is
// compared once. Address lists stay in the database until the order is sealed.
async function dictionary(trx: Trx, scope: KnowledgeReadScope, view: View, input: KnowledgeSelectors, nextPlan: string) {
  const corrections = new Map<string, Set<string>>()
  const lookups = new Map<string, Set<string>>()
  function add(kind: string, tag: string, term?: string) {
    if (term) {
      let words = corrections.get(tag)
      if (!words) corrections.set(tag, words = new Set())
      words.add(digest(view, 'word', term))
    }
    let list = lookups.get(kind)
    if (!list) lookups.set(kind, list = new Set())
    list.add(tag)
  }
  const texts = input.reference ? [input.question, input.reference] : [input.question]
  const hook = scope.mode === 'hook' || !!input.exactAction
  // The door ranks word digests like the F-L12 winner, so it gets the same
  // correction keys as the chat; literal card, path and subject kinds stay
  // route lookups. No term dictionary is built over the base table.
  const hookText = hook ? input.lexicalQuestion ?? input.question : undefined
  const correctionKeys = (word: string) => {
    if (word.length < 5 || /^\d+$/u.test(word)) return
    const tolerance = word.length >= 8 ? 2 : 1
    for (let n = word.length - tolerance; n <= word.length + tolerance; n++) {
      add('word', n + ':first:' + word[0], word)
      add('suffix', n + ':last:' + word.slice(-2), word)
    }
  }
  if (hook && !input.exactAction) {
    for (const tag of leadingTags(input.question, true))
      for (const kind of ['card', 'path', 'subject']) add(kind, tag)
    for (const object of input.objects ?? []) {
      const key = object.key.normalize('NFC').replace(/^\.\//u, '').toLowerCase()
      for (const kind of ['card', 'path', 'subject', 'object', 'topic']) add(kind, Array.from(key).slice(0, 3).join(''))
      const card = key.match(/(?:^|\/)(\d+(?:\.\d+)+)(?:\.md)?$/u)?.[1]
      if (card && object.type === 'subplan') add('card', card.slice(0, 3))
    }
    for (const word of questionTerms(hookText!)) correctionKeys(word)
  } else if (!hook) {
    for (const tag of leadingTags(input.question, false)) add('confirmed', tag)
    for (const word of texts.flatMap(questionTerms)) correctionKeys(word)
  }
  const keys = [...lookups].flatMap(([kind, tags]) => [...tags].map(tag => ({
    kind, hash: digest(view, 'tag:' + kind, tag), terms: [...(corrections.get(tag) ?? [])],
  })))
  const marker = hook ? sql`/* named_plan:knowledge_symbol_v1 */` : sql`/* named_plan:knowledge_correction_v1 */`
  // The next statement is planned at Bind. Drive the join from the mode change
  // so even an empty dictionary sets the rank mode exactly once.
  const result = await sql<SymbolHit & { missing: string[]; stats_complete: boolean }>`
    ${marker}
    WITH next_plan AS MATERIALIZED (SELECT set_config('plan_cache_mode',${nextPlan},true)),
    keys AS MATERIALIZED (
      -- Each word is a hex digest, so a comma uniquely separates ragged lists.
      SELECT kind,hash,string_to_array(words,',') AS terms
      FROM unnest(${keys.map(k => k.kind)}::text[],${keys.map(k => k.hash)}::text[],
        ${keys.map(k => k.terms.join(','))}::text[]) k(kind,hash,words)
    ), unknown_words AS MATERIALIZED (
      SELECT ARRAY(SELECT DISTINCT w FROM keys CROSS JOIN LATERAL unnest(terms) w
        -- OFFSET 0 keeps this a per-word primary-key probe; as an anti join the
        -- planner hashed every word posting of the epoch (400k rows, 0.5 s).
        WHERE NOT EXISTS (SELECT FROM public.knowledge_read_term_v1
          WHERE epoch=${view.epoch}::uuid AND channel='word' AND term_digest=decode(w,'hex') OFFSET 0)) AS missing
    ), symbols AS MATERIALIZED (
      SELECT s.* FROM keys k CROSS JOIN unknown_words u
      CROSS JOIN LATERAL (SELECT * FROM public.knowledge_read_symbol_v1
        WHERE epoch=${view.epoch}::uuid AND kind=k.kind AND tag_digest=decode(k.hash,'hex') OFFSET 0) s
      WHERE cardinality(k.terms)=0 OR k.terms && u.missing
    )
    SELECT s.*,stats.frequency,stats.first,u.missing,se.complete AS stats_complete
    FROM next_plan CROSS JOIN unknown_words u LEFT JOIN symbols s ON true
    LEFT JOIN public.knowledge_read_symbol_stats_v1 stats ON stats.epoch=s.epoch AND stats.symbol_id=s.symbol_id
    CROSS JOIN LATERAL (SELECT coalesce(x.complete,false) AS complete
      FROM public.knowledge_read_symbol_stats_epoch_v1 x WHERE x.epoch=${view.epoch}::uuid) se
    ORDER BY stats.first,s.symbol_id`.execute(trx)
  if (result.rows.length && !result.rows[0].stats_complete) throw new Error('KNOWLEDGE_EPOCH_STATS_INCOMPLETE')
  const mentions = developmentMentions(input.question)
  const vocabulary = new Map<string, { length: number }>()
  const matches: string[] = [], named: string[] = []
  for (const row of result.rows) {
    const { kind, symbol_id: id } = row
    if (id == null) continue
    if ((kind === 'word' || kind === 'suffix') && row.frequency == null) throw new Error('KNOWLEDGE_EPOCH_STATS_INCOMPLETE')
    const token = readKnowledgeSymbol(scope.tenantId, view.digest, kind, id, row.token_ciphertext)
    if (typeof token !== 'string') throw new Error('KNOWLEDGE_SYMBOL_INVALID')
    if (kind === 'word' || kind === 'suffix') vocabulary.set(token, { length: Number(row.frequency) })
    else if (kind === 'confirmed') {
      if (input.question.includes(token)) matches.push(id)
    } else {
      const exact = input.objects?.find(object => {
        const key = object.key.normalize('NFC')
        const same = key.toLowerCase() === token.toLowerCase()
        const path = kind === 'path' && key.replace(/^\.\//u, '') === token
        switch (object.type) {
          case 'file': return path
          case 'card': return kind === 'card' && same
          case 'step': return false
          case 'topic': return kind === 'topic' && same
          case 'object': return ['subject', 'object', 'topic'].includes(kind) && same
          case 'subplan': return path || (kind === 'topic' && same)
            || (kind === 'card' && key.match(/(?:^|\/)(\d+(?:\.\d+)+)(?:\.md)?$/u)?.[1] === token)
        }
      })
      if (exact?.type === 'file' || exact?.type === 'card') named.push(id)
      if (exact || ((kind === 'card' || kind === 'path' || kind === 'subject') && mentions(token, kind))) matches.push(id)
    }
  }
  const missing = new Set(result.rows[0]?.missing)
  const correct = (word: string) => missing.has(digest(view, 'word', word)) ? corrected(word, vocabulary) : word
  const names = hook && !input.exactAction
    ? await knowledgeEntityNameUnits(trx, scope.tenantId, nameWords(hookText!)) : []
  return { correct, matches, named, texts, names }
}

type Dictionary = Awaited<ReturnType<typeof dictionary>>
function routes(view: View, keys: Dictionary) {
  return sql`SELECT d,min(stage) AS stage,bool_or(r.symbol_id=ANY(${keys.named}::uuid[])) AS named
    FROM public.knowledge_read_route_v1 r CROSS JOIN LATERAL unnest(r.ds) d
    WHERE epoch=${view.epoch}::uuid AND symbol_id=ANY(${keys.matches}::uuid[]) GROUP BY d`
}

/** S25: units in the recorded fresh set are read live by the overlay, never
 * ranked, counted or persisted in the stored order. */
function freshIds(view: View) {
  return view.changed_ids ?? []
}

function blocks(view: View, withVectorIds = false) {
  return sql`eligible AS MATERIALIZED (
    SELECT m.* FROM slices s CROSS JOIN LATERAL (
      SELECT * FROM public.knowledge_read_member_v1
      WHERE epoch=${view.epoch}::uuid AND d>=s.first_d AND d<s.first_d+512
        AND NOT unit_id=ANY(${freshIds(view)}::uuid[]) OFFSET 0
    ) m
  )${withVectorIds ? sql`, vec_ids AS MATERIALIZED (
    -- One set for the vector scan; joining the vector table to the member rows
    -- made the planner probe every vector through the primary key.
    SELECT array_agg(m.unit_id) AS ids FROM eligible m WHERE m.flags&1<>0
  )` : sql``}`
}

function exactfScoresTerms(view: View, keys: Dictionary, texts: readonly string[]) {
  return exactfTerms(texts.join(' '), keys.correct).map(entry => ({
    ...entry, hash: digest(view, 'word', entry.word),
  }))
}

/** F-L12 EXACTF over the epoch digests: a literal identifier weighs 3, a rare
 * question word weighs 1+ln(N/(df+1)), and the entity names resolved for the
 * question carry their own weight. `N` is the corpus posting count; unknown
 * words are read through their corrected form. */
// Channel and fused scores are rounded to 9 decimals here and in scoreQuestionUnits,
// so a mathematically equal sum orders by recency on both paths, whatever the
// floating-point summation order (S39).
function exactfScores(view: View, keys: Dictionary, texts: readonly string[]) {
  const terms = exactfScoresTerms(view, keys, texts)
  return sql`
    SELECT x.d,round(sum(x.weight)::numeric,9)::float8 AS score FROM (
      SELECT z.d,CASE WHEN t.literal THEN 3::float8
        ELSE 1+ln(greatest(c.n,1)::float8/(p.df+1)) END AS weight
      FROM unnest(${terms.map(t => t.word)}::text[],${terms.map(t => t.hash)}::text[],
        ${terms.map(t => t.literal)}::boolean[],${terms.map(t => t.proper)}::boolean[]) t(word,hash,literal,proper)
      CROSS JOIN corpus c
      CROSS JOIN LATERAL (SELECT ds,df FROM public.knowledge_read_term_v1
        WHERE epoch=${view.epoch}::uuid AND channel='word' AND term_digest=decode(t.hash,'hex') OFFSET 0) p
      CROSS JOIN LATERAL unnest(p.ds) z(d)
      WHERE t.literal OR p.df BETWEEN 1 AND CASE WHEN t.proper THEN 300 ELSE 50 END
      UNION ALL
      SELECT m.d,n.weight FROM unnest(${keys.names.map(name => name.unit_id)}::uuid[],
        ${keys.names.map(name => name.weight)}::float8[]) n(id,weight)
      JOIN public.knowledge_read_member_v1 m ON m.epoch=${view.epoch}::uuid AND m.unit_id=n.id
    ) x GROUP BY x.d`
}

function hookOrder(view: View, scope: KnowledgeReadScope, input: KnowledgeSelectors, keys: Dictionary) {
  if (input.exactAction) return sql`
    eligible AS MATERIALIZED (SELECT * FROM public.knowledge_read_member_v1 WHERE false),
    vec AS MATERIALIZED (SELECT NULL::uuid AS unit_id,NULL::bigint AS rank WHERE false),
    ref AS MATERIALIZED (SELECT NULL::uuid AS unit_id,NULL::bigint AS rank WHERE false),
    ranked AS (
      SELECT m.d,1 AS grp,m.d AS pos
      FROM public.knowledge_read_member_v1 m
      WHERE m.epoch=${view.epoch}::uuid AND NOT m.unit_id=ANY(${freshIds(view)}::uuid[])
        AND (m.unit_id=ANY(${input.exactAction.units}::uuid[])
        OR m.unit_id IN (SELECT u.id ${readKnowledge('unit').from} u
          WHERE u.tenant_id=public.app_current_tenant_id() AND u.subject_object_ref_id=ANY(${input.exactAction.subjects}::uuid[])))
    )`
  const text = input.lexicalQuestion ?? input.question
  const prefixes = [...new Set(questionTerms(text).map(term => term.slice(0, FL12_PREFIX.length)))]
    .map(term => ({ term, hash: digest(view, 'prefix', term) }))
  const q = input.ranking?.vectorLiteral(scope.model)
  const vector = () => {
    if (q) return sql`SELECT v.unit_id, row_number() OVER (ORDER BY min(v.embedding <=> ${q}), v.unit_id) AS rank
      FROM public.knowledge_read_vector_v1 v
      WHERE v.epoch=${view.epoch}::uuid AND v.unit_id=ANY((SELECT ids FROM vec_ids)::uuid[])
      GROUP BY v.unit_id`
    return sql`SELECT NULL::uuid AS unit_id,NULL::bigint AS rank WHERE false`
  }
  return sql`
    exactf AS MATERIALIZED (${exactfScores(view, keys, [text])}),
    prefixes AS (SELECT * FROM unnest(${prefixes.map(p => p.term)}::text[],${prefixes.map(p => p.hash)}::text[])
      t(term,hash)),
    scores AS MATERIALIZED (
      SELECT z.d,round(sum(ln(1+(c.n-p.df+0.5::float8)/(p.df+0.5::float8))*z.f*${FL12_PREFIX.k1 + 1}::float8/
        (z.f+${FL12_PREFIX.k1}::float8*(${1 - FL12_PREFIX.b}+${FL12_PREFIX.b}::float8*z.len/c.avg_len)))::numeric,9)::float8 AS score
      FROM prefixes t CROSS JOIN corpus c CROSS JOIN LATERAL (SELECT ds,tf,lengths,df FROM public.knowledge_read_term_v1
        WHERE epoch=${view.epoch}::uuid AND channel='prefix' AND term_digest=decode(t.hash,'hex') OFFSET 0) p
      CROSS JOIN LATERAL unnest(p.ds,p.tf,p.lengths) z(d,f,len)
      GROUP BY z.d
    ),
    named AS MATERIALIZED (${routes(view, keys)}),
    slices AS MATERIALIZED (
      SELECT d/512*512 AS first_d FROM exactf
      UNION SELECT d/512*512 FROM named
      UNION SELECT d/512*512 FROM scores WHERE score>0
      UNION SELECT first_d FROM public.knowledge_read_slice_v1 WHERE epoch=${view.epoch}::uuid
        AND (required_count>0 OR vector_count>0)
    ), ${blocks(view, !!q)},
    vec AS MATERIALIZED (${vector()}),
    ref AS MATERIALIZED (SELECT NULL::uuid AS unit_id,NULL::bigint AS rank WHERE false),
    channels AS MATERIALIZED (
      SELECT f.d,1::float8/(60+row_number() OVER (ORDER BY f.score DESC,m.observed_at DESC NULLS LAST,m.d)) AS vote
      FROM exactf f JOIN eligible m USING(d)
      UNION ALL
      SELECT s.d,1::float8/(60+row_number() OVER (ORDER BY s.score DESC,m.observed_at DESC NULLS LAST,m.d)) AS vote
      FROM scores s JOIN eligible m USING(d) WHERE s.score>0
      UNION ALL
      SELECT m.d,1::float8/(60+v.rank) AS vote FROM vec v
      JOIN public.knowledge_read_member_v1 m ON m.epoch=${view.epoch}::uuid AND m.unit_id=v.unit_id
        AND NOT m.unit_id=ANY(${freshIds(view)}::uuid[])
    ),
    fused AS MATERIALIZED (SELECT d,round(sum(vote)::numeric,9)::float8 AS score FROM channels GROUP BY d),
    ranked AS (
      SELECT m.d,CASE WHEN m.flags&64<>0 THEN 3
        WHEN m.flags&16<>0 OR (n.stage IS NULL AND m.flags&2<>0) THEN 2 ELSE 1 END AS grp,
        row_number() OVER (ORDER BY coalesce(n.stage,CASE WHEN m.flags&2<>0 THEN 3 ELSE 2 END),
          CASE WHEN n.stage=1 THEN n.named END DESC,
          CASE WHEN n.stage=1 OR (n.stage IS NULL AND m.flags&2<>0) THEN 0 ELSE coalesce(f.score,0) END DESC,
          m.flags>>7,m.observed_at DESC NULLS LAST,m.d) AS pos
      FROM eligible m LEFT JOIN named n USING(d) LEFT JOIN fused f USING(d)
      WHERE n.stage IS NOT NULL OR f.d IS NOT NULL OR m.flags&2<>0
    )`
}

function mandatoryActions(view: View, input: KnowledgeSelectors, keys: Dictionary) {
  const exact = [...exactQuestionIdentifiers(input.question)].map(id => digest(view, 'exact', id))
  return sql`actions AS MATERIALIZED (
      SELECT d,min(priority) AS priority FROM (
        SELECT r.d,0 AS priority FROM (${routes(view, keys)}) r
          JOIN public.knowledge_read_member_v1 m ON m.epoch=${view.epoch}::uuid AND m.d=r.d
          WHERE NOT m.unit_id=ANY(${freshIds(view)}::uuid[])
        UNION ALL SELECT z.d,CASE WHEN channel='exact' THEN 0 ELSE z.priority END
        FROM public.knowledge_read_term_v1 p CROSS JOIN LATERAL unnest(p.ds,p.lengths) z(d,priority)
        WHERE p.epoch=${view.epoch}::uuid AND (channel='action' OR
          (channel='exact' AND term_digest IN (SELECT decode(h,'hex') FROM unnest(${exact}::text[]) h)))
        UNION ALL SELECT m.d,a.rank FROM unnest(${input.actions?.map(a => a.id) ?? []}::uuid[],
          ${input.actions?.map(a => a.rank) ?? []}::int[]) a(id,rank)
        JOIN public.knowledge_read_member_v1 m ON m.epoch=${view.epoch}::uuid AND m.unit_id=a.id AND m.flags&4=0
          AND NOT m.unit_id=ANY(${freshIds(view)}::uuid[])
      ) all_actions GROUP BY d
    )`
}

function questionOrder(view: View, scope: KnowledgeReadScope, input: KnowledgeSelectors, keys: Dictionary) {
  const scoreParts = keys.texts.flatMap((text, index) => {
    const exactfCh = index * 2
    const prefixCh = index * 2 + 1
    const exactf = sql`SELECT ${exactfCh}::int AS ch,x.d,x.score FROM (${exactfScores(view, keys, [text])}) x`
    const prefixes = [...new Set(questionTerms(text).map(term => term.slice(0, FL12_PREFIX.length)))]
      .map(term => ({ term, hash: digest(view, 'prefix', term) }))
    const prefix = prefixes.length ? sql`SELECT ${prefixCh}::int AS ch,z.d,
        round(sum(ln(1+(c.n::float8-p.df+0.5::float8)/(p.df+0.5::float8))*z.f*${FL12_PREFIX.k1 + 1}::float8/
          (z.f+${FL12_PREFIX.k1}::float8*(${1 - FL12_PREFIX.b}+${FL12_PREFIX.b}::float8*z.len/c.avg_len)))::numeric,9)::float8 AS score
      FROM unnest(${prefixes.map(p => p.term)}::text[],${prefixes.map(p => p.hash)}::text[])
        t(term,hash) CROSS JOIN corpus c CROSS JOIN LATERAL (SELECT ds,tf,lengths,df FROM public.knowledge_read_term_v1
        WHERE epoch=${view.epoch}::uuid AND channel='prefix' AND term_digest=decode(t.hash,'hex') OFFSET 0) p
      CROSS JOIN LATERAL unnest(p.ds,p.tf,p.lengths) z(d,f,len)
      GROUP BY z.d` : null
    return prefix ? [exactf, prefix] : [exactf]
  })
  const vectors: VectorLiteral[] = [input.ranking, input.referenceRanking]
    .map(ranking => ranking?.vectorLiteral(scope.model))
  function vector(q: VectorLiteral) {
    if (q) {
      const types = input.objectTypes ?? []
      return sql`SELECT v.unit_id, row_number() OVER (ORDER BY min(v.embedding <=> ${q}), v.unit_id) AS rank
        FROM public.knowledge_read_vector_v1 v
        WHERE v.epoch=${view.epoch}::uuid AND v.unit_id=ANY((SELECT ids FROM vec_ids)::uuid[])
          ${types.length ? sql`AND v.object_type = ANY(${types}::text[])` : sql``} GROUP BY v.unit_id`
    }
    return sql`SELECT NULL::uuid AS unit_id,NULL::bigint AS rank WHERE false`
  }
  return sql`
    scores AS MATERIALIZED (${sql.join(scoreParts, sql` UNION ALL `)}),
    ${mandatoryActions(view, input, keys)}, slices AS MATERIALIZED (
      SELECT d/512*512 AS first_d FROM scores WHERE score>0
      UNION SELECT d/512*512 FROM actions
      UNION SELECT first_d FROM public.knowledge_read_slice_v1
        WHERE epoch=${view.epoch}::uuid AND vector_count>0 AND ${Boolean(input.ranking?.semanticAvailable || input.referenceRanking?.semanticAvailable)}
    ), ${blocks(view, vectors.some(Boolean))},
    channels AS (
      SELECT s.d,(CASE WHEN s.ch<2 THEN 1 ELSE 0.22 END)::float8 /
        (60+row_number() OVER (PARTITION BY s.ch ORDER BY s.score DESC,m.observed_at DESC,m.tie)) AS vote
      FROM scores s JOIN eligible m USING(d) WHERE s.score>0
    ), words AS (SELECT d,sum(vote) AS score FROM channels GROUP BY d),
    vec AS MATERIALIZED (${vector(vectors[0])}), ref AS MATERIALIZED (${vector(vectors[1])}),
    ranked AS (
      SELECT m.d,CASE WHEN m.flags&64<>0 THEN 3 ELSE 1 END AS grp,row_number() OVER (ORDER BY (m.flags&16),a.priority NULLS LAST,(m.flags&8) DESC,
        round((coalesce(w.score,0)+coalesce(1::float8/(60+v.rank),0)+coalesce(0.22::float8/(60+r.rank),0))::numeric,9) DESC,
        m.observed_at DESC,m.unit_id,m.tie) AS pos
      FROM eligible m LEFT JOIN words w USING(d) LEFT JOIN actions a USING(d)
      LEFT JOIN vec v USING(unit_id) LEFT JOIN ref r USING(unit_id)
      WHERE m.flags&4=0 AND (w.d IS NOT NULL OR v.rank IS NOT NULL OR r.rank IS NOT NULL OR a.priority IS NOT NULL)
    )`
}

async function publish(trx: Trx, scope: KnowledgeReadScope, view: View, input: KnowledgeSelectors, request: Request,
  previousPlan: string) {
  const hook = scope.mode === 'hook' || !!input.exactAction
  const reference = !hook && !!(input.reference || input.referenceRanking)
  const marker = hook ? sql`/* named_plan:knowledge_hook_rank_v1 */`
    : reference ? sql`/* named_plan:knowledge_chat_reference_rank_v1 */` : sql`/* named_plan:knowledge_chat_rank_v1 */`
  const keys = await dictionary(trx, scope, view, input, reference ? 'auto' : 'force_custom_plan')
  const order = hook ? hookOrder(view, scope, input, keys) : questionOrder(view, scope, input, keys)
  scope.signal?.throwIfAborted()
  await sql`${marker} WITH corpus AS MATERIALIZED (
      SELECT coalesce(max(df),0) AS n,
        coalesce(nullif(sum((SELECT sum(x) FROM unnest(lengths) x))::float8/nullif(max(df),0),0),1) AS avg_len
      FROM public.knowledge_read_term_v1 WHERE epoch=${view.epoch}::uuid AND channel='corpus'
    ), ${order}
    SELECT public.publish_knowledge_read_order(${view.epoch}::uuid,decode(${request.digest},'hex'),${scope.mode},
      coalesce(array_agg(d ORDER BY grp,pos),'{}'::bigint[]),count(*) FILTER(WHERE grp=1),
      count(*) FILTER(WHERE grp=2),count(*) FILTER(WHERE grp=3),(SELECT n FROM corpus),
      (SELECT n FROM corpus)-(SELECT count(*) FROM eligible m
        WHERE EXISTS (SELECT FROM vec WHERE unit_id=m.unit_id) OR EXISTS (SELECT FROM ref WHERE unit_id=m.unit_id))),
      set_config('plan_cache_mode',${previousPlan},true)
    FROM ranked`.execute(trx)
  return keys
}

async function bindRequest(trx: Trx, scope: KnowledgeReadScope, selectors: KnowledgeSelectors, position?: KnowledgePosition) {
  scope.signal?.throwIfAborted()
  const view = await readReadyKnowledgeEpoch(trx, scope)
  if (!view || (scope.mode === 'chat' && scope.question !== selectors.question))
    throw new Error('KNOWLEDGE_VIEW_UNAVAILABLE')
  const state = epochState(view)
  const blocked = mismatchedEpochs.get(view.epoch)
  if (blocked === state) throw new Error(position ? 'KNOWLEDGE_POSITION_STALE' : 'KNOWLEDGE_EPOCH_MISMATCH')
  if (blocked !== undefined) mismatchedEpochs.delete(view.epoch)
  boundEpochs.set(scope, { epoch: view.epoch, state })
  const request = { epoch: view.epoch, branch: scope.mode, digest: digest(view, 'request', JSON.stringify([
    view.epoch, view.content_revision, scope.mode, selectors.question, selectors.lexicalQuestion, selectors.reference, selectors.objects, selectors.actions,
    selectors.objectTypes, selectors.exactAction,
    selectors.ranking?.rankingIdentity ?? (scope.mode === 'search' && position && 'rankingIdentity' in position
      ? position.rankingIdentity : undefined), selectors.referenceRanking?.rankingIdentity,
    'order:v2',
  ])) }
  if (position && (position.epoch !== request.epoch || position.digest !== request.digest || position.branch !== scope.mode))
    throw new Error('KNOWLEDGE_POSITION_STALE')
  await sql`SELECT set_config('app.knowledge_request_hash',${request.digest},true)`.execute(trx)
  return { view, request }
}

function orderCounts(request: Request) {
  return sql<{ counts: Counts }>`
    SELECT checked_group_counts AS counts FROM public.knowledge_read_request_v1
    WHERE epoch=${request.epoch}::uuid AND request_digest=decode(${request.digest},'hex')
      AND branch=${request.branch} AND complete AND last_persisted_ordinal=exact_total
  `
}

async function countsFor(trx: Trx, request: Request) {
  return (await orderCounts(request).execute(trx)).rows[0]?.counts
}

function remainder(counts: Counts, group: Group, after: number) {
  if (!Number.isSafeInteger(after) || after<0 || after>counts[group]) throw new Error('KNOWLEDGE_POSITION_STALE')
  return { counts, group, remaining: counts[group]-after }
}

async function loadOrder(trx: Trx, scope: KnowledgeReadScope, selectors: KnowledgeSelectors, position?: KnowledgePosition) {
  const { view, request } = await bindRequest(trx, scope, selectors, position)
  let keys: Dictionary | undefined
  if (position) {
    const counts = await countsFor(trx, request)
    if (!counts) throw new Error('KNOWLEDGE_ORDER_UNAVAILABLE')
    return { view, request, keys, counts }
  }
  // Fold the first plan switch into the existing order lookup. A cached chat
  // still needs the correction dictionary for its mandatory actions.
  const required = scope.mode === 'chat' && !selectors.exactAction
  const firstPlan = scope.mode === 'hook' || selectors.exactAction ? 'auto' : 'force_custom_plan'
  const prior = (await sql<{ counts: Counts | null; mode: string }>`
    WITH prior AS MATERIALIZED (
      SELECT current_setting('plan_cache_mode') AS mode, (${orderCounts(request)}) AS counts
    )
    SELECT prior.*, CASE WHEN counts IS NULL OR ${required} THEN set_config('plan_cache_mode',${firstPlan},true) END
    FROM prior`.execute(trx)).rows[0]!
  let counts = prior.counts ?? undefined
  try {
    if (!counts) {
      keys = await publish(trx, scope, view, selectors, request, prior.mode)
      counts = await countsFor(trx, request)
    } else if (required) {
      keys = await dictionary(trx, scope, view, selectors, prior.mode)
    }
  } catch (error) {
    // Cancellation or decoding can fail between statements. An aborted
    // transaction restores LOCAL settings on rollback and rejects this reset.
    await sql`SELECT set_config('plan_cache_mode',${prior.mode},true)`.execute(trx).catch(() => undefined)
    throw error
  }
  if (!counts) throw new Error('KNOWLEDGE_ORDER_UNAVAILABLE')
  return { view, request, keys, counts }
}

/** Commit the completed order before hydration so a different process can
 * continue even if the first page never reaches the transport. */
export async function prepareKnowledgeSearchOrder(trx: Trx, scope: KnowledgeReadScope,
  selectors: KnowledgeSelectors, after: number): Promise<KnowledgeSearchPosition> {
  if (scope.mode !== 'search' || !selectors.ranking) throw new Error('KNOWLEDGE_ORDER_UNAVAILABLE')
  const { request, counts } = await loadOrder(trx, scope, selectors)
  const group = scope.sourceState === 'inactive' ||
    (scope.sourceState === 'auto' && !counts.primary && counts.inactive) ? 'inactive' : 'primary'
  remainder(counts, group, after)
  return { ...request, branch: 'search', group, after,
    dimensions: scope.model.dimensions, rankingIdentity: selectors.ranking.rankingIdentity }
}

export async function readKnowledgeRemainders(trx: Trx, scope: KnowledgeReadScope,
  selectors: KnowledgeSelectors, position: KnowledgePosition) {
  const { request } = await bindRequest(trx, scope, selectors, position)
  const counts = await countsFor(trx, request)
  if (!counts) throw new Error('KNOWLEDGE_POSITION_STALE')
  return remainder(counts, position.group, position.after)
}

/** Interrupted deliveries may overlap this order outside the current wire page.
 * Return only their matching references. The door re-admits each before replay. */
export async function pendingKnowledgeRefs(trx: Trx, page: Awaited<ReturnType<typeof readRankedKnowledgePage>>,
  refs: readonly string[]) {
  if (!refs.length) return []
  const { position, counts, group } = page
  const base = group === 'primary' ? 0 : counts.primary + (group === 'inactive' ? counts.other : 0)
  const { rows } = await sql<{ id: string }>`
    SELECT m.unit_id AS id FROM public.knowledge_read_member_v1 m
    JOIN public.knowledge_read_order_v1 o ON o.epoch=m.epoch AND o.row_key=m.d AND o.version_digest=m.version_digest
    WHERE m.epoch=${position.epoch}::uuid AND o.request_digest=decode(${position.digest},'hex')
      AND o.branch=${position.branch} AND o.ordinal>${base}::bigint AND o.ordinal<=${base+counts[group]}::bigint
      AND m.unit_id=ANY(${refs.map(ref => ref.slice('atomic_unit:'.length))}::uuid[])
    ORDER BY o.ordinal`.execute(trx)
  return rows.map(row => 'atomic_unit:' + row.id)
}

/** The first writer needs an actor-bound writable transaction. All later
 * readers use the same ordinal index, including on another connection. */
export async function readRankedKnowledgePage(trx: Trx, scope: KnowledgeReadScope, selectors: KnowledgeSelectors,
  position: KnowledgePosition | undefined, pageRequest: KnowledgePageRequest) {
  const { view, request, keys, counts } = await loadOrder(trx, scope, selectors, position)
  const group = pageRequest.group ?? position?.group ?? 'primary'
  if (position && position.group !== group) throw new Error('KNOWLEDGE_POSITION_STALE')
  let after = position?.after ?? pageRequest.offset ?? 0
  const base = (group === 'primary' ? 0 : counts.primary + (group === 'inactive' ? counts.other : 0))
  if (pageRequest.afterId) {
    const row = (await sql<{ ordinal: string }>`
      SELECT o.ordinal FROM public.knowledge_read_order_v1 o
      JOIN public.knowledge_read_member_v1 m ON m.epoch=o.epoch AND m.d=o.row_key AND m.version_digest=o.version_digest
      WHERE o.epoch=${request.epoch}::uuid AND o.request_digest=decode(${request.digest},'hex')
        AND o.branch=${request.branch} AND m.unit_id=${pageRequest.afterId}::uuid
        AND o.ordinal>${base}::bigint AND o.ordinal<=${base+counts[group]}::bigint
      ORDER BY o.ordinal DESC LIMIT 1`.execute(trx)).rows[0]
    if (!row) throw new Error('KNOWLEDGE_POSITION_STALE')
    after = Number(row.ordinal) - base
  }
  const size = Math.min(pageRequest.size, remainder(counts, group, after).remaining)
  const start = after + base
  // The mandatory set is independent of Jev's page boundary. Read its
  // bindings in the same persisted order, even when it contains mechanical rows.
  const includeRequired = !position && scope.mode === 'chat' && !selectors.exactAction
  const actions = includeRequired
    ? mandatoryActions(view, selectors, keys!)
    : sql`actions AS (SELECT NULL::bigint AS d,NULL::int AS priority WHERE false)`
  const { rows: bindings } = await sql<Binding & { priority: number | null }>`
    WITH ${actions}, requested AS (
      SELECT o.ordinal,o.row_key,o.version_digest,o.epoch FROM public.knowledge_read_order_v1 o
      WHERE o.epoch=${request.epoch}::uuid AND o.request_digest=decode(${request.digest},'hex')
        AND o.branch=${request.branch} AND o.ordinal>${start}::bigint AND o.ordinal<=${start+size}::bigint
      UNION ALL
      SELECT o.ordinal,o.row_key,o.version_digest,o.epoch FROM actions a
      JOIN public.knowledge_read_order_v1 o ON o.epoch=${request.epoch}::uuid AND o.row_key=a.d
        AND o.request_digest=decode(${request.digest},'hex') AND o.branch=${request.branch}
      WHERE o.ordinal>${base}::bigint AND o.ordinal<=${base+counts[group]}::bigint
        AND (o.ordinal<=${start}::bigint OR o.ordinal>${start+size}::bigint)
    )
    SELECT a.priority,o.ordinal,m.unit_id AS id,m.head_id,m.head_version,encode(o.version_digest,'hex') AS version_digest,
      encode(m.source_digest,'hex') AS source_digest,m.status,m.flags
    FROM requested o JOIN public.knowledge_read_member_v1 m
      ON m.epoch=o.epoch AND m.d=o.row_key AND m.version_digest=o.version_digest
    LEFT JOIN actions a ON a.d=m.d
    ORDER BY o.ordinal`.execute(trx)
  scope.signal?.throwIfAborted()
  // S25: a stored order row whose unit changed after the build is no longer
  // delivered from the order. The overlay reads it live; the page names the
  // moved count instead of failing or splicing a different version in.
  const moved = new Set(freshIds(view))
  const inWindow: Binding[] = bindings.filter(row => Number(row.ordinal)>start && Number(row.ordinal)<=start+size)
  const rows = inWindow.filter(row => !moved.has(row.id))
  const freshMoved = inWindow.filter(row => moved.has(row.id)).map(row => row.id)
  const freshFromOrder = freshMoved.length
  const requiredInOrder = bindings.filter(row => row.priority !== null && Number(row.ordinal) > base &&
    Number(row.ordinal) <= base + counts[group])
  const required = requiredInOrder.filter(row => !moved.has(row.id))
  const freshRequired = requiredInOrder.length - required.length
  if (rows.length + freshFromOrder !== size) throw new Error('KNOWLEDGE_ORDER_INCOMPLETE')
  const cursor = { ...request, group, after: after + size }
  const rest = remainder(counts, group, cursor.after)
  return { rows, required, fresh: [...moved], freshMoved, freshFromOrder, freshRequired,
    scopeDigest: view.digest, ...rest, position: cursor, next: rest.remaining ? cursor : null }
}

export type QuestionOrder = { epoch: string; scopeDigest: string; digest: string; total: number }

/** Background comparison only. RLS rechecks the actor, membership, revision and expiry. */
export async function readQuestionExpectations(trx: Trx, order: QuestionOrder) {
  await sql`SELECT set_config('app.knowledge_scope_hash',${order.scopeDigest},true),
    set_config('app.knowledge_request_hash',${order.digest},true)`.execute(trx)
  const counts = await countsFor(trx, { ...order, branch: 'chat' })
  if (!counts || counts.primary !== order.total) throw new Error('COMPARE_SOURCES_CHANGED')
  const { rows } = await sql<{ id: string; version: string }>`
    SELECT m.unit_id AS id, encode(o.version_digest,'hex') AS version
    FROM public.knowledge_read_order_v1 o
    JOIN public.knowledge_read_member_v1 m ON m.epoch=o.epoch AND m.d=o.row_key AND m.version_digest=o.version_digest
    WHERE o.epoch=${order.epoch}::uuid AND o.branch='chat' AND o.request_digest=decode(${order.digest},'hex')
      AND o.ordinal<=${order.total}::bigint ORDER BY o.ordinal`.execute(trx)
  if (rows.length !== order.total) throw new Error('COMPARE_SOURCES_CHANGED')
  return rows
}
