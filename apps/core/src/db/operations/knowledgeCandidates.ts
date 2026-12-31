import { sql, type Transaction } from 'kysely'
import type { Database } from '../../config/database'
import { timeStepAwait } from '../../ai-employees/canonical/runtime/stepTimings'
import { isDevelopmentOwner } from '../../services/read-adapters/developmentOwner'
import { matchesSearchActor, type readSearchOriginals, type SearchActor } from './knowledgeOriginals'
import { notSaraHiddenUnitByS83 } from '../repositories/atomicUnitSaraVisibility'
import { restoreVisibility, setPageVisibility, withPointVisibility } from '../repositories/knowledgeRead'
import { isDevelopmentHistoryLabel, listAtomicLabelDefinitions } from '../../services/atomic-units/AtomicLabelRegistry'
import { TENANT_WORKSPACE_KEY } from '../../services/atomic-units/AtomicUnitStoreDomain'
import { readSearchProgress, type SearchProgress } from './knowledgeSearchPreparation'

type Query = SearchActor & { question: string; signal?: AbortSignal }
type Candidate = { id: string; text: string; vector: number[] | null }
type Coverage = {
  /** preparing: this member's first pass has not ended. `waiting` entries he can see are not searchable yet. */
  status: 'ready' | 'empty' | 'preparing' | 'unavailable' | 'denied'
  words: boolean; passages: boolean; questions: boolean; context: boolean; originals: boolean; examined: number; preparedAt: string | null; waiting: number
}

// The stop list and scoring constants belong to the measured search configuration.
const stop = new Set(`aber alle allem allen aller alles als also am an ander andere anderem anderen anderer anderes auch auf aus bei
bin bis bist da damit dann das dass dein deine dem den denn der des dich die dies diese diesem diesen dieser
dieses dir doch dort du durch ein eine einem einen einer eines er es etwas euch euer für gegen gibt habe haben
hat hatte hier ich ihm ihn ihnen ihr ihre im in ist ja jede jeden jetzt kann kein keine man mehr mein mich mir
mit muss nach nein nicht nichts noch nun nur ob oder ohne sehr sein seine sich sie sind so soll sollte sondern
sonst über um und uns unser unsere unter vom von vor war waren was weil weiter welche wenn wer werden wie
wieder will wir wird wo zu zum zur zwar the a and are be for from has have how i if in is it its not of on or
that this to was what when which who will with you
your`.split(/\s+/u))

// Check the current application identity and role on each connection. A missing projection is not a negative answer.
async function admission(tx: Transaction<Database>, q: Query) {
  q.signal?.throwIfAborted()
  if (q.workspace !== TENANT_WORKSPACE_KEY || !['development', 'knowledge'].includes(q.area)) return 'denied'
  if (q.area === 'development' && !isDevelopmentOwner(q)) return 'denied'
  const { rows } = await sql<{ actor: boolean; ready: boolean }>`
    SELECT ${matchesSearchActor(q)} AS actor,
      has_function_privilege(to_regproc('public.knowledge_search_words'), 'EXECUTE')
      AND has_function_privilege(to_regproc('public.knowledge_search_candidate_pass'), 'EXECUTE') AS ready
  `.execute(tx)
  return !rows[0]?.actor ? 'denied' : rows[0].ready ? 'ready' : 'unavailable'
}

function binding(q: Query) {
  return JSON.stringify([q.tenantId, q.userId, q.workspace, q.area, q.question])
}

// Call in a separate short transaction while the query embeddings are in flight.
export async function readKnowledgeWords(tx: Transaction<Database>, q: Query) {
  const status = await admission(tx, q)
  const bound = binding(q)
  if (status !== 'ready') return { status, bound, exact: [] as string[], prefix: [] as string[] }
  const tokens = (q.question.match(/[\p{L}\p{N}]+/gu) ?? []).map(token => token.toLowerCase())
  const words = [...new Set(tokens.filter(token => [...token].length > 2 && !stop.has(token)))].slice(0, 80)
  const prefixes = [...new Set(words.map(token => [...token].slice(0, 6).join('')))]
  const { rows } = await sql<{ exact: string[]; prefix: string[] }>`
    SELECT exact, prefix FROM public.knowledge_search_words(${q.area === 'development'}, ${words}::text[], ${prefixes}::text[])
  `.execute(tx)
  q.signal?.throwIfAborted()
  const row = rows[0]
  if (!row) return { status: 'denied', bound, exact: [] as string[], prefix: [] as string[] }
  return { status, bound, exact: row.exact, prefix: row.prefix }
}

