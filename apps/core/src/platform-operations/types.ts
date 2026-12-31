import type { ProcessActionRisk, ProcessFutureActionId } from '../processes/processStatusVocabulary'

export const PLATFORM_OPERATION_SCOPES = ['platform', 'tenant', 'account', 'object'] as const
export type PlatformOperationScope = (typeof PLATFORM_OPERATION_SCOPES)[number]

export const PLATFORM_OPERATION_CATEGORIES = [
  'runtime',
  'heartbeat',
  'import',
  'asset',
  'knowledge',
  'communication',
  'admin',
  'legacy',
] as const
export type PlatformOperationCategory = (typeof PLATFORM_OPERATION_CATEGORIES)[number]

export const PLATFORM_OPERATION_VISIBILITIES = [
  'platform_admin_only',
  'tenant_admin_visible',
  'hidden',
] as const
export type PlatformOperationVisibility = (typeof PLATFORM_OPERATION_VISIBILITIES)[number]

export const PLATFORM_OPERATION_MODES = [
  'read_only_now',
  'future_actionable',
  'deprecated',
] as const
export type PlatformOperationMode = (typeof PLATFORM_OPERATION_MODES)[number]

export interface PlatformOperationFutureAction {
  id: ProcessFutureActionId
  label: string
  risk: ProcessActionRisk
  requiresApproval: boolean
  implemented: false
}

export interface PlatformOperationRegistryEntry {
  id: string
  label: string
  description: string
  scope: PlatformOperationScope
  category: PlatformOperationCategory
  ownerService: string
  currentApiSurfaces: string[]
  currentUiSurfaces: string[]
  relatedProcessFamilies: string[]
  supportsTenantScope: boolean
  visibility: PlatformOperationVisibility
  mode: PlatformOperationMode
  futureActions: PlatformOperationFutureAction[]
  notes: string
}

export interface PlatformOperationsRegistryResponse {
  generated_at: string
  version: 1
  entries: PlatformOperationRegistryEntry[]
  summary: {
    total: number
    by_category: Record<PlatformOperationCategory, number>
    by_scope: Record<PlatformOperationScope, number>
    future_actionable: number
  }
}
