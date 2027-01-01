import { readAtomicDerivationLineagePage } from '../../db/repositories/atomicUnitRetrieval'
import { readAtomicRepresentationsPage } from '../../db/repositories/atomicUnitRetrieval'
import { atomicRankRelation, countAtomicUnitsWithSimilarity, readAtomicUnitRankOnly } from '../../db/repositories/atomicUnitRetrieval'
import { timeCandidatePhase } from '../../config/candidate-phase-timings'
import { speakerOriginalsAreCurrent } from './EmailSpeakerOriginals'
import { proactiveSourceVisibility } from '../ProactivePrivacy'
import { createHash } from 'node:crypto'
import { sql, type Kysely, type RawBuilder } from 'kysely'
import { getDatabase, type Database } from '../../config/database'
import {
  connectorContactAiVisibilityPredicate,
  connectorSourceObjectVisibilityPredicate,
} from '../../connectors/ConnectorSourceAuthorization'
import { getDatabaseTenantContext } from '../DatabaseTenantContext'
import {
  evaluateAtomicUnitRetrievalCandidate,
  type AtomicUnitRetrievalLineageState,
  type AtomicUnitRetrievalRepresentationCandidate,
} from '../atomic-units/AtomicUnitRetrievalBranchService'
import { mailboxReadSourcePredicate } from '../MailboxReadAccess'
import { PreparedEmbeddingService, type PreparedQueryEmbeddingResult } from '../prepared-work/PreparedEmbeddingService'
import { EMAIL_SPEAKER_CHUNKER } from '../prepared-work/PreparedChunkService'
import { EMAIL_SEGMENTS_VERSION } from '../EmailThreadSegmenter'
import { emailSpeakerSourceHashSql } from '../EmailMessageSpeakerViewService'
import { PREPARED_RETRIEVAL_INDEX_VERSION } from '../prepared-work/PreparedRetrievalIndexService'
import { PREPARATION_LANE_REGISTRY_HASH } from '../prepared-work/PreparationLaneRegistry'
import {
  mailAttachmentAssetAccessPredicate,
  preparedObjectMailboxAccessPredicate,
  resolvePreparedObjectMailboxAccess,
  type PreparedObjectMailboxAccess,
} from '../prepared-metadata/PreparedObjectReadService'
import { constrainRetrievalResultLimit, getRetrievalBudgetProfile } from './RetrievalBudgetProfiles'
import {
  RETRIEVAL_ATOMIC_CANDIDATE_REF_PREFIX,
  RETRIEVAL_ATOMIC_INDEX_CONTRACT,
  RETRIEVAL_BRANCH_RESULT_VERSION,
  RETRIEVAL_FUSION_INPUT_VERSION,
  RETRIEVAL_GATEWAY_REQUEST_VERSION,
  RETRIEVAL_GATEWAY_RESULT_VERSION,
  type RetrievalAcceptedGraphBranchHit,
  type RetrievalAtomicBranchHit,
  type RetrievalAtomicBranchResult,
  type RetrievalBranchCoverage,
  type RetrievalBranchFailure,
  type RetrievalBranchKind,
  type RetrievalBranchResult,
  type RetrievalBudgetDefinition,
  type RetrievalCoverageGap,
  type RetrievalDenseBranchHit,
  type RetrievalEvidencePack,
  type RetrievalExclusion,
  type RetrievalGatewayRequest,
  type RetrievalGatewayResult,
  type RetrievalSparseBranchHit,
  type RetrievalStableSourceRef,
} from './RetrievalGatewayContracts'
import { RetrievalFusionService } from './RetrievalFusionService'

const MAX_QUERY_TERMS = 12
const CHAT_SEMANTIC_ANN_CANDIDATES = 600
const CHAT_SEMANTIC_CHUNK_CANDIDATES = 600
// Best word hits that also get a meaning score. Measured on 45 real questions against exact scoring
// of every message: the same first conversation 45 of 45 times, 98 % of the first eight, and every
// one of the exact first eight among the first twenty, for 521 instead of 1,276 loaded originals (median).
const CHAT_WORD_HITS_SCORED = 100

function rankingScore(value: number) {
  return {
    kind: 'ranking_score' as const,
    calibration: 'ranking_only' as const,
    value: Number.isFinite(value) ? value : 0,
  }
}

function uniqueStrings(values: Array<string | null | undefined>): string[] {
  return [...new Set(values.filter((value): value is string => Boolean(value)))]
}

function normalizedTerms(request: RetrievalGatewayRequest): string[] {
  const values = request.query_terms?.length ? request.query_terms : [request.query]
  return uniqueStrings(
    values.map((value) => value.trim()).filter((value) => value.length >= 2)
  ).slice(0, MAX_QUERY_TERMS)
}

function sourceRef(input: {
  ref: string
  kind: RetrievalStableSourceRef['kind']
  objectRef?: string | null
  sourceHash?: string | null
  version?: string | null
}): RetrievalStableSourceRef {
  return {
    ref: input.ref,
    kind: input.kind,
    object_ref: input.objectRef ?? null,
    source_hash: input.sourceHash ?? null,
    version: input.version ?? null,
  }
}

function coverage(input: Partial<RetrievalBranchCoverage> = {}): RetrievalBranchCoverage {
  return {
    status: input.status ?? 'complete',
    examined_count: input.examined_count ?? 0,
    eligible_count: input.eligible_count ?? 0,
    returned_count: input.returned_count ?? 0,
    remaining_estimate: input.remaining_estimate === undefined ? 0 : input.remaining_estimate,
    next_cursor: input.next_cursor ?? null,
    gaps: input.gaps ?? [],
    limitations: input.limitations ?? [],
  }
}

function failureResult(
  branch: RetrievalBranchKind,
  status: 'failed' | 'timed_out' | 'cancelled',
  error: unknown
): RetrievalBranchResult {
  const timeout = status === 'timed_out'
  const cancelled = status === 'cancelled'
  const failure: RetrievalBranchFailure = {
    branch,
    code: timeout ? 'BRANCH_TIMEOUT' : cancelled ? 'BRANCH_CANCELLED' : 'BRANCH_FAILED',
    message:
      error instanceof Error
        ? error.message
        : timeout
          ? 'The retrieval branch exceeded its budget.'
          : cancelled
            ? 'The retrieval branch was cancelled.'
            : 'The retrieval branch failed.',
    retryable: timeout,
    resume_token: null,
  }
  return {
    schema: RETRIEVAL_BRANCH_RESULT_VERSION,
    branch,
    status,
    hits: [],
    coverage: coverage({
      status: 'unavailable',
      gaps: [
        {
          gap_ref: `${branch}:${failure.code}`,
          branch,
          code: failure.code,
          severity: 'error',
          message: failure.message,
          retryable: failure.retryable,
          resume_token: null,
        },
      ],
      limitations: [failure.message],
    }),
    exclusions: [],
    error: failure,
  } as RetrievalBranchResult
}

function abortKind(signal: AbortSignal, totalSignal: AbortSignal): 'timed_out' | 'cancelled' {
  if (totalSignal.aborted && totalSignal.reason?.name === 'TimeoutError') return 'timed_out'
  return signal.reason?.name === 'TimeoutError' ? 'timed_out' : 'cancelled'
}

/**
 * Per-call admission of the Atomic Unit branch. The budget profile decides
 * whether `atomic` is a member at all; the consumer's rollout cell decides
 * whether this call may execute it. Withheld means the branch is removed from
 * the requested set entirely, so the run is indistinguishable from a pre-C10 run.
 */
export interface RetrievalGatewayRetrieveOptions {
  signal?: AbortSignal
  atomic?: { admitted: boolean }
}

/** Complete server-built, policy-admitted current knowledge population; never a bounded candidate list.
 * query columns: knowledge_record_id (UUID text), source_type (text), source_id (text).
 * The caller owns canonical record sensitivity/entity/language admission; dense owns prepared-source access.
 */
export interface EligibleKnowledgeRecords {
  query: RawBuilder<unknown>
  /** Cheap necessary conditions already enforced by the complete record authorization query. */
  excludedSourceTypes?: readonly string[]
  mailboxAccess: PreparedObjectMailboxAccess
  userId: string
}

export interface RetrievalGatewayBranchProvider {
  sparse(input: {
    request: RetrievalGatewayRequest
    budget: RetrievalBudgetDefinition
    limit: number
    signal: AbortSignal
  }): Promise<RetrievalBranchResult>
  dense(input: {
    request: RetrievalGatewayRequest
    budget: RetrievalBudgetDefinition
    limit: number
    signal: AbortSignal
    eligibleKnowledgeRecords?: EligibleKnowledgeRecords
  }): Promise<RetrievalBranchResult>
  graph(input: {
    request: RetrievalGatewayRequest
    budget: RetrievalBudgetDefinition
    limit: number
    seedObjectRefs: string[]
    signal: AbortSignal
  }): Promise<RetrievalBranchResult>
  atomic(input: {
    request: RetrievalGatewayRequest
    budget: RetrievalBudgetDefinition
    limit: number
    signal: AbortSignal
  }): Promise<RetrievalBranchResult>
}

export const RETRIEVAL_ATOMIC_GAP_INDEX_EMPTY = 'representation_index_empty'
export const RETRIEVAL_ATOMIC_GAP_STORE_UNREADABLE = 'representation_store_unreadable'

const ATOMIC_OVERFETCH_FACTOR = 3
const ATOMIC_STORE_UNREADABLE_SQLSTATES = new Set(['42501', '42P01', '42703'])

export interface AtomicRepresentationRow {
  binding_id: string
  owner_kind: 'stored_unit' | 'virtual_unit'
  owner_key: string
  owner_atomic_unit_id: string | null
  owner_head_key: string | null
  owner_head_version: number | string | null
  owner_source_version: number | string | null
  owner_source_hash: string | null
  semantic_fingerprint: string
  lineage_object_ref_id: string
  language: string
  binding_version: number | string
  owner_generation_hash: string
  representation_contract: string
  renderer: string
  embedding_provider: string | null
  embedding_model: string | null
  embedding_runtime: string | null
  embedding_dimensions: number | string | null
  embedding_index_contract: string | null
  chunk_id: string
  chunk_hash: string
  lineage_object_type: string
  lineage_source_hash: string
  lineage_source_version: number | string
  lineage_source_provider: string | null
  lineage_source_visible: boolean
  lineage_contact_ai_visible: boolean
  lineage_visibility_scope: string
  lineage_deleted: boolean
  lineage_no_ai_usage: boolean
  head_exposure_state: 'active' | 'contested' | 'inactive' | 'hidden' | null
  head_version_current: number | string | null
  head_current_unit_id: string | null
  unit_label_key: string | null
  unit_label_schema_version: number | string | null
  unit_valid_from: Date | string | null
  unit_valid_until: Date | string | null
  unit_sensitivity: string | null
  distance: number | string
}

export interface AtomicDerivationRow {
  unit_id: string
  source_object_ref_id: string
  object_type: string
  source_version: string
  source_hash: string
  current_version: number | string
  current_hash: string
  source_provider: string | null
  contact_ai_visible: boolean
  visibility_scope: string
  deleted: boolean
  no_ai_usage: boolean
  source_visible: boolean
}

function isoOrNull(value: Date | string | null): string | null {
  if (value == null) return null
  const parsed = value instanceof Date ? value : new Date(value)
  return Number.isFinite(parsed.getTime()) ? parsed.toISOString() : null
}

function sqlState(error: unknown): string | null {
  if (!error || typeof error !== 'object') return null
  const code = (error as { code?: unknown }).code
  return typeof code === 'string' ? code : null
}

function atomicUnavailableResult(input: {
  code: string
  message: string
  severity: RetrievalCoverageGap['severity']
  retryable: boolean
  examined_count?: number
}): RetrievalAtomicBranchResult {
  return {
    schema: RETRIEVAL_BRANCH_RESULT_VERSION,
    branch: 'atomic',
    status: 'partial',
    hits: [],
    coverage: coverage({
      status: 'unavailable',
      examined_count: input.examined_count ?? 0,
      eligible_count: 0,
      returned_count: 0,
      remaining_estimate: null,
      next_cursor: null,
      gaps: [
        {
          gap_ref: `atomic:${input.code}`,
          branch: 'atomic',
          code: input.code,
          severity: input.severity,
          message: input.message,
          retryable: input.retryable,
          resume_token: null,
        },
      ],
      limitations: [input.message],
    }),
    exclusions: [],
    error: null,
  }
}

