import * as emailMessageRepository from '../db/repositories/emailMessage'
import { proactiveKnowledgeRecordVisibility } from './ProactivePrivacy'
import { getDatabaseTenantContext } from './DatabaseTenantContext'
import { createHash, randomUUID } from 'crypto'
import { sql, type Kysely, type RawBuilder } from 'kysely'
import { getDatabase, type Database } from '../config/database'
import { getEvidenceResearchStatementTimeoutMs } from '../config/searchTimeouts'
import { getKnowledgeEmbeddingService } from './KnowledgeEmbeddingService'
import { env } from '../config/env'
import { PreparedRetrievalBranchProvider } from './retrieval/RetrievalGatewayService'
import { RETRIEVAL_GATEWAY_REQUEST_VERSION } from './retrieval/RetrievalGatewayContracts'
import { getRetrievalBudgetProfile } from './retrieval/RetrievalBudgetProfiles'
import { MAIL_KNOWLEDGE_ENTITY_TYPES, knowledgeCalendarSourcesSql, tenantVisibleKnowledgeRecordSql } from './KnowledgeMailScope'
import {
  mailAttachmentAssetAccessPredicate,
  resolvePreparedObjectMailboxAccess,
  type PreparedObjectMailboxAccess,
} from './prepared-metadata/PreparedObjectReadService'

export interface HistoricalRecordDisclosureSnapshot {
  record_ref: string; record_revision: string; graph_revision: string;
  updated_at: string | null; source_refs: string[]; field_hashes: Record<string, string>;
}

export interface RetrievalEntityFilter {
  entityType: string
  entityId: string
}

export interface KnowledgeRetrievalInput {
  tenantId: string
  userId?: string | null
  query: string
  entityFilters?: RetrievalEntityFilter[]
  recordTypes?: string[]
  language?: string | null
  maxResults?: number
  consumerType?: 'chat' | 'ai_employee' | 'semantic_search' | 'workflow' | 'builder_preview'
  consumerId?: string | null
  embeddingTier?: 'primary' | 'detail' | 'both'
  /** Request-local numeric diagnostics; never persisted as knowledge or used for authority. */
  stageTimingsMs?: Record<string, number>
}

export interface KnowledgeRetrievalCandidate {
  knowledgeRecordId: string
  recordType: string
  title: string | null
  summaryShort: string | null
  summaryLong: string | null
  statusText: string | null
  language: string | null
  importanceScore: number | null
  lexicalScore: number
  vectorScore: number
  fusedScore: number
  source: 'canonical' | 'legacy_fragment'
  metadata: Record<string, unknown>
}

export interface KnowledgeRetrievalResult {
  traceId: string
  results: KnowledgeRetrievalCandidate[]
  coverage: Record<string, unknown>
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

function asNumber(value: unknown): number {
  const numeric = Number(value)
  return Number.isFinite(numeric) ? numeric : 0
}

/** A bounded historical read failed; no search result or absence conclusion was established. */
export class KnowledgeHistoricalReadTimeoutError extends Error {
  constructor(readonly timeoutMs: number) {
    super('Historical knowledge search exceeded its database statement deadline.')
    this.name = 'KnowledgeHistoricalReadTimeoutError'
  }
}

export class KnowledgeRetrievalService {
  private readonly db: Kysely<Database>

  constructor(db?: Kysely<Database>) {
    this.db = db ?? getDatabase()
  }

  /** One authority for both the historical read and its durable disclosure proof. */

  /** Exact historical disclosure, not an original-body read. No ranking, provider or registration. */
  async readHistoricalRecordDisclosureSnapshot(input: {
    tenantId: string; userId: string; recordId: string
  }): Promise<{
    record_ref: string; record_revision: string; graph_revision: string;
    updated_at: string | null; source_refs: string[];
    field_hashes: Record<string, string>;
  } | null> {
    const { sourceUuid, sourceAllowed, sourceReferences, recordVisible } = emailMessageRepository.historicalDisclosureAuthority(input)
    const result = await sql<{
      record: Record<string, unknown>; record_revision: string; graph_revision: string;
      updated_at: string | null; source_refs: string[];
    }>`
      WITH r AS MATERIALIZED (
        SELECT r.* FROM ai_knowledge_record r
        WHERE r.tenant_id = ${input.tenantId}::uuid AND r.id = ${input.recordId}::uuid
          AND r.is_current = true AND r.invalidated_at IS NULL AND ${recordVisible}
          AND NOT EXISTS (SELECT 1 FROM (${sourceReferences}) sources
            WHERE NOT coalesce((${sourceAllowed}), false))
      ) ${emailMessageRepository.historicalDisclosureProjection(input)}
    `.execute(this.db)
    const row = result.rows[0]
    if (!row || !row.record_revision || !row.graph_revision || !Array.isArray(row.source_refs)) return null
    const fields: Record<string, unknown> = { title: row.record.title, summary_short: row.record.summary_short,
      summary_long: row.record.summary_long, status_text: row.record.status_text }
    return { record_ref: `knowledge_record:${input.recordId}`, record_revision: row.record_revision,
      graph_revision: row.graph_revision, updated_at: row.updated_at, source_refs: row.source_refs,
      field_hashes: Object.fromEntries(Object.entries(fields).map(([key, value]) => [key, sha256(JSON.stringify(value ?? null))])) }
  }

