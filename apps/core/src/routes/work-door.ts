import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'

import { getDatabase, type ExternalHarness } from '../config/database'
import { runWithDatabaseTenantContext } from '../services/DatabaseTenantContext'
import {
  countGuestKeyFailure, guestKeyWait, identifyGuestKey, presentedGuestKey, requestOrigin, type GuestKeyHolder,
} from '../services/guestAccess/guestKey'
import { DoorRefusal, oneWriteAtATime, WorkDoorService, type DoorEmployee, type Verdict } from '../services/work/WorkDoorService'
import { presentedSession } from '../services/work/sessionOrders'
import * as text from '../services/work/workDoorText'
import { readableWorkError } from '../services/work/workErrors'
import { recordWorkSessions, WorkSessionReportSchema } from '../services/work/WorkSessionService'
import { OperationError } from '../utils/errors'

const words = z.string().trim().min(1)
const checkNumber = z.number().int().min(1).max(10_000)
const bodies = {
  start: z.object({}).strict(),
  report: z.object({ text: words.optional() }).strict(),
  evidence: z.object({ check: checkNumber, text: words.optional(), url: z.string().url().optional() }).strict()
    .refine((body) => body.text || body.url, 'Nachweis fehlt'),
  result: z.object({
    text: words,
    commits: z.array(z.object({ sha: z.string().regex(/^[0-9a-f]{7,64}$/u), subject: z.string().trim().min(1) }).strict()).optional(),
  }).strict(),
  stand: z.object({ base: z.number().int().min(0), text: words }).strict(),
  finding: z.object({ title: words, text: words }).strict(),
  ask: z.object({ text: words }).strict(),
  verdict: z.object({
    check: checkNumber.optional(),
    verdict: z.enum(['erfuellt', 'nicht-erfuellt', 'nicht-messbar', 'abgenommen', 'zurueck', 'fehlerhaft']),
    text: words.optional(),
  }).strict()
    .refine((body) => (body.check !== undefined) === ['erfuellt', 'nicht-erfuellt', 'nicht-messbar'].includes(body.verdict),
      'erfuellt, nicht-erfuellt und nicht-messbar gelten einer Prüfung, abgenommen, zurueck und fehlerhaft dem ganzen Auftrag')
    .refine((body) => !['zurueck', 'fehlerhaft'].includes(body.verdict) || body.text, 'Grund fehlt'),
}

/** The same address on the server and over the public one; only `requestOrigin` tells them apart. */
export const WORK_DOOR = '/api/work-door/v1'

/**
 * The way in for the external employees (Astra, Claude, DeepSeek, Qwen), used by
 * `scripts/agent-lanes/sara-auftrag`. Pull only: they ask, SARA answers, nothing starts from here.
 * Who asks is his guest key, the one that also opens SARA in the browser: it names the employee and
 * his tenant, a request can name neither. It is looked up for every request, so a guest who is
 * switched off or has a new key is refused at once by every Core process.
 */
