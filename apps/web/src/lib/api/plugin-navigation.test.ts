import { beforeEach, describe, expect, it, vi } from 'vitest'

const authFetch = vi.hoisted(() => vi.fn())
vi.mock('@/lib/auth-utils', () => ({ authFetch }))
vi.mock('@/lib/api-config', () => ({ getApiBaseUrl: () => 'https://core.test' }))

import { setPluginInstallationEnabled } from './plugin-installation'
import {
  listPluginNavigationEntries,
  pluginAppHref,
  pluginNavigationKey,
  pluginNavigationLabel,
} from './plugin-navigation'

const entry = {
  installationId: '00000000-0000-4000-8000-0000000000aa',
  pluginName: null,
  pluginSlug: 'dev-control',
  surface: { id: 'sessions', title: 'x', entry: '/dev-control/sessions', kind: 'page' },
  surfaceGranted: true,
}

beforeEach(() => authFetch.mockReset())

describe('plugin navigation client', () => {
  it('reads the session-tenant surfaces route and validates the answer', async () => {
    authFetch.mockResolvedValue({ ok: true, json: async () => ({ entries: [entry] }) })
    await expect(listPluginNavigationEntries()).resolves.toEqual([entry])
    expect(authFetch.mock.calls[0][0]).toBe('https://core.test/api/plugins/installations/surfaces')

    authFetch.mockResolvedValue({ ok: true, json: async () => ({ entries: [{ bogus: 1 }] }) })
    await expect(listPluginNavigationEntries()).rejects.toThrow(/invalid/)
  })

  it('derives the settings key, the page href and a readable label', () => {
    expect(pluginNavigationKey(entry.installationId)).toBe(`plugin:${entry.installationId}`)
    expect(pluginAppHref(entry.installationId)).toBe(`/plugins/${entry.installationId}`)
    expect(pluginNavigationLabel(entry)).toBe('Dev Control')
    expect(pluginNavigationLabel({ ...entry, pluginName: 'SARA Dev Control' })).toBe(
      'SARA Dev Control'
    )
  })

  it('enables and disables through the platform-admin installation routes', async () => {
    authFetch.mockResolvedValue({
      ok: true,
      json: async () => ({
        installationId: entry.installationId,
        state: 'disabled',
        previousState: 'active',
        changed: true,
      }),
    })
    await setPluginInstallationEnabled('tenant-1', entry.installationId, false)
    expect(authFetch.mock.calls[0][0]).toBe(
      `https://core.test/api/admin/plugins/tenants/tenant-1/installations/${entry.installationId}/disable`
    )
    expect(authFetch.mock.calls[0][1]).toMatchObject({ method: 'POST' })

    await setPluginInstallationEnabled('tenant-1', entry.installationId, true)
    expect(authFetch.mock.calls[1][0]).toMatch(/\/enable$/)
  })
})
