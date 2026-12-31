import { validateRuntimeProfile, type RuntimeProfileValidationResult } from '../capabilities'
import { getKnowledgeEmbeddingModelCapability } from '../capabilities/embeddingModelRegistry'
import type { RuntimeProfileInput, RuntimeProfilePatch } from './types'

export class RuntimeProfileValidationError extends Error {
  constructor(public readonly result: RuntimeProfileValidationResult) {
    super(result.errors.map((issue) => issue.message).join(' '))
    this.name = 'RuntimeProfileValidationError'
  }
}

export class RuntimeProfileValidator {
  validate(input: RuntimeProfileInput | RuntimeProfilePatch): RuntimeProfileValidationResult {
    const embedding = getKnowledgeEmbeddingModelCapability(input.model || '')
    if (embedding || input.protocol === 'openai_embeddings') {
      const issues: RuntimeProfileValidationResult['issues'] = []
      if (!embedding) {
        issues.push({
          code: 'MODEL_UNKNOWN',
          severity: 'error',
          field: 'model',
          message: 'Embedding model is not in the approved embedding registry.',
        })
      } else if (input.provider?.trim().toLowerCase() !== embedding.provider) {
        issues.push({
          code: 'PROVIDER_MISMATCH',
          severity: 'error',
          field: 'provider',
          message: 'Embedding model does not belong to the selected provider.',
        })
      }
      if (input.protocol && input.protocol !== 'openai_embeddings') {
        issues.push({
          code: 'PROTOCOL_MISMATCH',
          severity: 'error',
          field: 'protocol',
          message: 'Embedding profiles require openai_embeddings.',
        })
      }
      const generationFields = [
        'max_tokens',
        'temperature',
        'top_p',
        'presence_penalty',
        'frequency_penalty',
        'reasoning_effort',
      ] as const
      for (const field of generationFields) {
        if (input[field] !== undefined && input[field] !== null) {
          issues.push({
            code: 'EMBEDDING_PARAMETER_UNSUPPORTED',
            severity: 'error',
            field,
            message: `Embedding profiles do not accept ${field}.`,
          })
        }
      }
      if (
        (input.tool_mode && input.tool_mode !== 'none') ||
        input.reasoning_enabled ||
        input.thinking_enabled ||
        Object.keys(input.response_format || {}).length ||
        Object.keys(input.thinking_config || {}).length
      ) {
        issues.push({
          code: 'EMBEDDING_GENERATION_UNSUPPORTED',
          severity: 'error',
          message: 'Embedding profiles cannot use tools, reasoning, thinking or response formats.',
        })
      }
      const result: RuntimeProfileValidationResult = {
        capability: null,
        normalized: {
          ...input,
          provider: embedding?.provider || input.provider || '',
          model: embedding?.model || input.model || '',
          protocol: 'openai_embeddings',
          tool_mode: 'none',
        },
        issues,
        warnings: [],
        errors: issues,
        disabled_parameters: [
          ...generationFields,
          'tool_mode',
          'reasoning_enabled',
          'thinking_enabled',
          'response_format',
          'thinking_config',
        ],
        valid: issues.length === 0,
      }
      if (!result.valid) throw new RuntimeProfileValidationError(result)
      return result
    }
    const result = validateRuntimeProfile({
      provider: String(input.provider || ''),
      model: String(input.model || ''),
      protocol: input.protocol,
      max_tokens: input.max_tokens,
      temperature: input.temperature,
      top_p: input.top_p,
      presence_penalty: input.presence_penalty,
      frequency_penalty: input.frequency_penalty,
      response_format: input.response_format,
      reasoning_enabled: input.reasoning_enabled,
      reasoning_effort: input.reasoning_effort,
      thinking_enabled: input.thinking_enabled,
      thinking_config: input.thinking_config,
      tool_mode: input.tool_mode,
    })

    if (input.provider === 'typesafe' || input.protocol === 'typesafe_systemone') {
      const fields = ['max_tokens', 'temperature', 'top_p', 'presence_penalty', 'frequency_penalty', 'reasoning_effort'] as const
      for (const field of fields) {
        if (input[field] !== undefined && input[field] !== null) result.issues.push({ code: 'NATIVE_PARAMETER_UNSUPPORTED', severity: 'error', field, message: `Native Jev judgments do not accept ${field}.` })
      }
      if ((input.tool_mode && input.tool_mode !== 'none') || input.reasoning_enabled || input.thinking_enabled || Object.keys(input.response_format || {}).length || Object.keys(input.thinking_config || {}).length) {
        result.issues.push({ code: 'NATIVE_GENERATION_UNSUPPORTED', severity: 'error', field: 'protocol', message: 'Native Jev judgments have no chat/tool/response-format/thinking controls.' })
      }
      result.errors = result.issues.filter(issue => issue.severity === 'error')
      result.valid = result.errors.length === 0
    }

    if (!result.valid) {
      throw new RuntimeProfileValidationError(result)
    }

    return result
  }

  validatePatch(merged: RuntimeProfileInput): RuntimeProfileValidationResult {
    return this.validate(merged)
  }

  validateForPersistence(
    input: RuntimeProfileInput | RuntimeProfilePatch
  ): RuntimeProfileValidationResult {
    const result = this.validate(input)
    const deprecated = result.warnings.filter((issue) => issue.code === 'MODEL_DEPRECATED')
    if (deprecated.length === 0) return result

    const errors = deprecated.map((issue) => ({ ...issue, severity: 'error' as const }))
    throw new RuntimeProfileValidationError({
      ...result,
      issues: [...result.issues.filter((issue) => issue.code !== 'MODEL_DEPRECATED'), ...errors],
      warnings: result.warnings.filter((issue) => issue.code !== 'MODEL_DEPRECATED'),
      errors: [...result.errors, ...errors],
      valid: false,
    })
  }
}

export const runtimeProfileValidator = new RuntimeProfileValidator()