  /** Fresh exact-record batch; no result or authority is retained beyond this statement. */
  async readHistoricalRecordDisclosureSnapshots(input: {
    tenantId: string; userId: string; recordIds: string[]
  }): Promise<Map<string, HistoricalRecordDisclosureSnapshot>> {
    const ids = [...new Set(input.recordIds.map(id => id.toLowerCase()))]
    if (!ids.length) return new Map()
    const {sourceAllowed, sourceReferences, recordVisible} = emailMessageRepository.historicalDisclosureAuthority(input)
    const result = await sql<{
      record: Record<string, unknown>; record_revision: string; graph_revision: string;
      updated_at: string | null; source_refs: string[];
    }>`WITH selected_records AS MATERIALIZED (
      SELECT r.* FROM ai_knowledge_record r
      WHERE r.tenant_id = ${input.tenantId}::uuid AND r.id = ANY(${ids}::uuid[])
        AND r.is_current = true AND r.invalidated_at IS NULL AND ${recordVisible}
    ), policy_graph AS MATERIALIZED (
      SELECT r.id AS record_id, r.tenant_id, sources.* FROM selected_records r
      CROSS JOIN LATERAL (${sourceReferences}) sources
    ), source_policies AS MATERIALIZED (
      -- sourceAllowed depends only on this tenant/source identity and the fixed actor.
      -- Evaluate every distinct identity once, retaining all original references per record.
      SELECT sources.*, (${sourceAllowed}) AS allowed
      FROM (SELECT DISTINCT tenant_id, entity_type, entity_id FROM policy_graph) sources
      CROSS JOIN LATERAL (SELECT sources.tenant_id) r
    ), r AS MATERIALIZED (
      SELECT r.* FROM selected_records r
      WHERE NOT EXISTS (
        SELECT 1 FROM policy_graph sources LEFT JOIN source_policies policy
          ON policy.tenant_id IS NOT DISTINCT FROM sources.tenant_id
          AND policy.entity_type IS NOT DISTINCT FROM sources.entity_type
          AND policy.entity_id IS NOT DISTINCT FROM sources.entity_id
        WHERE sources.record_id = r.id AND NOT coalesce(policy.allowed, false)
      )
    ) ${emailMessageRepository.historicalDisclosureProjection(input, true)}`.execute(this.db)
    const snapshots = new Map<string, HistoricalRecordDisclosureSnapshot>()
    for (const row of result.rows) {
      if (typeof row.record?.id !== 'string' || !ids.includes(row.record.id) ||
          !row.record_revision || !row.graph_revision || !Array.isArray(row.source_refs)) continue
      const ref = `knowledge_record:${row.record.id}`
      const fields = {title: row.record.title, summary_short: row.record.summary_short,
        summary_long: row.record.summary_long, status_text: row.record.status_text}
      snapshots.set(ref, {record_ref: ref, record_revision: row.record_revision, graph_revision: row.graph_revision,
        updated_at: row.updated_at, source_refs: row.source_refs,
        field_hashes: Object.fromEntries(Object.entries(fields).map(([key, value]) => [key, sha256(JSON.stringify(value ?? null))]))})
    }
    return snapshots
  }

