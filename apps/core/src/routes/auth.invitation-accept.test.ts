import { beforeEach, describe, expect, it, vi } from 'vitest'
import Fastify from 'fastify'
import type { FastifyReply, FastifyRequest } from 'fastify'

const state = vi.hoisted(() => ({
  invitationEmail: 'owner@example.test',
  insertedTables: [] as string[],
  profileConflict: '',
  membershipConflict: '',
  invitationUpdates: 0,
  rawCalls: 0,
  existingProfileUserId: null as string | null,
  supabaseClientCalls: 0,
}))

function insertBuilder(table: string) {
  const builder: any = {
    values: () => builder,
    onConflict: (callback: (conflict: any) => unknown) => {
      callback({
        column: () => ({
          doNothing: () => {
            state.profileConflict = 'do-nothing'
            return builder
          },
        }),
        columns: () => ({
          doUpdateSet: () => {
            state.membershipConflict = 'upsert-membership'
            return builder
          },
        }),
      })
      return builder
    },
    execute: async () => {
      state.insertedTables.push(table)
    },
  }
  return builder
}

const db = vi.hoisted(() => {
  const database: any = {
    getExecutor: () => {
      const executor: any = {
        transformQuery: (node: unknown) => node,
        compileQuery: (node: unknown) => node,
        executeQuery: async () => {
          state.rawCalls += 1
          if (state.rawCalls === 1) {
            return {
              rows: [
                {
                  id: '11111111-1111-4111-8111-111111111111',
                  tenant_id: '22222222-2222-4222-8222-222222222222',
                  tenant_name: 'Invited Workspace',
                  email: state.invitationEmail,
                  role: 'admin',
                  invited_by: '33333333-3333-4333-8333-333333333333',
                  expires_at: new Date('2026-08-01T00:00:00.000Z'),
                },
              ],
            }
          }
          return { rows: [{ confirm_invited_auth_user_email: true }] }
        },
        withPlugins: () => executor,
      }
      return executor
    },
    executeQuery: async () => {
      if (state.rawCalls === 0) {
        return {
          rows: [
            {
              id: '11111111-1111-4111-8111-111111111111',
              tenant_id: '22222222-2222-4222-8222-222222222222',
              tenant_name: 'Invited Workspace',
              email: state.invitationEmail,
              role: 'admin',
              invited_by: '33333333-3333-4333-8333-333333333333',
              expires_at: new Date('2026-08-01T00:00:00.000Z'),
            },
          ],
        }
      }
      return { rows: [{ confirm_invited_auth_user_email: true }] }
    },
    transaction: () => ({ execute: async (callback: (trx: any) => unknown) => callback(database) }),
    insertInto: (table: string) => insertBuilder(table),
    updateTable: () => {
      const builder: any = {
        set: () => builder,
        where: () => builder,
        executeTakeFirst: async () => {
          state.invitationUpdates += 1
          return { numUpdatedRows: 1n }
        },
      }
      return builder
    },
    selectFrom: () => {
      const builder: any = {
        select: () => builder,
        where: () => builder,
        executeTakeFirst: async () =>
          state.existingProfileUserId ? { user_id: state.existingProfileUserId } : undefined,
      }
      return builder
    },
  }
  return database
})

vi.mock('../config/database', async (importOriginal) => ({
  ...await importOriginal<typeof import('../config/database')>(),
  getDatabase: () => db,
}))
vi.mock('../services/DatabaseTenantContext', () => ({
  runWithDatabaseTenantContext: async (_context: unknown, callback: () => unknown) => callback(),
}))
vi.mock('../lib/auth', () => ({
  getSupabaseClient: () => {
    state.supabaseClientCalls += 1
    return {
      auth: {
        signUp: async () => ({
          data: {
            user: {
              id: '55555555-5555-4555-8555-555555555555',
              email: state.invitationEmail,
              email_confirmed_at: null,
              identities: [{ id: 'identity' }],
            },
          },
          error: null,
        }),
      },
    }
  },
  getSupabaseServiceClient: () => ({ auth: { admin: {} } }),
}))
vi.mock('../middleware/auth', () => ({
  requireAuth: async (request: FastifyRequest, reply: FastifyReply) => {
    if (request.headers['x-test-user'] !== '1') {
      return reply.status(401).send({ error: 'Unauthorized' })
    }
    request.user = {
      id: '44444444-4444-4444-8444-444444444444',
      email: 'owner@example.test',
      role: 'user',
    }
  },
}))

