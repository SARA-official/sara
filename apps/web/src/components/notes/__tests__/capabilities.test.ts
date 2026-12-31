import { beforeEach, describe, expect, it, vi } from 'vitest'
import { getCapabilityRunSummary } from '@/lib/api/capabilities'

vi.mock('@/lib/api-config', () => ({
  getApiBaseUrl: () => 'http://core.test',
}))

vi.mock('@/lib/auth-utils', () => ({
  getAuthHeaders: vi.fn(async () => ({ Authorization: 'Bearer test-token' })),
}))

const fetchMock = vi.fn<Parameters<typeof fetch>, ReturnType<typeof fetch>>()

function jsonResponse(status: number, body: unknown, statusText = ''): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText,
    json: vi.fn(async () => body),
  } as unknown as Response
}

beforeEach(() => {
  fetchMock.mockReset()
  vi.stubGlobal('fetch', fetchMock)
})

describe('getCapabilityRunSummary', () => {
  it('uses the stable NOT_FOUND code independent of backend prose', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(404, {
        error: { code: 'NOT_FOUND', message: 'Zusammenfassung ist nicht vorhanden' },
      })
    )

    await expect(getCapabilityRunSummary('run-1')).resolves.toBeNull()
  })

  it('uses HTTP 404 as the interim fallback when the legacy envelope has no code', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(404, { error: { message: 'No summary exists yet' } }, 'Not Found')
    )

    await expect(getCapabilityRunSummary('run-2')).resolves.toBeNull()
  })

  it('does not classify a network failure as not found', async () => {
    const networkError = new TypeError('Network connection failed')
    fetchMock.mockRejectedValueOnce(networkError)

    await expect(getCapabilityRunSummary('run-3')).rejects.toBe(networkError)
  })

  it('rethrows an unrelated 500 even when its prose contains not found', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(500, { error: { message: 'Upstream index not found during processing' } })
    )

    await expect(getCapabilityRunSummary('run-4')).rejects.toMatchObject({
      name: 'CapabilityRequestError',
      code: 'UNKNOWN_ERROR',
      status: 500,
      message: 'Upstream index not found during processing',
    })
  })

  it('returns a successful summary unchanged', async () => {
    const summary = { summary: { capability_id: 'capability-1' } }
    fetchMock.mockResolvedValueOnce(jsonResponse(200, summary))

    await expect(getCapabilityRunSummary('run-5')).resolves.toEqual(summary.summary)
  })
})
