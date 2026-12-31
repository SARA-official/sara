import { randomUUID } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

const queue = vi.hoisted(() => ({ due: vi.fn(async () => undefined) }))
const auth = vi.hoisted(() => ({ createUser: vi.fn(), deleteUser: vi.fn(async () => undefined) }))
vi.mock('../../lib/auth', async (original) => ({ ...await original<object>(), getSupabaseServiceClient: () => ({ auth: { admin: auth } }) }))
vi.mock('../../queues', async (original) => ({ ...await original<object>(), enqueueOutboundSendDue: queue.due }))

import { closeDatabase, getDatabase } from '../../config/database'
import { isAdministration, OWN_DECISION_ROUTES } from '../../middleware/own-step-routes'
import { guestRoutes } from '../../routes/guests'
import { outboundSendRoutes } from '../../routes/outbound-send'
import { settingsOutboundGateRoutes } from '../../routes/settings-outbound-gate'
import { startConfigurationListener } from '../../ai-runtime/RuntimeConfigurationRevision'
import { runWithDatabaseTenantContext } from '../../services/DatabaseTenantContext'
import { identifyGuestKey, newGuestKey } from '../../services/guestAccess/guestKey'
import { guestAccessService, GUEST_SESSION_MS, guestSessionRefusal, presentLogin } from '../../services/GuestAccessService'
import { integrationAccountService } from '../../services/IntegrationAccountService'
import { admin, byKey, insert, newApp, newGuest, newTenant, signedIn, writeExample, type Person, type Tenant } from './work-fixture'

/** Guests: mail, settings, key and session, through the real routes. No mail leaves: nothing dispatches here. */
let http: Awaited<ReturnType<typeof newApp>>
let alpha: Tenant
let beta: Tenant
let accountId: string
const own = `owner-${randomUUID()}@example.invalid`
const other = 'kunde@example.invalid'

beforeAll(async () => {
  alpha = await newTenant('TEST Guests')
  beta = await newTenant('TEST Guests foreign')
  accountId = randomUUID()
  // As Core writes it: triggers of this table refuse a row without a tenant context.
  await runWithDatabaseTenantContext({ tenantId: alpha.tenantId, userId: alpha.userId, tenantRole: 'admin' }, () =>
    getDatabase().insertInto('integration_account').values({
      id: accountId, tenant_id: alpha.tenantId, user_id: alpha.userId, provider: 'google', provider_account_id: accountId,
      account_label: 'TEST', account_email: own, status: 'active', enabled_products: { mail: true }, capabilities: { mail: { send: true } },
    } as never).execute())
  vi.spyOn(integrationAccountService, 'getActiveAccount').mockResolvedValue({ id: accountId } as never)
  vi.spyOn(integrationAccountService, 'getValidAccessToken').mockResolvedValue('TEST token' as never)
  startConfigurationListener()
  http = await newApp(async (app) => {
    await app.register(outboundSendRoutes)
    await app.register(settingsOutboundGateRoutes)
    await app.register(guestRoutes)
  })
})
afterAll(async () => { await http.app.close(); await closeDatabase(); await admin.end() })

