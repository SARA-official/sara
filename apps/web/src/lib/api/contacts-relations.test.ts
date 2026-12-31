import { afterEach, expect, it, vi } from 'vitest'
vi.mock('../api-config', () => ({ getApiBaseUrl: () => 'https://core.test' }))
vi.mock('../auth-utils', () => ({ getAuthHeaders: async () => ({ authorization: 'Bearer fixture', 'x-sara-tenant-id': 'selected-tenant' }) }))
import { getMailboxAccounts } from './contacts-relations'
afterEach(() => vi.unstubAllGlobals())
it('reads stored mailbox labels using authenticated scope instead of computing live provider status', async () => {
  const fetcher = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ integrations: {
    imap: { accounts: [{ id: 'a1', label: 'Work', email: 'work@example.test' }] },
  } }) })
  vi.stubGlobal('fetch', fetcher)
  expect(await getMailboxAccounts()).toEqual([{ id: 'a1', label: 'Work', email: 'work@example.test', provider: 'imap' }])
  expect(fetcher.mock.calls[0][0]).toBe('https://core.test/api/integrations/status?view=labels')
  expect(fetcher.mock.calls[0][1].headers.get('x-sara-tenant-id')).toBe('selected-tenant')
})
