import { randomUUID } from 'node:crypto'
import type { FastifyInstance } from 'fastify'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { closeDatabase } from '../../config/database'
import { userRoutes } from '../../routes/user'
import { signInSessions } from '../../services/SignInSessions'
import { admin, newApp, newGuest, newTenant, signedIn, type Person, type Tenant } from '../work/work-fixture'

/**
 * Real routes, real functions, real roles. Only `auth.sessions` is made here, because in the test
 * database no auth server has run; the columns, owner and rights are those of the real one.
 */
const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) Version/26.5 Mobile/15E148 Safari/604.1'
const MAC = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/159.0.0.0 Safari/537.36'
let app: FastifyInstance
let base: string
let alpha: Tenant
let beta: Tenant

/** A sign-in of this person: the row at the auth server and a token that names it. */
async function signIn(person: Person, userAgent: string, method = 'password'): Promise<Person & { sessionId: string }> {
  const sessionId = randomUUID()
  await admin.query('INSERT INTO auth.sessions (id, user_id, created_at, refreshed_at, user_agent) VALUES ($1, $2, now(), now() AT TIME ZONE \'UTC\', $3)',
    [sessionId, person.userId, userAgent])
  return { ...signedIn(person, { session_id: sessionId, amr: [{ method, timestamp: Math.floor(Date.now() / 1000) }] }), sessionId }
}
const call = (person: Person, method: 'GET' | 'DELETE' | 'POST', path: string, payload?: object) =>
  app.inject({ method, url: `/api/user${path}`, headers: person.headers, ...(payload ? { payload } : {}) })
const list = async (person: Person) => (await call(person, 'GET', '/sessions')).json().data
const exists = async (id: string) => (await admin.query('SELECT 1 FROM auth.sessions WHERE id = $1', [id])).rowCount === 1

beforeAll(async () => {
  await admin.query(`
    CREATE TABLE auth.sessions (id uuid PRIMARY KEY, user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
      created_at timestamptz, updated_at timestamptz, refreshed_at timestamp, user_agent text);
    CREATE INDEX ON auth.sessions (user_id);
    ALTER TABLE auth.sessions ENABLE ROW LEVEL SECURITY;
    ALTER TABLE auth.sessions OWNER TO supabase_auth_admin;
    GRANT USAGE ON SCHEMA auth TO postgres;
    GRANT ALL ON auth.sessions TO postgres`)
  alpha = await newTenant('TEST Sign-ins')
  beta = await newTenant('TEST Sign-ins foreign')
  ;({ app } = await newApp(async (more) => { await more.register(userRoutes, { prefix: '/api/user' }) }))
  base = await app.listen({ port: 0, host: '127.0.0.1' })
})
beforeEach(async () => { await admin.query('DELETE FROM auth.sessions'); signInSessions.forget() })
afterAll(async () => {
  await app?.close()
  await admin.query('DROP TABLE IF EXISTS auth.sessions')
  await closeDatabase()
  await admin.end()
})

describe('own sign-ins', () => {
  it('lists devices, marks this one by its session, and shows programs as one row', async () => {
    const phone = await signIn(alpha, IPHONE)
    const mac = await signIn(alpha, MAC)
    for (const program of ['Python-urllib/3.12', 'node', 'Mozilla/5.0 (X11; Linux x86_64) HeadlessChrome/145.0.0.0']) await signIn(alpha, program)
    await signIn(beta, MAC)

    const seen = await list(phone)
    expect(seen.available).toBe(true)
    expect(seen.devices.map((row: { id: string; current: boolean }) => [row.id, row.current])).toEqual([[phone.sessionId, true], [mac.sessionId, false]])
    expect(seen.automatic.count).toBe(3)
    expect((await list(mac)).devices[0]).toMatchObject({ id: mac.sessionId, current: true, user_agent: MAC })
  })

  it('ends one device, all other devices, or the programs, and never this one', async () => {
    const [phone, mac, old, tool] = [await signIn(alpha, IPHONE), await signIn(alpha, MAC), await signIn(alpha, MAC), await signIn(alpha, 'node')]
    expect((await call(old, 'GET', '/sessions')).statusCode).toBe(200)

    expect((await call(phone, 'DELETE', `/sessions/${old.sessionId}`)).json().data.ended).toBe(1)
    const refused = await call(old, 'GET', '/sessions')
    expect([refused.statusCode, refused.headers['x-sara-session']]).toEqual([401, 'ended'])

    expect((await call(phone, 'DELETE', '/sessions?which=other_devices')).json().data.ended).toBe(1)
    expect((await call(mac, 'GET', '/sessions')).statusCode).toBe(401)
    expect((await call(tool, 'GET', '/sessions')).statusCode).toBe(200)

    expect((await call(phone, 'DELETE', '/sessions?which=automatic')).json().data.ended).toBe(1)
    expect((await call(tool, 'GET', '/sessions')).statusCode).toBe(401)
    expect((await list(phone)).devices).toHaveLength(1)
  })

  it('shows and ends nothing of another person', async () => {
    const [mine, foreign, member] = [await signIn(alpha, MAC), await signIn(beta, MAC), await signIn(alpha.member, MAC)]
    for (const victim of [foreign, member]) {
      expect((await call(mine, 'DELETE', `/sessions/${victim.sessionId}`)).json().data.ended).toBe(0)
      expect(await exists(victim.sessionId)).toBe(true)
    }
    await call(mine, 'DELETE', '/sessions?which=other_devices')
    expect(await exists(foreign.sessionId) && await exists(member.sessionId)).toBe(true)
    // Somebody else's session in the token, or a made-up one, opens nothing either.
    expect((await call(signedIn(alpha, { session_id: foreign.sessionId }), 'GET', '/sessions')).statusCode).toBe(401)
    expect((await call(signedIn(alpha, { session_id: randomUUID() }), 'GET', '/sessions')).statusCode).toBe(401)
  })

  it('keeps the main user\'s devices from a guest', async () => {
    const mine = await signIn(alpha, MAC)
    const account = await newGuest(alpha, alpha.agents.astra)
    const guest = await signIn(account, 'node', 'otp')
    expect((await list(guest)).devices.map((row: { id: string }) => row.id)).toEqual([guest.sessionId])
    expect((await call(guest, 'DELETE', `/sessions/${mine.sessionId}`)).statusCode).toBe(403)
    expect(await exists(mine.sessionId)).toBe(true)
  })

  it('gives Core no way around the functions', async () => {
    const { rows } = await admin.query(`SELECT has_schema_privilege('sara_app', 'auth', 'USAGE') AS schema,
      has_table_privilege('sara_app', 'auth.sessions', 'SELECT, DELETE') AS sessions,
      has_function_privilege('authenticated', 'public.auth_own_sessions_v1(uuid)', 'EXECUTE') AS browser`)
    expect(rows[0]).toEqual({ schema: false, sessions: false, browser: false })
  })
})

