import { beforeEach, describe, expect, it, vi } from 'vitest'
const ports = vi.hoisted(() => ({ fetch: vi.fn(), create: vi.fn(), prices: [] as any[] }))
vi.mock('./TenantProviderTransport', () => ({ createProtectedProviderFetch: (options: unknown) => {
  ports.create(options); return ports.fetch
} }))
vi.mock('../config/database', () => ({ getDatabase: () => {
  const query: any = { selectAll: () => query, where: () => query, execute: async () => ports.prices }
  return { selectFrom: () => query }
} }))
import { testApiKey } from './ApiKeyService'

const context = { tenantId: '81d0c5d3-0000-4000-8000-000000000001', credentialId: 'fixture-credential' }
const base = 'https://generativelanguage.googleapis.com/v1beta/openai'
const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })
const message = 'Your prepayment credits are depleted. Please go to AI Studio at https://ai.studio/projects'
function price(model: string, sku: string, amount: number, extra = {}) {
  return { id: `${model}-${sku}`, scope: 'platform', tenant_id: null, resolved_provider: 'google',
    credential_alias: null, exact_model: model, protocol: 'openai_chat_completions', sku, unit: 'token',
    currency: 'USD', rate_micros: String(amount), unit_quantity: '1000000',
    prompt_tokens_min: null, prompt_tokens_max: null, effective_from: new Date('2026-01-01'),
    effective_until: new Date('2027-01-01'), source_kind: 'provider_public', source_revision: 'fixture', ...extra }
}
beforeEach(() => {
  ports.fetch.mockReset(); ports.create.mockReset()
  ports.prices = ['models/gemini-2.5-flash-lite', 'models/gemini-3.8-flash'].flatMap((model, i) =>
    ['input_tokens', 'output_tokens'].map(sku => price(model, sku, 100000 * (i + 1))))
  ports.fetch.mockResolvedValueOnce(reply({ data: [
    { id: 'models/gemini-3.8-flash' }, { id: 'models/gemini-2.5-flash-lite' },
  ] }))
})
describe('key test billing truth (stored 402 prose replay; no live key)', () => {
  it('keeps catalog 200 followed by generation 402 out of green and preserves redacted provider text', async () => {
    ports.fetch.mockResolvedValueOnce(reply({ error: { status: 'RESOURCE_EXHAUSTED',
      message: `${message}; fixture-secret` } }, 402))
    const result = await testApiKey('openai', 'fixture-secret', base, context)
    expect(result).toMatchObject({ valid: false, key_valid: true, billing_status: 'blocked' })
    expect(result.error).toContain('Schlüssel gültig, aber Guthaben leer / Abrechnung blockiert (402)')
    expect(result.error).toContain(message)
    expect(result.error).not.toContain('fixture-secret')
    expect(ports.fetch).toHaveBeenCalledTimes(2)
    expect(ports.fetch.mock.calls[0][0]).toBe(`${base}/models`)
    const [url, init] = ports.fetch.mock.calls[1]
    expect(url).toBe(`${base}/chat/completions`)
    expect(JSON.parse(init.body)).toMatchObject({ model: 'models/gemini-2.5-flash-lite', max_tokens: 5 })
    expect(ports.create.mock.calls[1][0]).toMatchObject({ tenantId: context.tenantId,
      accounting: { credentialId: context.credentialId, provider: 'google',
        model: 'models/gemini-2.5-flash-lite', protocol: 'openai_chat_completions', workload: 'provider.key_test' } })
  })
  it('confirms billing only when generation actually succeeds', async () => {
    ports.fetch.mockResolvedValueOnce(reply({ choices: [{ message: { content: 'OK' } }] }))
    expect(await testApiKey('openai', 'fixture-secret', base, context)).toMatchObject({ valid: true,
      billing_status: 'ok', message: 'Schlüssel gültig, Guthaben/Abrechnung ok' })
  })
  it.each([400, 401, 429, 500])('never retries or switches providers after generation HTTP %s', async status => {
    ports.fetch.mockResolvedValueOnce(reply({ error: { message: 'fixture failure' } }, status))
    expect(await testApiKey('openai', 'fixture-secret', base, context)).toMatchObject({ valid: false,
      key_valid: true, billing_status: 'unverified' })
    expect(ports.fetch).toHaveBeenCalledTimes(2)
  })
  it('does not claim success from an empty 200 generation response', async () => {
    ports.fetch.mockResolvedValueOnce(reply({}))
    expect(await testApiKey('openai', 'fixture-secret', base, context)).toMatchObject({ valid: false })
  })
  it('reports unverified billing if no priced generation is available, without guessing a model', async () => {
    ports.prices = []
    const result = await testApiKey('openai', 'fixture-secret', base, context)
    expect(result).toMatchObject({ valid: false, key_valid: true, billing_status: 'unverified' })
    expect(ports.fetch).toHaveBeenCalledTimes(1)
  })
})


it.each([
  ['deepseek', 'https://api.deepseek.com/v1', 'deepseek-flash', 'deepseek_chat_completions'],
  ['openai', 'https://api.openai.com/v1', 'gpt-5-nano', 'openai_chat_completions'],
])('uses a five-token generation for %s without changing a binding', async (provider, endpoint, model, protocol) => {
  ports.fetch.mockReset()
  ports.fetch.mockResolvedValueOnce(reply({ data: [{ id: model, output_modalities: ['text'] }] }))
  ports.fetch.mockResolvedValueOnce(reply({ usage: { completion_tokens: 5 },
    choices: [{ finish_reason: 'length', message: { content: '' } }] }))
  ports.prices = ['input_tokens', 'output_tokens'].map(sku => price(model, sku, 100000,
    { resolved_provider: provider, protocol }))
  expect(await testApiKey('openai', 'fixture-secret', endpoint, context)).toMatchObject({ valid: true, billing_status: 'ok' })
  const body = JSON.parse(ports.fetch.mock.calls[1][1].body)
  expect(body).toMatchObject(provider === 'openai' ? { max_completion_tokens: 5 }
    : { max_tokens: 5, thinking: { type: 'disabled' } })
  expect(ports.fetch).toHaveBeenCalledTimes(2)
})


it('also retains a plain-text 402 explanation without disclosing the credential', async () => {
  ports.fetch.mockResolvedValueOnce(new Response(`${message}; fixture-secret`, { status: 402 }))
  const result = await testApiKey('openai', 'fixture-secret', base, context)
  expect(result).toMatchObject({ valid: false, billing_status: 'blocked' })
  expect(result.error).toContain(message)
  expect(result.error).not.toContain('fixture-secret')
})