  /** Historical records are evidence as of generated_at, never fresh knowledge. No embedding call. */
  async searchHistorical(input: {
    tenantId: string
    userId: string
    query: string
    subject?: { entityType: string; entityId: string }
    offset?: number
    limit?: number
    signal?: AbortSignal
  }): Promise<{ records: Array<Record<string, unknown>>; total: number; revision: string; disclosureReceipts?: Array<Record<string, unknown>>;
    termReduction?: { retained: string[]; omitted: string[] } }> {
    input.signal?.throwIfAborted()
    const statementTimeoutMs = getEvidenceResearchStatementTimeoutMs()
    const { rows, termReduction } = await this.db.transaction().execute(async trx => {
      // All statements use this connection: no pool acquisition inside the transaction.
      // PostgreSQL cancels the actual query, rather than racing an unbounded SQL promise.
      input.signal?.throwIfAborted()
      await sql`select set_config('statement_timeout', ${String(statementTimeoutMs)}, true)`.execute(trx)
      input.signal?.throwIfAborted()
      try {
        let termReduction: { retained: string[]; omitted: string[] } | undefined
        if (!input.subject) {
          // Tenant/RLS-local planning statistics only, never source evidence or authority.
          // The main query still applies every record/source disclosure check unchanged.
          const frequencies = await sql<{ lexeme: string; common: boolean }>`
            WITH search_term_lexemes AS MATERIALIZED (
              SELECT term.lexeme FROM unnest(to_tsvector('simple', ${input.query})) term
            ), term_document_frequency AS MATERIALIZED (
              SELECT term.lexeme, (SELECT count(*) FROM ai_knowledge_record r
                WHERE r.tenant_id = ${input.tenantId}::uuid AND r.is_current = true AND r.invalidated_at IS NULL
                  AND ${knowledgeCalendarSourcesSql('r', input.tenantId, input.userId)}
                  AND r.historical_search_vector @@ to_tsquery('simple', quote_literal(term.lexeme))) AS documents
              FROM search_term_lexemes term WHERE (SELECT count(*) FROM search_term_lexemes) > 1
            ), corpus AS MATERIALIZED (
              -- Once N reaches max(term frequency) / 5%, no term can be common.
              -- Count only that many rows; this changes no classification or search limit.
              SELECT count(*) AS documents FROM (
                SELECT 1 FROM ai_knowledge_record r
                WHERE r.tenant_id = ${input.tenantId}::uuid AND r.is_current = true AND r.invalidated_at IS NULL
                  AND ${knowledgeCalendarSourcesSql('r', input.tenantId, input.userId)}
                LIMIT (SELECT ceil(coalesce(max(documents), 0) / 0.05)::bigint FROM term_document_frequency)
              ) sufficient_corpus
            )
            SELECT term.lexeme, term.documents > corpus.documents * 0.05 AS common
            FROM term_document_frequency term CROSS JOIN corpus
            ORDER BY term.lexeme
          `.execute(trx)
          input.signal?.throwIfAborted()
          const retained = frequencies.rows.filter(term => !term.common).map(term => term.lexeme)
          const omitted = frequencies.rows.filter(term => term.common).map(term => term.lexeme)
          // Never empty a query. In particular the omitted-terms continuation can search an
          // all-common group unchanged, keeping common-only original matches reachable.
          if (retained.length && omitted.length) {
            termReduction = { retained, omitted }
          }
        }
        const result = await emailMessageRepository.executeHistoricalKnowledge({ tenantId: input.tenantId, trx }, input, termReduction?.retained)
        input.signal?.throwIfAborted()
        return { rows: result, termReduction }
      } catch (error) {
        // Canonical cancellation wins over a coincident database timeout or late completion.
        input.signal?.throwIfAborted()
        if (error instanceof Error && 'code' in error && error.code === '57014' &&
          error.message.includes('statement timeout')) {
          throw new KnowledgeHistoricalReadTimeoutError(statementTimeoutMs)
        }
        throw error
      }
    })
    input.signal?.throwIfAborted()
    return {
      records: rows.rows.map(row => this.attributeHistoricalExcerpts(row.record, row.source_messages)),
      disclosureReceipts: rows.rows.map(row => row.disclosure_receipt),
      total: Number(rows.rows[0]?.total ?? 0), revision: rows.rows[0]?.revision ?? 'empty',
      ...(termReduction ? { termReduction } : {}),
    }
  }

