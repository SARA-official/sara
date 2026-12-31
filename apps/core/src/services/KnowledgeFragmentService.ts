/**
 * Knowledge Fragment Service
 *
 * Handles CRUD operations and vector similarity search for knowledge fragments
 * Part of the RAG (Retrieval-Augmented Generation) system
 */

import { getVectorSearchService, type EmbeddingResult } from './VectorSearchService'
import { getDatabase, type Database } from '../config/database'
import { Kysely, sql } from 'kysely'

// ============================================================================
// Types
// ============================================================================

export type KnowledgeScope = 'global' | 'contact' | 'project' | 'interaction'
export type KnowledgeSource = 'doc' | 'ai_proposal' | 'manual'

export interface KnowledgeFragment {
  id: string
  scope: KnowledgeScope
  reference_id: string | null
  last_modified_by_agent_id: string | null
  content: string
  embedding: number[] | null // Vector(1536) from pgvector
  importance_score: number
  source: KnowledgeSource
  last_used_at: Date | null
  usage_count: number
  tenant_id: string
  created_at: Date
  updated_at: Date
}

export interface CreateKnowledgeFragmentInput {
  scope: KnowledgeScope
  reference_id?: string
  last_modified_by_agent_id?: string
  content: string
  importance_score?: number
  source: KnowledgeSource
  tenant_id: string
}

export interface UpdateKnowledgeFragmentInput {
  content?: string
  importance_score?: number
  embedding?: number[]
}

export interface SearchResult {
  fragment: KnowledgeFragment
  similarity: number
}

export interface VectorSearchOptions {
  limit?: number
  threshold?: number // Minimum similarity score (0-1)
  scope?: KnowledgeScope
  reference_id?: string
  boostImportance?: boolean // Factor in importance_score for ranking
}

// ============================================================================
// Knowledge Fragment Service
// ============================================================================

export class KnowledgeFragmentService {
  private vectorSearchService = getVectorSearchService()
  private db: Kysely<Database>

  constructor(db?: Kysely<Database>) {
    this.db = db || getDatabase()
    console.log('[KnowledgeFragmentService] Initialized')
  }

  /**
   * Create a new knowledge fragment with embedding
   */
  async create(input: CreateKnowledgeFragmentInput): Promise<KnowledgeFragment> {
    console.log(`[KnowledgeFragmentService] Creating fragment for scope: ${input.scope}`)

    // Generate embedding for content
    const embeddingResult: EmbeddingResult = await this.vectorSearchService.generateEmbedding(
      input.content,
      input.tenant_id
    )

    const fragment: KnowledgeFragment = {
      id: this.generateUUID(),
      scope: input.scope,
      reference_id: input.reference_id || null,
      last_modified_by_agent_id: input.last_modified_by_agent_id || null,
      content: input.content,
      embedding: embeddingResult.vector,
      importance_score: input.importance_score ?? 0.5,
      source: input.source,
      last_used_at: null,
      usage_count: 0,
      tenant_id: input.tenant_id,
      created_at: new Date(),
      updated_at: new Date(),
    }

    // Insert into database
    await this.insertFragment(fragment)

    console.log(`[KnowledgeFragmentService] Created fragment ${fragment.id}`)
    return fragment
  }

  /**
   * Create multiple knowledge fragments in batch
   * More efficient for bulk imports
   */
  async createBatch(inputs: CreateKnowledgeFragmentInput[]): Promise<KnowledgeFragment[]> {
    if (inputs.length === 0) {
      return []
    }

    console.log(`[KnowledgeFragmentService] Creating ${inputs.length} fragments in batch`)

    // Generate embeddings for all content at once
    const tenantId = inputs[0].tenant_id
    if (inputs.some((input) => input.tenant_id !== tenantId)) {
      throw new Error('Knowledge fragment batches must use one tenant context')
    }
    const texts = inputs.map((input) => input.content)
    const batchResult = await this.vectorSearchService.generateBatchEmbeddings(texts, tenantId)

    // Create fragments with embeddings
    const fragments: KnowledgeFragment[] = inputs.map((input, index) => ({
      id: this.generateUUID(),
      scope: input.scope,
      reference_id: input.reference_id || null,
      last_modified_by_agent_id: input.last_modified_by_agent_id || null,
      content: input.content,
      embedding: batchResult.embeddings[index],
      importance_score: input.importance_score ?? 0.5,
      source: input.source,
      last_used_at: null,
      usage_count: 0,
      tenant_id: input.tenant_id,
      created_at: new Date(),
      updated_at: new Date(),
    }))

    // Bulk insert
    await this.insertFragmentsBatch(fragments)

    console.log(`[KnowledgeFragmentService] Created ${fragments.length} fragments`)
    return fragments
  }

