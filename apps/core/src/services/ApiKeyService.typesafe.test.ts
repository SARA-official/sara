import { describe, expect, it, vi } from 'vitest'
const transport = vi.hoisted(() => ({ fetch: vi.fn(), create: vi.fn() }))
vi.mock('./TenantProviderTransport', () => ({
  createProtectedProviderFetch: (options: unknown) => {
    transport.create(options)
    return transport.fetch
  },
}))
import { fetchProviderModels, testApiKey } from './ApiKeyService'
describe('native TypeSafe key/catalog control plane', () => {
  it('uses governed authenticated GET and distinguishes successful empty catalog from HTTP/body/transport failure', async () => {
    const context = { tenantId: 'tenant-a', actorUserId: 'actor-a', credentialId: 'credential-a' }
    transport.fetch.mockResolvedValueOnce(new Response(JSON.stringify({ models: [] })))
    expect(
      await fetchProviderModels('typesafe', 'synthetic-fixture-key', undefined, context)
    ).toEqual([])
    expect(transport.fetch).toHaveBeenCalledWith(
      'https://api.typesafe.ai/v1/models',
      expect.objectContaining({ method: 'GET' })
    )
    expect(transport.create).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: 'tenant-a',
        accounting: expect.objectContaining({
          provider: 'typesafe',
          protocol: 'provider_control_plane',
          credentialId: 'credential-a',
        }),
      })
    )
    for (const response of [
      new Response('{}', { status: 401 }),
      new Response('{"models":false}'),
    ]) {
      transport.fetch.mockResolvedValueOnce(response)
      await expect(
        fetchProviderModels('typesafe', 'synthetic-fixture-key', undefined, context)
      ).rejects.toMatchObject({ code: 'TYPESAFE_CATALOG_UNAVAILABLE' })
    }
    transport.fetch.mockRejectedValueOnce(new Error('private transport detail'))
    await expect(
      fetchProviderModels('typesafe', 'synthetic-fixture-key', undefined, context)
    ).rejects.toThrow('TypeSafe model catalog unavailable')
    transport.fetch.mockResolvedValueOnce(new Response('{}', { status: 401 }))
    expect(await testApiKey('typesafe', 'synthetic-fixture-key', undefined, context)).toMatchObject({
      valid: false,
      key_valid: false,
      billing_status: 'unverified',
      error: 'TypeSafe model catalog unavailable; this is not an empty model list.',
    })
  })
})
