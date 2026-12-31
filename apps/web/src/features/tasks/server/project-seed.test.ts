import { hydrate, QueryClient } from '@tanstack/react-query'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { projectKeys } from '../model/project-keys'
import { NOT_CLOSED } from '../project/order-states'

const requestHeaders = vi.hoisted(() => ({ current: new Headers() }))
vi.mock('server-only', () => ({}))
vi.mock('next/headers', () => ({ headers: async () => requestHeaders.current, cookies: async () => ({ getAll: () => [], get: () => undefined }) }))

import { readProjectSeed } from './project-seed'

const USER = '11111111-1111-4111-8111-111111111111'
const TENANT = '22222222-2222-4222-8222-222222222222'
const BOARD = '33333333-3333-4333-8333-333333333333'
const project = { id: 'p1', name: 'SARA', prefix: 'SARA', boardId: BOARD, owner: { kind: 'person', id: USER, name: 'S' } }

function open({ expiresIn = 600, dest = 'document', workspaceUser = USER } = {}) {
  const claims = Buffer.from(JSON.stringify({ sub: USER, exp: Math.floor(Date.now() / 1000) + expiresIn })).toString('base64url')
  const session = `base64-${Buffer.from(JSON.stringify({ access_token: `h.${claims}.s` })).toString('base64url')}`
  requestHeaders.current = new Headers({
    'sec-fetch-dest': dest,
    'user-agent': 'Mozilla/5.0 (iPhone) Mobile/15E148',
    cookie: `sb-board-auth-token=${session}; sara.active-workspace=${encodeURIComponent(`v1:${workspaceUser}:${TENANT}`)}`,
  })
}
const answers: Record<string, unknown> = {
  '/api/work/order-projects': { items: [project] },
  '/api/work/projects/p1/overview': { topics: [] },
  '/api/tags': [{ id: 't1', name: 'Frage an den Eigentümer', color: null }, { id: 't2', name: 'Other', color: null }],
  '/api/work/projects/p1/orders': { items: [], total: 4, nextCursor: null },
}
const core = vi.fn(async (input: string, _init: RequestInit) => {
  const body = answers[new URL(input).pathname]
  return new Response(JSON.stringify(body ?? {}), { status: body ? 200 : 404 })
})
const read = (query: string) => readProjectSeed(new URLSearchParams(query))

describe('readProjectSeed', () => {
  beforeEach(() => {
    core.mockClear()
    vi.stubGlobal('fetch', core)
    vi.stubEnv('SARA_CORE_API_URL', 'http://core.invalid')
    open()
  })

  it('fills the entries the overview reads, under the reader and the workspace it asked for', async () => {
    const seed = await read(`board=${BOARD}&view=overview`)
    expect(seed).toMatchObject({ userId: USER, workspaceId: TENANT, first: { phone: true } })
    const client = new QueryClient()
    hydrate(client, seed?.state)
    expect(client.getQueryData(projectKeys.list)).toEqual([project])
    expect(client.getQueryData(projectKeys.overview('p1'))).toEqual({ topics: [] })
    expect(client.getQueryData(projectKeys.orders('p1', { tagId: 't1', states: NOT_CLOSED }))).toMatchObject({ pages: [{ total: 4 }] })
    for (const [, init] of core.mock.calls) {
      expect(init).toMatchObject({ cache: 'no-store', headers: { 'X-SARA-Tenant-ID': TENANT } })
      expect((init.headers as Record<string, string>).authorization).toMatch(/^Bearer /)
      expect(init.headers).toHaveProperty('x-forwarded-for')
    }
  })

  it('asks for no workspace that belongs to another reader', async () => {
    open({ workspaceUser: '99999999-9999-4999-8999-999999999999' })
    expect((await read(`board=${BOARD}`))?.workspaceId).toBeNull()
    expect(core.mock.calls[0]?.[1].headers).not.toHaveProperty('X-SARA-Tenant-ID')
  })

  it('reads nothing with an expired session, for a step inside the app, or without a board', async () => {
    open({ expiresIn: -1 })
    expect(await read(`board=${BOARD}`)).toBeNull()
    open({ dest: 'empty' })
    expect(await read(`board=${BOARD}`)).toBeNull()
    open()
    expect(await read('')).toBeNull()
    expect(core).not.toHaveBeenCalled()
  })

  it('is no seed for an ordinary board', async () => {
    expect(await read('board=44444444-4444-4444-8444-444444444444')).toBeNull()
  })

  it('leaves out an order it may not read and keeps the rest', async () => {
    const client = new QueryClient()
    const orderId = '55555555-5555-4555-8555-555555555555'
    hydrate(client, (await read(`board=${BOARD}&task=${orderId}`))?.state)
    expect(client.getQueryData(projectKeys.order(orderId))).toBeUndefined()
    expect(client.getQueryData(projectKeys.overview('p1'))).toBeDefined()
  })
})
