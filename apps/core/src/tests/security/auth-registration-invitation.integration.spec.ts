import { createHash, randomUUID } from 'crypto'
import Fastify, { type FastifyInstance } from 'fastify'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { closeDatabase } from '../../config/database'
import { env } from '../../config/env'
import { authRoutes } from '../../routes/auth'

const tenantId = randomUUID()
const invitationId = randomUUID()
const existingUserId = randomUUID()
const invitedEmail = `registration-owner-${randomUUID().slice(0, 8)}@tenant-isolation.invalid`
const invitationToken = `registration-token-${randomUUID()}-${randomUUID()}`
const invitationTokenHash = createHash('sha256').update(invitationToken).digest('hex')

type AuthEmailConfirmationColumn = 'email_confirmed_at' | 'confirmed_at'

const adminPool = new pg.Pool({
  connectionString:
    process.env.SARA_TEST_ADMIN_DATABASE_URL ||
    process.env.SARA_MIGRATION_DATABASE_URL ||
    process.env.ADMIN_DATABASE_URL ||
    process.env.SARA_TEST_ADMIN_DATABASE_URL!,
  max: 2,
})

let app: FastifyInstance | null = null
let authEmailConfirmationColumn: AuthEmailConfirmationColumn

function q(value: string): string {
  if (!/^[a-z_][a-z0-9_]*$/i.test(value)) {
    throw new Error(`Unsafe SQL identifier: ${value}`)
  }
  return `"${value}"`
}

async function resolveAuthEmailConfirmationColumn(
  client: pg.PoolClient
): Promise<AuthEmailConfirmationColumn> {
  const result = await client.query<{ column_name: string }>(`
    SELECT column_name
    FROM information_schema.columns
    WHERE table_schema = 'auth'
      AND table_name = 'users'
      AND column_name IN ('email_confirmed_at', 'confirmed_at')
    ORDER BY CASE column_name
      WHEN 'email_confirmed_at' THEN 0
      WHEN 'confirmed_at' THEN 1
    END
  `)
  const column = result.rows[0]?.column_name
  if (column === 'email_confirmed_at' || column === 'confirmed_at') {
    return column
  }
  throw new Error('auth.users must expose email_confirmed_at or confirmed_at')
}

async function cleanupSeededData(): Promise<void> {
  const client = await adminPool.connect()
  try {
    await client.query('BEGIN')
    await client.query('DELETE FROM public.tenant_invitations WHERE id = $1', [invitationId])
    await client.query('DELETE FROM public.user_roles WHERE user_id = $1', [existingUserId])
    await client.query('DELETE FROM public.user_profiles WHERE user_id = $1', [existingUserId])
    await client.query('DELETE FROM auth.users WHERE id = $1', [existingUserId])
    await client.query('DELETE FROM public.tenant WHERE id = $1', [tenantId])
    await client.query('COMMIT')
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  } finally {
    client.release()
  }
}

async function seedInvitation(): Promise<void> {
  const client = await adminPool.connect()
  try {
    await client.query('BEGIN')
    await client.query('INSERT INTO public.tenant (id, name) VALUES ($1, $2)', [
      tenantId,
      `registration-invite-${tenantId.slice(0, 8)}`,
    ])
    await client.query(
      `
        INSERT INTO public.tenant_invitations (
          id, tenant_id, email, role, token_hash, expires_at, created_at, updated_at
        )
        VALUES ($1, $2, $3, 'admin', $4, now() + interval '14 days', now(), now())
      `,
      [invitationId, tenantId, invitedEmail, invitationTokenHash]
    )
    await client.query('COMMIT')
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  } finally {
    client.release()
  }
}

async function seedPartialInvitedUser(): Promise<void> {
  const client = await adminPool.connect()
  try {
    await client.query('BEGIN')
    await client.query(
      `
        INSERT INTO auth.users (
          id, aud, role, email, ${q(authEmailConfirmationColumn)},
          raw_app_meta_data, raw_user_meta_data, created_at, updated_at
        )
        VALUES ($1, 'authenticated', 'authenticated', $2, NULL, '{}'::jsonb, $3::jsonb, now(), now())
      `,
      [
        existingUserId,
        invitedEmail,
        JSON.stringify({
          full_name: 'Pending Owner',
          tenant_id: tenantId,
          tenant_role: 'admin',
        }),
      ]
    )
    await client.query(
      `
        INSERT INTO auth.identities (
          id, provider_id, user_id, provider, identity_data, created_at, updated_at
        )
        VALUES ($1, $2, $3, 'email', $4::jsonb, now(), now())
      `,
      [
        randomUUID(),
        existingUserId,
        existingUserId,
        JSON.stringify({
          sub: existingUserId,
          email: invitedEmail,
          email_verified: false,
        }),
      ]
    )
    await client.query(
      `
        INSERT INTO public.user_profiles (id, user_id, email, full_name, tenant_id, role)
        VALUES ($1, $1, $2, 'Pending Owner', $3, 'user')
        ON CONFLICT (user_id) DO UPDATE SET
          email = EXCLUDED.email,
          full_name = EXCLUDED.full_name,
          tenant_id = EXCLUDED.tenant_id,
          role = EXCLUDED.role,
          updated_at = now()
      `,
      [existingUserId, invitedEmail, tenantId]
    )
    await client.query('COMMIT')
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  } finally {
    client.release()
  }
}

