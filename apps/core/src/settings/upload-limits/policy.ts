import {
  CHAT_UPLOAD_LIMIT_FIELDS,
  type ChatUploadLimitField,
  type ChatUploadLimitOverrides,
  type ChatUploadLimitPatch,
  type ChatUploadLimitPolicyInput,
  type ChatUploadLimitValues,
  type EffectiveChatUploadLimitField,
  type EffectiveChatUploadLimits,
} from './types'

export class ChatUploadLimitPolicyError extends Error {
  constructor(
    message: string,
    public readonly code:
      | 'INVALID_LIMIT_VALUE'
      | 'INVALID_LIMIT_RELATIONSHIP'
      | 'LIMIT_EXCEEDS_MAXIMUM'
      | 'INVALID_REVISION'
      | 'REASON_REQUIRED'
  ) {
    super(message)
    this.name = 'ChatUploadLimitPolicyError'
  }
}

function assertPositiveInteger(field: ChatUploadLimitField, value: number): void {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new ChatUploadLimitPolicyError(
      `${field} must be a positive safe integer`,
      'INVALID_LIMIT_VALUE'
    )
  }
}

export function validateChatUploadLimitValues(
  values: ChatUploadLimitValues,
  label = 'upload limits'
): void {
  for (const field of CHAT_UPLOAD_LIMIT_FIELDS) assertPositiveInteger(field, values[field])
  if (values.maxFileBytes > values.maxAggregateBytes) {
    throw new ChatUploadLimitPolicyError(
      `${label}: maxFileBytes cannot exceed maxAggregateBytes`,
      'INVALID_LIMIT_RELATIONSHIP'
    )
  }
}

function materializeLayer(
  fallback: ChatUploadLimitValues,
  configured?: Partial<ChatUploadLimitOverrides> | null
): ChatUploadLimitValues {
  return {
    maxFilesPerMessage: configured?.maxFilesPerMessage ?? fallback.maxFilesPerMessage,
    maxAggregateBytes: configured?.maxAggregateBytes ?? fallback.maxAggregateBytes,
    maxFileBytes: configured?.maxFileBytes ?? fallback.maxFileBytes,
  }
}

function assertBounded(
  candidate: ChatUploadLimitValues,
  maximum: ChatUploadLimitValues,
  label: string
): void {
  for (const field of CHAT_UPLOAD_LIMIT_FIELDS) {
    if (candidate[field] > maximum[field]) {
      throw new ChatUploadLimitPolicyError(
        `${label}.${field} exceeds its permitted maximum`,
        'LIMIT_EXCEEDS_MAXIMUM'
      )
    }
  }
}

