import Fastify from 'fastify'
import type { FastifyReply, FastifyRequest } from 'fastify'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const runnerMocks = vi.hoisted(() => ({
  runPluginProbeOnce: vi.fn(),
  enqueueDevelopmentPluginRun: vi.fn(),
}))

vi.mock('../plugins/runner-host', () => ({
  runPluginProbeOnce: runnerMocks.runPluginProbeOnce,
}))

// TD-046 S3: the external mode's enqueue is faked so each settlement is under the test's control;
// the real enqueue, claim and commit are proven against a real runner process in
// plugins/runner-service/runner-process.test.ts.
vi.mock('../plugins/runner-service/development-work', () => ({
  enqueueDevelopmentPluginRun: runnerMocks.enqueueDevelopmentPluginRun,
}))

vi.mock('../middleware/auth', async () => {
  // Only the transport half is faked; requirePlatformAdmin stays real so the privilege decision is
  // the one the product makes.
  const actual = await vi.importActual<typeof import('../middleware/auth')>('../middleware/auth')
  return {
    ...actual,
    requireAuth: async (request: FastifyRequest, reply: FastifyReply) => {
      if (request.headers['x-test-user'] !== '1') {
        return reply.status(401).send({ error: 'Unauthorized' })
      }
      const tenantId = '11111111-1111-4111-8111-111111111111'
      request.tenantId = tenantId
      request.user = {
        id: '22222222-2222-4222-8222-222222222222',
        email: 'operator@example.invalid',
        tenant_id: tenantId,
        is_platform_admin: request.headers['x-test-platform-admin'] === '1',
      }
    },
  }
})

import { PluginBundleNotBuiltError } from '../plugins/runner-host/release-bundle'
import { createRunnerServiceComposition } from '../plugins/runner-service/composition'
import { RunnerWorkQueueFullError } from '../plugins/runner-service/work-queue'

import {
  pluginRunnerHostAllowed,
  pluginRunnerHostRoutes,
  type PluginRunnerHostRouteOptions,
} from './plugins-runner-host'

const ROUTE = '/api/plugins/runner-host/invocations'
const ADMIN = { 'x-test-user': '1', 'x-test-platform-admin': '1' }

async function buildApp(options: PluginRunnerHostRouteOptions = {}) {
  const app = Fastify()
  await app.register(pluginRunnerHostRoutes, options)
  return app
}

describe('pluginRunnerHostAllowed', () => {
  it('allows the dev and demo deployments even though they run a production build', () => {
    expect(
      pluginRunnerHostAllowed({ NODE_ENV: 'production', SARA_RUNTIME_ENVIRONMENT: 'dev' })
    ).toBe(true)
    expect(
      pluginRunnerHostAllowed({ NODE_ENV: 'production', SARA_RUNTIME_ENVIRONMENT: 'demo' })
    ).toBe(true)
    expect(
      pluginRunnerHostAllowed({ NODE_ENV: 'development', SARA_RUNTIME_ENVIRONMENT: ' dev ' })
    ).toBe(true)
  })

  it('refuses an explicit production or unknown runtime environment regardless of NODE_ENV', () => {
    for (const nodeEnv of ['production', 'development', undefined]) {
      expect(
        pluginRunnerHostAllowed({ NODE_ENV: nodeEnv, SARA_RUNTIME_ENVIRONMENT: 'production' })
      ).toBe(false)
      expect(
        pluginRunnerHostAllowed({ NODE_ENV: nodeEnv, SARA_RUNTIME_ENVIRONMENT: 'staging' })
      ).toBe(false)
      expect(pluginRunnerHostAllowed({ NODE_ENV: nodeEnv, SARA_RUNTIME_ENVIRONMENT: 'DEV' })).toBe(
        false
      )
    }
  })

  it('refuses a production build that does not declare its runtime environment', () => {
    // Production Core carries NODE_ENV=production and no SARA_RUNTIME_ENVIRONMENT; its absence must
    // never read as "not production".
    expect(pluginRunnerHostAllowed({ NODE_ENV: 'production' })).toBe(false)
    expect(pluginRunnerHostAllowed({ NODE_ENV: 'production', SARA_RUNTIME_ENVIRONMENT: '' })).toBe(
      false
    )
    expect(
      pluginRunnerHostAllowed({ NODE_ENV: 'production', SARA_RUNTIME_ENVIRONMENT: '   ' })
    ).toBe(false)
  })

  it('keeps local development and test processes allowed when the environment is undeclared', () => {
    expect(pluginRunnerHostAllowed({ NODE_ENV: 'development' })).toBe(true)
    expect(pluginRunnerHostAllowed({ NODE_ENV: 'test' })).toBe(true)
    expect(pluginRunnerHostAllowed({})).toBe(true)
  })
})

