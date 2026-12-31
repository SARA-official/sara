import { execFile } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { resolve } from 'node:path'
import { promisify } from 'node:util'

import {
  RUNNER_RPC_ROUTES,
  RunnerClaimNextResponseSchema,
  sha256CanonicalJson,
  type JsonValue,
  type RunnerRpcSubject,
  type RunnerWireClaim,
} from '@sara/plugin-contracts'
import { createCoreRpcRunnerPorts } from '@sara/plugin-runner'
import Fastify from 'fastify'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'

import { sha256OfServiceToken } from '../plugins/internal-service/service-token'
import { MVP_LIGHT_PROBE_PLUGIN } from '../plugins/runner-host/release-bundle'
import { startRpcHarness, type RpcHarness } from '../plugins/runner-service/__tests__/rpc-harness'
import { enqueueDevelopmentPluginRun } from '../plugins/runner-service/development-work'
import {
  createRunnerRpcService,
  type RunnerRpcServiceOptions,
  type RunnerServiceEvent,
} from '../plugins/runner-service/rpc-service'
import { InMemoryRunnerWorkQueue } from '../plugins/runner-service/work-queue'

import { pluginRunnerInternalRoutes } from './plugins-runner-internal'

/**
 * TD-046 S2: the runner<->Core RPC, proven in process.
 *
 * The probe runs through the real `RunnerSupervisor` whose repository, outcome, audit, log and
 * Core-owned broker ports are the runner package's HTTP client talking to this route on a loopback
 * socket. Every negative pole the contract names is exercised against the same route: the service
 * guard (wrong/missing token, non-loopback peer, forwarding header -> 404; unconfigured -> 503), the
 * body limit (413), the claim (subject swap denied and audited; token dead after commit and after
 * lease expiry), overload (503 + Retry-After while lease renewal still succeeds) and the
 * reservation conflict.
 */
const execFileAsync = promisify(execFile)
const REPOSITORY_ROOT = resolve(__dirname, '../../../..')
const RUN_TIMEOUT_MS = 60_000

const SERVICE_TOKEN = randomBytes(32).toString('base64url')
const WRONG_TOKEN = randomBytes(32).toString('base64url')
const AUTH = { authorization: `Bearer ${SERVICE_TOKEN}` } as const

const apps: { close(): Promise<unknown> }[] = []
afterEach(async () => {
  for (const app of apps.splice(0)) await app.close()
})

const buildApp = async (
  options: Partial<RunnerRpcServiceOptions> & { tokenSha256?: Buffer | null } = {}
) => {
  const events: RunnerServiceEvent[] = []
  const queue = options.queue ?? new InMemoryRunnerWorkQueue()
  const service = createRunnerRpcService({
    audit: { record: (event) => events.push(event) },
    ...options,
    queue,
  })
  const app = Fastify({ logger: false })
  await app.register(pluginRunnerInternalRoutes, {
    service,
    serviceTokenSha256:
      options.tokenSha256 === undefined ? sha256OfServiceToken(SERVICE_TOKEN) : options.tokenSha256,
  })
  await app.ready()
  apps.push(app)
  const post = (route: keyof typeof RUNNER_RPC_ROUTES, payload: unknown, headers = AUTH) =>
    app.inject({
      method: 'POST',
      url: RUNNER_RPC_ROUTES[route],
      remoteAddress: '127.0.0.1',
      headers,
      payload: payload as Record<string, unknown>,
    })
  const claim = async (): Promise<RunnerWireClaim> => {
    const response = await post('claimNext', {
      runner_id: TEST_RUNNER_ID,
      requested_lease_expires_at: new Date(Date.now() + 30_000).toISOString(),
    })
    expect(response.statusCode).toBe(200)
    const parsed = RunnerClaimNextResponseSchema.parse(response.json())
    expect(parsed.claim).not.toBeNull()
    return parsed.claim!
  }
  return { app, service, queue, events, post, claim }
}