  /** Exact stored-text association only: a missing or ambiguous source never becomes a speaker. */
  private attributeHistoricalExcerpts(
    record: Record<string, unknown>, messages: Array<Record<string, unknown>>
  ): Record<string, unknown> {
    // Evidence linkage grants a source pointer, never speaker or quote attribution. Only expose
    // explicit message references whose metadata came through the same live authorized read.
    const mailIds = new Set<string>()
    if (record.primary_entity_type === 'email_message' && typeof record.primary_entity_id === 'string') {
      mailIds.add(record.primary_entity_id)
    }
    for (const evidence of Array.isArray(record.evidence) ? record.evidence : []) {
      if (evidence.source_entity_type === 'email_message' && typeof evidence.source_entity_id === 'string') {
        mailIds.add(evidence.source_entity_id)
      }
    }
    for (const link of Array.isArray(record.links) ? record.links : []) {
      if (link.entity_type === 'email_message' && typeof link.entity_id === 'string') mailIds.add(link.entity_id)
    }
    const mailReferences = messages.filter(message => typeof message.id === 'string' && mailIds.has(message.id))
      .map(message => ({ source_ref: `email_message:${message.id}`,
        sent_at: message.sent_at ?? null, subject: message.subject ?? null }))
    if (mailReferences.length) record = { ...record, source_mail_references: mailReferences }
    const headers = (message: Record<string, unknown>) => ({
      source_ref: `email_message:${message.id}`,
      sent_at: message.sent_at ?? null,
      from: message.from_addr ?? (message.from_email_norm || message.from_name
        ? { email: message.from_email_norm ?? null, name: message.from_name ?? null } : null),
      to: Array.isArray(message.to_addrs) && message.to_addrs.length > 0 ? message.to_addrs
        : Array.isArray(message.to_emails_norm) && message.to_emails_norm.length > 0 ? message.to_emails_norm : null,
    })
    const marker = '\nRelevant excerpts: '
    const long = typeof record.summary_long === 'string' ? record.summary_long : ''
    if (record.record_type !== 'thread_summary' || !long.startsWith('Thread subject: ') || !long.includes(marker)) {
      const primary = messages.find(message => record.primary_entity_type === 'email_message' && record.primary_entity_id === message.id)
      return primary ? { ...record, source_message: headers(primary) } : record
    }
    const excerpts = long.slice(long.indexOf(marker) + marker.length).split('\n---\n')
    return { ...record, excerpt_openings: excerpts.map(excerpt => {
      const text = excerpt.trim().split(/\r?\n\s*\r?\n/, 1)[0] ?? ''
      // Snippets are required: older deterministic records retained them when body text was absent.
      // Compare exact opening text, never names, pronouns, lexical scores or excerpt positions.
      const matches = text ? messages.filter(message => ['body_clean_text', 'body_text', 'snippet'].some(field =>
        typeof message[field] === 'string' && message[field].trim().startsWith(text))) : []
      return { text, ...(matches.length === 1 ? headers(matches[0]!) : { source_ref: null, from: null, to: null, sent_at: null }),
        attribution: matches.length === 1 ? 'unique_stored_message_prefix' : matches.length > 1 ? 'ambiguous' : 'unknown' }
    }) }
  }

  async retrieve(input: KnowledgeRetrievalInput): Promise<KnowledgeRetrievalResult> {
    const measure = async <T>(stage: string, work: () => Promise<T>): Promise<T> => {
      if (!input.stageTimingsMs) return work()
      const start = performance.now()
      try { return await work() }
      finally { input.stageTimingsMs[stage] = Number((performance.now() - start).toFixed(3)) }
    }
    const maxResults = Math.min(Math.max(input.maxResults ?? 8, 1), 20)
    // Semantic search is personal, unlike the tenant-wide knowledge feed. Resolve the
    // same mailbox authority as document reads; never infer ownership from a record.
    const mailboxAccess = await measure('mailbox', async () =>
      input.consumerType === 'semantic_search' && input.userId
        ? resolvePreparedObjectMailboxAccess(this.db, { use: 'reading', tenantId: input.tenantId, userId: input.userId })
        : undefined)
    const lexical = await measure('lexical', () => this.runLexicalRetrieval(input, maxResults * 2, mailboxAccess))
    const vector = await measure('vector', () => this.runVectorRetrieval(input, maxResults * 2, mailboxAccess))

    const fused = new Map<string, KnowledgeRetrievalCandidate>()

    for (const row of [...lexical, ...vector]) {
      const existing = fused.get(row.knowledgeRecordId)
      if (!existing || row.fusedScore > existing.fusedScore) {
        fused.set(row.knowledgeRecordId, row)
      } else {
        existing.lexicalScore = Math.max(existing.lexicalScore, row.lexicalScore)
        existing.vectorScore = Math.max(existing.vectorScore, row.vectorScore)
        existing.fusedScore = Math.max(existing.fusedScore, row.fusedScore)
      }
    }

    const results = Array.from(fused.values())
      .sort((a, b) => b.fusedScore - a.fusedScore)
      .slice(0, maxResults)

    const traceId = await measure('trace', () => this.persistTrace(input, lexical, vector, results))
    return { traceId, results, coverage: {
      included: results.length, available_candidates: fused.size, omitted_candidates: fused.size - results.length,
      total_matches: null, complete: false,
      branch_candidate_counts: { lexical: lexical.length, vector: vector.length },
      requested_count: input.maxResults ?? null, effective_count: maxResults,
      limitation: 'Ranked retrieval candidate counts are not a total of all relevant knowledge; upstream branch and final selection limits apply. Zero results do not prove absence.',
      read_path: 'For all authorized stored summaries use workspace_read domain=knowledge read_mode=historical_search with the same literal query/subject scope and follow page next. Current assertions use read_mode=search with page next. These are complete source-read paths, not a continuation of vector ranking.',
    } }
  }

