export const CHAT_UPLOAD_LIMIT_FIELDS = [
  'maxFilesPerMessage',
  'maxAggregateBytes',
  'maxFileBytes',
] as const

export type ChatUploadLimitField = (typeof CHAT_UPLOAD_LIMIT_FIELDS)[number]

export interface ChatUploadLimitValues {
  maxFilesPerMessage: number
  maxAggregateBytes: number
  maxFileBytes: number
}

export type ChatUploadLimitOverrides = {
  [K in ChatUploadLimitField]: number | null
}

export type ChatUploadLimitSource = 'tenant_override' | 'platform_default' | 'product_default'

export interface EffectiveChatUploadLimitField {
  value: number
  source: ChatUploadLimitSource
  tenantOverride: number | null
  platformDefault: number
  platformMaximum: number
  hardCeiling: number
}

export interface EffectiveChatUploadLimits {
  schemaVersion: 1
  effective: ChatUploadLimitValues
  fields: Record<ChatUploadLimitField, EffectiveChatUploadLimitField>
  tenantOverrides: ChatUploadLimitOverrides
  tenantRevision: number | null
  platformDefaults: ChatUploadLimitValues
  platformMaximums: ChatUploadLimitValues
  platformRevision: number | null
  hardCeilings: ChatUploadLimitValues
  editable: boolean
}

export interface ChatUploadLimitPolicyInput {
  productDefaults: ChatUploadLimitValues
  hardCeilings: ChatUploadLimitValues
  platformDefaults?: Partial<ChatUploadLimitOverrides> | null
  platformMaximums?: Partial<ChatUploadLimitOverrides> | null
  tenantOverrides?: Partial<ChatUploadLimitOverrides> | null
  platformRevision?: number | null
  tenantRevision?: number | null
  editable?: boolean
}

export interface ChatUploadLimitPatch {
  expectedRevision: number
  reason: string
  layer?: 'defaults' | 'maximums'
  values: Partial<ChatUploadLimitOverrides>
}
