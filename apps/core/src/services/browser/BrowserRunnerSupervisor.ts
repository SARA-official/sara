import { spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import http from 'node:http'
import path from 'node:path'

import {
  BROWSER_RUNNER_PROTOCOL_VERSION,
  BROWSER_RUNNER_READY_LINE,
  type BrowseFailure,
  type BrowseRequest,
  type BrowseResponse,
} from './BrowserRunnerContract'
import { readBrowserSettings, type BrowserSettings } from './BrowserSettings'

/**
 * Core-side supervisor of the browser runner (apps/browser-runner).
 *
 * The runner is a CHILD of Core, like the plugin-runner children: no PM2 process, no governed-swap
 * change. It is spawned lazily on the first browse, restarted on the next browse after it exits,
 * and exits by itself when Core goes away (it watches the stdin pipe Core holds).
 *
 * Isolation:
 * - IPC is HTTP over a unix socket in a 0700 temp directory, authenticated by a per-spawn random
 *   service token (only its SHA-256 stays in the runner).
 * - The child gets a minimal environment: no database URL, provider keys, Supabase credentials or
 *   any other Core secret. `SECRET_FREE_ENV_KEYS` is the whole allowlist.
 * - Chromium's network goes through the runner's egress proxy (private network denied, pinned
 *   address dialing, every redirect re-checked).
 */

const READY_TIMEOUT_MS = 60_000
const SECRET_FREE_ENV_KEYS = [
  'PATH',
  'HOME',
  'LANG',
  'LC_ALL',
  'TZ',
  'TMPDIR',
  'PLAYWRIGHT_BROWSERS_PATH',
  'XDG_CACHE_HOME',
] as const

export interface BrowserRunnerLaunch {
  readonly entry: string
  readonly execArgv: readonly string[]
}

const runnerUnavailable = (message: string, request?: BrowseRequest): BrowseFailure => ({
  status: 'error',
  protocol_version: BROWSER_RUNNER_PROTOCOL_VERSION,
  code: 'RUNNER_UNAVAILABLE',
  message,
  requested_url: request?.url ?? null,
  final_url: null,
  retryable: true,
  blocked_requests: [],
})

/** Core's own folder in the bundle: `dist`, also when the code runs from `dist/workers`. */
const coreDir = (moduleDir: string) => path.basename(moduleDir) === 'workers' ? path.dirname(moduleDir) : moduleDir

/**
 * Where the runner entry lives:
 * - `SARA_BROWSER_RUNNER_ENTRY` when set (explicit operator override);
 * - the bundled release: `dist/browser-runner.js` next to Core's bundled `dist/index.js`. The worker
 *   is bundled one folder deeper, in `dist/workers/cli.js`;
 * - a source checkout (Demo, `tsx watch`): `apps/browser-runner/src/main.ts`, started with Core's
 *   own TypeScript loader flags.
 */
export function resolveBrowserRunnerLaunch(
  env: Readonly<Record<string, string | undefined>> = process.env,
  moduleDir: string = __dirname,
  parentExecArgv: readonly string[] = process.execArgv
): BrowserRunnerLaunch | null {
  const override = env.SARA_BROWSER_RUNNER_ENTRY
  const isTypeScript = (entry: string) => /\.[cm]?ts$/.test(entry)
  const loaderArgs = (): string[] => {
    const inherited = parentExecArgv.filter((_arg, index, all) => {
      const current = all[index]!
      const previous = all[index - 1]
      const isLoaderValue =
        (previous === '--require' || previous === '--import' || previous === '-r') &&
        current.includes('tsx')
      const isLoaderFlag =
        (current === '--require' || current === '--import' || current === '-r') &&
        (all[index + 1] ?? '').includes('tsx')
      return isLoaderValue || isLoaderFlag || /^--(require|import)=.*tsx/.test(current)
    })
    return inherited.length > 0 ? inherited : ['--import', 'tsx']
  }
  if (override) {
    return { entry: override, execArgv: isTypeScript(override) ? loaderArgs() : [] }
  }
  const bundled = path.join(coreDir(moduleDir), 'browser-runner.js')
  if (existsSync(bundled)) return { entry: bundled, execArgv: [] }
  const source = path.resolve(moduleDir, '../../../../browser-runner/src/main.ts')
  if (existsSync(source)) return { entry: source, execArgv: loaderArgs() }
  return null
}

/**
 * Core's own node_modules, handed to the runner as NODE_PATH so a source-mode runner resolves the
 * exact `playwright-core` Core depends on without an install of its own (the bundled runner finds
 * it by walking up from dist/ anyway). Path arithmetic only: source `src/services/browser` or
 * bundled `dist/` and `dist/workers/`.
 */
export function coreNodeModulesDirs(moduleDir: string = __dirname): string[] {
  return [
    path.resolve(coreDir(moduleDir), '../../../node_modules'),
    path.resolve(coreDir(moduleDir), '../node_modules'),
  ].filter((candidate, index, all) => all.indexOf(candidate) === index && existsSync(candidate))
}

interface RunningRunner {
  readonly child: ChildProcess
  readonly socketPath: string
  readonly socketDir: string
  readonly token: string
}

export interface BrowserRunnerSupervisorOptions {
  readonly launch?: BrowserRunnerLaunch | null
  readonly settings?: () => BrowserSettings
  readonly env?: Readonly<Record<string, string | undefined>>
}

export class BrowserRunnerSupervisor {
  private running: RunningRunner | null = null
  private starting: Promise<RunningRunner> | null = null
  private active = 0
  private readonly waiters: Array<() => void> = []
  private readonly settings: () => BrowserSettings
  private readonly env: Readonly<Record<string, string | undefined>>
  private readonly launchOverride: BrowserRunnerLaunch | null | undefined

  constructor(options: BrowserRunnerSupervisorOptions = {}) {
    this.settings = options.settings ?? (() => readBrowserSettings())
    this.env = options.env ?? process.env
    this.launchOverride = options.launch
  }

  private async spawnRunner(): Promise<RunningRunner> {
    const launch =
      this.launchOverride === undefined ? resolveBrowserRunnerLaunch(this.env) : this.launchOverride
    if (!launch) throw new Error('Browser runner entry not found.')
    // A Unix socket path may hold 107 characters. The temporary folder of a release is longer than that, so it is not used here.
    const socketDir = await mkdtemp('/tmp/sara-browser-')
    const socketPath = path.join(socketDir, 'runner.sock')
    const token = randomBytes(32).toString('base64url')
    const env: Record<string, string> = {}
    for (const key of SECRET_FREE_ENV_KEYS) {
      const value = this.env[key]
      if (value !== undefined) env[key] = value
    }
    env.SARA_BROWSER_RUNNER_SOCKET = socketPath
    env.SARA_BROWSER_RUNNER_TOKEN = token
    const nodePath = coreNodeModulesDirs()
    if (nodePath.length > 0) env.NODE_PATH = nodePath.join(path.delimiter)
    const blocked = this.settings().blockers.blockedHostnames
    if (blocked.length > 0) env.SARA_BROWSER_RUNNER_BLOCKED_HOSTNAMES = blocked.join(',')

    const child = spawn(process.execPath, [...launch.execArgv, launch.entry], {
      env,
      cwd: process.cwd(),
      stdio: ['pipe', 'pipe', 'pipe'],
    })

    const runner: RunningRunner = { child, socketPath, socketDir, token }
    let stderrTail = ''
    child.stderr?.on('data', (chunk: Buffer) => {
      stderrTail = `${stderrTail}${chunk.toString('utf8')}`.slice(-2_000)
    })
    child.once('exit', (code, signal) => {
      if (this.running === runner) this.running = null
      void rm(socketDir, { recursive: true, force: true }).catch(() => undefined)
      console.info('[BrowserRunner] runner exited', { code, signal })
    })

    await new Promise<void>((resolve, reject) => {
      let stdout = ''
      const timer = setTimeout(() => {
        child.kill('SIGKILL')
        reject(new Error('Browser runner did not become ready.'))
      }, READY_TIMEOUT_MS)
      child.stdout?.on('data', (chunk: Buffer) => {
        stdout += chunk.toString('utf8')
        if (stdout.includes(BROWSER_RUNNER_READY_LINE)) {
          clearTimeout(timer)
          resolve()
        }
      })
      child.once('exit', (code) => {
        clearTimeout(timer)
        reject(
          new Error(
            `Browser runner exited before ready (code ${code}). ${stderrTail.split('\n').slice(-3).join(' ').slice(0, 400)}`
          )
        )
      })
      child.once('error', (error) => {
        clearTimeout(timer)
        reject(error)
      })
    })
    console.info('[BrowserRunner] runner ready', { pid: child.pid })
    return runner
  }

  private async ensureRunner(): Promise<RunningRunner> {
    if (this.running && this.running.child.exitCode === null) return this.running
    if (!this.starting) {
      this.starting = this.spawnRunner()
        .then((runner) => {
          this.running = runner
          return runner
        })
        .finally(() => {
          this.starting = null
        })
    }
    return this.starting
  }

  private async acquire(): Promise<() => void> {
    const limit = this.settings().limits.maxConcurrentSessions
    if (limit !== null) {
      while (this.active >= limit) {
        await new Promise<void>((resolve) => this.waiters.push(resolve))
      }
    }
    this.active += 1
    return () => {
      this.active -= 1
      this.waiters.shift()?.()
    }
  }

  async browse(request: BrowseRequest): Promise<BrowseResponse> {
    const release = await this.acquire()
    try {
      let runner: RunningRunner
      try {
        runner = await this.ensureRunner()
      } catch (error) {
        return runnerUnavailable(
          error instanceof Error ? error.message : 'Browser runner could not start.',
          request
        )
      }
      return await this.post(runner, request)
    } finally {
      release()
    }
  }

  private post(runner: RunningRunner, request: BrowseRequest): Promise<BrowseResponse> {
    const body = JSON.stringify(request)
    return new Promise((resolve) => {
      const req = http.request(
        {
          socketPath: runner.socketPath,
          path: '/v1/browse',
          method: 'POST',
          headers: {
            authorization: `Bearer ${runner.token}`,
            'content-type': 'application/json',
            'content-length': Buffer.byteLength(body),
          },
        },
        (res) => {
          const chunks: Buffer[] = []
          res.on('data', (chunk: Buffer) => chunks.push(chunk))
          res.on('end', () => {
            try {
              const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as BrowseResponse
              if (parsed?.protocol_version !== BROWSER_RUNNER_PROTOCOL_VERSION) {
                resolve(runnerUnavailable('Browser runner protocol mismatch.', request))
                return
              }
              resolve(parsed)
            } catch {
              resolve(runnerUnavailable('Browser runner returned an unreadable response.', request))
            }
          })
          res.on('error', () =>
            resolve(runnerUnavailable('Browser runner stream failed.', request))
          )
        }
      )
      req.on('error', (error) =>
        resolve(runnerUnavailable(`Browser runner request failed: ${error.message}`, request))
      )
      req.end(body)
    })
  }

  async stop(): Promise<void> {
    const runner = this.running
    this.running = null
    if (!runner) return
    runner.child.stdin?.end()
    runner.child.kill('SIGTERM')
    await rm(runner.socketDir, { recursive: true, force: true }).catch(() => undefined)
  }
}

export const browserRunnerSupervisor = new BrowserRunnerSupervisor()
