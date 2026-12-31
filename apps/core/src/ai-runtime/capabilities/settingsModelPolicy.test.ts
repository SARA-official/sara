import { describe, expect, it } from 'vitest'
import { validateApprovedAIRuntimeModelChoices } from './settingsModelPolicy'

describe('Workspace AI approved model policy', () => {
  it('accepts only runtime and embedding models present in the closed catalogs', () => {
    expect(
      validateApprovedAIRuntimeModelChoices({
        default_model: 'deepseek-v4-flash',
        knowledge_embedding_provider_name: 'openai',
        knowledge_embedding_model: 'text-embedding-3-small',
      })
    ).toBeNull()

    expect(
      validateApprovedAIRuntimeModelChoices({ default_model: 'provider-discovered-random-id' })
    ).toMatchObject({ code: 'MODEL_NOT_APPROVED', field: 'default_model' })

    // The fallback is held to the same catalogue as the primary: a model nobody approved
    // must not become the one that answers when the primary fails.
    expect(
      validateApprovedAIRuntimeModelChoices({ fallback_model: 'provider-discovered-random-id' })
    ).toMatchObject({ code: 'MODEL_NOT_APPROVED', field: 'fallback_model' })

    expect(validateApprovedAIRuntimeModelChoices({ fallback_model: 'deepseek-v4-pro' })).toBeNull()

    // Omitted or empty means no failover, which is not an error.
    expect(validateApprovedAIRuntimeModelChoices({ fallback_model: null })).toBeNull()
    expect(validateApprovedAIRuntimeModelChoices({ fallback_model: '  ' })).toBeNull()

    // A fallback identical to the primary is not a fallback: it would re-ask the
    // binding that just failed and announce it as a switch.
    expect(
      validateApprovedAIRuntimeModelChoices({
        default_model: 'deepseek-v4-flash',
        fallback_model: 'deepseek-v4-flash',
      })
    ).toMatchObject({ code: 'FALLBACK_MODEL_MATCHES_DEFAULT', field: 'fallback_model' })

    expect(
      validateApprovedAIRuntimeModelChoices({
        default_model: 'deepseek-v4-flash',
        fallback_model: '  DeepSeek-V4-Flash  ',
      })
    ).toMatchObject({ code: 'FALLBACK_MODEL_MATCHES_DEFAULT' })

    expect(
      validateApprovedAIRuntimeModelChoices({
        default_model: 'deepseek-v4-flash',
        fallback_model: 'qwen3.8-max',
      })
    ).toBeNull()

    expect(
      validateApprovedAIRuntimeModelChoices({
        knowledge_embedding_model: 'tenant-arbitrary-embedding-model',
      })
    ).toMatchObject({
      code: 'EMBEDDING_MODEL_NOT_APPROVED',
      field: 'knowledge_embedding_model',
    })
  })

  describe('auxiliary fallback model', () => {
    it('is held to the same closed catalogue as every other choice', () => {
      expect(
        validateApprovedAIRuntimeModelChoices({
          auxiliary_fallback_model: 'provider-discovered-random-id',
        })
      ).toMatchObject({ code: 'MODEL_NOT_APPROVED', field: 'auxiliary_fallback_model' })

      expect(
        validateApprovedAIRuntimeModelChoices({ auxiliary_fallback_model: 'deepseek-v4-pro' })
      ).toBeNull()

      // Omitted or empty means auxiliary work has no failover, which is not an error.
      expect(validateApprovedAIRuntimeModelChoices({ auxiliary_fallback_model: null })).toBeNull()
      expect(validateApprovedAIRuntimeModelChoices({ auxiliary_fallback_model: '  ' })).toBeNull()
    })

    it('must differ from the default model that background work runs on', () => {
      for (const auxiliary_fallback_model of ['deepseek-v4-flash', '  DeepSeek-V4-Flash  ']) {
        expect(
          validateApprovedAIRuntimeModelChoices({ default_model: 'deepseek-v4-flash', auxiliary_fallback_model })
        ).toMatchObject({
          code: 'AUXILIARY_FALLBACK_MODEL_MATCHES_AUXILIARY',
          field: 'auxiliary_fallback_model',
        })
      }
      expect(
        validateApprovedAIRuntimeModelChoices({
          default_model: 'deepseek-v4-pro',
          auxiliary_fallback_model: 'qwen3.8-max',
        })
      ).toBeNull()
    })

    it('is a separate failure domain from the chat fallback', () => {
      // The two fallbacks are never compared against each other.
      expect(
        validateApprovedAIRuntimeModelChoices({
          default_model: 'deepseek-v4-flash',
          fallback_model: 'qwen3.8-max',
          auxiliary_fallback_model: 'qwen3.8-max',
        })
      ).toBeNull()
    })
  })

  it('rejects a catalog model paired with the wrong provider', () => {
    expect(
      validateApprovedAIRuntimeModelChoices({
        knowledge_embedding_provider_name: 'jina',
        knowledge_embedding_model: 'text-embedding-3-large',
      })
    ).toMatchObject({ code: 'EMBEDDING_PROVIDER_MISMATCH' })
  })
})
