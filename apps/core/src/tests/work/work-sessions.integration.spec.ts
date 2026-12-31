import { randomBytes } from 'node:crypto'
import type { WorkOverview } from '@sara/contracts'
import Fastify, { type FastifyInstance } from 'fastify'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { closeDatabase } from '../../config/database'
import { workSessionsInternalRoutes } from '../../routes/work-sessions-internal'
import { admin, insert, newApp, newTenant, writeExample, type Tenant } from './work-fixture'

const TOKEN = randomBytes(32).toString('base64url')
let http: Awaited<ReturnType<typeof newApp>>
let door: FastifyInstance
let alpha: Tenant
let beta: Tenant
let projectId: string

const session = (harness: string, sessionId: string, state: string, more = {}) => ({
  harness, sessionId, harnessVersion: '1.0', cwd: '/srv/sara/sara', model: null, state, rawState: null, waitingFor: null,
  activity: `${sessionId}: führt git aus`, activityAt: new Date().toISOString(), stateChangedAt: null, ...more,
})
const report = (harnesses: string[], sessions: object[], hidden = 0) => ({ schema: 'sara.work-sessions.v1', harnesses, hidden, sessions })
async function send(payload: object, expected = 200, headers: Record<string, string> = { authorization: `Bearer ${TOKEN}` }) {
  const response = await door.inject({ method: 'POST', url: '/internal/work/v1/sessions', remoteAddress: '127.0.0.1', headers, payload })
  expect(response.statusCode, response.body).toBe(expected)
  return response.json()
}
const overview = (who = alpha) => http.call<WorkOverview>(who, 'GET', `/api/work/projects/${projectId}/overview`)
const seen = async () => (await overview()).running.map((item) => [item.activity?.split(':')[0], item.state])
const age = (minutes: number) => admin.query(
  `UPDATE agent_harness_session SET observed_at = now() - make_interval(mins => $2) WHERE tenant_id = $1`, [alpha.tenantId, minutes])

beforeAll(async () => {
  http = await newApp()
  alpha = await newTenant('TEST Work sessions')
  beta = await newTenant('TEST Work sessions foreign')
  projectId = (await writeExample(alpha)).project.id
  for (const who of [alpha, beta]) {
    for (const [key, name, harness] of [['external_astra', 'Astra', 'codex'], ['external_claude', 'Claude', 'claude']]) {
      await insert('agent', { tenant_id: who.tenantId, name, display_name: name, role: 'project', agent_key: key, harness })
    }
  }
  process.env.SARA_KNOWLEDGE_DOOR_TOKEN = TOKEN
  process.env.SARA_KNOWLEDGE_DOOR_ACTOR_USER_ID = alpha.userId
  door = Fastify()
  await door.register(workSessionsInternalRoutes)
})
afterAll(async () => {
  await door.close()
  await http.app.close()
  await closeDatabase()
  await admin.end()
})

describe('report of the external sessions', () => {
  it('is refused without the service token, through a proxy and with unknown content', async () => {
    const empty = report(['codex'], [])
    await send(empty, 404, {})
    await send(empty, 404, { authorization: `Bearer ${randomBytes(32).toString('base64url')}` })
    await send(empty, 404, { authorization: `Bearer ${TOKEN}`, 'x-forwarded-for': '10.0.0.1' })
    await send({ ...empty, tenantId: beta.tenantId }, 400)
    await send(report(['codex'], [session('codex', 's1', 'running', { prompt: 'x' })]), 400)
    await send(report(['codex'], [session('claude', 's1', 'running')]), 400)
    await send(report(['codex'], [session('codex', 's1', 'running'), session('codex', 's1', 'idle')]), 400)
    expect((await overview()).runningKnown).toBe(false)
  })

  it('shows every session in a useful order, only in its own tenant', async () => {
    const sessions = [session('codex', 'idle', 'idle'), session('codex', 'busy', 'running'), session('claude', 'odd', 'unknown'),
      session('claude', 'ask', 'waiting_for_person', { waitingFor: 'eine Antwort' })]
    expect(await send(report(['codex', 'claude'], sessions, 5))).toEqual({ stored: 4, ended: 0, skipped: 0 })
    expect(await send(report(['codex', 'claude'], sessions, 5))).toEqual({ stored: 4, ended: 0, skipped: 0 })
    const board = await overview()
    expect(board).toMatchObject({ runningKnown: true, runningHidden: 5 })
    expect(await seen()).toEqual([['ask', 'waiting_for_person'], ['busy', 'running'], ['odd', 'unknown'], ['idle', 'idle']])
    expect(board.running[1]!.employee).toMatchObject({ name: 'Astra', harness: 'codex' })
    expect(board.needsYou.filter((item) => item.reason === 'session').map((item) => item.title)).toEqual(['Claude: ask: führt git aus'])
    const { rows } = await admin.query('SELECT count(*)::int AS n FROM agent_harness_session WHERE tenant_id = $1', [beta.tenantId])
    expect(rows[0].n).toBe(0)
  })

  it('ends what is gone, but nothing of a harness that could not be read', async () => {
    expect(await send(report(['codex'], [session('codex', 'busy', 'running')]))).toEqual({ stored: 1, ended: 1, skipped: 0 })
    expect(await seen()).toEqual([['ask', 'waiting_for_person'], ['busy', 'running'], ['odd', 'unknown'], ['idle', 'ended']])
    await admin.query(`UPDATE agent_harness_session SET state_changed_at = now() - interval '4 hours'
      WHERE tenant_id = $1 AND state = 'ended'`, [alpha.tenantId])
    expect(await seen()).toHaveLength(3)
  })

  it('says unreachable, never running, when the reports stop, and recovers with the next one', async () => {
    await age(4)
    const board = await overview()
    expect(new Set(board.running.map((item) => item.state))).toEqual(new Set(['unreachable']))
    expect(Date.now() - Date.parse(board.running[0]!.observedAt)).toBeGreaterThan(3 * 60_000)
    expect(board.needsYou.some((item) => item.reason === 'session')).toBe(false)
    await send(report(['codex', 'claude'], [session('codex', 'busy', 'running')]))
    expect((await seen())[0]).toEqual(['busy', 'running'])
    expect((await seen()).slice(1).every(([, state]) => state === 'ended')).toBe(true)
  })

  it('names sessions that have no employee', async () => {
    expect(await send(report(['qwen'], [session('qwen', 'q', 'idle')]))).toEqual({ stored: 0, ended: 0, skipped: 1 })
  })

  it('tells the two employees of Qwen Code apart by the model, as soon as the second one exists', async () => {
    const sessions = [session('qwen', 'plain', 'running', { model: 'qwen3-coder' }), session('qwen', 'ds', 'running', { model: 'deepseek-v4' })]
    const names = async () => (await overview()).running.filter((item) => item.employee.harness === 'qwen').map((item) => item.employee.name).sort()
    const qwen = (key: string, name: string) => insert('agent', { tenant_id: alpha.tenantId, name, display_name: name, role: 'project', agent_key: key, harness: 'qwen' })
    await qwen('external_qwen', 'Qwen')
    await send(report(['qwen'], sessions))
    expect(await names()).toEqual(['Qwen', 'Qwen'])
    await qwen('external_qwen_ds', 'Qwen Code (ds)')
    await send(report(['qwen'], sessions))
    expect(await names()).toEqual(['Qwen', 'Qwen Code (ds)'])
  })
})