function usable(vector: number[] | undefined): vector is number[] {
  return Array.isArray(vector) && vector.length === 1536 && vector.every(Number.isFinite)
    && vector.slice(0, 512).some(v => Math.abs(v) >= 0.00005)
}

function vectorLiteral(vector: number[], coarse: boolean) {
  return '[' + vector.slice(0, coarse ? 512 : 1536).map(v => v.toFixed(coarse ? 4 : 5)).join(',') + ']'
}

export type Chosen = {
  id: string | null
  chunk_id: string | null
  embedding_id: string | null
  prepared: boolean
  passage: boolean
  matches: number
  prepared_at: string | null
}

// The definer functions can rank actor-scoped pointers but never disclose stored vectors.
// Load current vectors for duplicate demotion only after live authorization of the original.
// They only order entries, so the caller reads them beside the relevance judgments.
export async function readOriginalVectors(tx: Transaction<Database>, actor: SearchActor, selected: Chosen[]) {
  const sources = selected.filter(row => row.chunk_id && row.embedding_id)
  if (!sources.length) return new Map<string, number[]>()
  const { rows } = await sql<{ id: string; vector: string }>`
    SELECT r.id, (e.vector_data::public.halfvec(1536))::text AS vector
    FROM unnest(${sources.map(row => row.id)}::uuid[], ${sources.map(row => row.chunk_id)}::uuid[],
      ${sources.map(row => row.embedding_id)}::uuid[]) r(id,chunk_id,embedding_id)
    JOIN public.rag_chunk c ON c.tenant_id=${actor.tenantId}::uuid AND c.id=r.chunk_id
      AND c.owner_kind='stored_unit' AND c.owner_atomic_unit_id=r.id AND c.chunk_index=0
      AND c.is_current AND c.invalidated_at IS NULL
    JOIN public.prepared_chunk_embedding e ON e.tenant_id=c.tenant_id AND e.id=r.embedding_id
      AND e.rag_chunk_id=c.id AND e.source_hash=c.source_hash AND e.status='ready'
      AND e.is_current AND e.invalidated_at IS NULL AND e.embedding_provider='openai'
      AND e.embedding_model='text-embedding-3-small' AND e.embedding_dim=1536 AND e.embedding_version=1
      AND e.vector_data IS NOT NULL
  `.execute(tx)
  return new Map(rows.map(row => [row.id, JSON.parse(row.vector) as number[]]))
}

// Entries that are not in the search material yet, counted under the reader's own visibility: those stored after it,
// and before the first pass has ended also those it did not come to. What rests on a private object or a mail of
// somebody else never gets into his material, so it is not waiting. An upper bound: only the pass applies every rule.
async function readWaitingEntries(tx: Transaction<Database>, q: Query, { complete, since, after }: SearchProgress) {
  const development = q.area === 'development'
  const labels = listAtomicLabelDefinitions().map(label => label.key).filter(isDevelopmentHistoryLabel)
  const missing = complete ? sql<boolean>`u.created_at > ${since}::timestamptz`
    : since && after ? sql<boolean>`(u.id > ${after}::uuid OR u.created_at > ${since}::timestamptz)` : sql<boolean>`true`
  const count = async () => {
    const { rows } = await sql<{ waiting: number }>`
      SELECT count(*)::int AS waiting FROM public.atomic_unit u
      WHERE u.tenant_id=${q.tenantId}::uuid AND u.workspace_key=${q.workspace}::uuid
        AND ${missing} AND (u.label_key LIKE 'dev.%')=${development}
        AND (NOT ${development} OR u.qualifiers_json#>>'{fields,is_test}'='false')
        AND (u.valid_from IS NULL OR u.valid_from<=now()) AND (u.valid_until IS NULL OR u.valid_until>now())
        AND (u.label_key=ANY(${labels}::text[]) OR EXISTS (
          SELECT 1 FROM public.atomic_unit_head h WHERE h.tenant_id=u.tenant_id
            AND h.workspace_key=u.workspace_key AND h.current_unit_id=u.id AND h.exposure_state='active'))
        AND ${notSaraHiddenUnitByS83('u')}
        AND NOT EXISTS (SELECT 1 FROM public.object_ref r WHERE r.tenant_id=u.tenant_id
          AND r.id IN (SELECT u.subject_object_ref_id UNION ALL SELECT u.primary_scope_object_ref_id
            UNION ALL SELECT d.source_object_ref_id FROM public.atomic_unit_derivation_source d
              WHERE d.tenant_id=u.tenant_id AND d.workspace_key=u.workspace_key AND d.unit_id=u.id)
          AND (r.visibility_scope<>'tenant' OR r.object_type IN ('email_message','email_thread','email_attachment'))
          AND r.owner_user_id IS DISTINCT FROM ${q.userId}::uuid)
    `.execute(tx)
    return rows[0]?.waiting ?? 0
  }
  if (complete) return withPointVisibility(tx, count)
  // Most of the entries, so their rights are checked at once.
  const previous = await setPageVisibility(tx, 'bulk')
  const waiting = await count()
  await restoreVisibility(tx, previous)
  return waiting
}

