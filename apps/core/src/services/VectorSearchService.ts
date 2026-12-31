/**
 * Vector Search Service
 *
 * Legacy knowledge-fragment compatibility over the canonical tenant embedding
 * runtime. Physical provider egress and usage accounting are owned by
 * KnowledgeEmbeddingService.
 */

import {
  getKnowledgeEmbeddingService,
  type KnowledgeEmbeddingService,
} from './KnowledgeEmbeddingService'
import { rethrowAIBudgetExceededError } from '../ai-runtime/usage/budget'

// ============================================================================
// Types
// ============================================================================

export interface EmbeddingResult {
  vector: number[]
  model: string
  tokens: number | null
  cost: number | null
}

export interface EmbeddingOptions {
  model?: string
  dimensions?: number
  pricePer1kTokens?: number
}

export interface BatchEmbeddingResult {
  embeddings: number[][]
  totalTokens: number | null
  totalCost: number | null
}

// ============================================================================
// Configuration
// ============================================================================

// ============================================================================
// Vector Search Service
// ============================================================================

export class VectorSearchService {
  constructor(
    private readonly embeddingService: Pick<
      KnowledgeEmbeddingService,
      'resolveEmbeddingRuntime' | 'generateEmbeddingVector'
    > = getKnowledgeEmbeddingService()
  ) {}

  /**
   * Generate embedding for a single text
   */
  async generateEmbedding(
    text: string,
    tenantId: string,
    options?: EmbeddingOptions
  ): Promise<EmbeddingResult> {
    if (!text || text.trim().length === 0) {
      throw new Error('Cannot generate embedding for empty text')
    }

    const runtime = await this.embeddingService.resolveEmbeddingRuntime({
      tenantId,
      tier: 'primary',
    })
    if (!runtime) throw new Error('TENANT_EMBEDDING_RUNTIME_UNAVAILABLE')
    const requestedModel = options?.model?.trim()
    if (requestedModel && requestedModel !== runtime.model) {
      throw new Error('TENANT_EMBEDDING_MODEL_NOT_ACTIVE')
    }

    try {
      console.log(`[VectorSearchService] Generating embedding for text (${text.length} chars)`)

      const vector = await this.embeddingService.generateEmbeddingVector(runtime, text)
      if (!vector?.length) throw new Error('PROVIDER_RESPONSE_INVALID')
      if (options?.dimensions && vector.length !== options.dimensions) {
        throw new Error('EMBEDDING_DIMENSIONS_MISMATCH')
      }

      return {
        vector,
        model: runtime.model,
        // The canonical provider-attempt ledger owns authoritative usage and
        // cost. Do not reconstruct either value in this legacy adapter.
        tokens: null,
        cost: null,
      }
    } catch (error) {
      rethrowAIBudgetExceededError(error)
      console.error('[VectorSearchService] Error generating embedding:', error)
      throw new Error(
        `Failed to generate embedding: ${error instanceof Error ? error.message : 'Unknown error'}`
      )
    }
  }

  /**
   * Generate embeddings for multiple texts in batch
   * More efficient than calling generateEmbedding multiple times
   */
  async generateBatchEmbeddings(texts: string[], tenantId: string): Promise<BatchEmbeddingResult> {
    if (!texts || texts.length === 0) {
      throw new Error('Cannot generate embeddings for empty array')
    }

    // Filter out empty texts
    const validTexts = texts.filter((t) => t && t.trim().length > 0)

    if (validTexts.length === 0) {
      throw new Error('No valid texts to embed')
    }

    try {
      console.log(
        `[VectorSearchService] Generating batch embeddings for ${validTexts.length} texts`
      )

      const embeddings: number[][] = []
      for (const text of validTexts) {
        const result = await this.generateEmbedding(text, tenantId)
        embeddings.push(result.vector)
      }

      return {
        embeddings,
        totalTokens: null,
        totalCost: null,
      }
    } catch (error) {
      rethrowAIBudgetExceededError(error)
      console.error('[VectorSearchService] Error generating batch embeddings:', error)
      throw new Error(
        `Failed to generate batch embeddings: ${error instanceof Error ? error.message : 'Unknown error'}`
      )
    }
  }

  /**
   * Calculate cosine similarity between two vectors
   * Returns value between -1 and 1, where 1 is identical
   */
  static cosineSimilarity(vecA: number[], vecB: number[]): number {
    if (vecA.length !== vecB.length) {
      throw new Error('Vectors must have same length')
    }

    let dotProduct = 0
    let normA = 0
    let normB = 0

    for (let i = 0; i < vecA.length; i++) {
      dotProduct += vecA[i] * vecB[i]
      normA += vecA[i] * vecA[i]
      normB += vecB[i] * vecB[i]
    }

    return dotProduct / (Math.sqrt(normA) * Math.sqrt(normB))
  }

  /**
   * Calculate Euclidean distance between two vectors
   * Returns value where 0 is identical
   */
  static euclideanDistance(vecA: number[], vecB: number[]): number {
    if (vecA.length !== vecB.length) {
      throw new Error('Vectors must have same length')
    }

    let sum = 0
    for (let i = 0; i < vecA.length; i++) {
      const diff = vecA[i] - vecB[i]
      sum += diff * diff
    }

    return Math.sqrt(sum)
  }

  /**
   * Get the dimensions of the embedding model
   */
  getDimensions(): number | null {
    return null
  }

  /**
   * Get the current model name
   */
  async getModel(tenantId: string): Promise<string | null> {
    const runtime = await this.embeddingService.resolveEmbeddingRuntime({
      tenantId,
      tier: 'primary',
    })
    return runtime?.model ?? null
  }

  /**
   * Test the service connection
   */
  async testConnection(tenantId: string): Promise<boolean> {
    try {
      const result = await this.generateEmbedding('test', tenantId)
      return result.vector.length > 0
    } catch (error) {
      rethrowAIBudgetExceededError(error)
      console.error('[VectorSearchService] Connection test failed:', error)
      return false
    }
  }
}

// ============================================================================
// Singleton Instance
// ============================================================================

let vectorSearchServiceInstance: VectorSearchService | null = null

export function getVectorSearchService(): VectorSearchService {
  if (!vectorSearchServiceInstance) {
    vectorSearchServiceInstance = new VectorSearchService()
  }
  return vectorSearchServiceInstance
}

export function createVectorSearchService(
  embeddingService?: Pick<
    KnowledgeEmbeddingService,
    'resolveEmbeddingRuntime' | 'generateEmbeddingVector'
  >
): VectorSearchService {
  return new VectorSearchService(embeddingService)
}