import { authRoutes } from './auth'

async function buildApp() {
  const app = Fastify()
  await app.register(authRoutes, { prefix: '/api/auth' })
  return app
}

describe('authenticated existing-account invitation acceptance', () => {
  beforeEach(() => {
    state.invitationEmail = 'owner@example.test'
    state.insertedTables = []
    state.profileConflict = ''
    state.membershipConflict = ''
    state.invitationUpdates = 0
    state.rawCalls = 0
    state.existingProfileUserId = null
    state.supabaseClientCalls = 0
  })

  it('does not register the orphaned service-role email verification or reset request proxies', async () => {
    const app = await buildApp()

    const verifyEmail = await app.inject({
      method: 'POST',
      url: '/api/auth/verify-email',
      payload: { email: 'owner@example.test', token: 'unused-token' },
    })
    const resetPassword = await app.inject({
      method: 'POST',
      url: '/api/auth/reset-password',
      payload: { email: 'owner@example.test' },
    })

    expect(verifyEmail.statusCode).toBe(404)
    expect(resetPassword.statusCode).toBe(404)
    await app.close()
  })

  it('requires authentication and matching invitation email', async () => {
    const app = await buildApp()
    const unauthenticated = await app.inject({
      method: 'POST',
      url: '/api/auth/register/invitation/accept',
      payload: { invitation_token: 'x'.repeat(32) },
    })
    state.invitationEmail = 'another@example.test'
    const mismatch = await app.inject({
      method: 'POST',
      url: '/api/auth/register/invitation/accept',
      headers: { 'x-test-user': '1' },
      payload: { invitation_token: 'x'.repeat(32) },
    })

    expect(unauthenticated.statusCode).toBe(401)
    expect(mismatch.statusCode).toBe(403)
    expect(state.insertedTables).toEqual([])
    await app.close()
  })

  it('adds membership while leaving an existing primary profile untouched', async () => {
    const app = await buildApp()
    const response = await app.inject({
      method: 'POST',
      url: '/api/auth/register/invitation/accept',
      headers: { 'x-test-user': '1' },
      payload: { invitation_token: 'x'.repeat(32) },
    })

    expect(response.statusCode).toBe(200)
    expect(response.json().tenant).toEqual({
      id: '22222222-2222-4222-8222-222222222222',
      name: 'Invited Workspace',
      role: 'admin',
    })
    expect(state.insertedTables).toEqual(['user_profiles', 'user_roles'])
    expect(state.profileConflict).toBe('do-nothing')
    expect(state.membershipConflict).toBe('upsert-membership')
    expect(state.invitationUpdates).toBe(1)
    await app.close()
  })

  it('returns the existing-account conflict before constructing Supabase', async () => {
    state.existingProfileUserId = '44444444-4444-4444-8444-444444444444'
    const app = await buildApp()

    const response = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: {
        email: state.invitationEmail,
        password: 'Valid-password-123!',
        invitation_token: 'x'.repeat(32),
      },
    })

    expect(response.statusCode).toBe(409)
    expect(response.json()).toMatchObject({ code: 'EXISTING_ACCOUNT_SIGN_IN_REQUIRED' })
    expect(state.supabaseClientCalls).toBe(0)
    await app.close()
  })

  it('constructs Supabase for a registration without an existing profile', async () => {
    const app = await buildApp()

    const response = await app.inject({
      method: 'POST',
      url: '/api/auth/register',
      payload: {
        email: state.invitationEmail,
        password: 'Valid-password-123!',
        invitation_token: 'x'.repeat(32),
      },
    })

    expect(response.statusCode).toBe(201)
    expect(state.supabaseClientCalls).toBe(1)
    await app.close()
  })
})