export async function workDoorRoutes(fastify: FastifyInstance): Promise<void> {
  const holders = new WeakMap<FastifyRequest, GuestKeyHolder>()
  const say = (reply: FastifyReply, status: number, message: string) =>
    reply.status(status).type('text/markdown; charset=utf-8').send(`${message}\n`)

  fastify.addHook('onRequest', async (request, reply) => {
    reply.header('cache-control', 'no-store')
    const origin = requestOrigin(request)
    const wait = guestKeyWait(origin)
    if (wait) return say(reply.header('retry-after', wait), 429, text.tooManyTries)
    const holder = await identifyGuestKey(presentedGuestKey(request), origin)
    if (holder) return void holders.set(request, holder)
    countGuestKeyFailure(origin)
    request.log.warn({ event: 'guest.key_refused', route: 'work-door', origin: origin.kind, address: origin.address }, 'Guest key refused')
    return say(reply, 401, text.keyRefused)
  })
  // Parser errors can quote the rejected body; say only that it was not readable.
  fastify.setErrorHandler((error, request, reply) => {
    const status = (error as { statusCode?: number }).statusCode ?? 500
    request.log.error({ route: 'work-door', code: (error as { code?: string }).code, errorClass: (error as Error).name }, 'Work door failed')
    return say(reply, status, status < 500 ? text.invalid('der Inhalt ist nicht lesbar oder zu groß') : text.failed)
  })

  /**
   * Runs `work` for the employee behind the key, or with null when he is no active employee. The
   * database sees whose data he works with, as after his sign-in in the browser; he has no sign-in
   * here, so nothing counts as a step of the user himself. The history names the employee.
   */
  async function asEmployee<T>(request: FastifyRequest, work: (tenantId: string, employee: DoorEmployee | null) => Promise<T>): Promise<T> {
    const { guestAccessId, tenantId, accountUserId, mainUserId } = holders.get(request)!
    const inside = <R>(userId: string, run: () => Promise<R>) =>
      runWithDatabaseTenantContext({ tenantId, userId, tenantRole: 'user', login: null, aiReader: true }, run)
    const row = await inside(accountUserId, () => getDatabase().selectFrom('guest_access as guest')
      .innerJoin('agent', (join) => join.onRef('agent.id', '=', 'guest.agent_id').onRef('agent.tenant_id', '=', 'guest.tenant_id'))
      .select(['agent.id', 'agent.name', 'agent.display_name', 'agent.harness', 'guest.sees'])
      .where('guest.id', '=', guestAccessId).where('agent.status', '=', 'active').where('agent.harness', '<>', 'sara').executeTakeFirst())
    return inside(row?.sees === 'main_user' ? mainUserId : accountUserId, () => work(tenantId,
      row ? {
        id: row.id, name: row.display_name || row.name, harness: row.harness as ExternalHarness,
        session: presentedSession(request.headers['x-sara-session'], row.harness as ExternalHarness),
      } : null))
  }

  function answer(
    request: FastifyRequest, reply: FastifyReply, write: boolean, handle: (door: WorkDoorService) => Promise<string>
  ) {
    return asEmployee(request, async (tenantId, employee) => {
      if (!employee) return say(reply, 403, text.noEmployee)
      try {
        const door = new WorkDoorService(tenantId, employee)
        const work = () => handle(door)
        return say(reply, 200, await (write ? oneWriteAtATime(tenantId, employee.id, work) : work()))
      } catch (caught) {
        const error = readableWorkError(caught)
        if (error instanceof DoorRefusal) return say(reply, error.statusCode, error.message)
        const { code, message } = error as { code?: string; message?: string }
        // The second is Demo-Hot refusing a release that is no longer the active one.
        if (code === 'WORK_CONFLICT_RETRY' || (code === '42501' && message?.includes('RELEASE_FENCED'))) {
          reply.header('retry-after', '2')
          return say(reply, 503, text.tryAgain)
        }
        request.log.error({ route: 'work-door', code, errorClass: (error as Error)?.name }, 'Work door failed')
        if (error instanceof OperationError && error.statusCode < 500) return say(reply, error.statusCode, text.refused(error.message))
        return say(reply, 500, text.failed)
      }
    })
  }

  // Where `collect.py` reports from another server; on this one it uses `/internal/work/v1/sessions`.
  fastify.post(`${WORK_DOOR}/sessions`, { bodyLimit: 1_048_576, schema: { hide: true } }, async (request, reply) => {
    const report = WorkSessionReportSchema.safeParse(request.body)
    if (!report.success) {
      const issue = report.error.issues[0]
      return reply.status(400).send({ error: 'SCHEMA_INVALID', path: issue?.path.join('.'), reason: issue?.code })
    }
    return asEmployee(request, async (tenantId, employee) =>
      employee ? recordWorkSessions(tenantId, report.data) : say(reply, 403, text.noEmployee))
  })

  const numberOf = (request: FastifyRequest) => (request.params as { number: string }).number
  fastify.get(`${WORK_DOOR}/session`, { schema: { hide: true } }, (request, reply) => answer(request, reply, false, (door) => door.session()))
  const orders = `${WORK_DOOR}/orders`
  fastify.get(orders, { schema: { hide: true } }, (request, reply) => answer(request, reply, false, (door) => door.list()))
  fastify.get(`${orders}/:number`, { schema: { hide: true } }, (request, reply) =>
    answer(request, reply, false, (door) => door.read(numberOf(request))))

  function post<K extends keyof typeof bodies>(
    name: K, handle: (door: WorkDoorService, number: string, body: z.output<(typeof bodies)[K]>) => Promise<string>
  ): void {
    fastify.post(`${orders}/:number/${name}`, { bodyLimit: 1_048_576, schema: { hide: true } }, async (request, reply) => {
      const body = bodies[name].safeParse(request.body ?? {})
      if (!body.success) {
        const issue = body.error.issues[0]
        return say(reply, 400, text.invalid([issue?.path.join('.'), issue?.message].filter(Boolean).join(': ')))
      }
      return answer(request, reply, true, (door) => handle(door, numberOf(request), body.data as z.output<(typeof bodies)[K]>))
    })
  }
  post('start', (door, number) => door.start(number))
  post('report', (door, number, body) => door.report(number, body.text ?? null))
  post('evidence', (door, number, body) => door.evidence(number, body.check, { text: body.text ?? null, url: body.url ?? null }))
  post('result', (door, number, body) => door.result(number, body.text, body.commits ?? null))
  post('stand', (door, number, body) => door.stand(number, body.base, body.text))
  post('finding', (door, number, body) => door.finding(number, body.title, body.text))
  post('ask', (door, number, body) => door.ask(number, body.text))
  post('verdict', (door, number, body) => door.verdict(number, body.check ?? null, body.verdict as Verdict, body.text ?? null))
}
