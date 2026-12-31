import { describe, expect, it, vi } from 'vitest'
vi.mock('../../../config/env', () => ({ env: {} }))
vi.mock('../../../config/env-loader', () => ({ loadEnv: () => ({ NODE_ENV: 'test' }) }))
vi.mock('../../../coreengine/coreEngine', () => ({ coreEngine: { execute: vi.fn() } }))
vi.mock('../../../services/EntitySchemaService', () => ({ EntitySchemaService: class {} }))
vi.mock('../../../services/EntityValueService', () => ({ EntityValueService: class {} }))
vi.mock('../../../services/TenantAccessService', () => ({ tenantAccessService: {} }))
vi.mock('../tools/executor/capabilityTools', () => ({ getCanonicalAgentToolDispatchRefusal: vi.fn() }))
import type { BoardEntityField } from '@sara/contracts'
import type { CanonicalAgentExecutorInput } from '../tools/executor/shared'
import { customRecordChangeIdempotencyKey, customRecordFieldValue, executeCustomRecordChange, type CustomRecordChangePorts } from './customRecordChange'
import { dataChangeSchema } from '../tools/schemas'

const tenant = '00000000-0000-4000-8000-000000000001'
const typeId = '10000000-0000-4000-8000-000000000001'
const recordId = '20000000-0000-4000-8000-000000000001'
const objectRef = '30000000-0000-4000-8000-000000000001'
function field(key: string, fieldType: BoardEntityField['field_type'], extra = {}): BoardEntityField {
  return { id: `${key}-id`, key, name: key, field_type: fieldType, scope: 'object', writable: true,
    readable: true, is_system: false, is_required: false, archived_at: null, retired_in_schema_version: null,
    config_json: {}, options: [], ...extra } as unknown as BoardEntityField
}
const fields = [field('title', 'text'), field('value', 'number'), field('status', 'status', {
  options: [{ key: 'new', label: 'Neu' }, { key: 'offer', label: 'Angebot' }],
}), field('contact', 'relation', { config_json: { target_entity_type_keys: ['contact'] } })]
const record = { id: recordId, title: 'TEST Lead', entity_type_id: typeId, record_version: '3', archived_at: null }
const valueToken = { value_id: '40000000-0000-4000-8000-000000000001', value_revision: '7' }
const statusToken = { value_id: '40000000-0000-4000-8000-000000000002', value_revision: '2' }
function writeState() {
  return { storage_present: true, object_ref_id: objectRef, record, editable_cells: [
    { field_id: 'value-id', scope: 'object', field_type: 'number', value: { number: 5000 }, token: valueToken },
    { field_id: 'status-id', scope: 'object', field_type: 'status', value: { option_key: 'new' }, token: statusToken },
  ] }
}
function input(change = { entity: 'custom_entity_record', fields: { entity_type_id: typeId, title: 'TEST Lead', value: 5000, status: 'Neu' } }): CanonicalAgentExecutorInput {
  return { tenantId: tenant, agentId: 'agent', userId: 'owner', toolName: 'board_create',
    payload: { operation: 'data.change', arguments: change }, runtime: {
      dataChangeContract: true, chatThreadId: 'thread', chatTurnId: 'turn', sessionId: 'session', runId: 'run', stepId: 'step',
    } } as CanonicalAgentExecutorInput
}
function harness() {
  const execute = vi.fn(async (command: any) => ({ status: 'success', action_log_id: `audit-${command.raw_intent.intent}`,
    execution: { status: 'executed' }, errors: [], data: [{ type: `${command.raw_intent.intent}.result`,
      record: { ...record, title: command.raw_intent.payload.title ?? record.title, record_version: '4' } }] }))
  const ports = {
    schema: { readSchema: vi.fn(async () => ({ storage_present: true, entity_types: [{
      entity_type: { id: typeId, key: 'lead', entity_kind: 'custom', status: 'active', archived_at: null,
        title_field_id: 'title-id', schema_version: 12 }, fields,
      disclosure: { resolved: true, unavailable_reason: null },
    }] })) },
    records: { readObjectRecord: vi.fn(async (request: any) => request.requesterKind === 'human'
      ? writeState() : { storage_present: true, object_ref_id: objectRef, record }) },
    access: { resolveTenantContext: vi.fn(async () => ({ tenantId: tenant, tenantRole: 'user' })) },
    dispatchRefusal: vi.fn(async () => null), relationTarget: vi.fn(async () => ({ id: 'contact-ref', typeKey: 'contact' })), execute,
  }
  return { ports: ports as unknown as CustomRecordChangePorts, mocks: ports, execute }
}
const run = async (request: CanonicalAgentExecutorInput, ports: CustomRecordChangePorts) => JSON.parse(await executeCustomRecordChange({} as never, request, ports))
const update = (changes: Record<string, unknown>) => input({ entity: 'custom_entity_record',
  reference: `custom_entity_record:${recordId}`, fields: { record_version: '3', ...changes } } as any)