  /** Personal asset digests use the existing document authority, never tenant-wide mail access.
   * primaryAssetId is the UUID of the source already equated to r's type+text identity by Dense;
   * it permits an indexed UUID lookup without changing any asset/mailbox/evidence checks.
   */
  private recordReadPredicate(input: KnowledgeRetrievalInput, access?: PreparedObjectMailboxAccess,
    primaryAssetId?: RawBuilder<unknown>) {
    const actor = input.userId ?? getDatabaseTenantContext()?.userId
    const privateSourceVisible = proactiveKnowledgeRecordVisibility('r', actor)
    const tenantWide = sql<boolean>`${tenantVisibleKnowledgeRecordSql('r', input.tenantId, actor)} AND ${privateSourceVisible}`
    if (input.consumerType !== 'semantic_search' || !input.userId || !access ||
        access.tenantId !== input.tenantId || access.mailboxOwnerUserId !== input.userId.toLowerCase()) return tenantWide
    return sql<boolean>`${privateSourceVisible} AND CASE WHEN r.record_type = 'asset_digest' AND r.primary_entity_type = 'asset'
      THEN EXISTS (
        SELECT 1 FROM public.assets personal_asset
        WHERE personal_asset.tenant_id = r.tenant_id
          AND ${primaryAssetId ? sql`personal_asset.id = ${primaryAssetId}` : sql`personal_asset.id::text = r.primary_entity_id`}
          AND personal_asset.deleted_at IS NULL AND personal_asset.status <> 'deleted'
          AND personal_asset.no_ai_usage = FALSE
          AND NOT EXISTS (SELECT 1 FROM public.object_ref policy
            WHERE policy.tenant_id = personal_asset.tenant_id AND policy.object_type = 'asset'
              AND policy.object_id = personal_asset.id
              AND (policy.no_ai_usage = TRUE OR policy.deleted_at IS NOT NULL))
          AND ${mailAttachmentAssetAccessPredicate({ tenantId: 'personal_asset.tenant_id', assetId: 'personal_asset.id' }, access)}
          -- Old mixed-source summaries cannot inherit authority from just their primary asset.
          AND NOT EXISTS (SELECT 1 FROM ai_knowledge_evidence evidence
            WHERE evidence.tenant_id = r.tenant_id AND evidence.knowledge_record_id = r.id
              AND (evidence.source_entity_type IS DISTINCT FROM 'asset'
                OR evidence.source_entity_id IS DISTINCT FROM r.primary_entity_id))
          AND NOT EXISTS (SELECT 1 FROM ai_knowledge_link link
            WHERE link.tenant_id = r.tenant_id AND link.knowledge_record_id = r.id
              AND (link.entity_type IS DISTINCT FROM 'asset'
                OR link.entity_id IS DISTINCT FROM r.primary_entity_id))
      ) ELSE ${tenantWide} END`
  }

