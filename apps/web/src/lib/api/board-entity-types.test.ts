import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { loadedSchema } from '../../components/boards/__tests__/entity-schema-fixture'
import { createBoardEntityType } from './board-entity-types'

vi.mock('../auth-utils', () => ({
  getAuthHeaders: vi.fn(async () => ({ Authorization: 'Bearer test-token' })),
}))
vi.mock('../api-config', () => ({ getApiBaseUrl: () => 'http://core.test' }))

const responseBody = (() => {
  const read = loadedSchema([{ fields: [] }])
  if (read.read_state !== 'loaded') throw new Error('fixture must be loaded')
  return { ...read.data.entity_types[0], storage_present: true, mode: 'schema' }
})()
const fetchMock = vi.fn<Parameters<typeof fetch>, ReturnType<typeof fetch>>()
const response = (body: unknown, status = 201) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

beforeEach(() => {
  fetchMock.mockReset()
  vi.stubGlobal('fetch', fetchMock)
})
afterEach(() => {
  vi.unstubAllGlobals()
})

describe('custom Board entity type transport', () => {
  it('sends a confirmed create and validates the schema result', async () => {
    fetchMock.mockResolvedValueOnce(response(responseBody))
    const result = await createBoardEntityType(
      {
        key: 'invoice_12345678',
        name_singular: 'Invoice',
        name_plural: 'Invoices',
      },
      'create-invoice-1'
    )
    expect(result.entity_type.id).toBe(responseBody.entity_type.id)
    const [url, init] = fetchMock.mock.calls[0]!
    expect(url).toBe('http://core.test/api/boards/entity-types')
    expect(init?.method).toBe('POST')
    expect((init?.headers as Record<string, string>)['Idempotency-Key']).toBe('create-invoice-1')
    expect(JSON.parse(String(init?.body))).toMatchObject({
      key: 'invoice_12345678',
      name_singular: 'Invoice',
      confirmed: true,
    })
  })

  it('preserves a structured conflict and refuses an invalid success result', async () => {
    fetchMock.mockResolvedValueOnce(
      response({ error: { message: 'duplicate', code: 'CONFLICT' } }, 409)
    )
    await expect(
      createBoardEntityType({ key: 'invoice', name_singular: 'Invoice', name_plural: 'Invoices' })
    ).rejects.toMatchObject({
      kind: 'conflict',
      status: 409,
      code: 'CONFLICT',
      message: 'duplicate',
    })
    fetchMock.mockResolvedValueOnce(response({ fields: [] }))
    await expect(
      createBoardEntityType({ key: 'invoice', name_singular: 'Invoice', name_plural: 'Invoices' })
    ).rejects.toMatchObject({ kind: 'contract_invalid' })
  })
})
