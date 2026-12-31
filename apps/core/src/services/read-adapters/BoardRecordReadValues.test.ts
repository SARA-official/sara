import { describe, expect, it, vi } from 'vitest'
import type { BoardEntitySchemaResponse } from '@sara/contracts'
import { readCustomRecordValues, type BoardRecordValueReader } from './BoardRecordReadValues'

const tenantId = '00000000-0000-4000-8000-000000000001'
const userId = '10000000-0000-4000-8000-000000000001'
const recordId = '20000000-0000-4000-8000-000000000001'
const objectRefId = '30000000-0000-4000-8000-000000000001'
const typeId = '40000000-0000-4000-8000-000000000001'
const targetId = '50000000-0000-4000-8000-000000000001'
const statusChangedAt = '2026-12-02T21:32:29Z'
const valueChangedAt = '2026-12-02T21:32:29.492Z'
const type = {
  entity_type: { id: typeId, key: 'lead', title_field_id: 'title' },
  fields: [
    { id: 'title', key: 'title', name: 'Titel', field_type: 'text' },
    { id: 'status', key: 'state', name: 'Status', field_type: 'status', options: [{ key: 'offer', label: 'Angebot' }] },
    { id: 'value', key: 'value', name: 'Wert', field_type: 'number', config_json: { format: 'currency', numeric_unit: { kind: 'minor_units', currency: 'EUR', scale: 0 } } },
    { id: 'contact', key: 'contact', name: 'Kontakt', field_type: 'relation' },
    { id: 'hidden', key: 'hidden', name: 'Hidden', field_type: 'text', readable: false },
  ].map(field => ({ scope: 'object', readable: true, archived_at: null,
    retired_in_schema_version: null, config_json: {}, options: [], ...field })),
} as unknown as BoardEntitySchemaResponse['entity_types'][number]

function reader(overrides: { missingOption?: boolean; missingLabel?: boolean; unavailable?: boolean } = {}) {
  return {
    readObjectRecords: vi.fn().mockImplementation(async ({ recordIds }) => recordIds.map((id: string) => ({
      storage_present: true, object_ref_id: id.replace(/^2/, '3'),
      record: { id, entity_type_id: typeId, title: 'TEST Lead', record_version: '7' },
      relation_targets: [{ field_id: 'contact', unresolved_target_count: 0, targets: [{ object_type: 'contact', object_id: targetId,
        label: overrides.missingLabel ? targetId : 'TEST Kontakt' }] }],
    }))),
    readObjectValuesBatch: vi.fn().mockImplementation(async ({ objectRefIds }) => objectRefIds.map(() => ({
      storage_present: !overrides.unavailable,
      disclosure: { subject_present: true, entity_type_key: 'lead', unavailable_reason: null },
      values: [
        { field_id: 'status', value: { option_key: overrides.missingOption ? 'unknown' : 'offer' }, option_keys: [overrides.missingOption ? 'unknown' : 'offer'], updated_at: statusChangedAt },
        { field_id: 'value', value: { number: 5000 }, option_keys: [], updated_at: valueChangedAt },
        { field_id: 'hidden', value: { text: 'Private' }, option_keys: [], updated_at: '2026-12-02T22:00:00Z' },
      ],
    }))),
  } as unknown as BoardRecordValueReader & { readObjectRecords: ReturnType<typeof vi.fn>; readObjectValuesBatch: ReturnType<typeof vi.fn> }
}
const run = async (port: BoardRecordValueReader) => (await readCustomRecordValues({
  reader: port, tenantId, userId, boardId: null, type, rows: [{ id: recordId, object_ref_id: objectRefId }],
}))[0]!

