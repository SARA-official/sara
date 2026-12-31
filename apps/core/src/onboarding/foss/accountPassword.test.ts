import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const auth = vi.hoisted(() => ({ users: [] as Record<string, any>[], update: vi.fn() }))
vi.mock('../../lib/auth', () => ({
  getSupabaseServiceClient: () => ({ auth: { admin: {
    listUsers: async () => ({ data: { users: auth.users }, error: null }), updateUserById: auth.update,
  } } }),
}))

import { resetFossAccountPassword } from './accountPassword'

const password = 'New-Password-123'
const technical = {
  id: 'technical', email: 'onboarding+1@setup.invalid', banned_until: '2126-12-29T00:00:00Z',
  app_metadata: { sara_foss_setup_installation_id: '1' },
}
const owner = { id: 'owner', email: 'owner@example.test', app_metadata: { foss_welcome_owner_operation: 'a', foss_welcome_owner_activated: 'a' } }
const invited = { id: 'invited', email: 'invited@example.test', app_metadata: {} }

describe('reset-password on the server', () => {
  const ask = vi.fn(async () => password)
  beforeEach(() => {
    vi.stubEnv('SARA_DEPLOYMENT_MODE', 'foss')
    auth.users = [technical, owner, invited]
    auth.update.mockReset().mockImplementation(async (id: string, change: Record<string, unknown>) => ({
      data: { user: { id, ...(change.email_confirm ? { email_confirmed_at: 'now' } : {}) } }, error: null,
    }))
    ask.mockClear()
  })
  afterEach(() => { vi.unstubAllEnvs() })

  it('sets the password of the first account and of an invited one, whose address stays unconfirmed', async () => {
    await expect(resetFossAccountPassword(' Owner@example.test ', ask)).resolves.toEqual({ awaitsConfirmation: false })
    expect(auth.update).toHaveBeenLastCalledWith('owner', { password, email_confirm: true })
    await expect(resetFossAccountPassword(invited.email, ask)).resolves.toEqual({ awaitsConfirmation: true })
    expect(auth.update).toHaveBeenLastCalledWith('invited', { password })
  })

  it('refuses outside a self-hosted installation, before it asks for anything', async () => {
    vi.stubEnv('SARA_DEPLOYMENT_MODE', 'saas')
    await expect(resetFossAccountPassword(owner.email, ask)).rejects.toThrow(/only in a self-hosted/u)
    vi.stubEnv('SARA_DEPLOYMENT_MODE', 'foss')
    auth.users = [owner]
    await expect(resetFossAccountPassword(owner.email, ask)).rejects.toThrow(/does not point to the Auth service/u)
    expect(ask).not.toHaveBeenCalled()
    expect(auth.update).not.toHaveBeenCalled()
  })

  it('names an unknown and a locked account', async () => {
    await expect(resetFossAccountPassword('nobody@example.test', ask)).rejects.toThrow(/no account with the address nobody@example.test/u)
    await expect(resetFossAccountPassword(technical.email, ask)).rejects.toThrow(/no account/u)
    auth.users = [technical, { ...owner, banned_until: '2126-12-29T00:00:00Z' }]
    await expect(resetFossAccountPassword(owner.email, ask)).rejects.toThrow(/locked/u)
    expect(auth.update).not.toHaveBeenCalled()
  })

  it('never repeats the password in a message', async () => {
    const weak = 'only-small-letters'
    const refused = await resetFossAccountPassword(owner.email, async () => weak).catch((error: Error) => error.message)
    expect(refused).toMatch(/at least 12 characters/u)
    expect(refused).not.toContain(weak)
    auth.update.mockResolvedValue({ data: { user: null }, error: { status: 422, code: 'weak_password', message: `bad ${password}` } })
    const failed = await resetFossAccountPassword(owner.email, ask).catch((error: Error) => error.message)
    expect(failed).toMatch(/weak_password.*old one still applies/u)
    expect(failed).not.toContain(password)
    for (const status of [0, 502, undefined]) {
      auth.update.mockResolvedValue({ data: { user: null }, error: { status, message: `lost ${password}` } })
      const uncertain = await resetFossAccountPassword(owner.email, ask).catch((error: Error) => error.message)
      expect(uncertain).toMatch(/not certain which password applies now. Run the command again/u)
      expect(uncertain).not.toContain(password)
    }
  })
})