describe('tokens', () => {
  it('without a session pass by their signature', async () => {
    expect((await call(alpha, 'GET', '/sessions')).statusCode).toBe(200)
  })

  it('renewed for hours keep working, because a renewal keeps the session', async () => {
    const tool = await signIn(alpha, 'node')
    for (let renewal = 0; renewal < 3; renewal += 1) {
      await admin.query('UPDATE auth.sessions SET refreshed_at = now() AT TIME ZONE \'UTC\' WHERE id = $1', [tool.sessionId])
      signInSessions.forget()
      expect((await call(signedIn(alpha, { session_id: tool.sessionId }), 'GET', '/sessions')).statusCode).toBe(200)
    }
  })

  it('are refused for one request, not signed out, while the check gives no answer', async () => {
    const mine = await signIn(alpha, MAC)
    await admin.query('REVOKE EXECUTE ON FUNCTION public.auth_session_exists_v1(uuid, uuid) FROM sara_app')
    try {
      const answer = await call(mine, 'GET', '/sessions')
      expect([answer.statusCode, answer.headers['x-sara-session']]).toEqual([503, undefined])
    } finally {
      await admin.query('GRANT EXECUTE ON FUNCTION public.auth_session_exists_v1(uuid, uuid) TO sara_app')
    }
    expect((await call(mine, 'GET', '/sessions')).statusCode).toBe(200)
  })

  it('end an open stream within 15 seconds, and only the one of the ended session', async () => {
    const [phone, mac] = [await signIn(alpha, IPHONE), await signIn(alpha, MAC)]
    const open = async (person: Person) => {
      const response = await fetch(`${base}/api/tasks/events`, { headers: person.headers })
      expect(response.status).toBe(200)
      const state = { open: true }
      void (async () => { try { for await (const _ of response.body!) { /* events */ } } catch { /* cut */ } state.open = false })()
      return state
    }
    const [lost, kept] = [await open(phone), await open(mac)]
    await new Promise((resolve) => setTimeout(resolve, 5_000))
    expect([lost.open, kept.open]).toEqual([true, true])
    // Behind the back of this process, as another Core process or Auth itself would.
    await admin.query('DELETE FROM auth.sessions WHERE id = $1', [phone.sessionId])
    const ended = Date.now()
    await vi.waitFor(() => expect(lost.open).toBe(false), { timeout: 15_000, interval: 100 })
    console.info(`stream cut after ${Date.now() - ended} ms`)
    expect(kept.open).toBe(true)
  })
})

describe('a new password', () => {
  it('is set as the person, so Auth ends all other sign-ins and keeps this one', async () => {
    const [mine, lost] = [await signIn(alpha, MAC), await signIn(alpha, IPHONE)]
    const real = globalThis.fetch
    const asked: string[] = []
    vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', process.env.SUPABASE_SERVICE_ROLE_KEY || 'test-only')
    // What the auth server does, seen in the real installation: PUT /user ends every other session.
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input))
      if (!url.pathname.startsWith('/auth/v1/')) return real(input, init)
      asked.push(`${init?.method} ${url.pathname}`)
      if (url.pathname === '/auth/v1/user') {
        expect(new Headers(init?.headers).get('authorization')).toBe(mine.headers.authorization)
        await admin.query('DELETE FROM auth.sessions WHERE user_id = $1 AND id <> $2', [alpha.userId, mine.sessionId])
        return Response.json({ id: alpha.userId })
      }
      return Response.json({ access_token: 'probe', refresh_token: 'probe', expires_in: 3600, token_type: 'bearer', user: { id: alpha.userId } })
    })
    try {
      const answer = await call(mine, 'POST', '/password', { current_password: 'Old-Password-1', new_password: 'New-Password-2' })
      expect(answer.statusCode).toBe(200)
    } finally { vi.restoreAllMocks(); vi.unstubAllEnvs() }
    expect(asked).toEqual(['POST /auth/v1/token', 'PUT /auth/v1/user'])
    expect((await call(lost, 'GET', '/sessions')).statusCode).toBe(401)
    expect((await call(mine, 'GET', '/sessions')).statusCode).toBe(200)
  })
})
