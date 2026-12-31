import { beforeEach, describe, expect, it, vi } from 'vitest'
import { getAuthHeaders } from '../auth-utils'
import { getActiveWorkPage, stopActiveWorkItem } from './processes'

vi.mock('../api-config', () => ({ getApiBaseUrl: () => 'https://core.example.test' }))
vi.mock('../auth-utils', () => ({
  getAuthHeaders: vi.fn(async () => ({ Authorization: 'Bearer test-token' })),
}))

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubGlobal('fetch', vi.fn())
})

describe('active work API client', () => {
  it('requests a cursor page using authenticated, no-store GET semantics', async () => {
    const page = {
      items: [],
      next_cursor: 'cursor-next',
      has_more: true,
      generated_at: '2026-10-02T10:00:00.000Z',
    }
    vi.mocked(fetch).mockResolvedValue({
      ok: true,
      json: async () => page,
    } as Response)

    await expect(getActiveWorkPage({ limit: 12, cursor: 'cursor-current' })).resolves.toEqual(page)

    expect(getAuthHeaders).toHaveBeenCalledOnce()
    expect(fetch).toHaveBeenCalledWith(
      'https://core.example.test/api/processes/active-work?limit=12&cursor=cursor-current',
      expect.objectContaining({
        headers: { Authorization: 'Bearer test-token' },
        cache: 'no-store',
      })
    )
  })

  it('invokes only the provided authenticated POST route when requested', async () => {
    vi.mocked(fetch).mockResolvedValue({ ok: true, status: 204 } as Response)
    const stop = {
      method: 'POST',
      path: '/api/tasks/task-7/pause',
      label: 'Aufgabe pausieren',
    }

    await expect(stopActiveWorkItem(stop)).resolves.toEqual({ cancelled: false })

    expect(fetch).toHaveBeenCalledWith(
      'https://core.example.test/api/tasks/task-7/pause',
      expect.objectContaining({
        method: 'POST',
        headers: { Authorization: 'Bearer test-token' },
        cache: 'no-store',
      })
    )
  })

  it('reports an explicit cancelled result from a successful source-specific action', async () => {
    vi.mocked(fetch).mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ id: 'asset-7', status: 'failed', cancelled: true }),
    } as Response)

    await expect(
      stopActiveWorkItem({
        method: 'POST',
        path: '/api/assets/processing-jobs/asset-7/cancel',
        label: 'OCR-Job abbrechen',
      })
    ).resolves.toEqual({ cancelled: true })
  })

  it('rejects an external or unsupported stop descriptor before issuing a request', async () => {
    await expect(
      stopActiveWorkItem({ method: 'POST', path: 'https://other.example/stop', label: 'Stop' })
    ).rejects.toThrow('This active-work action is not supported.')
    await expect(
      stopActiveWorkItem({ method: 'DELETE', path: '/api/tasks/task-7/pause', label: 'Stop' })
    ).rejects.toThrow('This active-work action is not supported.')
    expect(fetch).not.toHaveBeenCalled()
  })
})