  private async runLexicalRetrieval(
    input: KnowledgeRetrievalInput,
    limit: number,
    mailboxAccess?: PreparedObjectMailboxAccess
  ): Promise<KnowledgeRetrievalCandidate[]> {
    const entityFilter = input.entityFilters?.[0]
    const recordTypeFilter =
      input.recordTypes && input.recordTypes.length > 0
        ? sql`and r.record_type in (${sql.join(input.recordTypes)})`
        : sql``
    const entityScopeFilter = entityFilter
      ? sql`and exists (
          select 1 from ai_knowledge_link lx
          where lx.tenant_id = r.tenant_id
            and lx.knowledge_record_id = r.id
            and lx.entity_type = ${entityFilter.entityType}
            and lx.entity_id = ${entityFilter.entityId}
        )`
      : sql``
    const languageFilter = input.language ? sql`and r.language = ${input.language}` : sql``
    const lexicalRows = await sql<{
      id: string
      record_type: string
      title: string | null
      summary_short: string | null
      summary_long: string | null
      status_text: string | null
      language: string | null
      importance_score: number | null
      lexical_score: number
      metadata_json: any
    }>`
      select r.id,
        r.record_type,
        r.title,
        r.summary_short,
        r.summary_long,
        r.status_text,
        r.language,
        r.importance_score,
        ts_rank(
          to_tsvector('simple', coalesce(r.title, '') || ' ' || coalesce(r.summary_short, '') || ' ' || coalesce(r.summary_long, '')),
          websearch_to_tsquery('simple', ${input.query})
        )::float8 as lexical_score,
        r.metadata_json
      from ai_knowledge_record r
      where r.tenant_id = ${input.tenantId}
        and r.is_current = true
        and r.invalidated_at is null
        and (r.stale_after is null or r.stale_after > now())
        and ${this.recordReadPredicate(input, mailboxAccess)}
        -- The stored vector is a superset; retain the exact original predicate/rank below.
        -- Negation-only queries have no positive querytree and must bypass this prefilter.
        and (
          querytree(websearch_to_tsquery('simple', ${input.query})) = 'T'
          or r.historical_search_vector @@ querytree(websearch_to_tsquery('simple', ${input.query}))::tsquery
        )
        and (
          to_tsvector('simple', coalesce(r.title, '') || ' ' || coalesce(r.summary_short, '') || ' ' || coalesce(r.summary_long, '')) @@ websearch_to_tsquery('simple', ${input.query})
        )
        ${recordTypeFilter}
        ${entityScopeFilter}
        ${languageFilter}
      order by lexical_score desc, coalesce(r.importance_score, 0) desc, r.generated_at desc
      limit ${limit}
    `.execute(this.db)

    return lexicalRows.rows.map((row) => ({
      knowledgeRecordId: row.id,
      recordType: row.record_type,
      title: row.title,
      summaryShort: row.summary_short,
      summaryLong: row.summary_long,
      statusText: row.status_text,
      language: row.language,
      importanceScore: row.importance_score,
      lexicalScore: asNumber(row.lexical_score),
      vectorScore: 0,
      fusedScore: asNumber(row.lexical_score) * 0.55 + asNumber(row.importance_score) * 0.1,
      source: 'canonical',
      metadata: (row.metadata_json as Record<string, unknown>) || {},
    }))
  }

  private async runVectorRetrieval(
    input: KnowledgeRetrievalInput,
    limit: number,
    mailboxAccess?: PreparedObjectMailboxAccess
  ): Promise<KnowledgeRetrievalCandidate[]> {
    if (env.KNOWLEDGE_CANONICAL_DENSE_ENABLED) return this.runCanonicalVectorRetrieval(input, limit, mailboxAccess)
    if (!input.userId) return []
    const tier = input.embeddingTier === 'detail' ? 'detail' : 'primary'
    const runtime = await getKnowledgeEmbeddingService().resolveEmbeddingRuntime({
      tenantId: input.tenantId,
      tier,
    })
    if (!runtime) return []

    const vector = await getKnowledgeEmbeddingService().generateEmbeddingVector(
      runtime,
      input.query
    )
    if (!vector?.length) return []

    const vectorLiteral = `[${vector.join(',')}]`
    const vectorDimensions = vector.length
    const entityFilter = input.entityFilters?.[0]
    const recordTypeFilter =
      input.recordTypes && input.recordTypes.length > 0
        ? sql`and r.record_type in (${sql.join(input.recordTypes)})`
        : sql``
    const entityScopeFilter = entityFilter
      ? sql`and exists (
          select 1 from ai_knowledge_link lx
          where lx.tenant_id = r.tenant_id
            and lx.knowledge_record_id = r.id
            and lx.entity_type = ${entityFilter.entityType}
            and lx.entity_id = ${entityFilter.entityId}
        )`
      : sql``
    const languageFilter = input.language ? sql`and r.language = ${input.language}` : sql``
    const vectorRows = await sql<{
      id: string
      record_type: string
      title: string | null
      summary_short: string | null
      summary_long: string | null
      status_text: string | null
      language: string | null
      importance_score: number | null
      generated_at: Date
      vector_score: number
      metadata_json: any
    }>`
      select r.id,
        r.record_type,
        r.title,
        r.summary_short,
        r.summary_long,
        r.status_text,
        r.language,
        r.importance_score,
        r.generated_at,
        max((1 - (e.embedding <=> ${sql`${vectorLiteral}::vector(${sql.raw(String(vectorDimensions))})`}))::float8) as vector_score,
        r.metadata_json
      from ai_knowledge_embedding e
      inner join ai_knowledge_record r on r.id = e.knowledge_record_id and r.tenant_id = e.tenant_id
      where e.tenant_id = ${input.tenantId}
        and e.is_current = true
        and e.embedding_tier = ${tier}
        and e.embedding_provider = ${runtime.provider}
        and e.embedding_model = ${runtime.model}
        and e.embedding_dim = ${vectorDimensions}
        and r.is_current = true
        and r.invalidated_at is null
        and (r.stale_after is null or r.stale_after > now())
        and ${this.recordReadPredicate(input, mailboxAccess)}
        ${recordTypeFilter}
        ${entityScopeFilter}
        ${languageFilter}
      group by r.id, r.record_type, r.title, r.summary_short, r.summary_long, r.status_text, r.language, r.importance_score, r.generated_at, r.metadata_json
      order by vector_score desc, coalesce(r.importance_score, 0) desc, r.generated_at desc
      limit ${limit}
    `.execute(this.db)

    return vectorRows.rows
      .filter((row) => asNumber(row.vector_score) > 0.35)
      .map((row) => ({
        knowledgeRecordId: row.id,
        recordType: row.record_type,
        title: row.title,
        summaryShort: row.summary_short,
        summaryLong: row.summary_long,
        statusText: row.status_text,
        language: row.language,
        importanceScore: row.importance_score,
        lexicalScore: 0,
        vectorScore: asNumber(row.vector_score),
        fusedScore: asNumber(row.vector_score) * 0.45 + asNumber(row.importance_score) * 0.1,
        source: 'canonical',
        metadata: (row.metadata_json as Record<string, unknown>) || {},
      }))
  }

