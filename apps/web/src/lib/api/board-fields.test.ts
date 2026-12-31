import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { loadedSchema } from '../../components/boards/__tests__/entity-schema-fixture'
import {
  archiveBoardField,
  createBoardField,
  replaceBoardFieldOptions,
  updateBoardField,
} from './board-fields'

vi.mock('../auth-utils', () => ({
  getAuthHeaders: vi.fn(async () => ({ Authorization: 'Bearer test-token' })),
}))
vi.mock('../api-config', () => ({ getApiBaseUrl: () => 'http://core.test' }))

const BOARD = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const FIELD = '11111111-1111-4111-8111-111111111111'
const responseBody = (() => {
  const read = loadedSchema([{ fields: [] }])
  if (read.read_state !== 'loaded') throw new Error('fixture must be loaded')
  return { ...read.data.entity_types[0], storage_present: true, mode: 'schema' }
})()
const fetchMock = vi.fn<Parameters<typeof fetch>, ReturnType<typeof fetch>>()

function response(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

beforeEach(() => {
  fetchMock.mockReset()
  vi.stubGlobal('fetch', fetchMock)
})
afterEach(() => {
  vi.unstubAllGlobals()
})

describe('Board field transport', () => {
  it('creates with confirmed true and initial options on the board URL', async () => {
    fetchMock.mockResolvedValueOnce(response(responseBody, 201))
    await createBoardField(BOARD, {
      entity_type_id: responseBody.entity_type.id,
      key: 'priority_a1234567',
      name: 'Priority',
      field_type: 'select',
      scope: 'board_membership',
      options: [{ key: 'high_b1234567', label: 'High', sort_order: 0, is_default: true }],
    })
    const [url, init] = fetchMock.mock.calls[0]!
    expect(url).toBe(`http://core.test/api/boards/${BOARD}/fields`)
    expect(init?.method).toBe('POST')
    expect((init?.headers as Record<string, string>)['Idempotency-Key']).toMatch(/^[a-f0-9-]{36}$/)
    expect(JSON.parse(String(init?.body))).toMatchObject({
      confirmed: true,
      key: 'priority_a1234567',
      options: [{ key: 'high_b1234567' }],
    })
  })

  it('updates mutable properties and archives with explicit confirmation', async () => {
    fetchMock.mockImplementation(async () => response(responseBody))
    await updateBoardField(BOARD, FIELD, { name: 'Renamed' })
    await archiveBoardField(BOARD, FIELD)
    expect(
      fetchMock.mock.calls.map(([url, init]) => [url, init?.method, JSON.parse(String(init?.body))])
    ).toEqual([
      [
        `http://core.test/api/boards/${BOARD}/fields/${FIELD}`,
        'PATCH',
        { name: 'Renamed', confirmed: true },
      ],
      [`http://core.test/api/boards/${BOARD}/fields/${FIELD}/archive`, 'POST', { confirmed: true }],
    ])
  })

  it('replaces Board-local lane options with a schema version and explicit confirmation', async () => {
    fetchMock.mockResolvedValueOnce(response(responseBody))
    const key = '11111111-1111-4111-8111-111111111111'
    await replaceBoardFieldOptions(
      BOARD,
      FIELD,
      7,
      [{ key: 'backlog', label: 'Backlog', sort_order: 0, is_default: true }],
      key
    )
    const [url, init] = fetchMock.mock.calls[0]!
    expect(url).toBe(`http://core.test/api/boards/${BOARD}/fields/${FIELD}/options`)
    expect(init?.method).toBe('PUT')
    expect((init?.headers as Record<string, string>)['Idempotency-Key']).toBe(key)
    expect(JSON.parse(String(init?.body))).toEqual({
      expected_schema_version: 7,
      options: [{ key: 'backlog', label: 'Backlog', sort_order: 0, is_default: true }],
      confirmed: true,
    })
  })

  it('preserves a structured conflict and rejects malformed success', async () => {
    fetchMock.mockResolvedValueOnce(
      response({ error: { code: 'CONFLICT', message: 'duplicate key' }, trace_id: 't1' }, 409)
    )
    await expect(
      createBoardField(BOARD, {
        entity_type_id: FIELD,
        key: 'x',
        name: 'X',
        field_type: 'text',
        scope: 'object',
      })
    ).rejects.toMatchObject({
      kind: 'conflict',
      code: 'CONFLICT',
      status: 409,
      message: 'duplicate key',
    })
    fetchMock.mockResolvedValueOnce(response({ fields: [] }))
    await expect(archiveBoardField(BOARD, FIELD)).rejects.toMatchObject({
      kind: 'contract_invalid',
    })
  })

  it('sends a valid stable idempotency header supplied for a retry', async () => {
    fetchMock.mockImplementation(async () => response(responseBody, 201))
    const input = {
      entity_type_id: FIELD,
      key: 'retry_field',
      name: 'Retry field',
      field_type: 'text' as const,
      scope: 'object' as const,
    }
    const key = '11111111-1111-4111-8111-111111111111'
    await createBoardField(BOARD, input, key)
    await createBoardField(BOARD, input, key)
    expect(
      fetchMock.mock.calls.map(
        ([, init]) => (init?.headers as Record<string, string>)['Idempotency-Key']
      )
    ).toEqual([key, key])
  })
})