export function resolveChatUploadLimitPolicy(
  input: ChatUploadLimitPolicyInput
): EffectiveChatUploadLimits {
  validateChatUploadLimitValues(input.productDefaults, 'product defaults')
  validateChatUploadLimitValues(input.hardCeilings, 'hard ceilings')
  assertBounded(input.productDefaults, input.hardCeilings, 'productDefaults')

  const platformMaximums = materializeLayer(input.hardCeilings, input.platformMaximums)
  validateChatUploadLimitValues(platformMaximums, 'platform maximums')
  assertBounded(platformMaximums, input.hardCeilings, 'platformMaximums')

  const platformDefaults = materializeLayer(input.productDefaults, input.platformDefaults)
  validateChatUploadLimitValues(platformDefaults, 'platform defaults')
  assertBounded(platformDefaults, platformMaximums, 'platformDefaults')

  const tenantOverrides: ChatUploadLimitOverrides = {
    maxFilesPerMessage: input.tenantOverrides?.maxFilesPerMessage ?? null,
    maxAggregateBytes: input.tenantOverrides?.maxAggregateBytes ?? null,
    maxFileBytes: input.tenantOverrides?.maxFileBytes ?? null,
  }
  for (const field of CHAT_UPLOAD_LIMIT_FIELDS) {
    const value = tenantOverrides[field]
    if (value !== null) assertPositiveInteger(field, value)
    if (value !== null && value > platformMaximums[field]) {
      throw new ChatUploadLimitPolicyError(
        `tenantOverrides.${field} exceeds its permitted maximum`,
        'LIMIT_EXCEEDS_MAXIMUM'
      )
    }
  }

  const tenantMaterialized = materializeLayer(platformDefaults, tenantOverrides)
  validateChatUploadLimitValues(tenantMaterialized, 'effective tenant limits')

  const fields = {} as Record<ChatUploadLimitField, EffectiveChatUploadLimitField>
  for (const field of CHAT_UPLOAD_LIMIT_FIELDS) {
    const tenantOverride = tenantOverrides[field]
    const hasPlatformDefault = input.platformDefaults?.[field] != null
    fields[field] = {
      value: tenantMaterialized[field],
      source:
        tenantOverride !== null
          ? 'tenant_override'
          : hasPlatformDefault
            ? 'platform_default'
            : 'product_default',
      tenantOverride,
      platformDefault: platformDefaults[field],
      platformMaximum: platformMaximums[field],
      hardCeiling: input.hardCeilings[field],
    }
  }

  return {
    schemaVersion: 1,
    effective: tenantMaterialized,
    fields,
    tenantOverrides,
    tenantRevision: input.tenantRevision ?? null,
    platformDefaults,
    platformMaximums,
    platformRevision: input.platformRevision ?? null,
    hardCeilings: input.hardCeilings,
    editable: input.editable ?? false,
  }
}

export function validateChatUploadLimitPatch(input: unknown): ChatUploadLimitPatch {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new ChatUploadLimitPolicyError('Patch body must be an object', 'INVALID_LIMIT_VALUE')
  }
  const body = input as Record<string, unknown>
  if (!Number.isSafeInteger(body.expected_revision) || Number(body.expected_revision) < 0) {
    throw new ChatUploadLimitPolicyError(
      'expected_revision must be a non-negative safe integer',
      'INVALID_REVISION'
    )
  }
  if (typeof body.reason !== 'string' || body.reason.trim().length < 3) {
    throw new ChatUploadLimitPolicyError(
      'reason must contain at least 3 characters',
      'REASON_REQUIRED'
    )
  }
  const rawValues = body.values
  if (!rawValues || typeof rawValues !== 'object' || Array.isArray(rawValues)) {
    throw new ChatUploadLimitPolicyError('values must be an object', 'INVALID_LIMIT_VALUE')
  }
  const record = rawValues as Record<string, unknown>
  const unknownFields = Object.keys(record).filter(
    (field) => !CHAT_UPLOAD_LIMIT_FIELDS.includes(field as ChatUploadLimitField)
  )
  if (unknownFields.length > 0) {
    throw new ChatUploadLimitPolicyError(
      `Unknown limit field: ${unknownFields.join(', ')}`,
      'INVALID_LIMIT_VALUE'
    )
  }
  if (Object.keys(record).length === 0) {
    throw new ChatUploadLimitPolicyError(
      'At least one limit value is required',
      'INVALID_LIMIT_VALUE'
    )
  }

  const values: Partial<ChatUploadLimitOverrides> = {}
  for (const field of CHAT_UPLOAD_LIMIT_FIELDS) {
    if (!(field in record)) continue
    const value = record[field]
    if (
      value !== null &&
      (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1)
    ) {
      throw new ChatUploadLimitPolicyError(
        `${field} must be null or a positive safe integer`,
        'INVALID_LIMIT_VALUE'
      )
    }
    values[field] = value as number | null
  }

  return {
    expectedRevision: Number(body.expected_revision),
    reason: body.reason.trim(),
    layer:
      body.layer === undefined
        ? undefined
        : body.layer === 'defaults' || body.layer === 'maximums'
          ? body.layer
          : (() => {
              throw new ChatUploadLimitPolicyError(
                'layer must be defaults or maximums',
                'INVALID_LIMIT_VALUE'
              )
            })(),
    values,
  }
}
