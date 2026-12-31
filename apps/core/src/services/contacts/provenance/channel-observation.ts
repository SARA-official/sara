import { sql, type Transaction } from 'kysely'
import type { Database } from '../../../config/database'

export interface ChannelObservationInput {
  tenantId: string
  contactId: string
  channelLinkId?: string | null
  postalAddressId?: string | null
  sourceLinkId?: string | null
  fieldPath: string
  sourceType: 'manual' | 'legacy_import' | 'provider'
  sourceRef: string
  sourceVersion: string
  presence: 'value' | 'empty' | 'missing'
  valueRaw: unknown | null
  valueNorm?: string | null
  confidence?: number | null
  authority: 'unknown' | 'imported' | 'user_confirmed'
  confirmation: 'unknown' | 'confirmed' | 'rejected'
  extractionLocator?: string | null
  validAt?: Date | null
}

/** One immutable observation per field/source/version; retries do not overwrite evidence. */
export async function recordChannelObservation(
  trx: Transaction<Database>,
  input: ChannelObservationInput
): Promise<void> {
  const rawJson = input.presence === 'missing' ? null : JSON.stringify(input.valueRaw)
  await sql`
    INSERT INTO public.contact_field_observation
      (tenant_id, person_id, channel_link_id, postal_address_id, source_link_id,
       field_path, source_type, source_ref, source_version, presence, value_raw,
       value_norm, confidence, authority, confirmation, extraction_locator, valid_at)
    VALUES (${input.tenantId}::uuid, ${input.contactId}::uuid,
      ${input.channelLinkId ?? null}::uuid, ${input.postalAddressId ?? null}::uuid,
      ${input.sourceLinkId ?? null}::uuid, ${input.fieldPath}, ${input.sourceType},
      ${input.sourceRef}, ${input.sourceVersion}, ${input.presence}, ${rawJson}::jsonb,
      ${input.valueNorm ?? null}, ${input.confidence ?? null}, ${input.authority},
      ${input.confirmation}, ${input.extractionLocator ?? null}, ${input.validAt ?? null})
    ON CONFLICT (tenant_id, person_id, field_path, source_type, source_ref, source_version)
    DO NOTHING
  `.execute(trx)
}