const inject = (person: Person, method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE', url: string, payload?: object) =>
  http.app.inject({ method, url, payload, headers: person.headers })

async function send(person: Person, to: string) {
  const draft = await insert('outbound_draft', {
    id: randomUUID(), tenant_id: alpha.tenantId, user_id: alpha.userId, source_account_id: accountId, subject: 'TEST',
    body_text: 'TEST, never sent.', to_addrs: JSON.stringify([{ email: to }]),
  })
  const answer = await inject(person, 'POST', '/api/outbound/send', { draft_id: draft.id, expected_version: Number(draft.version), request_id: randomUUID() })
  const { rows } = await admin.query('SELECT id, send_status FROM outbound_send WHERE draft_id = $1', [draft.id])
  return { status: answer.statusCode, code: answer.json().error?.code ?? answer.json().code, reason: answer.json().error?.details?.reason_code, sends: rows }
}

describe('sending mail', () => {
  it('is refused at "never" and queues nothing', async () => {
    const guest = await newGuest(alpha, alpha.agents.astra)
    expect(await send(guest, other)).toMatchObject({ status: 403, code: 'OWN_STEP_REFUSED', sends: [] })
    expect(await send(guest, own)).toMatchObject({ status: 403, code: 'OWN_STEP_REFUSED', sends: [] })
    expect(await send(alpha, other)).toMatchObject({ status: 202, sends: [{ send_status: 'queued' }] })
  })
  it('reaches only the addresses of the main user at "own_addresses", everybody at "all"', async () => {
    const guest = await newGuest(alpha, alpha.agents.astra, { send_mail: 'own_addresses' })
    expect(await send(guest, other)).toMatchObject({ status: 409, code: 'OUTBOUND_BLOCKED', reason: 'recipient_not_own', sends: [] })
    expect(await send(guest, own)).toMatchObject({ status: 202, sends: [{ send_status: 'queued' }] })
    // Read fresh: the change counts for the next mail.
    await admin.query(`UPDATE guest_access SET send_mail = 'all' WHERE id = $1`, [guest.accessId])
    expect(await send(guest, other)).toMatchObject({ status: 202 })
  })
  it('cancel, retry and reopen follow the same limit', async () => {
    const [foreign, mine] = [(await send(alpha, other)).sends[0].id, (await send(alpha, own)).sends[0].id]
    const command = async (person: Person, id: string, action: string) => {
      const answer = await inject(person, 'POST', `/api/outbound/send/${id}/${action}`, {})
      return [answer.statusCode, answer.json().error?.code ?? answer.json().code]
    }
    const never = await newGuest(alpha, alpha.agents.astra)
    for (const action of ['cancel', 'retry', 'reopen']) expect(await command(never, foreign, action)).toEqual([403, 'OWN_STEP_REFUSED'])
    const ownOnly = await newGuest(alpha, alpha.agents.astra, { send_mail: 'own_addresses' })
    expect(await command(ownOnly, foreign, 'cancel')).toEqual([409, 'OUTBOUND_BLOCKED'])
    expect((await command(ownOnly, mine, 'cancel'))[0]).toBe(200)
    expect((await command(alpha, foreign, 'cancel'))[0]).toBe(200)
  })
})

describe('what a guest never does', () => {
  it('changes no setting, whatever he may decide, and gets no rights of an administrator', async () => {
    const guest = await newGuest(alpha, alpha.agents.astra, { decide: true, send_mail: 'all' })
    for (const [method, url, body] of [
      ['PUT', '/api/settings/outbound-gate', { mode: 'normal' }], ['PATCH', `/api/guests/${guest.accessId}`, { decide: true }],
      ['POST', '/api/guests', { agent_id: alpha.agents.claude }], ['POST', `/api/guests/${guest.accessId}/key`, undefined],
    ] as const) {
      const answer = await inject(guest, method, url, body)
      expect([url, answer.statusCode, answer.json().error.code]).toEqual([url, 403, 'OWN_STEP_REFUSED'])
    }
    expect((await inject(guest, 'GET', '/api/guests')).statusCode).toBe(403)
    expect(isAdministration('PATCH', '/api/users/proactive')).toBe(true)
    expect(isAdministration('POST', '/api/users/proactive/wake')).toBe(false)
    expect(isAdministration('POST', '/api/integrations/imap/sync')).toBe(false)
    expect(isAdministration('DELETE', '/api/integrations/google/accounts/:accountId')).toBe(true)
    expect(isAdministration('PATCH', '/api/user/notifications/:id/read')).toBe(false)
    for (const route of OWN_DECISION_ROUTES) expect(route).toMatch(/^POST \/api\/\S+$/u)
  })
  it('only the user who gave the access sees and changes it', async () => {
    const guest = await newGuest(alpha, alpha.agents.astra)
    const list = (await inject(alpha, 'GET', '/api/guests')).json()
    expect(list.items.map((item: any) => [item.name, item.guest?.active ?? null])).toEqual([['Astra', true], ['Claude', null]])
    expect((await inject(alpha, 'PATCH', `/api/guests/${guest.accessId}`, { decide: true })).json()).toMatchObject({ decide: true, send_mail: 'never' })
    expect((await inject(beta, 'PATCH', `/api/guests/${guest.accessId}`, { decide: true })).statusCode).toBe(404)
    expect((await inject(alpha.member, 'GET', '/api/guests')).statusCode).toBe(403)
    const history = await admin.query(`SELECT r.after_json::text AS after FROM audit_activity a JOIN audit_revisions r ON r.activity_id = a.id WHERE a.tenant_id = $1 AND a.entity_type = 'guest_access'`, [alpha.tenantId]).catch(() => null)
    if (history) expect(history.rows.map((row) => row.after).join()).not.toContain('key_sha256')
  })
  it('sees nothing of another workspace', async () => {
    const guest = await newGuest(alpha, alpha.agents.astra)
    const foreign = { ...guest, headers: { ...guest.headers, 'x-sara-tenant-id': beta.tenantId } }
    expect((await inject(foreign, 'GET', '/api/tasks')).statusCode).toBe(403)
  })
})

describe('session and key', () => {
  it('counts only by key, for twelve hours, and ends at once when he is switched off', async () => {
    const guest = await newGuest(alpha, alpha.agents.astra)
    const open = (person: Person) => inject(person, 'GET', '/api/tasks').then((answer) => [answer.statusCode, answer.json().error?.code])
    expect(await open(guest)).toEqual([200, undefined])
    const now = Math.floor(Date.now() / 1000)
    expect(await open(signedIn(guest, { amr: [{ method: 'password', timestamp: now }] }))).toEqual([401, 'GUEST_SESSION_OVER'])
    expect(await open(signedIn(guest, {}))).toEqual([401, 'GUEST_SESSION_OVER'])
    const facts = { active: true, sessionsValidFrom: new Date(0) }
    expect(guestSessionRefusal(facts, { method: 'otp', at: now }, now * 1000 + GUEST_SESSION_MS - 1)).toBeNull()
    expect(guestSessionRefusal(facts, { method: 'otp', at: now }, now * 1000 + GUEST_SESSION_MS)).toContain('abgelaufen')
    // The facts are cached here; the database tells every process.
    await admin.query('UPDATE guest_access SET active = false WHERE id = $1', [guest.accessId])
    await vi.waitFor(async () => expect(await open(guest)).toEqual([401, 'GUEST_SESSION_OVER']), { timeout: 3000, interval: 50 })
    await admin.query('UPDATE guest_access SET active = true WHERE id = $1', [guest.accessId])
    await vi.waitFor(async () => expect((await open(guest))[0]).toBe(200), { timeout: 3000, interval: 50 })
    // A new key ends what the old one opened.
    await runWithDatabaseTenantContext({ tenantId: alpha.tenantId, userId: alpha.userId, tenantRole: 'admin' }, () =>
      guestAccessService.renewKey(alpha.tenantId, alpha.userId, guest.accessId, { traceId: randomUUID(), actorType: 'user', actorId: alpha.userId, source: 'test', tenantId: alpha.tenantId }))
    await vi.waitFor(async () => expect(await open(signedIn(guest, byKey(now - 5)))).toEqual([401, 'GUEST_SESSION_OVER']), { timeout: 3000, interval: 50 })
  })
  it('the key names its guest; every refusal looks the same', async () => {
    const { key, sha256 } = newGuestKey()
    const guest = await newGuest(alpha, alpha.agents.astra, { key_sha256: sha256 })
    const [server, outside] = [{ kind: 'server', address: null }, { kind: 'outside', address: '203.0.113.9' }] as const
    expect(await identifyGuestKey(key, server)).toMatchObject({ guestAccessId: guest.accessId, agentId: alpha.agents.astra, tenantId: alpha.tenantId, mainUserId: alpha.userId })
    expect(await identifyGuestKey(key, outside)).toBeNull()
    await admin.query('UPDATE guest_access SET external_login = true WHERE id = $1', [guest.accessId])
    expect(await identifyGuestKey(key, outside)).not.toBeNull()
    await admin.query('UPDATE guest_access SET active = false WHERE id = $1', [guest.accessId])
    expect(await identifyGuestKey(key, server)).toBeNull()
    const refused = async (headers: Record<string, string>) => {
      const answer = await http.app.inject({ method: 'POST', url: '/api/guest-session', headers })
      return [answer.statusCode, answer.body]
    }
    const off = await refused({ authorization: `Bearer ${key}` })
    expect(off[0]).toBe(401)
    expect(await refused({ authorization: `Bearer ${newGuestKey().key}` })).toEqual(off)
    expect(await refused({})).toEqual(off)
  })
})

describe('who is present', () => {
  const inside = <T>(extra: object, work: () => T) => runWithDatabaseTenantContext({
    tenantId: alpha.tenantId, userId: alpha.userId, login: { userId: alpha.userId, guest: null }, ...extra }, work)
  const decide = () => guestAccessService.assertOwnDecision(alpha.userId, 'decide')
  it('only somebody signed in, while his request runs', async () => {
    await inside({}, decide)
    const operation = { tenantId: alpha.tenantId, userId: alpha.userId, agentId: alpha.agents.sara, sessionId: 's', runId: 'r', threadId: null, turnId: null, leaseOwner: null, leaseGeneration: null }
    await expect(inside({ canonicalAgentOperation: operation }, decide)).rejects.toMatchObject({ statusCode: 403 })
    await expect(inside({ login: null }, decide)).rejects.toMatchObject({ statusCode: 403 })
    expect(inside({ login: { userId: alpha.userId, guest: null, ended: true } }, () => presentLogin(alpha.userId))).toBeNull()
  })
})

describe('what goes on after his request', () => {
  const during = <T>(guest: Person & { accessId: string }, work: () => Promise<T>) => runWithDatabaseTenantContext({
    tenantId: alpha.tenantId, userId: alpha.userId, tenantRole: 'user', login: { userId: alpha.userId,
      guest: { accessId: guest.accessId, accountId: guest.userId, agentId: alpha.agents.astra, name: 'Astra' } } }, work)

  it('his chat message carries his name, and so does what SARA writes for him in that turn', async () => {
    const guest = await newGuest(alpha, alpha.agents.astra)
    const thread = await insert('chat_threads', { tenant_id: alpha.tenantId, owner_user_id: alpha.userId, visibility: 'private', title: 'TEST Gast' })
    const { ChatService } = await import('../../services/ChatService')
    const message = await during(guest, () => new ChatService().createMessage(thread.id, alpha.tenantId,
      { role: 'user', content: 'Leg eine Aufgabe an' } as never, alpha.userId, { chatUserSenderClass: 'owner_delegate' }))
    const stored = await admin.query('SELECT message_params -> $2 AS sender FROM chat_messages WHERE id = $1', [message.id, 'sender'])
    expect(stored.rows[0].sender).toEqual({ class: 'owner_delegate', role: 'Astra', guest: guest.userId })

    const session = await insert('agent_session', { id: randomUUID(), tenant_id: alpha.tenantId, session_type: 'chat', source_entity_type: 'chat_thread', source_entity_id: thread.id, agent_id: alpha.agents.sara })
    const turn = await insert('chat_turn', { id: randomUUID(), tenant_id: alpha.tenantId, thread_id: thread.id, user_message_id: message.id,
      requested_by_user_id: alpha.userId, agent_id: alpha.agents.sara, agent_session_id: session.id, status: 'running' })
    const { executePlan } = await import('../../coreengine/executor/executePlan')
    const { buildPlanFromIntent } = await import('../../coreengine/planner/buildPlan')
    // Hours later, nobody signed in: only the message says who asked.
    const create = (turnId: string | null) => runWithDatabaseTenantContext({ tenantId: alpha.tenantId, userId: alpha.userId, tenantRole: 'admin',
      canonicalAgentOperation: { tenantId: alpha.tenantId, userId: alpha.userId, agentId: alpha.agents.sara, sessionId: session.id, runId: randomUUID(), threadId: thread.id, turnId, leaseOwner: null, leaseGeneration: null } }, () =>
      executePlan({
        context: { tenant_id: alpha.tenantId, hat_id: alpha.hatId, actor: { type: 'user', id: alpha.userId }, principal: { type: 'user', id: alpha.userId } },
        plan: buildPlanFromIntent({ intent: 'tasks.create', payload: { title: `TEST ${turnId}` } } as never), gate: 'instant', traceId: randomUUID(), source: 'ui',
      } as never))
    await create(turn.id)
    await create(null)
    const made = await admin.query(`SELECT title, created_by_agent_id, created_by_user_profile_id FROM task WHERE tenant_id = $1 AND title = ANY($2) ORDER BY title = 'TEST null'`,
      [alpha.tenantId, [`TEST ${turn.id}`, 'TEST null']])
    expect(made.rows).toEqual([
      { title: `TEST ${turn.id}`, created_by_agent_id: alpha.agents.astra, created_by_user_profile_id: null },
      { title: 'TEST null', created_by_agent_id: null, created_by_user_profile_id: alpha.userId },
    ])
    const task = (await admin.query('SELECT id FROM task WHERE title = $1', [`TEST ${turn.id}`])).rows[0]
    expect((await inject(guest, 'POST', `/api/tasks/${task.id}/comments`, { body: 'Gesehen' })).statusCode).toBe(201)
    const content = (await inject(alpha, 'GET', `/api/guests/${guest.accessId}/content`)).json()
    expect(content.items.map((item: any) => [item.kind, item.title])).toEqual([['comment', `TEST ${turn.id}`], ['task', `TEST ${turn.id}`], ['chat', 'TEST Gast']])
  })

  it('"nur Geteiltes": he is himself, without the private things of the main user', async () => {
    const guest = await newGuest(alpha, alpha.agents.astra, { sees: 'shared' })
    const thread = await insert('chat_threads', { tenant_id: alpha.tenantId, owner_user_id: alpha.userId, visibility: 'private', title: 'TEST privat' })
    const { ChatService } = await import('../../services/ChatService')
    const readAs = (userId: string) => runWithDatabaseTenantContext({ tenantId: alpha.tenantId, userId, tenantRole: 'user' }, () => new ChatService().getThreadById(thread.id, alpha.tenantId, userId))
    expect(await readAs(alpha.userId)).toBeTruthy()
    expect(await readAs(guest.userId)).toBeFalsy()
    const task = (await inject(guest, 'POST', '/api/tasks', { title: 'Vom Gast, geteilt' })).json()
    const row = (await admin.query('SELECT created_by_agent_id, created_by_user_profile_id FROM task WHERE id = $1', [task.id])).rows
    expect(row).toEqual([{ created_by_agent_id: alpha.agents.astra, created_by_user_profile_id: null }])
    expect((await inject(guest, 'PATCH', `/api/guests/${guest.accessId}`, { decide: true })).statusCode).toBe(403)
  })
})

describe('the key on the server of SARA', () => {
  const root = mkdtempSync(join(tmpdir(), 'guest-keys-'))
  const folder = join(root, 'guests')
  const file = join(folder, 'qwen-code-ds.env')
  const address = 'http://127.0.0.1:3221 http://127.0.0.1:3222'
  const said: string[] = []
  let agentId: string
  let id: string
  const row = async () => (await admin.query('SELECT key_sha256, active FROM guest_access WHERE id = $1', [id])).rows[0]
  const stored = () => /^SARA_BASE_URL="(.*)"\nSARA_GUEST_KEY="(.*)"\n$/u.exec(readFileSync(file, 'utf8'))!
  const counts = (key: string) => identifyGuestKey(key, { kind: 'server', address: null })
  const change = async (person: Person, method: 'POST' | 'PATCH' | 'DELETE', path: string, body?: object) => {
    const answer = await inject(person, method, `/api/guests${path}`, body)
    said.push(answer.body)
    return answer.json()
  }

  beforeAll(async () => {
    await writeExample(alpha)
    agentId = (await insert('agent', { tenant_id: alpha.tenantId, name: 'Qwen Code (ds)', display_name: '../../claude', role: 'project', agent_key: 'external_qwen_ds', harness: 'qwen' })).id
    auth.createUser.mockImplementation(async ({ email }: { email: string }) => {
      const user = { id: randomUUID(), email }
      await admin.query(`INSERT INTO auth.users (id, aud, role, email, confirmed_at) VALUES ($1, 'authenticated', 'authenticated', $2, now())`, [user.id, email])
      return { data: { user }, error: null }
    })
    for (const level of ['log', 'info', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation((...words) => { said.push(JSON.stringify(words)) })
    vi.stubEnv('SARA_KNOWLEDGE_DOOR_ACTOR_USER_ID', alpha.userId)
    vi.stubEnv('SARA_GUEST_KEY_DIR', folder)
    vi.stubEnv('SARA_GUEST_KEY_URL', address)
  })
  afterAll(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); rmSync(root, { recursive: true, force: true }) })

  it('is shown once, as before, while the folder is missing or not private', async () => {
    const made = await change(alpha, 'POST', '', { agent_id: agentId })
    id = made.guest.id
    expect(made).toMatchObject({ key: expect.stringMatching(/^[\w-]{43}$/u), guest: { key_on_server: false } })
    mkdirSync(folder, { mode: 0o755 })
    chmodSync(folder, 0o755)
    expect((await change(alpha, 'POST', `/${id}/key`)).key).toHaveLength(43)
    expect(readdirSync(folder)).toEqual([])
    chmodSync(folder, 0o700)
  })
  it('goes straight into the file of the employee, whatever he is called, and nobody sees it', async () => {
    const outside = join(root, 'elsewhere')
    writeFileSync(outside, 'mine')
    symlinkSync(outside, file)
    const answer = await change(alpha, 'POST', `/${id}/key`)
    expect(answer).toMatchObject({ key: null, guest: { key_on_server: true, active: true } })
    expect(readdirSync(folder)).toEqual(['qwen-code-ds.env'])
    expect(statSync(file).mode & 0o777).toBe(0o600)
    expect(readFileSync(outside, 'utf8')).toBe('mine')
    expect(stored()[1]).toBe(address)
    expect((await counts(stored()[2]!))?.guestAccessId).toBe(id)
  })
  it('a new key replaces it, a revoked one and a switched-off access remove it, switching on brings a new one', async () => {
    const first = stored()[2]!
    await change(alpha, 'POST', `/${id}/key`)
    const second = stored()[2]!
    expect([await counts(first), (await counts(second))?.guestAccessId]).toEqual([null, id])
    expect(await change(alpha, 'PATCH', `/${id}`, { active: false })).toMatchObject({ active: false, key_on_server: false })
    expect(readdirSync(folder)).toEqual([])
    expect(await change(alpha, 'PATCH', `/${id}`, { active: true })).toMatchObject({ active: true, key_on_server: true })
    const third = stored()[2]!
    expect([await counts(second), (await counts(third))?.guestAccessId]).toEqual([null, id])
    expect(await change(alpha, 'DELETE', `/${id}/key`)).toMatchObject({ key_created_at: null, key_on_server: false })
    expect(existsSync(file)).toBe(false)
    await change(alpha, 'POST', `/${id}/key`)
  })
  it('is shown as well for an employee on another server, and the file here follows', async () => {
    await change(alpha, 'PATCH', `/${id}`, { external_login: true })
    const shown = await change(alpha, 'POST', `/${id}/key`)
    expect(shown.guest.key_on_server).toBe(true)
    expect(stored()[2] === shown.key).toBe(true)
    // His program elsewhere keeps its key when the access is switched off and on.
    const { key_sha256: before } = await row()
    await change(alpha, 'PATCH', `/${id}`, { active: false })
    expect(await change(alpha, 'PATCH', `/${id}`, { active: true })).toMatchObject({ key_on_server: false })
    expect((await row()).key_sha256).toBe(before)
    await change(alpha, 'PATCH', `/${id}`, { external_login: false })
    said.splice(said.findIndex((words) => words.includes(shown.key)), 1)
    await change(alpha, 'POST', `/${id}/key`)
  })
  it('another workspace, another administrator and an unknown employee never write there', async () => {
    const before = readFileSync(file, 'utf8')
    const theirs = async (person: Tenant, agent: string, access: object = {}) => {
      const guest = await newGuest(person, agent, { key_sha256: newGuestKey().sha256, ...access })
      return (await inject(person, 'POST', `/api/guests/${guest.accessId}/key`)).json()
    }
    await writeExample(beta)
    const twin = await insert('agent', { tenant_id: beta.tenantId, name: 'Qwen Code (ds)', display_name: 'x', role: 'project', agent_key: 'external_qwen_ds', harness: 'qwen' })
    expect((await theirs(beta, twin.id)).key).toHaveLength(43)
    const madeUp = await insert('agent', { tenant_id: alpha.tenantId, name: 'Qwen Code ds', display_name: 'x', role: 'project', agent_key: 'made_up', harness: 'qwen' })
    expect((await theirs(alpha, madeUp.id)).key).toHaveLength(43)
    const claude = await insert('agent', { tenant_id: alpha.tenantId, name: 'Claude', display_name: 'x', role: 'project', agent_key: 'external_claude', harness: 'claude' })
    const other = await newGuest(alpha, claude.id, { key_sha256: newGuestKey().sha256, main_user_id: alpha.member.userId })
    const shown = await runWithDatabaseTenantContext({ tenantId: alpha.tenantId, userId: alpha.member.userId, tenantRole: 'admin' }, () =>
      guestAccessService.renewKey(alpha.tenantId, alpha.member.userId, other.accessId, { traceId: randomUUID(), actorType: 'user', actorId: alpha.member.userId, source: 'settings', tenantId: alpha.tenantId }))
    expect(shown.key).toHaveLength(43)
    expect([readdirSync(folder), readFileSync(file, 'utf8')]).toEqual([['qwen-code-ds.env'], before])
  })
  it('appears in no answer, no log and nowhere in the database', async () => {
    const key = stored()[2]!
    expect(said.length).toBeGreaterThan(8)
    expect(said.some((words) => words.includes(key))).toBe(false)
    const { rows } = await admin.query(`SELECT count(*)::int AS n FROM audit_revisions WHERE position($1 in audit_revisions::text) > 0`, [key])
    expect(rows[0].n).toBe(0)
  })
})