describe('POST /api/plugins/runner-host/invocations', () => {
  beforeEach(() => {
    runnerMocks.runPluginProbeOnce.mockReset()
    runnerMocks.runPluginProbeOnce.mockResolvedValue({
      pluginSlug: 'mvp-light-probe',
      handlerKey: 'probe',
      runnerId: 'runner',
      outcome: { status: 'succeeded' },
    })
  })

  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('runs the probe for a platform admin on dev-preview (NODE_ENV=production, env=dev)', async () => {
    vi.stubEnv('NODE_ENV', 'production')
    vi.stubEnv('SARA_RUNTIME_ENVIRONMENT', 'dev')
    const app = await buildApp()
    const response = await app.inject({ method: 'POST', url: ROUTE, headers: ADMIN, payload: {} })
    await app.close()

    expect(response.statusCode).toBe(200)
    expect(response.json()).toMatchObject({ pluginSlug: 'mvp-light-probe' })
    expect(runnerMocks.runPluginProbeOnce).toHaveBeenCalledTimes(1)
  })

  it('refuses on production Core, which declares NODE_ENV=production and no runtime environment', async () => {
    vi.stubEnv('NODE_ENV', 'production')
    vi.stubEnv('SARA_RUNTIME_ENVIRONMENT', '')
    const app = await buildApp()
    const response = await app.inject({ method: 'POST', url: ROUTE, headers: ADMIN, payload: {} })
    await app.close()

    expect(response.statusCode).toBe(503)
    expect(response.json()).toMatchObject({ code: 'PLUGIN_RUNNER_HOST_NOT_AVAILABLE' })
    expect(runnerMocks.runPluginProbeOnce).not.toHaveBeenCalled()
  })

  it('refuses an explicit production runtime environment', async () => {
    vi.stubEnv('NODE_ENV', 'production')
    vi.stubEnv('SARA_RUNTIME_ENVIRONMENT', 'production')
    const app = await buildApp()
    const response = await app.inject({ method: 'POST', url: ROUTE, headers: ADMIN, payload: {} })
    await app.close()

    expect(response.statusCode).toBe(503)
    expect(runnerMocks.runPluginProbeOnce).not.toHaveBeenCalled()
  })

  it('keeps the route platform-admin only on dev', async () => {
    vi.stubEnv('NODE_ENV', 'production')
    vi.stubEnv('SARA_RUNTIME_ENVIRONMENT', 'dev')
    const app = await buildApp()
    const anonymous = await app.inject({ method: 'POST', url: ROUTE, payload: {} })
    const member = await app.inject({
      method: 'POST',
      url: ROUTE,
      headers: { 'x-test-user': '1' },
      payload: {},
    })
    await app.close()

    expect(anonymous.statusCode).toBe(401)
    expect(member.statusCode).toBe(403)
    expect(runnerMocks.runPluginProbeOnce).not.toHaveBeenCalled()
  })

  it('still rejects an invalid body on dev', async () => {
    vi.stubEnv('NODE_ENV', 'production')
    vi.stubEnv('SARA_RUNTIME_ENVIRONMENT', 'dev')
    const app = await buildApp()
    const response = await app.inject({
      method: 'POST',
      url: ROUTE,
      headers: ADMIN,
      payload: { unexpected: true },
    })
    await app.close()

    expect(response.statusCode).toBe(400)
    expect(runnerMocks.runPluginProbeOnce).not.toHaveBeenCalled()
  })

  it('answers a bounded 503 with no host path when the bundle is not built, on Demo', async () => {
    vi.stubEnv('NODE_ENV', 'production')
    vi.stubEnv('SARA_RUNTIME_ENVIRONMENT', 'demo')
    const leakyPath = '/srv/sara/sara-demo-dev/plugins/mvp-light-probe/backend/index.generated.mjs'
    runnerMocks.runPluginProbeOnce.mockRejectedValue(
      new PluginBundleNotBuiltError(
        `Plugin bundle is not built: ${leakyPath} does not exist. ` +
          'Run `pnpm -C plugins/mvp-light-probe build` first.'
      )
    )
    const app = await buildApp()
    const response = await app.inject({ method: 'POST', url: ROUTE, headers: ADMIN, payload: {} })
    await app.close()

    expect(response.statusCode).toBe(503)
    const body = response.json()
    expect(body).toMatchObject({ code: 'PLUGIN_BUNDLE_UNAVAILABLE' })
    const bodyText = JSON.stringify(body)
    expect(bodyText).not.toContain('/')
    expect(bodyText).not.toContain(leakyPath)
  })

  it('never echoes an unexpected error message (which may carry a host path) into the body', async () => {
    vi.stubEnv('NODE_ENV', 'production')
    vi.stubEnv('SARA_RUNTIME_ENVIRONMENT', 'dev')
    runnerMocks.runPluginProbeOnce.mockRejectedValue(
      new Error('ENOENT: /srv/sara/some-checkout/secret-internal-path/child.mjs')
    )
    const app = await buildApp()
    const response = await app.inject({ method: 'POST', url: ROUTE, headers: ADMIN, payload: {} })
    await app.close()

    expect(response.statusCode).toBe(500)
    const body = response.json()
    expect(body).toMatchObject({ code: 'PLUGIN_INVOCATION_FAILED' })
    const bodyText = JSON.stringify(body)
    expect(bodyText).not.toContain('/')
    expect(bodyText).not.toContain('secret-internal-path')
  })
})

