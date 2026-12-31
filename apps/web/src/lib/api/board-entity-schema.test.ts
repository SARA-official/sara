import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { boardEntitySchemaReadUnavailable } from '@sara/contracts'
import {
  entityField,
  FIXTURE_BOARD_ID,
  loadedSchema,
} from '@/components/boards/__tests__/entity-schema-fixture'
import { BoardEntitySchemaApiRequestError, readBoardEntitySchema } from './board-entity-schema'

vi.mock('../auth-utils', () => ({
  getAuthHeaders: vi.fn(async () => ({ Authorization: 'Bearer test-token' })),
}))

vi.mock('../api-config', () => ({
  getApiBaseUrl: () => 'http://core.test',
}))

const FIELD_ID = '11111111-1111-4111-8111-111111111111'

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

const fetchMock = vi.fn<Parameters<typeof fetch>, ReturnType<typeof fetch>>()

beforeEach(() => {
  fetchMock.mockReset()
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  vi.unstubAllGlobals()
})

async function captureFailure(
  promise: Promise<unknown>
): Promise<BoardEntitySchemaApiRequestError> {
  try {
    await promise
  } catch (error) {
    expect(error).toBeInstanceOf(BoardEntitySchemaApiRequestError)
    return error as BoardEntitySchemaApiRequestError
  }
  throw new Error('expected the read to fail')
}

describe('readBoardEntitySchema', () => {
  it('GETs the Board-scoped route and returns the parsed envelope unchanged', async () => {
    const envelope = loadedSchema([{ fields: [entityField(FIELD_ID, 'Title', 'text')] }])
    fetchMock.mockResolvedValue(jsonResponse(envelope))

    const read = await readBoardEntitySchema(FIXTURE_BOARD_ID)

    expect(read).toEqual(envelope)
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe(`http://core.test/api/boards/${FIXTURE_BOARD_ID}/entity-schema`)
    expect(init).toMatchObject({
      method: 'GET',
      cache: 'no-store',
      headers: { Authorization: 'Bearer test-token' },
    })
  })

  it('returns a not_loaded envelope as a value, not an error', async () => {
    const envelope = boardEntitySchemaReadUnavailable('legacy', {
      reason: 'rollout_mode_disabled',
      detail: 'SARA_BOARD_ENTITY_SCHEMA_MODE is legacy.',
    })
    fetchMock.mockResolvedValue(jsonResponse(envelope))

    await expect(readBoardEntitySchema(FIXTURE_BOARD_ID)).resolves.toEqual(envelope)
  })

  it('refuses a 200 body outside the canonical contract', async () => {
    const envelope = loadedSchema([{ fields: [entityField(FIELD_ID, 'Title', 'text')] }])
    const damaged = JSON.parse(JSON.stringify(envelope)) as Record<string, unknown>
    ;(
      damaged.data as { entity_types: Array<{ fields: Array<Record<string, unknown>> }> }
    ).entity_types[0].fields[0].field_type = 'hologram'
    fetchMock.mockResolvedValue(jsonResponse(damaged))

    const failure = await captureFailure(readBoardEntitySchema(FIXTURE_BOARD_ID))
    expect(failure.kind).toBe('contract_invalid')
    expect(failure.code).toBe('CONTRACT_INVALID')
    expect(failure.status).toBe(200)
  })

  it.each([
    [401, 'unauthorized'],
    [403, 'forbidden'],
    [400, 'invalid_request'],
    [404, 'invalid_request'],
    [500, 'server'],
  ] as const)('maps HTTP %i to the %s failure kind', async (status, kind) => {
    fetchMock.mockResolvedValue(
      jsonResponse({ error: { message: 'Refused by Core', code: 'REFUSED' } }, status)
    )

    const failure = await captureFailure(readBoardEntitySchema(FIXTURE_BOARD_ID))
    expect(failure.kind).toBe(kind)
    expect(failure.status).toBe(status)
    expect(failure.code).toBe('REFUSED')
    expect(failure.message).toBe('Refused by Core')
  })

  it('falls back to a status message when an error body is not JSON', async () => {
    fetchMock.mockResolvedValue(new Response('gateway down', { status: 502 }))

    const failure = await captureFailure(readBoardEntitySchema(FIXTURE_BOARD_ID))
    expect(failure.kind).toBe('server')
    expect(failure.code).toBeNull()
    expect(failure.message).toBe('Board entity schema request failed with status 502')
  })

  it('reports a network failure as its own kind', async () => {
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'))

    const failure = await captureFailure(readBoardEntitySchema(FIXTURE_BOARD_ID))
    expect(failure.kind).toBe('network')
    expect(failure.status).toBe(0)
    expect(failure.code).toBe('NETWORK_ERROR')
  })

  it('rethrows an abort unwrapped so a cancelled read can be ignored', async () => {
    const controller = new AbortController()
    controller.abort()
    const abort = new DOMException('Aborted', 'AbortError')
    fetchMock.mockRejectedValue(abort)

    await expect(
      readBoardEntitySchema(FIXTURE_BOARD_ID, { signal: controller.signal })
    ).rejects.toBe(abort)
    expect(fetchMock.mock.calls[0][1]?.signal).toBe(controller.signal)
  })
})