const subjectOf = (claim: RunnerWireClaim): RunnerRpcSubject => ({
  tenant_id: claim.dispatch.tenant_id,
  installation_id: claim.dispatch.installation_id,
  plugin_id: claim.plugin_id,
  plugin_slug: claim.invocation.launch_authorization.plugin_slug,
  actor: claim.invocation.actor,
  permission_epoch: claim.dispatch.permission_epoch,
  dispatch_id: claim.dispatch.id,
  attempt_id: claim.attempt.id,
})

const TEST_RUNNER_ID = '00000000-0000-4000-8000-0000000000aa'
const OTHER_UUID = '00000000-0000-4000-8000-00000000beef'

describe('plugin runner RPC through the real supervisor (TD-046 S2)', () => {
  let harness: RpcHarness

  beforeAll(async () => {
    // The probe's own build step produces its bundle; Core never compiles a plugin.
    await execFileAsync('node', ['build-bundle.mjs'], {
      cwd: resolve(REPOSITORY_ROOT, 'plugins', MVP_LIGHT_PROBE_PLUGIN.slug),
    })
  }, RUN_TIMEOUT_MS)

  it(
    'runs the probe with every Core-side port reached over loopback HTTP',
    async () => {
      harness = await startRpcHarness()
      apps.push(harness)
      const { outcome, settled } = await harness.run(MVP_LIGHT_PROBE_PLUGIN, {
        triggered_by: 'td046-s2',
      })
      expect(outcome.status).toBe('completed')
      if (outcome.status !== 'completed') return
      expect(outcome.completion.error).toBeNull()
      expect(outcome.completion.attemptState).toBe('succeeded')
      expect(outcome.completion.result).toMatchObject({
        plugin: MVP_LIGHT_PROBE_PLUGIN.slug,
        echoed_input: { triggered_by: 'td046-s2' },
      })
      // Core learned the committed outcome from the RPC, not from process memory it shares.
      expect(settled).toMatchObject({ status: 'committed' })
      if (settled?.status !== 'committed') return
      expect(settled.completion.result).toEqual(outcome.completion.result)

      const types = harness.events.map((event) => event.type)
      expect(types[0]).toBe('runner_rpc.claim_issued')
      expect(types).toContain('runner.audit')
      expect(types).toContain('runner_rpc.claim_settled')
      // The probe's runtime.log.v1 capability crossed the RPC: authorized (the broker audit event
      // checked against the claim's subject) and served by Core's `core` port.
      expect(harness.events).toContainEqual(
        expect.objectContaining({
          type: 'broker.audit',
          event: 'capability.authorized',
          method: 'runtime.log.v1',
        })
      )
      // Its child log stream reached Core's attempt-log port.
      expect(types).toContain('attempt.log')
      expect(harness.events.filter((event) => event.type === 'runner_rpc.claim_rejected')).toEqual(
        []
      )
      expect(harness.client.activeClaims()).toBe(0)

      // Nothing left to claim: the next pull is idle.
      expect(await harness.supervisor.runOnce()).toEqual({ status: 'idle' })
    },
    RUN_TIMEOUT_MS
  )

  it('keeps the Core-side port signal live for the whole call on a real socket', async () => {
    const live = await startRpcHarness()
    apps.push(live)
    await enqueueDevelopmentPluginRun(live.queue, MVP_LIGHT_PROBE_PLUGIN, { n: 0 })
    const offer = live.queue.take()!
    live.queue.enqueue({
      ...offer,
      brokers: {
        ...offer.brokers,
        core: {
          execute: async ({ signal }) => {
            await new Promise((resolve) => setTimeout(resolve, 100))
            return { aborted: signal.aborted }
          },
        },
      },
    })
    const post = async (route: keyof typeof RUNNER_RPC_ROUTES, body: unknown) =>
      fetch(`${live.baseUrl}${RUNNER_RPC_ROUTES[route]}`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${live.serviceToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify(body),
      })
    const claimed = RunnerClaimNextResponseSchema.parse(
      await (
        await post('claimNext', {
          runner_id: TEST_RUNNER_ID,
          requested_lease_expires_at: new Date(Date.now() + 30_000).toISOString(),
        })
      ).json()
    ).claim!
    const response = await post('coreExecute', {
      credential: claimed.credential,
      subject: subjectOf(claimed),
      method: 'runtime.log.v1',
      input: { level: 'info', message: 'signal' },
      idempotency_key: 'signal-check',
    })
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ result: { aborted: false } })
  })

  it('refuses a client that is not on a loopback literal or carries a malformed credential', async () => {
    expect(() =>
      createCoreRpcRunnerPorts({ baseUrl: 'http://10.0.0.5:3001', serviceToken: SERVICE_TOKEN })
    ).toThrow(/loopback/u)
    expect(() =>
      createCoreRpcRunnerPorts({ baseUrl: 'https://127.0.0.1:3001', serviceToken: SERVICE_TOKEN })
    ).toThrow(/loopback/u)
    expect(() =>
      createCoreRpcRunnerPorts({ baseUrl: 'http://127.0.0.1:3001', serviceToken: 'short' })
    ).toThrow(/credential/u)
  })
})