describe('existing data.change custom record engine mapping', () => {
  it('creates three records with typed values and existing instant intent, with Chat audit source', async () => {
    for (let i = 0; i < 3; i++) {
      const h = harness()
      const request = input()
      request.runtime!.stepId = `create-${i}`
      const result = await run(request, h.ports)
      expect(result).toMatchObject({ outcome: 'executed', id: recordId, record_version: '4', audit_origin: 'SARA, Chat',
        display_labels: { de: { name: 'TEST Lead' } } })
      expect(h.execute).toHaveBeenCalledTimes(1)
      expect(h.execute.mock.calls[0]![0]).toMatchObject({ source: 'chat', actor: { type: 'agent', id: 'agent' },
        tenant_id: tenant, raw_intent: { intent: 'boards.records.create', payload: { entity_type_id: typeId,
          expected_schema_version: 12, title: 'TEST Lead', initial_values: [
            { field: { scope: 'object', field_id: 'value-id' }, value: { number: 5000 } },
            { field: { scope: 'object', field_id: 'status-id' }, value: { option_key: 'new' } },
          ] } } })
    }
  })
  it('updates through record CAS and values.set, preserving the actual record title', async () => {
    const h = harness()
    const result = await run(update({ status: 'Angebot' }), h.ports)
    expect(result.outcome).toBe('executed')
    expect(h.execute.mock.calls.map(call => call[0].raw_intent)).toEqual([
      { intent: 'boards.records.update', payload: { record_id: recordId, expected_record_version: '3', title: 'TEST Lead' } },
      { intent: 'boards.values.set', payload: { object_ref_id: objectRef, field_id: 'status-id',
        value: { option_key: 'offer' }, expected: statusToken, expected_schema_version: 12 } },
    ])
    expect(h.execute.mock.calls[0]![0].idempotency_key).not.toBe(h.execute.mock.calls[1]![0].idempotency_key)
    expect(h.mocks.records.readObjectRecord).toHaveBeenNthCalledWith(1, { tenantId: tenant, recordId, requesterKind: 'agent', principalId: 'owner' })
    expect(h.mocks.records.readObjectRecord).toHaveBeenNthCalledWith(2, { tenantId: tenant, recordId, requesterKind: 'human', principalId: 'owner' })
    expect(JSON.stringify(result)).not.toContain(statusToken.value_id)
    expect(JSON.stringify(result)).not.toContain('value_revision')
  })
  it('passes expected null only when the canonical reader observed an empty cell', async () => {
    const h = harness()
    h.mocks.records.readObjectRecord.mockImplementation(async (request: any) => request.requesterKind === 'human'
      ? { ...writeState(), editable_cells: [{ field_id: 'value-id', scope: 'object', field_type: 'number', value: null, token: null }] } as any
      : { storage_present: true, object_ref_id: objectRef, record })
    const result = await run(update({ value: 5000 }), h.ports)
    expect(result.outcome).toBe('executed')
    expect(h.execute.mock.calls[1]![0].raw_intent).toEqual({ intent: 'boards.values.set', payload: {
      object_ref_id: objectRef, field_id: 'value-id', value: { number: 5000 }, expected: null, expected_schema_version: 12,
    } })
  })
  it.each([
    ['missing storage', { storage_present: false }],
    ['wrong object ref', { object_ref_id: 'other-ref' }],
    ['wrong record', { record: { ...record, id: 'other-record' } }],
    ['wrong type', { record: { ...record, entity_type_id: 'other-type' } }],
    ['archived record', { record: { ...record, archived_at: '2026-11-09T00:00:00Z' } }],
    ['changed version', { record: { ...record, record_version: '4' } }],
    ['no editable state', { editable_cells: undefined }],
    ['missing changed field', { editable_cells: [] }],
    ['wrong field scope', { editable_cells: [{ ...writeState().editable_cells[0]!, scope: 'board_membership' }] }],
    ['wrong field type', { editable_cells: [{ ...writeState().editable_cells[0]!, field_type: 'text' }] }],
    ['invalid token id', { editable_cells: [{ ...writeState().editable_cells[0]!, token: { ...valueToken, value_id: 'invalid' } }] }],
    ['invalid token revision', { editable_cells: [{ ...writeState().editable_cells[0]!, token: { ...valueToken, value_revision: '0' } }] }],
    ['missing token', { editable_cells: [{ ...writeState().editable_cells[0]!, token: undefined }] }],
    ['unobserved empty cell', { editable_cells: [{ ...writeState().editable_cells[0]!, token: null }] }],
    ['duplicate changed field', { editable_cells: [writeState().editable_cells[0]!, writeState().editable_cells[0]!] }],
  ])('rejects %s write state before the record CAS or any other effect', async (_name, state) => {
    const h = harness()
    h.mocks.records.readObjectRecord.mockImplementation(async (request: any) => request.requesterKind === 'human'
      ? { ...writeState(), ...state } as any : { storage_present: true, object_ref_id: objectRef, record })
    const result = await run(update({ value: 5000 }), h.ports)
    expect(result.outcome).toBe('rejected')
    expect(h.execute).not.toHaveBeenCalled()
    expect(result.commands).toBeUndefined()
  })
  it('validates all value tokens before committing even the record version fence', async () => {
    const h = harness()
    h.mocks.records.readObjectRecord.mockImplementation(async (request: any) => request.requesterKind === 'human'
      ? { ...writeState(), editable_cells: [writeState().editable_cells[0]!] } as any
      : { storage_present: true, object_ref_id: objectRef, record })
    expect((await run(update({ value: 7500, status: 'Angebot' }), h.ports)).outcome).toBe('rejected')
    expect(h.execute).not.toHaveBeenCalled()
  })
  it.each([
    [{ status: 'Fantasie' }, 'Valid options: Neu (new), Angebot (offer)'],
    [{ invented: 'x' }, 'Valid fields:'], [{ value: 'not a number' }, 'Invalid value'],
    [{ contact: 'contact:missing' }, 'Invalid or unavailable relation'],
  ])('rejects %j before every mutation', async (changes, reason) => {
    const h = harness()
    if ('contact' in changes) h.mocks.relationTarget.mockResolvedValue(null as any)
    const result = await run(update(changes), h.ports)
    expect(result.outcome).toBe('rejected')
    expect(result.message).toContain(reason)
    expect(h.execute).not.toHaveBeenCalled()
  })
  it('maps an authorized relation through the existing relation intent', async () => {
    const h = harness()
    await run(update({ contact: `contact:${recordId}` }), h.ports)
    expect(h.execute.mock.calls[1]![0].raw_intent).toEqual({ intent: 'boards.relations.set', payload: {
      source_object_ref_id: objectRef, field_id: 'contact-id', target_object_ref_ids: ['contact-ref'],
    } })
  })
  it('rejects stale record versions without refreshing them or performing writes', async () => {
    const h = harness()
    const result = await run(update({ record_version: '2', status: 'Angebot' }), h.ports)
    expect(result.error_code).toBe('CONFLICT')
    expect(h.execute).not.toHaveBeenCalled()
  })
  it('rejects viewer writes before engine execution', async () => {
    const h = harness()
    h.mocks.access.resolveTenantContext.mockResolvedValue({ tenantId: tenant, tenantRole: 'viewer' })
    expect((await run(input(), h.ports)).error_code).toBe('PERMISSION_DENIED')
    expect(h.execute).not.toHaveBeenCalled()
  })
  it('keeps the fresh pinned capability refusal and tenant mismatch fail closed', async () => {
    const h = harness()
    h.mocks.dispatchRefusal.mockResolvedValue(JSON.stringify({ status: 'rejected', error_code: 'POLICY_DENIED' }) as any)
    expect((await run(input(), h.ports)).error_code).toBe('POLICY_DENIED')
    expect(h.execute).not.toHaveBeenCalled()
    const other = harness()
    other.mocks.access.resolveTenantContext.mockResolvedValue({ tenantId: 'other', tenantRole: 'admin' })
    expect((await run(input(), other.ports)).error_code).toBe('NOT_FOUND')
    expect(other.execute).not.toHaveBeenCalled()
  })
  it.each(['userId', 'runtime'])('requires server-owned durable authority (%s)', async key => {
    const h = harness()
    const request = input()
    delete (request as any)[key]
    expect((await run(request, h.ports)).outcome).toBe('rejected')
    expect(h.execute).not.toHaveBeenCalled()
  })
  it('rejects archived options before any effect and lists only active choices', async () => {
    const h = harness()
    const original = await h.ports.schema.readSchema({ tenantId: tenant, boardId: null })
    h.mocks.schema.readSchema.mockResolvedValue({ ...original, entity_types: [{ ...original.entity_types[0]!,
      fields: fields.map(item => item.key === 'status' ? { ...item, options: [
        ...item.options, { key: 'old', label: 'Archived option', archived_at: '2026-11-09T00:00:00Z' },
      ] } : item),
    }] } as any)
    const result = await run(update({ status: 'old' }), h.ports)
    expect(result.outcome).toBe('rejected')
    expect(result.message).toContain('Valid options: Neu (new), Angebot (offer)')
    expect(result.message).not.toContain('Archived option')
    expect(h.execute).not.toHaveBeenCalled()
  })
  it('never confirms a success-shaped engine response without executed status', async () => {
    const h = harness()
    h.execute.mockResolvedValueOnce({ status: 'success', action_log_id: 'not-executed', errors: [],
      execution: { status: 'not_executed' }, data: [{ type: 'boards.records.update.result', record }] } as any)
    const result = await run(update({ value: 5000 }), h.ports)
    expect(result.outcome).toBe('rejected')
    expect(result.display_labels).toBeUndefined()
    expect(h.execute).toHaveBeenCalledTimes(1)
  })
  it('records committed commands on partial engine rejection without claiming rollback or success', async () => {
    const h = harness()
    h.execute.mockResolvedValueOnce({ status: 'success', action_log_id: 'touch', errors: [], execution: { status: 'executed' },
      data: [{ type: 'boards.records.update.result', record }] } as any)
      .mockResolvedValueOnce({ status: 'failed', action_log_id: 'failed-value', errors: [{ code: 'VALIDATION_ERROR', message: 'Value rejected' }],
        execution: { status: 'error' }, data: [] } as any)
    const result = await run(update({ value: 5000 }), h.ports)
    expect(result).toMatchObject({ outcome: 'rejected', reconcile_required: true, commands: [
      { intent: 'boards.records.update', action_log_id: 'touch' }, { intent: 'boards.values.set', action_log_id: 'failed-value' },
    ] })
  })
  it('keeps the same durable idempotency key on recovery and separates intents/steps', () => {
    const request = input()
    expect(customRecordChangeIdempotencyKey(request, 'create')).toBe(customRecordChangeIdempotencyKey(structuredClone(request), 'create'))
    expect(customRecordChangeIdempotencyKey(request, 'create')).not.toBe(customRecordChangeIdempotencyKey(request, 'value'))
    expect(customRecordChangeIdempotencyKey({ ...request, runtime: { ...request.runtime, stepId: 'another' } }, 'create')).not.toBe(customRecordChangeIdempotencyKey(request, 'create'))
  })
  it('writes currency and percent input through the same existing value intent, with original phone text', async () => {
    const h = harness()
    const original = await h.ports.schema.readSchema({ tenantId: tenant, boardId: null })
    const formatted = { ...original, entity_types: [{ ...original.entity_types[0]!, fields: [
      ...fields.filter(field => field.key !== 'value'),
      field('value', 'number', { config_json: { format: 'currency', numeric_unit: { kind: 'minor_units', currency: 'EUR', scale: 0 } } }),
      field('quote', 'number', { config_json: { format: 'percent' } }),
      field('phone', 'text', { config_json: { format: 'phone' } }),
    ] }] }
    h.mocks.schema.readSchema.mockResolvedValue(formatted as any)
    h.mocks.records.readObjectRecord.mockImplementation(async (request: any) => request.requesterKind === 'human'
      ? { ...writeState(), editable_cells: [...writeState().editable_cells,
        { field_id: 'quote-id', scope: 'object', field_type: 'number', value: null, token: null },
        { field_id: 'phone-id', scope: 'object', field_type: 'text', value: null, token: null },
      ] } as any : { storage_present: true, object_ref_id: objectRef, record })
    h.ports.locale = async () => 'de-AT'
    const result = await run(update({ value: '7.500 Euro', quote: '20 Prozent', phone: '+43 650 123 456' }), h.ports)
    expect(result.outcome).toBe('executed')
    const values = h.execute.mock.calls.filter(call => call[0].raw_intent.intent === 'boards.values.set')
    expect(values.map(call => call[0].raw_intent.payload.value)).toEqual([
      { number: 7500 }, { number: 20 }, { text: '+43 650 123 456' },
    ])
    expect(h.execute.mock.calls.some(call => call[0].raw_intent.intent.startsWith('boards.fields'))).toBe(false)
  })
  it('uses the one outer form and the shared typed field rules', () => {
    expect(dataChangeSchema.safeParse((input().payload as any).arguments).success).toBe(true)
    expect(dataChangeSchema.safeParse({ entity: 'custom_entity_record', reference: `task:${recordId}`, fields: { record_version: '3', title: 'bad' } }).success).toBe(false)
    expect(customRecordFieldValue(field('flag', 'checkbox'), true)).toEqual({ boolean: true })
    expect(() => customRecordFieldValue(field('due', 'date'), '2026-02-30')).toThrow()
    expect(customRecordFieldValue(field('due', 'date'), '2028-02-29')).toEqual({ date: '2028-02-29' })
    expect(() => customRecordFieldValue(field('quote', 'number', { config_json: { format: 'percent' } }), 101)).toThrow()
  })
})