  /**
   * Perform vector similarity search
   * Finds fragments most similar to the query text
   */
  async vectorSearch(
    query: string,
    tenantId: string,
    options: VectorSearchOptions = {}
  ): Promise<SearchResult[]> {
    const { limit = 10, threshold = 0.7, scope, reference_id, boostImportance = true } = options

    // An empty scoped corpus needs no query embedding. In particular, the legacy
    // compatibility branch must not fail canonical retrieval for an empty table.
    let candidates = this.db
      .selectFrom('knowledge_fragment')
      .select('id')
      .where('tenant_id', '=', tenantId)
      .where('embedding', 'is not', null)
    if (scope) candidates = candidates.where('scope', '=', scope)
    if (reference_id) candidates = candidates.where('reference_id', '=', reference_id)
    if (!(await candidates.limit(1).executeTakeFirst())) return []

    console.log(`[KnowledgeFragmentService] Vector search for: "${query.substring(0, 50)}..."`)

    // Generate embedding for query
    const queryEmbedding = await this.vectorSearchService.generateEmbedding(query, tenantId)
    const embeddingString = `[${queryEmbedding.vector.join(',')}]`

    // Build query using Kysely with raw SQL for vector operations
    let queryBuilder = this.db
      .selectFrom('knowledge_fragment')
      .selectAll()
      .select(
        sql<number>`1 - (embedding <=> ${sql`${embeddingString}::vector(1536)`})::numeric`.as(
          'similarity'
        )
      )
      .where('tenant_id', '=', tenantId)
      .where(sql`1 - (embedding <=> ${sql`${embeddingString}::vector(1536)`})`, '>=', threshold)

    // Add optional filters
    if (scope) {
      queryBuilder = queryBuilder.where('scope', '=', scope)
    }

    if (reference_id) {
      queryBuilder = queryBuilder.where('reference_id', '=', reference_id)
    }

    // Order and limit
    const orderByClause = boostImportance
      ? sql`(1 - (embedding <=> ${sql`${embeddingString}::vector(1536)`})) * 0.7 + importance_score * 0.3`
      : sql`1 - (embedding <=> ${sql`${embeddingString}::vector(1536)`})`

    const results = await queryBuilder.orderBy(orderByClause, 'desc').limit(limit).execute()

    // Update usage statistics for returned fragments
    const fragmentIds = results.map((r) => r.id)
    if (fragmentIds.length > 0) {
      await this.updateUsageStats(fragmentIds)
    }

    const searchResults: SearchResult[] = results.map((row: any) => ({
      fragment: {
        id: row.id,
        scope: row.scope,
        reference_id: row.reference_id,
        last_modified_by_agent_id: row.last_modified_by_agent_id,
        content: row.content,
        embedding: null, // Don't return embedding vector in results
        importance_score: parseFloat(row.importance_score),
        source: row.source,
        last_used_at: row.last_used_at,
        usage_count: row.usage_count,
        tenant_id: row.tenant_id,
        created_at: row.created_at,
        updated_at: row.updated_at,
      },
      similarity: parseFloat(row.similarity),
    }))

    console.log(`[KnowledgeFragmentService] Found ${searchResults.length} fragments`)
    return searchResults
  }

  /**
   * Get fragment by ID
   */
  async getById(id: string, tenantId: string): Promise<KnowledgeFragment | null> {
    const result = await this.db
      .selectFrom('knowledge_fragment')
      .selectAll()
      .where('id', '=', id)
      .where('tenant_id', '=', tenantId)
      .executeTakeFirst()

    if (!result) {
      return null
    }

    return this.mapRowToFragment(result)
  }

  /**
   * Get fragments by scope and reference
   */
  async getByScope(
    scope: KnowledgeScope,
    tenantId: string,
    referenceId?: string
  ): Promise<KnowledgeFragment[]> {
    let query = this.db
      .selectFrom('knowledge_fragment')
      .selectAll()
      .where('scope', '=', scope)
      .where('tenant_id', '=', tenantId)
      .orderBy('importance_score', 'desc')
      .orderBy('created_at', 'desc')

    if (referenceId) {
      query = query.where('reference_id', '=', referenceId)
    }

    const results = await query.execute()
    return results.map((row) => this.mapRowToFragment(row))
  }

  /**
   * Update a knowledge fragment
   */
  async update(
    id: string,
    tenantId: string,
    input: UpdateKnowledgeFragmentInput
  ): Promise<KnowledgeFragment | null> {
    const existing = await this.getById(id, tenantId)
    if (!existing) {
      return null
    }

    const updates: any = {
      updated_at: new Date(),
    }

    // If content is updated, regenerate embedding
    if (input.content !== undefined) {
      const embeddingResult = await this.vectorSearchService.generateEmbedding(
        input.content,
        tenantId
      )
      updates.content = input.content
      updates.embedding = sql`[${embeddingResult.vector.join(',')}]::vector(1536)`
    }

    if (input.importance_score !== undefined) {
      updates.importance_score = input.importance_score
    }

    if (input.embedding !== undefined) {
      updates.embedding = sql`[${input.embedding.join(',')}]::vector(1536)`
    }

    const result = await this.db
      .updateTable('knowledge_fragment')
      .set(updates)
      .where('id', '=', id)
      .where('tenant_id', '=', tenantId)
      .returningAll()
      .executeTakeFirst()

    if (!result) {
      return null
    }

    console.log(`[KnowledgeFragmentService] Updated fragment ${id}`)
    return this.mapRowToFragment(result)
  }

