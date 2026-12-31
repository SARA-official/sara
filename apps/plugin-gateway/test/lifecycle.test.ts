import { execFileSync, spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'

import { assetPath, baseEnv, CORE_TOKEN, send, startGateway, type Harness } from './helpers'

let harness: Harness | null = null
afterEach(async () => {
  await harness?.close()
  harness = null
})

const connectionRefused = (port: number): Promise<boolean> =>
  new Promise((resolve) => {
    const req = request({ host: '127.0.0.1', port, path: '/healthz', agent: false }, (res) => {
      res.resume()
      resolve(false)
    })
    req.on('error', (error: NodeJS.ErrnoException) => resolve(error.code === 'ECONNREFUSED'))
    req.end()
  })

const waitFor = async (predicate: () => boolean, timeoutMs = 5_000): Promise<void> => {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('condition not reached')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

describe('graceful drain', () => {
  it('stops accepting, finishes the in-flight request, and closes without force', async () => {
    harness = await startGateway()
    const { gateway, port, authority } = harness
    let release: () => void = () => undefined
    authority.gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const inFlight = send(port, { path: assetPath() })
    await waitFor(() => authority.assetCalls.length === 1)

    const drained = gateway.drain()
    expect(gateway.isDraining()).toBe(true)
    expect(gateway.metrics.render()).toContain('plugin_gateway_draining 1')
    expect(await connectionRefused(port)).toBe(true)

    release()
    const response = await inFlight
    expect(response.status).toBe(200)
    expect(response.headers.connection).toBe('close')
    expect(await drained).toEqual({ forced: false })
  })

  it('forces remaining connections closed at the drain deadline', async () => {
    harness = await startGateway({ env: { PLUGIN_GATEWAY_DRAIN_TIMEOUT_MS: '150' } })
    const { gateway, port, authority } = harness
    authority.gate = new Promise<void>(() => undefined)
    const inFlight = send(port, { path: assetPath() }).then(
      () => 'answered',
      () => 'closed'
    )
    await waitFor(() => authority.assetCalls.length === 1)
    const started = Date.now()
    expect(await gateway.drain()).toEqual({ forced: true })
    expect(Date.now() - started).toBeLessThan(2_000)
    expect(await inFlight).toBe('closed')
  })
})

describe('built server process', () => {
  const packageRoot = resolve(__dirname, '..')
  let outputDirectory = ''
  let assetRoot = ''

  beforeAll(() => {
    outputDirectory = mkdtempSync(join(tmpdir(), 'plugin-gateway-dist-'))
    assetRoot = mkdtempSync(join(tmpdir(), 'plugin-gateway-store-'))
    execFileSync(process.execPath, [resolve(packageRoot, 'scripts/build.mjs'), outputDirectory], {
      cwd: packageRoot,
      stdio: 'pipe',
    })
  })
  afterAll(() => {
    rmSync(outputDirectory, { recursive: true, force: true })
    rmSync(assetRoot, { recursive: true, force: true })
  })

  // The child never inherits this process's environment: it gets PATH and the gateway keys only.
  const run = (env: Record<string, string | undefined>) =>
    spawn(process.execPath, [join(outputDirectory, 'main.cjs')], {
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin', ...env } as NodeJS.ProcessEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    })

  it('boots on an ephemeral loopback port, fails closed without Core, and drains on SIGTERM', async () => {
    // Core is pointed at a closed loopback port: every asset request must fail closed.
    const child = run(
      baseEnv({
        PLUGIN_GATEWAY_ASSET_ROOT: assetRoot,
        PLUGIN_GATEWAY_CORE_BASE_URL: 'http://127.0.0.1:9',
      })
    )
    let stdout = ''
    child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString('utf8')))
    const exited = new Promise<number | null>((resolve) =>
      child.once('exit', (code) => resolve(code))
    )
    try {
      await waitFor(() => stdout.includes('"event":"listening"'), 10_000)
      const listening = stdout
        .split('\n')
        .filter((line) => line.includes('"event":"listening"'))
        .map((line) => JSON.parse(line) as { host: string; port: number })[0]!
      expect(listening.host).toBe('127.0.0.1')
      const port = listening.port

      const health = await send(port, { path: '/healthz', headers: { host: `127.0.0.1:${port}` } })
      expect(health.status).toBe(200)
      expect((await send(port, { path: '/readyz' })).status).toBe(200)
      const asset = await send(port, { path: assetPath() })
      expect(asset.status).toBe(503)
      expect(String(asset.headers['content-security-policy'])).toContain("default-src 'none'")

      child.kill('SIGTERM')
      expect(await exited).toBe(0)
      expect(stdout).toContain('"event":"drain_finished"')
      expect(stdout).toContain('"forced":false')
      expect(stdout).not.toContain(CORE_TOKEN)
    } finally {
      if (child.exitCode === null) child.kill('SIGKILL')
    }
  })

  it.each([
    ['a database credential', { DATABASE_URL: 'postgres://user:do-not-echo@db/x' }, 'DATABASE_URL'],
    [
      'a malformed Core token',
      { PLUGIN_GATEWAY_CORE_TOKEN: 'do-not-echo' },
      'PLUGIN_GATEWAY_CORE_TOKEN',
    ],
    [
      'a public listen address',
      { PLUGIN_GATEWAY_LISTEN_HOST: '0.0.0.0' },
      'PLUGIN_GATEWAY_LISTEN_HOST',
    ],
    [
      'an http public origin',
      { PLUGIN_GATEWAY_PUBLIC_ORIGIN: 'http://plugins.sara.test' },
      'PLUGIN_GATEWAY_PUBLIC_ORIGIN',
    ],
  ])(
    'refuses to start with %s (exit 78, key named, value not echoed)',
    async (_label, extra, key) => {
      const child = run(baseEnv({ PLUGIN_GATEWAY_ASSET_ROOT: assetRoot, ...extra }))
      let stderr = ''
      let stdout = ''
      child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString('utf8')))
      child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString('utf8')))
      const code = await new Promise<number | null>((resolve) =>
        child.once('exit', (value) => resolve(value))
      )
      expect(code).toBe(78)
      expect(stderr).toContain(key)
      expect(stderr).not.toContain('do-not-echo')
      expect(`${stderr}${stdout}`).not.toContain(CORE_TOKEN)
      expect(stdout).not.toContain('listening')
    }
  )
})
