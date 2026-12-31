import { afterEach, describe, expect, it, vi } from 'vitest'
import { proactiveApi, ProactiveApiError } from './proactive'
vi.mock('../api-config', () => ({ getApiBaseUrl: () => 'https://core.test' }))
vi.mock('../auth-utils', () => ({ getAuthHeaders: async () => ({ Authorization: 'Bearer test' }) }))
afterEach(() => vi.unstubAllGlobals())
describe('Proactive transport', () => {
  it('uses numeric compare-and-swap and the fixed canonical API family', async () => {
    const fetch = vi
      .fn()
      .mockResolvedValue({ ok: true, json: async () => ({ config_revision: 4 }) })
    vi.stubGlobal('fetch', fetch)
    await proactiveApi.update(3, { system_prompt: 'Owner text' })
    expect(fetch).toHaveBeenCalledWith(
      'https://core.test/api/users/proactive',
      expect.objectContaining({
        method: 'PATCH',
        cache: 'no-store',
        body: JSON.stringify({ expected_revision: 3, patch: { system_prompt: 'Owner text' } }),
      })
    )
    await proactiveApi.reset(4)
    expect(fetch).toHaveBeenLastCalledWith(
      'https://core.test/api/users/proactive/reset',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ expected_revision: 4 }),
      })
    )
    await proactiveApi.history('timestamp:id')
    expect(fetch).toHaveBeenLastCalledWith(
      'https://core.test/api/users/proactive/history?limit=20&cursor=timestamp%3Aid',
      expect.anything()
    )
  })
  it('preserves safe overflow facts and durable-delivery receipt without exposing prompt text', async () => {
    const details = {
      reason: 'overLimit',
      field: 'wake_prompt',
      max_bytes: 32000,
      actual_bytes: 32004,
    }
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValue({
          ok: false,
          status: 400,
          json: async () => ({
            code: 'PROACTIVE_PROMPT_TOO_LARGE',
            details,
            notification_queued: true,
          }),
        })
    )
    await expect(proactiveApi.update(12, { wake_prompt: 'draft' })).rejects.toMatchObject({
      code: 'PROACTIVE_PROMPT_TOO_LARGE',
      status: 400,
      details,
      notificationQueued: true,
    })
  })
  it('preserves structured stale-revision errors', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: false,
        status: 409,
        json: async () => ({ code: 'PROACTIVE_STALE_REVISION' }),
      })
    )
    await expect(proactiveApi.pause(3)).rejects.toEqual(
      new ProactiveApiError('PROACTIVE_STALE_REVISION', 409)
    )
  })
})
