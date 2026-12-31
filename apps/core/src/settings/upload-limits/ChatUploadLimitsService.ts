import {
  CHAT_UPLOAD_HARD_MAX_AGGREGATE_BYTES,
  CHAT_UPLOAD_HARD_MAX_FILE_BYTES,
  CHAT_UPLOAD_HARD_MAX_FILES_PER_MESSAGE,
} from '@sara/contracts'
import { platformControlSettingsService } from '../PlatformControlSettingsService'
import { tenantSettingsService } from '../../services/TenantSettingsService'
import { resolveChatUploadLimitPolicy } from './policy'
import type {
  ChatUploadLimitOverrides,
  ChatUploadLimitPatch,
  ChatUploadLimitValues,
  EffectiveChatUploadLimits,
} from './types'

const CURRENT_LIMITS: ChatUploadLimitValues = {
  maxFilesPerMessage: CHAT_UPLOAD_HARD_MAX_FILES_PER_MESSAGE,
  maxAggregateBytes: CHAT_UPLOAD_HARD_MAX_AGGREGATE_BYTES,
  maxFileBytes: CHAT_UPLOAD_HARD_MAX_FILE_BYTES,
}

interface StoredPlatformPolicy {
  defaults?: Partial<ChatUploadLimitOverrides>
  maximums?: Partial<ChatUploadLimitOverrides>
}

function mergeOverrides(
  current: Partial<ChatUploadLimitOverrides> | null | undefined,
  patch: Partial<ChatUploadLimitOverrides>
): ChatUploadLimitOverrides {
  const valueFor = (field: keyof ChatUploadLimitOverrides): number | null =>
    Object.prototype.hasOwnProperty.call(patch, field)
      ? (patch[field] ?? null)
      : (current?.[field] ?? null)
  return {
    maxFilesPerMessage: valueFor('maxFilesPerMessage'),
    maxAggregateBytes: valueFor('maxAggregateBytes'),
    maxFileBytes: valueFor('maxFileBytes'),
  }
}

export class ChatUploadLimitsService {
  async getTenantPolicy(input: {
    tenantId: string
    editable: boolean
  }): Promise<EffectiveChatUploadLimits> {
    const [platform, tenant] = await Promise.all([
      platformControlSettingsService.get<StoredPlatformPolicy>('chat_upload_limits'),
      tenantSettingsService.getSettingRecord<Partial<ChatUploadLimitOverrides>>(
        input.tenantId,
        'chat_upload_limits'
      ),
    ])
    return resolveChatUploadLimitPolicy({
      productDefaults: CURRENT_LIMITS,
      hardCeilings: CURRENT_LIMITS,
      platformDefaults: platform?.value.defaults,
      platformMaximums: platform?.value.maximums,
      tenantOverrides: tenant?.value,
      platformRevision: platform?.revision ?? 0,
      tenantRevision: tenant?.revision ?? 0,
      editable: input.editable,
    })
  }

  async updateTenantPolicy(input: {
    tenantId: string
    actorId: string
    requestId: string
    patch: ChatUploadLimitPatch
  }): Promise<EffectiveChatUploadLimits> {
    if (input.patch.layer) {
      const error = new Error('Tenant limit patches do not accept a platform layer.')
      Object.assign(error, { code: 'INVALID_SETTING_RELATIONSHIP' })
      throw error
    }
    const current = await tenantSettingsService.getSettingRecord<Partial<ChatUploadLimitOverrides>>(
      input.tenantId,
      'chat_upload_limits'
    )
    const value = mergeOverrides(current?.value, input.patch.values)
    const platform =
      await platformControlSettingsService.get<StoredPlatformPolicy>('chat_upload_limits')
    // Validate all relationships before the revisioned write.
    resolveChatUploadLimitPolicy({
      productDefaults: CURRENT_LIMITS,
      hardCeilings: CURRENT_LIMITS,
      platformDefaults: platform?.value.defaults,
      platformMaximums: platform?.value.maximums,
      tenantOverrides: value,
    })
    await tenantSettingsService.upsertSetting({
      tenantId: input.tenantId,
      key: 'chat_upload_limits',
      value,
      actorId: input.actorId,
      actorKind: 'user',
      expectedRevision: input.patch.expectedRevision,
      reason: input.patch.reason,
      requestId: input.requestId,
    })
    return this.getTenantPolicy({ tenantId: input.tenantId, editable: false })
  }

  async getPlatformPolicy(input: { editable: boolean }): Promise<EffectiveChatUploadLimits> {
    const platform =
      await platformControlSettingsService.get<StoredPlatformPolicy>('chat_upload_limits')
    return resolveChatUploadLimitPolicy({
      productDefaults: CURRENT_LIMITS,
      hardCeilings: CURRENT_LIMITS,
      platformDefaults: platform?.value.defaults,
      platformMaximums: platform?.value.maximums,
      platformRevision: platform?.revision ?? 0,
      tenantRevision: 0,
      editable: input.editable,
    })
  }

  async updatePlatformPolicy(input: {
    actorId: string
    requestId: string
    patch: ChatUploadLimitPatch
  }): Promise<EffectiveChatUploadLimits> {
    const current =
      await platformControlSettingsService.get<StoredPlatformPolicy>('chat_upload_limits')
    const layer = input.patch.layer ?? 'defaults'
    const value: StoredPlatformPolicy = {
      defaults: mergeOverrides(
        current?.value.defaults,
        layer === 'defaults' ? input.patch.values : {}
      ),
      maximums: mergeOverrides(
        current?.value.maximums,
        layer === 'maximums' ? input.patch.values : {}
      ),
    }
    resolveChatUploadLimitPolicy({
      productDefaults: CURRENT_LIMITS,
      hardCeilings: CURRENT_LIMITS,
      platformDefaults: value.defaults,
      platformMaximums: value.maximums,
    })
    await platformControlSettingsService.update({
      key: 'chat_upload_limits',
      value: value as Record<string, unknown>,
      expectedRevision: input.patch.expectedRevision,
      reason: input.patch.reason,
      actorId: input.actorId,
      requestId: input.requestId,
    })
    return this.getPlatformPolicy({ editable: false })
  }
}

export const chatUploadLimitsService = new ChatUploadLimitsService()
