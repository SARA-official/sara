import { getApiBaseUrl } from '@/lib/api-config'
import { authFetch } from '@/lib/auth-utils'

export type ChatUploadLimitField = 'maxFilesPerMessage' | 'maxAggregateBytes' | 'maxFileBytes'

export type ChatUploadLimitSource = 'tenant_override' | 'platform_default' | 'product_default'

export interface ChatUploadLimitValues {
  maxFilesPerMessage: number
  maxAggregateBytes: number
  maxFileBytes: number
}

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
  tenantOverrides: Record<ChatUploadLimitField, number | null>
  tenantRevision: number | null
  platformDefaults: ChatUploadLimitValues
  platformMaximums: ChatUploadLimitValues
  platformRevision: number | null
  hardCeilings: ChatUploadLimitValues
  editable: boolean
}

export interface UploadQuotaUsage {
  schemaVersion: 1
  measuredAt: string
  usage: {
    storageLogicalBytes: number
    storageObjectCount: number
    activeDraftBytes: number
    activeDraftCount: number
    reservedBytes: number
    concurrentRequests: number
    ingressBytes24h: number
    reclaimPending: number
    reclaimFailed: number
  }
  quotas: {
    storageLogicalBytes: number
    storageObjectCount: number
    activeDraftBytes: number
    activeDraftCount: number
    dailyIngressBytes: number
    concurrentRequests: number
  }
}

export async function getEffectiveChatUploadLimits(): Promise<EffectiveChatUploadLimits> {
  const response = await authFetch(`${getApiBaseUrl()}/api/settings/limits/chat-upload`)
  if (!response.ok) {
    const payload = await response.json().catch(() => null)
    const message =
      payload && typeof payload === 'object' && 'error' in payload
        ? String((payload as { error: unknown }).error)
        : `Request failed (${response.status})`
    throw new Error(message)
  }
  return (await response.json()) as EffectiveChatUploadLimits
}

export async function getPlatformChatUploadLimits(): Promise<EffectiveChatUploadLimits> {
  const response = await authFetch(`${getApiBaseUrl()}/api/admin/settings/limits/chat-upload`)
  if (!response.ok) {
    const payload = await response.json().catch(() => null)
    const message =
      payload && typeof payload === 'object' && 'error' in payload
        ? String((payload as { error: unknown }).error)
        : `Request failed (${response.status})`
    throw new Error(message)
  }
  return (await response.json()) as EffectiveChatUploadLimits
}

export async function getUploadQuotaUsage(): Promise<UploadQuotaUsage> {
  const response = await authFetch(`${getApiBaseUrl()}/api/settings/limits/upload-usage`)
  if (!response.ok) {
    const payload = await response.json().catch(() => null)
    const message =
      payload && typeof payload === 'object' && 'error' in payload
        ? String((payload as { error: unknown }).error)
        : `Request failed (${response.status})`
    throw new Error(message)
  }
  return (await response.json()) as UploadQuotaUsage
}
