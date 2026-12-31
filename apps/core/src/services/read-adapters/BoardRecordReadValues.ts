import type { BoardEntitySchemaResponse, BoardFieldValueInput } from '@sara/contracts'
import type { EntityValueService } from '../EntityValueService'
import { ReadAdapterRequestError } from './ReadAdapter'

export type BoardRecordValueReader = Pick<EntityValueService, 'readObjectRecords' | 'readObjectValuesBatch'>
type TypeEntry = BoardEntitySchemaResponse['entity_types'][number]

function unavailable(message: string): never {
  throw new ReadAdapterRequestError('invalid_request', message)
}

/** Add readable values using the same record, value and relation readers as the object detail UI. */
export async function readCustomRecordValues(input: {
  reader: BoardRecordValueReader
  tenantId: string
  userId: string
  boardId: string | null
  type: TypeEntry
  rows: readonly Record<string, unknown>[]
}): Promise<Record<string, unknown>[]> {
  if (input.rows.length === 0) return []
  const recordIds = input.rows.map((row) => {
    const recordId = row.id ?? row.record_id
    if (typeof recordId !== 'string') unavailable('Custom record identity is unavailable; retry the record query.')
    return recordId
  })
  const details = await input.reader.readObjectRecords({
    tenantId: input.tenantId, recordIds, requesterKind: 'agent', principalId: input.userId,
  })
  const objectRefIds = recordIds.map((recordId, index) => {
    const detail = details[index]
    const row = input.rows[index]!
    if (!detail?.storage_present || !detail.object_ref_id || detail.record.id !== recordId ||
      detail.record.entity_type_id !== input.type.entity_type.id ||
      (row.object_ref_id !== undefined && row.object_ref_id !== detail.object_ref_id)) {
      unavailable('Custom record identity changed or is unavailable; retry the record query.')
    }
    return detail.object_ref_id
  })
  const values = await input.reader.readObjectValuesBatch({
    tenantId: input.tenantId,
    objectRefIds,
    principalId: input.userId,
    ...(input.boardId === null ? {} : { boardId: input.boardId }),
  })
  return input.rows.map((row, index) =>
    projectCustomRecordValues(row, input.type, details[index]!, values[index]))
}

function projectCustomRecordValues(
  row: Record<string, unknown>,
  type: TypeEntry,
  detail: Awaited<ReturnType<EntityValueService['readObjectRecord']>>,
  values: Awaited<ReturnType<EntityValueService['readObjectValues']>> | undefined
): Record<string, unknown> {
  if (!values?.storage_present || !values.disclosure.subject_present ||
    values.disclosure.entity_type_key !== type.entity_type.key ||
    (values.disclosure.unavailable_reason !== null && values.disclosure.unavailable_reason !== 'no_value_carrying_fields')) {
    unavailable('Custom record values could not be read; missing data does not establish empty fields.')
  }
  const byField = new Map(values.values.map(value => [value.field_id, value]))
  const relations = new Map((detail.relation_targets ?? []).map(group => [group.field_id, group]))
  const fields = type.fields.filter(field => field.scope === 'object' && field.readable &&
    field.archived_at === null && field.retired_in_schema_version === null).map(field => {
    const stored = byField.get(field.id)
    const isTitle = field.id === type.entity_type.title_field_id
    const raw: BoardFieldValueInput | null = isTitle ? { text: detail.record.title } : stored?.value ?? null
    let display: string | null = null
    let resolved = true
    let targets: Array<{ ref: string; title: string | null }> | null | undefined
    let relationCoverage: { complete: boolean; resolved_target_count: number; unresolved_target_count: number | null } | undefined
    if (field.field_type === 'relation') {
      const group = relations.get(field.id)
      const known = group?.targets.map(target => ({
        ref: `${target.object_type}:${target.object_id}`,
        title: /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(target.label) ? null : target.label,
      })) ?? []
      const missingLabels = known.filter(target => target.title === null).length
      const unresolvedCount = group?.unresolved_target_count
      resolved = unresolvedCount === 0 && missingLabels === 0
      relationCoverage = { complete: resolved,
        resolved_target_count: known.length - missingLabels,
        unresolved_target_count: unresolvedCount === undefined ? null : unresolvedCount + missingLabels }
      // Absent/unmeasured groups are unknown, not evidence of an empty relation.
      targets = !resolved && known.length === 0 ? null : known
      display = resolved ? known.map(target => target.title).join(', ') : null
    } else if (field.field_type === 'select' || field.field_type === 'status' || field.field_type === 'multi_select') {
      const keys = stored?.option_keys.length ? stored.option_keys
        : raw?.option_keys ?? (raw?.option_key ? [raw.option_key] : [])
      const labels = keys.map(key => field.options.find(option => option.key === key)?.label ?? null)
      resolved = labels.every(label => label !== null)
      display = resolved && labels.length > 0 ? labels.join(', ') : null
    } else if (raw !== null) {
      const value = raw.text ?? raw.number ?? raw.boolean ?? raw.date ?? raw.datetime ?? null
      display = value === null ? null : String(value)
      if (raw.date && raw.date_end) display = `${raw.date} – ${raw.date_end}`
    }
    return { key: field.key, name: field.name, field_type: field.field_type,
      value: raw, display_value: display, value_resolved: resolved, changed_at: stored?.updated_at ?? null,
      config_json: field.config_json, ...(targets === undefined ? {} : { targets }),
      ...(relationCoverage === undefined ? {} : { relation_coverage: relationCoverage }) }
  })
  const changedAt = fields.reduce<string | null>((latest, field) => {
    const timestamp = field.changed_at
    if (timestamp !== null && (latest === null || Date.parse(timestamp) > Date.parse(latest))) {
      return timestamp
    }
    return latest
  }, null)
  return { ...row, title: detail.record.title, record_version: detail.record.record_version,
    changed_at: changedAt, fields, status: fields.filter(field => field.field_type === 'status').map(field => ({
      name: field.name, value: field.display_value, changed_at: field.changed_at,
    })) }
}