  /**
   * Delete a knowledge fragment
   */
  async delete(id: string, tenantId: string): Promise<boolean> {
    const result = await this.db
      .deleteFrom('knowledge_fragment')
      .where('id', '=', id)
      .where('tenant_id', '=', tenantId)
      .returning('id')
      .executeTakeFirst()

    const deleted = !!result

    if (deleted) {
      console.log(`[KnowledgeFragmentService] Deleted fragment ${id}`)
    }

    return deleted
  }

  /**
   * Get usage statistics
   */
  async getStats(tenantId: string): Promise<{
    totalFragments: number
    totalUsage: number
    byScope: Record<KnowledgeScope, number>
    bySource: Record<KnowledgeSource, number>
  }> {
    const results = await this.db
      .selectFrom('knowledge_fragment')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .execute()

    const stats = {
      totalFragments: 0,
      totalUsage: 0,
      byScope: { global: 0, contact: 0, project: 0, interaction: 0 } as Record<
        KnowledgeScope,
        number
      >,
      bySource: { doc: 0, ai_proposal: 0, manual: 0 } as Record<KnowledgeSource, number>,
    }

    for (const row of results) {
      stats.totalFragments += 1
      stats.totalUsage += row.usage_count || 0
      stats.byScope[row.scope as KnowledgeScope] += 1
      stats.bySource[row.source as KnowledgeSource] += 1
    }

    return stats
  }

  // ============================================================================
  // Private Helper Methods
  // ============================================================================

  private async insertFragment(fragment: KnowledgeFragment): Promise<void> {
    const embeddingString = `[${fragment.embedding?.join(',') || ''}]`

    await this.db
      .insertInto('knowledge_fragment')
      .values({
        id: fragment.id,
        scope: fragment.scope,
        reference_id: fragment.reference_id,
        last_modified_by_agent_id: fragment.last_modified_by_agent_id,
        content: fragment.content,
        embedding: sql`${embeddingString}::vector(1536)`,
        importance_score: fragment.importance_score,
        source: fragment.source,
        last_used_at: fragment.last_used_at,
        usage_count: fragment.usage_count,
        tenant_id: fragment.tenant_id,
        created_at: fragment.created_at,
        updated_at: fragment.updated_at,
      })
      .execute()
  }

  private async insertFragmentsBatch(fragments: KnowledgeFragment[]): Promise<void> {
    // For now, insert one by one (Postgres client doesn't support bulk insert well)
    // In production, use pg-promise or pg-promise helpers for better performance
    for (const fragment of fragments) {
      await this.insertFragment(fragment)
    }
  }

  private async updateUsageStats(fragmentIds: string[]): Promise<void> {
    await this.db
      .updateTable('knowledge_fragment')
      .set({
        usage_count: sql`usage_count + 1`,
        last_used_at: new Date(),
      })
      .where('id', 'in', fragmentIds)
      .execute()
  }

  private mapRowToFragment(row: any): KnowledgeFragment {
    return {
      id: row.id,
      scope: row.scope,
      reference_id: row.reference_id,
      last_modified_by_agent_id: row.last_modified_by_agent_id,
      content: row.content,
      embedding: null, // Don't return the vector in results
      importance_score: parseFloat(row.importance_score),
      source: row.source,
      last_used_at: row.last_used_at,
      usage_count: parseInt(row.usage_count),
      tenant_id: row.tenant_id,
      created_at: row.created_at,
      updated_at: row.updated_at,
    }
  }

  private generateUUID(): string {
    // Use crypto.randomUUID() if available, otherwise fallback
    if (typeof crypto !== 'undefined' && crypto.randomUUID) {
      return crypto.randomUUID()
    }
    // Simple fallback
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
      const r = (Math.random() * 16) | 0
      const v = c === 'x' ? r : (r & 0x3) | 0x8
      return v.toString(16)
    })
  }
}

// ============================================================================
// Singleton Instance
// ============================================================================

let knowledgeFragmentServiceInstance: KnowledgeFragmentService | null = null

export function getKnowledgeFragmentService(db?: Kysely<Database>): KnowledgeFragmentService {
  if (!knowledgeFragmentServiceInstance) {
    knowledgeFragmentServiceInstance = new KnowledgeFragmentService(db)
  }
  return knowledgeFragmentServiceInstance
}

export function createKnowledgeFragmentService(db?: Kysely<Database>): KnowledgeFragmentService {
  return new KnowledgeFragmentService(db)
}
