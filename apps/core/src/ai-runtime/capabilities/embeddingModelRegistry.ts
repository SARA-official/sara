export type KnowledgeEmbeddingProvider = 'jina' | 'openai'

export interface KnowledgeEmbeddingModelCapability {
  provider: KnowledgeEmbeddingProvider
  model: string
  label: string
}

/**
 * Closed set of embedding models exposed by Workspace AI settings.
 * Provider discovery is connectivity evidence, not approval to persist an arbitrary model ID.
 */
export const KNOWLEDGE_EMBEDDING_MODEL_CAPABILITIES = [
  {
    provider: 'jina',
    model: 'jinaai/jina-embeddings-v5-text-small',
    label: 'Jina Embeddings v5 Text Small',
  },
  {
    provider: 'openai',
    model: 'text-embedding-3-small',
    label: 'OpenAI Text Embedding 3 Small',
  },
  {
    provider: 'openai',
    model: 'text-embedding-3-large',
    label: 'OpenAI Text Embedding 3 Large',
  },
] as const satisfies readonly KnowledgeEmbeddingModelCapability[]

export function getKnowledgeEmbeddingModelCapability(
  model: string
): KnowledgeEmbeddingModelCapability | null {
  const normalized = model.trim()
  return KNOWLEDGE_EMBEDDING_MODEL_CAPABILITIES.find((entry) => entry.model === normalized) ?? null
}
