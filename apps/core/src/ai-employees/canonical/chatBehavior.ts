import type { Kysely } from 'kysely'
import { modelRuntimeCache } from '../../ai-runtime/ModelRuntimeCache'
import { getDatabase } from '../../config/database'
import { TenantSettingsService } from '../../services/TenantSettingsService'

export const CHAT_BEHAVIOR_SETTING_KEY = 'chat_behavior'
// Optional owner-authored Chat preferences; identity and mechanics live in canonical code.
// Understanding-only mechanics stay with their utility consumer.
export const DEFAULT_CHAT_BEHAVIOR =
  'Follow the owner-authored voice and the shared SARA rules.'

export interface EffectiveChatBehavior {
  revision: number
  instruction: {
    effective_text: string
    is_default: boolean
    editor_location: '/automations?process=chat'
  }
  sources: Record<string, never>
  writes: Record<string, never>
}
type Settings = Pick<TenantSettingsService, 'getSettingRecord' | 'upsertSetting'>

export async function loadChatBehavior(
  tenantId: string,
  db: Kysely<any> = getDatabase(),
  settings?: Settings
): Promise<EffectiveChatBehavior> {
  const load = async (): Promise<EffectiveChatBehavior> => {
    const record = await (settings ?? new TenantSettingsService(db)).getSettingRecord<{ instruction?: string }>(
      tenantId,
      CHAT_BEHAVIOR_SETTING_KEY
    )
    // Missing/reset is the default. A failed or corrupt configured read is unavailable, never a
    // successful default resolution that would silently discard the owner's instruction.
    const value = record ? record.value : {}
    if (
      !value ||
      typeof value !== 'object' ||
      Array.isArray(value) ||
      ('instruction' in value && (typeof value.instruction !== 'string' || !value.instruction.trim()))
    ) {
      throw new Error('CHAT_BEHAVIOR_INVALID')
    }
    return {
      revision: record?.revision ?? 0,
      instruction: {
        effective_text: value.instruction ?? DEFAULT_CHAT_BEHAVIOR,
        is_default: value.instruction === undefined,
        editor_location: '/automations?process=chat',
      },
      sources: {},
      writes: {},
    }
  }
  // Injected readers are separate authorities, never seed the persisted configuration cache.
  return settings ? load() : modelRuntimeCache.read({
    db, tenantId, domain: 'chat_constants', key: 'chat_behavior', load,
  })
}

export async function updateChatBehavior(
  input: {
    tenantId: string
    userId: string
    expectedRevision: number
    operation: 'set' | 'reset'
    instruction?: string
  },
  db: Kysely<any> = getDatabase(),
  settings: Settings = new TenantSettingsService(db)
) {
  if (
    input.operation === 'set' &&
    (!input.instruction?.trim() || input.instruction.length > 12_000)
  ) {
    throw new Error('CHAT_BEHAVIOR_INVALID')
  }
  await settings.upsertSetting({
    tenantId: input.tenantId,
    key: CHAT_BEHAVIOR_SETTING_KEY,
    value: input.operation === 'reset' ? {} : { instruction: input.instruction! },
    actorId: input.userId,
    actorKind: 'user',
    expectedRevision: input.expectedRevision,
    reason: input.operation === 'reset' ? 'chat_behavior_reset' : 'chat_behavior_update',
  })
  return loadChatBehavior(input.tenantId, db, settings)
}