  private async runCanonicalVectorRetrieval(
    input: KnowledgeRetrievalInput,
    limit: number,
    mailboxAccess?: PreparedObjectMailboxAccess
  ): Promise<KnowledgeRetrievalCandidate[]> {
    if (!input.userId || !input.query.trim()) return []
    const access = mailboxAccess ?? await resolvePreparedObjectMailboxAccess(this.db, { use: 'reading',
      tenantId: input.tenantId, userId: input.userId,
    })
    const entityFilter = input.entityFilters?.[0]
    const recordTypeFilter = input.recordTypes?.length
      ? sql`and r.record_type in (${sql.join(input.recordTypes)})` : sql``
    const entityScopeFilter = entityFilter
      ? sql`and exists (
          select 1 from ai_knowledge_link lx
          where lx.tenant_id = r.tenant_id and lx.knowledge_record_id = r.id
            and lx.entity_type = ${entityFilter.entityType} and lx.entity_id = ${entityFilter.entityId}
        )` : sql``
    const languageFilter = input.language ? sql`and r.language = ${input.language}` : sql``
    // This is the complete authorized record population, not the lexical shortlist.
    // The canonical Dense owner joins it before ranking/limiting prepared chunks.
    const recordScope = (primaryAssetId?: RawBuilder<unknown>) => sql`r.tenant_id = ${input.tenantId}::uuid
      and r.is_current = true and r.invalidated_at is null
      and (r.stale_after is null or r.stale_after > now())
      and ${this.recordReadPredicate(input, access, primaryAssetId)}
      ${recordTypeFilter} ${entityScopeFilter} ${languageFilter}`
    const eligible = sql`select r.id::text as knowledge_record_id,
        r.primary_entity_type as source_type, r.primary_entity_id as source_id
      from ai_knowledge_record r where ${recordScope(sql.ref('object_ref.object_id'))}`
    let branch
    try {
      branch = await new PreparedRetrievalBranchProvider(this.db).dense({
        request: { schema: RETRIEVAL_GATEWAY_REQUEST_VERSION, tenant_id: input.tenantId,
          capability_id: 'workspace_read', profile_id: 'knowledge.canonical', mode: 'search',
          query: input.query, source_scope: 'prepared_objects', noise_policy: 'chat_default',
          budget_profile: 'balanced' },
        budget: getRetrievalBudgetProfile('balanced'), limit,
        signal: new AbortController().signal,
        eligibleKnowledgeRecords: { query: eligible,
          excludedSourceTypes: MAIL_KNOWLEDGE_ENTITY_TYPES,
          mailboxAccess: access, userId: input.userId },
      })
    } catch (error) {
      // A null canonical binding/key makes this branch unavailable without provider egress.
      // Provider, budget, policy and database failures retain their existing error path.
      if (error instanceof Error && [
        'No valid embedding runtime binding for prepared.embedding.query.',
        'EMBEDDING_PROVIDER_CREDENTIAL_MISSING',
      ].includes(error.message)) return []
      throw error
    }
    if (branch.branch !== 'dense') return []
    const vectorScores = new Map(branch.hits
      .filter(hit => hit.candidate_ref.startsWith('knowledge_record:'))
      .map(hit => [hit.candidate_ref.slice('knowledge_record:'.length),
        Math.max(0, 1 - hit.vector_distance)] as const)
      .filter(([, score]) => score > 0.35))
    if (!vectorScores.size) return []
    // Read canonical text only, rechecking record authority/currentness after Dense.
    // Chunk text never adds content or another candidate allowance to Chat context.
    const vectorRows = await sql<{
      id: string; record_type: string; title: string | null; summary_short: string | null;
      summary_long: string | null; status_text: string | null; language: string | null;
      importance_score: number | null; metadata_json: any;
    }>`select r.id, r.record_type, r.title, r.summary_short, r.summary_long,
        r.status_text, r.language, r.importance_score, r.metadata_json
      from ai_knowledge_record r where ${recordScope()}
        and r.id in (${sql.join([...vectorScores.keys()])})
    `.execute(this.db)
    return vectorRows.rows.map(row => {
      const score = vectorScores.get(row.id) ?? 0
      return {
        knowledgeRecordId: row.id, recordType: row.record_type, title: row.title,
        summaryShort: row.summary_short, summaryLong: row.summary_long, statusText: row.status_text,
        language: row.language, importanceScore: row.importance_score,
        lexicalScore: 0, vectorScore: score,
        fusedScore: score * 0.45 + asNumber(row.importance_score) * 0.1,
        source: 'canonical' as const, metadata: (row.metadata_json as Record<string, unknown>) || {},
      }
    })
  }