interface GenericSparseRow {
  object_ref_id: string
  object_type: string
  source_hash: string
  chunk_id: string
  chunk_hash: string
  rank: number | string
}

interface DenseRow {
  knowledge_record_id?: string
  object_ref_id: string
  object_type: string
  source_hash: string
  chunk_id: string
  chunk_hash: string
  embedding_model: string
  distance: number | string
}

/** Internal native-source relation: caller supplies the complete explicit hard-filtered population.
 * Fields: source_id uuid, object_type text, lexical_score float8, occurred_at timestamptz.
 * It has no candidate LIMIT. Neither the question nor a model supplies SQL or source predicates.
 */
export interface PreparedDomainRankingInput {
  tenantId: string
  userId: string
  domain: 'email' | 'document'
  question: string
  eligibleSources: RawBuilder<unknown>
  /** Additional lossless lexical-only condition; never replaces source eligibility or authority. */
  lexicalPredicate?: RawBuilder<unknown>
  /** Complete paged lexical candidates, already narrowed by the canonical source index. */
  lexicalSources?: RawBuilder<unknown>
  signal?: AbortSignal
  /** The eligible sources are the few of one page. Reading them once spares the planner two copies of their whole predicate. */
  onePage?: boolean
}

export interface PreparedDomainRanking {
  stageTimings: Record<string, number>
  /** Complete domain relation, to paginate only AFTER fusion with the caller's existing cursor. */
  query: RawBuilder<unknown>
  semanticAvailable: boolean
  rankingIdentity: string
  limitations: string[]
}

/** Source-authorized data from the gateway's current read transaction, never model input. */
export interface AdmittedAtomicRankUnit {
  unitId: string
  labelKey: string
  labelSchemaVersion: number
  validFrom: string | null
  validUntil: string | null
  sensitivity: string
  head: { exposureState: 'active' | 'contested' | 'inactive' | 'hidden'; headVersion: number } | null
  sources: Array<{ objectRefId: string; sourceVersion: string; sourceHash: string }>
}

export interface PreparedAtomicQuestionRanking {
  semanticAvailable: boolean
  rankingIdentity: string
  limitations: string[]
  rank(trx: Kysely<Database>, admitted: AdmittedAtomicRankUnit[], limit?: number): Promise<Map<string, number>>
}

/**
 * The question's words as one websearch OR expression ("welches or mail or tool or lea or probst").
 * Words shorter than three characters are dropped (they are also websearch operators or noise),
 * and a question with no usable word is returned unchanged.
 */
