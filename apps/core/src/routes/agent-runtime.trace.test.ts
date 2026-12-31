import Fastify from 'fastify'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
vi.hoisted(() => { process.env.DATABASE_URL ??= 'postgresql://unit:tests@127.0.0.1:1/unused' })

const mocks = vi.hoisted(() => ({
  getTrace: vi.fn(), getTraceContextBlock: vi.fn(), privateSession: vi.fn(),
  state: { authenticated: true, diagnostics: true, foreignOwner: false },
}))
vi.mock('../middleware/auth', () => ({
  requireAuth: async (request: any, reply: any) => {
    if (!mocks.state.authenticated) return reply.status(401).send({ error: 'Unauthorized' })
    request.tenantId = '11111111-1111-4111-8111-111111111111'
    request.user = { id: '33333333-3333-4333-8333-333333333333' }
  },
}))
vi.mock('../middleware/settingsCapabilities', () => ({
  requireWorkspaceRuntimeDiagnostics: async (_request: unknown, reply: any) => {
    if (!mocks.state.diagnostics) return reply.status(403).send({ error: 'Forbidden' })
  },
  requireWorkspaceRuntimeProcess: vi.fn(), workspaceCapabilityGranted: vi.fn(),
}))
vi.mock('../config/database', () => ({
  getDatabase: () => {
    const query: Record<string, unknown> = {}
    query.selectFrom = query.select = query.where = () => query
    query.executeTakeFirst = mocks.privateSession
    return query
  },
}))
vi.mock('../services/AgentRuntimeService', () => ({ agentRuntimeService: {} }))
vi.mock('../services/AgentSessionService', () => ({ agentSessionService: mocks }))
import { agentRuntimeRoutes } from './agent-runtime'

const tenant = '11111111-1111-4111-8111-111111111111'
const session = '22222222-2222-4222-8222-222222222222'
const block = '44444444-4444-4444-8444-444444444444'
const path = `/api/system/agent-runtime/trace/${session}`
let app: ReturnType<typeof Fastify>
beforeEach(async () => {
  vi.resetAllMocks()
  Object.assign(mocks.state, { authenticated: true, diagnostics: true, foreignOwner: false })
  mocks.privateSession.mockImplementation(async () => mocks.state.foreignOwner ? { id: session } : undefined)
  mocks.getTraceContextBlock.mockResolvedValue({ id: block, content: 'Complete note\nÄ完整' })
  app = Fastify()
  await app.register(agentRuntimeRoutes)
})
afterEach(async () => { await app.close() })

describe('selected working note on the existing trace route', () => {
  it('selects one block with authenticated scope and returns only its complete content', async () => {
    const response = await app.inject({ method: 'GET', url: `${path}?contextBlockId=${block}&tenantId=attacker` })
    expect(response.statusCode).toBe(200)
    expect(response.json()).toEqual({ context_blocks: [{ id: block, content: 'Complete note\nÄ完整' }] })
    expect(mocks.getTraceContextBlock).toHaveBeenCalledWith(tenant, session, block)
    expect(mocks.getTrace).not.toHaveBeenCalled()
    expect(mocks.privateSession).toHaveBeenCalledTimes(1)
  })

  it('returns 404 for a missing or out-of-scope block without a full-trace fallback', async () => {
    mocks.getTraceContextBlock.mockResolvedValue(undefined)
    const response = await app.inject({ method: 'GET', url: `${path}?contextBlockId=${block}` })
    expect(response.statusCode).toBe(404)
    expect(mocks.getTrace).not.toHaveBeenCalled()
  })

  it.each(['', 'invalid', `${block}&contextBlockId=${block}`])('rejects malformed block selection %s without a fallback', async (selection) => {
    const response = await app.inject({ method: 'GET', url: `${path}?contextBlockId=${selection}` })
    expect(response.statusCode).toBe(400)
    expect(mocks.getTraceContextBlock).not.toHaveBeenCalled()
    expect(mocks.getTrace).not.toHaveBeenCalled()
  })

  it.each([
    ['authentication', { authenticated: false }, 401],
    ['diagnostics capability', { diagnostics: false }, 403],
    ['Proactive private ownership', { foreignOwner: true }, 404],
  ] as const)('keeps the existing %s gate before either trace read', async (_gate, state, status) => {
    Object.assign(mocks.state, state)
    const response = await app.inject({ method: 'GET', url: `${path}?contextBlockId=${block}` })
    expect(response.statusCode).toBe(status)
    expect(mocks.getTraceContextBlock).not.toHaveBeenCalled()
    expect(mocks.getTrace).not.toHaveBeenCalled()
  })

  it('preserves the complete existing result and service call when no block is selected', async () => {
    const trace = { session: { id: session }, events: [], context_blocks: [], asks: [], runs: [], steps: [], usage_tree: { retained: true } }
    mocks.getTrace.mockResolvedValue(trace)
    const response = await app.inject({ method: 'GET', url: path })
    expect(response.statusCode).toBe(200)
    expect(response.json()).toEqual(trace)
    expect(mocks.getTrace).toHaveBeenCalledWith(tenant, session)
    expect(mocks.getTraceContextBlock).not.toHaveBeenCalled()
  })
})