export async function readKnowledgeCandidates(tx: Transaction<Database>, q: Query & {
  vectors: number[][]; contextVector?: number[]; words?: Awaited<ReturnType<typeof readKnowledgeWords>>
}) {
  const coverage: Coverage = { status: 'unavailable', words: false, passages: false, questions: false,
    context: false, originals: false, examined: 0, preparedAt: null, waiting: 0 }
  const empty = { coverage, ids: [] as string[], pointers: [] as Chosen[], matches: 0 }
  const words = q.words ?? await readKnowledgeWords(tx, q)
  const status = q.words ? await admission(tx, q) : words.status
  if (words.bound !== binding(q) || words.status === 'denied' || status === 'denied') {
    coverage.status = 'denied'
    return empty
  }
  if (status !== 'ready' || words.status !== 'ready') return empty
  coverage.words = true
  const question = usable(q.vectors[0]) ? q.vectors.slice(0, 13).filter(usable) : []
  const prior = usable(q.contextVector) ? q.contextVector : undefined
  const statement = sql<Chosen>`
    SELECT id, chunk_id, embedding_id, prepared, passage, matches, prepared_at::text AS prepared_at
    FROM public.knowledge_search_candidate_pass(
      ${q.area === 'development'},
      ${question.map(v => vectorLiteral(v, true))}::public.halfvec[],
      ${question.map(v => vectorLiteral(v, false))}::public.halfvec[],
      ${prior ? vectorLiteral(prior, true) : null}::public.halfvec,
      ${prior ? vectorLiteral(prior, false) : null}::public.halfvec,
      ${words.exact}::uuid[], ${words.prefix}::uuid[]
    ) ORDER BY slot
  `
  const selected = await timeStepAwait('knowledge.search.candidate_pass_ms', () => statement.execute(tx))
  q.signal?.throwIfAborted()
  const summary = selected.rows[0]
  if (!summary) {
    coverage.status = 'denied'
    return empty
  }
  // Nobody has to have stored something. That is an answer, unlike material that is not prepared yet.
  const progress = await readSearchProgress(tx, q)
  if (progress.complete) coverage.preparedAt = progress.since
  coverage.waiting = await readWaitingEntries(tx, q, progress)
  const preparing = !progress.complete && coverage.waiting > 0
  q.signal?.throwIfAborted()
  const ids = selected.rows.flatMap(row => row.id ? [row.id] : [])
  if (!ids.length) {
    coverage.originals = summary.matches === 0
    coverage.status = !coverage.originals ? 'unavailable' : preparing ? 'preparing' : 'empty'
    return empty
  }
  if (preparing) coverage.status = 'preparing'
  coverage.passages = question.length > 0
  coverage.questions = question.length > 0
  coverage.context = !!prior
  coverage.examined = ids.length
  return { ids, coverage, pointers: selected.rows, matches: summary.matches }
}

// Only the ordered intersection may reach the judge or its vector reader.
export function authorizedCandidates(ranked: Awaited<ReturnType<typeof readKnowledgeCandidates>>,
  originals: NonNullable<Awaited<ReturnType<typeof readSearchOriginals>>>) {
  const { coverage } = ranked
  const candidates: Candidate[] = []
  const pointers: Chosen[] = []
  for (const row of ranked.pointers) {
    const { id, passage, prepared } = row
    if (!id) continue
    const source = originals.get(id)
    if (!source) continue
    coverage.passages &&= passage
    coverage.questions &&= prepared
    candidates.push({ id, text: source.original, vector: null })
    pointers.push(row)
  }
  if (ranked.ids.length) {
    coverage.originals = candidates.length === ranked.matches
    coverage.status = coverage.status === 'preparing' ? 'preparing' : candidates.length ? 'ready' : 'unavailable'
  }
  return { candidates, coverage, pointers, originals }
}