export function chatQuestionWordsAsOr(question: string): string {
  const words = [...new Set((question.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter(word => word.length >= 3))]
  return words.length ? words.join(' or ') : question
}

export class PreparedRetrievalBranchProvider implements RetrievalGatewayBranchProvider {
  private readonly embeddings: Pick<PreparedEmbeddingService, 'embedQuery'> | null

  constructor(
    private readonly db: Kysely<Database> = getDatabase(),
    dependencies: {
      embeddings?: Pick<PreparedEmbeddingService, 'embedQuery'>
    } = {}
  ) {
    this.embeddings = dependencies.embeddings ?? null
  }

  /** Chat content ranks only inside the native reader's current tenant/actor/message gate.
   * Source chunks are reused; stored-unit representations are never a transcript index.
   */
  async prepareChatQuestionRanking(input: {
    tenantId: string; userId: string; question: string; topicTerms?: readonly string[]; signal?: AbortSignal; semantic?: boolean; originTurnId?: string | null
  }) {
    input.signal?.throwIfAborted()
    const startedAt = Date.now()
    let embedding: Awaited<ReturnType<PreparedEmbeddingService['embedQuery']>> | null = null
    const limitations: string[] = []
    try {
      if (input.semantic !== false) embedding = await (this.embeddings ?? new PreparedEmbeddingService(this.db)).embedQuery({
        tenantId: input.tenantId, userId: input.userId, query: input.question, signal: input.signal,
      })
    } catch {
      input.signal?.throwIfAborted()
      limitations.push('Semantic chat search was unavailable; current authorized message content remains searchable by words. No missing semantic match proves that a conversation never happened.')
    }
    const queryEmbedding = embedding
    const wordQueryFor = (terms: readonly string[]) => sql`(SELECT COALESCE(string_agg(q::text, ' | ') FILTER (WHERE numnode(q)>0),'')::tsquery
      FROM (SELECT websearch_to_tsquery('simple',public.unaccent(term)) q
        FROM unnest(ARRAY[${sql.join(terms.map(term => sql`${term}`))}]::text[]) AS terms(term)) queries)`
    const literalTerms = input.topicTerms?.length ? input.topicTerms : [input.question]
    // Words-only mode (no embedding, or the semantic stage ran out of budget) loses the semantic
    // branch that normally matches a short remembered fact against a longer question. Without
    // explicit topic terms the question as one websearch query is an AND over every word, so
    // "Welches Mail-Tool nutzt X?" cannot match "X nutzt Brevo". Widen to OR; ts_rank_cd still
    // ranks the message that holds the most question words first.
    // Function words ("ist", "mit", "den") match most of all messages and carry no subject. Every hit
    // is ranked and hashed, so they turned a 1,348-message search into 7,221 (Demo, 2026-12-24).
    // Match them only when the question holds nothing else. Explicit topic terms stay literal.
    const wordsOnlyQuery = input.topicTerms?.length ? wordQueryFor(input.topicTerms)
      : sql`(SELECT COALESCE(string_agg(q::text, ' | ') FILTER (WHERE numnode(q)>0 AND NOT function_word),
          string_agg(q::text, ' | ') FILTER (WHERE numnode(q)>0), '')::tsquery
        FROM (SELECT websearch_to_tsquery('simple',public.unaccent(term)) q,
            (ts_lexize('pg_catalog.german_stem',term)='{}' OR ts_lexize('pg_catalog.english_stem',term)='{}') IS TRUE AS function_word
          FROM regexp_split_to_table(${chatQuestionWordsAsOr(input.question)},' or ') AS terms(term)) queries)`
    // What a conversation is counted by: every listed term is an alternative, the words of a question belong together.
    const words = { terms: [...literalTerms], all: false }
    // The word stage always prepares first; state this once per read.
    if (!input.topicTerms?.length && input.semantic === false) {
      const searched = (await sql<{ term: string; function_word: boolean }>`SELECT term,
          (ts_lexize('pg_catalog.german_stem',term)='{}' OR ts_lexize('pg_catalog.english_stem',term)='{}') IS TRUE AS function_word
        FROM regexp_split_to_table(${chatQuestionWordsAsOr(input.question)},' or ') AS terms(term)`.execute(this.db)).rows
      // Function words alone are searched after all, so then only the short words are missing.
      const left = searched.every(word => word.function_word) ? [] : searched.filter(word => word.function_word).map(word => word.term)
      const short = [...new Set((input.question.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter(word => word.length < 3))]
      if (searched.length && searched[0]!.term !== input.question) {
        left.push(...short)
        const content = searched.filter(word => !word.function_word)
        // Said back in the spelling of the question.
        const written = new Map((input.question.match(/[\p{L}\p{N}]+/gu) ?? []).map(word => [word.toLowerCase(), word]))
        Object.assign(words, { terms: (content.length ? content : searched).map(word => written.get(word.term) ?? word.term), all: true })
      }
      if (left.length) limitations.push(
        `Common function words of the question were not used as search words: ${left.join(', ')}. Use topic_terms to require an exact word.`)
    }
    // Recompute the entire lexical reference set under the hybrid snapshot. Neither
    // a stale first read nor a stricter multiword AND may decide membership.
    const semanticWordQuery = sql`(${wordQueryFor(literalTerms)} || ${wordsOnlyQuery})`
    return {
      words,
      embeddingMs: Date.now() - startedAt,
      semanticAvailable: queryEmbedding !== null,
      semanticCandidateLimit: queryEmbedding?.provider === 'openai' && queryEmbedding.model === 'text-embedding-3-small'
        && queryEmbedding.dimensions === 1536 ? CHAT_SEMANTIC_CHUNK_CANDIDATES : null,
      limitations,
      rankingIdentity: createHash('sha256').update(JSON.stringify(queryEmbedding
        ? { provider: queryEmbedding.provider, model: queryEmbedding.model, vector: queryEmbedding.vector }
        : { fallback: 'chat-words-only' })).digest('hex'),
      query: (eligibleMessages: (candidatePredicate: RawBuilder<unknown>, wordScore?: RawBuilder<unknown>) => RawBuilder<unknown>, options: { semantic?: boolean } = {}) => {
        const useSemantic = queryEmbedding !== null && options.semantic !== false
        const annAvailable = useSemantic && queryEmbedding?.provider === 'openai'
          && queryEmbedding.model === 'text-embedding-3-small' && queryEmbedding.dimensions === 1536
        const wordQuery = useSemantic ? semanticWordQuery : wordsOnlyQuery
        // The condition of chat_messages_search_tsv_idx, word for word. octet_length in the shared predicate does not
        // prove it, and without it every word search reads all messages.
        const indexedWords = sql`length(m.content) > 0`
        // A lexical match already identifies the message. Do not join the
        // materialized set of authorized hits to itself to recover the score.
        if (!useSemantic) return sql`
          SELECT words.*, NULL::float8 AS semantic_score, NULL::text AS matching_chunk,
            NULL::text AS generation, NULL::bigint AS thread_rank,
            CASE WHEN word_score>0 THEN 1.0/(60+row_number() OVER (
              ORDER BY word_score DESC NULLS LAST,message_id)) ELSE 0 END::float8 AS ranking_score
          FROM (${eligibleMessages(sql`m.search_tsv @@ ${wordQuery} AND ${indexedWords}`,
            sql`ts_rank_cd(m.search_tsv,${wordQuery},2)::float8`)}) words`
        // The literals and vector_dims predicate mirror the partial expression index. Re-rank
        // the binary ANN hits with the original vector before admitting message IDs; the native
        // reader still owns actor, visibility, deletion and source-content authorization.
        // The index scan ends after hnsw.max_scan_tuples, so a reader who owns few of the tenant's vectors
        // can get fewer candidates than asked for. Then read all of this reader's own vectors directly.
        const semanticCandidates = annAvailable && queryEmbedding ? sql`
          WITH near AS MATERIALIZED (SELECT ref.object_id AS message_id FROM (
            SELECT embedding.object_ref_id,
              embedding.vector_data <=> ${`[${queryEmbedding.vector.join(',')}]`}::vector(1536) AS distance
            FROM public.prepared_chunk_embedding embedding
            WHERE embedding.tenant_id=${input.tenantId}::uuid
              AND embedding.object_type='chat_message'
              AND embedding.is_current AND embedding.status='ready' AND embedding.invalidated_at IS NULL
              AND embedding.embedding_provider='openai' AND embedding.embedding_model='text-embedding-3-small'
              AND embedding.embedding_dim=1536 AND vector_dims(embedding.vector_data)=1536
              -- Authorize inside the index scan, so other actors' vectors never use up the limit.
              -- The scalar subquery keeps this a per-candidate check on the ordered scan.
              AND (SELECT true FROM public.object_ref ref
                WHERE ref.id=embedding.object_ref_id AND ref.tenant_id=${input.tenantId}::uuid
                  AND ref.object_type='chat_message' AND ref.deleted_at IS NULL AND NOT ref.no_ai_usage
                  AND EXISTS (SELECT 1 FROM (${eligibleMessages(sql`m.id=ref.object_id`)}) allowed)
                LIMIT 1)
            ORDER BY binary_quantize(embedding.vector_data::vector(1536))::bit(1536)
              <~> binary_quantize(${`[${queryEmbedding.vector.join(',')}]`}::vector(1536))::bit(1536)
            LIMIT ${sql.raw(String(CHAT_SEMANTIC_ANN_CANDIDATES))}
          ) ann JOIN public.object_ref ref ON ref.id=ann.object_ref_id
            AND ref.tenant_id=${input.tenantId}::uuid AND ref.object_type='chat_message'
            AND ref.deleted_at IS NULL AND NOT ref.no_ai_usage
          ORDER BY ann.distance LIMIT ${sql.raw(String(CHAT_SEMANTIC_CHUNK_CANDIDATES))})
          SELECT message_id FROM near
          UNION SELECT ref.object_id FROM (${eligibleMessages(sql`true`)}) own
            JOIN public.object_ref ref ON ref.tenant_id=${input.tenantId}::uuid AND ref.object_type='chat_message'
              AND ref.object_id=own.message_id AND ref.deleted_at IS NULL AND NOT ref.no_ai_usage
            WHERE (SELECT count(*) FROM near) < ${sql.raw(String(CHAT_SEMANTIC_CHUNK_CANDIDATES))}`
          : sql`SELECT NULL::uuid AS message_id WHERE false`
        // OR over the question words favors long messages that repeat common words unless the rank is
        // divided by document length (2); Demo: the one-line remembered fact then ranks in the top 3.
        const rankNormalization = useSemantic ? 0 : 2
        // Keep source identity ahead of the expensive containment check. Otherwise PostgreSQL
        // can compare every chat's content with unrelated source chunks before joining object_ref.
        // A broad lexical search can admit the entire archive. Carry only
        // IDs, timestamps and scores through its sorts. The original text is
        // needed solely for the containment check of admitted semantic sources.
        const semantic = useSemantic && queryEmbedding ? sql`WITH admitted AS MATERIALIZED (
          SELECT eligible.id,eligible.transcript_revision,eligible.message_id,eligible.message_created_at,
            ref.tenant_id,ref.id AS object_ref_id,ref.source_hash
          FROM eligible
          JOIN public.object_ref ref ON ref.tenant_id=${input.tenantId}::uuid
            AND ref.object_type='chat_message' AND ref.object_id=eligible.message_id
            AND ref.deleted_at IS NULL AND NOT ref.no_ai_usage
          ${annAvailable ? sql`WHERE eligible.message_id IN (SELECT message_id FROM sem_ann
            UNION SELECT message_id FROM proximity
            UNION (SELECT message_id FROM lexical ORDER BY word_score DESC,message_id
              LIMIT ${sql.raw(String(CHAT_WORD_HITS_SCORED))}))` : sql``}
        ), source_refs AS MATERIALIZED (
          -- Expand a toasted original once, not once for every matching chunk.
          SELECT admitted.*, original.content || '' AS content FROM admitted
          JOIN public.chat_messages original ON original.id=admitted.message_id
        ) SELECT eligible.message_id,eligible.id,eligible.transcript_revision,eligible.message_created_at,
          max(1-(embedding.vector_data <=> ${`[${queryEmbedding.vector.join(',')}]`}::vector(${sql.raw(String(queryEmbedding.dimensions))})))::float8 AS semantic_score,
          (array_agg(chunk.chunk_text ORDER BY embedding.vector_data <=> ${`[${queryEmbedding.vector.join(',')}]`}::vector(${sql.raw(String(queryEmbedding.dimensions))}),chunk.id))[1] AS matching_chunk,
          md5(string_agg(concat_ws(':',eligible.source_hash,chunk.chunk_hash,embedding.vector_hash),',' ORDER BY chunk.id)) AS generation
          FROM source_refs eligible
          JOIN public.rag_chunk chunk ON chunk.tenant_id=eligible.tenant_id AND chunk.object_ref_id=eligible.object_ref_id
            AND chunk.owner_kind='source' AND chunk.is_current AND chunk.invalidated_at IS NULL
            AND chunk.source_hash=eligible.source_hash AND octet_length(chunk.chunk_text)>0
            AND strpos(eligible.content,chunk.chunk_text)>0
          JOIN public.prepared_chunk_embedding embedding ON embedding.tenant_id=chunk.tenant_id
            AND embedding.object_type='chat_message'
            AND embedding.object_ref_id=eligible.object_ref_id AND embedding.rag_chunk_id=chunk.id
            AND embedding.source_hash=eligible.source_hash AND embedding.is_current
            AND embedding.invalidated_at IS NULL AND embedding.status='ready'
            AND embedding.vector_data IS NOT NULL AND embedding.embedding_provider=${queryEmbedding.provider}
            AND embedding.embedding_model=${queryEmbedding.model} AND embedding.embedding_dim=${queryEmbedding.dimensions}
          GROUP BY eligible.message_id,eligible.id,eligible.transcript_revision,eligible.message_created_at`
          : sql`SELECT NULL::uuid AS message_id,NULL::uuid AS id,NULL::text AS transcript_revision,
            NULL::timestamptz AS message_created_at,NULL::float8 AS semantic_score,NULL::text AS matching_chunk,NULL::text AS generation WHERE false`
        // A server-bound turn may nominate prior messages in its own thread. Both
        // ends must be present in the current authorized relation.
        const proximity = useSemantic && input.originTurnId ? sql`
          SELECT previous.message_id, row_number() OVER (
            ORDER BY previous.message_created_at DESC, previous.message_id) AS thread_rank
          FROM public.chat_turn turn
          JOIN eligible origin ON origin.message_id=turn.user_message_id AND origin.id=turn.thread_id
          JOIN eligible previous ON previous.id=origin.id AND previous.message_created_at<=origin.message_created_at
          WHERE turn.tenant_id=${input.tenantId}::uuid AND turn.id=${input.originTurnId}::uuid`
          : sql`SELECT NULL::uuid AS message_id, NULL::bigint AS thread_rank WHERE false`
        // A lexical match already passed the native gate. Subtract its ID
        // before loading the ANN and current-thread additions. A correlated
        // anti-join rescanned the word hits for each ANN candidate.
        const additions = annAvailable ? sql`m.id IN (SELECT message_id FROM sem_ann
            UNION SELECT own.id FROM public.chat_turn turn JOIN public.chat_messages own ON own.thread_id=turn.thread_id
              WHERE turn.tenant_id=${input.tenantId}::uuid AND turn.id=${input.originTurnId ?? null}::uuid
            EXCEPT SELECT message_id FROM candidates)`
          : sql`true AND m.id NOT IN (SELECT message_id FROM candidates)`
        return sql`WITH candidates AS MATERIALIZED (
          ${eligibleMessages(sql`m.search_tsv @@ ${wordQuery} AND ${indexedWords}`,
            sql`ts_rank_cd(m.search_tsv,${wordQuery},${sql.raw(String(rankNormalization))})::float8`)}
        ), sem_ann AS MATERIALIZED (${semanticCandidates}),
          eligible AS MATERIALIZED (
            SELECT id, transcript_revision, message_id, message_created_at FROM candidates
            UNION ALL
            ${eligibleMessages(additions)}
          ),
          proximity AS MATERIALIZED (${proximity}),
          -- Missing scores sorted last and never contributed to RRF. Rank
          -- each scored set once before fusion, keeping every unmatched hit.
          lexical AS MATERIALIZED (
            SELECT candidates.*, row_number() OVER (ORDER BY word_score DESC NULLS LAST,message_id) AS word_rank
            FROM candidates
          ),
          semantic AS MATERIALIZED (
            SELECT scored.*, row_number() OVER (ORDER BY semantic_score DESC NULLS LAST,message_id) AS semantic_rank
            FROM (${semantic}) scored
          ),
          ranked AS (
            SELECT message_id,coalesce(lexical.id,semantic.id) AS id,
              coalesce(lexical.transcript_revision,semantic.transcript_revision) AS transcript_revision,
              coalesce(lexical.message_created_at,semantic.message_created_at) AS message_created_at,
              lexical.word_score,lexical.word_rank,semantic.semantic_score,semantic.semantic_rank,
              semantic.matching_chunk,semantic.generation,proximity.thread_rank
            FROM lexical FULL JOIN semantic USING(message_id) LEFT JOIN proximity USING(message_id)
          )
          SELECT ranked.*,(CASE WHEN word_score>0 THEN 1.0/(60+word_rank) ELSE 0 END
            + COALESCE(1.0/(60+thread_rank),0)
            + CASE WHEN semantic_score IS NOT NULL THEN 1.0/(60+semantic_rank) ELSE 0 END)::float8 AS ranking_score
          FROM ranked`
      },
    }
  }

  /** Embed before the reader's source-authorization transaction, then rank admitted IDs only. */
  async prepareAtomicQuestionRanking(input: {
    tenantId: string; userId: string; question: string; signal?: AbortSignal
  }): Promise<PreparedAtomicQuestionRanking & {
    embeddingProfile?: { provider: string; model: string; dimensions: number }
    rankRelation(admitted: RawBuilder<unknown>, objectTypes: readonly string[], profile: {
      provider: string; model: string; dimensions: number
    }): RawBuilder<unknown> | undefined
    vectorLiteral(profile: {
      provider: string; model: string; dimensions: number
    }): RawBuilder<unknown> | undefined
    rankWithSimilarity(trx: Kysely<Database>, admittedUnitIds: string[]): Promise<Map<string, { rank: number; similarity?: number }>>
    countSimilar(trx: Kysely<Database>, admittedUnitIds: string[], minimumSimilarity: number): Promise<{ indexed: number; similar: number } | null>
  }> {
    let embedding: Awaited<ReturnType<PreparedEmbeddingService['embedQuery']>> | null = null
    const limitations: string[] = []
    try {
      embedding = await timeCandidatePhase('embed_query', () => (this.embeddings ?? new PreparedEmbeddingService(this.db)).embedQuery({
        tenantId: input.tenantId, userId: input.userId, query: input.question, signal: input.signal,
      }))
    } catch {
      input.signal?.throwIfAborted()
      limitations.push('Semantic unit ranking was unavailable; all currently admitted subject assertions retain word/recorded-date ordering and complete pagination.')
    }
    const queryEmbedding = embedding
    const rankOnce = async (trx: Kysely<Database>, admittedUnitIds: string[], limit?: number) => {
      const empty = new Map<string, { rank: number; similarity?: number }>()
      if (!queryEmbedding || !admittedUnitIds.length) return empty
      const { units } = await new PreparedRetrievalBranchProvider(trx).rankAtomicRepresentations({
        tenantId: input.tenantId, queryEmbedding, admittedUnitIds, limit,
        signal: input.signal ?? new AbortController().signal,
      })
      return new Map([...units].map(([unitId, hit]) => [unitId, {
        rank: hit.rank,
        // Cosine is metadata from the admitted representation, not reciprocal rank or confidence.
        ...(Number.isFinite(hit.vector_distance)
          ? { similarity: Math.max(-1, Math.min(1, 1 - hit.vector_distance)) } : {}),
      }]))
    }
    const rankWithSimilarity = (trx: Kysely<Database>, admittedUnitIds: string[]) =>
      rankOnce(trx, admittedUnitIds)
    const countSimilar = async (trx: Kysely<Database>, admittedUnitIds: string[], minimumSimilarity: number) => {
      if (!queryEmbedding) return null
      if (!admittedUnitIds.length) return { indexed: 0, similar: 0 }
      return new PreparedRetrievalBranchProvider(trx).countAtomicRepresentations({
        tenantId: input.tenantId, queryEmbedding, admittedUnitIds, minimumSimilarity,
        signal: input.signal ?? new AbortController().signal,
      })
    }
    return {
      semanticAvailable: queryEmbedding !== null,
      rankingIdentity: createHash('sha256').update(JSON.stringify(queryEmbedding
        ? { provider: queryEmbedding.provider, model: queryEmbedding.model, vector: queryEmbedding.vector }
        : { fallback: 'word-search-only' })).digest('hex'),
      limitations,
      embeddingProfile: queryEmbedding ? { provider: queryEmbedding.provider, model: queryEmbedding.model,
        dimensions: queryEmbedding.dimensions } : undefined,
      rankRelation: (admitted, objectTypes, profile) => {
        input.signal?.throwIfAborted()
        if (!queryEmbedding) return
        if (profile.provider !== queryEmbedding.provider || profile.model !== queryEmbedding.model
          || profile.dimensions !== queryEmbedding.dimensions) throw new Error('KNOWLEDGE_RANK_PROFILE_CHANGED')
        return atomicRankRelation(input.tenantId, admitted, sql`${JSON.stringify(queryEmbedding.vector)}::vector`,
          queryEmbedding, objectTypes)
      },
      vectorLiteral: (profile) => {
        if (!queryEmbedding) return
        if (profile.provider !== queryEmbedding.provider || profile.model !== queryEmbedding.model
          || profile.dimensions !== queryEmbedding.dimensions) throw new Error('KNOWLEDGE_RANK_PROFILE_CHANGED')
        return sql`${JSON.stringify(queryEmbedding.vector)}::vector`
      },
      rankWithSimilarity,
      countSimilar,
      rank: async (trx, admitted, limit) => {
        const ranked = await rankOnce(trx, admitted.map(unit => unit.unitId), limit)
        return new Map([...ranked].map(([unitId, hit]) => [unitId, hit.rank]))
      },
    }
  }

  /**
   * Source-domain fusion for the workspace door. Unlike the budgeted discovery envelope, this
   * relation preserves every eligible source and leaves pagination to its canonical domain reader.
   * Only ranking uses the question: explicit sender/date/direction/document selectors stay in the
   * caller's eligible relation and cannot be replaced by an embedding or a model interpretation.
   */
  async prepareDomainRanking(input: PreparedDomainRankingInput): Promise<PreparedDomainRanking> {
    input.signal?.throwIfAborted()
    const sourceTypes = input.domain === 'email' ? ['email_message'] : ['asset', 'asset_version']
    const sourceTypePredicate = sql`eligible.object_type IN (${sql.join(sourceTypes.map((type) => sql`${type}`))})`
    const embeddingStartedAt=Date.now()
    let embedding: Awaited<ReturnType<PreparedEmbeddingService['embedQuery']>> | null = null
    const limitations: string[] = []
    if (input.question.trim()) {
      try {
        const queryInput: Parameters<PreparedEmbeddingService['embedQuery']>[0] & { userId: string } = {
          tenantId: input.tenantId, userId: input.userId,
          query: input.question, signal: input.signal,
        }
        embedding = await (this.embeddings ?? new PreparedEmbeddingService(this.db)).embedQuery(queryInput)
      } catch {
        input.signal?.throwIfAborted()
        limitations.push('Semantic ranking was unavailable for this read; the complete authorized word-search population remains available. No missing semantic result establishes absence from source content.')
      }
    }
    const embeddingMs=Date.now()-embeddingStartedAt
    const accessStartedAt=Date.now()
    const access = await resolvePreparedObjectMailboxAccess(this.db, { use: 'reading',
      tenantId: input.tenantId, userId: input.userId,
    })
    const accessMs=Date.now()-accessStartedAt
    const currentSource = input.domain === 'email'
      ? sql`EXISTS (SELECT 1 FROM public.email_message current_mail
          WHERE current_mail.tenant_id = object_ref.tenant_id
            AND current_mail.id = object_ref.object_id AND current_mail.deleted_at IS NULL)`
      : sql`EXISTS (SELECT 1 FROM public.assets current_asset
          WHERE current_asset.tenant_id = object_ref.tenant_id
            AND current_asset.deleted_at IS NULL AND current_asset.status <> 'deleted'
            AND current_asset.no_ai_usage = FALSE AND (
              (object_ref.object_type = 'asset' AND current_asset.id = object_ref.object_id)
              OR (object_ref.object_type = 'asset_version' AND EXISTS (
                SELECT 1 FROM public.asset_versions current_version
                WHERE current_version.id = object_ref.object_id
                  AND current_version.asset_id = current_asset.id
                  AND current_version.version_number = current_asset.current_version
                  AND current_version.deleted_at IS NULL))))`
    const nativeIdentity = input.domain === 'email'
      ? sql`(SELECT COALESCE(current_mail.body_hash, 'legacy:' || current_mail.updated_at::text) FROM public.email_message current_mail
          WHERE current_mail.tenant_id = object_ref.tenant_id AND current_mail.id = object_ref.object_id
            AND current_mail.deleted_at IS NULL)`
      : sql`(SELECT current_version.id::text || ':' || COALESCE(current_text.content_hash, current_text.updated_at::text, '')
          FROM public.assets current_asset JOIN public.asset_versions current_version
            ON current_version.asset_id = current_asset.id AND current_version.version_number = current_asset.current_version
              AND current_version.deleted_at IS NULL
          JOIN public.asset_text current_text ON current_text.asset_version_id = current_version.id
          WHERE current_asset.tenant_id = object_ref.tenant_id AND current_asset.deleted_at IS NULL
            AND current_asset.no_ai_usage = FALSE AND ((object_ref.object_type = 'asset' AND current_asset.id = object_ref.object_id)
              OR (object_ref.object_type = 'asset_version' AND current_version.id = object_ref.object_id)))`
    const chunkerVersion = input.domain === 'email' ? EMAIL_SPEAKER_CHUNKER : 'prepared-chunker.v2.complete'
    // The complete source relation stays intact. Only semantic chunks must match the current
    // immutable speaker generation; unprepared/stale mail retains the canonical word-search path.
    // OFFSET 0 keeps the check a lookup by the key of the segment, and the hash asks only for the mail. So a mail without a
    // stored hash is hashed once. Merged into the query, it was hashed again for each of its segments.
    const currentSpeakerChunk = (alias: string) => input.domain !== 'email' ? sql`true` : sql`EXISTS (
      SELECT 1 FROM public.email_message speaker_mail
      JOIN public.email_message_speaker_view speaker_view
        ON speaker_view.tenant_id=speaker_mail.tenant_id AND speaker_view.email_message_id=speaker_mail.id
          AND speaker_view.user_id=speaker_mail.user_id AND speaker_view.source_account_id=speaker_mail.source_account_id
          AND speaker_view.source_hash=(SELECT ${emailSpeakerSourceHashSql('hashed_mail')} FROM public.email_message hashed_mail
            WHERE hashed_mail.tenant_id=object_ref.tenant_id AND hashed_mail.id=object_ref.object_id)
          AND speaker_view.segments_version=${EMAIL_SEGMENTS_VERSION}
      JOIN public.email_message_segment speaker_segment
        ON speaker_segment.tenant_id=speaker_view.tenant_id AND speaker_segment.view_id=speaker_view.id
      WHERE speaker_mail.tenant_id=object_ref.tenant_id AND speaker_mail.id=object_ref.object_id
        AND speaker_view.id::text=${sql.ref(`${alias}.metadata_json`)}->>'speaker_view_id'
        AND speaker_view.view_hash=${sql.ref(`${alias}.metadata_json`)}->>'speaker_view_hash'
        AND speaker_view.segments_hash=${sql.ref(`${alias}.metadata_json`)}->>'speaker_segments_hash'
        AND speaker_segment.id=CASE WHEN ${sql.ref(`${alias}.metadata_json`)}->>'email_message_segment_id' ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
          THEN (${sql.ref(`${alias}.metadata_json`)}->>'email_message_segment_id')::uuid END
        AND speaker_segment.id::text=${sql.ref(`${alias}.metadata_json`)}->>'email_message_segment_id'
        AND (${sql.ref(`${alias}.metadata_json`)}->>'speaker_thread_revision') IS NOT DISTINCT FROM
          (SELECT extract(epoch FROM current_thread.updated_at)::text FROM public.email_thread current_thread
            WHERE current_thread.tenant_id=speaker_mail.tenant_id AND current_thread.id=speaker_mail.thread_id)
        AND ${speakerOriginalsAreCurrent(sql.ref(`${alias}.metadata_json`), input.userId)}
        AND speaker_view.id=(SELECT newest.id FROM public.email_message_speaker_view newest
          WHERE newest.tenant_id=speaker_view.tenant_id AND newest.email_message_id=speaker_view.email_message_id
            AND newest.user_id=speaker_view.user_id AND newest.source_account_id=speaker_view.source_account_id
            AND newest.source_hash=speaker_view.source_hash AND newest.segments_version=speaker_view.segments_version
          ORDER BY newest.observed_at DESC,newest.id DESC LIMIT 1)
      OFFSET 0
    )`
    // A tenant has one object_ref per (type, source). Validate all its chunks once per
    // email group in HAVING, so a long message does not recheck every original for every hit.
    const allChunksCurrent = () => sql`NOT EXISTS (SELECT 1 FROM public.rag_chunk current_chunk
      WHERE current_chunk.tenant_id = object_ref.tenant_id AND current_chunk.object_ref_id = object_ref.id
        AND current_chunk.owner_kind = 'source' AND current_chunk.is_current = TRUE
        AND (current_chunk.invalidated_at IS NOT NULL OR current_chunk.source_hash IS DISTINCT FROM object_ref.source_hash
          OR current_chunk.metadata_json->>'chunker' IS DISTINCT FROM ${chunkerVersion}
          OR NOT (${currentSpeakerChunk('current_chunk')})
          OR current_chunk.metadata_json->>'native_source_identity' IS DISTINCT FROM ${nativeIdentity}))`
    // Both ask about the whole object. For mail they stand in HAVING too, so they run once per mail and not once per chunk.
    const currentChunkCount = sql`(SELECT count(*) FROM public.rag_chunk counted_chunk
      WHERE counted_chunk.tenant_id = object_ref.tenant_id AND counted_chunk.object_ref_id = object_ref.id
        AND counted_chunk.owner_kind = 'source' AND counted_chunk.is_current = TRUE)`
    const everyChunkEmbedded = (embedding: PreparedQueryEmbeddingResult) => sql`NOT EXISTS (SELECT 1 FROM public.rag_chunk required_chunk
      WHERE required_chunk.tenant_id = object_ref.tenant_id AND required_chunk.object_ref_id = object_ref.id
        AND required_chunk.owner_kind = 'source' AND required_chunk.is_current = TRUE
        AND NOT EXISTS (SELECT 1 FROM public.prepared_chunk_embedding required_embedding
          WHERE required_embedding.tenant_id = required_chunk.tenant_id
            AND required_embedding.object_ref_id = object_ref.id AND required_embedding.rag_chunk_id = required_chunk.id
            AND required_embedding.source_hash = object_ref.source_hash
            AND required_embedding.embedding_provider = ${embedding.provider}
            AND required_embedding.embedding_model = ${embedding.model}
            AND required_embedding.embedding_dim = ${embedding.dimensions}
            AND required_embedding.is_current = TRUE AND required_embedding.status = 'ready'
            AND required_embedding.invalidated_at IS NULL))`
    const semantic = embedding
      ? sql`SELECT eligible.source_id, eligible.object_type,
          max((1 - (embedding.vector_data <=> ${`[${embedding.vector.join(',')}]`}::vector(${sql.raw(String(embedding.dimensions))})))::float8) AS semantic_score,
          md5(string_agg(concat_ws(':', object_ref.source_hash, chunk.chunk_hash, embedding.vector_hash,
            chunk.metadata_json->>'native_source_identity', chunk.metadata_json->>'speaker_generation', index_state.artifact_fingerprint, index_state.index_version, index_state.registry_hash), ',' ORDER BY chunk.id)) AS semantic_generation,
          ${input.domain === 'email' ? sql`(array_agg(jsonb_build_object(
            'kind', 'matching_chunk_excerpt',
            'text', left(chunk.chunk_text, 300),
            'source_ref', 'email_message:' || eligible.source_id::text,
            'chunk_ref', 'rag_chunk:' || chunk.id::text,
            'source_hash', chunk.source_hash,
            'chunk_char_count', char_length(chunk.chunk_text),
            'is_chunk_truncated', char_length(chunk.chunk_text) > 300,
            'is_full_body', false,
            'speaker', jsonb_build_object(
              'author_email', chunk.metadata_json->'author_email',
              'author_name', chunk.metadata_json->'author_name',
              'author_role', chunk.metadata_json->'author_role',
              'role_basis', 'prepared_source_owner_identity',
              'kind', chunk.metadata_json->'segment_kind',
              'sent_at', chunk.metadata_json->'sent_at',
              'evidence_eligibility', chunk.metadata_json->'evidence_eligibility',
              'confidence', chunk.metadata_json->'attribution_confidence',
              'view_id', chunk.metadata_json->'speaker_view_id',
              'view_hash', chunk.metadata_json->'speaker_view_hash',
              'segment_id', chunk.metadata_json->'email_message_segment_id',
              'segment_index', chunk.metadata_json->'segment_index',
              'start_char', chunk.metadata_json->'chunk_start_char',
              'end_char', chunk.metadata_json->'chunk_end_char',
              'reference_only', chunk.metadata_json->'reference_only')
          ) ORDER BY embedding.vector_data <=> ${`[${embedding.vector.join(',')}]`}::vector(${sql.raw(String(embedding.dimensions))}), chunk.id))[1]`
            : sql`NULL::jsonb`} AS semantic_matching_chunk
        FROM eligible
        JOIN public.object_ref object_ref ON object_ref.tenant_id = ${input.tenantId}::uuid
          AND object_ref.object_id = eligible.source_id AND object_ref.object_type = eligible.object_type
        JOIN public.rag_chunk chunk ON chunk.tenant_id = object_ref.tenant_id
          AND chunk.object_ref_id = object_ref.id AND chunk.source_hash = object_ref.source_hash
          AND chunk.is_current = TRUE AND chunk.invalidated_at IS NULL AND chunk.owner_kind = 'source'
          AND chunk.metadata_json->>'chunker' = ${chunkerVersion}
          ${input.domain === 'email' ? sql`` /* HAVING below asks this of every chunk of the mail, these included. */
            : sql`AND chunk.metadata_json->>'native_source_identity' = ${nativeIdentity}`}
        JOIN public.prepared_chunk_embedding embedding ON embedding.tenant_id = chunk.tenant_id
          AND embedding.object_ref_id = object_ref.id AND embedding.rag_chunk_id = chunk.id
          AND embedding.source_hash = chunk.source_hash AND embedding.is_current = TRUE
          AND embedding.status = 'ready' AND embedding.invalidated_at IS NULL
          AND embedding.embedding_provider = ${embedding.provider}
          AND embedding.embedding_model = ${embedding.model}
          AND embedding.embedding_dim = ${embedding.dimensions}
        JOIN public.prepared_retrieval_index_state index_state ON index_state.tenant_id = object_ref.tenant_id
          AND index_state.object_ref_id = object_ref.id AND index_state.source_hash = object_ref.source_hash
          AND index_state.status = 'ready' AND index_state.invalidated_at IS NULL
          AND index_state.embedding_provider = ${embedding.provider} AND index_state.embedding_model = ${embedding.model}
          AND index_state.index_version = ${PREPARED_RETRIEVAL_INDEX_VERSION}
          AND index_state.registry_hash = ${PREPARATION_LANE_REGISTRY_HASH}
          AND index_state.sparse_chunk_count > 0
          AND index_state.dense_embedding_count = index_state.sparse_chunk_count
          ${input.domain === 'email' ? sql`` : sql`AND index_state.sparse_chunk_count = ${currentChunkCount}`}
        WHERE ${sourceTypePredicate} AND object_ref.deleted_at IS NULL AND object_ref.no_ai_usage = FALSE
          AND ${currentSource}
          ${input.domain === 'email' ? sql`` : sql`AND ${allChunksCurrent()}`}
          ${input.domain === 'email' ? sql`` : sql`AND ${everyChunkEmbedded(embedding)}`}
          AND ${preparedObjectMailboxAccessPredicate({
            tenantId: 'object_ref.tenant_id', objectType: 'object_ref.object_type',
            objectId: 'object_ref.object_id', objectRefId: 'object_ref.id', sourceProvider: 'object_ref.source_provider',
          }, access)}
        GROUP BY eligible.source_id, eligible.object_type${input.domain === 'email'
          ? sql`, object_ref.id HAVING ${allChunksCurrent()}
            AND max(index_state.sparse_chunk_count) = ${currentChunkCount} AND ${everyChunkEmbedded(embedding)}` : sql``}`
      : sql`SELECT NULL::uuid AS source_id, NULL::text AS object_type, NULL::float8 AS semantic_score, NULL::text AS semantic_generation, NULL::jsonb AS semantic_matching_chunk WHERE false`
    const sourceAuthority = input.domain === 'email'
      ? access.mailboxOwnerUserId ? sql`EXISTS (SELECT 1 FROM public.email_message native
          WHERE native.tenant_id = ${input.tenantId}::uuid AND native.id = eligible.source_id
            AND native.deleted_at IS NULL AND ${mailboxReadSourcePredicate({tenantId:'native.tenant_id',
              ownerUserId:'native.user_id',sourceAccountId:'native.source_account_id'}, access.mailboxOwnerUserId, access.allowReadGrants)})` : sql`false`
      : sql`EXISTS (SELECT 1 FROM public.assets native
          WHERE native.tenant_id = ${input.tenantId}::uuid AND native.deleted_at IS NULL
            AND native.status <> 'deleted' AND native.no_ai_usage = FALSE
            AND ((eligible.object_type = 'asset' AND native.id = eligible.source_id)
              OR (eligible.object_type = 'asset_version' AND EXISTS (SELECT 1 FROM public.asset_versions version
                WHERE version.id = eligible.source_id AND version.asset_id = native.id
                  AND version.version_number = native.current_version AND version.deleted_at IS NULL)))
            AND ${mailAttachmentAssetAccessPredicate({tenantId:'native.tenant_id',assetId:'native.id'},access)})`
    return {
      stageTimings: {embedding_ms:embeddingMs,ranking_access_ms:accessMs},
      semanticAvailable: embedding !== null,
      rankingIdentity: createHash('sha256').update(JSON.stringify(embedding
        ? { provider: embedding.provider, model: embedding.model, dimensions: embedding.dimensions, vector: embedding.vector }
        : { fallback: 'word-search-only' })).digest('hex'),
      limitations: [
        ...limitations,
        'Semantic similarity ranks available current prepared chunks in this domain only; sources without a current matching embedding retain word-search access. Scores are ranking signals, never confidence in a factual claim.',
      ],
      query: sql`WITH eligible AS ${input.onePage ? sql`` : sql`NOT `}MATERIALIZED (${input.eligibleSources}), semantic AS MATERIALIZED (${semantic}),
      lexical AS MATERIALIZED (${input.lexicalSources ?? sql`SELECT source_id,object_type,lexical_score
        FROM eligible WHERE lexical_score > 0${input.lexicalPredicate ? sql` AND (${input.lexicalPredicate})` : sql``}`}),
      /* Carry scores with their IDs: rejoining underestimated CTEs after an ID-only UNION
         selected a quadratic LEFT nested loop under the actual RLS role. */
      candidate_scores AS MATERIALIZED (
        SELECT source_id, object_type, lexical.lexical_score,
          semantic.semantic_score, semantic.semantic_generation, semantic.semantic_matching_chunk
        FROM lexical FULL JOIN semantic USING (source_id, object_type)
      ), authorized AS MATERIALIZED (
        SELECT eligible.source_id,eligible.object_type,eligible.occurred_at,
          COALESCE(candidate.lexical_score,0)::float8 AS lexical_score,
          candidate.semantic_score, candidate.semantic_generation, candidate.semantic_matching_chunk
        FROM candidate_scores candidate JOIN eligible USING (source_id, object_type)
        WHERE ${sourceTypePredicate} AND ${sourceAuthority}
          AND NOT EXISTS (SELECT 1 FROM public.object_ref withheld
            WHERE withheld.tenant_id = ${input.tenantId}::uuid AND withheld.object_id = eligible.source_id
              AND withheld.object_type = eligible.object_type
              AND (withheld.deleted_at IS NOT NULL OR withheld.no_ai_usage = TRUE))
      ), ranked AS (
        SELECT eligible.*,
          row_number() OVER (ORDER BY eligible.lexical_score DESC, eligible.occurred_at DESC NULLS LAST, eligible.source_id, eligible.object_type) AS word_rank,
          row_number() OVER (ORDER BY eligible.semantic_score DESC NULLS LAST, eligible.occurred_at DESC NULLS LAST, eligible.source_id, eligible.object_type) AS semantic_rank
        FROM authorized eligible
      ) SELECT ranked.*,
        (CASE WHEN lexical_score > 0 THEN 1.0 / (60 + word_rank) ELSE 0 END
          + CASE WHEN semantic_score IS NOT NULL THEN 1.0 / (60 + semantic_rank) ELSE 0 END)::float8 AS ranking_score
        FROM ranked`,
    }
  }

  private connectorSourceVisibilityPredicate(tenantId: string, alias = 'object_ref') {
    const context = getDatabaseTenantContext()
    const ownerUserId = context?.tenantId === tenantId ? (context.userId ?? null) : null
    const sourceVisible = connectorSourceObjectVisibilityPredicate({
      objectRefIdColumn: `${alias}.id`,
      sourceProviderColumn: `${alias}.source_provider`,
      ownerUserId,
    })
    return sql<boolean>`(
      ${sourceVisible}
      AND ${proactiveSourceVisibility({ tenantId: `${alias}.tenant_id`, objectType: `${alias}.object_type`, objectId: `${alias}.object_id` }, ownerUserId)}
      AND (
        ${sql.ref(`${alias}.object_type`)} IS DISTINCT FROM 'contact'
        OR ${connectorContactAiVisibilityPredicate({
          tenantIdColumn: `${alias}.tenant_id`,
          contactIdColumn: `${alias}.object_id`,
        })}
      )
    )`
  }

  async sparse(input: {
    request: RetrievalGatewayRequest
    budget: RetrievalBudgetDefinition
    limit: number
    signal: AbortSignal
  }): Promise<RetrievalBranchResult> {
    input.signal.throwIfAborted()
    return this.sparsePreparedObjects(input)
  }

  async dense(input: {
    request: RetrievalGatewayRequest
    budget: RetrievalBudgetDefinition
    limit: number
    signal: AbortSignal
    eligibleKnowledgeRecords?: EligibleKnowledgeRecords
  }): Promise<RetrievalBranchResult> {
    input.signal.throwIfAborted()
    const eligible = input.eligibleKnowledgeRecords
    if (eligible) {
      const actor = eligible.userId.trim().toLowerCase()
      const context = getDatabaseTenantContext()
      if (!actor || eligible.mailboxAccess.tenantId !== input.request.tenant_id ||
          eligible.mailboxAccess.mailboxOwnerUserId !== actor ||
          (context?.tenantId && context.tenantId !== input.request.tenant_id) ||
          (context?.userId && context.userId.toLowerCase() !== actor)) {
        throw new Error('KNOWLEDGE_DENSE_ACCESS_CONTEXT_MISMATCH')
      }
    }
    const embeddings = this.embeddings ?? new PreparedEmbeddingService(this.db)
    const queryEmbedding = await embeddings.embedQuery({
      tenantId: input.request.tenant_id,
      ...(eligible ? { userId: eligible.userId.trim().toLowerCase() } : {}),
      query: input.request.query,
      signal: input.signal,
    })
    input.signal.throwIfAborted()
    const vectorLiteral = `[${queryEmbedding.vector.join(',')}]`
    const vector = sql`${vectorLiteral}::vector(${sql.raw(String(queryEmbedding.dimensions))})`
    const objectTypes = uniqueStrings(input.request.object_types ?? [])
    const objectTypeClause = objectTypes.length
      ? sql`AND object_ref.object_type IN (${sql.join(objectTypes.map((value) => sql`${value}`))})`
      : sql``
    // Give the RLS-protected record index an already typed text identity. A uuid->text
    // expression in its join condition is not leakproof and PostgreSQL leaves it as a
    // per-row filter instead of using the third (source-id) index column. Materialize
    // identifiers only, never vectors/content or a bounded shortlist; all source/mailbox
    // and record admission still runs below, before the window rank and limit.
    const sourceIdentity = eligible ? sql`
      WITH knowledge_dense_source_identity AS MATERIALIZED (
        SELECT object_ref.tenant_id, object_ref.id, object_ref.object_type, object_ref.object_id,
          object_ref.object_id::text AS source_id, object_ref.source_hash, object_ref.source_provider
        FROM public.object_ref AS object_ref
        JOIN public.prepared_retrieval_index_state AS index_state
          ON index_state.tenant_id = object_ref.tenant_id
         AND index_state.object_ref_id = object_ref.id
         AND index_state.source_hash = object_ref.source_hash
         AND index_state.status = 'ready'
         AND index_state.invalidated_at IS NULL
        WHERE object_ref.tenant_id = ${input.request.tenant_id}::uuid
          AND object_ref.deleted_at IS NULL AND object_ref.no_ai_usage = FALSE
          ${eligible.excludedSourceTypes?.length ? sql`AND object_ref.object_type NOT IN (${sql.join(eligible.excludedSourceTypes)})` : sql``}
      ), knowledge_dense_admitted_records AS MATERIALIZED (
        SELECT eligible.knowledge_record_id, object_ref.*
        FROM knowledge_dense_source_identity AS object_ref
        JOIN LATERAL (${eligible.query}) AS eligible
          ON eligible.source_type = object_ref.object_type
         AND eligible.source_id = object_ref.source_id
        WHERE ${preparedObjectMailboxAccessPredicate({
          tenantId: 'object_ref.tenant_id', objectType: 'object_ref.object_type',
          objectId: 'object_ref.object_id', objectRefId: 'object_ref.id',
          sourceProvider: 'object_ref.source_provider',
        }, eligible.mailboxAccess)}
        ${objectTypeClause}
      )
    ` : sql``
    const candidates = sql<DenseRow>`
      SELECT
        ${eligible ? sql`object_ref.knowledge_record_id,
          row_number() OVER (PARTITION BY object_ref.knowledge_record_id
            ORDER BY embedding.vector_data <=> ${vector}, object_ref.id, chunk.id) AS chunk_rank,` : sql``}
        object_ref.id::text AS object_ref_id,
        object_ref.object_type,
        object_ref.source_hash,
        chunk.id::text AS chunk_id,
        chunk.chunk_hash,
        embedding.embedding_model,
        (embedding.vector_data <=> ${vector})::float8 AS distance
      FROM public.prepared_chunk_embedding AS embedding
      JOIN public.rag_chunk AS chunk
        ON chunk.tenant_id = embedding.tenant_id
       AND chunk.id = embedding.rag_chunk_id
       AND chunk.object_ref_id = embedding.object_ref_id
       AND chunk.source_hash = embedding.source_hash
       AND chunk.is_current = TRUE
      JOIN ${eligible ? sql`knowledge_dense_admitted_records` : sql`public.object_ref`} AS object_ref
        ON object_ref.tenant_id = embedding.tenant_id
       AND object_ref.id = embedding.object_ref_id
       AND object_ref.source_hash = embedding.source_hash
      ${eligible ? sql`` : sql`JOIN public.prepared_retrieval_index_state AS index_state
        ON index_state.tenant_id = embedding.tenant_id
       AND index_state.object_ref_id = embedding.object_ref_id
       AND index_state.source_hash = embedding.source_hash
       AND index_state.status = 'ready'
       AND index_state.invalidated_at IS NULL`}
      WHERE embedding.tenant_id = ${input.request.tenant_id}::uuid
        AND embedding.status = 'ready'
        AND embedding.is_current = TRUE
        AND embedding.invalidated_at IS NULL
        AND embedding.embedding_provider = ${queryEmbedding.provider}
        AND embedding.embedding_model = ${queryEmbedding.model}
        AND embedding.embedding_dim = ${queryEmbedding.dimensions}
        ${eligible ? sql`` : sql`AND object_ref.deleted_at IS NULL
        AND object_ref.no_ai_usage = FALSE`}
        ${eligible ? sql`` : sql`AND ${this.connectorSourceVisibilityPredicate(input.request.tenant_id)}`}
        ${eligible ? sql`AND chunk.owner_kind = 'source'
          AND chunk.invalidated_at IS NULL` : sql``}
        ${objectTypeClause}
    `
    const query = eligible
      ? sql<DenseRow>`${sourceIdentity} SELECT * FROM (${candidates}) AS ranked
          WHERE chunk_rank = 1
          ORDER BY distance ASC, knowledge_record_id ASC, object_ref_id ASC, chunk_id ASC
          LIMIT ${input.limit + 1}`
      : sql<DenseRow>`${candidates}
          ORDER BY distance ASC, object_ref.id ASC, chunk.id ASC
          LIMIT ${input.limit + 1}`
    const rows = await query.execute(this.db)
    input.signal.throwIfAborted()
    const hasMore = rows.rows.length > input.limit
    const selected = rows.rows.slice(0, input.limit)
    const hits: RetrievalDenseBranchHit[] = selected.map((row, index) => {
      const objectRef = `object_ref:${row.object_ref_id}`
      const distance = Number(row.distance)
      return {
        candidate_ref: eligible ? `knowledge_record:${row.knowledge_record_id}` : objectRef,
        object_ref: objectRef,
        chunk_ref: `rag_chunk:${row.chunk_id}`,
        rank: index + 1,
        score: rankingScore(Math.max(0, 1 - distance)),
        source_refs: [
          sourceRef({
            ref: objectRef,
            kind: 'object',
            objectRef,
            sourceHash: row.source_hash,
          }),
          sourceRef({
            ref: `rag_chunk:${row.chunk_id}`,
            kind: 'chunk',
            objectRef,
            sourceHash: row.chunk_hash,
          }),
        ],
        limitations: ['Dense similarity is an uncalibrated ranking signal, not claim confidence.'],
        embedding_model: row.embedding_model,
        vector_distance: distance,
      }
    })
    return {
      schema: RETRIEVAL_BRANCH_RESULT_VERSION,
      branch: 'dense',
      status: hasMore ? 'partial' : 'success',
      hits,
      coverage: coverage({
        status: hasMore ? 'partial' : 'complete',
        examined_count: selected.length,
        eligible_count: selected.length,
        returned_count: hits.length,
        remaining_estimate: hasMore ? null : 0,
        next_cursor: hasMore ? `dense:after:${selected.length}` : null,
        gaps: hasMore
          ? [
              {
                gap_ref: 'dense:result_budget_exhausted',
                branch: 'dense',
                code: 'result_budget_exhausted',
                severity: 'warning',
                message: 'More prepared dense candidates exist outside this result budget.',
                retryable: true,
                resume_token: `dense:after:${selected.length}`,
              },
            ]
          : [],
        limitations: [
          'Dense retrieval covers only current prepared embeddings for the active embedding model.',
        ],
      }),
      exclusions: [],
      error: null,
    }
  }

  /** Rank admitted Units by their nearest active representation in one aggregate query.
   * No lineage, binding or head projection is loaded; callers read only the ordering and
   * the cosine. Without `limit` every admitted Unit with a representation is ranked. */
  async rankAtomicRepresentations(input: {
    tenantId: string
    queryEmbedding: { provider: string; model: string; vector: number[]; dimensions: number }
    admittedUnitIds: string[] | RawBuilder<unknown>
    objectTypes?: readonly string[]
    limit?: number
    signal: AbortSignal
  }): Promise<{ units: Map<string, { rank: number; vector_distance: number }> }> {
    input.signal.throwIfAborted()
    const vector = sql`${`[${input.queryEmbedding.vector.join(',')}]`}::vector(${sql.raw(String(input.queryEmbedding.dimensions))})`
    const rows = await readAtomicUnitRankOnly(this.db, input.tenantId, input.admittedUnitIds, vector,
      input.queryEmbedding, input.objectTypes ?? [], input.limit)
    return { units: new Map(rows.map((row, index) => [row.owner_atomic_unit_id,
      { rank: index + 1, vector_distance: Number(row.distance) }])) }
  }

  /** Count admitted Units with a representation and those reaching the similarity floor. */
  async countAtomicRepresentations(input: {
    tenantId: string
    queryEmbedding: { provider: string; model: string; vector: number[]; dimensions: number }
    admittedUnitIds: string[]
    minimumSimilarity: number
    signal: AbortSignal
  }): Promise<{ indexed: number; similar: number }> {
    input.signal.throwIfAborted()
    const vector = sql`${`[${input.queryEmbedding.vector.join(',')}]`}::vector(${sql.raw(String(input.queryEmbedding.dimensions))})`
    return countAtomicUnitsWithSimilarity(this.db, input.tenantId, input.admittedUnitIds, vector,
      input.queryEmbedding, [], input.minimumSimilarity)
  }

  /**
   * Atomic Unit branch (AU-M05 / C10). Reads only what C9 writes: a current
   * representation chunk whose active binding still carries the owner
   * generation the chunk was rendered for, embedded with the query's model.
   * Every candidate the index yields is then judged against the Unit head, the
   * Unit's validity window, and its source lineage; a rejected candidate is
   * counted as an exclusion rather than silently dropped. An unreadable or empty
   * store is reported as a coverage gap, never as an empty success.
   */
  async atomic(input: {
    request: RetrievalGatewayRequest
    budget: RetrievalBudgetDefinition
    limit: number
    signal: AbortSignal
    /** Internal only: the already admitted complete subject population; never model-supplied. */
    completeUnitIds?: string[]
    /** Internal only: source-authorized unit data from this same gateway read transaction. */
    admittedUnits?: Map<string, AdmittedAtomicRankUnit>
  }): Promise<RetrievalBranchResult> {
    input.signal.throwIfAborted()
    const embeddings = this.embeddings ?? new PreparedEmbeddingService(this.db)
    const queryEmbedding = await embeddings.embedQuery({
      tenantId: input.request.tenant_id,
      query: input.request.query,
      signal: input.signal,
    })
    input.signal.throwIfAborted()
    const vectorLiteral = `[${queryEmbedding.vector.join(',')}]`
    const vector = sql`${vectorLiteral}::vector(${sql.raw(String(queryEmbedding.dimensions))})`
    const objectTypes = uniqueStrings(input.request.object_types ?? [])
    const objectTypeClause = objectTypes.length
      ? sql`AND lineage.object_type IN (${sql.join(objectTypes.map((value) => sql`${value}`))})`
      : sql``
    const overfetch = input.limit * ATOMIC_OVERFETCH_FACTOR + 1
    const completeUnitIds = input.admittedUnits ? [...input.admittedUnits.keys()] : input.completeUnitIds
    let rows: AtomicRepresentationRow[]
    try {
      rows = (
        await collectRepositoryPages(after => readAtomicRepresentationsPage(this.db, input.request.tenant_id, Boolean(input.admittedUnits), vector, queryEmbedding, objectTypeClause, completeUnitIds, overfetch, this.connectorSourceVisibilityPredicate(input.request.tenant_id, 'lineage'), after))
      ).rows
    } catch (error) {
      const state = sqlState(error)
      if (state && ATOMIC_STORE_UNREADABLE_SQLSTATES.has(state)) {
        return atomicUnavailableResult({
          code: RETRIEVAL_ATOMIC_GAP_STORE_UNREADABLE,
          severity: 'error',
          retryable: false,
          message: `The Atomic Unit representation store is not readable by the runtime role (SQLSTATE ${state}); the branch contributed nothing.`,
        })
      }
      throw error
    }
    input.signal.throwIfAborted()
    if (rows.length === 0) {
      return atomicUnavailableResult({
        code: RETRIEVAL_ATOMIC_GAP_INDEX_EMPTY,
        severity: 'warning',
        retryable: true,
        message:
          'No active Atomic Unit representation is indexed for this tenant and embedding model; the branch contributed nothing.',
      })
    }

    const storedUnitIds = uniqueStrings(
      rows.map((row) => (row.owner_kind === 'stored_unit' ? row.owner_atomic_unit_id : null))
    )
    const derivation = !input.admittedUnits && storedUnitIds.length
      ? await this.loadAtomicDerivationLineage(input.request.tenant_id, storedUnitIds)
      : new Map<string, AtomicUnitRetrievalLineageState[]>()
    input.signal.throwIfAborted()

    const hits: RetrievalAtomicBranchHit[] = []
    const exclusions: RetrievalExclusion[] = []
    const seenOwners = new Set<string>()
    const asOf = new Date().toISOString()
    for (const row of rows) {
      const restrictedContact =
        row.lineage_object_type === 'contact' && !row.lineage_contact_ai_visible
      const lineageObjectRef = restrictedContact
        ? 'contact_source:restricted'
        : `object_ref:${row.lineage_object_ref_id}`
      const bindingLineage: AtomicUnitRetrievalLineageState = {
        object_ref: lineageObjectRef,
        source_ref: sourceRef({
          ref: lineageObjectRef,
          kind: 'source',
          objectRef: lineageObjectRef,
          sourceHash: restrictedContact ? null : row.lineage_source_hash,
          version: restrictedContact ? null : String(row.lineage_source_version),
        }),
        visible:
          (row.lineage_source_provider === 'uconnector'
            ? row.lineage_source_visible
            : ['tenant', 'scope'].includes(row.lineage_visibility_scope)) &&
          (row.lineage_object_type !== 'contact' || row.lineage_contact_ai_visible),
        deleted: row.lineage_deleted,
        no_ai_usage: row.lineage_no_ai_usage,
        stale:
          row.owner_source_hash != null &&
          (row.owner_source_hash.toLowerCase() !== row.lineage_source_hash.toLowerCase() ||
            String(row.owner_source_version ?? '') !== String(row.lineage_source_version)),
      }
      const unitId = row.owner_kind === 'stored_unit' ? row.owner_atomic_unit_id : null
      const admitted = unitId ? input.admittedUnits?.get(unitId) : undefined
      const candidate: AtomicUnitRetrievalRepresentationCandidate = {
        binding_ref: `atomic_unit_representation_binding:${row.binding_id}`,
        owner_kind: row.owner_kind,
        owner_key: row.owner_key,
        unit_id: unitId,
        head_key: row.owner_head_key,
        head_version: row.owner_head_version == null ? null : Number(row.owner_head_version),
        head: input.admittedUnits
          ? admitted?.head ? {
              exposure_state: admitted.head.exposureState,
              head_version: admitted.head.headVersion,
              current_unit_id: admitted.unitId,
            } : null
          : row.head_exposure_state == null
            ? null
            : {
                exposure_state: row.head_exposure_state,
                head_version: Number(row.head_version_current),
                current_unit_id: row.head_current_unit_id,
              },
        unit: input.admittedUnits
          ? admitted ? {
              label_key: admitted.labelKey,
              label_schema_version: admitted.labelSchemaVersion,
              valid_from: admitted.validFrom,
              valid_until: admitted.validUntil,
              sensitivity: admitted.sensitivity,
            } : null
          : row.unit_label_key == null
            ? null
            : {
                label_key: row.unit_label_key,
                label_schema_version: Number(row.unit_label_schema_version),
                valid_from: isoOrNull(row.unit_valid_from),
                valid_until: isoOrNull(row.unit_valid_until),
                sensitivity: row.unit_sensitivity ?? 'internal',
              },
        semantic_fingerprint: row.semantic_fingerprint,
        lineage: (input.admittedUnits
          ? (admitted?.sources ?? []).map(source => {
              const objectRef = `object_ref:${source.objectRefId}`
              return {
                object_ref: objectRef,
                source_ref: sourceRef({ ref: objectRef, kind: 'source', objectRef,
                  version: source.sourceVersion, sourceHash: source.sourceHash }),
                visible: true, deleted: false, no_ai_usage: false, stale: false,
              }
            })
          : unitId && derivation.get(unitId)?.length ? derivation.get(unitId)! : []).concat(
          bindingLineage
        ),
      }
      const chunkRef = `rag_chunk:${row.chunk_id}`
      const ownerRef = unitId
        ? `${RETRIEVAL_ATOMIC_CANDIDATE_REF_PREFIX}${unitId}`
        : `atomic_virtual_unit:${row.owner_key}`
      const verdict = evaluateAtomicUnitRetrievalCandidate(candidate, asOf)
      if (!verdict.admitted) {
        exclusions.push({
          exclusion_ref: `atomic:${verdict.code}:${row.binding_id}`,
          candidate_ref: ownerRef,
          branch: 'atomic',
          code: verdict.code,
          disposition: 'excluded',
          message: verdict.message,
          source_refs: candidate.lineage
            .filter((state) => state.source_ref.ref !== 'contact_source:restricted')
            .map((state) => state.source_ref),
        })
        continue
      }
      if (seenOwners.has(ownerRef)) {
        // A second representation (another language) of an already admitted
        // Unit: the Unit stays one candidate; only its corroboration grows.
        const existing = hits.find((hit) => hit.candidate_ref === ownerRef)
        if (existing) {
          const known = new Set(existing.source_refs.map((ref) => ref.ref))
          const chunkSourceRef = sourceRef({
            ref: chunkRef,
            kind: 'chunk',
            objectRef: lineageObjectRef,
            sourceHash: row.chunk_hash,
          })
          if (!known.has(chunkRef)) existing.source_refs.push(chunkSourceRef)
        }
        continue
      }
      seenOwners.add(ownerRef)
      const distance = Number(row.distance)
      const lineageRefs = new Map<string, RetrievalStableSourceRef>()
      for (const state of candidate.lineage) lineageRefs.set(state.source_ref.ref, state.source_ref)
      hits.push({
        candidate_ref: ownerRef,
        object_ref: lineageObjectRef,
        chunk_ref: chunkRef,
        rank: hits.length + 1,
        score: rankingScore(Math.max(0, 1 - distance)),
        source_refs: [
          ...lineageRefs.values(),
          sourceRef({
            ref: chunkRef,
            kind: 'chunk',
            objectRef: lineageObjectRef,
            sourceHash: row.chunk_hash,
          }),
        ],
        limitations: [
          'Atomic Unit similarity is an uncalibrated ranking signal over the Unit representation, not claim confidence.',
        ],
        unit_id: verdict.unit_id,
        label_key: verdict.label_key,
        label_schema_version: verdict.label_schema_version,
        head_key: verdict.head_key,
        head_version: verdict.head_version,
        semantic_fingerprint: row.semantic_fingerprint,
        owner_kind: row.owner_kind,
        representation_revision: {
          owner_generation: row.owner_generation_hash,
          representation_contract: row.representation_contract,
          renderer: row.renderer,
        },
        embedding_revision: {
          provider: row.embedding_provider ?? queryEmbedding.provider,
          model: row.embedding_model ?? queryEmbedding.model,
          runtime: row.embedding_runtime ?? 'unknown',
          dimensions: Number(row.embedding_dimensions ?? queryEmbedding.dimensions),
          index_contract: row.embedding_index_contract ?? RETRIEVAL_ATOMIC_INDEX_CONTRACT,
        },
        embedding_model: row.embedding_model ?? queryEmbedding.model,
        vector_distance: distance,
      })
    }

    const eligibleCount = hits.length
    const selected = completeUnitIds ? hits : hits.slice(0, input.limit)
    const hasMore = !completeUnitIds && (rows.length >= overfetch || hits.length > input.limit)
    const resumeToken = hasMore ? `atomic:after:${rows.length}` : null
    return {
      schema: RETRIEVAL_BRANCH_RESULT_VERSION,
      branch: 'atomic',
      status: hasMore ? 'partial' : 'success',
      hits: selected,
      coverage: coverage({
        status: hasMore ? 'partial' : 'complete',
        examined_count: rows.length,
        eligible_count: eligibleCount,
        returned_count: selected.length,
        remaining_estimate: hasMore ? null : 0,
        next_cursor: resumeToken,
        gaps: hasMore
          ? [
              {
                gap_ref: 'atomic:result_budget_exhausted',
                branch: 'atomic',
                code: 'result_budget_exhausted',
                severity: 'warning',
                message: 'More Atomic Unit representations exist outside this result budget.',
                retryable: true,
                resume_token: resumeToken,
              },
            ]
          : [],
        limitations: [
          `Atomic Unit retrieval covers only active representation bindings (${RETRIEVAL_ATOMIC_INDEX_CONTRACT}) embedded with the active embedding model.`,
        ],
      }),
      exclusions,
      error: null,
    }
  }

  private async loadAtomicDerivationLineage(
    tenantId: string,
    unitIds: string[]
  ): Promise<Map<string, AtomicUnitRetrievalLineageState[]>> {
    const rows = (
      await collectRepositoryPages(after => readAtomicDerivationLineagePage(this.db, tenantId, unitIds, this.connectorSourceVisibilityPredicate(tenantId, 'source'), after))
    ).rows
    const byUnit = new Map<string, AtomicUnitRetrievalLineageState[]>()
    for (const row of rows) {
      const restrictedContact = row.object_type === 'contact' && !row.contact_ai_visible
      const objectRef = restrictedContact
        ? 'contact_source:restricted'
        : `object_ref:${row.source_object_ref_id}`
      const sourceHash = restrictedContact ? null : row.source_hash.toLowerCase()
      const states = byUnit.get(row.unit_id) ?? []
      states.push({
        object_ref: objectRef,
        source_ref: sourceRef({
          ref: objectRef,
          kind: 'source',
          objectRef,
          sourceHash,
          version: restrictedContact ? null : row.source_version,
        }),
        visible:
          (row.source_provider === 'uconnector'
            ? row.source_visible
            : ['tenant', 'scope'].includes(row.visibility_scope)) &&
          (row.object_type !== 'contact' || row.contact_ai_visible),
        deleted: row.deleted,
        no_ai_usage: row.no_ai_usage,
        stale:
          String(row.current_version) !== row.source_version ||
          row.current_hash.toLowerCase() !== sourceHash,
      })
      byUnit.set(row.unit_id, states)
    }
    return byUnit
  }

  async graph(input: {
    request: RetrievalGatewayRequest
    budget: RetrievalBudgetDefinition
    limit: number
    seedObjectRefs: string[]
    signal: AbortSignal
  }): Promise<RetrievalBranchResult> {
    input.signal.throwIfAborted()
    const seedIds = uniqueStrings(
      input.seedObjectRefs.map((value) => value.replace(/^object_ref:/, '')).filter(Boolean)
    )
    if (seedIds.length === 0) {
      return {
        schema: RETRIEVAL_BRANCH_RESULT_VERSION,
        branch: 'graph',
        status: 'partial',
        hits: [],
        coverage: coverage({
          status: 'unavailable',
          gaps: [
            {
              gap_ref: 'graph:no_accepted_seed',
              branch: 'graph',
              code: 'no_accepted_seed',
              severity: 'warning',
              message: 'Graph expansion requires at least one source-backed retrieval seed.',
              retryable: false,
              resume_token: null,
            },
          ],
        }),
        exclusions: [],
        error: null,
      }
    }
    const rows = await this.db
      .selectFrom('object_relationship as relation')
      .innerJoin('object_ref as source', (join) =>
        join
          .onRef('source.tenant_id', '=', 'relation.tenant_id')
          .onRef('source.id', '=', 'relation.source_object_ref_id')
      )
      .innerJoin('object_ref as target', (join) =>
        join
          .onRef('target.tenant_id', '=', 'relation.tenant_id')
          .onRef('target.id', '=', 'relation.target_object_ref_id')
      )
      .select([
        'relation.id',
        'relation.source_object_ref_id',
        'relation.target_object_ref_id',
        'relation.relationship_type',
        'relation.source_method',
        'relation.confidence_score',
        'source.source_hash as source_hash',
        'source.object_type as source_object_type',
        'target.source_hash as target_hash',
        'target.object_type as target_object_type',
      ])
      .where('relation.tenant_id', '=', input.request.tenant_id)
      .where('relation.is_active', '=', true)
      .where((eb) =>
        eb.or([
          eb('relation.source_object_ref_id', 'in', seedIds),
          eb('relation.target_object_ref_id', 'in', seedIds),
        ])
      )
      .where('source.deleted_at', 'is', null)
      .where('source.no_ai_usage', '=', false)
      .where(this.connectorSourceVisibilityPredicate(input.request.tenant_id, 'source'))
      .where('target.deleted_at', 'is', null)
      .where('target.no_ai_usage', '=', false)
      .where(this.connectorSourceVisibilityPredicate(input.request.tenant_id, 'target'))
      .orderBy('relation.confidence_score', 'desc')
      .orderBy('relation.id', 'asc')
      .limit(input.limit + 1)
      .execute()
    input.signal.throwIfAborted()
    const allowedTypes = new Set(input.request.object_types ?? [])
    const hasMore = rows.length > input.limit
    const selected = rows.slice(0, input.limit)
    const hits: RetrievalAcceptedGraphBranchHit[] = []
    for (const row of selected) {
      const sourceWasSeed = seedIds.includes(row.source_object_ref_id)
      const candidateId = sourceWasSeed ? row.target_object_ref_id : row.source_object_ref_id
      const candidateType = sourceWasSeed ? row.target_object_type : row.source_object_type
      const candidateHash = sourceWasSeed ? row.target_hash : row.source_hash
      if (allowedTypes.size && !allowedTypes.has(candidateType)) continue
      const objectRef = `object_ref:${candidateId}`
      hits.push({
        candidate_ref: objectRef,
        object_ref: objectRef,
        chunk_ref: null,
        rank: hits.length + 1,
        score: rankingScore(
          Number(row.confidence_score ?? 75) > 1
            ? Number(row.confidence_score ?? 75) / 100
            : Number(row.confidence_score ?? 0.75)
        ),
        source_refs: [
          sourceRef({ ref: `object_relationship:${row.id}`, kind: 'graph_edge' }),
          sourceRef({
            ref: objectRef,
            kind: 'object',
            objectRef,
            sourceHash: candidateHash,
          }),
        ],
        limitations: [
          'Canonical graph expansion supports discovery but does not independently prove a user-facing claim.',
        ],
        edge_status: 'accepted',
        edge_refs: [`object_relationship:${row.id}`],
        expansion_reason: `${row.relationship_type}:${row.source_method}`,
      })
    }
    return {
      schema: RETRIEVAL_BRANCH_RESULT_VERSION,
      branch: 'graph',
      status: hasMore ? 'partial' : 'success',
      hits,
      coverage: coverage({
        status: hasMore ? 'partial' : 'complete',
        examined_count: selected.length,
        eligible_count: hits.length,
        returned_count: hits.length,
        remaining_estimate: hasMore ? null : 0,
        next_cursor: hasMore ? `graph:after:${selected.length}` : null,
        limitations: [
          'Only active canonical relationships were expanded; unreviewed relation candidates were excluded.',
        ],
      }),
      exclusions: [],
      error: null,
    }
  }

  private async sparsePreparedObjects(input: {
    request: RetrievalGatewayRequest
    budget: RetrievalBudgetDefinition
    limit: number
    signal: AbortSignal
  }): Promise<RetrievalBranchResult> {
    const query = normalizedTerms(input.request).join(' ')
    const objectTypes = uniqueStrings(input.request.object_types ?? [])
    let builder = this.db
      .selectFrom('rag_chunk as chunk')
      .innerJoin('object_ref as object_ref', (join) =>
        join
          .onRef('object_ref.tenant_id', '=', 'chunk.tenant_id')
          .onRef('object_ref.id', '=', 'chunk.object_ref_id')
          .onRef('object_ref.source_hash', '=', 'chunk.source_hash')
      )
      .select([
        'object_ref.id as object_ref_id',
        'object_ref.object_type',
        'object_ref.source_hash',
        'chunk.id as chunk_id',
        'chunk.chunk_hash',
        sql<number>`ts_rank_cd(chunk.sparse_doc, websearch_to_tsquery('simple', ${query}))`.as(
          'rank'
        ),
      ])
      .where('chunk.tenant_id', '=', input.request.tenant_id)
      .where('chunk.is_current', '=', true)
      .where('object_ref.deleted_at', 'is', null)
      .where('object_ref.no_ai_usage', '=', false)
      .where(this.connectorSourceVisibilityPredicate(input.request.tenant_id))
      .where(sql<boolean>`chunk.sparse_doc @@ websearch_to_tsquery('simple', ${query})`)
      .orderBy('rank', 'desc')
      .orderBy('chunk.id', 'asc')
      .limit(input.limit + 1)
    if (objectTypes.length) builder = builder.where('object_ref.object_type', 'in', objectTypes)
    const rows = (await builder.execute()) as GenericSparseRow[]
    input.signal.throwIfAborted()
    const hasMore = rows.length > input.limit
    const selected = rows.slice(0, input.limit)
    const hits: RetrievalSparseBranchHit[] = selected.map((row, index) => {
      const objectRef = `object_ref:${row.object_ref_id}`
      return {
        candidate_ref: objectRef,
        object_ref: objectRef,
        chunk_ref: `rag_chunk:${row.chunk_id}`,
        rank: index + 1,
        score: rankingScore(Number(row.rank)),
        source_refs: [
          sourceRef({
            ref: objectRef,
            kind: 'object',
            objectRef,
            sourceHash: row.source_hash,
          }),
          sourceRef({
            ref: `rag_chunk:${row.chunk_id}`,
            kind: 'chunk',
            objectRef,
            sourceHash: row.chunk_hash,
          }),
        ],
        limitations: ['Sparse rank is an uncalibrated ranking signal, not claim confidence.'],
        matched_terms: normalizedTerms(input.request),
        exact_identifier_match: false,
      }
    })
    return {
      schema: RETRIEVAL_BRANCH_RESULT_VERSION,
      branch: 'sparse',
      status: hasMore ? 'partial' : 'success',
      hits,
      coverage: coverage({
        status: hasMore ? 'partial' : 'complete',
        examined_count: selected.length,
        eligible_count: selected.length,
        returned_count: hits.length,
        remaining_estimate: hasMore ? null : 0,
        next_cursor: hasMore ? `sparse:after:${selected.length}` : null,
      }),
      exclusions: [],
      error: null,
    }
  }
}

export class RetrievalGatewayService {
  constructor(
    private readonly branches: RetrievalGatewayBranchProvider = new PreparedRetrievalBranchProvider(),
    private readonly fusion: RetrievalFusionService = new RetrievalFusionService()
  ) {}

  async retrieve(
    request: RetrievalGatewayRequest,
    options: RetrievalGatewayRetrieveOptions = {}
  ): Promise<RetrievalGatewayResult> {
    if (request.schema !== RETRIEVAL_GATEWAY_REQUEST_VERSION) {
      throw new Error('RETRIEVAL_GATEWAY_SCHEMA_UNSUPPORTED')
    }
    if (!request.tenant_id || !request.capability_id || !request.profile_id) {
      throw new Error('RETRIEVAL_GATEWAY_SCOPE_REQUIRED')
    }
    if (!request.query.trim()) throw new Error('RETRIEVAL_GATEWAY_QUERY_REQUIRED')
    const started = Date.now()
    const budget = getRetrievalBudgetProfile(request.budget_profile)
    if (!options.atomic?.admitted || budget.branch_timeout_ms.atomic <= 0) {
      // Withheld: the run must be indistinguishable from a pre-C10 run, so the
      // branch leaves the requested set instead of reporting itself as missing.
      budget.branches = budget.branches.filter((branch) => branch !== 'atomic')
    }
    const resultLimit = constrainRetrievalResultLimit(request.budget_profile, request.limit)
    const totalTimeout = AbortSignal.timeout(budget.total_timeout_ms)
    const totalSignal = options.signal
      ? AbortSignal.any([options.signal, totalTimeout])
      : totalTimeout
    const initialBranches = budget.branches.filter((branch) => branch !== 'graph')
    const initialResults = await Promise.all(
      initialBranches.map((branch) =>
        this.executeBranch(branch, request, budget, resultLimit, totalSignal, totalTimeout, [])
      )
    )
    const seedObjectRefs = uniqueStrings(
      initialResults.flatMap((result) => result.hits.map((hit) => hit.object_ref))
    )
    const graphResult = budget.branches.includes('graph')
      ? await this.executeBranch(
          'graph',
          request,
          budget,
          resultLimit,
          totalSignal,
          totalTimeout,
          seedObjectRefs
        )
      : null
    const branchResults = [...initialResults, ...(graphResult ? [graphResult] : [])]
    const fused = this.fusion.fuse({
      schema: RETRIEVAL_FUSION_INPUT_VERSION,
      requested_branches: budget.branches,
      branch_results: branchResults,
      limit: resultLimit,
      // `atomic` shares the sparse weight: a direct Unit hit is as strong a
      // ranking signal as an exact-term match, and no measurement yet justifies
      // ranking it above or below one.
      branch_weights: { sparse: 1.2, dense: 1, graph: 0.8, atomic: 1.2 },
    })
    const duration = Date.now() - started
    const timedOut = totalTimeout.aborted
    const cancelled = Boolean(options.signal?.aborted && !timedOut)
    const evidencePacks: RetrievalEvidencePack[] = fused.results.map((candidate) => ({
      candidate_ref: candidate.candidate_ref,
      object_ref: candidate.object_ref,
      source_refs: candidate.source_refs,
      allowed_use: 'candidate_selection',
      trust_state: 'prepared_tenant_source',
      freshness_state: 'current',
      contradiction_state: 'not_evaluated',
      limitations: candidate.limitations,
    }))
    return {
      schema: RETRIEVAL_GATEWAY_RESULT_VERSION,
      status: cancelled ? 'cancelled' : timedOut ? 'timed_out' : fused.status,
      request: {
        capability_id: request.capability_id,
        profile_id: request.profile_id,
        mode: request.mode,
        source_scope: request.source_scope,
        budget_profile: request.budget_profile,
        noise_policy: request.noise_policy,
      },
      execution: {
        requested_branches: budget.branches,
        completed_branches: fused.coverage.completed_branches,
        duration_ms: duration,
        budget_ms: budget.total_timeout_ms,
        budget_exhausted: timedOut || duration >= budget.total_timeout_ms,
        background_continuation_allowed: budget.background_continuation,
        raw_body_scan_executed: false,
        provider_payloads_included: false,
        scores_are_calibrated_confidence: false,
      },
      fusion: fused,
      evidence_packs: evidencePacks,
      coverage_gaps: fused.coverage.gaps,
      exclusions: fused.exclusions,
      limitations: uniqueStrings([
        ...fused.limitations,
        'Retrieval scores are ranking-only until profile-specific calibration gates pass.',
        'Raw bodies and provider payloads are never included in Retrieval Gateway results.',
      ]),
    }
  }

  private async executeBranch(
    branch: RetrievalBranchKind,
    request: RetrievalGatewayRequest,
    budget: RetrievalBudgetDefinition,
    limit: number,
    totalSignal: AbortSignal,
    totalTimeout: AbortSignal,
    seedObjectRefs: string[]
  ): Promise<RetrievalBranchResult> {
    if (totalSignal.aborted) {
      return failureResult(branch, abortKind(totalSignal, totalTimeout), totalSignal.reason)
    }
    const branchTimeout = AbortSignal.timeout(budget.branch_timeout_ms[branch])
    const signal = AbortSignal.any([totalSignal, branchTimeout])
    try {
      if (branch === 'sparse') {
        return await this.branches.sparse({ request, budget, limit, signal })
      }
      if (branch === 'dense') {
        return await this.branches.dense({ request, budget, limit, signal })
      }
      if (branch === 'atomic') {
        return await this.branches.atomic({ request, budget, limit, signal })
      }
      return await this.branches.graph({ request, budget, limit, seedObjectRefs, signal })
    } catch (error) {
      if (signal.aborted) return failureResult(branch, abortKind(signal, totalTimeout), error)
      return failureResult(branch, 'failed', error)
    }
  }
}

async function collectRepositoryPages<Row>(read: (after: string | null) => Promise<{ rows: Row[]; next: string | null }>) {
  const rows: Row[] = []
  let after: string | null = null
  do {
    const page = await read(after)
    rows.push(...page.rows)
    after = page.next
  } while (after)
  return { rows }
}
