import { beforeEach, describe, expect, it, vi } from 'vitest'
import { getHeartbeatSystemDiagnostics } from './settings-system'
import { getDashboardRuntimeOverview } from './dashboard-runtime'

vi.mock('./settings-system', () => ({ getHeartbeatSystemDiagnostics: vi.fn() }))
vi.mock('./autonomy', () => ({ getAutonomyRuns: vi.fn().mockResolvedValue({ runs: [] }) }))
vi.mock('./integrations', () => ({
  getIntegrationsStatus: vi.fn().mockResolvedValue({
    google: { connected: false },
    microsoft: { connected: false },
    imap: { connected: false },
    telegram: { connected: false, status_access: 'authorization_limited' },
  }),
}))
vi.mock('../auth-utils', () => ({ getAuthHeaders: vi.fn().mockResolvedValue({}) }))

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue({ ok: false, status: 404, statusText: 'Not found' })
  )
})

describe('dashboard runtime authorization semantics', () => {
  it('does not request platform heartbeat diagnostics for a tenant viewer', async () => {
    const result = await getDashboardRuntimeOverview({ includePlatformDiagnostics: false })

    expect(result.heartbeatAccess).toBe('authorization_limited')
    expect(result.heartbeat).toBeNull()
    expect(getHeartbeatSystemDiagnostics).not.toHaveBeenCalled()
    expect(result.integrations?.telegram).toEqual({
      connected: false,
      access: 'authorization_limited',
    })
  })
})
