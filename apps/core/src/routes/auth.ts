/**
 * Authentication Routes
 *
 * Provides user authentication endpoints:
 * - POST /auth/register - Register new user
 * - POST /auth/login - Email/password login
 * - POST /auth/refresh - Refresh access token
 * - POST /auth/reset-password/confirm - Confirm password reset
 * - GET /auth/me - Get current user profile
 */

import { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify'
import { sql } from 'kysely'
import { z } from 'zod'
import { createHash } from 'crypto'
import { UI_LOCALES, type UiLocale } from '@sara/contracts/src/locale'
import { getSupabaseClient } from '../lib/auth'
import { getDatabase } from '../config/database'
import { initializeOnboardingRegistration } from '../onboarding/onboardingWorkspaceState'
import { runWithDatabaseTenantContext } from '../services/DatabaseTenantContext'
import { tenantAccessService } from '../services/TenantAccessService'
import { requireAuth } from '../middleware/auth'

const strongPasswordSchema = z
  .string()
  .min(12, 'Password must be at least 12 characters')
  .regex(/[A-Z]/, 'Password must include at least one uppercase letter')
  .regex(/[a-z]/, 'Password must include at least one lowercase letter')
  .regex(/[0-9]/, 'Password must include at least one number')
  .regex(/[^A-Za-z0-9]/, 'Password must include at least one special character')

/**
 * Register request schema
 */
const registerSchema = z.object({
  email: z.string().email('Invalid email address'),
  password: strongPasswordSchema,
  invitation_token: z.string().min(32, 'Invitation token is required'),
  metadata: z.record(z.string(), z.any()).default({}),
  // The language the person registered in; the first screens after sign-in keep it.
  ui_locale: z.enum(UI_LOCALES).optional(),
})

const invitationPreviewSchema = z.object({
  token: z.string().min(32, 'Invitation token is required'),
})

const invitationAcceptSchema = z.object({
  invitation_token: z.string().min(32, 'Invitation token is required'),
})

interface OpenTenantInvitation {
  id: string
  tenant_id: string
  tenant_name: string
  email: string
  role: string
  invited_by: string | null
  expires_at: Date | string
}

interface ExistingInvitationProfile {
  user_id: string
}

function hashInvitationToken(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

async function lookupOpenInvitationByTokenHash(
  db: any,
  tokenHash: string
): Promise<OpenTenantInvitation | null> {
  const result = await sql<OpenTenantInvitation>`
    SELECT *
    FROM public.lookup_open_tenant_invitation_by_token(${tokenHash})
  `.execute(db)

  return result.rows[0] ?? null
}

async function findExistingInvitationProfile(
  db: any,
  invitation: OpenTenantInvitation,
  normalizedEmail: string
): Promise<ExistingInvitationProfile | null> {
  return runWithDatabaseTenantContext(
    {
      tenantId: invitation.tenant_id,
      userId: null,
      tenantRole: invitation.role,
      isPlatformAdmin: false,
    },
    () =>
      db
        .selectFrom('user_profiles')
        .select(['user_id'])
        .where('tenant_id', '=', invitation.tenant_id)
        .where('email', '=', normalizedEmail)
        .executeTakeFirst()
  )
}

async function provisionInvitedUser(input: {
  db: any
  invitation: OpenTenantInvitation
  userId: string
  normalizedEmail: string
  fullName: string | null
  initializeWelcome?: { locale?: UiLocale }
}): Promise<void> {
  const { db, invitation, userId, normalizedEmail, fullName } = input

  await runWithDatabaseTenantContext(
    {
      tenantId: invitation.tenant_id,
      userId,
      tenantRole: invitation.role,
      isPlatformAdmin: false,
    },
    () =>
      db.transaction().execute(async (trx: any) => {
        await trx
          .insertInto('user_profiles')
          .values({
            id: userId,
            user_id: userId,
            email: normalizedEmail,
            full_name: fullName,
            tenant_id: invitation.tenant_id,
            role: invitation.role,
            created_at: new Date(),
            updated_at: new Date(),
          })
          .onConflict((oc: any) => oc.column('user_id').doNothing())
          .execute()

        await trx
          .insertInto('user_roles')
          .values({
            user_id: userId,
            tenant_id: invitation.tenant_id,
            role: invitation.role,
            assigned_by: invitation.invited_by,
            assigned_at: new Date(),
          })
          .onConflict((oc: any) =>
            oc.columns(['user_id', 'tenant_id']).doUpdateSet({
              role: invitation.role,
              assigned_by: invitation.invited_by,
              assigned_at: new Date(),
            })
          )
          .execute()

        const invitationUpdate = await trx
          .updateTable('tenant_invitations')
          .set({
            accepted_by: userId,
            accepted_at: new Date(),
            updated_at: new Date(),
          })
          .where('id', '=', invitation.id)
          .where('accepted_at', 'is', null)
          .where('revoked_at', 'is', null)
          .executeTakeFirst()

        if (Number(invitationUpdate?.numUpdatedRows ?? 0) !== 1) {
          throw new Error('Tenant invitation was already accepted or revoked.')
        }

        await sql`
          SELECT public.confirm_invited_auth_user_email(
            ${userId},
            ${normalizedEmail},
            ${invitation.tenant_id}
          )
        `.execute(trx)
        if (input.initializeWelcome) {
          await initializeOnboardingRegistration(trx, { userId, tenantId: invitation.tenant_id }, input.initializeWelcome.locale)
        }
      })
  )

  // The membership this user's access is derived from just changed. Drop the
  // cached access facts so the grant is live on the next request instead of
  // waiting out TENANT_ACCESS_CACHE_TTL_MS.
  tenantAccessService.invalidateUserAccess(userId)
}

/**
 * Login request schema
 */
const loginSchema = z.object({
  email: z.string().email('Invalid email address'),
  password: z.string().min(1, 'Password is required'),
})

/**
 * Confirm password reset schema
 */
const confirmPasswordResetSchema = z.object({
  token: z.string().min(1, 'Token is required'),
  password: strongPasswordSchema,
})

/**
 * Register authentication routes
 */
export async function authRoutes(fastify: FastifyInstance) {
  const loginRateLimit = { max: 10, timeWindow: 60_000 }
  const registerRateLimit = { max: 5, timeWindow: 60_000 }
  const refreshRateLimit = { max: 20, timeWindow: 60_000 }
  const resetConfirmRateLimit = { max: 5, timeWindow: 15 * 60_000 }
  const meRateLimit = { max: 120, timeWindow: 60_000 }

  /**
   * GET /auth/register/invitation
   * Validate an invitation token and return the invited registration identity.
   */
  fastify.get(
    '/register/invitation',
    { config: { rateLimit: registerRateLimit } },
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const query = invitationPreviewSchema.parse(request.query)
        const invitationTokenHash = hashInvitationToken(query.token.trim())
        const db = getDatabase() as any
        const invitation = await lookupOpenInvitationByTokenHash(db, invitationTokenHash)

        if (!invitation) {
          return reply.status(404).send({
            error: 'Invitation not found, expired, revoked, or already accepted.',
            status: 'error',
          })
        }

        return reply.send({
          status: 'success',
          invitation: {
            email: invitation.email,
            role: invitation.role,
            expires_at: invitation.expires_at,
            tenant: {
              id: invitation.tenant_id,
              name: invitation.tenant_name,
            },
          },
        })
      } catch (error: any) {
        if (error.name === 'ZodError') {
          return reply.status(400).send({
            error: 'Invalid invitation token',
            details: error.errors,
          })
        }

        fastify.log.error(error)
        return reply.status(500).send({
          error: 'Internal server error',
        })
      }
    }
  )

  /**
   * POST /auth/register/invitation/accept
   * Attach an invitation to the authenticated account without moving its legacy primary tenant.
   */
  fastify.post(
    '/register/invitation/accept',
    {
      preHandler: [requireAuth],
      config: { rateLimit: registerRateLimit },
    },
    async (request: FastifyRequest, reply: FastifyReply) => {
      reply.header('Cache-Control', 'no-store')
      try {
        const body = invitationAcceptSchema.parse(request.body)
        const normalizedEmail = request.user?.email?.trim().toLowerCase()
        if (!request.user?.id || !normalizedEmail) {
          return reply.status(401).send({ error: 'Authenticated email is required.' })
        }

        const db = getDatabase() as any
        const invitation = await lookupOpenInvitationByTokenHash(
          db,
          hashInvitationToken(body.invitation_token.trim())
        )
        if (!invitation) {
          return reply.status(404).send({
            error: 'Invitation not found, expired, revoked, or already accepted.',
          })
        }
        if (invitation.email.trim().toLowerCase() !== normalizedEmail) {
          return reply.status(403).send({
            error: 'This invitation is assigned to a different email address.',
          })
        }

        await provisionInvitedUser({
          db,
          invitation,
          userId: request.user.id,
          normalizedEmail,
          fullName: null,
        })
        return reply.send({
          status: 'success',
          tenant: {
            id: invitation.tenant_id,
            name: invitation.tenant_name,
            role: invitation.role,
          },
        })
      } catch (error: any) {
        if (error instanceof z.ZodError) {
          return reply.status(400).send({ error: 'Invalid invitation token' })
        }
        fastify.log.error(error)
        return reply.status(500).send({ error: 'Invitation could not be accepted.' })
      }
    }
  )

  /**
   * POST /auth/register
   * Register a new user account
   */
  fastify.post(
    '/register',
    { config: { rateLimit: registerRateLimit } },
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const body = registerSchema.parse(request.body)
        const normalizedEmail = body.email.trim().toLowerCase()
        const invitationTokenHash = hashInvitationToken(body.invitation_token.trim())
        const db = getDatabase() as any

        const invitation = await lookupOpenInvitationByTokenHash(db, invitationTokenHash)

        if (!invitation) {
          return reply.status(403).send({
            error: 'A valid tenant invitation is required to register.',
            status: 'error',
          })
        }

        if (invitation.email.trim().toLowerCase() !== normalizedEmail) {
          return reply.status(403).send({
            error: 'This invitation is assigned to a different email address.',
            status: 'error',
          })
        }

        const rawFullName = body.metadata?.full_name || body.metadata?.name
        const fullName =
          typeof rawFullName === 'string' && rawFullName.trim() ? rawFullName.trim() : null

        const existingProfile = await findExistingInvitationProfile(db, invitation, normalizedEmail)

        if (existingProfile?.user_id) {
          return reply.status(409).send({
            error: 'An account with this email already exists. Sign in to accept the invitation.',
            code: 'EXISTING_ACCOUNT_SIGN_IN_REQUIRED',
            status: 'error',
          })
        }

        const supabase = getSupabaseClient()

        const { data, error } = await supabase.auth.signUp({
          email: normalizedEmail,
          password: body.password,
          options: {
            data: {
              full_name: fullName || undefined,
              tenant_id: invitation.tenant_id,
              tenant_role: invitation.role,
            },
          },
        })

        if (error) {
          return reply.status(400).send({
            error: error.message,
            status: 'error',
          })
        }

        if (!data.user?.id) {
          return reply.status(500).send({
            error: 'Signup succeeded but no user was returned.',
            status: 'error',
          })
        }

        if (Array.isArray(data.user.identities) && data.user.identities.length === 0) {
          return reply.status(400).send({
            error: 'A user with this email already exists. Use the existing account invite flow.',
            status: 'error',
          })
        }

        await provisionInvitedUser({
          db,
          invitation,
          userId: data.user.id,
          normalizedEmail,
          fullName,
          initializeWelcome: { locale: body.ui_locale },
        })

        return reply.status(201).send({
          status: 'success',
          message: 'Account created successfully',
          user: {
            id: data.user?.id,
            email: data.user?.email,
            emailConfirmed: data.user?.email_confirmed_at !== null,
          },
        })
      } catch (error: any) {
        if (error.name === 'ZodError') {
          return reply.status(400).send({
            error: 'Invalid request data',
            details: error.errors,
          })
        }

        fastify.log.error(error)
        return reply.status(500).send({
          error: 'Internal server error',
        })
      }
    }
  )

  /**
   * POST /auth/login
   * Authenticate user with email/password
   */
  fastify.post(
    '/login',
    { config: { rateLimit: loginRateLimit } },
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const body = loginSchema.parse(request.body)

        const supabase = getSupabaseClient()
        const { data, error } = await supabase.auth.signInWithPassword({
          email: body.email,
          password: body.password,
        })

        if (error) {
          return reply.status(401).send({
            error: 'Invalid credentials',
            status: 'error',
          })
        }

        return reply.send({
          status: 'success',
          message: 'Logged in successfully',
          access_token: data.session?.access_token,
          refresh_token: data.session?.refresh_token,
          user: {
            id: data.user?.id,
            email: data.user?.email,
          },
          expires_at: data.session?.expires_at,
        })
      } catch (error: any) {
        if (error.name === 'ZodError') {
          return reply.status(400).send({
            error: 'Invalid request data',
            details: error.errors,
          })
        }

        fastify.log.error(error)
        return reply.status(500).send({
          error: 'Internal server error',
        })
      }
    }
  )

  /**
   * POST /auth/refresh
   * Refresh access token using refresh token
   */
  fastify.post(
    '/refresh',
    { config: { rateLimit: refreshRateLimit } },
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const body = z
          .object({
            refresh_token: z.string().min(1),
          })
          .parse(request.body)

        const supabase = getSupabaseClient()
        const { data, error } = await supabase.auth.refreshSession({
          refresh_token: body.refresh_token,
        })

        if (error) {
          return reply.status(401).send({
            error: 'Invalid or expired refresh token',
          })
        }

        return reply.send({
          status: 'success',
          access_token: data.session?.access_token,
          refresh_token: data.session?.refresh_token,
          expires_at: data.session?.expires_at,
        })
      } catch (error: any) {
        if (error.name === 'ZodError') {
          return reply.status(400).send({
            error: 'Invalid request data',
          })
        }

        fastify.log.error(error)
        return reply.status(500).send({
          error: 'Internal server error',
        })
      }
    }
  )

  /**
   * POST /auth/reset-password/confirm
   * Confirm password reset with new password
   */
  fastify.post(
    '/reset-password/confirm',
    { config: { rateLimit: resetConfirmRateLimit } },
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const body = confirmPasswordResetSchema.parse(request.body)

        const authHeader = request.headers.authorization
        if (!authHeader?.startsWith('Bearer ')) {
          return reply.status(401).send({
            error: 'Unauthorized - No token provided',
          })
        }

        const token = authHeader.substring(7)
        const supabase = getSupabaseClient(token)
        const { error } = await supabase.auth.updateUser({
          password: body.password,
        })

        if (error) {
          return reply.status(400).send({
            error: error.message,
          })
        }

        return reply.send({
          status: 'success',
          message: 'Password updated successfully',
        })
      } catch (error: any) {
        if (error.name === 'ZodError') {
          return reply.status(400).send({
            error: 'Invalid request data',
          })
        }

        fastify.log.error(error)
        return reply.status(500).send({
          error: 'Internal server error',
        })
      }
    }
  )

  /**
   * GET /auth/me
   * Get current user profile
   */
  fastify.get(
    '/me',
    { config: { rateLimit: meRateLimit } },
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        const authHeader = request.headers.authorization
        if (!authHeader?.startsWith('Bearer ')) {
          return reply.status(401).send({
            error: 'Unauthorized - No token provided',
          })
        }

        const token = authHeader.substring(7)
        const supabase = getSupabaseClient(token)
        const { data, error } = await supabase.auth.getUser()

        if (error || !data.user) {
          return reply.status(401).send({
            error: 'Invalid or expired token',
          })
        }

        return reply.send({
          status: 'success',
          user: {
            id: data.user.id,
            email: data.user.email,
            email_confirmed: data.user.email_confirmed_at !== null,
            created_at: data.user.created_at,
            updated_at: data.user.updated_at,
            metadata: data.user.user_metadata,
          },
        })
      } catch (error: any) {
        fastify.log.error(error)
        return reply.status(500).send({
          error: 'Internal server error',
        })
      }
    }
  )
}
