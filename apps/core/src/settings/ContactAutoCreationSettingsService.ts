import { z } from 'zod'
import { EffectiveSettingsService } from './EffectiveSettingsService'
import { TenantSettingsService } from '../services/TenantSettingsService'
import { AUTO_CONTACT_CREATION_SETTING, autoContactCreationEnabled } from '../services/contacts/auto-create/AutoContactCreationSetting'

export const contactAutoCreationMutationSchema = z.strictObject({
  enabled: z.boolean(), expectedRevision: z.number().int().positive().nullable(),
})

export class ContactAutoCreationSettingsService {
  constructor(private readonly effective = new EffectiveSettingsService(),
    private readonly settings = new TenantSettingsService()) {}

  async read(tenantId: string, editable: boolean) {
    const resolved = await this.effective.resolve({ tenantId, key: AUTO_CONTACT_CREATION_SETTING, editable })
    return { enabled: autoContactCreationEnabled(resolved.value), revision: resolved.revision,
      editable: resolved.editable, source: resolved.source }
  }

  async update(input: { tenantId: string; actorId: string; requestId: string; idempotencyKey: string;
    mutation: z.infer<typeof contactAutoCreationMutationSchema> }) {
    await this.settings.upsertSetting({ tenantId: input.tenantId, key: AUTO_CONTACT_CREATION_SETTING,
      value: { enabled: input.mutation.enabled }, expectedRevision: input.mutation.expectedRevision ?? 0,
      actorId: input.actorId, actorKind: 'user', requestId: input.requestId,
      idempotencyKey: input.idempotencyKey, reason: 'contact_auto_creation_setting_update' })
    return this.read(input.tenantId, true)
  }
}