describe('auth registration invitation lookup', () => {
  beforeAll(async () => {
    expect(env.DATABASE_URL).toContain('sara_app')
    await cleanupSeededData()
    const client = await adminPool.connect()
    try {
      authEmailConfirmationColumn = await resolveAuthEmailConfirmationColumn(client)
    } finally {
      client.release()
    }
    await seedInvitation()

    app = Fastify({ logger: false })
    await app.register(authRoutes, { prefix: '/api/auth' })
    await app.ready()
  }, 30_000)

  afterAll(async () => {
    if (app) {
      await app.close()
    }
    await closeDatabase()
    await cleanupSeededData()
    await adminPool.end()
  }, 30_000)

  it('validates an open invitation token without authenticated tenant context', async () => {
    const response = await app!.inject({
      method: 'GET',
      url: `/api/auth/register/invitation?token=${encodeURIComponent(invitationToken)}`,
    })

    expect(response.statusCode).toBe(200)
    expect(response.json()).toMatchObject({
      status: 'success',
      invitation: {
        email: invitedEmail,
        role: 'admin',
        tenant: {
          id: tenantId,
        },
      },
    })
  })

  it('rejects an invitation token submitted with the wrong email before signup', async () => {
    const response = await app!.inject({
      method: 'POST',
      url: '/api/auth/register',
      headers: { 'content-type': 'application/json' },
      payload: {
        email: `wrong-${invitedEmail}`,
        password: 'StrongPass123!',
        invitation_token: invitationToken,
        metadata: { full_name: 'Wrong Email' },
      },
    })

    expect(response.statusCode).toBe(403)
    expect(response.json()).toMatchObject({
      status: 'error',
      error: 'This invitation is assigned to a different email address.',
    })
  })

  it('does not expose metadata for an invalid invitation token', async () => {
    const response = await app!.inject({
      method: 'GET',
      url: '/api/auth/register/invitation?token=invalid-invalid-invalid-invalid-token',
    })

    expect(response.statusCode).toBe(404)
  })

  it('requires an existing invited account to sign in without changing invitation state', async () => {
    await seedPartialInvitedUser()

    const response = await app!.inject({
      method: 'POST',
      url: '/api/auth/register',
      headers: { 'content-type': 'application/json' },
      payload: {
        email: invitedEmail,
        password: 'StrongPass123!',
        invitation_token: invitationToken,
        metadata: { full_name: 'Pending Owner' },
      },
    })

    expect(response.statusCode).toBe(409)
    expect(response.json()).toMatchObject({
      status: 'error',
      code: 'EXISTING_ACCOUNT_SIGN_IN_REQUIRED',
      error: 'An account with this email already exists. Sign in to accept the invitation.',
    })

    const client = await adminPool.connect()
    try {
      const profile = await client.query(
        'SELECT tenant_id, role FROM public.user_profiles WHERE user_id = $1',
        [existingUserId]
      )
      expect(profile.rows).toEqual([{ tenant_id: tenantId, role: 'user' }])

      const role = await client.query(
        'SELECT tenant_id, role FROM public.user_roles WHERE user_id = $1',
        [existingUserId]
      )
      expect(role.rows).toEqual([])

      const invitation = await client.query(
        'SELECT accepted_by, accepted_at FROM public.tenant_invitations WHERE id = $1',
        [invitationId]
      )
      expect(invitation.rows[0]?.accepted_by).toBeNull()
      expect(invitation.rows[0]?.accepted_at).toBeNull()

      const authUser = await client.query(
        `
          SELECT ${q(authEmailConfirmationColumn)} AS email_confirmation_at,
                 raw_user_meta_data->>'email_verified' AS email_verified
          FROM auth.users
          WHERE id = $1
        `,
        [existingUserId]
      )
      expect(authUser.rows[0]?.email_confirmation_at).toBeNull()
      expect(authUser.rows[0]?.email_verified).toBeNull()

      const identity = await client.query(
        `
          SELECT identity_data->>'email_verified' AS email_verified
          FROM auth.identities
          WHERE user_id = $1
            AND provider = 'email'
        `,
        [existingUserId]
      )
      expect(identity.rows[0]?.email_verified).toBe('false')
    } finally {
      client.release()
    }
  })
})
