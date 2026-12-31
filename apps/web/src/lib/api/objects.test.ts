import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { loadedSchema } from '../../components/boards/__tests__/entity-schema-fixture'
import { createObjectField } from './objects'

vi.mock('../auth-utils', () => ({
  getAuthHeaders: vi.fn(async () => ({ Authorization: 'Bearer test-token' })),
}))
vi.mock('../api-config', () => ({ getApiBaseUrl: () => 'http://core.test' }))

const fetchMock = vi.fn<Parameters<typeof fetch>, ReturnType<typeof fetch>>()
const typeId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const otherTypeId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const schema = loadedSchema([{ fields: [] }])
if (schema.read_state !== 'loaded') throw new Error('fixture must be loaded')
const definition = { ...schema.data.entity_types[0], storage_present: true, mode: 'schema' }

beforeEach(() => {
  fetchMock.mockReset()
  vi.stubGlobal('fetch', fetchMock)
})
afterEach(() => {
  vi.unstubAllGlobals()
})

describe('object field create transport', () => {
  it('uses the type URL as identity, sends exact observed schema CAS, and omits redundant type ID', async () => {
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify(definition), { status: 201 }))
    await createObjectField(
      typeId,
      {
        entity_type_id: typeId,
        key: 'qa_amount',
        name: 'QA Amount',
        field_type: 'number',
        scope: 'object',
        config_json: { numeric_unit: { kind: 'minor_units', currency: 'EUR', scale: 2 } },
      },
      4
    )
    const [url, init] = fetchMock.mock.calls[0]!
    expect(url).toBe(`http://core.test/api/objects/types/${typeId}/fields`)
    expect(init?.method).toBe('POST')
    expect(JSON.parse(String(init?.body))).toEqual({
      key: 'qa_amount',
      name: 'QA Amount',
      field_type: 'number',
      scope: 'object',
      config_json: { numeric_unit: { kind: 'minor_units', currency: 'EUR', scale: 2 } },
      expected_schema_version: 4,
      confirmed: true,
    })
    await expect(
      createObjectField(
        typeId,
        {
          entity_type_id: otherTypeId,
          key: 'wrong_type',
          name: 'Wrong type',
          field_type: 'text',
          scope: 'object',
        },
        4
      )
    ).rejects.toMatchObject({ status: 400 })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })
})
