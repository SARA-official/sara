import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { UI_LOCALES } from '@sara/contracts/src/locale'
import { getDatabase } from '../../config/database'
import { OperationError } from '../../utils/errors'
import { getPublicAppUrl } from '../../utils/publicUrls'
import { onboardingLocaleSchema } from '../onboardingWorkspaceState'
import type { FossSetupSnapshot, FossWelcomeSetupCapability } from './setupContracts'
import { fossPasswordSchema } from './authIdentity'
import { readFossSetupAvailability } from './setupAvailability'
import { assertFossSetupSignupClosed } from './setupAuthSettings'
import { confirmClaimedFossOwner } from './setupOwner'
import {
  authorizeFossSetup,
  isFossSetupOpen,
  isFossWelcomeInstallation,
  readFossSetupProgress,
  setupAccessRequired,
  setupCookieName,
  setupCredentialPattern,
  setupUnavailable,
  writeFossSetupLocale,
  writeFossSetupName,
} from './setupSession'

const setupRequest = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('authorize-setup'),
    token: z.string().regex(setupCredentialPattern),
    locale: z.enum(UI_LOCALES).optional(),
  }).strict(),
  z.object({ type: z.literal('set-name'), name: z.string().trim().min(1).max(255) }),
  z.object({ type: z.literal('set-locale'), locale: onboardingLocaleSchema }),
  z.object({
    type: z.literal('connect-main-model'),
    providerId: z.string().min(1),
    apiKey: z.string().trim().min(1).optional(),
    baseUrl: z.string().url().optional(),
    budgetUsd: z.string().regex(/^\d+(?:\.\d{1,2})?$/),
  }),
  z.object({
    type: z.literal('confirm-main-model'),
    contextWindow: z.number().int().min(1000).max(2000000).optional(),
    maxOutputTokens: z.number().int().positive().optional(),
    modelId: z.string().min(1),
    effort: z.enum(['auto', 'low', 'medium', 'high', 'max']).optional(),
    budgetUsd: z.string().regex(/^\d+(?:\.\d{1,2})?$/),
  }),
  z.object({ type: z.literal('back-to-model-connection') }),
  z.object({ type: z.literal('retry-model-discovery') }).strict(),
  z.object({
    type: z.literal('create-owner'),
    name: z.string().trim().min(1).max(255),
    email: z.string().trim().email(),
    password: fossPasswordSchema,
  }),
])

function setupSnapshot(): FossSetupSnapshot {
  return {
    eligible: true,
    state: {
      step: 'setup-waiting',
      locale: 'en',
      canLeave: false,
      turns: [],
    },
  }
}

function readSession(request: FastifyRequest) {
  const values = request.headers.cookie?.split(';')
    .map(part => part.trim())
    .filter(part => part.startsWith(`${setupCookieName}=`)) ?? []
  const value = values.length === 1 ? values[0]?.slice(setupCookieName.length + 1) : undefined
  return value && setupCredentialPattern.test(value) ? value : undefined
}

function setupCookie(value: string, maxAge: number, publicUrl: URL) {
  const localHttp = publicUrl.protocol === 'http:' &&
    ['localhost', '127.0.0.1', '[::1]'].includes(publicUrl.hostname)
  return `${setupCookieName}=${value}; Path=/api/onboarding/setup; Max-Age=${maxAge}; HttpOnly; SameSite=Strict${localHttp ? '' : '; Secure'}`
}

async function setupResponse(
  request: FastifyRequest, reply: FastifyReply, work: () => Promise<FossSetupSnapshot | { authorized: true }>,
) {
  reply.header('Cache-Control', 'no-store')
  try {
    if (!isFossWelcomeInstallation()) throw setupUnavailable()
    return reply.send({ data: await work() })
  } catch (error) {
    if (error instanceof OperationError) {
      return reply.status(error.statusCode).send({ error: { code: error.code } })
    }
    request.log.error('FOSS welcome setup failed')
    return reply.status(500).send({ error: { code: 'FOSS_SETUP_FAILED' } })
  }
}

export function registerFossWelcomeSetupRoutes(
  fastify: FastifyInstance,
  capability: FossWelcomeSetupCapability,
) {
  // An update restarts Core, so the first account gets in even when it goes straight to the sign-in page.
  fastify.addHook('onListen', () => confirmClaimedFossOwner())

  fastify.get('/api/onboarding/setup', (request, reply) => setupResponse(request, reply, async () => {
    const db = getDatabase()
    const availability = await readFossSetupAvailability(db)
    if (availability.kind === 'unavailable') {
      await confirmClaimedFossOwner().catch(() => request.log.warn('The first account could not be checked'))
      throw setupUnavailable()
    }
    if (availability.kind === 'waiting') return setupSnapshot()

    const session = readSession(request)
    if (!session) return setupSnapshot()

    let progress: Awaited<ReturnType<typeof readFossSetupProgress>>
    try {
      progress = await readFossSetupProgress(db, session)
    } catch (error) {
      if (!(error instanceof OperationError) || error.code !== 'FOSS_SETUP_ACCESS_REQUIRED') throw error
      return setupSnapshot()
    }
    return capability.load(session, progress)
  }))

  fastify.post('/api/onboarding/setup', (request, reply) => setupResponse(request, reply, async () => {
    const db = getDatabase()
    if (!(await isFossSetupOpen(db))) throw setupUnavailable()
    const publicUrl = new URL(getPublicAppUrl())
    if (request.headers.origin !== publicUrl.origin) {
      throw new OperationError('Invalid setup request origin.', 'FOSS_SETUP_INVALID_ORIGIN', 403)
    }
    const result = setupRequest.safeParse(request.body)
    if (!result.success) throw new OperationError('Invalid setup request.', 'FOSS_SETUP_INVALID_REQUEST', 400)
    const command = result.data

    if (command.type === 'authorize-setup') {
      await assertFossSetupSignupClosed()
      const session = await authorizeFossSetup(db, command.token)
      // Only the untouched first screen follows the browser. A later start file keeps the choice.
      if (command.locale && !session.progress.name && session.progress.locale === 'en') {
        await writeFossSetupLocale(db, session.session, command.locale)
      }
      reply.header('Set-Cookie', setupCookie(session.session, session.maxAge, publicUrl))
      return { authorized: true }
    }

    const session = readSession(request)
    if (!session) throw setupAccessRequired()
    if (command.type === 'set-name' || command.type === 'set-locale') {
      const progress = command.type === 'set-name'
        ? await writeFossSetupName(db, session, command.name)
        : await writeFossSetupLocale(db, session, command.locale)
      return capability.load(session, progress)
    }

    // Downstream operations recheck the setup lease before each privileged side effect.
    await readFossSetupProgress(db, session)
    const snapshot = await capability.run(session, command)
    if (snapshot.handoff) reply.header('Set-Cookie', setupCookie('', 0, publicUrl))
    return snapshot
  }))
}
