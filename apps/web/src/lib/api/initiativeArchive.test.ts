import { afterEach, describe, expect, it, vi } from 'vitest'

import { archiveInitiative } from './initiatives'
import { archiveProject } from './projects'

vi.mock('../auth-utils', () => ({
  getAuthHeaders: vi.fn(async () => ({ authorization: 'Bearer test' })),
}))

vi.mock('../api-config', () => ({
  getApiBaseUrl: vi.fn(() => 'https://example.invalid'),
}))

const updatedAt = '2026-07-21T12:00:00.000Z'

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('canonical initiative archive clients', () => {
  it('sends confirmation and version and unwraps the initiative response', async () => {
    const initiative = { id: 'initiative-1', updated_at: updatedAt }
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ initiative, trace_id: 'trace-id' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
    )
    vi.stubGlobal('fetch', fetchMock)

    await expect(archiveInitiative('initiative-1', updatedAt)).resolves.toEqual(initiative)
    expect(fetchMock).toHaveBeenCalledWith(
      'https://example.invalid/api/initiatives/initiative-1/archive',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ confirmed: true, expected_updated_at: updatedAt }),
      })
    )
  })

  it('routes legacy project UI actions to the canonical archive endpoint', async () => {
    const fetchMock = vi.fn(async () => new Response('{}', { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)

    await archiveProject('initiative-1', updatedAt)
    expect(fetchMock).toHaveBeenCalledWith(
      'https://example.invalid/api/initiatives/initiative-1/archive',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ confirmed: true, expected_updated_at: updatedAt }),
      })
    )
  })
})