  private async persistTrace(
    input: KnowledgeRetrievalInput,
    lexicalResults: KnowledgeRetrievalCandidate[],
    vectorResults: KnowledgeRetrievalCandidate[],
    selected: KnowledgeRetrievalCandidate[]
  ): Promise<string> {
    const id = randomUUID()
    const personal = input.consumerType === 'semantic_search' && Boolean(input.userId)
    // This legacy trace is tenant-bound, not viewer-bound: retain ranking diagnostics,
    // never copy a personal attachment's title, text or metadata into its JSON payloads.
    const traceRows = (rows: KnowledgeRetrievalCandidate[]) => personal
      ? rows.map(({ knowledgeRecordId, recordType, lexicalScore, vectorScore, fusedScore, source }) =>
          ({ knowledgeRecordId, recordType, lexicalScore, vectorScore, fusedScore, source }))
      : rows
    await this.db
      .insertInto('ai_retrieval_trace')
      .values({
        id,
        tenant_id: input.tenantId,
        consumer_type: input.consumerType || 'semantic_search',
        consumer_id: input.consumerId || null,
        query_text: input.query,
        query_hash: sha256(input.query),
        scope_json: JSON.stringify({ entityFilters: input.entityFilters || [],
          ...(personal ? { actor_user_id: input.userId, content_projection: 'ranking_only' } : {}) }),
        metadata_filters_json: JSON.stringify({
          recordTypes: input.recordTypes || [],
          language: input.language || null,
        }),
        lexical_results_json: JSON.stringify(traceRows(lexicalResults.slice(0, 20))),
        vector_results_json: JSON.stringify(traceRows(vectorResults.slice(0, 20))),
        fused_results_json: JSON.stringify(traceRows(selected)),
        selected_knowledge_record_ids: JSON.stringify(selected.map((row) => row.knowledgeRecordId)),
        selected_evidence_json: JSON.stringify(
          selected.map((row) => ({
            knowledge_record_id: row.knowledgeRecordId,
            source: row.source,
            fused_score: row.fusedScore,
          }))
        ),
        token_estimate: Math.round(
          selected.reduce(
            (sum, row) => sum + (row.summaryShort || row.summaryLong || '').length / 4,
            0
          )
        ),
        created_at: new Date(),
      })
      .execute()
    return id
  }
}

let knowledgeRetrievalServiceInstance: KnowledgeRetrievalService | null = null

export function getKnowledgeRetrievalService(): KnowledgeRetrievalService {
  if (!knowledgeRetrievalServiceInstance) {
    knowledgeRetrievalServiceInstance = new KnowledgeRetrievalService()
  }
  return knowledgeRetrievalServiceInstance
}