describe('readable custom record fields', () => {
  it('returns names and typed values for ten records through one call to each batch reader', async () => {
    const port = reader()
    const rows = Array.from({ length: 10 }, (_, index) => {
      const id = `20000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`
      return { id, object_ref_id: id.replace(/^2/, '3') }
    })
    const results = await readCustomRecordValues({ reader: port, tenantId, userId, boardId: null, type, rows })
    expect(results.map((result) => result.id)).toEqual(rows.map((row) => row.id))
    for (const result of results) {
      expect(result.record_version).toBe('7')
      expect(result.status).toEqual([{ name: 'Status', value: 'Angebot', changed_at: statusChangedAt }])
      expect(result.fields).toMatchObject([
        { key: 'title', name: 'Titel', display_value: 'TEST Lead' },
        { key: 'state', name: 'Status', display_value: 'Angebot' },
        { key: 'value', name: 'Wert', value: { number: 5000 }, display_value: '5000', config_json: { format: 'currency' } },
        { key: 'contact', name: 'Kontakt', display_value: 'TEST Kontakt', targets: [{ ref: `contact:${targetId}`, title: 'TEST Kontakt' }] },
      ])
      expect((result.fields as Array<{ display_value: string }>).map(field => field.display_value).join(' ')).not.toMatch(/[0-9a-f]{8}-[0-9a-f-]{27,}/i)
      expect(JSON.stringify(result.fields)).not.toContain('Private')
    }
    expect(port.readObjectRecords).toHaveBeenCalledTimes(1)
    expect(port.readObjectRecords).toHaveBeenCalledWith({
      tenantId, recordIds: rows.map((row) => row.id), requesterKind: 'agent', principalId: userId,
    })
    expect(port.readObjectValuesBatch).toHaveBeenCalledTimes(1)
    expect(port.readObjectValuesBatch).toHaveBeenCalledWith({
      tenantId, objectRefIds: rows.map((row) => row.object_ref_id), principalId: userId,
    })
  })
  it('returns the stored field timestamps and uses the latest visible one for the record', async () => {
    const result = await run(reader())
    expect(result.changed_at).toBe(valueChangedAt)
    expect(result.fields).toMatchObject([
      { key: 'title', changed_at: null },
      { key: 'state', changed_at: statusChangedAt },
      { key: 'value', changed_at: valueChangedAt },
      { key: 'contact', changed_at: null },
    ])
    expect(result.status).toEqual([{ name: 'Status', value: 'Angebot', changed_at: statusChangedAt }])
  })
  it('does not turn unavailable labels into ids or invent option names', async () => {
    const result = await run(reader({ missingOption: true, missingLabel: true }))
    expect(result.fields).toMatchObject([
      {}, { display_value: null, value_resolved: false }, {},
      { display_value: null, value_resolved: false, targets: [{ title: null }] },
    ])
  })
  it.each(['missing array', 'missing group', 'unmeasured group', 'unresolved target'])
  ('never claims an empty relation for %s', async scenario => {
    const port = reader()
    const [detail] = await port.readObjectRecords({ recordIds: [recordId] } as never)
    if (scenario === 'missing array') delete detail.relation_targets
    if (scenario === 'missing group') detail.relation_targets = []
    if (scenario === 'unmeasured group') detail.relation_targets = [{ field_id: 'contact', targets: [] }]
    if (scenario === 'unresolved target') detail.relation_targets = [{ field_id: 'contact', targets: [], unresolved_target_count: 1 }]
    port.readObjectRecords.mockResolvedValue([detail])
    const result = await run(port)
    expect(result.fields).toMatchObject([{}, {}, {}, { display_value: null,
      value_resolved: false, targets: null, relation_coverage: { complete: false,
        unresolved_target_count: scenario === 'unresolved target' ? 1 : null } }])
  })
  it('distinguishes a measured empty relation from missing coverage', async () => {
    const port = reader()
    const [detail] = await port.readObjectRecords({ recordIds: [recordId] } as never)
    detail.relation_targets = [{ field_id: 'contact', targets: [], unresolved_target_count: 0 }]
    port.readObjectRecords.mockResolvedValue([detail])
    expect((await run(port)).fields).toMatchObject([{}, {}, {}, { display_value: '',
      value_resolved: true, targets: [], relation_coverage: { complete: true, unresolved_target_count: 0 } }])
  })
  it('keeps known names but marks a partly resolved relation incomplete', async () => {
    const port = reader()
    const [detail] = await port.readObjectRecords({ recordIds: [recordId] } as never)
    detail.relation_targets[0].unresolved_target_count = 1
    port.readObjectRecords.mockResolvedValue([detail])
    expect((await run(port)).fields).toMatchObject([{}, {}, {}, { display_value: null,
      value_resolved: false, targets: [{ title: 'TEST Kontakt' }],
      relation_coverage: { complete: false, resolved_target_count: 1, unresolved_target_count: 1 } }])
  })
  it('refuses unavailable values instead of reporting empty fields', async () => {
    await expect(run(reader({ unavailable: true }))).rejects.toMatchObject({ code: 'invalid_request' })
  })
  it('retains exact Board membership context on a Board-scoped read', async () => {
    const port = reader()
    await readCustomRecordValues({ reader: port, tenantId, userId, boardId: 'board', type,
      rows: [{ id: recordId, object_ref_id: objectRefId }] })
    expect(port.readObjectValuesBatch).toHaveBeenCalledWith({ tenantId, objectRefIds: [objectRefId], principalId: userId, boardId: 'board' })
  })
  it('refuses a mismatched type or changed object reference', async () => {
    const port = reader()
    await expect(readCustomRecordValues({ reader: port, tenantId, userId, boardId: null, type,
      rows: [{ id: recordId, object_ref_id: 'different-reference' }] })).rejects.toMatchObject({ code: 'invalid_request' })
    expect(port.readObjectValuesBatch).not.toHaveBeenCalled()
  })
})
