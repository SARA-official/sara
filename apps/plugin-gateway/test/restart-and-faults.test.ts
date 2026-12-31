import { createHash } from 'node:crypto'
import { execFileSync, spawn, type ChildProcessByStdio } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { readdir, readFile } from 'node:fs/promises'
import {
  createServer,
  request,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http'
import { type AddressInfo, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { type Readable } from 'node:stream'

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'

import { CORE_ASSET_RESOLUTION_PATH } from '../src/authority'
import {
  BUNDLE_SHA,
  baseEnv,
  CORE_TOKEN,
  ENTRY_BYTES,
  ENTRY_SHA,
  IDS,
  PUBLIC_HOST,
  assetPath,
  send,
  type SimpleResponse,
} from './helpers'

/**
 * OPS-702 sub-claim "Gateway restart" (train Q17, 132f873e7). The gateway app has unit-level
 * coverage of drain (`lifecycle.test.ts`, in-process harness) and of a single boot/fail-closed/drain
 * cycle against a closed Core port (`lifecycle.test.ts`, "built server process"). This file adds
 * what neither has: a *real* fake Core over loopback HTTP that can go down, hang, or come back, with
 * the *built* gateway binary spawned as its own OS process so a restart is an actual process
 * boundary (SIGKILL / SIGTERM), not an in-process object being discarded.
 *
 * Documented rule under test in "Core unavailable" below: the gateway holds no cache of Core's
 * authority decisions (README.md: "It decides nothing about authority on its own. Every asset and
 * every session is resolved through Core ... on the next request" -- config.ts's forbidden-credential
 * list has no cache key at all). There is therefore no TTL and no stale-serve path: Core going down
 * fails closed on the very next request, and Core coming back is visible on the very next request,
 * with no gateway restart involved.
 */

const waitFor = async (predicate: () => boolean, timeoutMs = 5_000): Promise<void> => {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('condition not reached')
    await new Promise((r) => setTimeout(r, 10))
  }
}

const connectionRefused = (port: number): Promise<boolean> =>
  new Promise((resolve) => {
    const req = request({ host: '127.0.0.1', port, path: '/healthz', agent: false }, (res) => {
      res.resume()
      resolve(false)
    })
    req.on('error', (error: NodeJS.ErrnoException) => resolve(error.code === 'ECONNREFUSED'))
    req.end()
  })

const readFdCount = async (pid: number): Promise<number> => {
  try {
    return (await readdir(`/proc/${pid}/fd`)).length
  } catch {
    return -1
  }
}

const readRssKb = async (pid: number): Promise<number> => {
  try {
    const status = await readFile(`/proc/${pid}/status`, 'utf8')
    const match = /VmRSS:\s+(\d+) kB/u.exec(status)
    return match?.[1] === undefined ? -1 : Number(match[1])
  } catch {
    return -1
  }
}

const publicationPayload = () => ({
  publication_id: IDS.publication,
  installation_id: IDS.installation,
  immutable_release_id: IDS.release,
  release_epoch: 4,
  state: 'active',
  bundle_sha256: BUNDLE_SHA,
  release_bundle_sha256: BUNDLE_SHA,
})

const assetResolutionPayload = () => ({
  publication: publicationPayload(),
  asset: { path: 'index.html', sha256: ENTRY_SHA, byte_length: ENTRY_BYTES.length },
})

/**
 * A minimal, real fake Core over loopback HTTP -- not an in-process double. `mode` controls the
 * asset-resolution endpoint's behaviour; `gate`, when set under `mode: 'gated'`, lets a test hold a
 * response open until it explicitly releases it, to put a request genuinely in flight.
 */
class FakeCoreServer {
  readonly server: Server
  mode: 'ok' | 'deny' | 'hang' | 'gated' = 'ok'
  gate: Promise<void> | null = null
  requestCount = 0
  readonly sockets = new Set<Socket>()

  constructor() {
    this.server = createServer((req: IncomingMessage, res: ServerResponse) => {
      void this.handle(req, res)
    })
    this.server.on('connection', (socket: Socket) => {
      this.sockets.add(socket)
      socket.on('close', () => this.sockets.delete(socket))
    })
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    this.requestCount += 1
    // Drain the body; content is not inspected, every route answers the same fixture.
    await new Promise<void>((resolveBody) => {
      req.resume()
      req.on('end', () => resolveBody())
    })
    if (this.mode === 'hang') return // never respond: simulates a wedged Core
    if (this.mode === 'gated' && this.gate !== null) await this.gate
    if (this.mode === 'deny') {
      const body = Buffer.from('{}')
      res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' })
      res.end(body)
      return
    }
    const body = Buffer.from(
      JSON.stringify(
        req.url === CORE_ASSET_RESOLUTION_PATH ? assetResolutionPayload() : { error: 'not_covered' }
      )
    )
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
    res.end(body)
  }

  async listen(port = 0): Promise<number> {
    await new Promise<void>((resolveListen, reject) => {
      this.server.once('error', reject)
      this.server.listen(port, '127.0.0.1', () => {
        this.server.off('error', reject)
        resolveListen()
      })
    })
    return (this.server.address() as AddressInfo).port
  }

  async close(): Promise<void> {
    for (const socket of this.sockets) socket.destroy()
    await new Promise<void>((resolveClose) => this.server.close(() => resolveClose()))
  }
}

const setUpAssetStore = (): string => {
  const root = mkdtempSync(join(tmpdir(), 'plugin-gateway-restart-store-'))
  const fanout = join(root, ENTRY_SHA.slice(0, 2))
  mkdirSync(fanout, { recursive: true })
  writeFileSync(join(fanout, ENTRY_SHA), ENTRY_BYTES)
  return root
}

const bodySha256 = (body: Buffer): string => createHash('sha256').update(body).digest('hex')

/**
 * Send a request expected to fail (connection dropped before any response) and resolve once that
 * failure is observed, wherever Node chooses to surface it (the `ClientRequest` or the underlying
 * `Socket` -- killing the far side with SIGKILL can raise on either, sometimes both). Rejects only if
 * a complete HTTP response actually arrives, which would be the defect this proves absent: a partial
 * or full 200 slipping through after the server that was building it has died.
 */
const expectCleanFailure = (port: number, path: string): Promise<void> =>
  new Promise((resolveClean, reject) => {
    let settled = false
    const succeed = (): void => {
      if (settled) return
      settled = true
      resolveClean()
    }
    const req = request({
      host: '127.0.0.1',
      port,
      path,
      agent: false,
      headers: { host: PUBLIC_HOST },
    })
    req.on('socket', (socket) => socket.on('error', succeed))
    req.on('response', (res) => {
      res.resume()
      res.on('end', () =>
        reject(new Error(`unexpected complete response, status ${res.statusCode}`))
      )
      res.on('error', succeed)
    })
    req.on('error', succeed)
    req.end()
  })

describe('gateway restart and Core fault handling (OPS-702)', () => {
  const packageRoot = resolve(__dirname, '..')
  let outputDirectory = ''
  const cleanups: Array<() => Promise<void> | void> = []

  beforeAll(() => {
    outputDirectory = mkdtempSync(join(tmpdir(), 'plugin-gateway-restart-dist-'))
    execFileSync(process.execPath, [resolve(packageRoot, 'scripts/build.mjs'), outputDirectory], {
      cwd: packageRoot,
      stdio: 'pipe',
    })
  })
  afterAll(() => {
    rmSync(outputDirectory, { recursive: true, force: true })
  })
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  })

  interface RunningGateway {
    readonly child: ChildProcessByStdio<null, Readable, Readable>
    readonly port: number
    stdout(): string
  }

  const spawnGateway = async (env: Record<string, string | undefined>): Promise<RunningGateway> => {
    const child = spawn(process.execPath, [join(outputDirectory, 'main.cjs')], {
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin', ...env } as NodeJS.ProcessEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString('utf8')))
    let stderr = ''
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString('utf8')))
    cleanups.push(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    })
    try {
      await waitFor(() => stdout.includes('"event":"listening"'), 10_000)
    } catch {
      throw new Error(`gateway did not start; stderr=${stderr} stdout=${stdout}`)
    }
    const line = stdout.split('\n').find((l) => l.includes('"event":"listening"'))!
    const listening = JSON.parse(line) as { host: string; port: number }
    return { child, port: listening.port, stdout: () => stdout }
  }

  const envFor = (
    corePort: number,
    assetRoot: string,
    overrides: Record<string, string | undefined> = {}
  ) =>
    baseEnv({
      PLUGIN_GATEWAY_ASSET_ROOT: assetRoot,
      PLUGIN_GATEWAY_CORE_BASE_URL: `http://127.0.0.1:${corePort}`,
      ...overrides,
    })

  describe('1. restart mid-traffic', () => {
    it('kills an in-flight request cleanly (no partial 200) and serves identical hashes after restart', async () => {
      const assetRoot = setUpAssetStore()
      cleanups.push(() => rmSync(assetRoot, { recursive: true, force: true }))
      const core = new FakeCoreServer()
      const corePort = await core.listen()
      cleanups.push(() => core.close())

      const gateway1 = await spawnGateway(envFor(corePort, assetRoot))

      // Baseline: a normal request succeeds and its body hashes to the known entry content.
      const baseline = await send(gateway1.port, { path: assetPath() })
      expect(baseline.status).toBe(200)
      expect(bodySha256(baseline.body)).toBe(ENTRY_SHA)

      // Put a second request genuinely in flight: Core has received it but is held before
      // answering, so the gateway has not written a status line or any body byte yet.
      let releaseGate: () => void = () => undefined
      core.mode = 'gated'
      core.gate = new Promise<void>((r) => (releaseGate = r))
      const priorCount = core.requestCount
      const inFlight = expectCleanFailure(gateway1.port, assetPath())
      await waitFor(() => core.requestCount > priorCount)

      // Abrupt restart: kill the process outright (harsher than SIGTERM/drain, and the case that
      // actually exercises "fails cleanly" -- a graceful drain is covered separately in test 4).
      gateway1.child.kill('SIGKILL')
      await waitFor(() => gateway1.child.exitCode !== null || gateway1.child.signalCode !== null)

      // The in-flight request must never resolve as a (partial) 200: it must fail as a request.
      await inFlight

      // Restart: a fresh process, same store, same (now-released) Core.
      releaseGate()
      core.mode = 'ok'
      const gateway2 = await spawnGateway(envFor(corePort, assetRoot))
      const afterRestart = await send(gateway2.port, { path: assetPath() })
      expect(afterRestart.status).toBe(200)
      expect(bodySha256(afterRestart.body)).toBe(ENTRY_SHA)
      expect(bodySha256(afterRestart.body)).toBe(bodySha256(baseline.body))
    }, 20_000)
  })

  describe('2. Core unavailable', () => {
    it('fails closed with no stale authorisation, and recovers on the next request without a gateway restart', async () => {
      const assetRoot = setUpAssetStore()
      cleanups.push(() => rmSync(assetRoot, { recursive: true, force: true }))
      const core = new FakeCoreServer()
      const corePort = await core.listen()
      cleanups.push(() => core.close())
      const gateway = await spawnGateway(envFor(corePort, assetRoot))

      // Core is up: the asset is allowed.
      const up = await send(gateway.port, { path: assetPath() })
      expect(up.status).toBe(200)

      // Core goes down entirely (ECONNREFUSED on every call). The documented rule under test: the
      // gateway holds no cache of that prior "allow" -- it must fail the very next request closed,
      // not reuse the answer it already has.
      await core.close()
      const down1: SimpleResponse = await send(gateway.port, { path: assetPath() })
      expect(down1.status).toBe(503)
      const down2: SimpleResponse = await send(gateway.port, { path: assetPath() })
      expect(down2.status).toBe(503)

      // Core comes back, listening on the exact same port the gateway was configured with. No
      // restart of the gateway happens between here and the next assertion.
      const core2 = new FakeCoreServer()
      cleanups.push(() => core2.close())
      await core2.listen(corePort)
      const recovered = await send(gateway.port, { path: assetPath() })
      expect(recovered.status).toBe(200)
      expect(bodySha256(recovered.body)).toBe(ENTRY_SHA)
    }, 20_000)
  })

  describe('3. slow/hung Core', () => {
    it('bounds every request at the configured timeout, with no socket pile-up or unbounded memory growth', async () => {
      const assetRoot = setUpAssetStore()
      cleanups.push(() => rmSync(assetRoot, { recursive: true, force: true }))
      const core = new FakeCoreServer()
      const corePort = await core.listen()
      cleanups.push(() => core.close())
      const coreTimeoutMs = 300
      const gateway = await spawnGateway(
        envFor(corePort, assetRoot, {
          PLUGIN_GATEWAY_CORE_TIMEOUT_MS: String(coreTimeoutMs),
          // Generous burst so the fault-injection traffic below is never itself rate-limited,
          // which would otherwise manufacture a false pass (429 is bounded and cheap, unlike 503
          // after a real timeout, and would defeat the point of the measurement).
          PLUGIN_GATEWAY_RATE_LIMIT_BURST: '500',
          PLUGIN_GATEWAY_RATE_LIMIT_PER_SECOND: '500',
        })
      )

      const baselineFds = await readFdCount(gateway.child.pid!)
      const baselineRssKb = await readRssKb(gateway.child.pid!)
      expect(baselineFds).toBeGreaterThan(0)
      expect(baselineRssKb).toBeGreaterThan(0)

      core.mode = 'hang'
      const bound = coreTimeoutMs + 1_500 // generous slack over the configured Core timeout
      const rounds = 5
      const perRound = 6
      for (let round = 0; round < rounds; round += 1) {
        const started = Date.now()
        const responses = await Promise.all(
          Array.from({ length: perRound }, () => send(gateway.port, { path: assetPath() }))
        )
        const elapsed = Date.now() - started
        expect(elapsed).toBeLessThan(bound)
        for (const response of responses) expect(response.status).toBe(503)
      }

      const afterFds = await readFdCount(gateway.child.pid!)
      const afterRssKb = await readRssKb(gateway.child.pid!)
      // No pile-up: the gateway destroys the timed-out Core socket (`authority.ts`'s deadline), so
      // fd usage after 30 timed-out requests must stay close to baseline, not grow with request count.
      expect(afterFds).toBeLessThanOrEqual(baselineFds + 10)
      // No unbounded growth: RSS may move a little (GC timing, buffers) but must not scale with
      // the 30 requests issued.
      expect(afterRssKb).toBeLessThan(baselineRssKb + 40_000)

      // The process is still alive and answering after the fault window -- no crash, no leak-driven
      // degradation severe enough to affect liveness.
      core.mode = 'ok'
      const recovered = await send(gateway.port, { path: '/healthz' })
      expect(recovered.status).toBe(200)
    }, 25_000)
  })

  describe('4. SIGTERM drain', () => {
    it('drains an in-flight request that depends on Core, then exits 0 within the configured deadline', async () => {
      const assetRoot = setUpAssetStore()
      cleanups.push(() => rmSync(assetRoot, { recursive: true, force: true }))
      const core = new FakeCoreServer()
      const corePort = await core.listen()
      cleanups.push(() => core.close())
      const drainTimeoutMs = 2_000
      const gateway = await spawnGateway(
        envFor(corePort, assetRoot, { PLUGIN_GATEWAY_DRAIN_TIMEOUT_MS: String(drainTimeoutMs) })
      )

      let releaseGate: () => void = () => undefined
      core.mode = 'gated'
      core.gate = new Promise<void>((r) => (releaseGate = r))
      const inFlight = send(gateway.port, { path: assetPath() })
      await waitFor(() => core.requestCount > 0)

      const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
        (resolveExit) => gateway.child.once('exit', (code, signal) => resolveExit({ code, signal }))
      )
      gateway.child.kill('SIGTERM')

      // New connections are refused while draining, before the in-flight request is released.
      await waitFor(() => gateway.stdout().includes('"event":"drain_started"'))
      expect(await connectionRefused(gateway.port)).toBe(true)

      // Core answers (well inside the drain deadline); the held request completes normally.
      releaseGate()
      const response = await inFlight
      expect(response.status).toBe(200)
      expect(bodySha256(response.body)).toBe(ENTRY_SHA)

      const started = Date.now()
      const { code } = await exited
      expect(Date.now() - started).toBeLessThan(drainTimeoutMs + 3_000)
      expect(code).toBe(0)
      expect(gateway.stdout()).toContain('"event":"drain_finished"')
      expect(gateway.stdout()).toContain('"forced":false')
      expect(gateway.stdout()).not.toContain(CORE_TOKEN)
    }, 20_000)
  })
})
