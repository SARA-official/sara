import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { updateWorkerRuntimeSettings } from './settings-system'

vi.mock('../api-config', () => ({ getApiBaseUrl: () => 'https://core.example.test' }))
vi.mock('../auth-utils', () => ({
  getAuthHeaders: vi.fn().mockResolvedValue({ Authorization: 'Bearer test-session' }),
}))

describe('settings system API', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.stubGlobal('fetch', vi.fn())
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('sends the reasoned optimistic runtime mutation envelope', async () => {
    vi.mocked(fetch).mockResolvedValue({
      ok: true,
      json: async () => ({ key: 'worker_runtime', version: 1, revision: 8 }),
    } as Response)

    await updateWorkerRuntimeSettings({
      values: { HEARTBEAT_ENABLED: false },
      expectedRevision: 7,
      reason: 'Pause heartbeat for incident response',
    })

    expect(fetch).toHaveBeenCalledWith(
      'https://core.example.test/api/admin/runtime-settings/worker',
      expect.objectContaining({
        method: 'PATCH',
        body: JSON.stringify({
          values: { HEARTBEAT_ENABLED: false },
          expected_revision: 7,
          reason: 'Pause heartbeat for incident response',
        }),
      })
    )
  })
})
