import { describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ findActiveKeyForProvider: vi.fn() }))
vi.mock('../../services/TenantApiKeyService', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/TenantApiKeyService')>()), tenantApiKeyService: mocks,
}))

import { TOKEN_PLAN_BASE_URL } from '../../services/ApiKeyService'
import { buildChatModelSelection } from '../capabilities/modelRegistry'
import { providerEndpointFingerprint } from '../gateway/ProviderClientDispatcher'
import { classifyAttemptRoute, configuredProviderRoute } from './providerRoute'

const keys = [
  { id: 'plan-key', base_url: TOKEN_PLAN_BASE_URL },
  { id: 'direct-key', base_url: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1' },
]
const query = { select: () => query, where: () => query, execute: async () => keys }
const db = { selectFrom: () => query } as never

describe('the account a call is billed to', () => {
  it('comes from the address of the credential, not from its name', async () => {
    const route = () => configuredProviderRoute({ tenantId: 't', provider: 'qwen', model: 'qwen3.8-flash' })
    mocks.findActiveKeyForProvider.mockResolvedValueOnce(keys[0])
    expect(await route()).toEqual({ route: 'token_plan', credential_missing: false })
    mocks.findActiveKeyForProvider.mockResolvedValueOnce(keys[1])
    expect(await route()).toEqual({ route: 'direct', credential_missing: false })
    mocks.findActiveKeyForProvider.mockResolvedValueOnce(null)
    expect(await route()).toEqual({ route: 'direct', credential_missing: true })
  })

  it('reads the exact credential a catalog selection names', async () => {
    const selection = (credentialId: string) => buildChatModelSelection({ credentialId, provider: 'qwen',
      protocol: 'openai_chat_completions', nativeModel: 'qwen3.8-flash' }).selectionModel
    const route = (id: string) => configuredProviderRoute({ tenantId: 't', provider: 'qwen', model: selection(id), db })
    expect(await route('plan-key')).toEqual({ route: 'token_plan', credential_missing: false })
    expect(await route('direct-key')).toEqual({ route: 'direct', credential_missing: false })
    expect(await route('deleted-key')).toEqual({ route: 'direct', credential_missing: true })
  })

  it('reads a recorded attempt by the address it was sent to', () => {
    const attempt = (resolved_provider: string, url: string) =>
      classifyAttemptRoute({ resolved_provider, endpoint_fingerprint: providerEndpointFingerprint(url) })
    expect(attempt('qwen', `${TOKEN_PLAN_BASE_URL}/chat/completions`)).toBe('token_plan')
    expect(attempt('qwen', 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1/chat/completions')).toBe('direct')
    expect(attempt('typesafe', 'https://api.example.test/v1')).toBe('typesafe')
    expect(classifyAttemptRoute({ resolved_provider: 'tokenplan', endpoint_fingerprint: null })).toBe('token_plan')
  })
})
