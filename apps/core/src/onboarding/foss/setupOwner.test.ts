import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

type AuthUser = {
  id: string; email: string; password?: string; email_confirmed_at?: string; banned_until?: string
  app_metadata: Record<string, unknown>
}

const auth = vi.hoisted(() => ({ users: [] as AuthUser[], mails: 0, updates: 0 }))
const setup = vi.hoisted(() => ({
  progress: {} as Record<string, unknown>, claimed: false,
  finish: vi.fn(), claimedOwner: undefined as Record<string, unknown> | undefined,
}))

vi.mock('../../config/env', () => ({ env: { SUPABASE_URL: 'http://auth.test', SUPABASE_ANON_KEY: 'anon' } }))
vi.mock('../../config/database', () => {
  const db = { transaction: () => ({ execute: (work: (transaction: unknown) => unknown) => work({}) }) }
  return { getDatabase: () => db }
})
vi.mock('../../lib/auth', () => {
  const find = (id: string) => auth.users.find(user => user.id === id) ?? null
  return {
    getSupabaseServiceClient: () => ({ auth: { admin: {
      listUsers: async () => ({ data: { users: auth.users }, error: null }),
      getUserById: async (id: string) => ({ data: { user: find(id) }, error: null }),
      updateUserById: async (id: string, change: Record<string, any>) => {
        const user = find(id)!
        auth.updates += 1
        if (change.password) user.password = change.password
        if (change.email_confirm) user.email_confirmed_at = '2026-12-29T19:00:00Z'
        if (change.ban_duration === 'none') delete user.banned_until
        Object.assign(user.app_metadata, change.app_metadata)
        return { data: { user }, error: null }
      },
    } } }),
    getSupabaseClient: () => ({ auth: { resend: async () => { auth.mails += 1; return { error: new Error('no mail') } } } }),
  }
})
vi.mock('../../services/ChatService', () => ({ ChatService: class {} }))
vi.mock('../../services/TenantAccessService', () => ({ tenantAccessService: { invalidateUserAccess: vi.fn() } }))
vi.mock('../onboardingWorkspaceState', () => ({ ONBOARDING_THREAD_CATEGORY: 'onboarding', commitFossOnboardingTransfer: vi.fn() }))
vi.mock('../onboardingDefaultModel', () => ({ setOnboardingDefaultModel: vi.fn() }))
vi.mock('./setupSession', () => ({
  beginFossSetupOperation: async () => ({ generation: 1, progress: setup.progress }),
  checkpointFossSetupOperation: async () => setup.progress,
  finishFossSetupOperation: async (_db: unknown, _session: string, _generation: number, update: { claimed?: boolean } = {}) => {
    if (update.claimed) setup.claimed = true
  },
  isFossWelcomeInstallation: () => process.env.SARA_DEPLOYMENT_MODE === 'foss',
  readClaimedFossOwner: async () => setup.claimedOwner,
  setupUnavailable: () => Object.assign(new Error('unavailable'), { code: 'FOSS_SETUP_UNAVAILABLE' }),
}))

const operationId = '11111111-1111-4111-8111-111111111111'
const binding = { operationId, email: 'owner@example.test', userId: 'owner', threadId: 'thread' }
const input = { name: 'Owner', email: 'Owner@example.test', password: 'First-Password-1' }
const staged = (): AuthUser => ({
  id: 'owner', email: binding.email, banned_until: '2126-12-29T00:00:00Z',
  app_metadata: { foss_welcome_owner_operation: operationId },
})

describe('the first account of a self-hosted installation', () => {
  let signupClosed: boolean
  let completeFossSetupOwner: typeof import('./setupOwner').completeFossSetupOwner
  let confirmClaimedFossOwner: typeof import('./setupOwner').confirmClaimedFossOwner

  beforeEach(async () => {
    signupClosed = true
    Object.assign(auth, { users: [staged()], mails: 0, updates: 0 })
    Object.assign(setup, { claimed: false, claimedOwner: undefined, progress: {
      tenantId: 'tenant', name: 'Owner', owner: binding,
      model: { providerId: 'local', modelId: 'model', credentialId: 'credential', greeting: { content: 'Hello' } },
    } })
    vi.stubEnv('SARA_DEPLOYMENT_MODE', 'foss')
    vi.stubGlobal('fetch', async () => Response.json({ disable_signup: signupClosed, mailer_autoconfirm: false }))
    vi.resetModules()
    ;({ completeFossSetupOwner, confirmClaimedFossOwner } = await import('./setupOwner'))
  })
  afterEach(() => {
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
  })

  it('is confirmed and opened without auto-confirm and without a mail', async () => {
    await completeFossSetupOwner('session', input)
    expect(auth.users[0]).toMatchObject({ password: input.password, email_confirmed_at: expect.any(String) })
    expect(auth.users[0]?.banned_until).toBeUndefined()
    expect(auth.mails).toBe(0)
    expect(setup.claimed).toBe(true)
  })

  it('takes the password typed last when an earlier try stopped before setup closed', async () => {
    auth.users = [{ ...staged(), banned_until: undefined, password: input.password,
      app_metadata: { foss_welcome_owner_operation: operationId, foss_welcome_owner_activated: operationId } }]
    await completeFossSetupOwner('session', { ...input, password: 'Second-Password-2' })
    expect(auth.users[0]).toMatchObject({ password: 'Second-Password-2', email_confirmed_at: expect.any(String) })
  })

  it('stays closed while public signup is open', async () => {
    signupClosed = false
    await expect(completeFossSetupOwner('session', input)).rejects.toMatchObject({ code: 'FOSS_SETUP_PUBLIC_SIGNUP_OPEN' })
    expect(auth.users[0]).toEqual(staged())
    expect(setup.claimed).toBe(false)
  })

  it('stores a single word as the given name, so that Anna on anna@... is greeted', async () => {
    const { givenName } = await import('./setupOwner')
    expect([' Anna ', 'Anna Muster', ' '].map(givenName)).toEqual(['Anna', null, null])
  })

  it('refuses a second owner', async () => {
    await expect(completeFossSetupOwner('session', { ...input, email: 'second@example.test' }))
      .rejects.toMatchObject({ code: 'FOSS_SETUP_OWNER_CONFLICT' })
    setup.progress = { ...setup.progress, owner: null }
    await expect(completeFossSetupOwner('session', input)).rejects.toMatchObject({ code: 'FOSS_SETUP_OWNER_CONFLICT' })
    expect(auth.updates).toBe(0)
  })

  it('lets in a first account that an earlier version left waiting for a mail, and nobody else', async () => {
    const activated = { foss_welcome_owner_operation: operationId, foss_welcome_owner_activated: operationId }
    auth.users = [{ id: 'owner', email: binding.email, app_metadata: activated }, { id: 'invited', email: 'invited@example.test', app_metadata: {} }]
    await confirmClaimedFossOwner()
    expect(auth.updates).toBe(0)
    setup.claimedOwner = binding
    await confirmClaimedFossOwner()
    await confirmClaimedFossOwner()
    expect(auth.users.map(user => Boolean(user.email_confirmed_at))).toEqual([true, false])
    expect(auth.updates).toBe(1)
  })
})
