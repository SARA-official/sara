import { getCapabilityByModel, parseChatModelSelection } from './modelRegistry'
import { getKnowledgeEmbeddingModelCapability } from './embeddingModelRegistry'

export interface WorkspaceAIRuntimeModelChoices {
  default_model?: string | null
  fallback_model?: string | null
  auxiliary_fallback_model?: string | null
  knowledge_embedding_provider_name?: string | null
  knowledge_embedding_model?: string | null
}

export type ApprovedModelChoiceError = {
  code:
    | 'MODEL_NOT_APPROVED'
    | 'EMBEDDING_MODEL_NOT_APPROVED'
    | 'EMBEDDING_PROVIDER_MISMATCH'
    | 'FALLBACK_MODEL_MATCHES_DEFAULT'
    | 'AUXILIARY_FALLBACK_MODEL_MATCHES_AUXILIARY'
  field:
    | 'default_model'
    | 'fallback_model'
    | 'auxiliary_fallback_model'
    | 'knowledge_embedding_model'
  message: string
}

export function validateApprovedAIRuntimeModelChoices(
  value: WorkspaceAIRuntimeModelChoices
): ApprovedModelChoiceError | null {
  for (const field of [
    'default_model',
    'fallback_model',
    'auxiliary_fallback_model',
  ] as const) {
    const model = value[field]?.trim()
    if (!model) continue
    const capability = getCapabilityByModel(model)
    if (!capability || (capability.deprecated && !parseChatModelSelection(model))) {
      return {
        code: 'MODEL_NOT_APPROVED',
        field,
        message: `Model "${model}" is not approved for Workspace AI runtime.`,
      }
    }
  }

  // A fallback identical to the primary is not a fallback: the runtime would announce
  // "X did not answer, trying X" and re-ask the binding that just failed.
  const primary = value.default_model?.trim().toLowerCase()
  const fallback = value.fallback_model?.trim().toLowerCase()
  if (primary && fallback && primary === fallback) {
    return {
      code: 'FALLBACK_MODEL_MATCHES_DEFAULT',
      field: 'fallback_model',
      message: `The fallback model must differ from the Core AI Model ("${value.default_model?.trim()}").`,
    }
  }

  // Short background work has its own fallback because it has its own failure domain. It must differ
  // from the default model that work runs on without a setting of its own.
  const auxiliaryFallback = value.auxiliary_fallback_model?.trim().toLowerCase()
  if (primary && auxiliaryFallback && primary === auxiliaryFallback) {
    return {
      code: 'AUXILIARY_FALLBACK_MODEL_MATCHES_AUXILIARY',
      field: 'auxiliary_fallback_model',
      message: `The auxiliary fallback model must differ from the Core AI Model ("${value.default_model?.trim()}").`,
    }
  }

  const embeddingModel = value.knowledge_embedding_model?.trim()
  if (!embeddingModel) return null
  const embeddingCapability = getKnowledgeEmbeddingModelCapability(embeddingModel)
  if (!embeddingCapability) {
    return {
      code: 'EMBEDDING_MODEL_NOT_APPROVED',
      field: 'knowledge_embedding_model',
      message: `Embedding model "${embeddingModel}" is not approved for Workspace AI runtime.`,
    }
  }
  const requestedProvider = value.knowledge_embedding_provider_name?.trim().toLowerCase()
  if (requestedProvider && requestedProvider !== embeddingCapability.provider) {
    return {
      code: 'EMBEDDING_PROVIDER_MISMATCH',
      field: 'knowledge_embedding_model',
      message: `Embedding model "${embeddingModel}" belongs to provider "${embeddingCapability.provider}".`,
    }
  }
  return null
}
