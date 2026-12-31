import { createHash } from 'node:crypto'
import { sql, type Kysely } from 'kysely'
import type { Database } from '../../config/database'
import { recordChannelObservation } from '../contacts/provenance/channel-observation'

export interface DataChangeFieldProvenance {
  source_ref: string
  quote_or_reason: string
  /** Server-bound version, if the admitted source supplies one. Never supplied by the model. */
  sourceVersion?: string
}

export interface DataChangeObservationInput {
  tenantId: string
  agentId: string
  userId: string | null
  runId: string
  stepId: string
  toolCallId: string
  entity: 'task' | 'contact' | 'contact_company' | 'company' | 'initiative' | 'note' | 'custom_entity_record'
  recordRef: string
  fields: Record<string, unknown>
  fieldProvenance?: Record<string, DataChangeFieldProvenance>
}

function stable(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stable)
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value)
    .filter(([, child]) => child !== undefined).sort(([a], [b]) => a.localeCompare(b))
    .map(([key, child]) => [key, stable(child)]))
  return value
}

function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(stable(value))).digest('hex')
}

/** Persist only after the normal writer confirms the fields; no business mutation happens here. */
export async function persistDataChangeObservations(
  db: Kysely<Database>, input: DataChangeObservationInput,
): Promise<{ count: number; sourced: number; noSource: number }> {
  const fields = Object.entries(input.fields).filter(([, value]) => value !== undefined)
  const contactId = ['contact', 'contact_company'].includes(input.entity)
    ? input.recordRef.replace(/^(?:contact|person):/, '') : null
  if (contactId && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(contactId))
    throw new Error('DATA_CHANGE_OBSERVATION_CONTACT_REFERENCE_INVALID')

  const observations = fields.map(([field, value]) => {
    const source = input.fieldProvenance?.[field]
    if (source && (!source.source_ref.trim() || source.source_ref.length > 2048
      || !source.quote_or_reason.trim() || source.quote_or_reason.length > 1500
      || (source.sourceVersion !== undefined && !source.sourceVersion.trim())))
      throw new Error('DATA_CHANGE_OBSERVATION_SOURCE_INVALID')
    // A capture digest pins what was observed without inventing a provider revision number.
    const version = source ? source.sourceVersion
      ?? `observed_capture:${digest([source.source_ref, source.quote_or_reason])}` : null
    return { field, value, source, version,
      hash: digest([value, source?.source_ref ?? null, source?.quote_or_reason ?? null]) }
  })
  await db.transaction().execute(async trx => {
    for (const observation of observations) {
      const { field, value, source, version, hash } = observation
      const inserted = await sql<{ id: string }>`INSERT INTO public.data_change_field_observation
        (tenant_id, user_id, agent_id, run_id, step_id, tool_call_id, entity, record_ref,
          field_path, value_json, source_status, source_ref, source_version, quote_or_reason, observation_hash)
        VALUES (${input.tenantId}::uuid, ${input.userId}::uuid, ${input.agentId}::uuid,
          ${input.runId}::uuid, ${input.stepId}::uuid, ${input.toolCallId}, ${input.entity}, ${input.recordRef},
          ${field}, ${JSON.stringify(value)}::jsonb, ${source ? 'sourced' : 'no_source'},
          ${source?.source_ref ?? null}, ${version}, ${source?.quote_or_reason ?? null}, ${hash})
        ON CONFLICT (tenant_id, run_id, step_id, tool_call_id, entity, record_ref, field_path)
          DO NOTHING RETURNING id`.execute(trx)
      let observationId = inserted.rows[0]?.id
      let recordedVersion = version
      if (!observationId) {
        const previous = await sql<{ id: string; observation_hash: string; source_version: string | null }>`SELECT id, observation_hash, source_version
          FROM public.data_change_field_observation WHERE tenant_id = ${input.tenantId}::uuid
            AND run_id = ${input.runId}::uuid AND step_id = ${input.stepId}::uuid
            AND tool_call_id = ${input.toolCallId} AND entity = ${input.entity}
            AND record_ref = ${input.recordRef} AND field_path = ${field}`.execute(trx)
        if (previous.rows[0]?.observation_hash !== hash)
          throw new Error('DATA_CHANGE_OBSERVATION_REPLAY_MISMATCH')
        observationId = previous.rows[0].id
        // A retry retains its first capture; re-reading the same source never relabels that observation.
        recordedVersion = previous.rows[0].source_version
      }
      if (contactId) await recordChannelObservation(trx, {
        tenantId: input.tenantId, contactId, fieldPath: field, sourceType: 'provider',
        sourceRef: source?.source_ref ?? `no-source:data.change:${input.runId}:${input.stepId}:${input.toolCallId}`,
        sourceVersion: `${recordedVersion ?? 'no_source'}:observation:${digest([input.runId,input.stepId,input.toolCallId,hash])}`, presence: value === null || value === '' ? 'empty' : 'value',
        valueRaw: value, authority: 'unknown', confirmation: 'unknown',
        // Existing contact observations are tenant-wide. Keep a pointer, never copy a private mail quote.
        extractionLocator: JSON.stringify({ data_change_observation_id: observationId,
          source_status: source ? 'sourced' : 'no_source' }),
      })
    }
  })
  const sourced = observations.filter(observation => observation.source).length
  return { count: observations.length, sourced, noSource: observations.length - sourced }
}