describe('POST /api/plugins/runner-host/invocations with SARA_PLUGIN_RUNNER_MODE (TD-046 S3)', () => {
  const composition = createRunnerServiceComposition()
  const externalOptions: PluginRunnerHostRouteOptions = {
    runnerService: () => composition,
    externalWaitMs: 50,
  }
  const completion = {
    attemptState: 'succeeded',
    finishedAt: new Date('2026-09-28T12:00:00.000Z'),
    durationMs: 12,
    exit: { code: 0, signal: null },
    result: { plugin: 'mvp-light-probe' },
    resultSha256: 'a'.repeat(64),
    resultBytes: 10,
    error: null,
    cancellationReason: null,
    retryableHint: false,
  }
  const enqueued = (settled: Promise<unknown>) => ({
    workId: 'work-1',
    release: {},
    settled,
  })

  beforeEach(() => {
    runnerMocks.runPluginProbeOnce.mockReset()
    runnerMocks.runPluginProbeOnce.mockResolvedValue({ outcome: { status: 'completed' } })
    runnerMocks.enqueueDevelopmentPluginRun.mockReset()
    vi.stubEnv('NODE_ENV', 'production')
    vi.stubEnv('SARA_RUNTIME_ENVIRONMENT', 'dev')
  })

  afterEach(() => {
    vi.unstubAllEnvs()
  })

  const invoke = async (options: PluginRunnerHostRouteOptions = externalOptions) => {
    const app = await buildApp(options)
    const response = await app.inject({
      method: 'POST',
      url: ROUTE,
      headers: ADMIN,
      payload: { input: { hold_ms: 5 } },
    })
    await app.close()
    return response
  }

  it('keeps the in-process runner when the mode is unset or in-process', async () => {
    for (const mode of ['', 'in-process']) {
      vi.stubEnv('SARA_PLUGIN_RUNNER_MODE', mode)
      expect((await invoke()).statusCode).toBe(200)
    }
    expect(runnerMocks.runPluginProbeOnce).toHaveBeenCalledTimes(2)
    expect(runnerMocks.enqueueDevelopmentPluginRun).not.toHaveBeenCalled()
  })

  it('enqueues for the external runner and answers its committed outcome', async () => {
    vi.stubEnv('SARA_PLUGIN_RUNNER_MODE', 'external')
    runnerMocks.enqueueDevelopmentPluginRun.mockResolvedValue(
      enqueued(
        Promise.resolve({
          status: 'committed',
          completion,
          attemptId: 'attempt-1',
          dispatchId: 'dispatch-1',
          runnerId: '00000000-0000-4000-8000-00000000d012',
        })
      )
    )
    const response = await invoke()
    expect(response.statusCode).toBe(200)
    expect(response.json()).toMatchObject({
      pluginSlug: 'mvp-light-probe',
      handlerKey: 'probe.run',
      mode: 'external',
      runnerId: '00000000-0000-4000-8000-00000000d012',
      outcome: {
        status: 'completed',
        dispatchId: 'dispatch-1',
        attemptId: 'attempt-1',
        completion: { attemptState: 'succeeded' },
      },
    })
    const [queue, identity, input] = runnerMocks.enqueueDevelopmentPluginRun.mock.calls[0] ?? []
    expect(queue).toBe(composition.queue)
    expect(identity).toMatchObject({ slug: 'mvp-light-probe' })
    expect(input).toMatchObject({ hold_ms: 5 })
    expect(runnerMocks.runPluginProbeOnce).not.toHaveBeenCalled()
  })

  it('answers claim_lost when the runner lost its lease', async () => {
    vi.stubEnv('SARA_PLUGIN_RUNNER_MODE', 'external')
    runnerMocks.enqueueDevelopmentPluginRun.mockResolvedValue(
      enqueued(Promise.resolve({ status: 'lost', attemptId: 'attempt-2', runnerId: 'r' }))
    )
    const response = await invoke()
    expect(response.statusCode).toBe(200)
    expect(response.json()).toMatchObject({
      mode: 'external',
      outcome: { status: 'claim_lost', attemptId: 'attempt-2' },
    })
  })

  it('answers 202 with the work id when nothing settles within the wait', async () => {
    vi.stubEnv('SARA_PLUGIN_RUNNER_MODE', 'external')
    runnerMocks.enqueueDevelopmentPluginRun.mockResolvedValue(enqueued(new Promise(() => {})))
    const response = await invoke()
    expect(response.statusCode).toBe(202)
    expect(response.json()).toMatchObject({ mode: 'external', status: 'pending', workId: 'work-1' })
  })

  it('answers 503 when no runner drains the feed', async () => {
    vi.stubEnv('SARA_PLUGIN_RUNNER_MODE', 'external')
    runnerMocks.enqueueDevelopmentPluginRun.mockRejectedValue(new RunnerWorkQueueFullError())
    const response = await invoke()
    expect(response.statusCode).toBe(503)
    expect(response.json()).toMatchObject({ code: 'PLUGIN_RUNNER_QUEUE_FULL' })
  })

  it('refuses an unknown mode instead of guessing', async () => {
    vi.stubEnv('SARA_PLUGIN_RUNNER_MODE', 'remote')
    const response = await invoke()
    expect(response.statusCode).toBe(503)
    expect(response.json()).toMatchObject({ code: 'PLUGIN_RUNNER_MODE_INVALID' })
    expect(runnerMocks.runPluginProbeOnce).not.toHaveBeenCalled()
    expect(runnerMocks.enqueueDevelopmentPluginRun).not.toHaveBeenCalled()
  })

  it('keeps the production refusal in external mode', async () => {
    vi.stubEnv('SARA_PLUGIN_RUNNER_MODE', 'external')
    vi.stubEnv('SARA_RUNTIME_ENVIRONMENT', '')
    const response = await invoke()
    expect(response.statusCode).toBe(503)
    expect(response.json()).toMatchObject({ code: 'PLUGIN_RUNNER_HOST_NOT_AVAILABLE' })
    expect(runnerMocks.enqueueDevelopmentPluginRun).not.toHaveBeenCalled()
  })
})