describe('plugin runner RPC service guard', () => {
  const claimBody = {
    runner_id: TEST_RUNNER_ID,
    requested_lease_expires_at: new Date(Date.now() + 30_000).toISOString(),
  }

  it('answers 404 like an unknown route for a wrong or missing token', async () => {
    const { app, post } = await buildApp()
    const unknown = await app.inject({ method: 'POST', url: '/internal/nope', headers: AUTH })
    for (const headers of [
      { authorization: `Bearer ${WRONG_TOKEN}` },
      {} as { authorization: string },
      { authorization: SERVICE_TOKEN },
    ]) {
      const response = await post('claimNext', claimBody, headers as typeof AUTH)
      expect(response.statusCode).toBe(404)
      expect(response.json()).toEqual({ ...unknown.json(), message: expect.any(String) })
    }
  })

  it.each(['10.0.0.5', '203.0.113.9', '::ffff:10.0.0.5', '127.0.0.2'])(
    'answers 404 for the non-loopback peer %s',
    async (address) => {
      const { app } = await buildApp()
      const response = await app.inject({
        method: 'POST',
        url: RUNNER_RPC_ROUTES.claimNext,
        remoteAddress: address,
        headers: AUTH,
        payload: claimBody,
      })
      expect(response.statusCode).toBe(404)
    }
  )

  it.each(['x-forwarded-for', 'forwarded', 'via', 'x-real-ip'])(
    'answers 404 when the forwarding header %s is present',
    async (header) => {
      const { post } = await buildApp()
      const response = await post('claimNext', claimBody, { ...AUTH, [header]: '203.0.113.9' })
      expect(response.statusCode).toBe(404)
    }
  )

  it('answers 503 on loopback while the credential is unconfigured, and 404 elsewhere', async () => {
    const { app, post } = await buildApp({ tokenSha256: null })
    const response = await post('claimNext', claimBody)
    expect(response.statusCode).toBe(503)
    expect(response.json()).toEqual({ error: 'unavailable' })
    expect(response.headers['cache-control']).toBe('no-store')
    const remote = await app.inject({
      method: 'POST',
      url: RUNNER_RPC_ROUTES.claimNext,
      remoteAddress: '10.0.0.5',
      headers: AUTH,
      payload: claimBody,
    })
    expect(remote.statusCode).toBe(404)
  })

  it('answers 413 for a body over the route limit, before parsing it', async () => {
    const { post, events } = await buildApp()
    const response = await post('claimNext', { ...claimBody, padding: 'x'.repeat(16 * 1024) })
    expect(response.statusCode).toBe(413)
    expect(events).toEqual([])
  })

  it('answers 400 for a body outside the contract and idles with nothing queued', async () => {
    const { post } = await buildApp()
    expect((await post('claimNext', { runner_id: 'x' })).statusCode).toBe(400)
    const idle = await post('claimNext', claimBody)
    expect(idle.statusCode).toBe(200)
    expect(idle.json()).toEqual({ claim: null })
  })
})

describe('plugin runner RPC claim authority', () => {
  beforeAll(async () => {
    await execFileAsync('node', ['build-bundle.mjs'], {
      cwd: resolve(REPOSITORY_ROOT, 'plugins', MVP_LIGHT_PROBE_PLUGIN.slug),
    })
  }, RUN_TIMEOUT_MS)

  it('mints a 32-byte claim token, keeps only its hash, and clamps the lease', async () => {
    const context = await buildApp({ maxLeaseMs: 10_000 })
    await enqueueDevelopmentPluginRun(context.queue, MVP_LIGHT_PROBE_PLUGIN, { n: 1 })
    const response = await context.post('claimNext', {
      runner_id: TEST_RUNNER_ID,
      requested_lease_expires_at: new Date(Date.now() + 3_600_000).toISOString(),
    })
    const claim = RunnerClaimNextResponseSchema.parse(response.json()).claim!
    expect(claim.credential.claim_token).toMatch(/^[a-f0-9]{64}$/u)
    expect(claim.attempt.claim_token_sha256).toBe(
      createHash('sha256').update(claim.credential.claim_token, 'utf8').digest('hex')
    )
    expect(Date.parse(claim.lease_expires_at) - Date.now()).toBeLessThanOrEqual(10_000)
    expect(claim.credential.fence).toBeGreaterThanOrEqual(1)
  })

  it('denies and audits a subject swap of tenant, installation or epoch', async () => {
    const context = await buildApp()
    await enqueueDevelopmentPluginRun(context.queue, MVP_LIGHT_PROBE_PLUGIN, { n: 2 })
    const claim = await context.claim()
    const subject = subjectOf(claim)
    const swaps: [string, RunnerRpcSubject][] = [
      ['tenant_id', { ...subject, tenant_id: OTHER_UUID }],
      ['installation_id', { ...subject, installation_id: OTHER_UUID }],
      ['permission_epoch', { ...subject, permission_epoch: subject.permission_epoch + 1 }],
    ]
    for (const [field, swapped] of swaps) {
      for (const [route, extra] of [
        ['permissionsReauthorize', { permission: 'storage.query' }],
        ['storageScope', {}],
        ['secretsGet', { key: 'API_KEY' }],
      ] as const) {
        const response = await context.post(route, {
          credential: claim.credential,
          subject: swapped,
          ...extra,
        })
        expect(response.statusCode, `${route} ${field}`).toBe(403)
        expect(response.json()).toEqual({ error: 'subject_mismatch' })
      }
      expect(context.events).toContainEqual(
        expect.objectContaining({ type: 'runner_rpc.subject_mismatch', fields: [field] })
      )
    }
    // Positive pole: the registry's own subject is served (the stand-in denies the permission).
    const served = await context.post('permissionsReauthorize', {
      credential: claim.credential,
      subject,
      permission: 'storage.query',
    })
    expect(served.statusCode).toBe(200)
    expect(served.json()).toMatchObject({ decision: 'deny', tenant_id: subject.tenant_id })
  })

  it('refuses a wrong token or fence, and a token after the terminal commit', async () => {
    const context = await buildApp()
    await enqueueDevelopmentPluginRun(context.queue, MVP_LIGHT_PROBE_PLUGIN, { n: 3 })
    const claim = await context.claim()
    const renew = (credential: RunnerWireClaim['credential']) =>
      context.post('renewLease', {
        credential,
        requested_lease_expires_at: new Date(Date.now() + 10_000).toISOString(),
      })
    const wrongToken = await renew({ ...claim.credential, claim_token: 'a'.repeat(64) })
    expect(wrongToken.statusCode).toBe(409)
    expect(wrongToken.json()).toEqual({ error: 'claim_rejected' })
    expect(
      (await renew({ ...claim.credential, fence: claim.credential.fence + 1 })).statusCode
    ).toBe(409)
    expect((await renew(claim.credential)).statusCode).toBe(200)

    const committed = await context.post('commitOutcome', {
      credential: claim.credential,
      completion: {
        attempt_state: 'failed',
        finished_at: new Date().toISOString(),
        duration_ms: 1,
        exit: null,
        result: null,
        result_sha256: null,
        result_bytes: null,
        error: { code: 'PLUGIN_RUNNER_CRASH', message: 'test', retryable: false },
        cancellation_reason: null,
        retryable_hint: false,
      },
      result_envelope: null,
      required_audit: {
        type: 'attempt.completed',
        occurred_at: new Date().toISOString(),
        details: {},
      },
    })
    expect(committed.statusCode).toBe(200)
    expect(committed.json()).toMatchObject({ status: 'committed' })
    for (const route of ['renewLease', 'commitOutcome', 'appendLog'] as const) {
      const after = await context.post(route, {
        credential: claim.credential,
        requested_lease_expires_at: new Date().toISOString(),
        utf8: 'x',
        truncated: false,
      })
      // Parse failures would be 400: the refusal must come from the dead claim, not the body.
      expect([409, 400]).toContain(after.statusCode)
    }
    expect((await renew(claim.credential)).json()).toEqual({ error: 'claim_rejected' })
    expect(context.events).toContainEqual(
      expect.objectContaining({ type: 'runner_rpc.claim_rejected', reason: 'claim_terminal' })
    )
    expect(context.events).toContainEqual(
      expect.objectContaining({ type: 'runner_rpc.claim_rejected', reason: 'token_mismatch' })
    )
    expect(context.events).toContainEqual(
      expect.objectContaining({ type: 'runner_rpc.claim_rejected', reason: 'fence_mismatch' })
    )
  })

  it('kills the token when the lease expires and settles the work as lost', async () => {
    let now = Date.now()
    const context = await buildApp({ clock: { now: () => new Date(now) }, maxLeaseMs: 5_000 })
    const enqueued = await enqueueDevelopmentPluginRun(context.queue, MVP_LIGHT_PROBE_PLUGIN, {
      n: 4,
    })
    const claim = await context.claim()
    now += 6_000
    const renewed = await context.post('renewLease', {
      credential: claim.credential,
      requested_lease_expires_at: new Date(now + 5_000).toISOString(),
    })
    expect(renewed.statusCode).toBe(409)
    expect(await enqueued.settled).toEqual({
      status: 'lost',
      attemptId: claim.attempt.id,
      runnerId: TEST_RUNNER_ID,
    })
    expect(context.events).toContainEqual(
      expect.objectContaining({ type: 'runner_rpc.claim_rejected', reason: 'lease_expired' })
    )
    // Dead for good, even if the runner asks within a new window.
    now -= 5_000
    expect(
      (
        await context.post('renewLease', {
          credential: claim.credential,
          requested_lease_expires_at: new Date(now + 1_000).toISOString(),
        })
      ).statusCode
    ).toBe(409)
  })

  it('answers overload with 503 + Retry-After while lease renewal still succeeds', async () => {
    const context = await buildApp({ maxInFlight: 1, maxRenewalsInFlight: 1 })
    await enqueueDevelopmentPluginRun(context.queue, MVP_LIGHT_PROBE_PLUGIN, { n: 5 })
    // Replace the Core-side port with one that holds the only general slot until released.
    const offer = context.queue.take()!
    let release!: () => void
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    let entered!: () => void
    const inside = new Promise<void>((resolve) => {
      entered = resolve
    })
    context.queue.enqueue({
      ...offer,
      brokers: {
        ...offer.brokers,
        core: {
          execute: async () => {
            entered()
            await held
            return null
          },
        },
      },
    })
    const claim = await context.claim()
    const subject = subjectOf(claim)
    const blocking = context.post('coreExecute', {
      credential: claim.credential,
      subject,
      method: 'runtime.log.v1',
      input: { level: 'info', message: 'hold' },
      idempotency_key: 'k',
    })
    await inside
    const overloaded = await context.post('appendLog', {
      credential: claim.credential,
      utf8: 'x',
      truncated: false,
    })
    expect(overloaded.statusCode).toBe(503)
    expect(overloaded.json()).toEqual({ error: 'unavailable' })
    expect(overloaded.headers['retry-after']).toBe('1')
    const renewed = await context.post('renewLease', {
      credential: claim.credential,
      requested_lease_expires_at: new Date(Date.now() + 10_000).toISOString(),
    })
    expect(renewed.statusCode).toBe(200)
    expect(renewed.json()).toMatchObject({ status: 'renewed' })
    release()
    expect((await blocking).statusCode).toBe(200)
    expect(
      (
        await context.post('appendLog', {
          credential: claim.credential,
          utf8: 'x',
          truncated: false,
        })
      ).statusCode
    ).toBe(200)
  })

  it('replays a committed reservation and refuses the same key with another digest', async () => {
    const context = await buildApp()
    await enqueueDevelopmentPluginRun(context.queue, MVP_LIGHT_PROBE_PLUGIN, { n: 6 })
    const claim = await context.claim()
    const subject = subjectOf(claim)
    const identity = { credential: claim.credential, subject }
    const record: JsonValue = {
      record_version: 1,
      tenant_id: subject.tenant_id,
      installation_id: subject.installation_id,
      plugin_id: subject.plugin_id,
      plugin_slug: subject.plugin_slug,
      actor: subject.actor as unknown as JsonValue,
      dispatch_id: subject.dispatch_id,
      operation: { sql: 'select 1' },
    }
    const key = 'c'.repeat(64)
    const audit = {
      type: 'capability.completed',
      tenant_id: subject.tenant_id,
      installation_id: subject.installation_id,
      plugin_id: subject.plugin_id,
      actor_id: subject.actor.actor_id,
      permission_epoch: subject.permission_epoch,
      dispatch_id: subject.dispatch_id,
      attempt_id: subject.attempt_id,
      request_id: 'rpc_request0001',
      method: 'storage.transaction.v1',
    }
    const digest = sha256CanonicalJson(record)
    const reserved = await context.post('idempotencyReserve', {
      ...identity,
      key,
      record_sha256: digest,
      record,
    })
    expect(reserved.statusCode).toBe(200)
    const { reservation_id } = reserved.json() as { reservation_id: string }
    const committed = await context.post('idempotencyCommit', {
      ...identity,
      key,
      record_sha256: digest,
      reservation_id,
      result: { result: { rows: [] }, sensitive_values: [] },
      terminal_audit: audit,
    })
    expect(committed.statusCode).toBe(200)

    const replay = await context.post('idempotencyReserve', {
      ...identity,
      key,
      record_sha256: digest,
      record,
    })
    expect(replay.json()).toMatchObject({ status: 'replayed', result: { result: { rows: [] } } })

    const different = { ...(record as Record<string, JsonValue>), operation: { sql: 'select 2' } }
    const conflict = await context.post('idempotencyReserve', {
      ...identity,
      key,
      record_sha256: sha256CanonicalJson(different),
      record: different,
    })
    expect(conflict.statusCode).toBe(409)
    expect(conflict.json()).toEqual({ error: 'idempotency_conflict' })

    // A record naming another tenant is a subject swap, not a conflict.
    const foreign = { ...(record as Record<string, JsonValue>), tenant_id: OTHER_UUID }
    const swapped = await context.post('idempotencyReserve', {
      ...identity,
      key: 'd'.repeat(64),
      record_sha256: sha256CanonicalJson(foreign),
      record: foreign,
    })
    expect(swapped.statusCode).toBe(403)
  })
})
